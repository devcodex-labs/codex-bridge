import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { BridgeRequestError } from './boundary.mjs';
import { nativeCardKind } from './elicitation.mjs';

const terminal = new Set(['completed', 'interrupted', 'failed']);
const turns = 'thread/turns/list', items = 'thread/items/list';
const itemKinds = new Set(['agentMessage', 'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall']);
const itemStatuses = new Set(['inProgress', 'completed', 'failed', 'declined']);
const planStatuses = new Set(['pending', 'inProgress', 'completed']);
const own = (value, key) => Object.hasOwn(value, key);
const clip = (value, limit) => value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '').slice(0, limit);
const time = value => Number.isSafeInteger(value) && value >= 0;
export const progressContinuationLimit = 16 * 1024;

// The signed event cursor is the admission-generation anchor. Never accept a
// continuation without validating that exact cursor through the normal receive.
export function progressContinuations() {
  const key = randomBytes(32);
  const mac = body => createHmac('sha256', key).update('codex-progress-history-v1\0').update(body).digest('base64url');
  return {
    seal(scope, cursor, history) {
      const body = Buffer.from(JSON.stringify({ scope, cursor, history, expires: Date.now() + 300000 })).toString('base64url');
      if (body.length + 44 <= progressContinuationLimit) return body + '.' + mac(body);
    },
    open(token, scope, cursor) {
      if (typeof token !== 'string' || token.length > progressContinuationLimit ||
          !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token)) return;
      const [body, tag] = token.split('.');
      if (!timingSafeEqual(Buffer.from(tag), Buffer.from(mac(body)))) return;
      const value = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      if (typeof cursor !== 'string' || value.cursor !== cursor ||
          !Object.keys(scope).every(k => value.scope[k] === scope[k])) return;
      if (value.expires <= Date.now()) throw new BridgeRequestError('Progress continuation expired', 'scopeRejected');
      return value.history;
    }
  };
}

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

async function historyTurn({ threadId, turnId }, { query, supports }, notices, resume) {
  const method = turns;
  if (!supports(method) || !supports(method, 'limit')) {
    notices.add('historyUnavailable');
    return;
  }
  const initial = { threadId, limit: 8, ...(supports(method, 'itemsView') && { itemsView: 'summary' }),
    ...(supports(method, 'sortDirection') && { sortDirection: 'desc' }) };
  const params = { ...(resume?.params ?? initial) };
  // At most two reads, including a smaller read at the same position if the first was truncated.
  for (let remaining = resume?.remaining ?? 2; remaining > 0; remaining--) {
    const receipt = await query(method, params, remaining);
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
    if (remaining === 1 || !supports(method, 'cursor') || typeof cursor !== 'string' || cursor === params.cursor) {
      notices.add('historyMore');
      return;
    }
    params.cursor = cursor;
  }
}

async function historyResult({ threadId, turnId }, { query, supports }, notices, resume) {
  const method = items;
  if (!supports(method) || !supports(method, 'turnId') || !supports(method, 'limit')) {
    notices.add('historyUnavailable');
    return;
  }
  const latestFirst = supports(method, 'sortDirection');
  const params = resume?.params ?? { threadId, turnId, limit: 8, ...(latestFirst && { sortDirection: 'desc' }) };
  const receipt = await query(method, params, 1);
  const page = historyPage(receipt, notices);
  if (!page) return;
  const entries = latestFirst ? page.data : page.data.slice().reverse();
  for (const entry of entries) {
    if (entry.turnId !== turnId) continue;
    const result = finalMessage(entry.item);
    if (result) return result;
  }
  if (page.nextCursor) notices.add('historyMore');
}

// A bounded projection of the existing event window and history. It owns no Turn or cursor storage.
export async function readProgress(scope, cursor, reads, resume) {
  const { epoch, threadId, turnId } = scope;
  const readWindow = cursor => reads.receive({ epoch, threadId, cursor, limit: 16, waitMs: 0, detail: 'key' });
  let page = await readWindow(cursor);
  const view = { state: 'ready', scope, status: 'unknown', events: [], cursor: page.nextCursor };
  const notices = new Set();
  if (resume?.terminal) turnEvidence(resume.terminal, view, notices);
  let verified = !!resume?.terminal;
  const cursors = new Set([cursor]);
  // A gap is lost or truncated evidence. hasMore is a bounded unread suffix.
  for (let count = 0; ; count++) {
    if (page.gap) notices.add('gap');
    if (page.threadFault) notices.add('threadFault');
    verified = eventEvidence(page, scope, view, notices) || verified;
    view.cursor = page.nextCursor;
    if (!page.hasMore || count === 2 || typeof page.nextCursor !== 'string' || cursors.has(page.nextCursor)) break;
    cursors.add(page.nextCursor);
    page = await readWindow(page.nextCursor);
  }
  if (page.hasMore) notices.add('eventMore');
  if (page.hasMore || notices.has('eventTruncated') || notices.has('gap')) view.planStale = true;
  let pending, collecting = resume;
  const history = { supports: reads.supports, async query(method, params, remaining) {
    const continuing = collecting?.method === method ? collecting : undefined;
    collecting = undefined;
    let receipt = continuing && await reads.resume(continuing);
    if (continuing && (!receipt || receipt.error?.code === 'rpcAssociationExpired')) {
      notices.add('historyExpired');
      receipt = undefined;
    }
    receipt ??= await reads.query(method, params);
    if (receipt.state === 'pending') pending = { method, params: { ...params }, remaining, rpcId: receipt.rpcId };
    return receipt;
  } };
  if (resume?.method === turns || (!resume && !terminal.has(view.status) && !reads.active())) {
    const turn = await historyTurn(scope, history, notices, resume);
    if (turn) {
      verified = true;
      turnEvidence(turn, view, notices);
    }
  }
  if (reads.active()) {
    verified = true;
    if (!terminal.has(view.status) && !notices.has('conflictingStatus')) view.status = 'inProgress';
  }
  if (!pending && (resume?.method === items || (terminal.has(view.status) && !view.result))) {
    const result = await historyResult(scope, history, notices, resume?.method === items ? resume : undefined);
    view.result ??= result;
  }
  if (!terminal.has(view.status)) delete view.result;
  if (pending) {
    if (terminal.has(view.status)) pending.terminal = { status: view.status, durationMs: view.durationMs,
      error: view.nativeError === true };
    const continuation = reads.seal(view.cursor, pending);
    if (continuation) view.continuation = continuation;
    else notices.add('historyUnavailable');
  }
  if (!verified) {
    if (!cursor && !page.hasMore && !view.continuation) return { state: 'unavailable', notices: [...notices] };
    view.state = 'unverified';
  }
  const pendingHere = (reads.pending?.() ?? page.pendingRequests)
    .filter(({ params }) => params?.threadId === threadId && params?.turnId === turnId);
  view.pendingApprovals = pendingHere.filter(request => nativeCardKind(request) === 'approval').length;
  if (view.state === 'ready' && view.status === 'inProgress' && reads.active() && !view.nativeError && !notices.has('threadFault')) {
    const waiting = pendingHere.map(request => nativeCardKind(request) === 'question'
      ? (request.params.isBlocking === true ? 'userInput' : undefined) : nativeCardKind(request));
    view.waiting = ['userInput', 'form', 'url', 'approval'].find(kind => waiting.includes(kind));
    if (!view.waiting) delete view.waiting;
  }
  return { ...view, ...(page.hasMore && terminal.has(view.status) && { terminalUnconfirmed: true }), notices: [...notices] };
}
