import { bridgeVersion } from './deployment.mjs';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { collaborationInstructions, reportLookupMethod, rulesMethod, rulesRevision } from './collaboration-rules.mjs';
import { join } from 'node:path';
import { ReleasedThreads, RpcCapacityError, RpcLedger, ThreadEvents, eventThread } from './messages.mjs';
import { PendingRequests } from './approvals.mjs';
import { BridgeRequestError, queryMethods, callMethods, localCommandCwd } from './boundary.mjs';
import { nativeCardKind, validApprovalContent } from './elicitation.mjs';
import { userInputRequest } from './user-input.mjs';
import { NativeCapacityError, NativeFrameError, NativeWriteSkipped } from './app-server.mjs';
import { nativeErrorDetails, nativeFault } from './diagnostics.mjs';
import { progressContinuations, progressEventPageBytes as receiveBytes, readProgress, reportOffers, reportTaskMatches, reportTaskNumber, reportTaskNumberPattern, stepSnapshot } from './progress.mjs';
import { goalNotifications, ownerBrowserRequest } from './protocol.mjs';
import { admissionList, matchesAdmission, releaseAction, resourceInput, ThreadResources } from './thread-resources.mjs';

const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const rpcError = (code, message) => ({ state: 'error', error: { code, message } });
const error = message => rpcError('requestRejected', message);
const scopeError = message => new BridgeRequestError(message, 'scopeRejected');
const suppress = reason => ({ version: 1, state: 'suppressed', reason });
const reportTerminals = new Set(['completed', 'failed', 'interrupted']);
const leaseHash = lease => createHash('sha256').update(lease).digest();
const reportBudget = 128;
// Allow the terminal report retry interval, up to three 25-second request legs and scheduling margin.
const reportHoldMs = 150_000;
const reportGrantMs = 60_000;
const unsubscribeMethod = 'thread/unsubscribe';
const rules = collaborationInstructions({ deviceRouting: true, taskRegistry: true, progressHtml: true });
const rulesIdentity = Object.freeze({ revision: rulesRevision, digest: createHash('sha256').update(rules, 'utf8').digest('hex') });
const admissionRiskLimit = 32;
const cacheBudget = 32 * 1024 * 1024;
const earlyTurnSlots = 32;
const earlyTurnBytes = 64 * 1024;
// Reserve a separate sub-budget for early payloads and their bounded gap indexes.
const earlyCacheBudget = 3 * 1024 * 1024;
const releaseStatuses = new Set(['notLoaded', 'notSubscribed', 'unsubscribed']);
const notificationTurnId = ({ method, params }) =>
  method === 'turn/started' || method === 'turn/completed' ? params?.turn?.id : params?.turnId;
const eventScope = risk => risk ? { eventScope: 'turnOnly', eventScopeReason: risk } : {};
class ThreadReleaseBlocked extends Error {}
const isolatedThread = () => ({ state: 'error', error: {
  code: 'threadUncertain', message: 'Thread is read-only for this epoch; reconcile native history'
} });
const isolatedTurnOutcome = () => ({ state: 'unknown', error: {
  code: 'threadUncertain', message: 'Thread became uncertain after dispatch; inspect native history before any new action'
} });
const threadLocalNotifications = new Set([
  'thread/name/updated', 'thread/tokenUsage/updated', 'turn/diff/updated', 'turn/plan/updated',
  'item/started', 'item/completed', 'item/agentMessage/delta', 'item/plan/delta',
  'item/commandExecution/outputDelta', 'item/commandExecution/terminalInteraction',
  'item/fileChange/outputDelta', 'item/fileChange/patchUpdated', 'item/mcpToolCall/progress',
  'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded'
]);
// These notifications cannot supply or clear a plan, complete an item or set
// a Turn outcome. Without a Turn ID exclude only their effect on historical
// display. Never infer an owner or use this exception for report registration.
const historyNeutral = new Set([
  'thread/started', 'thread/name/updated', 'thread/status/changed', 'thread/tokenUsage/updated',
  'item/agentMessage/delta', 'item/commandExecution/outputDelta', 'item/fileChange/outputDelta',
  'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded'
]);
function historyScope(message, bytes) {
  const { method, params } = message;
  if (bytes > receiveBytes - 64 || params.truncated || params.item?.truncated) return;
  if (params.turnId == null && historyNeutral.has(method)) return null;
  if (!threadLocalNotifications.has(method) && method !== 'turn/started' && method !== 'turn/completed') return;
  const id = notificationTurnId(message);
  if (typeof id === 'string' && id && id.length <= 512 && !id.includes('[REDACTED]') &&
      !id.includes('[TRUNCATED]') && (params.turnId === undefined || params.turnId === id)) return id;
}
// A same-Turn eviction can leave the independent executor list intact, but
// only if we observed the whole lifecycle without any competing step source.
function observeStepWindow(window, message, bytes) {
  const id = historyScope(message, bytes);
  const { method, params: { turn, item } } = message;
  if (id === null) return true;
  if (!id || turn?.truncated || turn?.error != null || turn?.items?.length) return false;
  if (method === 'turn/started') {
    if (window.turnId || turn.status !== 'inProgress') return false;
    window.turnId = id;
    return true;
  }
  if (id !== window.turnId) return false;
  if (historyNeutral.has(method)) return true;
  if (window.completed) return false;
  if (method === 'turn/completed') {
    window.completed = turn.status === 'completed';
    return window.completed;
  }
  if (method === 'item/started' || method === 'item/completed') {
    if (item?.type === 'agentMessage') return typeof item.text === 'string' && !item.text.includes('CB_STEPS_V1');
    return ['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'reasoning', 'userMessage'].includes(item?.type);
  }
  return method === 'turn/diff/updated' || method === 'item/mcpToolCall/progress';
}
// Only known, scoped progress records may roll out of a reporting window.
// The receipt and active admission are checked independently of this witness.
function observeReportEvent(window, message, bytes, displayOnly, sequence) {
  const { method, params, source } = message;
  if (bytes > receiveBytes - 64) {
    if (!displayOnly) {
      window.blocked = true;
      return false;
    }
    window.displayClipped = true;
  }
  if (method === 'thread/status/changed') {
    return params.status?.type === 'idle' || (params.status?.type === 'active' && Array.isArray(params.status.activeFlags));
  }
  if (method === 'serverRequest/resolved' || (method === 'bridge/pendingRequest' && source === 'bridge')) return !!window.turnId;
  const id = notificationTurnId(message);
  if (method === 'turn/started') {
    if (params.turn?.status !== 'inProgress' || params.turn.error != null ||
        (params.turnId !== undefined && params.turnId !== id)) return false;
  } else if (method === 'turn/completed') {
    if (params.turnId !== undefined && params.turnId !== id || !reportTerminals.has(params.turn?.status)) return false;
  } else if (method === 'error') {
    if (typeof params.error?.message !== 'string' || typeof params.willRetry !== 'boolean') return false;
  } else if (!threadLocalNotifications.has(method)) return false;
  if (!id || typeof id !== 'string') return false;
  window.turnId ??= id;
  if (window.turnId !== id) return false;
  if (method === 'turn/started') window.startSequence ??= sequence;
  return true;
}
function fields(value, allowed) {
  if (!object(value) || Object.keys(value).some(k => !allowed.includes(k))) throw new BridgeRequestError('Unsupported Bridge parameter');
}
function identifier(v) {
  if (typeof v !== 'string' || !v || v.length > 512) throw new BridgeRequestError('Invalid identifier');
  return v;
}
function threadArtifactDirectory(root, threadId) {
  const hash = createHash('sha256').update(threadId).digest('hex').slice(0, 24);
  return join(root, `thread-${hash}`);
}
// Best-effort secret filtering; this cannot recognize every arbitrary secret printed by an agent.
export function createSanitizer(secrets = []) {
  const known = [...new Set(secrets.filter(s => typeof s === 'string' && s.length >= 8))].sort((a, b) => b.length - a.length);
  const secretKey = /^(?:authorization|cookie|set-cookie|password|credentials?|secret|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|control_plane_api_key|openai_api_key|openai_admin_key|g01_poc_token|(?:x-)?codex[-_]bridge[-_]token)$/i;
  const string = v => {
    for (const s of known) v = v.replaceAll(s, '[REDACTED]');
    return v.replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi, 'Bearer [REDACTED]')
      .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, '[REDACTED]');
  };
  function sanitize(v, depth = 0) {
    if (depth > 64) return '[TRUNCATED]';
    if (typeof v === 'string') return string(v);
    if (JSON.isRawJSON(v)) return v.rawJSON;
    if (Array.isArray(v)) return v.map(x => sanitize(x, depth + 1));
    if (object(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [string(k), secretKey.test(k) ? '[REDACTED]' : sanitize(x, depth + 1)]));
    return v;
  }
  return sanitize;
}
function nativeError(r, stage) {
  const data = r?.error.data;
  const inputTooLarge = r?.error.code === -32602 && data?.input_error_code === 'input_too_large' &&
    Number.isSafeInteger(data.max_chars) && data.max_chars > 0 &&
    Number.isSafeInteger(data.actual_chars) && data.actual_chars > data.max_chars;
  return { state: 'error', error: { category: 'nativeError', ...(stage && { stage }),
    ...(Number.isSafeInteger(r?.error.code) && { code: r.error.code }),
    ...(inputTooLarge ? {
      reason: 'inputTooLarge',
      message: `Codex App Server rejected ${data.actual_chars} input characters. It allows up to ${data.max_chars}.`
    } : {
      message: r ? 'Native request failed' : 'Native Thread scope could not be verified',
      ...(r && nativeErrorDetails({ message: r.error.message, codexErrorInfo: data?.codexErrorInfo }))
    }) } };
}
class NativePreflightError extends Error {
  constructor(reply) {
    super('Native Thread preflight failed');
    this.outcome = nativeError(reply, 'preflight');
  }
}
const unknownWrite = () => ({ state: 'unknown', error: {
  message: 'Native result or scope could not be verified. Reconcile with scoped native history or the local Codex session before any new action. Do not replay the write.'
} });
const nativePageMethods = new Set(['thread/list', 'thread/loaded/list', 'thread/turns/list', 'thread/items/list', 'model/list']);
const publicTurnError = error => nativeErrorDetails(error) ?? {
  message: 'Codex reported a task error. Open the local Codex session on the Bridge machine for details.'
};
const pick = (source, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]));
const goalStatuses = new Set(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']);

function publicGoal(goal) {
  if (!goalStatuses.has(goal?.status)) return;
  const facts = { threadId: goal.threadId, status: goal.status };
  for (const key of ['tokenBudget', 'tokensUsed', 'timeUsedSeconds', 'createdAt', 'updatedAt']) {
    if (Number.isSafeInteger(goal[key]) && goal[key] >= 0) facts[key] = goal[key];
  }
  if (goal.tokenBudget === null) facts.tokenBudget = null;
  return facts;
}

function goalIdentity(goal) {
  if (!publicGoal(goal) || !Number.isSafeInteger(goal.createdAt) || goal.createdAt < 0 ||
      typeof goal.objective !== 'string' || !goal.objective.length ||
      !(goal.tokenBudget === null || Number.isSafeInteger(goal.tokenBudget))) return;
  return createHash('sha256').update(JSON.stringify([goal.threadId, goal.createdAt, goal.objective, goal.tokenBudget])).digest('hex');
}

function publicItem(item) {
  if (item?.type === 'dynamicToolCall' && item.tool === 'test_owner_browser') {
    return pick(item, ['id','type','status','success','durationMs']);
  }
  if (item?.type === 'mcpToolCall') {
    // Native history cannot reliably link an MCP item to an elicitation, including
    // after resolution or across process epochs. Expose only its status and timing.
    return pick(item, ['id', 'type', 'status', 'startedAtMs', 'completedAtMs', 'durationMs']);
  }
  if (item?.type === 'fileChange') {
    const { id, type, status } = item;
    return { id, type, status };
  }
  if (item?.type === 'commandExecution') {
    const { id, type, status, aggregatedOutput, exitCode, durationMs } = item;
    return { id, type, status, aggregatedOutput, exitCode, durationMs };
  }
  return item;
}
const publicTurn = turn => turn && {
  ...turn,
  ...(Array.isArray(turn.items) && { items: turn.items.map(publicItem) }),
  ...(turn.error != null && { error: publicTurnError(turn.error) })
};
const publicThread = thread => Array.isArray(thread?.turns) ? { ...thread, turns: thread.turns.map(publicTurn) } : thread;
function publicResult(method, result) {
  if (method === 'thread/goal/get') {
    if (result.goal == null) return { goal: null };
    const goal = publicGoal(result.goal);
    if (!goal) throw new BridgeRequestError('Native Goal response could not be verified', 'nativeResponseInvalid');
    return { goal };
  }
  if (method === 'collaborationMode/list') {
    return { data: result.data.map(preset => pick(preset, ['name', 'mode', 'model', 'reasoning_effort'])) };
  }
  if (method === 'thread/read') return { thread: publicThread(result.thread) };
  if (method === 'thread/start' || method === 'thread/resume') return { ...result, thread: publicThread(result.thread) };
  if (method === 'turn/start') return { ...result, turn: publicTurn(result.turn) };
  if (method === 'thread/list') return { ...result, data: result.data.map(publicThread) };
  if (method === 'thread/turns/list' || method === 'thread/items/list') {
    const map = method === 'thread/turns/list' ? publicTurn : entry => ({
      ...pick(entry, ['turnId', 'startedAtMs', 'completedAtMs']), item: publicItem(entry.item),
      ...((entry.truncated || entry.item?.truncated) && { truncated: true })
    });
    return { ...pick(result, ['nextCursor', 'backwardsCursor']), data: result.data.map(map),
      ...(result.truncated && { truncated: true }) };
  }
  return result;
}
function publicNotification({ method, params: p }) {
  if (method === 'item/started' || method === 'item/completed') {
    return { method, params: { ...pick(p, ['threadId', 'turnId', 'startedAtMs', 'completedAtMs', 'contentTokenCount']),
      ...(p.item?.type === 'agentMessage' && p.truncated === true && { truncated: true }),
      item: publicItem(p.item) } };
  }
  if (method === 'item/mcpToolCall/progress') return { method, params: pick(p, ['threadId', 'turnId', 'itemId']) };
  if (method === 'error') return { method, params: { ...pick(p, ['threadId', 'turnId', 'willRetry']), error: publicTurnError(p.error) } };
  if (method === 'turn/started' || method === 'turn/completed') return { method, params: { ...p, turn: publicTurn(p.turn) } };
  if (method === 'thread/started') return { method, params: { ...p, thread: publicThread(p.thread) } };
  if (['item/fileChange/patchUpdated', 'item/fileChange/outputDelta', 'turn/diff/updated',
    'item/commandExecution/terminalInteraction'].includes(method)) {
    const { threadId, turnId, itemId } = p;
    return { method, params: { threadId, turnId, ...(itemId !== undefined && { itemId }) } };
  }
  return { method, params: p };
}

export class Bridge {
  #threads = new Map(); #starts = 0; #resuming = new Set();
  #unconfirmedStarts = 0;
  #unconfirmedResumes = new Set();
  #earlyTurns = new Set();
  #scoped = new Map();
  #progressContinuations = progressContinuations();
  #offers = reportOffers();
  #nativeBeforeReport = new WeakMap();
  #createPageSession;
  #ownerBrowser;
  #releaseEnabled;
  #releasedThreads;
  #threadResources;
  #accountScopeChanged = false;
  #accountRouting;
  #accountUserId;
  #startupAccountRouting;
  constructor({ connection, protocol, boundary, idKey, confirmLocal, browserApprovals = false, sanitize = createSanitizer(),
    codexVersion = 'unknown', build = { state: 'unknown' }, nativeIdentity = null, nativeProxyVariables = [],
    waitMs = 15000, rpcLedgerOptions, threadReleaseThreshold = 32, deviceId, createPageSession, ownerBrowser }) {
    Object.assign(this, { connection, protocol, boundary, sanitize, codexVersion, build, nativeIdentity,
      nativeProxyVariables, waitMs, epoch: connection.epoch, browserApprovals, threadReleaseThreshold, deviceId });
    this.#createPageSession = createPageSession;
    if (ownerBrowser) {
      if (!protocol.supportsOwnerBrowser || !deviceId || !build.instanceId) throw new Error('Owner browser requires scoped native support');
      this.#ownerBrowser = ownerBrowser;
    }
    this.ledger = new RpcLedger(this.epoch, rpcLedgerOptions);
    this.events = new ThreadEvents(this.epoch, { contentBudget: cacheBudget - earlyCacheBudget,
      active: id => { const t = this.#threads.get(id); return !!(t?.active || t?.starting); } });
    this.#threadResources = new ThreadResources(this.epoch);
    if (protocol.supportsStartupWorkspaceRouting) this.#startupAccountRouting = { notification: Promise.withResolvers() };
    this.#releaseEnabled = boundary.methods.includes(unsubscribeMethod);
    if (this.#releaseEnabled) this.#releasedThreads = new ReleasedThreads();
    this.pending = new PendingRequests({ epoch: this.epoch, send: async (id, payload, beforeWrite) => {
      if (this.#accountRouting) await this.verifyAccountRouting();
      if (this.#accountScopeChanged) return false;
      return connection.respond(id, payload, () => !this.#accountRouting && !this.#accountScopeChanged && beforeWrite());
    }, idKey,
      protocol, admitted: id => this.#threads.has(id), canRespond: (id, turnId, method) => {
        const t = this.#threads.get(id);
        return !!t?.active && !t.releasing && !t.uncertain && t.active === turnId &&
          (method !== userInputRequest || t.verifiedTurn === turnId);
      },
      isolated: id => !!this.#threads.get(id)?.isolation,
      onUserInputUnavailable: (threadId, turnId, reason) => {
        if (this.#threads.get(threadId)?.verifiedTurn !== turnId || this.#accountScopeChanged) return;
        this.events.append({ source: 'bridge', method: 'bridge/userInputUnavailable', params: { threadId, turnId, reason } });
      },
      verifyCommandEnvironment: request => this.#verifyCommandEnvironment(request),
      confirmLocal, sanitize, allowNetworkApproval: boundary.sandbox === 'danger-full-access' ||
        (boundary.sandbox === 'workspace-write' && boundary.networkAccess === true) });
    this.pending.onFailure = (reason, method) => connection.close(reason, { method });
    connection.on('request', m => {
      if (this.#ownerBrowser && m.method === ownerBrowserRequest) {
        void this.#ownerBrowserCall(m).catch(() => {});
        return;
      }
      const t = this.#threads.get(m.params?.threadId);
      if (t?.releasing) t.releasing.conflict = true;
      // A missing Turn ID can only inherit a confirmed active Turn in a window with no release evidence.
      const observedTurn = t && !t.releaseRisk && (m.params?.turnId != null || t.active === t.verifiedTurn) ? t.active : undefined;
      const isUserInput = m.method === userInputRequest;
      void this.pending.ingest(m, observedTurn,
        t?.starting && !t.uncertain && (!t.active || (isUserInput && t.active === m.params?.turnId)), t?.completedTurn).then(accepted => {
        if (accepted && t && this.#threads.get(m.params.threadId) === t && !t.isolation &&
            (!isUserInput || t.verifiedTurn === m.params.turnId) &&
            (!t.releaseRisk || (!!t.active && t.active === m.params.turnId))) {
          t.lastBridgeActivityAt = Date.now();
          t.activityVersion++;
          this.events.append({ source: 'bridge', method: 'bridge/pendingRequest', params: { threadId: m.params.threadId } });
        }
      }).catch(() => connection.close('native-request-ingest-failed', { method: m.method }));
    });
    connection.on('notification', m => this.#receiveNotification(m));
    connection.on('disconnected', reason => {
      for (const [threadId,t] of this.#threads) {
        t.pageSession?.close();
        if (t.ownerTask) this.#endOwnerBrowser(threadId,t,t.active);
      }
      this.pending.disconnect(); this.ledger.disconnect(reason); this.#threadResources.disconnect(reason); this.events.disconnect();
    });
  }
  #checkAccountScope() {
    if (this.#accountScopeChanged) throw scopeError('Native account scope changed');
    if (this.#accountRouting) throw new BridgeRequestError('Native account scope is being verified');
  }
  #eventCacheUsage() {
    const events = this.events.usage;
    const earlyTurnBytes = [...this.#earlyTurns].reduce((total, early) => total + early.bytes, 0);
    return { bytes: events.bytes + earlyTurnBytes, budget: cacheBudget, windowBytes: events.bytes,
      windowBudget: events.budget, earlyTurnBytes, earlyTurnBudget: earlyCacheBudget, earlyWindows: events.earlyWindows };
  }
  #check(epoch) {
    if (epoch !== this.epoch) throw scopeError('Stale epoch');
    this.#checkAccountScope();
    if (this.connection.state !== 'ready') throw new BridgeRequestError('Native connection not ready');
  }
  #receiveNotification(m) {
    if (m.method === 'thread/closed') {
      // The stable notification carries no listener generation. Record it only as an observation.
      if (this.protocol.events.includes(m.method) && this.protocol.notification(m.method, m.params)) {
        const admission = this.#threads.get(eventThread(m));
        admission?.pageSession?.close();
        if (admission?.report) admission.report.fault = true;
        const transaction = admission?.releasing;
        if (transaction?.dispatched) transaction.closeObserved = true;
      }
      return;
    }
    const details = { method: m.method };
    let reason;
    try {
      const routed = this.protocol.events.includes(m.method);
      if (goalNotifications.has(m.method)) {
        if (routed && this.protocol.notification(m.method, m.params)) this.#goalNotification(m);
        return;
      }
      if (!routed && m.method !== 'account/updated' && this.protocol.knowsNotification?.(m.method)) return;
      if (routed && this.protocol.notification(m.method, m.params)) {
        this.#notification(m);
        return;
      }
      reason = routed ? 'native-notification-schema-mismatch' : 'native-notification-unknown';
      if (reason === 'native-notification-schema-mismatch') Object.assign(details, this.protocol.notificationError?.(m.method));
    } catch {
      reason = 'native-notification-handler-failed';
    }
    if (m.method === 'account/updated') {
      this.#retireAccountScope();
      return;
    }
    try {
      if (this.#isolateNotification(m, reason, details)) return;
    } catch {
      reason = 'native-notification-handler-failed';
    }
    this.connection.close(reason, details);
  }
  #goalNotification({ method, params }) {
    const { threadId, turnId } = params;
    const t = this.#threads.get(threadId);
    if (!t || t.releasing || t.releaseRisk || t.releaseUnknown || t.isolation ||
        this.#accountRouting || this.#accountScopeChanged) return;
    if (method === 'thread/goal/cleared') {
      t.goalControlWitness = undefined;
      t.goalStatus = undefined;
      t.goalCreatedAt = undefined;
      t.goalObservation = undefined;
      if (!t.uncertain) this.events.append(this.sanitize({ method, params: { threadId } }));
      return;
    }
    const identity = params.goal?.threadId === threadId && goalIdentity(params.goal);
    const changed = t.goalControlWitness && t.goalControlWitness.identity !== identity;
    if (changed) t.goalControlWitness = undefined;
    // Only the exact admitted Turn may establish the first witness for the Goal.
    // Replacement and clear revoke it even while successor notifications are fenced.
    if (!t.goalControlWitness && !changed && identity && turnId != null && t.goalControlWitnessTurn !== turnId &&
        t.resultTurn?.turnId === turnId && !t.resultTurn.fault && this.#activeTurn(threadId, t, turnId)) {
      t.goalControlWitness = { identity, turnId, children: new Set() };
      t.goalControlWitnessTurn = turnId;
      t.goalControlRevision = (t.goalControlRevision ?? 0) + 1;
    }
    if (identity && t.goalControlWitness?.identity === identity) this.#updateGoalControlStatus(t, params.goal.status);
    if (t.uncertain && !t.goalObservation) return;
    if (turnId != null && ((turnId !== t.verifiedTurn && turnId !== t.completedTurn && turnId !== t.goalObservation?.turnId) ||
        this.#turnScopeConflict(threadId, { method, params }))) return;
    const goal = publicGoal(params.goal);
    if (!goal || goal.threadId !== threadId) return;
    if (t.goalCreatedAt !== undefined && t.goalCreatedAt !== goal.createdAt) t.goalObservation = undefined;
    t.goalCreatedAt = goal.createdAt;
    t.goalStatus = goal.status;
    // Metadata belongs to the admitted event window and never admits a Turn.
    if (!t.uncertain) this.events.append(this.sanitize({ method, params: { threadId, turnId: turnId ?? null, goal } }));
  }
  #turnScopeConflict(threadId, { method, params }) {
    const turnId = notificationTurnId({ method, params });
    if (typeof turnId !== 'string' || !turnId) return false;
    for (const [otherId, other] of this.#threads) {
      if (otherId !== threadId &&
          (other.active === turnId || other.completedTurn === turnId || other.completedDuringStart === turnId)) return true;
    }
    return false;
  }
  #isolateNotification(m, reason, details) {
    const threadId = eventThread(m), t = this.#threads.get(threadId);
    if (!t || reason === 'native-notification-unknown' || this.#turnScopeConflict(threadId, m)) return false;
    const boundTurn = (m.method === 'turn/started' || m.method === 'turn/completed') &&
      !!t.active && t.active === m.params?.turn?.id;
    if (!threadLocalNotifications.has(m.method) && !boundTurn) return false;
    if (t.isolation) return true;
    t.uncertain = true;
    t.isolation = nativeFault(reason, details);
    t.pageSession?.close();
    for (const cancelWait of t.writeWaits) cancelWait();
    t.writeWaits.clear();
    this.pending.isolateThread(threadId);
    return this.events.append({ source: 'bridge', method: 'bridge/threadUncertain', params: {
      threadId, fault: t.isolation
    } }, { gap: true });
  }
  #notification(m) {
    if (m.method === 'account/updated') {
      this.#accountUpdated(m.params);
      return;
    }
    const id = eventThread(m);
    if (!id) throw new Error('Invalid native notification scope');
    const t = this.#threads.get(id), p = m.params;
    if (t?.releasing && (m.method === 'turn/started' || (m.method === 'thread/status/changed' && p.status?.type === 'active'))) {
      t.releasing.conflict = true;
    }
    // Terminal approval bookkeeping still applies to discarded notifications. It matches native IDs
    // within the exact Thread and does not make an old event visible in a new window.
    if (m.method === 'serverRequest/resolved') this.pending.resolved(id, p.requestId);
    const browserReply = t?.ownerCalls?.pending;
    if (m.method === 'item/completed' && browserReply?.dispatched && !browserReply.completed &&
        p.turnId === t.ownerCalls.turnId && this.#activeTurn(id,t,p.turnId) && p.item?.type === 'dynamicToolCall' &&
        p.item.id === browserReply.callId && p.item.tool === this.#ownerBrowser?.tool.name && p.item.namespace == null) {
      browserReply.completed = true;
      browserReply.confirm(p.item.status === 'completed' && p.item.success === true);
    }
    const unattached = !t && this.#releasedThreads?.risk(id) &&
      (m.method !== 'thread/started' || this.#starts === this.#resuming.size);
    if (unattached || t?.releaseUnknown || (t?.releaseRisk && !this.#acceptResumedEvent(t, m))) {
      if (m.method === 'turn/completed') this.pending.completed(id, p.turn?.id);
      return;
    }
    if (this.#turnScopeConflict(id, m)) throw new Error('Conflicting native notification scope');
    const goalWitness = t?.goalControlWitness;
    if (goalWitness && ['turn/started', 'turn/completed'].includes(m.method)) t.goalControlRevision++;
    if (goalWitness && m.method === 'item/completed' && p.turnId === goalWitness.turnId && this.#activeTurn(id, t, p.turnId) &&
        p.item?.type === 'collabAgentToolCall' && p.item.tool === 'spawnAgent' && p.item.status === 'completed' &&
        p.item.senderThreadId === id && Array.isArray(p.item.receiverThreadIds) && p.item.receiverThreadIds.length <= 4) {
      for (const child of p.item.receiverThreadIds) {
        if (goalWitness.children.size >= 4) break;
        if (typeof child === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(child) && child !== id &&
            this.sanitize(child) === child && !this.#threads.has(child) && !this.#releasedThreads?.risk(child)) goalWitness.children.add(child);
      }
    }
    if (t?.pageSession && (m.method === 'turn/completed' || m.method === 'error' ||
        (m.method === 'item/completed' && p.item?.id === t.pageSession.itemId))) t.pageSession.close();
    let reportPending;
    for (const report of [t?.report, t?.resultTurn]) {
      if (!report) continue;
      if (report.terminal && m.method === 'thread/status/changed' && p.status?.type === 'active') report.fault = true;
      if (m.method !== 'turn/completed') continue;
      const turn = p.turn;
      if (turn.id !== report.turnId || (p.turnId !== undefined && p.turnId !== turn.id) ||
          !reportTerminals.has(turn.status) || (turn.status === 'completed' && turn.error != null) ||
          (reportPending ??= this.#reportPending(id)) ||
          (report.terminal ? report.terminal !== turn.status : t.active !== turn.id) ||
          (report.duration != null && turn.durationMs != null && report.duration !== turn.durationMs)) report.fault = true;
      else {
        report.terminal = turn.status;
        report.duration ??= turn.durationMs;
      }
    }
    if (m.method === 'turn/completed') {
      this.pending.completed(id, p.turn?.id);
      const anchor = t?.goalObservation?.anchor;
      if (anchor?.turnId === p.turn.id && (p.turn.status !== 'completed' || p.turn.error != null ||
          (p.turnId !== undefined && p.turnId !== p.turn.id) ||
          (anchor.duration != null && p.turn.durationMs != null && anchor.duration !== p.turn.durationMs))) {
        t.goalObservation = undefined;
      }
      if (t?.goalStatus === 'active' && !t.starting && !t.releaseRisk && t.resultTurn?.terminal === 'completed' &&
          !t.resultTurn.fault && t.resultTurn.turnId === p.turn.id && this.#activeTurn(id, t, p.turn.id)) {
        // Retain the already verified completion even if later activity
        // fences the Thread. This witness does not extend to any other Turn.
        t.goalObservation = { anchor: t.resultTurn, turnId: undefined, observedStart: false };
      }
      if (t?.goalObservation?.observedStart && t.goalObservation.turnId === p.turn.id) {
        t.goalObservation = { ...t.goalObservation, observedStart: false };
      }
      if (t && t.active === p.turn.id) {
        if (t.ownerTask) this.#endOwnerBrowser(id,t,p.turn.id);
        t.active = null;
        t.verifiedTurn = undefined;
        t.completedTurn = p.turn.id;
      }
      if (t?.starting && !t.isolation) t.completedDuringStart = p.turn.id;
    }
    if (t?.isolation) return;
    if (t && (m.method === 'turn/started' || m.method === 'turn/completed' || p.turnId && p.turnId === t.active)) {
      t.lastBridgeActivityAt = Date.now();
      t.activityVersion++;
    }
    if (t && m.method === 'thread/name/updated' && typeof p.threadName === 'string') t.name = this.sanitize(p.threadName).slice(0, 256);
    if (t && m.method === 'turn/started') {
      if (t.starting) t.active = identifier(p.turn?.id);
      else if (t.active !== p.turn?.id) {
        if (t.goalObservation && t.goalStatus === 'active' && !t.releasing && !t.active &&
            p.turn.id !== t.goalObservation.anchor.turnId && p.turn.id !== t.goalObservation.turnId &&
            p.turn.status === 'inProgress') {
          t.goalObservation = { ...t.goalObservation, turnId: p.turn.id, observedStart: true };
        }
        t.uncertain = true;
        this.pending.invalidateUserInput(id);
      }
      if (!t.uncertain) this.pending.fileTurnStarted(id, t.active);
    }
    if (t && !t.uncertain && (t.active === p.turnId || (t.starting && !t.active && !t.completedDuringStart))) {
      if (m.method === 'item/fileChange/patchUpdated') {
        const { threadId, turnId, itemId, changes } = p;
        this.pending.fileChanged({ threadId, turnId, itemId, changes, fromUpdate: true });
      }
      if ((m.method === 'item/started' || m.method === 'item/completed') && p.item?.type === 'fileChange') {
        const { id: itemId, changes } = p.item;
        this.pending.fileChanged({ threadId: id, turnId: p.turnId, itemId, changes,
          closed: m.method === 'item/completed' || p.item.status !== 'inProgress' });
      }
    }
    const message = this.sanitize(publicNotification(m));
    // Correlation only. An MCP response never proves the current document or authorizes control.
    if (this.#createPageSession && m.method === 'item/completed' && p.item?.type === 'mcpToolCall' && p.item.server === 'chrome_dedicated' &&
        this.deviceId && p.turnId && this.#activeTurn(id, t, p.turnId) && !t.starting && !t.releaseRisk &&
        this.events.generation(id) === t.generation &&
        message.params.threadId === id && message.params.turnId === p.turnId && message.params.item?.type === 'mcpToolCall') {
      if (p.item.tool === 'new_page') t.pageObservation = undefined;
      const { tag, pageId } = p.item.result?._meta?.['codexBridge/page'] ?? {};
      if (p.item.status === 'completed' && !p.item.error && !p.item.result?.isError &&
          !p.truncated && !p.item.truncated && !p.item.result?.truncated &&
          typeof tag === 'string' && /^[a-f0-9]{32}$/.test(tag) && Number.isSafeInteger(pageId) && pageId > 0) {
        if (p.item.tool === 'new_page' && typeof p.item.arguments?.isolatedContext === 'string' && p.item.arguments.isolatedContext) {
          t.pageObservation = { tag, pageId, port: p.item.result._meta['codexBridge/page'].port, turnId: p.turnId };
          message.params.item.pageObservation = 'created';
        } else if (p.item.tool === 'take_snapshot' && p.item.arguments?.pageId === pageId &&
            t.pageObservation?.tag === tag && t.pageObservation.pageId === pageId) {
          message.params.item.pageObservation = 'sameTab';
        }
      }
    }
    // Public item projections can omit native truncation flags.
    const incomplete = p.truncated || p.item?.truncated || p.turn?.truncated || p.turn?.items?.some(item => item.truncated);
    const outputDelta = m.method === 'item/commandExecution/outputDelta';
    const itemLifecycle = m.method === 'item/started' || m.method === 'item/completed';
    const itemId = outputDelta ? p.itemId : p.item?.id;
    const commandPayload = (outputDelta && typeof p.delta === 'string') ||
      (itemLifecycle && p.item?.type === 'commandExecution' && typeof p.item.aggregatedOutput === 'string');
    const inputEcho = itemLifecycle && p.item?.type === 'userMessage' && Array.isArray(p.item.content) &&
      !p.item.content.some(part => part?.truncated);
    // Complete input echoes and command output can exceed the display budget.
    // Use the validated native item and identity before any window clipping.
    const displayOnly = !incomplete && (commandPayload || inputEcho) && !!p.turnId &&
      typeof itemId === 'string' && itemId.length > 0 && itemId.length <= 512 &&
      itemId === (outputDelta ? message.params.itemId : message.params.item?.id) &&
      (p.turnId === t?.verifiedTurn || p.turnId === t?.completedTurn || (inputEcho && t?.starting && p.turnId === t.active)) &&
      message.params.threadId === id && message.params.turnId === p.turnId;
    if (!this.events.append(message, { incomplete, displayOnly }) || !t || t.uncertain || !p.turnId || t.active !== p.turnId ||
        message.params.threadId !== id || message.params.turnId !== p.turnId) return;
    if (this.#createPageSession && m.method === 'item/started' && p.item?.type === 'mcpToolCall' && p.item.server === 'chrome_dedicated' &&
        p.item.tool === 'handoff_page' && p.item.status === 'inProgress' && p.item.id && !incomplete &&
        !t.pageSession && t.pageObservation?.turnId === p.turnId && !t.releaseRisk && !t.starting &&
        this.#activeTurn(id, t, p.turnId) && this.events.generation(id) === t.generation) {
      const scope = { threadId: id, turnId: p.turnId, epoch: this.epoch, expectedDeviceId: this.deviceId,
        expectedAdmissionGeneration: t.generation, requestId: randomUUID() };
      t.pageSession = this.#createPageSession(t.pageObservation, p.item, scope, () => { t.pageSession = undefined; });
      // Consume the channel only. The ordinary sameTab readback still needs the tag.
      delete t.pageObservation.port;
    }
    // One bounded projection per admission. Never retain raw commentary or bypass event truncation.
    const snapshot = stepSnapshot(message);
    const prior = t.steps?.turnId === p.turnId ? t.steps.snapshot : undefined;
    if (!snapshot) {
      if (prior?.reportedSteps && m.method === 'item/completed' &&
          message.params.item?.text?.startsWith?.('CB_STEPS_V1')) t.steps.incomplete = true;
      return;
    }
    if ((snapshot.reportedSteps || snapshot.reportedStepsOverLimit) && (prior?.plan || prior?.planTruncated)) {
      // The window can outlive this Turn's snapshot. Keep only provenance, off the public event.
      this.#nativeBeforeReport.set(message, { sequence: t.steps.sequence, truncated: !!prior.planTruncated,
        cleared: prior.plan?.length === 0 && !prior.planPartial });
      return;
    }
    const sequence = this.events.lastSequence(id);
    if (Buffer.byteLength(JSON.stringify({ sequence, message })) <= receiveBytes - 64) {
      if (snapshot.reportedStepsOverLimit && prior?.reportedSteps) snapshot.reportedSteps = prior.reportedSteps;
      t.steps = { turnId: p.turnId, sequence, snapshot };
    } else if (snapshot.plan) {
      t.steps = { turnId: p.turnId, sequence, snapshot: { planTruncated: true } };
    }
  }
  #retireAccountScope() {
    if (this.#accountScopeChanged) return;
    this.#accountScopeChanged = true;
    this.connection.close('native-account-scope-changed');
  }
  #accountUpdated(params) {
    if (this.#accountScopeChanged) return;
    const { reason, authMode, planType } = params;
    const startup = this.#startupAccountRouting;
    if (startup && !Object.hasOwn(params, 'reason') && authMode === 'chatgpt' && typeof planType === 'string' &&
        startup.planType === undefined) {
      startup.planType = planType;
      startup.notification.resolve(planType);
      return;
    }
    if (!this.protocol.supportsWorkspaceRoutingReady || reason !== 'workspaceRoutingReady' ||
        authMode !== 'chatgpt' || typeof planType !== 'string' ||
        (this.#accountRouting && this.#accountRouting.planType !== planType)) {
      this.#retireAccountScope();
      return;
    }
    this.#accountRouting ??= { planType };
    if (this.connection.state === 'ready') void this.verifyAccountRouting();
  }
  prepareAccountScope(timeoutMs) {
    const startup = this.#startupAccountRouting;
    if (!startup) return this.verifyAccountRouting();
    if (this.connection.state === 'ready') return this.#verifyStartupAccountRouting(startup, timeoutMs);
  }
  async #verifyStartupAccountRouting(startup, timeoutMs) {
    const { promise: deadline, resolve } = Promise.withResolvers();
    const stopWaiting = () => resolve();
    const timer = setTimeout(stopWaiting, timeoutMs);
    this.connection.once('disconnected', stopWaiting);
    try {
      const baseline = await this.#readAccountSnapshot(deadline);
      if (!baseline) throw new Error('Missing startup account snapshot');
      const route = baseline.workspaceRouting;
      if (route == null) {
        if (startup.planType !== undefined) throw new Error('Routing notice has no selected workspace');
        return;
      }
      // This native protocol sends one notice to each initialized connection with a selected workspace.
      // Consume it before publishing any scoped state, even if the first read already has routing.
      const planType = await Promise.race([startup.notification.promise, deadline]);
      if (planType === undefined || baseline.account?.type !== 'chatgpt' || baseline.account.planType !== planType ||
          typeof baseline.userId !== 'string' || !baseline.userId) throw new Error('Unverified startup account');
      const current = await this.#readAccountSnapshot(deadline);
      const routeFields = ['chatgptAccountId', 'backendOrigin', 'accountRoutingOverride'];
      if (current?.account?.type !== 'chatgpt' || current.account.planType !== planType || current.userId !== baseline.userId ||
          !routeFields.every(field => typeof route[field] === 'string' && route[field] && route[field] === current.workspaceRouting?.[field])) {
        throw new Error('Startup account scope changed');
      }
    } catch {
      this.#retireAccountScope();
    } finally {
      this.#startupAccountRouting = undefined;
      clearTimeout(timer);
      this.connection.off('disconnected', stopWaiting);
    }
  }
  verifyAccountRouting() {
    const check = this.#accountRouting;
    if (!check || this.#accountScopeChanged) return;
    return check.confirmation ??= this.#verifyRoutingSnapshot(check);
  }
  async #readAccountSnapshot(deadline) {
    const method = 'account/read', params = { refreshToken: false };
    if (!this.protocol.params(method, params)) return;
    const { promise, cancelWait } = this.connection.request(method, params, undefined, 'control');
    try {
      const reply = await Promise.race([promise, deadline]);
      const result = reply && !Object.hasOwn(reply, 'error') ? reply.result : undefined;
      if (result && this.protocol.result(method, result)) return result;
    } finally {
      cancelWait?.();
    }
  }
  async #verifyRoutingSnapshot(check) {
    let timer;
    try {
      const deadline = new Promise(resolve => { timer = setTimeout(resolve, 5000); });
      const account = await this.#readAccountSnapshot(deadline);
      // Native reason attests an unchanged owner generation. Corroborate it privately.
      if (account?.account?.type !== 'chatgpt' ||
          account.account.planType !== check.planType || typeof account.userId !== 'string' || !account.userId ||
          (this.#accountUserId !== undefined && this.#accountUserId !== account.userId)) {
        this.#retireAccountScope();
      } else if (!this.#accountScopeChanged) {
        this.#accountUserId = account.userId;
      }
    } catch {
      this.#retireAccountScope();
    } finally {
      clearTimeout(timer);
      this.#accountRouting = undefined;
    }
  }
  #acceptResumedEvent(t, m) {
    if (m.method === 'serverRequest/resolved') return false;
    const id = notificationTurnId(m);
    if (!id) return false;
    if (id === t.active || id === t.completedTurn) return true;
    const early = t.earlyTurn;
    if (early) {
      const bytes = Buffer.byteLength(JSON.stringify(m));
      if (early.messages.length < 32 && early.bytes + bytes <= earlyTurnBytes) {
        early.messages.push(m);
        early.bytes += bytes;
      } else {
        // Index gaps by retained-message position. Consecutive drops share one position.
        const position = early.messages.length;
        const discarded = early.discarded.get(id);
        if (discarded || early.discarded.size < 32) {
          const gap = discarded ?? { positions: new Set(), completed: false };
          gap.positions.add(position);
          gap.completed ||= m.method === 'turn/completed';
          early.discarded.set(id, gap);
        } else {
          (early.globalOverflow ??= new Set()).add(position);
        }
      }
    }
    return false;
  }
  async #rpc(method, params, { signal, lane }, beforeWrite, writeThread) {
    if (this.#accountRouting) await this.verifyAccountRouting();
    signal.throwIfAborted();
    this.#checkAccountScope();
    if (writeThread?.isolation) throw new NativeWriteSkipped();
    if (!this.protocol.params(method, params)) throw new BridgeRequestError('Native parameter schema mismatch');
    const { promise, cancelWait } = this.connection.request(method, params,
      () => !signal.aborted && !this.#accountRouting && !this.#accountScopeChanged && (!beforeWrite || beforeWrite()), lane);
    if (cancelWait) writeThread?.writeWaits.add(cancelWait);
    if (cancelWait) signal.addEventListener('abort', cancelWait, { once: true });
    try {
      const r = await promise;
      signal.throwIfAborted();
      if (!Object.hasOwn(r, 'error') && !this.protocol.result(method, r.result)) {
        throw new BridgeRequestError('Native response could not be verified', 'nativeResponseInvalid');
      }
      return r;
    } finally {
      if (cancelWait) {
        signal.removeEventListener('abort', cancelWait);
        writeThread?.writeWaits.delete(cancelWait);
      }
    }
  }
  async #excludeNativeProxyFromShell(params, rpc) {
    const reply = await this.#rpc('config/read', { cwd: params.cwd }, rpc);
    if (!object(reply.result?.config)) throw new BridgeRequestError('Native shell environment policy could not be verified');
    const policy = reply.result.config.shell_environment_policy;
    const exclude = policy?.exclude ?? [];
    const set = Object.keys(policy?.set ?? {}).map(name => name.toLowerCase());
    if ((policy != null && !object(policy)) || !Array.isArray(exclude) || !exclude.every(name => typeof name === 'string') ||
        this.nativeProxyVariables.some(name => set.includes(name.toLowerCase()))) {
      throw new BridgeRequestError('Native shell environment policy conflicts with nativeAppServerProxy');
    }
    params.config = { ...params.config, 'shell_environment_policy.exclude': [...new Set([...exclude, ...this.nativeProxyVariables])] };
  }
  async #verifyAccountScope(cwd, id, rpc) {
    // Direct native ID reads bypass account discovery. Prove membership using only scoped native lists.
    const fields = this.protocol.fields.get('thread/list');
    if (!fields?.has('currentAccountOnly')) throw new NativePreflightError();
    const byId = fields.has('includedThreadIds');
    const filters = { cwd, currentAccountOnly: true, ...(byId ? { includedThreadIds: [id], limit: 1 } : { limit: 100 }) };
    const maxPages = byId ? 1 : 10;
    let cursor;
    for (let page = 0; page < maxPages; page++) {
      const list = await this.#rpc('thread/list', cursor ? { ...filters, cursor } : filters, rpc);
      // This lookup is itself proving the caller's scope, so its code is not yet safe to disclose.
      if (Object.hasOwn(list, 'error')) throw new NativePreflightError();
      const match = list.result.data.find(entry => entry.id === id);
      if (match && await this.boundary.scope(match, id) === cwd) return;
      const nextCursor = list.result.nextCursor;
      if (!fields.has('cursor') || !nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }
    throw new NativePreflightError();
  }
  async #metadata(id, rpc, writeThread) {
    identifier(id);
    const known = this.#threads.get(id);
    try {
      const r = await this.#rpc('thread/read', { threadId: id, includeTurns: false }, rpc, undefined, writeThread);
      if (this.#threads.get(id) !== known) throw scopeError('Thread admission changed');
      if (Object.hasOwn(r, 'error')) {
        if (known && (await this.boundary.directory(known.cwd) !== known.cwd || this.#threads.get(id) !== known)) {
          throw scopeError('Thread not authorized');
        }
        throw new NativePreflightError(known ? r : undefined);
      }
      const t = r.result.thread, cwd = await this.boundary.scope(t, id);
      if (known) {
        if (known.cwd !== cwd) throw scopeError('Thread not authorized');
      } else {
        await this.#verifyAccountScope(cwd, id, rpc);
      }
      return { thread: t, cwd };
    } catch (cause) {
      // Keep absent, inaccessible and unverifiable IDs indistinguishable.
      if (!known && (cause?.code === 'scopeRejected' || cause?.code === 'nativeResponseInvalid')) throw new NativePreflightError();
      throw cause;
    }
  }
  async #admit(method, params, result, signal, ownerTask) {
    const thread = result.thread, id = identifier(thread.id), cwd = await this.boundary.scope(thread, id);
    const { approvalPolicy, approvalsReviewer, sandboxType, networkAccess } = this.boundary;
    const { approvalsReviewer: nativeReviewer = 'user' } = result;
    if (cwd !== params.cwd || await this.boundary.directory(result.cwd) !== cwd ||
        result.approvalPolicy !== approvalPolicy || nativeReviewer !== approvalsReviewer) throw new Error('Native policy mismatch');
    const sandbox = result.sandbox;
    if (!sandbox || sandbox.type !== sandboxType || (sandbox.networkAccess === true) !== networkAccess || (sandbox.writableRoots ?? []).length) throw new Error('Native sandbox mismatch');
    if (method === 'thread/start' && params.model !== undefined && result.model !== params.model) throw new Error('Native model mismatch');
    const reasoningEffort = params.config?.model_reasoning_effort;
    if (method === 'thread/start' && reasoningEffort !== undefined && result.reasoningEffort !== reasoningEffort) {
      throw new Error('Native reasoning effort mismatch');
    }
    if (thread.status?.type !== 'idle' && thread.status?.type !== 'notLoaded') throw new Error('Native Thread is not idle');
    signal.throwIfAborted();
    if (method === 'thread/resume' && this.#unconfirmedStarts > 0) throw new Error('Unconfirmed native Thread start');
    if (this.#threads.has(id)) throw new Error('Thread already admitted');
    const releaseRisk = method === 'thread/resume' ? this.#releasedThreads?.risk(id) : undefined;
    const generation = this.events.admit(id, { retainEarly: !releaseRisk,
      ...(method === 'thread/resume' && { historyScope }) });
    this.#threads.set(id, { cwd, generation, releaseRisk, resumed: method === 'thread/resume', lastBridgeActivityAt: Date.now(), activityVersion: 0,
      ...(ownerTask && {ownerTask}),
      ...(typeof thread.name === 'string' && { name: this.sanitize(thread.name).slice(0, 256) }),
      active: null, starting: false, completedDuringStart: null, uncertain: false, writeWaits: new Set() });
    return releaseRisk;
  }
  #canRelease(id, thread) {
    return !!thread && this.#threads.get(id) === thread && !thread.active && !thread.starting && !thread.uncertain &&
      thread.goalStatus !== 'active' && !thread.goalControlBusy && !thread.isolation && !this.#resuming.has(id) && !this.#scoped.has(id) &&
      !thread.writeWaits.size && !this.pending.hasOutstanding(id);
  }
  #finishRelease(id) {
    this.#releasedThreads.remember(id);
    this.#threads.delete(id);
    this.pending.forgetThread(id);
    this.events.release(id);
  }
  #oversizedQuery(method, params, result, artifactDirectory, originalBytes) {
    let retry;
    if (method === 'thread/read' && params.includeTurns) retry = { ...params, includeTurns: false };
    if (nativePageMethods.has(method)) {
      const { limit, itemsView } = params;
      const smaller = Math.floor(Math.min(limit ?? result.data.length, result.data.length) / 2);
      if (smaller > 0 && this.protocol.fields.get(method)?.has('limit')) retry = { ...params, limit: smaller };
      else if (method === 'thread/turns/list' && this.protocol.fields.get(method)?.has('itemsView') && itemsView !== 'notLoaded') {
        retry = { ...params, itemsView: itemsView === 'full' ? 'summary' : 'notLoaded' };
      }
    }
    const anchor = retry ?? params;
    const safeAnchor = JSON.stringify(this.sanitize(anchor)) === JSON.stringify(anchor);
    const message = retry ? (safeAnchor ? 'Retry this read at the original position with the supplied parameters.' :
      'Reuse the exact original scope and cursor with the suggested parameter changes.') :
      'This result cannot be retrieved in full remotely. Use the local Codex session for full content.';
    return { state: 'partial', truncated: true, originalBytes, ...(artifactDirectory !== undefined && { artifactDirectory }), recovery: {
      method, message, ...(safeAnchor ? (retry ? { params: retry } : { anchor: params }) :
        retry && { changes: pick(retry, ['limit', 'includeTurns', 'itemsView']) })
    } };
  }
  #oversizedWrite(method, params, result, artifactDirectory, originalBytes) {
    const truncated = { truncated: true, originalBytes };
    const threadWrite = method === 'thread/start' || method === 'thread/resume';
    const threadId = threadWrite ? result.thread.id : params.threadId;
    const turnId = method === 'turn/start' ? result.turn?.id : method === 'turn/steer' ? result.turnId : params.turnId;
    const intact = id => typeof id === 'string' && !!id && id.length <= 512 && !id.includes('\0') && this.sanitize(id) === id;
    if (!intact(threadId) || (!threadWrite && !intact(turnId))) return { ...unknownWrite(), ...truncated };
    let receipt;
    if (threadWrite) receipt = { thread: { id: threadId, status: { type: result.thread.status.type } } };
    else if (method === 'turn/start') receipt = { turn: { id: turnId, status: result.turn.status } };
    else if (method === 'turn/steer') receipt = { turnId };
    else receipt = {};
    return { state: 'ok', ...truncated, result: receipt,
      ...(!threadWrite && { threadId, ...(method === 'turn/interrupt' && { turnId }) }),
      ...(artifactDirectory !== undefined && { artifactDirectory }), recovery: 'Use scoped native history for details.' };
  }
  async #run(kind, method, params, { signal, markDispatched, onExpire, onOversize, reportPreflight, planEvidence }, writeGuard, planStage, ownerTask) {
    let prepared, t, writeThread, meta, resumeId, reserved = false, start = false, dispatched = false;
    let scopedId, admission, releaseId, transaction;
    const goalRead = method === 'thread/goal/get';
    const goalScopeCurrent = () => this.#threads.get(prepared.threadId) === admission &&
      !admission.releasing && !admission.releaseUnknown;
    const rpc = { signal, lane: kind === 'call' ? 'control' : 'query' };
    const release = () => {
      if (reserved) { this.#starts--; reserved = false; }
      if (resumeId) { this.#resuming.delete(resumeId); resumeId = undefined; }
      if (start) {
        t.starting = false;
        this.#earlyTurns.delete(t.earlyTurn);
        t.earlyTurn = undefined;
        t.earlyUnavailable = false;
        start = false;
        // A verified receipt has already bound its matching questions. Drop any that remain staged.
        this.pending.confirmUserInputTurn(prepared.threadId);
      }
      if (scopedId) {
        const count = this.#scoped.get(scopedId);
        if (count === 1) this.#scoped.delete(scopedId);
        else this.#scoped.set(scopedId, count - 1);
        scopedId = undefined;
      }
      if (transaction) admission.releasing = undefined;
    };
    const unknownReceipt = () => {
      const threadId = prepared.threadId;
      // The pre-dispatch guard verifies these target IDs. A start without its reply has no confirmed Turn ID.
      const turnId = prepared.turnId ?? prepared.expectedTurnId;
      return { ...unknownWrite(), ...(threadId && this.sanitize(threadId) === threadId && { threadId }),
        ...(turnId && this.sanitize(turnId) === turnId && { turnId }),
        ...(transaction?.closeObserved && { closeObserved: true }) };
    };
    const fence = () => {
      if (t) {
        t.uncertain = true;
        t.goalObservation = undefined;
        t.goalControlWitness = undefined;
        this.pending.invalidateUserInput(prepared.threadId);
      }
      if (transaction) {
        admission.uncertain = admission.releaseUnknown = true;
        this.events.append({ source: 'bridge', method: 'bridge/threadUncertain', params: { threadId: releaseId } }, { gap: true });
      }
      if (resumeId) this.#unconfirmedResumes.add(resumeId);
      else if (reserved) this.#unconfirmedStarts++;
    };
    onExpire(() => {
      let outcome;
      if (dispatched) {
        fence();
        outcome = unknownReceipt();
        outcome.error.code = 'rpcAssociationExpired';
      } else {
        outcome = rpcError('rpcAssociationExpired', kind === 'query'
          ? 'Local RPC association expired. Retry the scoped read.'
          : 'Local RPC association expired before the write was dispatched.');
      }
      release();
      return outcome;
    });
    try {
      prepared = await this.boundary.prepare(kind, method, params, async id => {
        writeGuard?.();
        admission = this.#threads.get(id);
        if (goalRead && (!admission || admission.releasing || admission.releaseUnknown)) throw scopeError('Thread not admitted');
        if (kind === 'call') writeThread = admission;
        if (method === unsubscribeMethod) {
          if (admission?.releasing || !this.#canRelease(id, admission)) {
            throw new ThreadReleaseBlocked('Thread must be admitted and idle with no pending work or uncertain state');
          }
          releaseId = id;
          admission.releasing = transaction = { dispatched: false, conflict: false, closeObserved: false };
        } else if (this.#releaseEnabled) {
          if (admission?.releasing || (kind === 'call' && admission?.releaseUnknown)) {
            throw new ThreadReleaseBlocked('Thread release is pending or uncertain');
          }
          scopedId = id;
          this.#scoped.set(id, (this.#scoped.get(id) ?? 0) + 1);
        }
        meta = await this.#metadata(id, rpc, writeThread);
        if (reportPreflight && method === 'thread/turns/list') reportPreflight.status = meta.thread.status?.type;
        return meta.thread;
      }, { readOnlyTurn: planStage?.role === 'reviewer' });
      if (ownerTask) prepared.dynamicTools = [this.#ownerBrowser.tool];
      if (this.nativeProxyVariables.length && (method === 'thread/start' || method === 'thread/resume')) {
        await this.#excludeNativeProxyFromShell(prepared, rpc);
      }
      signal.throwIfAborted();
      if (scopedId && this.#threads.get(scopedId) !== admission) throw new ThreadReleaseBlocked('Thread admission changed');
      if (transaction && !['idle', 'notLoaded'].includes(meta.thread.status?.type)) {
        throw new ThreadReleaseBlocked('Native Thread must be idle or already unloaded');
      }
      if (kind === 'call' && this.#threads.get(prepared.threadId)?.isolation) return isolatedThread();
      if (method === 'thread/start' || method === 'thread/resume') {
        if (method === 'thread/resume' && this.#unconfirmedStarts > 0) {
          return rpcError('threadUncertain', 'An earlier Thread start has no verified ID. Reconcile in the local Codex session before resuming another Thread.');
        }
        if (method === 'thread/resume' && this.#unconfirmedResumes.has(prepared.threadId)) {
          return rpcError('threadUncertain', 'A previous resume was dispatched without a verified receipt. Reconcile in the local Codex session.');
        }
        if (this.#starts + this.#unconfirmedStarts + this.#unconfirmedResumes.size >= admissionRiskLimit) {
          return rpcError('admissionRiskBusy', 'Too many pending or unconfirmed admissions. Reconcile any unconfirmed Threads locally.');
        }
        if (method === 'thread/resume') {
          if (this.#threads.has(prepared.threadId) || this.#resuming.has(prepared.threadId)) return error('Thread already admitted or resuming');
          if (!['idle', 'notLoaded'].includes(meta.thread.status?.type)) return error('Only idle saved Threads may resume');
          resumeId = prepared.threadId; this.#resuming.add(resumeId);
        }
        this.#starts++; reserved = true;
      }
      if (method.startsWith('turn/')) {
        t = this.#threads.get(prepared.threadId);
        if (!t || t.uncertain) return error('Start or resume a verified idle Thread; uncertain native state requires local reconciliation');
        if (t.goalControlBusy) return error('A Goal control operation is in progress');
        if (method === 'turn/start') {
          if (t.starting || t.active || t.goalStatus === 'active' || meta.thread.status?.type !== 'idle') return error('Thread is not idle');
          t.starting = true; t.completedDuringStart = null; start = true;
          // Invalidate even an in-flight claim before dispatching a successor.
          t.report = undefined;
          // Old Turns can still be read. Only the latest accepted Turn can send.
          t.resultTurn = undefined;
          t.goalObservation = undefined;
          t.goalControlWitness = undefined;
          t.pageSession?.close();
          t.pageObservation = undefined;
          this.events.beginReportWindow(prepared.threadId, observeReportEvent);
          t.stepReceipt = undefined;
          this.events.beginStepWindow(prepared.threadId, observeStepWindow);
          if (t.releaseRisk && this.#earlyTurns.size < earlyTurnSlots) {
            t.earlyTurn = { messages: [], bytes: 0, discarded: new Map() };
            this.#earlyTurns.add(t.earlyTurn);
          } else if (t.releaseRisk) t.earlyUnavailable = true;
        } else if (meta.thread.status?.type !== 'active' || t.active !== (prepared.expectedTurnId ?? prepared.turnId)) return error('Turn is not active on this connection');
      }
      const beforeWrite = kind === 'call' ? () => {
        // The scoped slot and release lock cover metadata, queued dispatch and receipt processing.
        if (writeGuard && !writeGuard(true)) return false;
        if (transaction) {
          if (transaction.conflict || admission.releasing !== transaction || !this.#canRelease(releaseId, admission)) return false;
          transaction.dispatched = true;
        }
        if (resumeId && this.#unconfirmedStarts > 0) return false;
        if (t && (this.#threads.get(prepared.threadId) !== t || t.uncertain || t.goalControlBusy ||
            (start ? !t.starting || t.active : t.active !== (prepared.expectedTurnId ?? prepared.turnId)))) return false;
        dispatched = true;
        if (t) { t.lastBridgeActivityAt = Date.now(); t.activityVersion++; }
        markDispatched(unknownReceipt);
        return true;
      } : undefined;
      const r = await this.#rpc(method, prepared, rpc, goalRead ? goalScopeCurrent : beforeWrite, t);
      if (goalRead) {
        if (!goalScopeCurrent() || await this.boundary.directory(admission.cwd) !== admission.cwd ||
            !goalScopeCurrent()) throw scopeError('Thread not admitted');
        this.#check(this.epoch);
      }
      if (Object.hasOwn(r, 'error')) {
        if (transaction?.conflict) fence();
        return nativeError(r);
      }
      if (transaction) {
        if (!releaseStatuses.has(r.result.status) || transaction.conflict || admission.releasing !== transaction ||
            !this.#canRelease(releaseId, admission)) throw new Error('Native Thread release could not be verified');
        this.#finishRelease(releaseId);
        return { state: 'ok', result: { status: r.result.status }, ...(transaction.closeObserved && { closeObserved: true }) };
      }
      const result = await this.boundary.filterResult(method, prepared, r.result, {
        isAdmitted: id => this.#threads.has(id), expectedCwd: meta?.cwd
      });
      signal.throwIfAborted();
      if (planEvidence) planEvidence(result);
      const scope = eventScope(reserved && await this.#admit(method, prepared, result, signal, ownerTask));
      if (method === 'turn/steer' && result.turnId !== prepared.expectedTurnId) throw new Error('Native Turn scope mismatch');
      if (start && !t.isolation) {
        const turn = result.turn, id = identifier(turn?.id);
        if ((t.active && t.active !== id) || this.#turnScopeConflict(prepared.threadId, {
          method: 'turn/started', params: { turn }
        })) throw new Error('Native Turn scope mismatch');
        if (t.earlyTurn) {
          const early = t.earlyTurn;
          this.#earlyTurns.delete(early);
          t.earlyTurn = undefined;
          t.active = id;
          this.pending.fileTurnStarted(prepared.threadId, id);
          const discarded = early.discarded.get(id);
          // The map is never evicted, so untracked drops cannot belong to a tracked Turn.
          const globalOverflow = discarded ? undefined : early.globalOverflow;
          for (let position = 0; position <= early.messages.length; position++) {
            if (discarded?.positions.has(position) || globalOverflow?.has(position)) {
              this.events.append({ source: 'bridge', method: 'bridge/eventGap',
                params: { threadId: prepared.threadId, ...(discarded && { turnId: id }) } }, { gap: true });
            }
            const message = early.messages[position];
            if (message && notificationTurnId(message) === id) this.#notification(message);
          }
          if (this.pending.list(prepared.threadId).length) this.events.append({ source: 'bridge', method: 'bridge/pendingRequest',
            params: { threadId: prepared.threadId } });
          if ((globalOverflow || discarded?.completed) && t.completedDuringStart !== id) t.uncertain = true;
        }
        if (t.earlyUnavailable) {
          this.events.append({ source: 'bridge', method: 'bridge/eventGap', params: { threadId: prepared.threadId, turnId: id } }, { gap: true });
          if (turn.status === 'inProgress') t.uncertain = true;
        }
        if (turn.status === 'inProgress' && t.completedDuringStart !== id) {
          t.active = id;
          t.verifiedTurn = id;
          if (t.ownerTask) t.ownerTurnId ??= id;
          this.pending.fileTurnStarted(prepared.threadId, id);
        }
        else if (t.active === id) t.active = null;
        if (this.pending.confirmUserInputTurn(prepared.threadId, t.verifiedTurn)) {
          this.events.append({ source: 'bridge', method: 'bridge/pendingRequest', params: { threadId: prepared.threadId } });
        }
      }
      const response = { state: 'ok', result: this.sanitize(publicResult(method, result)), ...scope,
        ...(planStage && { threadId: prepared.threadId }) };
      // The optional hint records state at receipt time. A retained receipt is not a live status read.
      if (start && result.turn?.status === 'inProgress' && t.completedDuringStart !== result.turn.id &&
          this.#activeTurn(prepared.threadId, t, result.turn.id) &&
          this.sanitize(prepared.threadId) === prepared.threadId && this.sanitize(result.turn.id) === result.turn.id) {
        if (t.resumed && !t.releaseRisk && result.turn.error == null && !result.turn.items?.length &&
            !result.turn.truncated && !result.truncated) {
          t.stepReceipt = result.turn.id;
        }
        response.card = { view: 'progress', tool: 'codex_progress_card',
          scope: { epoch: this.epoch, threadId: prepared.threadId, turnId: result.turn.id,
            ...(this.deviceId && { expectedDeviceId: this.deviceId, expectedAdmissionGeneration: t.generation }) } };
        // Only this validated new native start can create eligibility. Replaying
        // an RPC receipt, resuming or reading history never enters this branch.
        if (this.deviceId && !t.completedDuringStart && t.completedTurn !== result.turn.id &&
            result.turn.error == null && !result.turn.truncated && !result.truncated) {
          t.report = { turnId: result.turn.id, source: randomUUID(), state: 'eligible' };
          t.resultTurn = { turnId: result.turn.id };
        }
      }
      const { tempArtifactsDir } = this.boundary;
      if (tempArtifactsDir !== undefined && (reserved || method === 'thread/read')) {
        response.artifactDirectory = this.sanitize(threadArtifactDirectory(tempArtifactsDir, result.thread.id));
      }
      onOversize(originalBytes => {
        if (kind === 'query') return this.#oversizedQuery(method, params, response.result, response.artifactDirectory, originalBytes);
        const artifactDirectory = response.artifactDirectory ?? (tempArtifactsDir !== undefined && prepared.threadId !== undefined ?
          this.sanitize(threadArtifactDirectory(tempArtifactsDir, prepared.threadId)) : undefined);
        return { ...this.#oversizedWrite(method, prepared, result, artifactDirectory, originalBytes), ...scope,
          ...(response.card && { card: response.card }) };
      });
      return response;
    } catch (cause) {
      if (signal.aborted) return;
      if (dispatched && transaction) {
        fence();
        return unknownReceipt();
      }
      if ((t ?? writeThread)?.isolation) return dispatched ? isolatedTurnOutcome() : isolatedThread();
      if (cause instanceof ThreadReleaseBlocked) return rpcError('threadBusy', cause.message);
      if (cause instanceof NativeWriteSkipped && !dispatched && (transaction || (writeGuard && !writeGuard(true)))) {
        return rpcError('scopeRejected', 'Thread admission or selection changed before dispatch');
      }
      if (cause instanceof NativeWriteSkipped) return error('Thread state changed before native dispatch');
      if (cause instanceof NativeCapacityError && !dispatched) return rpcError('nativeBusy', cause.message);
      if (cause instanceof NativeFrameError && !dispatched) return rpcError(cause.reason, cause.message);
      if (dispatched) {
        fence();
        return unknownReceipt();
      }
      if (cause instanceof NativePreflightError) return cause.outcome;
      if (cause instanceof BridgeRequestError) return rpcError(cause.code, cause.message);
      return error('Request rejected by local scope or installed protocol');
    } finally {
      release();
    }
  }
  assertTaskRegistryAdmission({ expectedEpoch, threadId, cwd }) {
    this.#check(expectedEpoch);
    const admission = this.#threads.get(threadId);
    if (!admission || admission.cwd !== cwd || admission.releasing || admission.releaseUnknown ||
        admission.uncertain || admission.isolation || !this.boundary.isCurrentDirectory(cwd)) {
      throw scopeError('Task binding requires a verified, admitted Thread at the selected directory');
    }
  }

  #admissionRows(filter) {
    const now = Date.now();
    const directories = new Map();
    const rows = [];
    for (const [threadId, thread] of this.#threads) {
      const { cwd, generation, name, lastBridgeActivityAt, activityVersion } = thread;
      if (cwd.length > 4096 || this.sanitize(cwd) !== cwd || this.sanitize(threadId) !== threadId) continue;
      if (!directories.has(cwd)) directories.set(cwd, this.boundary.isCurrentDirectory(cwd));
      if (!directories.get(cwd)) continue;
      const idle = !thread.releasing && !thread.releaseUnknown && this.#canRelease(threadId, thread);
      const status = thread.active || thread.starting ? 'active' : idle ? 'idleCandidate' : 'blocked';
      const blockedReason = thread.isolation ? 'isolated' : thread.releaseUnknown || thread.uncertain ? 'uncertain' :
        thread.releasing ? 'releasing' : status === 'active' ? 'active' : idle ? null : 'pendingWork';
      const row = { threadId, cwd, generation, ...(name && { name }), status, blockedReason, lastBridgeActivityAt, activityVersion };
      const goal = this.#observedGoal(threadId, thread);
      if (goal) row.goal = goal;
      if (matchesAdmission(row, filter, now)) rows.push(row);
    }
    return rows.sort((a, b) => (a.lastBridgeActivityAt ?? Infinity) - (b.lastBridgeActivityAt ?? Infinity) ||
      (a.threadId < b.threadId ? -1 : Number(a.threadId !== b.threadId)));
  }
  async releaseResource({ epoch, ...params }) {
    if (this.#accountRouting) await this.verifyAccountRouting();
    if (epoch !== this.epoch) throw scopeError('Stale epoch');
    this.#checkAccountScope();
    if (!this.#releaseEnabled) throw new BridgeRequestError('Only viewing is supported on this connection');
    const request = resourceInput(releaseAction, params);
    const store = this.#threadResources;
    if (request.action === 'preview') {
      this.#check(epoch);
      const rows = this.#admissionRows({});
      const batch = store.create(rows.filter(row => matchesAdmission(row, request.filter, Date.now())), request);
      batch.estimatedRemaining = rows.length - batch.steps.length;
      return store.summary(batch);
    }
    const batch = store.get(request.preview);
    if (request.action === 'close') return store.close(batch);
    if (request.action === 'inspect') {
      if (batch.steps[batch.next]?.state === 'inFlight' && !batch.busy) await this.#collectRelease(batch, batch.steps[batch.next]);
      this.#checkAccountScope();
      const authorized = new Map();
      const rows = batch.steps.map(({ row, state, receipt }, index) => {
        if (!authorized.has(row.cwd)) authorized.set(row.cwd, this.boundary.isCurrentDirectory(row.cwd));
        if (!authorized.get(row.cwd)) return { index, state };
        return { index, ...row, state, ...(receipt && { receipt: { ...receipt,
          ...this.#receiptDisposition({ ...row, release: true }, receipt) } }) };
      });
      return { ...store.summary(batch), ...store.page(rows, request, [batch.id, request.limit]) };
    }
    if (batch.closed) throw scopeError('Release preview is closed');
    if (request.action === 'stop') store.stop(batch);
    if (request.action === 'confirm') { this.#check(epoch); store.confirm(batch); }
    if (request.action === 'next') {
      if (!batch.confirmed || request.index > batch.next || request.index >= batch.steps.length) {
        throw new BridgeRequestError('Confirm the preview and request its current item');
      }
      const step = batch.steps[request.index];
      if (request.index === batch.next && !batch.busy) {
        if (step.state === 'inFlight') await this.#collectRelease(batch, step);
        else if (!batch.stopped && batch.expires > Date.now()) {
          this.#check(epoch);
          const { threadId, generation, activityVersion, cwd } = step.row;
          const current = thread => !batch.stopped && thread.cwd === cwd && thread.activityVersion === activityVersion &&
            this.#canRelease(threadId, thread) && matchesAdmission({ ...thread, threadId, status: 'idleCandidate' }, batch.filter, Date.now());
          if (!this.#threads.has(threadId) || this.#threads.get(threadId).generation !== generation || !current(this.#threads.get(threadId)) ||
              !this.boundary.isCurrentDirectory(cwd)) {
            step.state = 'skipped'; batch.next++;
          } else {
            batch.busy = true;
            step.state = 'inFlight';
            try {
              const receipt = await this.#write({ method: unsubscribeMethod, params: { threadId }, requestKey: step.requestKey },
                generation, batch.ledger, current, [batch.id, generation]);
              this.#settleRelease(batch, step, receipt);
            } catch (cause) {
              if (cause?.code === 'scopeRejected' && !this.#accountScopeChanged) { step.state = 'skipped'; batch.next++; }
              else { step.state = 'unknown'; batch.next++; store.stop(batch); }
            } finally { batch.busy = false; }
          }
        }
      }
    }
    this.#checkAccountScope();
    return store.summary(batch);
  }
  async #collectRelease(batch, step) {
    if (!step.rpcId) return;
    batch.busy = true;
    try {
      const receipt = await batch.ledger.receive({ epoch: this.epoch, rpcId: step.rpcId, waitMs: 0 }, this.#receiptOptions());
      this.#settleRelease(batch, step, receipt);
    } finally { batch.busy = false; }
  }
  #settleRelease(batch, step, receipt) {
    step.rpcId = receipt.rpcId;
    if (receipt.state === 'pending') return;
    step.receipt = receipt;
    step.state = receipt.state === 'ok' ? 'success' : receipt.state === 'unknown' ? 'unknown' :
      ['threadBusy', 'scopeRejected'].includes(receipt.error?.code) ? 'skipped' : 'failed';
    batch.next++;
    if (step.state === 'unknown') this.#threadResources.stop(batch);
  }

  async query(args, { waitMs, progress, reportPreflight, reportLookup, planEvidence } = {}) {
    fields(args, ['method', 'params', 'expectedEpoch']);
    if (args.method === 'bridge/status') {
      if (args.expectedEpoch !== undefined && args.expectedEpoch !== this.epoch) throw scopeError('Stale epoch');
      if (args.params && Object.keys(args.params).length) throw new BridgeRequestError('Status takes no params');
      const { sandbox, approvalPolicy, approvalsReviewer, networkAccess, defaultModel, defaultReasoningEffort, tempArtifactsDir, methods } = this.boundary;
      return { epoch: this.epoch, state: 'ok', result: {
        ready: this.connection.state === 'ready', nativeState: this.connection.state,
        localMethods: ['bridge/thread_admissions', rulesMethod, ...(this.deviceId ? [reportLookupMethod] : [])],
        collaborationRules: rulesIdentity,
        disconnect: this.connection.diagnostic ?? null, bridgeVersion, codexVersion: this.codexVersion,
        version: this.codexVersion, build: this.build, nativeIdentity: this.nativeIdentity, methods, approvals: this.protocol.approvals,
        userInput: this.protocol.supportsUserInput === true,
        rpcCapacity: { ledger: this.ledger.usage, native: this.connection.rpcCapacity ?? null, eventWindows: this.events.windowCount,
          ...(this.#releasedThreads && { releasedThreads: this.#releasedThreads.usage }),
          threads: { admitted: this.#threads.size, opening: this.#starts, unconfirmedStarts: this.#unconfirmedStarts,
          unconfirmedResumes: this.#unconfirmedResumes.size, limit: null, releaseThreshold: this.threadReleaseThreshold,
          releaseSuggested: this.#threads.size >= this.threadReleaseThreshold, admissionRiskLimit },
          eventCache: this.#eventCacheUsage() },
        sandbox, approvalPolicy, approvalsReviewer, browserApprovals: this.browserApprovals,
        defaultModel: defaultModel ?? null, defaultReasoningEffort: defaultReasoningEffort ?? null,
        tempArtifactsDir: this.sanitize(tempArtifactsDir ?? null),
        ...(sandbox === 'workspace-write' ? { workspaceWrite: { networkAccess } } : {})
      } };
    }
    if (args.method === reportLookupMethod) {
      return { state: 'ok', result: await this.#lookupReport(args, reportLookup) };
    }
    if (this.#accountRouting) await this.verifyAccountRouting();
    this.#check(args.expectedEpoch);
    if (args.method === rulesMethod) {
      if (args.params !== undefined) fields(args.params, []);
      return { epoch: this.epoch, state: 'ok', result: { ...rulesIdentity, rules } };
    }
    if (args.method === 'bridge/thread_admissions') {
      const request = resourceInput(admissionList, args.params ?? {});
      const all = this.#admissionRows({});
      const rows = all.filter(row => matchesAdmission(row, request.filter, Date.now()));
      const counts = { idleCandidate: 0, active: 0, blocked: 0 };
      for (const row of all) counts[row.status]++;
      return { epoch: this.epoch, state: 'ok', result: { canRelease: this.#releaseEnabled,
        counts, visibleAdmissions: all.length, releaseThreshold: this.threadReleaseThreshold,
        releaseSuggested: all.length >= this.threadReleaseThreshold,
        ...this.#threadResources.browse(rows, all, request) } };
    }
    if (!queryMethods.includes(args.method) || !this.boundary.methods.includes(args.method)) throw new BridgeRequestError('Method not allowed');
    const params = args.params ?? {};
    return this.#submit({ epoch: this.epoch, method: args.method, params, progress },
      context => this.#run('query', args.method, params, { ...context, reportPreflight, planEvidence }), (_, reason) => error(reason === 'native-frame-too-large'
        ? 'Native frame exceeded the transport limit. Get the current epoch from bridge/status and retry the original read with less detail or a smaller page. A single oversized item requires local access.'
        : 'Native connection closed before the read could be verified. Get the current epoch from bridge/status before retrying.'), waitMs);
  }
  async call(args) {
    fields(args, ['method', 'params', 'expectedEpoch', 'requestKey', 'expectedAdmissionGeneration']);
    if (this.#accountRouting) await this.verifyAccountRouting();
    this.#check(args.expectedEpoch);
    identifier(args.requestKey);
    if (!callMethods.includes(args.method) || !this.boundary.methods.includes(args.method)) throw new BridgeRequestError('Method not allowed');
    const generation = args.expectedAdmissionGeneration === undefined ? undefined : identifier(args.expectedAdmissionGeneration);
    if (generation !== undefined && (args.method === 'thread/start' || args.method === 'thread/resume')) throw scopeError('Admission generation requires an existing Thread');
    return this.#write(args, generation);
  }
  get taskGoalControlEnabled() {
    return !!this.deviceId && !!this.build.instanceId && this.boundary.methods.includes('thread/goal/get') &&
      this.protocol.fields.has('thread/goal/set');
  }
  #updateGoalControlStatus(thread, status) {
    if (thread.goalControlStatus !== status) thread.goalControlRevision++;
    thread.goalControlStatus = status;
  }
  async #taskGoalRelatedWork(witness, cwd, current, signal) {
    if (!witness.children.size) return 'unverified';
    const rpc = { signal: AbortSignal.any([signal, AbortSignal.timeout(600)]), lane: 'query' };
    for (const child of witness.children) {
      const eligible = () => current() && !this.#threads.has(child) && !this.#releasedThreads?.risk(child);
      if (!eligible() || rpc.signal.aborted) continue;
      try {
        const reply = await this.#rpc('thread/read', { threadId: child, includeTurns: false }, rpc, eligible);
        const native = reply.result?.thread;
        if (native?.status?.type === 'active' && await this.boundary.scope(native, child) === cwd && eligible() && !rpc.signal.aborted) {
          return 'runningObserved';
        }
      } catch { /* A missing or inaccessible child supplies no evidence. */ }
    }
    return 'unverified';
  }
  #currentTaskGoal(threadId, thread, witness, cwd, generation) {
    // An unseen Turn may fence Turn controls while the original Goal witness remains valid.
    return !!witness && this.#threads.get(threadId) === thread && thread.cwd === cwd && thread.generation === generation &&
      this.events.generation(threadId) === generation && thread.goalControlWitness === witness &&
      !thread.releasing && !thread.releaseUnknown && !thread.releaseRisk && !thread.starting && !thread.isolation && !thread.ownerTask &&
      this.connection.state === 'ready' && !this.#accountRouting && !this.#accountScopeChanged && this.boundary.isCurrentDirectory(cwd);
  }
  async taskGoalObservation({ deviceId, threadId, lastTurnId, cwd }) {
    if (!this.taskGoalControlEnabled || deviceId !== this.deviceId) return;
    const thread = this.#threads.get(threadId), witness = thread?.goalControlWitness;
    const generation = thread?.generation;
    const current = () => this.#currentTaskGoal(threadId, thread, witness, cwd, generation);
    if (!witness || witness.turnId !== lastTurnId || !current()) return;
    const rpc = { signal: AbortSignal.timeout(2100), lane: 'query' };
    const activity = thread.activityVersion;
    const notice = thread.goalControlStatus;
    const revision = thread.goalControlRevision;
    try {
      const { thread: native } = await this.#metadata(threadId, rpc);
      const reply = await this.#rpc('thread/goal/get', { threadId }, rpc, current);
      const goal = reply.result?.goal;
      if (!current() || goal?.threadId !== threadId || goalIdentity(goal) !== witness.identity || thread.goalControlStatus !== notice) return;
      const relatedWork = await this.#taskGoalRelatedWork(witness, cwd, current, rpc.signal);
      if (!current() || thread.goalControlRevision !== revision) return;
      const threadState = thread.activityVersion !== activity ? 'unverified' :
        native.status?.type === 'idle' ? 'idle' : native.status?.type === 'active' ? 'active' : 'unverified';
      const originalActive = threadState === 'active' && this.#activeTurn(threadId, thread, lastTurnId);
      const available = !thread.goalControlBusy && !thread.goalControlUnconfirmed;
      const actions = !available || threadState === 'unverified' ? [] : goal.status === 'active' ? ['pause', 'stop'] :
        goal.status === 'paused' && threadState === 'idle' && relatedWork !== 'runningObserved' && !this.#reportPending(threadId) ? ['resume'] :
          goal.status === 'paused' && originalActive ? ['stop'] : [];
      return { goalStatus: goal.status, threadState, relatedWork, actions, originalActive, revision,
        scope: { epoch: this.epoch, deviceId, instanceId: this.build.instanceId, threadId, turnId: lastTurnId, admissionGeneration: generation } };
    } catch { /* A failed read supplies no action. */ }
  }
  async controlTaskGoal(args, withBinding) {
    const { action, cwd, threadId, turnId, expectedDeviceId, expectedInstanceId, expectedControlRevision,
      expectedEpoch, expectedAdmissionGeneration, requestKey } = args;
    if (this.#accountRouting) await this.verifyAccountRouting();
    this.#check(expectedEpoch);
    identifier(requestKey);
    const thread = this.#threads.get(identifier(threadId));
    const witness = thread?.goalControlWitness;
    const current = () => this.#currentTaskGoal(threadId, thread, witness, cwd, expectedAdmissionGeneration);
    if (!this.taskGoalControlEnabled || !['pause', 'stop', 'resume'].includes(action) ||
        expectedDeviceId !== this.deviceId || expectedInstanceId !== this.build.instanceId ||
        witness?.turnId !== turnId || !current()) throw scopeError('Original Goal and task admission could not be verified');
    return this.#submit({ epoch: expectedEpoch, requestKey, method: 'task/goal/control', params: args,
      writeScope: expectedAdmissionGeneration, beforeNew: () => {
        if (!current() || (expectedControlRevision !== undefined && thread.goalControlRevision !== expectedControlRevision)) {
          throw scopeError('Original Goal and task admission changed');
        }
        return { threadId, generation: expectedAdmissionGeneration, cwd };
      } }, context => this.#withGoalControlBinding(context, withBinding, { args, thread, witness, current }),
    dispatched => dispatched ? unknownWrite() : error('Goal control was not dispatched'));
  }
  async #withGoalControlBinding({ signal, markDispatched, onExpire }, withBinding, { args, thread, witness, current }) {
    const { action, cwd, threadId, turnId, expectedActiveTurnId, expectedControlRevision } = args;
    let dispatched = false;
    const unconfirmed = () => {
      thread.goalControlUnconfirmed = true;
      return unknownWrite();
    };
    onExpire(() => dispatched ? unconfirmed() : rpcError('rpcAssociationExpired', 'Goal control expired before dispatch'));
    return withBinding(async binding => {
      const fresh = () => expectedControlRevision === undefined || thread.goalControlRevision === expectedControlRevision;
      if (!current() || !fresh() || binding.lastTurnId !== turnId || thread.goalControlBusy || thread.writeWaits.size || thread.goalControlUnconfirmed) {
        return rpcError('scopeRejected', 'Task binding changed or an earlier Goal control requires reconciliation');
      }
      thread.goalControlBusy = true;
      const rpc = { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), lane: 'control' };
      const dispatch = () => {
        if (!current()) return false;
        dispatched = true;
        markDispatched(unknownWrite);
        return true;
      };
      const getGoal = async () => {
        const reply = await this.#rpc('thread/goal/get', { threadId }, rpc, current, thread);
        const goal = reply.result?.goal;
        if (!current() || goal?.threadId !== threadId || goalIdentity(goal) !== witness.identity) {
          throw scopeError('Goal changed');
        }
        return goal;
      };
      const readThread = async () => (await this.#metadata(threadId, rpc, thread)).thread;
      try {
        const initial = await getGoal();
        const status = action === 'resume' ? 'active' : 'paused';
        if (initial.status !== status && initial.status !== (action === 'resume' ? 'paused' : 'active')) {
          return rpcError('goalTransitionRejected', 'The native Goal state does not allow this transition');
        }
        const activityAtRead = thread.activityVersion;
        const before = await readThread();
        if (action === 'resume' && initial.status !== 'active' &&
            (initial.status !== 'paused' || before.status?.type !== 'idle' || this.#reportPending(threadId))) {
          return error('Resume requires the original paused Goal and a verified idle Thread');
        }
        if (action === 'resume' && initial.status === 'paused' &&
            await this.#taskGoalRelatedWork(witness, cwd, current, rpc.signal) === 'runningObserved') {
          return error('A directly started Agent is still running');
        }
        if (initial.status !== status) {
          // Recheck the original Goal at the last read before the scoped mutation.
          const notice = thread.goalControlStatus;
          if ((await getGoal()).status !== initial.status) return error('Goal status changed before control');
          const reply = await this.#rpc('thread/goal/set', { threadId, origin: 'user', status }, rpc,
            () => fresh() && thread.goalControlStatus === notice && (action !== 'resume' || thread.activityVersion === activityAtRead) && dispatch(), thread);
          if (reply.result?.goal?.status !== status || goalIdentity(reply.result.goal) !== witness.identity) throw scopeError('Goal write unverified');
        }
        const saved = await getGoal();
        if (saved.status !== status && saved.status !== 'complete') throw scopeError('Goal status unverified');
        this.#updateGoalControlStatus(thread, saved.status);
        // Control a Turn only with its own original admission witness. In particular,
        // a successor with the same root is still not authorized by this operation.
        let interruption = 'notDispatched';
        const interruptVersion = thread.activityVersion;
        const exactTurn = () => current() && expectedActiveTurnId === turnId && interruptVersion === thread.activityVersion &&
          this.#activeTurn(threadId, thread, turnId);
        if (status === 'paused' && saved.status === 'paused' && exactTurn() && this.boundary.methods.includes('turn/interrupt')) {
          const fields = this.protocol.fields.get('thread/turns/list');
          if (fields?.has('limit') && fields.has('sortDirection') && (await readThread()).status?.type === 'active') {
            const reply = await this.#rpc('thread/turns/list', { threadId, sortDirection: 'desc', limit: 1,
              ...(fields.has('itemsView') && { itemsView: 'summary' }) }, rpc, current, thread);
            const latest = reply.result?.data?.[0];
            if (!reply.result?.truncated && reply.result?.data?.length === 1 && latest?.id === turnId &&
                latest.status === 'inProgress' && !latest.truncated && latest.error == null && exactTurn()) {
              const interrupted = await this.#rpc('turn/interrupt', { threadId, turnId }, rpc, () => exactTurn() &&
                thread.goalControlStatus === 'paused' && dispatch(), thread).catch(cause => {
                if (!(cause instanceof NativeWriteSkipped) || exactTurn()) throw cause;
              });
              if (interrupted) interruption = Object.hasOwn(interrupted, 'error') ? 'rejected' : 'accepted';
            }
          }
        }
        const activity = thread.activityVersion;
        const observed = await readThread();
        const relatedWork = await this.#taskGoalRelatedWork(witness, cwd, current, rpc.signal);
        const finalGoal = await getGoal();
        if (finalGoal.status !== status && finalGoal.status !== 'complete') throw scopeError('Goal changed during control');
        thread.goalStatus = finalGoal.status;
        const threadState = activity !== thread.activityVersion ? 'unverified' :
          observed.status?.type === 'idle' ? 'idle' : observed.status?.type === 'active' ? 'active' : 'unverified';
        if (status === 'paused' && expectedActiveTurnId !== undefined && threadState === 'active' && interruption === 'notDispatched') {
          interruption = 'activeTurnUnverified';
        }
        return { state: 'ok', result: { goalStatus: finalGoal.status, threadState, interruption, relatedWork } };
      } catch (cause) {
        if (dispatched) return unconfirmed();
        return cause instanceof BridgeRequestError ? rpcError(cause.code, cause.message) : error('Could not verify native Goal state');
      } finally { thread.goalControlBusy = false; }
    }).catch(() => dispatched ? unconfirmed() : rpcError('scopeRejected', 'The task binding could not be verified'));
  }
  get ownerBrowserEnabled() { return !!this.#ownerBrowser; }
  #ownerScope(threadId,admission,turnId) {
    return Object.freeze({...admission.ownerTask,deviceId:this.deviceId,instanceId:this.build.instanceId,
      epoch:this.epoch,admissionGeneration:admission.generation,threadId,turnId,cwd:admission.cwd});
  }
  #endOwnerBrowser(threadId,admission,turnId) {
    if (this.#ownerBrowser?.end) {
      void Promise.resolve(this.#ownerBrowser.end(this.#ownerScope(threadId,admission,turnId))).catch(()=>{});
    }
  }
  async requestOwnerBrowser({expectedEpoch,...proposal}) {
    if (this.#accountRouting) await this.verifyAccountRouting();
    this.#check(expectedEpoch);
    if (!this.#ownerBrowser?.propose) throw scopeError('Test owner browser unavailable');
    const cwd = await this.boundary.directory(proposal.cwd);
    this.#check(expectedEpoch);
    return this.#ownerBrowser.propose({...proposal,cwd,epoch:this.epoch});
  }
  async startOwnerBrowserThread({ cwd, projectId, taskKey, expectedEpoch, requestKey }) {
    if (!this.#ownerBrowser || !this.boundary.methods.includes('thread/start')) throw scopeError('Test owner browser unavailable');
    if (this.#accountRouting) await this.verifyAccountRouting();
    this.#check(expectedEpoch);
    identifier(requestKey);
    const ownerTask = Object.freeze({projectId:identifier(projectId),taskKey:identifier(taskKey)});
    cwd = await this.boundary.directory(cwd);
    if (await this.#ownerBrowser.canRegister({...ownerTask,cwd,epoch:this.epoch}) !== true) throw scopeError('Test owner browser unavailable');
    this.#check(expectedEpoch);
    // Keep this choice in the idempotency scope, independent of ordinary Thread starts.
    return this.#write({method:'thread/start',params:{cwd},requestKey}, undefined, this.ledger,
      undefined, JSON.stringify(['test-owner-browser',ownerTask]), undefined, ownerTask);
  }
  async #ownerBrowserCall(message) {
    const {params, id} = message;
    const reject = () => this.connection.respond(id,{result:{success:false,contentItems:[]}});
    if (!this.protocol.request(ownerBrowserRequest,params) || params.namespace != null ||
        params.tool !== this.#ownerBrowser.tool.name) return reject();
    const {threadId,turnId,callId} = params;
    const admission = this.#threads.get(threadId);
    let receipt;
    const admittedCurrent = () => this.connection.state === 'ready' && !this.#accountScopeChanged &&
      !this.#accountRouting && !!admission?.ownerTask && !admission.releaseRisk &&
      admission.ownerTurnId === turnId &&
      this.#activeTurn(threadId,admission,turnId) && this.boundary.isCurrentDirectory(admission.cwd) &&
      !this.pending.hasOutstanding(threadId);
    const isCurrent = () => admittedCurrent() && !receipt?.completed;
    const args = params.arguments;
    if (!isCurrent() || !object(args) || Object.keys(args).length !== 1 ||
        !['read','scrollDown','navigate','click'].includes(args.operation) ||
        typeof callId !== 'string' || !callId.length || callId.length > 128) return reject();
    if (admission.ownerCalls?.turnId !== turnId) admission.ownerCalls = {turnId,calls:new Set(),running:false};
    const state = admission.ownerCalls;
    const rpc = this.pending.idKey(id);
    if (rpc.length > 256) return reject();
    if (state.calls.has(rpc)) return;
    if (state.running || state.calls.size >= 256 || state.calls.has('call:'+callId)) return reject();
    state.calls.add(rpc);
    state.calls.add('call:'+callId);
    state.running = true;
    const settled = Promise.withResolvers();
    receipt = state.pending = {callId,confirm:settled.resolve,dispatched:false,completed:false};
    let wrote = false, outcomeUnknown = false;
    try {
      const scope = this.#ownerScope(threadId,admission,turnId);
      await this.#ownerBrowser.perform(scope,args.operation,isCurrent,async (value, canDeliver) => {
        if (wrote || !isCurrent() || canDeliver() !== true || !object(value) ||
            Object.keys(value).some(key => key==='matches'
              ? !Array.isArray(value.matches) || value.matches.length>6 || value.matches.some(match=>typeof match!=='boolean')
              : !['sameTab','documentReady','scrolled','navigated','clicked','approvedPage'].includes(key) ||
                typeof value[key] !== 'boolean') || value.sameTab !== true) return false;
        const result = {success:true,contentItems:[{type:'inputText',text:JSON.stringify(value)}]};
        if (!this.protocol.reply(ownerBrowserRequest,result)) return false;
        try {
          wrote = await this.connection.respond(id,{result},()=>{
            if (!isCurrent() || canDeliver() !== true) return false;
            receipt.dispatched = true;
            return true;
          }) === true;
        } catch (error) {
          outcomeUnknown = true;
          throw error;
        }
        if (wrote) {
          const expired = AbortSignal.timeout(4000);
          const confirmed = await Promise.race([settled.promise,new Promise((_,reject) => {
            expired.addEventListener('abort',()=>reject(new Error('Owner browser receipt unverified')),{once:true});
          })]);
          if (!confirmed || !admittedCurrent()) throw new Error('Owner browser completion failed or expired');
        }
        return wrote;
      });
    } catch {
      // The receipt is deliberately content-free on denial, disconnect or an uncertain write.
    } finally {
      state.running = false;
      state.pending = undefined;
    }
    if (!wrote && !outcomeUnknown && !receipt.completed && this.connection.state === 'ready') await reject();
  }
  async #write(args, generation, ledger = this.ledger, current = () => true, writeScope = generation, planStage, ownerTask) {
    const guard = generation === undefined ? undefined : (dispatch = false) => {
      const thread = this.#threads.get(args.params?.threadId);
      if (thread?.generation === generation && this.boundary.isCurrentDirectory(thread.cwd) && current(thread)) return true;
      if (dispatch) return false;
      throw scopeError('Thread admission or selection changed');
    };
    return this.#submit({ epoch: this.epoch, requestKey: args.requestKey, method: args.method, params: args.params,
      beforeNew: guard && (() => {
        guard();
        const { threadId } = args.params;
        return { threadId, generation, cwd: this.#threads.get(threadId).cwd, release: args.method === unsubscribeMethod };
      }), writeScope },
    context => this.#run('call', args.method, args.params, context, guard, planStage, ownerTask),
    // A plan holds the registry lock only through a short dispatch window.
    // An accepted write can settle later through its existing receipt.
    dispatched => dispatched ? unknownWrite() : error('Native connection closed before the write was dispatched'),
    planStage ? Math.min(this.waitMs, 1000) : this.waitMs, ledger);
  }
  planAdmission(scope) {
    this.assertTaskRegistryAdmission({ ...scope, expectedEpoch: scope.epoch });
    if (scope.deviceId !== this.deviceId) throw scopeError('Plan device changed');
    const thread = this.#threads.get(scope.threadId);
    if (thread.generation !== scope.admission) throw scopeError('Plan admission changed');
    return { version: thread.activityVersion, active: !!thread.active || thread.starting,
      pending: this.#reportPending(scope.threadId) };
  }
  async startPlanStage(scope, stage, requestKey, allowed) {
    if (this.#accountRouting) await this.verifyAccountRouting();
    this.planAdmission(scope);
    if (!this.boundary.methods.includes('turn/start')) throw scopeError('Native plan dispatch is unavailable');
    return this.#write({ method: 'turn/start', params: { threadId: scope.threadId,
      input: [{ type: 'text', text: stage.dispatchedInput ?? stage.input }] }, requestKey }, scope.admission, this.ledger,
    thread => thread.cwd === scope.cwd && !thread.releasing && !thread.isolation && !thread.uncertain &&
      !this.#reportPending(scope.threadId) && allowed(thread.activityVersion), scope.admission, stage);
  }
  async planStageEvidence(scope, turnId, stage) {
    const observation = this.planAdmission(scope);
    if (observation.pending) return { state: 'pendingInteraction' };
    if (observation.active) return { state: 'running' };
    const options = { waitMs: Math.min(this.waitMs, 1500), reportPreflight: {} };
    const method = 'thread/turns/list', fields = this.protocol.fields.get(method);
    if (!fields?.has('limit') || !fields.has('sortDirection')) return { state: 'unverified' };
    const snapshot = await this.query({ method, expectedEpoch: scope.epoch, params: {
      threadId: scope.threadId, limit: 1, sortDirection: 'desc', ...(fields.has('itemsView') && { itemsView: 'summary' })
    } }, options);
    if (snapshot.state === 'pending') return { state: 'running' };
    const latest = snapshot.result?.data?.[0];
    if (snapshot.state !== 'ok' || options.reportPreflight.status !== 'idle' || snapshot.truncated ||
        snapshot.result?.truncated || snapshot.result?.data?.length !== 1 || latest?.id !== turnId || latest.truncated) {
      return { state: 'unverified' };
    }
    if (latest.status !== 'completed' || latest.error != null) return { state: 'failed' };
    let gate = 'unverified';
    const evidence = await this.query({ method: 'thread/items/list', expectedEpoch: scope.epoch, params: {
      threadId: scope.threadId, turnId, limit: 100
    } }, { waitMs: options.waitMs, planEvidence(result) {
      if (result.nextCursor || result.backwardsCursor || result.truncated ||
          result.data.some(entry => entry.truncated || entry.item?.truncated)) return;
      const items = result.data.map(entry => entry.item);
      const messages = items.filter(item => item?.type === 'userMessage');
      const input = messages[0]?.content?.[0];
      const commands = items.filter(item => item?.type === 'commandExecution' &&
        item.command === stage.command && item.cwd === scope.cwd);
      if (messages.length !== 1 || messages[0].content?.length !== 1 || input?.type !== 'text' ||
          input.text !== (stage.dispatchedInput ?? stage.input) || commands.length !== 1) return;
      gate = commands[0].status === 'completed' && commands[0].exitCode === 0 ? 'completed' : 'failed';
      if (gate !== 'completed' || stage.role !== 'reviewer') return;
      const finals = items.filter(item => item?.type === 'agentMessage' && item.phase === 'final_answer');
      const text = finals[0]?.text;
      const verdict = finals.length === 1 && typeof text === 'string' && text.length <= 256 &&
        /^\s*\{\s*"verdict"\s*:\s*"(pass|fail)"\s*,\s*"candidateDigest"\s*:\s*"([a-f0-9]{64})"\s*\}\s*$/.exec(text);
      if (!verdict || verdict[2] !== stage.candidateDigest) gate = 'reviewUnverified';
      else if (verdict[1] === 'fail') gate = 'reviewRejected';
    } });
    if (evidence.state === 'pending') return { state: 'running' };
    if (evidence.state !== 'ok' || evidence.truncated) return { state: 'unverified' };
    if (gate !== 'completed') return { state: gate };
    const current = this.planAdmission(scope);
    if (current.active || current.pending || current.version !== observation.version) return { state: 'unverified' };
    return { state: 'completed', version: current.version };
  }
  #receiptOptions(returnPendingAtCapacity = false) {
    return { returnPendingAtCapacity, projectScope: (scope, result) => {
      if (!this.boundary.isCurrentDirectory(scope.cwd)) throw scopeError('Receipt directory is outside the current scope');
      return this.#receiptDisposition(scope, result);
    } };
  }
  #receiptDisposition({ threadId, generation, release }, result) {
    const current = this.#threads.get(threadId);
    const releasedAdmission = !current && release && result.state === 'ok';
    return { historicalAdmission: !releasedAdmission && current?.generation !== generation };
  }
  async #submit(args, run, onDisconnect, waitMs = this.waitMs, ledger = this.ledger) {
    try {
      const id = ledger.submit(args, run, onDisconnect);
      const receipt = await ledger.receive({ epoch: this.epoch, rpcId: id, waitMs }, this.#receiptOptions(true));
      if (this.#accountRouting) await this.verifyAccountRouting();
      if (this.#accountScopeChanged && args.requestKey !== undefined &&
          (receipt.state !== 'error' || (receipt.error?.category === 'nativeError' && receipt.error.stage !== 'preflight'))) {
        const { epoch, rpcId, retentionMs, admissionGeneration, historicalAdmission } = receipt;
        return { epoch, rpcId, retentionMs, ...(admissionGeneration && { admissionGeneration, historicalAdmission }), ...unknownWrite() };
      }
      this.#checkAccountScope();
      return receipt;
    } catch (cause) {
      if (!(cause instanceof RpcCapacityError)) throw cause;
      return { epoch: this.epoch, ...rpcError('rpcBusy', cause.message) };
    }
  }
  async receive(args, { progressDisplay = false } = {}) {
    fields(args, ['epoch', 'threadId', 'rpcId', 'cursor', 'waitMs', 'limit', 'detail']);
    if (args.epoch !== this.epoch) throw scopeError('Stale epoch');
    if (this.#accountRouting) await this.verifyAccountRouting();
    this.#checkAccountScope();
    if ((args.threadId === undefined) === (args.rpcId === undefined)) throw new BridgeRequestError('Choose one scope');
    if (args.rpcId !== undefined) {
      fields(args, ['epoch', 'rpcId', 'waitMs']); identifier(args.rpcId);
      const receipt = await this.ledger.receive(args, this.#receiptOptions());
      if (this.#accountRouting) await this.verifyAccountRouting();
      this.#checkAccountScope();
      return receipt;
    }
    this.#check(args.epoch); const t = this.#threads.get(identifier(args.threadId));
    if (!t || await this.boundary.directory(t.cwd) !== t.cwd || this.#threads.get(args.threadId) !== t) throw scopeError('Thread not admitted');
    const r = await this.events.receive({ ...args, maxBytes: receiveBytes, progressDisplay,
      ...(t.pageSession || this.pending.list(args.threadId).length ? { waitMs: 0 } : {}) });
    if (this.#accountRouting) await this.verifyAccountRouting();
    this.#check(args.epoch);
    const cwd = await this.boundary.directory(t.cwd);
    if (this.#accountRouting) await this.verifyAccountRouting();
    this.#checkAccountScope();
    if (cwd !== t.cwd || this.#threads.get(args.threadId) !== t) throw scopeError('Thread not admitted');
    const pendingRequests = this.pending.list(args.threadId);
    const page = t.pageSession;
    const pageRequest = page && this.#activeTurn(args.threadId, t, page.scope.turnId) && !pendingRequests.length &&
      page.available() && { tool: 'codex_page_card', scope: page.scope };
    return { ...r, ...eventScope(t.releaseRisk), pendingRequests, threadFault: t.isolation ?? null,
      ...(pageRequest && { pageRequest }) };
  }
  async pageCard(args) {
    const t = this.#threads.get(args.threadId), page = t?.pageSession;
    const check = () => {
      this.#reportScope(args, t);
      if (!page || t.pageSession !== page || page.scope.requestId !== args.requestId ||
          page.scope.turnId !== args.turnId || !this.#activeTurn(args.threadId, t, args.turnId) ||
          this.#reportPending(args.threadId)) throw scopeError('Page request unavailable');
    };
    check();
    const result = await page.perform(args, check);
    if (result.token) check();
    return result;
  }
  #activeTurn(threadId, admission, turnId) {
    return !!admission && this.#threads.get(threadId) === admission && !admission.isolation &&
      !admission.releasing && !admission.releaseUnknown && !admission.uncertain &&
      admission.active === turnId && admission.verifiedTurn === turnId;
  }
  #observedGoal(threadId, thread, anchorTurnId) {
    const observation = thread.goalObservation;
    if (!observation || observation.anchor !== thread.resultTurn || (anchorTurnId && observation.anchor.turnId !== anchorTurnId) ||
        thread.starting || thread.releasing || thread.releaseUnknown || thread.isolation || thread.releaseRisk ||
        this.events.generation(threadId) !== thread.generation || !this.boundary.isCurrentDirectory(thread.cwd) ||
        !thread.goalStatus || this.#accountScopeChanged || this.#accountRouting || this.connection.state !== 'ready') return;
    return { status: thread.goalStatus, unverifiedTurnStart: observation.observedStart };
  }
  async #nativeGoalActivity(threadId, thread, turnId, signal) {
    const observation = thread.goalObservation;
    const current = () => observation?.observedStart && observation.turnId === turnId &&
      thread.goalObservation === observation && this.#threads.get(threadId) === thread &&
      !signal?.aborted && this.#observedGoal(threadId, thread);
    if (!current()) return;
    const method = 'thread/turns/list', fields = this.protocol.fields.get(method);
    if (!fields?.has('limit') || !fields.has('sortDirection')) return;
    const reportPreflight = {};
    let snapshot;
    try {
      snapshot = await this.query({ method, expectedEpoch: this.epoch, params: {
        threadId, limit: 1, sortDirection: 'desc', ...(fields.has('itemsView') && { itemsView: 'summary' })
      } }, { waitMs: Math.min(this.waitMs, 1500), reportPreflight });
    } catch { return; }
    const latest = snapshot.result?.data?.[0];
    if (current() && reportPreflight.status === 'active' && snapshot.state === 'ok' && !snapshot.truncated &&
        !snapshot.result?.truncated && snapshot.result?.data?.length === 1 &&
        latest?.id === turnId && latest.status === 'inProgress' && !latest.truncated && latest.error == null) {
      return { status: 'inProgress' };
    }
  }
  #reportScope(args, t) {
    const { epoch, threadId, turnId, expectedDeviceId, expectedAdmissionGeneration, task } = args;
    this.#check(epoch);
    if (!t || t !== this.#threads.get(threadId) || !this.deviceId || expectedDeviceId !== this.deviceId ||
        expectedAdmissionGeneration !== t.generation || this.events.generation(threadId) !== t.generation ||
        t.releasing || t.releaseUnknown || t.isolation || t.uncertain || !this.boundary.isCurrentDirectory(t.cwd)) {
      throw scopeError('Automatic report scope changed');
    }
    const scope = { epoch, threadId, turnId, admissionGeneration: t.generation, deviceId: this.deviceId };
    const tag = task && this.#progressContinuations.itemKey(scope,
      ['task', task.projectId, task.taskKey, task.bindingRevision]);
    return { scope, tag };
  }
  #reportPending(threadId) {
    return this.pending.hasOutstanding(threadId) || this.pending.list(threadId).length > 0;
  }
  #reportTerminal(t, record) {
    return (t.report === record || t.resultTurn === record) &&
      !(t.report === record && t.goalStatus === 'active') &&
      !t.starting && !t.active && !t.verifiedTurn && !record.fault &&
      reportTerminals.has(record.terminal) && t.completedTurn === record.turnId;
  }
  #reserveResult(turn, { tag }, { mountId, attemptId, retry }) {
    const prior = turn.permit;
    if (prior && (!retry || !prior.retryDigest || prior.mountId !== mountId || prior.tag !== tag ||
        prior.attemptId !== retry.attemptId || !timingSafeEqual(prior.retryDigest, leaseHash(retry.token)))) return;
    if (!prior && retry) return;
    // Keep the previous grant occupied if verifying a retry fails.
    turn.permit = { mountId, attemptId, tag, prior };
    return turn.permit;
  }
  #grantResult(permit) {
    const retryToken = randomBytes(32).toString('base64url');
    permit.retryDigest = leaseHash(retryToken);
    delete permit.prior;
    return retryToken;
  }
  #releaseResult(turn, permit) {
    if (permit && turn.permit === permit && !permit.retryDigest) turn.permit = permit.prior;
  }
  // Both open and reportCheck are pure reads. No allocation of an owner
  // slot, no renewal of a lease and no consumption during a progress read.
  #progressReportInfo(args, view, matches) {
    const { threadId, turnId, reportCheck } = args;
    const t = this.#threads.get(threadId), r = t?.report;
    const fallback = reportCheck ? { reportCheck: { ...reportCheck, state: 'unverified' } } : {};
    if (!r || r.turnId !== turnId || view.state !== 'ready' || view.terminalUnconfirmed ||
        view.notices.some(code => ['threadFault', 'conflictingStatus', 'conflictingDuration'].includes(code))) return fallback;
    const unread = view.notices.includes('eventMore');
    if (unread && reportCheck) return fallback;
    const context = this.#reportScope(args, t);
    if (!Object.values(context.scope).every(value =>
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,511}$/.test(value) && this.sanitize(value) === value)) return fallback;
    const prefix = this.events.reportPrefix(threadId, turnId);
    if (!matches || r.fault || t.starting || this.#reportPending(threadId) || prefix === 'unknown') return fallback;
    if (reportCheck) {
      // A number-bearing notice must still have its original, unexpired automatic permit.
      if (reportCheck.reportTaskNumber !== undefined &&
          (reportCheck.reportTaskNumber !== reportTaskNumber(reportCheck.ref) ||
            !(Date.now() < r.noticeUntil) || t.resultTurn?.permit !== r.permit)) return fallback;
      return r.state === 'claimed' && r.ref === reportCheck.ref && r.tag === context.tag &&
        this.#reportTerminal(t, r) && view.status === r.terminal
        ? { reportCheck: { ...reportCheck, state: 'claimed' } } : fallback;
    }
    if (!unread && r.state === 'claimed' && r.tag === context.tag && this.#reportTerminal(t, r) && view.status === r.terminal) {
      // A remount may suppress duplicate result requests. It gains no ref, lease or send authority.
      return { claimed: true };
    }
    const priorWindowLoss = view.status === 'completed' && !view.nativeError && !view.nativeErrorDetails &&
      view.result?.truncated === false && view.notices.length === 1 && view.notices[0] === 'gap' &&
      view.reportPrefixVerified === true && prefix === 'evicted' && this.events.hasOnlyWindowLoss(threadId, turnId);
    if (args.autoReport && r.state === 'eligible' && !r.registration && this.#reportTerminal(t, r) &&
        view.status === r.terminal && view.resultRequest === 'available' && view.cursor && view.continuation &&
        !view.waitingResponding && (!view.notices.length || priorWindowLoss)) {
      // The accepted Turn ended before the ordinary opening could issue an offer.
      return { terminalAtOpen: true };
    }
    if (r.state !== 'eligible' || r.registration || !view.activeTurnVerified || !view.continuation || view.nativeError || view.nativeErrorDetails ||
        view.waiting || view.pendingApprovals !== 0 || !this.#activeTurn(threadId, t, turnId)) return fallback;
    if (unread) {
      if (view.notices.some(code => !['eventMore', 'gap', 'eventTruncated'].includes(code)) ||
          (view.notices.includes('gap') && prefix !== 'evicted' && !view.notices.includes('eventTruncated'))) return fallback;
    } else if (view.notices.length && !view.reportPrefixVerified) return fallback;
    return { offer: this.#offers.issue(r.source, context, unread) };
  }
  #reportSlot() {
    let used = 0;
    for (const t of this.#threads.values()) {
      const r = t.report;
      const deadline = r?.deadline ?? r?.registration?.deadline;
      if (!deadline) continue;
      if (Date.now() >= deadline) t.report = undefined;
      else used++;
    }
    return used < reportBudget;
  }
  #findReportClaim(number) {
    let match;
    for (const [threadId, admission] of this.#threads) {
      const claim = admission.report;
      if (claim?.state !== 'claimed' || reportTaskNumber(claim.ref) !== number) continue;
      if (match) return;
      match = { threadId, admission, claim };
    }
    return match;
  }
  async #lookupReport({ expectedEpoch: epoch, params }, { expectedDeviceId, stores } = {}) {
    const unverified = { state: 'unverified' };
    try {
      fields(params, ['reportTaskNumber']);
      const number = params.reportTaskNumber;
      if (epoch !== this.epoch || !expectedDeviceId || expectedDeviceId !== this.deviceId ||
          typeof number !== 'string' || !reportTaskNumberPattern.test(number)) return unverified;
      if (this.#accountRouting) await this.verifyAccountRouting();
      this.#check(epoch);
      const match = this.#findReportClaim(number);
      if (!match) return unverified;
      const { threadId, admission, claim } = match;
      const { turnId, ref, task } = claim;
      const native = { epoch, threadId, turnId, expectedAdmissionGeneration: admission.generation };
      const scope = { ...native, expectedDeviceId };
      const reportCheck = { version: 1, ref, reportTaskNumber: number };
      const args = { ...scope, ...(task && { task }), reportCheck };
      const current = () => this.#reportTerminal(admission, claim) && !this.#reportPending(threadId) &&
        Date.now() < claim.noticeUntil && admission.resultTurn?.permit === claim.permit;
      const context = this.#reportScope(args, admission);
      if (!current() || context.tag !== claim.tag || (task &&
          (!stores || [task.projectId, task.taskKey].some(value => this.sanitize(value) !== value)))) return unverified;

      // Check the native latest Turn even when the retained event window looks terminal.
      const { first, last } = this.events.windowPosition(threadId);
      if (await this.#readLatestReportTerminal(scope, claim) !== true) return unverified;
      let position = {};
      let sequence = first - 1;
      // Every signed cursor must consume part of this fixed, retained range.
      while (sequence < last) {
        if (!current()) return unverified;
        const view = await this.progress({ ...native, ...position }, undefined, { args, stores });
        const window = this.events.windowPosition(threadId);
        if (window.first !== first || window.last !== last || !current()) return unverified;
        if (view.reportInfo?.reportCheck?.state === 'claimed') {
          this.#reportScope(args, admission);
          if (this.#findReportClaim(number)?.claim !== claim || !current()) return unverified;
          return { state: 'found', scope, ...(task && { task: { ...task } }), reportCheck };
        }
        if (!view.notices.includes('eventMore')) return unverified;
        const { cursor, continuation } = view;
        const checkpoint = this.#progressContinuations.open(continuation, context.scope, cursor);
        if (!checkpoint?.eventCursor) return unverified;
        const next = this.events.windowPosition(threadId, checkpoint.eventCursor).sequence;
        if (next <= sequence) return unverified;
        sequence = next;
        position = { cursor, continuation };
      }
      return unverified;
    } catch {
      return unverified;
    }
  }
  #reportAtTail({ epoch, threadId }, checkpoint) {
    const page = this.events.read({ epoch, threadId, cursor: checkpoint.eventCursor, detail: 'all', limit: 1 });
    return !page.gap && !page.hasMore && !page.messages.length && page.nextCursor === checkpoint.eventCursor;
  }
  async #latestReportTerminal(args, context, r, requiresOwner = false) {
    const { epoch, threadId, continuation, cursor } = args;
    const checkpoint = this.#progressContinuations.open(continuation, context.scope, cursor);
    if (!checkpoint?.eventCursor || checkpoint.taskTag !== context.tag) throw scopeError('Invalid report checkpoint');
    const end = checkpoint.terminal;
    if ((requiresOwner && checkpoint.reportMount !== r.mountId) || end?.status !== r.terminal ||
        (end.status === 'completed' && (end.error || checkpoint.nativeErrorDetails)) ||
        checkpoint.provisional || checkpoint.conflict || checkpoint.nativeError || checkpoint.durationConflict || checkpoint.rpcId) return false;
    if (!this.#reportAtTail({ epoch, threadId }, checkpoint)) return false;
    return this.#readLatestReportTerminal(args, r, end.durationSource === 'native' ? end.durationMs : undefined);
  }
  async #readLatestReportTerminal({ epoch, threadId, turnId }, r, duration) {
    const method = 'thread/turns/list', fields = this.protocol.fields.get(method);
    if (!this.boundary.methods.includes(method) || !fields?.has('limit') || !fields.has('sortDirection')) return false;
    const params = { threadId, limit: 1, sortDirection: 'desc', ...(fields.has('itemsView') && { itemsView: 'summary' }) };
    // A terminal history row can coexist with an active Thread even without a status event.
    // Keep the preflight observation outside the public receipt.
    const reportPreflight = {};
    const receipt = await this.query({ method, expectedEpoch: epoch, params },
      { waitMs: Math.min(this.waitMs, 1500), reportPreflight });
    if (reportPreflight.status !== 'idle' || receipt.truncated || receipt.result?.truncated) return false;
    if (receipt.state === 'pending') return 'pending';
    // Match progress history checks at the receipt, page and selected Turn only.
    if (receipt.state !== 'ok') return false;
    const rows = receipt.result?.data;
    const latest = rows?.[0];
    if (rows?.length !== 1 || latest?.id !== turnId || latest.truncated ||
        latest.status !== r.terminal || (latest.status === 'completed' && latest.error != null)) return false;
    const durations = [latest.durationMs, r.duration, duration].filter(value => value != null);
    return durations.every(ms => Number.isSafeInteger(ms) && ms >= 0 && ms === durations[0]);
  }
  async #lateReportPosition(args, checkpoint, r) {
    if (checkpoint.terminal) return args;
    // Completion overtook the card's running read. Advance that exact signed
    // position in Bridge and require terminal evidence before arming.
    const { epoch, threadId, turnId, expectedAdmissionGeneration, cursor, continuation } = args;
    const view = await this.progress({ epoch, threadId, turnId, expectedAdmissionGeneration, cursor, continuation });
    if (view.state === 'ready' && view.status === r.terminal && !view.terminalUnconfirmed && view.continuation &&
        view.notices.every(code => code === 'gap' || code === 'eventTruncated')) {
      return { ...args, cursor: view.cursor, continuation: view.continuation };
    }
  }
  async #manualReport(args, stores, t, context) {
    const { threadId, turnId, mountId, attemptId, terminal, cursor, continuation } = args;
    const turn = t.resultTurn;
    const current = () => turn?.turnId === turnId && turn.terminal === terminal && this.#reportTerminal(t, turn) &&
      this.events.reportPrefix(threadId, turnId) !== 'unknown';
    if (!current()) return suppress('unverifiedTerminal');
    if (this.#reportPending(threadId)) return suppress('pendingInteraction');
    const permit = this.#reserveResult(turn, context, args);
    if (!permit) return suppress('alreadyClaimed');
    const tail = this.events.lastSequence(threadId);
    try {
      if (await this.#latestReportTerminal(args, context, turn) !== true) return suppress('unverifiedTerminal');
      if (!await reportTaskMatches(args, t.cwd, stores)) throw scopeError('Result request task binding changed');
      this.#reportScope(args, t);
      if (this.#reportPending(threadId)) return suppress('pendingInteraction');
      if (turn.permit !== permit || !current() || this.events.lastSequence(threadId) !== tail ||
          !this.#progressContinuations.open(continuation, context.scope, cursor)) return suppress('unverifiedTerminal');
      return { version: 1, mountId, attemptId, terminal, state: 'granted', retryToken: this.#grantResult(permit) };
    } finally { this.#releaseResult(turn, permit); }
  }
  async #verifyReportGrant(args, stores, t, context, r, turn) {
    const { threadId, turnId, ref, mountId, attemptId, lease } = args;
    if (r.state !== 'claimed' || !r.grantUntil) return suppress('alreadyClaimed');
    if (r.ref !== ref || r.mountId !== mountId || r.attemptId !== attemptId || r.tag !== context.tag ||
        !timingSafeEqual(r.digest, leaseHash(lease))) throw scopeError('Invalid report grant');
    const permit = turn.permit;
    const current = () => permit?.retryDigest && permit === turn.permit && permit.mountId === mountId &&
      permit.attemptId === attemptId && this.#reportTerminal(t, r) && this.#reportTerminal(t, turn) &&
      this.events.reportPrefix(threadId, turnId) !== 'unknown';
    if (Date.now() >= r.grantUntil) return suppress('expired');
    if (!current()) return suppress('unverifiedTerminal');
    if (this.#reportPending(threadId)) return suppress('pendingInteraction');
    const tail = this.events.lastSequence(threadId);
    if (await this.#latestReportTerminal(args, context, r) !== true) return suppress('unverifiedTerminal');
    if (!await reportTaskMatches(args, t.cwd, stores)) throw scopeError('Automatic report task binding changed');
    this.#reportScope(args, t);
    if (Date.now() >= r.grantUntil) return suppress('expired');
    if (this.#reportPending(threadId)) return suppress('pendingInteraction');
    if (!current() || this.events.lastSequence(threadId) !== tail ||
        !this.#progressContinuations.open(args.continuation, context.scope, args.cursor)) return suppress('unverifiedTerminal');
    return { version: 1, ref, mountId, attemptId, terminal: r.terminal, state: 'verified' };
  }
  async progressReport(args, stores) {
    const { threadId, turnId, ref, mountId, attemptId, operation, task } = args;
    const t = this.#threads.get(threadId), context = this.#reportScope(args, t);
    if (operation === 'manual') return this.#manualReport(args, stores, t, context);
    const r = t.report;
    if (!r || r.turnId !== turnId || t.starting) return suppress('notEligible');
    const arm = operation === 'arm';
    const resultTurn = t.resultTurn;
    if (resultTurn?.turnId !== turnId) return suppress('notEligible');
    if (operation === 'verifyGrant') return this.#verifyReportGrant(args, stores, t, context, r, resultTurn);
    if (r.state === 'claimed' || (r.state === 'checking' && (!arm || !args.recover))) return suppress('alreadyClaimed');
    if (resultTurn.permit && r.state !== 'checking') return suppress('alreadyClaimed');
    let permit, checkpoint, registration, unreadOffer;
    if (arm) {
      const offer = this.#offers.verify(r.source, context, ref, args.offer);
      if (!offer) throw scopeError('Invalid automatic report offer');
      const { expires, unread } = offer;
      unreadOffer = unread;
      if (expires <= Date.now()) return suppress('expired');
      if (unreadOffer && (!args.recover || !args.continuation)) return suppress('notEligible');
      const sameOffer = owner => owner.ref === ref && owner.tag === context.tag && owner.deadline === expires;
      if (r.state === 'checking') {
        return suppress(r.holdUntil && sameOffer(r) && r.mountId !== mountId && !r.retired?.has(mountId)
          ? 'ownerBusy' : 'alreadyClaimed');
      }
      if (r.registration) return suppress(args.recover && r.registration.recover && sameOffer(r.registration)
        ? 'ownerBusy' : 'alreadyArmed');
      if (r.state === 'armed') {
        if (!args.recover || !r.holdUntil || !sameOffer(r) || r.retired?.has(mountId)) return suppress('alreadyArmed');
        if (r.mountId !== mountId && Date.now() < r.holdUntil) {
          const busy = suppress('ownerBusy');
          // Only a verified terminal contender can use a hold deadline to
          // advance a read. A reservation or checking claim has no such deadline.
          if (args.lease || r.holdUntil >= expires || !this.#reportTerminal(t, r)) return busy;
          const readPosition = () => this.#progressContinuations.open(args.continuation, context.scope, args.cursor);
          let position;
          try {
            position = readPosition();
            if (!position?.eventCursor || position.taskTag !== context.tag || position.terminal?.status !== r.terminal ||
                position.reportUnread || position.provisional || position.conflict || position.nativeError ||
                position.durationConflict || position.rpcId ||
                (r.terminal === 'completed' && (position.terminal.error || position.nativeErrorDetails))) return busy;
            if (task) {
              if (!await reportTaskMatches(args, t.cwd, stores) || !readPosition()) return busy;
              this.#reportScope(args, t);
            }
          } catch (error) {
            if (error instanceof BridgeRequestError && error.code === 'scopeRejected') return busy;
            throw error;
          }
          if (!this.#reportTerminal(t, r) || t.report !== r || t.resultTurn !== resultTurn ||
              r.state !== 'armed' || r.registration || resultTurn.permit || r.mountId === mountId ||
              r.retired?.has(mountId) || !sameOffer(r) || r.holdUntil >= expires ||
              this.#reportPending(threadId) || this.events.reportPrefix(threadId, turnId) === 'unknown' ||
              !this.#reportAtTail(args, position)) return busy;
          const retryAfterMs = r.holdUntil - Date.now();
          return retryAfterMs > 0 && retryAfterMs <= reportHoldMs ? { ...busy, retryAfterMs } : busy;
        }
      }
      if (args.lease && (r.state !== 'armed' || r.mountId !== mountId ||
          !timingSafeEqual(r.digest, leaseHash(args.lease)))) throw scopeError('Invalid report owner');
      if (args.continuation) {
        checkpoint = this.#progressContinuations.open(args.continuation, context.scope, args.cursor);
        if (!checkpoint?.eventCursor || checkpoint.taskTag !== context.tag) throw scopeError('Invalid report checkpoint');
        if (args.recover && (checkpoint.reportUnread || checkpoint.conflict || checkpoint.provisional || checkpoint.durationConflict || checkpoint.rpcId ||
            (!r.terminal && (checkpoint.nativeError || checkpoint.nativeErrorDetails || checkpoint.terminal)))) {
          return suppress('notEligible');
        }
        if (unreadOffer && !this.#reportAtTail(args, checkpoint)) return suppress('verificationPending');
      }
      if (!this.#activeTurn(threadId, t, turnId) && !checkpoint) return suppress('unverifiedTerminal');
      if (!r.deadline && !this.#reportSlot()) return suppress('unavailable');
      registration = r.registration = { ref, tag: context.tag, deadline: expires, recover: args.recover };
    } else {
      if (operation !== 'claim' || r.state !== 'armed') return suppress('notEligible');
      if (r.ref !== ref || r.mountId !== mountId || r.tag !== context.tag ||
          !timingSafeEqual(r.digest, leaseHash(args.lease))) throw scopeError('Invalid report owner');
      const now = Date.now();
      if (r.retired?.has(mountId) || (now < r.deadline && r.holdUntil && now >= r.holdUntil)) return suppress('expired');
      permit = this.#reserveResult(resultTurn, context, args);
      r.state = 'checking';
    }
    // Serialize arm validation without replacing a holder until it succeeds.
    // Retire a failed claim unless read-only verification is still pending or
    // a verified short-hold expiry permits a new mount.
    const deadline = registration?.deadline ?? r.deadline;
    const canWaitForHistory = arm ? args.recover : !!r.holdUntil;
    let tail = this.events.lastSequence(threadId);
    try {
      if (Date.now() >= deadline) return suppress('expired');
      if (this.#reportPending(threadId)) return suppress('pendingInteraction');
      const terminalScope = () => this.#reportTerminal(t, r) &&
        this.events.reportPrefix(threadId, turnId) !== 'unknown';
      let position, verification;
      if (!arm || r.terminal) {
        if (!terminalScope() || (arm && !checkpoint)) return suppress('unverifiedTerminal');
        position = arm ? await this.#lateReportPosition(args, checkpoint, r) : args;
        verification = position && await this.#latestReportTerminal(position, context, r, !arm);
        if (!verification || (verification === 'pending' && !canWaitForHistory)) return suppress('unverifiedTerminal');
      }
      if (!await reportTaskMatches(args, t.cwd, stores)) throw scopeError('Automatic report task binding changed');
      if (arm && !position && r.terminal) {
        if (!checkpoint || !terminalScope() || this.#reportPending(threadId)) return suppress('unverifiedTerminal');
        tail = this.events.lastSequence(threadId);
        position = await this.#lateReportPosition(args, checkpoint, r);
        verification = position && await this.#latestReportTerminal(position, context, r);
        if (!verification || (verification === 'pending' && !args.recover)) return suppress('unverifiedTerminal');
        if (!await reportTaskMatches(args, t.cwd, stores)) throw scopeError('Automatic report task binding changed');
      }
      this.#reportScope(args, t);
      if (t.report !== r || t.starting || r.fault ||
          (arm ? r.registration !== registration || r.state === 'checking' : r.state !== 'checking')) return suppress('notEligible');
      if (this.#reportPending(threadId)) return suppress('pendingInteraction');
      if (position && (!terminalScope() || this.events.lastSequence(threadId) !== tail ||
          !this.#progressContinuations.open(position.continuation, context.scope, position.cursor))) return suppress('unverifiedTerminal');
      const now = Date.now();
      if (now >= deadline) return suppress('expired');
      const owner = { version: 1, ref, mountId };
      if (arm) {
        if (resultTurn.permit) return suppress('alreadyClaimed');
        if (r.retired?.has(mountId)) return suppress('alreadyArmed');
        if ((!position && (!this.#activeTurn(threadId, t, turnId) || r.terminal)) ||
            this.events.reportPrefix(threadId, turnId) === 'unknown') return suppress('notEligible');
        if (args.recover && !position &&
            !this.#progressContinuations.open(args.continuation, context.scope, args.cursor)) return suppress('notEligible');
        if (unreadOffer && !position && !this.#reportAtTail(args, checkpoint)) return suppress('verificationPending');
        if (verification === 'pending') return suppress('verificationPending');
        const lease = args.recover ? this.#offers.lease(args.offer, mountId) : randomBytes(32).toString('base64url');
        const holdUntil = args.recover ? Math.min(deadline, now + reportHoldMs) : undefined;
        if (r.mountId && r.mountId !== mountId) (r.retired ??= new Set()).add(r.mountId);
        Object.assign(r, { state: 'armed', ref, mountId, tag: context.tag, deadline, holdUntil, digest: leaseHash(lease) });
        return { ...owner, state: 'armed', lease, holdUntil,
          ...(holdUntil && { timing: { holdMs: holdUntil - now, offerMs: deadline - now } }) };
      }
      if (resultTurn.permit !== permit || !this.#reportTerminal(t, resultTurn)) return suppress('unverifiedTerminal');
      if (r.holdUntil && now >= r.holdUntil) {
        // This claim finished verification and was never granted. Preserve the
        // signed offer for another mount and release only this reservation.
        (r.retired ??= new Set()).add(mountId);
        r.state = 'armed';
        return suppress('expired');
      }
      if (verification === 'pending') {
        r.state = 'armed';
        return suppress('verificationPending');
      }
      const retryToken = this.#grantResult(permit);
      t.report = { state: 'claimed', ref, turnId, tag: r.tag, terminal: r.terminal, duration: r.duration, noticeUntil: deadline, permit,
        ...(task && { task: { projectId: task.projectId, taskKey: task.taskKey, bindingRevision: task.bindingRevision } }),
        ...(r.holdUntil && { mountId, attemptId, digest: r.digest, grantUntil: Math.min(deadline, now + reportGrantMs) }) };
      return { ...owner, state: 'granted', attemptId, terminal: r.terminal, retryToken };
    } finally {
      this.#releaseResult(resultTurn, permit);
      if (arm && r.registration === registration) delete r.registration;
      if (t.report === r && ((!arm && r.state === 'checking') ||
          (arm && !args.recover && r.state === 'eligible'))) t.report = undefined;
    }
  }
  // This display read never supplies a report request or exposes a cursor.
  async taskExecution({ deviceId, epoch, admissionGeneration, cwd, threadId, turnId, taskPrimary, requireStartWitness }, signal) {
    const admission = this.#threads.get(threadId);
    const needsWitness = taskPrimary || requireStartWitness;
    const witness = needsWitness ? admission?.resultTurn : undefined;
    // Only an accepted start in this admission creates resultTurn.
    if (needsWitness && (!witness || witness.turnId !== turnId)) return;
    if (taskPrimary && epoch === undefined && admissionGeneration === undefined) {
      epoch = this.epoch;
      admissionGeneration = admission.generation;
    }
    const witnessed = () => admission.resultTurn === witness && !admission.starting && !witness.fault &&
      (this.#activeTurn(threadId, admission, turnId) || this.#reportTerminal(admission, witness));
    const scoped = () => !signal?.aborted && deviceId === this.deviceId && epoch === this.epoch && admission &&
      this.#threads.get(threadId) === admission && admission.generation === admissionGeneration &&
      this.events.generation(threadId) === admissionGeneration && admission.cwd === cwd &&
      !admission.isolation && !admission.releasing && !admission.releaseUnknown &&
      !this.#accountScopeChanged && !this.#accountRouting && this.boundary.isCurrentDirectory(cwd);
    const originalGoal = () => scoped() && this.#observedGoal(threadId, admission, turnId);
    const current = () => scoped() && (admission.uncertain ? originalGoal() : !needsWitness || witnessed());
    if (!current()) return;
    const scope = { epoch, threadId, turnId, expectedAdmissionGeneration: admissionGeneration };
    const until = performance.now() + 4500;
    let position, view;
    for (let page = 0; page < 6 && performance.now() < until; page++) {
      try { view = await this.progress({ ...scope, ...position }); }
      catch { view = undefined; break; }
      if (!current()) return;
      if (!view.notices?.includes('eventMore')) break;
      if (!view.cursor || !view.continuation || view.cursor === position?.cursor) break;
      position = { cursor: view.cursor, continuation: view.continuation };
    }
    const clean = view?.state === 'ready' && !view.terminalUnconfirmed && !view.notices?.some(code =>
      ['eventMore', 'threadFault', 'conflictingStatus'].includes(code));
    const running = clean && view.status === 'inProgress' && view.activeTurnVerified && this.#activeTurn(threadId, admission, turnId);
    const historicalGoal = admission.uncertain && originalGoal();
    if (!historicalGoal && !running && (!clean || !reportTerminals.has(view.status) ||
        (needsWitness && witness.terminal !== view.status))) return;
    // Preserve the original Turn's readable checklist. The following query
    // contributes only a status observation, never a successor's steps or ID.
    const nativeObservation = historicalGoal &&
      await this.#nativeGoalActivity(threadId, admission, admission.goalObservation.turnId, signal);
    if (!current()) return;
    const stale = !clean || (historicalGoal && view.status !== 'completed') ||
      view.planStale || view.planPartial || view.planTruncated || view.reportedStepsOverLimit;
    const steps = !stale && (view.plan ?? view.reportedSteps);
    const status = historicalGoal ? 'completed' : view.status;
    const currentGoal = status === 'completed' && originalGoal();
    return { status: running && (view.waiting || view.waitingResponding || view.pendingApprovals > 0) ? 'waiting' : status,
      ...(currentGoal && { goal: currentGoal }),
      ...(nativeObservation && { nativeObservation }),
      ...(steps && { source: view.plan ? 'native' : 'executor',
        steps: steps.map(({ step, status, blocked }) => ({ step, status, ...(blocked && { blocked: true }) })) }),
      ...(stale && { stepsUnverified: true }) };
  }
  async progress(args, link, reportRequest) {
    fields(args, ['epoch', 'threadId', 'turnId', 'cursor', 'continuation', 'expectedAdmissionGeneration']);
    const scope = { epoch: identifier(args.epoch), threadId: identifier(args.threadId), turnId: identifier(args.turnId) };
    const { epoch, threadId, turnId } = scope;
    if (epoch !== this.epoch) throw scopeError('Stale epoch');
    if (args.cursor !== undefined && args.continuation === undefined) {
      throw scopeError('Progress continuation required');
    }
    const admission = this.#threads.get(threadId);
    const checkBinding = () => {
      this.#check(epoch);
      if (!admission || this.#threads.get(threadId) !== admission || admission.releasing || admission.releaseUnknown ||
          (args.expectedAdmissionGeneration !== undefined && args.expectedAdmissionGeneration !== admission.generation)) {
        throw scopeError('Thread admission changed');
      }
    };
    checkBinding();
    const admissionScope = { ...scope, admissionGeneration: admission.generation, ...(this.deviceId && { deviceId: this.deviceId }) };
    const resume = args.continuation === undefined ? undefined : this.#progressContinuations.open(args.continuation, admissionScope, args.cursor);
    if (args.continuation !== undefined && typeof resume?.eventCursor !== 'string') throw scopeError('Invalid progress continuation');
    // A native checkpoint cannot acquire or switch tasks. Keep the original
    // tag on a mismatch so the native view can still advance independently.
    const task = link?.expectedDeviceId === this.deviceId && this.deviceId &&
      args.expectedAdmissionGeneration === admission.generation ? link.task : undefined;
    const tag = task && this.#progressContinuations.itemKey(admissionScope,
      ['task', task.projectId, task.taskKey, task.bindingRevision]);
    const taskTag = resume ? resume.taskTag : tag;
    let revision = resume?.handoffRevision ?? 0, overall, taskVerified = false;
    const eligible = () => !admission.isolation && !admission.uncertain && this.boundary.isCurrentDirectory(admission.cwd);
    const readOverall = tag && tag === taskTag ? async () => {
      let timer;
      try {
        if (!eligible()) return;
        const summary = await Promise.race([
          link.read({ ...task, deviceId: this.deviceId, cwd: admission.cwd, threadId, turnId }),
          new Promise(resolve => { timer = setTimeout(resolve, 1500); })
        ]);
        // Clearing a report can also remove the only Turn evidence. Advance
        // the revision floor only for a previously linked checkpoint.
        if (summary && (!summary.detached || revision > 0) && summary.revision >= revision && eligible()) {
          revision = summary.revision;
          taskVerified = !summary.detached;
          overall = summary.detached ? { revision } : summary;
        }
      } catch { /* Optional storage failure leaves native progress intact. */ }
      finally { clearTimeout(timer); }
      checkBinding();
    } : undefined;
    const progress = { admission, turnId, fromReceipt: resume?.rpcId };
    const completedSteps = () => admission.stepReceipt === turnId && admission.completedTurn === turnId &&
      !admission.active && !admission.starting && admission.steps?.turnId !== turnId &&
      this.events.completedStepWindow(threadId, turnId);
    const historicalReportScope = () => this.deviceId && reportRequest?.args.expectedDeviceId === this.deviceId &&
      args.expectedAdmissionGeneration === admission.generation && eligible() && tag === taskTag && (!link || task) &&
      this.events.hasOnlyWindowLoss(threadId) &&
      !admission.starting && admission.active !== turnId && admission.report?.turnId !== turnId &&
      admission.resultTurn?.turnId !== turnId && !this.#reportPending(threadId);
    let eventTail, eventFirst;
    const { lastObservedActivity, historical, stepsOnly, lastReport, ...view } = await readProgress(scope, args.cursor, {
      receive: async options => {
        const page = await this.receive(options, { progressDisplay: true });
        eventTail = page.window?.last;
        eventFirst = page.window?.first;
        return page;
      },
      pending: () => { checkBinding(); return this.pending.list(threadId); },
      query: (method, params) => {
        checkBinding();
        return this.query({ method, expectedEpoch: epoch, params }, { waitMs: Math.min(this.waitMs, 1500), progress });
      },
      resume: history => {
        checkBinding();
        return this.ledger.receiveProgress({ epoch, ...history }, progress);
      },
      isolated: () => { checkBinding(); return !!admission.isolation; },
      historySteps: admission.resumed && this.deviceId && args.expectedAdmissionGeneration === admission.generation &&
        eligible() && tag === taskTag && (!link || !!task),
      lastReportHistory: historicalReportScope(),
      completedSteps,
      unrelatedPrefix: () => this.events.unrelatedHistoryPrefix(threadId, turnId),
      retainedSteps: () => admission.steps?.turnId === turnId ? admission.steps : undefined,
      nativeBeforeReport: message => this.#nativeBeforeReport.get(message),
      readOverall,
      seal: (cursor, history) => {
        const checkpoint = taskTag ? { ...history, taskTag, handoffRevision: revision } : history;
        const report = admission.report;
        if (report?.state === 'armed' && report.tag === taskTag && report.turnId === turnId &&
            history.terminal?.status === report.terminal && this.#reportTerminal(admission, report)) {
          const owned = this.#progressContinuations.seal(admissionScope, cursor, { ...checkpoint, reportMount: report.mountId });
          if (owned) return owned;
        }
        return this.#progressContinuations.seal(admissionScope, cursor, checkpoint);
      },
      itemKey: id => this.#progressContinuations.itemKey(admissionScope, id),
      supports: (method, field) => this.boundary.methods.includes(method) &&
        (field === undefined || this.protocol.fields.get(method)?.has(field)),
      active: () => this.#activeTurn(threadId, admission, turnId)
    }, resume);
    // Report native activity separately from this Turn's verified control scope.
    const observedNativeTurn = admission.goalObservation;
    const nativeObservation = view.status === 'unknown' && args.expectedAdmissionGeneration === admission.generation &&
      !view.notices.includes('conflictingStatus') && await this.#nativeGoalActivity(threadId, admission, turnId);
    // Recheck the admission and activity *after* any optional storage I/O.
    const gapOnly = view.notices.every(code => code === 'gap' || code === 'eventTruncated') && tag === taskTag;
    const prefix = view.notices.includes('gap') && gapOnly;
    const observedClaim = admission.report?.state === 'claimed' && admission.report.turnId === turnId ? admission.report : undefined;
    const resultScope = reportRequest?.args.expectedDeviceId === this.deviceId && this.deviceId &&
      args.expectedAdmissionGeneration === admission.generation && reportTerminals.has(view.status);
    const needsReportMatch = reportRequest &&
      (reportRequest.verifyTask || !reportRequest.prefixOnly || (prefix && args.continuation) || observedClaim);
    // A verified task can support read-only chat recovery without an overall report.
    const checkRecoveryTask = task && !overall && tag === taskTag && eligible() && reportRequest?.stores &&
      view.state === 'ready' && view.status !== 'unknown' && !view.terminalUnconfirmed &&
      !view.notices.some(code => code === 'threadFault' || code === 'conflictingStatus');
    const taskMatches = (needsReportMatch || resultScope || checkRecoveryTask) &&
      await reportTaskMatches(reportRequest.args, admission.cwd, reportRequest.stores);
    checkBinding();
    // Isolation prevents active controls. A read of the still-verified task
    // can show that fault and continue through the original event window.
    const isolatedProgressRead = reportRequest?.prefixOnly && !reportRequest.args.autoReport &&
      !reportRequest.args.reportCheck && admission.isolation && view.notices.includes('threadFault') &&
      this.boundary.isCurrentDirectory(admission.cwd);
    const goal = args.expectedAdmissionGeneration === admission.generation && this.#observedGoal(threadId, admission, turnId);
    const goalHistoryRead = goal && admission.uncertain && reportRequest?.prefixOnly && !reportRequest.args.autoReport &&
      !reportRequest.args.reportCheck && view.state === 'ready' && view.status === 'completed' && !view.terminalUnconfirmed &&
      !view.notices.includes('conflictingStatus');
    if (reportRequest?.verifyTask && (!taskMatches || !task || tag !== taskTag ||
        (!eligible() && !isolatedProgressRead && !goalHistoryRead))) {
      throw scopeError('Progress task binding changed');
    }
    const projectedRunning = view.state === 'ready' && view.status === 'inProgress';
    const stillActive = projectedRunning && this.#activeTurn(threadId, admission, turnId);
    if (projectedRunning) {
      // Compare the position captured by the read, leaving any newer events to the existing cursor.
      const latestTail = this.events.lastSequence(threadId);
      const unread = latestTail > eventTail;
      if (unread && !view.notices.includes('eventMore')) view.notices.push('eventMore');
      if (unread) {
        if (view.plan || view.reportedSteps) view.planStale = true;
        if (view.verification) view.verification.prior = true;
      }
      if (!stillActive || eventTail === undefined || latestTail !== eventTail) {
        if (view.activity?.state === 'current' || view.activity === null) {
          if (lastObservedActivity) view.activity = lastObservedActivity;
          else delete view.activity;
        }
      }
      if (!stillActive) {
        Object.assign(view, { state: 'unverified', status: 'unknown' });
        delete view.waiting;
        delete view.waitingResponding;
        delete view.pendingApprovals;
      }
    }
    const activeTurnVerified = stillActive && !view.terminalUnconfirmed && !view.nativeError &&
      this.deviceId && args.expectedAdmissionGeneration === admission.generation;
    // Only this read can attest a historical report. It is never part of the
    // signed checkpoint, current plan, approval or automatic notice decision.
    if (historical && (stepsOnly || !view.verification) && !view.terminalUnconfirmed && view.state === 'ready') {
      const gap = view.notices.includes('gap');
      // Same-Turn history can only contribute a list, never a command exit.
      // Unlike an unrelated prefix it also requires an unchanged event tail.
      const stable = gap && !stepsOnly ? this.events.unrelatedHistoryPrefix(threadId, turnId)
        : eventTail === this.events.lastSequence(threadId) && (!stepsOnly || completedSteps());
      if (!eligible() || (link && !taskVerified)) view.historyBlocked = 'binding';
      else if (!stable) view.historyBlocked = 'windowChanged';
      else if (view.notices.every(code => code === 'gap' || (!stepsOnly && code === 'historyMore'))) {
        Object.assign(view, historical);
        if (historical.historicalReportedSteps && gap) view.historyGapExcluded = true;
      }
    }
    const result = { ...view, ...(this.deviceId && { deviceId: this.deviceId, admissionGeneration: admission.generation }),
      ...(goal && { goal }),
      ...(nativeObservation && admission.goalObservation === observedNativeTurn &&
        this.#observedGoal(threadId, admission) && { nativeObservation }),
      ...(overall && view.state === 'ready' && !view.terminalUnconfirmed && view.status !== 'unknown' &&
        !view.notices.includes('conflictingStatus') && !admission.isolation && { task, overall }),
      ...((checkRecoveryTask && taskMatches && view.state === 'ready' && eligible() ||
        goalHistoryRead && taskMatches && tag === taskTag && task) && { task }),
      ...(activeTurnVerified && { activeTurnVerified: true }) };
    const r = admission.report;
    if (activeTurnVerified && r?.turnId === turnId &&
        (r.state === 'eligible' || (r.state === 'armed' && r.tag === taskTag))) {
      result.reportPending = this.#reportPending(threadId);
    }
    if (resultScope) {
      const turn = admission.resultTurn;
      const verified = taskMatches && eligible() && tag === taskTag && (!reportRequest.args.task || task) &&
        !view.terminalUnconfirmed && view.state === 'ready' && view.continuation &&
        eventTail === this.events.lastSequence(threadId) &&
        view.notices.every(code => code === 'gap' || code === 'eventTruncated') &&
        turn?.turnId === turnId && turn.terminal === view.status && this.#reportTerminal(admission, turn) &&
        this.events.reportPrefix(threadId, turnId) !== 'unknown' &&
        !view.waiting && view.pendingApprovals === 0 && !this.#reportPending(threadId);
      const checking = r?.state === 'checking' && r.holdUntil && r.tag === taskTag;
      result.resultRequest = !verified ? 'unavailable' : !turn.permit ? 'available' : checking ? 'checking' : 'occupied';
      if (result.resultRequest === 'available' && args.continuation && view.notices.length) result.reportPrefixVerified = true;
    }
    // The signed position may still describe a lost interval. Compare the
    // independent snapshot with the latest steps actually read, whether
    // retained in the event window or recovered from the admission.
    const steps = admission.steps;
    const reportPrefix = this.events.reportPrefix(threadId, turnId);
    const verifiedReportTerminal = this.deviceId && args.expectedAdmissionGeneration === admission.generation &&
      view.state === 'ready' && !view.terminalUnconfirmed && r?.turnId === turnId &&
      this.#reportTerminal(admission, r) && view.status === r.terminal;
    if ((activeTurnVerified || verifiedReportTerminal) && view.planStale && !view.planPartial && !view.planTruncated &&
        steps?.turnId === turnId && !steps.incomplete && steps.sequence === view.stepSequence &&
        (steps.sequence < eventFirst || view.notices.includes('gap')) && steps.sequence <= eventTail &&
        eventTail === this.events.lastSequence(threadId) &&
        reportPrefix === 'evicted' && view.notices.every(code => code === 'gap') &&
        !this.#reportPending(threadId) && eligible()) {
      const { plan, reportedSteps, planPartial, reportedStepsOverLimit } = steps.snapshot;
      if (!planPartial && !reportedStepsOverLimit && (plan?.length || reportedSteps?.length)) {
        Object.assign(result, steps.snapshot, { stepsRecovered: true });
        delete result.planStale;
      }
    }
    const page = admission.pageSession;
    if (activeTurnVerified && page?.scope.turnId === turnId && page.available() &&
        !this.#reportPending(threadId) && !view.waiting && !view.notices.includes('conflictingStatus')) {
      result.pageRequest = page.scope.requestId;
    }
    const reportMatches = needsReportMatch && taskMatches;
    const checkRef = reportRequest?.args.reportCheck?.ref;
    const sameReport = !!checkRef && r?.ref === checkRef && r.tag === taskTag;
    // A read which drained the unread suffix may have a clean local window.
    // Reconciliation still requires an independent witness for eviction or clipping.
    const safeDisplayLoss = reportPrefix === 'intact' && (view.notices.includes('eventTruncated') || resume?.reportClipped);
    const drainedPrefix = gapOnly && resume && checkRef && (reportPrefix === 'evicted' || safeDisplayLoss) &&
      (r?.state === 'eligible' || sameReport);
    const permit = admission.resultTurn?.permit;
    const activeGrant = r?.state === 'claimed' && sameReport && r.grantUntil > Date.now() &&
      result.resultRequest === 'occupied' && permit?.retryDigest && permit.mountId === r.mountId && permit.attemptId === r.attemptId;
    const reportCandidate = r?.turnId === turnId &&
      (r.state === 'eligible' || (r.state === 'armed' && r.holdUntil && r.tag === taskTag) || activeGrant);
    if ((prefix || drainedPrefix) && reportMatches && (activeTurnVerified || verifiedReportTerminal) &&
        eventTail === this.events.lastSequence(threadId) &&
        (reportPrefix === 'evicted' || safeDisplayLoss) &&
        !view.notices.includes('eventMore') && view.continuation && reportCandidate &&
        !r.fault && !admission.starting &&
        (!view.nativeErrorDetails || r.terminal === 'failed') && !view.waiting && view.pendingApprovals === 0 && !this.#reportPending(threadId) &&
        reportRequest.args.expectedDeviceId === this.deviceId && (!reportRequest.args.task || task) && eligible()) {
      result.reportPrefixVerified = true;
    }
    if (reportRequest && (!reportRequest.prefixOnly || (observedClaim && admission.report === observedClaim && eligible()))) {
      result.reportInfo = this.#progressReportInfo(reportRequest.args, result, reportMatches);
    }
    // Attach display evidence after computing all native and report controls.
    const retainedPlan = steps?.turnId === turnId && (steps.snapshot.plan || steps.snapshot.planTruncated);
    if (lastReport && result.state === 'ready' && result.status === 'completed' && !result.terminalUnconfirmed &&
        result.resultRequest === 'unavailable' && !result.plan && !result.planPartial && !result.planTruncated && !retainedPlan &&
        !result.historicalReportedSteps && eventTail === this.events.lastSequence(threadId) &&
        historicalReportScope() && (!link || (taskMatches && result.task))) {
      result.lastExecutorReport = lastReport;
      result.planStale = true;
    }
    // Revalidate the display proof on each read, including a clean terminal
    // continuation after the card has already observed the window gap.
    const displayTurn = admission.resultTurn;
    if (result.state === 'ready' && result.status === 'completed' && !result.terminalUnconfirmed &&
        !result.nativeError && !result.waiting && result.pendingApprovals === 0 &&
        result.notices.every(code => code === 'gap') &&
        (result.notices.length === 1 || resume?.terminal?.status === 'completed') &&
        steps?.turnId !== turnId && displayTurn?.turnId === turnId && displayTurn.terminal === 'completed' &&
        this.#reportTerminal(admission, displayTurn) && eventTail === this.events.lastSequence(threadId) &&
        this.events.verifiedWindowLoss(threadId, turnId, eventFirst)) {
      result.windowLossVerified = true;
    }
    return result;
  }
  async #checkApprovalScope({ epoch, threadId, requestHandle }) {
    if (epoch !== this.epoch || this.#accountScopeChanged) return false;
    const t = this.#threads.get(identifier(threadId)); identifier(requestHandle);
    if (!t || t.releasing || await this.boundary.directory(t.cwd) !== t.cwd) return false;
    if (this.#accountRouting) await this.verifyAccountRouting();
    return this.#threads.get(threadId) === t && !t.releasing && !this.#accountScopeChanged && !this.#accountRouting;
  }
  async #approvalScopeGuard(scope) {
    const thread = this.#threads.get(identifier(scope.threadId));
    if (!thread || !await this.#checkApprovalScope(scope) || this.#threads.get(scope.threadId) !== thread) return;
    // Retain terminal receipts across connection retirement. This guard is
    // evaluated only when a live native reply can still be dispatched.
    const current = () => this.#threads.get(scope.threadId) === thread && !thread.releasing &&
      !this.#accountRouting && !this.#accountScopeChanged && this.connection.state === 'ready' &&
      this.boundary.isCurrentDirectory(thread.cwd);
    return current;
  }
  #interactionContinuation({ epoch, threadId, requestHandle }) {
    const thread = this.#threads.get(threadId);
    const admissionGeneration = thread?.generation;
    const deviceId = this.deviceId;
    if (!deviceId || !admissionGeneration) return;
    const current = () => this.epoch === epoch && this.deviceId === deviceId &&
      this.#threads.get(threadId) === thread && thread.generation === admissionGeneration &&
      !thread.releasing && !thread.releaseUnknown && !thread.isolation && !thread.uncertain &&
      !this.#accountRouting && !this.#accountScopeChanged && this.connection.state === 'ready' &&
      this.boundary.isCurrentDirectory(thread.cwd);
    if (!current()) return;
    const turnId = this.pending.continuationTurn(threadId, requestHandle);
    if (!turnId || thread.active !== turnId || thread.verifiedTurn !== turnId) return;
    return { scope: { epoch, deviceId, threadId, turnId, admissionGeneration, requestHandle }, current };
  }
  #interactionResult(result, continuation) {
    return result.state === 'forwarded' && continuation?.current()
      ? { ...result, continuationScope: continuation.scope } : result;
  }
  async #verifyCommandEnvironment({ threadId, turnId, cwd }) {
    const t = this.#threads.get(threadId);
    const current = () => t && this.#threads.get(threadId) === t && !t.releasing && !t.uncertain &&
      t.active === turnId && t.verifiedTurn === turnId && !this.#accountRouting && !this.#accountScopeChanged &&
      this.connection.state === 'ready';
    if (!current()) return;
    let thread;
    try {
      ({ thread } = await this.#metadata(threadId, { signal: AbortSignal.timeout(3000) }));
    } catch { return; }
    if (thread.status?.type !== 'active') return;
    const getCwd = () => current() && localCommandCwd(thread.environments, t.cwd, cwd);
    const verifiedCwd = getCwd();
    if (verifiedCwd) return { cwd: verifiedCwd, current: () => getCwd() === verifiedCwd };
  }
  async respond(args) {
    fields(args, ['epoch', 'threadId', 'requestHandle', 'result', 'error']);
    const recheckScope = await this.#approvalScopeGuard(args);
    if (!recheckScope) return { state: 'stale' };
    return this.pending.respond(args, { recheckScope });
  }
  async browserApprovalCard(args) {
    const preview = await this.#approvalPreview(args);
    const continuation = preview.state === 'ready' && this.#interactionContinuation(args);
    return continuation ? { ...preview, continuationScope: continuation.scope } : preview;
  }
  async userInputCard(scope) {
    fields(scope, ['epoch', 'threadId', 'turnId', 'requestHandle']);
    const { threadId, turnId } = scope;
    identifier(turnId);
    if (!await this.#checkApprovalScope(scope)) return { state: 'stale' };
    const thread = this.#threads.get(threadId);
    if (!thread || thread.isolation || thread.uncertain || thread.active !== turnId || thread.verifiedTurn !== turnId) {
      return { state: 'stale' };
    }
    const card = this.#pendingUserInputCard(scope) ?? { state: 'stale' };
    const continuation = card.state === 'ready' ? this.#interactionContinuation(scope) : undefined;
    return continuation?.scope.turnId === turnId ? { ...card, continuationScope: continuation.scope } : card;
  }
  #pendingUserInputCard(scope) {
    const { threadId, turnId, requestHandle } = scope;
    const pending = this.pending.list(threadId).find(request => request.requestHandle === requestHandle &&
      nativeCardKind(request) === 'question' && request.params.turnId === turnId);
    if (!pending) return;
    if (pending.responding) return { state: 'pending' };
    return { ...scope, state: 'ready', kind: 'userInput', questions: pending.params.questions, expiresAt: pending.expiresAt };
  }
  async userInputRead(scope) {
    fields(scope, ['epoch', 'threadId', 'turnId', 'requestHandle']);
    const { threadId, turnId } = scope;
    identifier(turnId);
    if (!await this.#checkApprovalScope(scope)) return { state: 'stale' };
    const thread = this.#threads.get(threadId);
    if (!thread || thread.releasing || thread.releaseUnknown || thread.isolation || thread.uncertain) return { state: 'stale' };
    const active = thread.active === turnId && thread.verifiedTurn === turnId;
    if (!active && thread.completedTurn !== turnId) return { state: 'stale' };
    const liveCard = active && this.#pendingUserInputCard(scope);
    if (liveCard) return liveCard;
    const receipt = this.pending.userInputReceipt(scope);
    if (receipt) return receipt;
    // A missing handle on a verified Turn reveals nothing about other requests.
    return this.connection.state === 'ready' ? { state: 'noRetainedReceipt' } : { state: 'stale' };
  }
  async userInputAnswer({ answers, ...scope }) {
    const card = await this.userInputCard(scope);
    if (card.state !== 'ready') return card;
    const { turnId, ...request } = scope;
    const recheckScope = await this.#approvalScopeGuard(request);
    if (!recheckScope) return { state: 'stale' };
    const continuation = this.#interactionContinuation(request);
    const result = await this.pending.respond({ ...request, result: { answers } }, { recheckScope });
    return this.#interactionResult(result, continuation?.scope.turnId === turnId ? continuation : undefined);
  }
  async #approvalPreview(args) {
    fields(args, ['epoch', 'threadId', 'requestHandle']);
    if (!this.browserApprovals) return error('Browser approvals are disabled');
    if (!await this.#checkApprovalScope(args) || this.#accountRouting || this.#accountScopeChanged) return { state: 'stale' };
    const preview = await this.pending.browserPreview(args.threadId, args.requestHandle);
    if (this.#accountRouting || this.#accountScopeChanged) return { state: 'stale' };
    return { ...preview, ...args };
  }
  async browserRespond({ previewDigest, decision, content = null, ...scope }) {
    fields(scope, ['epoch', 'threadId', 'requestHandle']);
    if (!this.browserApprovals) return error('Browser approvals are disabled');
    const recheckScope = await this.#approvalScopeGuard(scope);
    if (!recheckScope) return { state: 'stale' };
    if (!['accept', 'decline', 'cancel'].includes(decision)) return error('Unsupported browser decision');
    if (typeof previewDigest !== 'string' || !/^[a-f0-9]{64}$/.test(previewDigest)) return error('Invalid approval preview digest');
    if (!validApprovalContent(content)) {
      return { state: 'error', error: { code: 'invalidContent', message: 'Invalid or oversized approval content' } };
    }
    const continuation = this.#interactionContinuation(scope);
    const result = await this.pending.respond({ ...scope, previewDigest, decision, content }, { browser: true, recheckScope });
    return this.#interactionResult(result, continuation);
  }
}
