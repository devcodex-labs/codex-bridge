const terminal = new Set(['completed', 'interrupted', 'failed']);
const itemKinds = new Set(['agentMessage', 'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall']);
const itemStatuses = new Set(['inProgress', 'completed', 'failed', 'declined']);
const planStatuses = new Set(['pending', 'inProgress', 'completed']);
const own = (value, key) => Object.hasOwn(value, key);
const clip = (value, limit) => value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '').slice(0, limit);
const time = value => Number.isSafeInteger(value) && value >= 0;

function elapsed(turn) {
  if (time(turn.durationMs)) return turn.durationMs;
  // The native Turn timestamps are Unix seconds. Item timestamps are separate fields.
  const { startedAt, completedAt } = turn;
  if (!time(startedAt) || !time(completedAt)) return undefined;
  const milliseconds = (completedAt - startedAt) * 1000;
  return time(milliseconds) ? milliseconds : undefined;
}

function finalMessage(item) {
  if (item?.type !== 'agentMessage' || item.phase !== 'final_answer' ||
      typeof item.text !== 'string' || !item.text.trim()) return undefined;
  const text = clip(item.text, 1000);
  return text.trim() ? { text, truncated: text.length < item.text.length } : undefined;
}

function turnEvidence(turn, view, notices) {
  if (terminal.has(turn.status)) {
    if (terminal.has(view.status) && view.status !== turn.status) {
      notices.add('conflictingStatus');
      view.status = 'unknown';
    } else if (!notices.has('conflictingStatus')) view.status = turn.status;
    const duration = elapsed(turn);
    if (duration !== undefined) view.durationMs = duration;
    view.nativeError ||= turn.status === 'failed' || !!turn.error;
    if (Array.isArray(turn.items)) {
      view.result ??= finalMessage(turn.items.findLast(item => finalMessage(item)));
    }
  } else if (turn.status === 'inProgress' && !terminal.has(view.status) && !notices.has('conflictingStatus')) {
    view.status = 'inProgress';
  }
}

function eventEvidence(page, scope, view, notices) {
  let verified = false;
  for (const entry of page.messages) {
    if (entry.truncated) notices.add('eventTruncated');
    const { method, params } = entry.message ?? {};
    if (entry.truncated || params?.threadId !== scope.threadId || !time(entry.sequence)) continue;
    const lifecycle = method === 'turn/started' || method === 'turn/completed';
    if ((lifecycle ? params.turn?.id : params.turnId) !== scope.turnId ||
        (lifecycle && own(params, 'turnId') && params.turnId !== scope.turnId)) continue;
    let event;
    if (lifecycle) {
      // Only the native completion notification can supply terminal status here.
      if (method === 'turn/completed') turnEvidence(params.turn, view, notices);
      event = { kind: method === 'turn/started' ? 'turnStarted' : 'turnCompleted' };
    } else if (method === 'turn/plan/updated' && Array.isArray(params.plan)) {
      const steps = params.plan.slice(0, 8).filter(step => typeof step?.step === 'string' && planStatuses.has(step.status));
      view.plan = steps.map(step => ({ step: clip(step.step, 180), status: step.status }));
      if (steps.length !== params.plan.length || steps.some(step => step.step.length > 180)) notices.add('planTruncated');
      event = { kind: 'planUpdated' };
    } else if ((method === 'item/started' || method === 'item/completed') && itemKinds.has(params.item?.type)) {
      event = { kind: params.item.type, phase: method === 'item/started' ? 'started' : 'finished',
        ...(itemStatuses.has(params.item.status) && { status: params.item.status }) };
      if (method === 'item/completed') view.result = finalMessage(params.item) ?? view.result;
    } else if (method === 'error') {
      view.nativeError = true;
      event = { kind: 'nativeError' };
    }
    if (event) {
      verified = true;
      view.events.push({ sequence: entry.sequence, ...event });
    }
  }
  view.events = view.events.slice(-8);
  return verified;
}

function historyPage(receipt, notices) {
  if (receipt.state === 'pending') notices.add('historyPending');
  else if (receipt.state === 'partial' || receipt.truncated) notices.add('historyPartial');
  else if (receipt.state !== 'ok' || !Array.isArray(receipt.result?.data)) notices.add('historyUnavailable');
  else return receipt.result;
}

async function historyTurn({ threadId, turnId }, { query, supports }, notices) {
  const method = 'thread/turns/list';
  if (!supports(method) || !supports(method, 'limit')) {
    notices.add('historyUnavailable');
    return;
  }
  const params = { threadId, limit: 8, ...(supports(method, 'itemsView') && { itemsView: 'summary' }),
    ...(supports(method, 'sortDirection') && { sortDirection: 'desc' }) };
  // At most two reads, including a smaller read at the same position if the first was truncated.
  for (let page = 0; page < 2; page++) {
    const receipt = await query(method, params);
    const result = historyPage(receipt, notices);
    if (!result) {
      if (receipt.state !== 'partial' || params.limit === 1) return;
      params.limit = 1;
      continue;
    }
    const match = result.data.find(turn => turn?.id === turnId);
    if (match) return match;
    const cursor = result.nextCursor;
    if (!cursor) return;
    if (page === 1 || !supports(method, 'cursor') || typeof cursor !== 'string' || cursor === params.cursor) {
      notices.add('historyMore');
      return;
    }
    params.cursor = cursor;
  }
}

async function historyResult({ threadId, turnId }, { query, supports }, notices) {
  const method = 'thread/items/list';
  if (!supports(method) || !supports(method, 'turnId') || !supports(method, 'limit')) {
    notices.add('historyUnavailable');
    return;
  }
  const latestFirst = supports(method, 'sortDirection');
  const receipt = await query(method, { threadId, turnId, limit: 8, ...(latestFirst && { sortDirection: 'desc' }) });
  const page = historyPage(receipt, notices);
  if (!page) return;
  const items = latestFirst ? page.data : page.data.slice().reverse();
  for (const entry of items) {
    if (entry.turnId !== turnId) continue;
    const result = finalMessage(entry.item);
    if (result) return result;
  }
  if (page.nextCursor) notices.add('historyMore');
}

// A bounded projection of the existing event window and history. It owns no Turn or cursor storage.
export async function readProgress(scope, cursor, reads) {
  const { epoch, threadId, turnId } = scope;
  const page = await reads.receive({ epoch, threadId, cursor, limit: 16, waitMs: 0, detail: 'key' });
  const view = { state: 'ready', scope, status: 'unknown', events: [], cursor: page.nextCursor,
    pendingApprovals: page.pendingRequests.filter(({ params }) => params?.threadId === threadId && params?.turnId === turnId).length };
  const notices = new Set();
  if (page.gap) notices.add('gap');
  if (page.hasMore) notices.add('eventMore');
  if (page.threadFault) notices.add('threadFault');
  let verified = eventEvidence(page, scope, view, notices);
  if (!terminal.has(view.status) && !reads.active()) {
    const turn = await historyTurn(scope, reads, notices);
    if (turn) {
      verified = true;
      turnEvidence(turn, view, notices);
    }
  }
  if (reads.active()) {
    verified = true;
    if (!terminal.has(view.status) && !notices.has('conflictingStatus')) view.status = 'inProgress';
  }
  if (!verified) return { state: 'unavailable', notices: [...notices] };
  if (terminal.has(view.status)) {
    view.result ??= await historyResult(scope, reads, notices);
  } else delete view.result;
  return { ...view, notices: [...notices] };
}
