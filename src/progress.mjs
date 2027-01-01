import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { BridgeRequestError } from './boundary.mjs';
import { elicitationFormModes, nativeCardKind } from './elicitation.mjs';

const terminal = new Set(['completed', 'interrupted', 'failed']);
const turns = 'thread/turns/list', items = 'thread/items/list';
const itemKinds = new Set(['agentMessage', 'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall']);
const itemStatuses = new Set(['inProgress', 'completed', 'failed', 'declined']);
const planStatuses = new Set(['pending', 'inProgress', 'completed']);
export const progressStepLimit = 16;
const stepNameLimit = 180;
const blockerReasonLimit = 80;
// Keep these display-only checks aligned with executorSteps in progress.html.
const stepNamePattern = /^(?!.*\p{Default_Ignorable_Code_Point})[\p{L}\p{N}][\p{L}\p{M}\p{N} ._(),，。；、“”「」（）\/&+·'’-]*$/u;
const blockerReasonPattern = /^[\p{L}\p{N}][\p{L}\p{N} ._(),，。；、“”（）-]*$/u;
const safeStepText = (text, limit, pattern) => text.length <= limit && !text.endsWith(' ') && pattern.test(text);
const activeItemLimit = 8;
const own = (value, key) => Object.hasOwn(value, key);
const clip = (value, limit) => value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '').slice(0, limit);
const time = value => Number.isSafeInteger(value) && value >= 0;
export const progressContinuationLimit = 16 * 1024;
export const progressEventPageBytes = 24 * 1024;
const progressContinuationTtlMs = 1_800_000;
export const progressComponents = Object.freeze([
  'status', 'stage', 'plan', 'completed', 'next', 'waiting', 'verification', 'updated'
]);

// Project only complete, already sanitized events. Reports are display data, never native plans.
export function stepSnapshot({ method, params }) {
  if (method === 'turn/plan/updated' && Array.isArray(params.plan)) {
    const steps = params.plan.slice(0, progressStepLimit).filter(step => typeof step?.step === 'string' && planStatuses.has(step.status));
    return { plan: steps.map(step => ({ step: clip(step.step, stepNameLimit), status: step.status })),
      planPartial: steps.length !== params.plan.length || steps.some(step => step.step.length > stepNameLimit) };
  }
  if (method !== 'item/completed' || params.truncated) return;
  return reportedSnapshot(params.item);
}

function reportedSnapshot(item) {
  if (item?.type !== 'agentMessage' || item.delivery === 'async' || item.phase !== 'commentary' ||
      item.truncated || typeof item.text !== 'string' || !item.text.startsWith('CB_STEPS_V1\n') ||
      item.text.length > progressEventPageBytes || Buffer.byteLength(item.text) > progressEventPageBytes) return;
  const lines = item.text.split('\n').slice(1);
  if (lines.at(-1) === '') lines.pop();
  if (!lines.length) return;
  const overLimit = lines.length > progressStepLimit;
  const reportedSteps = [];
  let hasBlocker = false;
  for (const line of lines) {
    const match = /^\[([x> !])\] (.+)$/u.exec(line);
    if (!match) return;
    const [, marker, label] = match;
    const blocked = marker === '!';
    const [step, blockerReason, extra] = blocked ? label.split(' | ') : [label];
    if (!safeStepText(step, stepNameLimit, stepNamePattern) || (blocked &&
        (hasBlocker || extra !== undefined || blockerReason === undefined ||
          !safeStepText(blockerReason, blockerReasonLimit, blockerReasonPattern)))) return;
    hasBlocker ||= blocked;
    const status = marker === 'x' ? 'completed' : marker === ' ' ? 'pending' : 'inProgress';
    if (!overLimit) reportedSteps.push({ step, status, ...(blocked && { blocked, blockerReason }) });
  }
  // Recognize a whole over-limit update without projecting any of its rows.
  return overLimit ? { reportedStepsOverLimit: true } : { reportedSteps };
}

function applySteps(view, snapshot, sequence) {
  if (snapshot.planTruncated) {
    delete view.reportedSteps;
    view.planTruncated = true;
  } else if (snapshot.plan) {
    delete view.reportedSteps;
    delete view.planTruncated;
    Object.assign(view, snapshot);
  } else {
    if (view.plan || view.planTruncated) return;
    if (snapshot.reportedSteps) view.reportedSteps = snapshot.reportedSteps;
  }
  if (snapshot.reportedStepsOverLimit) view.reportedStepsOverLimit = true;
  else delete view.reportedStepsOverLimit;
  view.stepSequence = sequence;
}

// Keep internal history and diagnostics out of the model-facing progress payload.
export function progressFacts(view) {
  const facts = {};
  for (const key of ['state', 'scope', 'status', 'pendingApprovals', 'waiting', 'waitingResponding', 'plan', 'reportedSteps', 'reportedStepsOverLimit', 'historicalReportedSteps', 'historyGapExcluded', 'lastExecutorReport',
    'deviceId', 'admissionGeneration', 'activeTurnVerified', 'pageRequest', 'reportPrefixVerified', 'task', 'overall', 'goal', 'nativeObservation',
    'stepSequence', 'stepsRecovered', 'planTruncated', 'planStale', 'planPartial', 'windowLossVerified', 'activity', 'verification', 'cursor', 'continuation',
    'nativeError', 'nativeErrorDetails', 'terminalUnconfirmed', 'resultRequest', 'reportPending']) {
    if (own(view, key)) facts[key] = view[key];
  }
  if (['eventScope', 'eventPages', 'checkpoint', 'nativeItems', 'windowChanged', 'binding'].includes(view.historyBlocked)) {
    facts.historyBlocked = view.historyBlocked;
  }
  if (view.terminalUnconfirmed && terminal.has(view.status)) {
    facts.provisionalTerminal = view.status;
    facts.status = 'unknown';
  }
  if (Array.isArray(view.notices)) facts.notices = view.notices.filter(code =>
    ['gap', 'eventTruncated', 'eventMore', 'threadFault', 'conflictingStatus', 'conflictingDuration', 'nativeError'].includes(code));
  if (facts.state === 'ready' && terminal.has(facts.status) && time(view.durationMs) &&
      (view.durationSource === 'native' || view.durationSource === 'timestamps') &&
      !facts.notices?.includes('conflictingDuration')) {
    facts.durationMs = view.durationMs;
    facts.durationSource = view.durationSource;
  }
  if (facts.state === 'ready' && facts.status === 'inProgress' && !facts.nativeError &&
      !facts.notices?.includes('threadFault') && time(view.startedAt) && view.startedAt > 0) {
    const age = Date.now() - view.startedAt * 1000;
    if (time(age)) facts.elapsedMsAtRead = age;
  }
  if (facts.status === 'unknown' || facts.state !== 'ready' || facts.notices?.includes('threadFault')) {
    if (facts.plan || facts.reportedSteps) facts.planStale = true;
    if (facts.verification) facts.verification = { ...facts.verification, prior: true };
  }
  return facts;
}

// The signed event cursor is the admission-generation anchor. Never accept a
// continuation without validating that exact cursor through the normal receive.
export function progressContinuations() {
  const key = randomBytes(32);
  const mac = body => createHmac('sha256', key).update('codex-progress-history-v1\0').update(body).digest('base64url');
  return {
    itemKey(scope, id) {
      return createHmac('sha256', key).update('codex-progress-item-v1\0').update(JSON.stringify([scope, id])).digest('base64url');
    },
    seal(scope, cursor, history) {
      const body = Buffer.from(JSON.stringify({
        scope, cursor, history, expires: Date.now() + progressContinuationTtlMs
      })).toString('base64url');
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

const reportLifetimeMs = 86_400_000;
export const reportTaskNumberPattern = /^CB-[A-Za-z0-9_-]{16}$/;
// Public correlation label. A numbered check still needs the original ref and scope.
export function reportTaskNumber(ref) {
  return 'CB-' + createHash('sha256').update('codex-progress-task-number-v1\0').update(ref).digest('base64url').slice(0, 16);
}

// An offer expires on its original signed deadline, including after registration.
// Bind the opaque MAC to the v2 template, admission-local source and exact task.
export function reportOffers() {
  const key = randomBytes(32);
  const sign = (source, scope, ref, expires, unread) => createHmac('sha256', key)
    .update('codex-progress-report-offer-v2\0')
    .update(JSON.stringify(['progress-v2', source, scope, ref, expires, unread])).digest('base64url');
  return {
    lease(offer, mountId) {
      return createHmac('sha256', key).update('codex-progress-report-lease-v1\0')
        .update(JSON.stringify([offer, mountId])).digest('base64url');
    },
    issue(source, scope, unread) {
      const ref = randomUUID(), expires = String(Date.now() + reportLifetimeMs);
      return { version: 1, ref, offer: expires + '.' + sign(source, scope, ref, expires, unread) };
    },
    verify(source, scope, ref, token) {
      if (!/^\d{13}\.[A-Za-z0-9_-]{43}$/.test(token)) return;
      const [expires, tag] = token.split('.');
      for (const unread of [false, true]) {
        if (timingSafeEqual(Buffer.from(tag), Buffer.from(sign(source, scope, ref, expires, unread)))) {
          return { expires: Number(expires), unread };
        }
      }
    }
  };
}

// Optional storage cannot hold up a normal progress read. Read the binding
// last, even when a handoff supplies the Turn association.
export async function reportTaskMatches({ task, expectedDeviceId: deviceId, threadId, turnId }, cwd, stores) {
  if (!task) return true;
  const { projectId, taskKey, bindingRevision } = task;
  async function lookup() {
    const handoff = await stores.handoffs.read({ ...task, deviceId, cwd, threadId });
    if (handoff.state !== 'notFound' && (handoff.state !== 'found' || handoff.needsReconciliation !== false)) return false;
    const row = await stores.registry({ action: 'lookup', projectId, taskKey, cwd });
    const b = row.binding;
    return row.state === 'found' && b?.projectId === projectId && b.taskKey === taskKey &&
      b.deviceId === deviceId && b.cwd === cwd && b.threadId === threadId &&
      b.revision === bindingRevision && b.status !== 'archived' &&
      (b.lastTurnId === turnId || handoff.record?.hostReport?.evidence.some(e =>
        e.threadId === threadId && e.turnId === turnId) === true);
  }
  let timer;
  try {
    return await Promise.race([lookup(), new Promise(resolve => { timer = setTimeout(resolve, 1500, false); })]);
  } catch { return false; }
  finally { clearTimeout(timer); }
}

function observeDuration(turn, view, notices) {
  if (notices.has('conflictingDuration')) return;
  if (time(turn.durationMs)) {
    if (view.durationSource === 'native' && view.durationMs !== turn.durationMs) {
      notices.add('conflictingDuration');
      delete view.durationMs;
      delete view.durationSource;
      return;
    }
    view.durationMs = turn.durationMs;
    view.durationSource = 'native';
    return;
  }
  if (time(view.durationMs)) return;
  // The native Turn timestamps are Unix seconds. Item timestamps are separate fields.
  const { startedAt, completedAt } = turn;
  if (!time(startedAt) || !time(completedAt)) return;
  const milliseconds = (completedAt - startedAt) * 1000;
  if (time(milliseconds)) {
    view.durationMs = milliseconds;
    view.durationSource = 'timestamps';
  }
}

function observeStart(view, startedAt) {
  if (!time(startedAt) || startedAt === 0 || !time(startedAt * 1000)) return;
  // Conflicting native timestamps cannot anchor an elapsed estimate.
  view.startedAt = view.startedAt === undefined || view.startedAt === startedAt ? startedAt : null;
}

function finalMessage(item) {
  if (item?.type !== 'agentMessage' || item.delivery === 'async' || item.phase !== 'final_answer' ||
      typeof item.text !== 'string' || !item.text.trim()) return undefined;
  const text = clip(item.text, 1000);
  return text.trim() ? { text, truncated: text.length < item.text.length } : undefined;
}

function turnEvidence(turn, view, notices) {
  if (terminal.has(turn.status)) {
    if (terminal.has(view.status) && view.status !== turn.status) {
      notices.add('conflictingStatus');
      view.status = 'unknown';
    } else if (!notices.has('conflictingStatus')) {
      view.status = turn.status;
      observeDuration(turn, view, notices);
    }
    view.nativeError ||= turn.status === 'failed' || !!turn.error;
    if (turn.status === 'failed' && turn.error?.reason && !notices.has('conflictingStatus')) {
      view.nativeErrorDetails = turn.error;
    }
    if (Array.isArray(turn.items)) {
      view.result ??= finalMessage(turn.items.findLast(item => finalMessage(item)));
    }
  } else if (turn.status === 'inProgress' && !terminal.has(view.status) && !notices.has('conflictingStatus')) {
    view.status = 'inProgress';
    observeStart(view, turn.startedAt);
  }
}

function loseActivityContinuity(activity) {
  if (!activity) return;
  activity.open.clear();
  activity.incomplete = true;
}

function observeActivity(activity, itemKey, id, event, sequence) {
  if (!activity) return;
  const observation = { kind: event.kind, phase: event.phase, sequence };
  activity.last = observation;
  // The event window is already sanitized. An altered or missing ID cannot pair native events.
  if (typeof id !== 'string' || !id || id.length > 512 || id.includes('[REDACTED]') || id.includes('[TRUNCATED]')) {
    loseActivityContinuity(activity);
    return;
  }
  const key = itemKey(id);
  const previous = activity.open.get(key);
  if (previous && previous.kind !== event.kind) {
    loseActivityContinuity(activity);
    return;
  }
  activity.open.delete(key);
  if (event.phase === 'finished' || (event.status !== undefined && event.status !== 'inProgress')) return;
  if (activity.open.size === activeItemLimit) {
    loseActivityContinuity(activity);
    return;
  }
  activity.open.set(key, observation);
}

function sealCheckpoint(reads, scope, checkpoint) {
  const cursor = 'progress:' + createHash('sha256').update(JSON.stringify([scope, checkpoint])).digest('base64url');
  const continuation = reads.seal(cursor, checkpoint);
  return continuation ? { cursor, continuation } : undefined;
}

function eventEvidence(page, scope, view, notices, activity, { itemKey, nativeBeforeReport }) {
  let verified = false;
  const windowGap = (page.windowGap ?? page.gap) === true;
  // Only an actual complete update after the loss can clear uncertainty for the next read.
  let planUncertain = windowGap ? true : undefined;
  function readSteps(entry, prior) {
    if (prior) {
      // A report rejected on arrival cannot become eligible after eviction and a later Turn.
      if (prior.sequence <= (view.stepSequence ?? -1)) return;
      if (prior.cleared) applySteps(view, { plan: [], planPartial: false }, prior.sequence);
      else if (prior.truncated) applySteps(view, { planTruncated: true }, prior.sequence);
      else if (!view.plan && !view.planTruncated) {
        // An evicted replacement cannot lend its sequence to an older native list.
        delete view.reportedSteps;
        delete view.reportedStepsOverLimit;
        view.stepSequence = prior.sequence;
      }
      planUncertain = true;
      return;
    }
    const snapshot = stepSnapshot(entry.message);
    if (!snapshot) {
      const { params } = entry.message;
      const item = params.item;
      if ((params.truncated || item?.truncated) && item?.type === 'agentMessage' && item.phase === 'commentary' &&
          item.delivery !== 'async' && item.text?.startsWith?.('CB_STEPS_V1\n') &&
          view.reportedSteps?.some(step => step.blocked)) planUncertain = true;
      return;
    }
    applySteps(view, snapshot, entry.sequence);
    const afterGap = page.windowGap === true && time(page.window?.first) && entry.sequence >= page.window.first;
    if (!snapshot.planPartial && !snapshot.reportedStepsOverLimit && (!windowGap || afterGap)) planUncertain = false;
  }
  const windowTerminalGap = terminal.has(view.status) && page.windowGap === true;
  let terminalGap = terminal.has(view.status) && windowGap && !windowTerminalGap;
  if (windowGap) {
    notices.add('gap');
    loseActivityContinuity(activity);
  }
  for (const entry of page.messages) {
    const { method, params } = entry.message ?? {};
    if (entry.truncated) {
      if (method === 'turn/plan/updated' && params?.threadId === scope.threadId &&
          params.turnId === scope.turnId && time(entry.sequence)) {
        applySteps(view, { planTruncated: true }, entry.sequence);
      }
      if (params?.turnId === undefined || params.turnId === scope.turnId) {
        notices.add('gap');
        notices.add('eventTruncated');
        planUncertain = true;
        loseActivityContinuity(activity);
        terminalGap ||= !entry.displayOnly && terminal.has(view.status);
      }
      continue;
    }
    if (params?.threadId !== scope.threadId || !time(entry.sequence)) continue;
    if (method === 'bridge/eventGap' || method === 'bridge/threadUncertain') {
      if (params.turnId === undefined || params.turnId === scope.turnId) {
        notices.add('gap');
        planUncertain = true;
        loseActivityContinuity(activity);
        terminalGap ||= terminal.has(view.status);
      }
      continue;
    }
    const lifecycle = method === 'turn/started' || method === 'turn/completed';
    if ((lifecycle ? params.turn?.id : params.turnId) !== scope.turnId ||
        (lifecycle && own(params, 'turnId') && params.turnId !== scope.turnId)) continue;
    let event;
    if (lifecycle) {
      // Only the native completion notification can supply terminal status here.
      if (method === 'turn/completed') turnEvidence(params.turn, view, notices);
      else if (params.turn.status === 'inProgress') observeStart(view, params.turn.startedAt);
      event = { kind: method === 'turn/started' ? 'turnStarted' : 'turnCompleted' };
    } else if (method === 'turn/plan/updated' && Array.isArray(params.plan)) {
      readSteps(entry);
      event = { kind: 'planUpdated' };
    } else if ((method === 'item/started' || method === 'item/completed') && itemKinds.has(params.item?.type)) {
      event = { kind: params.item.type, phase: method === 'item/started' ? 'started' : 'finished',
        ...(itemStatuses.has(params.item.status) && { status: params.item.status }) };
      observeActivity(activity, itemKey, params.item.id, event, entry.sequence);
      if (method === 'item/completed') {
        const prior = nativeBeforeReport?.(entry.message);
        if (prior || (!view.plan && !view.planTruncated)) readSteps(entry, prior);
        view.result = finalMessage(params.item) ?? view.result;
        if (params.item.type === 'commandExecution' && ['completed', 'failed'].includes(params.item.status) &&
            Number.isSafeInteger(params.item.exitCode)) {
          view.verification = { exitCode: params.item.exitCode };
        }
      }
    } else if (method === 'error') {
      if (params.willRetry !== true) {
        view.nativeError = true;
        if (params.willRetry === false && params.error?.reason) view.nativeErrorDetails ??= params.error;
      }
      event = { kind: 'nativeError', ...(params.willRetry === true && { willRetry: true }) };
    }
    if (event) {
      verified = true;
      view.events.push({ sequence: entry.sequence, ...event });
    }
  }
  view.events = view.events.slice(-8);
  return { verified, terminalGap, windowTerminalGap, planUncertain };
}

function historyPage(receipt, notices) {
  if (receipt.state === 'pending') notices.add('historyPending');
  else if (receipt.state === 'partial' || receipt.truncated || receipt.result?.truncated) notices.add('historyPartial');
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
    const matches = result.data.filter(turn => turn?.id === turnId);
    if (matches.length > 1) {
      notices.add('conflictingStatus');
      return;
    }
    if (matches[0]?.truncated) {
      notices.add('historyPartial');
      return;
    }
    if (matches.length) return matches[0];
    const cursor = result.nextCursor;
    if (!cursor) return;
    if (remaining === 1 || !supports(method, 'cursor') || typeof cursor !== 'string' || cursor === params.cursor) {
      notices.add('historyMore');
      return;
    }
    params.cursor = cursor;
  }
}

// Inspect only the head of an explicitly newest-first native item read. Earlier
// pages cannot replace a missing or malformed latest report. Never synthesize events.
function historicalEvidence(entries, turnId, status) {
  if (entries.length > 8) return;
  let latest, newer, command, commandCount = 0;
  const ids = new Set();
  for (const entry of entries) {
    if (entry?.turnId !== turnId || !entry.item || entry.truncated) return;
    const { item, startedAtMs, completedAtMs } = entry;
    const isCommand = item.type === 'commandExecution';
    if (!isCommand && (item.type !== 'agentMessage' || item.delivery === 'async' || item.phase !== 'commentary')) continue;
    if (item.truncated || (!isCommand && typeof item.text !== 'string')) return;
    if (!isCommand && !item.text.includes('CB_STEPS_V1')) continue;
    if (typeof item.id !== 'string' || !item.id || ids.has(item.id) ||
        (startedAtMs != null && !time(startedAtMs)) ||
        (completedAtMs != null && !time(completedAtMs)) ||
        (time(startedAtMs) && time(completedAtMs) && startedAtMs > completedAtMs)) return;
    ids.add(item.id);
    if (isCommand) {
      commandCount++;
      command = item;
      continue;
    }
    if (status !== 'completed' && !time(completedAtMs)) return;
    const stamp = completedAtMs ?? startedAtMs;
    if (time(newer) && time(stamp) && stamp >= newer) return;
    if (time(stamp)) newer = stamp;
    const report = reportedSnapshot(item)?.reportedSteps;
    if (!report) return;
    latest ??= report;
  }
  // A complete list and a command result are independent historical facts.
  const exit = commandCount === 1 && ['completed', 'failed'].includes(command.status) &&
    Number.isSafeInteger(command.exitCode);
  if (latest || exit) return { ...(latest && { historicalReportedSteps: latest }),
    ...(exit && { verification: { exitCode: command.exitCode, prior: true } }) };
}

async function historyResult({ threadId, turnId }, { query, supports }, notices, resume, inspect) {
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
  if (latestFirst && params.sortDirection === 'desc' && !params.cursor) inspect?.(page.data, params);
  const entries = latestFirst ? page.data : page.data.slice().reverse();
  for (const entry of entries) {
    if (entry.turnId !== turnId) continue;
    const result = finalMessage(entry.item);
    if (result) return result;
  }
  if (page.nextCursor) notices.add('historyMore');
}

function lastExecutorReport(entries, turnId) {
  if (entries.length > 8) return;
  const ids = new Set();
  let newer = Infinity;
  let sawReport = false;
  for (const entry of entries) {
    const item = entry?.item;
    if (entry?.turnId !== turnId || entry.truncated || !item || item.truncated || item.type === 'plan' ||
        typeof item.id !== 'string' || !item.id || ids.has(item.id) ||
        !time(entry.completedAtMs) || entry.completedAtMs > newer ||
        (entry.startedAtMs != null && (!time(entry.startedAtMs) || entry.startedAtMs > entry.completedAtMs)) ||
        item.status === 'inProgress' || (!sawReport && ['failed', 'declined', 'interrupted'].includes(item.status))) return;
    ids.add(item.id);
    newer = entry.completedAtMs;
    if (item.type === 'agentMessage' && item.phase === 'commentary' && item.delivery !== 'async' &&
        item.text?.includes?.('CB_STEPS_V1')) sawReport = true;
  }
  return historicalEvidence(entries, turnId, 'completed')?.historicalReportedSteps;
}

// A bounded projection of the existing event window and history. It owns no Turn or cursor storage.
export async function readProgress(scope, cursor, reads, resume) {
  const { epoch, threadId, turnId } = scope;
  const readWindow = cursor => reads.receive({ epoch, threadId, cursor, limit: 16, waitMs: 0, detail: 'key' });
  const eventCursor = resume?.eventCursor ?? cursor;
  const activity = reads.itemKey && {
    open: new Map(resume?.activity?.open),
    last: resume?.activity?.last,
    incomplete: resume?.activity?.incomplete ?? (eventCursor !== undefined && !resume?.activity)
  };
  const wasActive = reads.active();
  let page = await readWindow(eventCursor);
  const view = { state: 'ready', scope, status: 'unknown', events: [], cursor: page.nextCursor };
  if (resume?.startedAt !== undefined) view.startedAt = resume.startedAt;
  if (resume?.nativeError === true || resume?.nativeErrorDetails) view.nativeError = true;
  if (resume?.nativeErrorDetails) view.nativeErrorDetails = resume.nativeErrorDetails;
  const notices = new Set();
  if (resume?.conflict) notices.add('conflictingStatus');
  if (resume?.durationConflict) notices.add('conflictingDuration');
  if (resume?.terminal) {
    const { status, error, durationMs, durationSource } = resume.terminal;
    turnEvidence({ status, error }, view, notices);
    if (terminal.has(view.status) && !notices.has('conflictingDuration') && time(durationMs) &&
        (durationSource === 'native' || durationSource === 'timestamps')) {
      Object.assign(view, { durationMs, durationSource });
    }
  }
  if (resume?.plan) {
    view.plan = resume.plan;
    view.planPartial = resume.planPartial === true;
  } else if (resume?.reportedSteps) view.reportedSteps = resume.reportedSteps;
  if (resume?.reportedStepsOverLimit) view.reportedStepsOverLimit = true;
  if (resume?.planTruncated) view.planTruncated = true;
  if (time(resume?.stepSequence)) view.stepSequence = resume.stepSequence;
  let verified = !!resume?.terminal || resume?.conflict === true;
  let terminalGap = resume?.terminalGap === true;
  let historyGap = resume?.historyGap === true;
  let planUncertain = resume?.planUncertain === true;
  let windowLoss = resume?.terminal?.windowLoss === true;
  let lastReportWindowGap = resume?.lastReportWindowGap === true;
  const cursors = new Set([eventCursor]);
  let checkedLateCompletion = false;
  // A gap is lost or truncated evidence. hasMore is a bounded unread suffix.
  for (let count = 0; ; count++) {
    if (page.threadFault) notices.add('threadFault');
    // Restore evicted steps only as history. Never advance the event cursor or verify a Turn from them.
    if (page.windowGap) {
      windowLoss = true;
      lastReportWindowGap = true;
      const retained = reads.retainedSteps?.();
      if (retained && retained.sequence < page.window?.first) applySteps(view, retained.snapshot, retained.sequence);
    }
    const evidence = eventEvidence(page, scope, view, notices, activity, reads);
    planUncertain = evidence.planUncertain ?? planUncertain;
    historyGap ||= evidence.windowTerminalGap;
    verified ||= evidence.verified;
    terminalGap ||= evidence.terminalGap;
    view.cursor = page.nextCursor;
    if (count === 2 || typeof page.nextCursor !== 'string') break;
    if (page.hasMore) {
      if (cursors.has(page.nextCursor)) break;
    } else {
      // Completion may arrive while receive returns the last window. Use a spare page once.
      if (checkedLateCompletion || !wasActive || reads.active() || terminal.has(view.status) ||
          notices.has('threadFault') || notices.has('conflictingStatus')) break;
      checkedLateCompletion = true;
    }
    cursors.add(page.nextCursor);
    page = await readWindow(page.nextCursor);
  }
  if (page.hasMore) notices.add('eventMore');
  // A running cursor may already have crossed the loss. Carry only that fact,
  // and use it solely for a separately witnessed completion.
  const noSteps = !view.plan && !view.planTruncated && !view.reportedSteps && !time(view.stepSequence);
  const ownWindow = reads.historySteps && noSteps && !terminalGap && (windowLoss || resume?.runningLoss) &&
    reads.completedSteps?.();
  if (ownWindow) windowLoss = true;
  if (windowLoss) notices.add('gap');
  const lostEvents = notices.has('eventTruncated') || notices.has('gap');
  if (page.hasMore || lostEvents || planUncertain || view.planTruncated) {
    view.planStale = true;
    if (view.verification) view.verification.prior = true;
  }
  if (view.reportedStepsOverLimit) view.planStale = true;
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
  const reconcile = historyGap && !page.hasMore && !notices.has('threadFault') && !notices.has('conflictingStatus');
  const checkTurn = resume?.method === turns || reconcile ||
    (!resume?.method && !terminal.has(view.status) && !notices.has('conflictingStatus') && !reads.active());
  let ownHistory = false;
  if (checkTurn || (ownWindow && !page.hasMore && !resume?.method)) {
    const turn = await historyTurn(scope, history, notices, resume?.method === turns ? resume : undefined);
    // Extra confirmation is for display only. Never promote a terminal status from it.
    ownHistory = ownWindow && turn?.status === 'completed' && turn.error == null &&
      (turn.items === undefined || (Array.isArray(turn.items) && !turn.items.some(item => item?.type === 'plan' || item?.truncated))) &&
      !(view.durationSource === 'native' && time(turn.durationMs) && view.durationMs !== turn.durationMs);
    if (checkTurn && turn) {
      verified = true;
      turnEvidence(turn, view, notices);
      if (reconcile && terminal.has(turn.status)) historyGap = false;
    }
  }
  if (reads.active()) {
    verified = true;
    if (!terminal.has(view.status) && !notices.has('conflictingStatus')) view.status = 'inProgress';
  } else if (view.status === 'inProgress') {
    // History can verify a Turn without verifying that it is still running.
    view.status = 'unknown';
  }
  // An unread suffix delays inspection. Preserve only permission to recheck,
  // never a list or a gap exemption. Re-evaluate both windows on the final page.
  const candidate = reads.historySteps && verified && terminal.has(view.status) && noSteps &&
    !terminalGap && (!view.events.length || ownWindow);
  const safeLoss = candidate && windowLoss && notices.has('gap') &&
    [...notices].every(code => code === 'gap' || code === 'eventMore') &&
    (reads.unrelatedPrefix?.() || (ownWindow && (page.hasMore || (ownHistory && view.status === 'completed'))));
  const inspectHistory = candidate && (!resume?.terminal || resume.terminal.inspectHistory) &&
    (page.hasMore || !historyGap) && (safeLoss || (!notices.size && !planUncertain));
  // A provisional terminal checkpoint must not stand in for a fresh Turn
  // confirmation after the remaining pages have been consumed.
  if (inspectHistory && page.hasMore) historyGap = true;
  const inspect = inspectHistory && !page.hasMore
    ? entries => {
      if (ownWindow && entries.some(entry => entry?.item?.type === 'plan')) return;
      const evidence = historicalEvidence(entries, turnId, view.status);
      if (!ownWindow) view.historical = evidence;
      else if (evidence?.historicalReportedSteps) {
        view.stepsOnly = true;
        view.historical = { historicalReportedSteps: evidence.historicalReportedSteps };
      }
    } : undefined;
  // Reuse the existing item read. The native terminal observation is independent
  // of this report, and no part of this report goes into the checkpoint.
  const onlyWindowNotices = () => !notices.size || (notices.size === 1 && notices.has('gap'));
  const inspectLastReport = reads.lastReportHistory && lastReportWindowGap && verified && view.status === 'completed' &&
    !view.nativeError && !page.hasMore && !terminalGap && !historyGap && !view.plan &&
    !view.planPartial && !view.planTruncated && !view.reportedStepsOverLimit &&
    onlyWindowNotices();
  let lastReport;
  if (!pending && (resume?.method === items || (terminal.has(view.status) && (!view.result || inspect)))) {
    const inspectItems = inspectLastReport ? (entries, params) => {
      inspect?.(entries);
      if (params.threadId === threadId && params.turnId === turnId && params.limit === 8) {
        const steps = lastExecutorReport(entries, turnId);
        const newerReport = view.reportedSteps && view.stepSequence !== resume?.stepSequence;
        if (!newerReport || JSON.stringify(steps) === JSON.stringify(view.reportedSteps)) lastReport = steps;
      }
    } : inspect;
    const result = await historyResult(scope, history, notices, resume?.method === items ? resume : undefined, inspectItems);
    view.result ??= result;
  }
  if (candidate && windowLoss && !view.historical) {
    view.historyBlocked = page.hasMore ? 'eventPages' : !safeLoss ? 'eventScope' :
      !inspect ? 'checkpoint' : 'nativeItems';
  }
  if (verified && reads.readOverall && !notices.has('conflictingStatus') &&
      (terminal.has(view.status) || reads.active())) await reads.readOverall();
  // Admission can be isolated while awaiting history after the last event page.
  if (reads.isolated?.()) notices.add('threadFault');
  const threadFault = notices.has('threadFault');
  const provisional = terminal.has(view.status) && (page.hasMore || terminalGap || historyGap);
  const conflict = notices.has('conflictingStatus');
  if (verified && !provisional && !conflict && !threadFault) {
    if (view.status === 'completed') view.nativeError = false;
    if (view.status === 'completed' || view.status === 'interrupted') delete view.nativeErrorDetails;
  }
  if (!verified) {
    if (!cursor && !page.hasMore && !pending) {
      return { state: 'unavailable', ...(threadFault && { scope }), notices: [...notices] };
    }
    view.state = 'unverified';
  }
  let currentActivity;
  if (activity) {
    const running = view.state === 'ready' && view.status === 'inProgress' && reads.active() && !view.nativeError && !threadFault;
    if (!running) loseActivityContinuity(activity);
    if (running && !page.hasMore && !lostEvents) currentActivity = [...activity.open.values()].at(-1);
    if (running && !page.hasMore && !activity.incomplete && !activity.last) view.activity = null;
  }
  if (reads.seal && typeof view.cursor === 'string') {
    const checkpoint = { eventCursor: view.cursor, ...pending };
    if (page.hasMore) checkpoint.reportUnread = true;
    // Bridge checks its native witness before treating this loss as display-only.
    if (notices.has('eventTruncated') || resume?.reportClipped) checkpoint.reportClipped = true;
    if (reads.historySteps && noSteps && !terminal.has(view.status) && (windowLoss || resume?.runningLoss)) {
      checkpoint.runningLoss = true;
    }
    if (view.startedAt !== undefined && !terminal.has(view.status)) checkpoint.startedAt = view.startedAt;
    if (view.nativeErrorDetails) checkpoint.nativeErrorDetails = view.nativeErrorDetails;
    if (terminal.has(view.status)) checkpoint.terminal = { status: view.status, durationMs: view.durationMs,
      durationSource: view.durationSource, error: view.nativeError === true, ...(inspectHistory && { inspectHistory: true }),
      ...(reads.historySteps && windowLoss && { windowLoss: true }) };
    else if (view.nativeError === true && !view.nativeErrorDetails) checkpoint.nativeError = true;
    // Only the display recheck uses this witness. Do not restore the general gap.
    if (inspectLastReport) checkpoint.lastReportWindowGap = true;
    if (notices.has('conflictingDuration')) checkpoint.durationConflict = true;
    if (view.plan) Object.assign(checkpoint, { plan: view.plan, planPartial: view.planPartial, planUncertain });
    else if (view.reportedSteps) Object.assign(checkpoint, { reportedSteps: view.reportedSteps, planUncertain });
    else if (planUncertain && time(view.stepSequence)) checkpoint.planUncertain = true;
    if (view.planTruncated) checkpoint.planTruncated = true;
    if (view.reportedStepsOverLimit) checkpoint.reportedStepsOverLimit = true;
    if (time(view.stepSequence)) checkpoint.stepSequence = view.stepSequence;
    if (provisional || conflict) Object.assign(checkpoint, { provisional, conflict, terminalGap, ...(historyGap && { historyGap }) });
    if (activity) checkpoint.activity = { open: [...activity.open], last: activity.last, incomplete: activity.incomplete };
    // Keep the existing terminal, history and plan checkpoint if the optional activity facts do not fit.
    let position = sealCheckpoint(reads, scope, checkpoint);
    if (!position && activity) {
      delete checkpoint.activity;
      position = sealCheckpoint(reads, scope, checkpoint);
      currentActivity = undefined;
    }
    if (!position && checkpoint.reportedSteps) {
      delete checkpoint.reportedSteps;
      if (!checkpoint.reportedStepsOverLimit) delete checkpoint.stepSequence;
      position = sealCheckpoint(reads, scope, checkpoint);
    }
    if (position) Object.assign(view, position);
    else {
      delete view.cursor;
      notices.add('historyUnavailable');
    }
  }
  // Keep terminal evidence in the checkpoint without reporting isolated success.
  if (threadFault && (view.status === 'completed' || view.status === 'inProgress')) view.status = 'unknown';
  if (!terminal.has(view.status)) delete view.result;
  const pendingHere = (reads.pending?.() ?? page.pendingRequests)
    .filter(({ params }) => params?.threadId === threadId && params?.turnId === turnId);
  view.pendingApprovals = pendingHere.filter(request => nativeCardKind(request) === 'approval').length;
  if (view.state === 'ready' && view.status === 'inProgress' && reads.active() && !view.nativeError && !threadFault) {
    const actionable = [], responding = [];
    for (const request of pendingHere) {
      let kind = nativeCardKind(request);
      if (kind === 'question') {
        if (request.params.isBlocking !== true) continue;
        kind = 'userInput';
      } else if (kind === 'approval' && elicitationFormModes.has(request.params.mode)) kind = 'form';
      if (kind) (request.responding === true ? responding : actionable).push(kind);
    }
    const priority = ['userInput', 'form', 'url', 'approval'];
    const ready = priority.find(kind => actionable.includes(kind));
    const waiting = ready ?? priority.find(kind => responding.includes(kind));
    if (waiting) {
      view.waiting = waiting;
      if (!ready) view.waitingResponding = true;
    }
  }
  const lastObservedActivity = activity?.last && { ...activity.last, state: 'observed' };
  if (currentActivity && !view.waiting) {
    view.activity = { ...currentActivity, state: 'current' };
    // Bridge may need the last observation if its final event window check invalidates the current item.
    view.lastObservedActivity = lastObservedActivity;
  } else if (lastObservedActivity) view.activity = lastObservedActivity;
  else if (view.waiting) delete view.activity;
  return { ...view, ...(provisional && { terminalUnconfirmed: true }),
    ...(lastReport && !pendingHere.length && onlyWindowNotices() && { lastReport }),
    notices: [...notices] };
}
