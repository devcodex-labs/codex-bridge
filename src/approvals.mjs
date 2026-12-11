import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { BridgeRequestError, localPath } from './boundary.mjs';
import { canonicalJson } from './browser-approval.mjs';
import { compileElicitationForm, decodeApprovalOptions, elicitationFormModes, projectApprovalForm, sensitiveElicitationForm, validApprovalContent } from './elicitation.mjs';
import { userInputRequest, userQuestions, userInputReply } from './user-input.mjs';

const commandApproval = 'item/commandExecution/requestApproval';
const fileApproval = 'item/fileChange/requestApproval';
const decisionMethods = new Set([commandApproval, fileApproval]);
const permissions = 'item/permissions/requestApproval';
const elicitation = 'mcpServer/elicitation/request';
const decisions = ['accept', 'decline', 'cancel'];
const refusals = ['decline', 'cancel'];
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const keys = (v, allowed) => object(v) && Object.keys(v).every(k => allowed.includes(k));
const bytes = v => Buffer.byteLength(JSON.stringify(v));
const approvalError = (code, message) => ({ state: 'error', error: { code, message } });
const id = v => typeof v === 'string' && v.length > 0 && v.length <= 512;
const singleLine = v => typeof v === 'string' && !!v.trim() && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(v);
const exactText = v => typeof v === 'string' && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cf}\u2028\u2029]|\r(?!\n)/u.test(v);
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// This projection is readable by an authenticated MCP client outside the UI.
function publicApprovalPreview(card, projectForm) {
  const { state, kind, method, expiresAt, restriction, decisions, previewVersion, previewDigest } = card;
  const base = { state, kind, method, expiresAt, restriction, decisions, previewVersion, previewDigest };
  const line = value => singleLine(value) && value.length <= 1024 ? value : undefined;
  if (kind === 'command') {
    const commandKind = ['command', 'writeStdin', 'humanCommand'].includes(card.commandKind) ? card.commandKind : 'unknown';
    const network = card.network;
    const host = network && line(network.host);
    const target = host && /^[a-z0-9.:[\]-]+$/i.test(host) && ['http', 'https', 'socks5Tcp', 'socks5Udp'].includes(network.protocol)
      ? { host, protocol: network.protocol } : undefined;
    const cwd = line(card.cwd);
    if ((network && !target) || (card.cwd && !cwd)) {
      return { ...base, commandKind, restriction: restriction ?? 'unsafeCommand',
        decisions: decisions.filter(value => value !== 'accept') };
    }
    return { ...base, commandKind, cwd, network: target };
  }
  if (kind === 'fileChange') {
    const changes = card.changes?.map(({ path, kind }) => ({ path: line(path),
      kind: { type: kind.type, ...(kind.move_path != null && { move_path: line(kind.move_path) }) } }));
    if (changes && changes.every(({ path, kind }, index) => path && (card.changes[index].kind.move_path == null || kind.move_path)) &&
        bytes(changes) <= 8192) return { ...base, changes };
    return changes ? { ...base, restriction: 'missingPatch', decisions: decisions.filter(value => value !== 'accept') } : base;
  }
  if (kind === 'permissions') return { ...base, scope: 'turn' };
  if (card.mode === 'url') return { ...base, mode: 'url' };
  const form = projectForm(card);
  return form
    ? { ...base, mode: 'form', ...form }
    : { ...base, mode: 'form', fields: null, decisions: decisions.filter(value => value !== 'accept') };
}

const maxPatchBytes = 64 * 1024;

function displayableChange(change) {
  if (!keys(change, ['path', 'kind', 'diff']) || !singleLine(change.path) || !exactText(change.diff)) return false;
  const { kind } = change;
  if (!keys(kind, ['type', 'move_path'])) return false;
  if (kind.type === 'update') return !!change.diff.trim() && (kind.move_path == null || singleLine(kind.move_path));
  return (kind.type === 'add' || kind.type === 'delete') && !Object.hasOwn(kind, 'move_path') &&
    (change.diff === '' || !!change.diff.trim());
}

function nativeDecisions(available) {
  return available == null ? decisions : Array.isArray(available) ? available.filter(value => decisions.includes(value)) : [];
}
// Refuse persistent grants and arbitrary caller error payloads. Extra permission grants
// are not enabled in V1; the native empty grant represents refusal, not permission.
export function approvalReply(method, response) {
  if (!keys(response, ['result', 'error']) || Object.hasOwn(response, 'result') === Object.hasOwn(response, 'error')) {
    throw new BridgeRequestError('Expected exactly one result or error');
  }
  if (Object.hasOwn(response, 'error')) {
    if (!keys(response.error, ['code', 'message']) || response.error.code !== -32000 || response.error.message !== 'Cancelled by user') {
      throw new BridgeRequestError('Unsupported native error reply');
    }
    return { payload: { error: response.error }, confirm: false };
  }
  const r = response.result;
  if (decisionMethods.has(method) && keys(r, ['decision']) && decisions.includes(r.decision)) {
    return { payload: { result: r }, confirm: r.decision === 'accept' };
  }
  if (method === permissions && keys(r, ['permissions', 'scope']) && keys(r.permissions, []) && (r.scope === undefined || r.scope === 'turn')) {
    return { payload: { result: { permissions: {}, scope: 'turn' } }, confirm: false };
  }
  if (method === elicitation && keys(r, ['action', 'content']) && decisions.includes(r.action)) {
    const content = r.content ?? null;
    if ((r.action !== 'accept' && content !== null) || !validApprovalContent(content)) throw new BridgeRequestError('Invalid elicitation content');
    return { payload: { result: { action: r.action, content } }, confirm: r.action === 'accept' };
  }
  throw new BridgeRequestError('Unsupported or persistent approval decision');
}

// Only a bounded native request correlation table. No remote authorization flags.
export class PendingRequests {
  #previewKey = randomBytes(32);
  #active = new Map(); #history = new Map(); #byId = new Map(); #closed = false;
  #settledIds = new Set();
  #fileTurns = new Map();
  #fileRevision = 0;
  constructor({ epoch, send, idKey, protocol, admitted, canRespond = admitted, isolated = () => false, confirmLocal,
    verifyCommandEnvironment, allowNetworkApproval = false,
    sanitize = v => v, now = Date.now, ttlMs = 120000, capacity = 16, outstandingCapacity = 128, onUserInputUnavailable }) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 32 || !Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 300000) throw new Error('Invalid approval limits');
    if (!Number.isInteger(outstandingCapacity) || outstandingCapacity < capacity || outstandingCapacity > 256) throw new Error('Invalid request tracking capacity');
    Object.assign(this, { epoch, send, idKey, protocol, admitted, canRespond, isolated, confirmLocal, verifyCommandEnvironment, allowNetworkApproval,
      sanitize, now, ttlMs, capacity, outstandingCapacity, onUserInputUnavailable });
  }
  #open(r) {
    return !this.#closed && this.#byId.get(r.key) === r && !r.nativeDone && r.reply === 'open';
  }
  #reserve(r) {
    if (!this.#open(r)) return false;
    r.reply = 'writing';
    return true;
  }
  async #deny(r, status = 'stale', reason = status === 'stale' ? 'scopeLost' : status) {
    if (!this.#open(r) || r.denialQueued) return;
    r.denialQueued = true;
    this.#hide(r, status);
    if (r.userInputScopeVerified) this.onUserInputUnavailable?.(r.threadId, r.turnId, reason);
    const message = status === 'unsupported' ? 'Native request is unsupported by Bridge' : 'Request unavailable or not authorized by Bridge';
    const written = await this.send(r.id, { error: { code: -32000, message } },
      () => this.#reserve(r));
    if (written !== false) this.#written(r);
  }
  #written(r) {
    r.reply = 'written';
    if (r.nativeDone) this.#retire(r);
  }
  #retire(r) {
    if (this.#byId.get(r.key) !== r) return;
    this.#byId.delete(r.key);
    this.#settledIds.add(r.key);
    if (this.#settledIds.size > 128) this.#settledIds.delete(this.#settledIds.values().next().value);
  }
  #nativeDone(r) {
    r.nativeDone = true;
    this.#hide(r, 'stale');
    if (r.reply !== 'writing') this.#retire(r);
  }
  #interruptReply(r) {
    if (!r.interruptReply) return;
    this.#remember(r, 'unknown');
    r.interruptReply();
    r.interruptReply = undefined;
  }
  #remember(r, status, decision) {
    if (!r.handle) return;
    this.#history.delete(r.handle);
    this.#history.set(r.handle, { threadId: r.threadId, status, decision, userInput: r.method === userInputRequest,
      ...(r.userInputScopeVerified && { turnId: r.turnId }) });
    while (this.#history.size > 128) this.#history.delete(this.#history.keys().next().value);
  }
  #hide(r, status) {
    if (this.#active.get(r.handle) !== r) return false;
    clearTimeout(r.timer);
    this.#active.delete(r.handle);
    this.#remember(r, status);
    r.confirmation?.abort();
    return true;
  }
  async ingest(message, observedTurnId, starting = false, completedTurnId) {
    if (this.#closed) throw new Error('Connection closed');
    const { id: nativeId, method, params } = message, key = this.idKey(nativeId);
    if (this.#byId.has(key) || this.#settledIds.has(key)) {
      throw new Error('Duplicate native server request ID');
    }
    const isUserInput = method === userInputRequest;
    const supported = isUserInput ? this.protocol.supportsUserInput : this.protocol.approvals.includes(method);
    if (!supported && !this.protocol.knowsRequest?.(method)) throw new Error('Unknown native server request');
    const threadId = params?.threadId == null && !supported ? undefined : params?.threadId;
    const turnId = params?.turnId ?? (isUserInput ? undefined : observedTurnId);
    if ((supported || threadId !== undefined) && !id(threadId)) throw new Error('Invalid native request scope');
    if (turnId !== undefined && !id(turnId)) throw new Error('Invalid native request turn');
    if (this.#byId.size >= this.outstandingCapacity) throw new Error('Native server request tracking capacity exhausted');
    const quarantined = this.isolated(threadId);
    if (quarantined && (!supported || !this.protocol.request(method, params) ||
        (!turnId || (turnId !== observedTurnId && turnId !== completedTurnId && !starting)))) {
      throw new Error('Unverified native request on isolated thread');
    }
    const r = { key, id: nativeId, method, threadId, turnId, reply: 'open' };
    this.#byId.set(key, r);
    if (turnId !== undefined && turnId === completedTurnId) { this.#nativeDone(r); return false; }
    const confirmed = turnId !== undefined && this.canRespond(threadId, turnId, method);
    r.userInputScopeVerified = isUserInput && confirmed && !quarantined && this.admitted(threadId);
    if (!supported) { await this.#deny(r, 'unsupported'); return false; }
    const canBind = turnId !== undefined && (confirmed || (starting && params?.turnId === turnId));
    if (quarantined || !this.admitted(threadId) || !canBind) {
      await this.#deny(r); return false;
    }
    // Questions can wait indefinitely. Keep half of the existing slots available for approvals.
    if (this.#active.size >= this.capacity || (isUserInput &&
        [...this.#active.values()].filter(record => record.method === userInputRequest).length >= Math.floor(this.capacity / 2))) {
      await this.#deny(r, 'stale', 'capacity'); return false;
    }
    if (bytes(params) > 6144 || !this.protocol.request(method, params) ||
        (method === elicitation && !elicitationFormModes.has(params.mode) && params.mode !== 'url')) {
      await this.#deny(r, 'stale', 'invalidRequest'); return false;
    }
    const safeParams = this.sanitize(params);
    if (bytes(safeParams) > 6144) { await this.#deny(r, 'stale', 'invalidRequest'); return false; }
    if (isUserInput) {
      r.questions = userQuestions(params, this.sanitize);
      if (!r.questions) { await this.#deny(r, 'unsupported', 'unsafeQuestion'); return false; }
      r.awaitingTurn = !confirmed;
    }
    const handle = randomUUID();
    const expiresAt = isUserInput && confirmed && params.isBlocking ? null : this.now() + this.ttlMs;
    Object.assign(r, { handle, params, safeParams, expiresAt, responding: false });
    if (method === elicitation) {
      if (elicitationFormModes.has(params.mode)) {
        r.sensitiveForm = sensitiveElicitationForm(params);
        if (!r.sensitiveForm) r.form = compileElicitationForm(params.requestedSchema);
      }
    }
    this.#active.set(handle, r);
    if (expiresAt !== null) {
      r.timer = setTimeout(() => {
        this.#expire(r).catch(() => this.onFailure?.(
          isUserInput ? 'native-user-input-reply-failed' : 'native-approval-expiry-reply-failed', r.method));
      }, this.ttlMs);
      r.timer.unref?.();
    }
    return true;
  }
  #live(r) {
    return r.expiresAt === null || r.expiresAt > this.now();
  }
  async #expire(r) {
    if (this.#active.get(r.handle) === r) await this.#deny(r, 'expired');
  }
  list(threadId) {
    if (this.#closed || !this.admitted(threadId)) return [];
    return [...this.#active.values()].filter(r => r.threadId === threadId && !r.awaitingTurn && this.#live(r) &&
      this.canRespond(threadId, r.turnId, r.method))
      .map(r => ({ requestHandle: r.handle, method: r.method, params: this.#publicParams(r), expiresAt: r.expiresAt, responding: r.responding }));
  }
  continuationTurn(threadId, requestHandle) {
    const r = this.#active.get(requestHandle);
    if (this.#closed || !this.admitted(threadId) || this.isolated(threadId) || r?.threadId !== threadId ||
        r.awaitingTurn || r.responding || !this.#live(r)) return;
    // An inferred Turn can authorize the existing reply path without proving handoff ownership.
    if (r.params.turnId && r.params.turnId === r.turnId && this.canRespond(threadId, r.turnId, r.method)) return r.turnId;
  }
  confirmUserInputTurn(threadId, turnId) {
    let ready = false;
    for (const r of this.#active.values()) {
      if (r.threadId !== threadId || !r.awaitingTurn) continue;
      if (r.turnId === turnId && this.canRespond(threadId, turnId, r.method) && this.#live(r)) {
        r.awaitingTurn = false;
        r.userInputScopeVerified = true;
        if (r.params.isBlocking) {
          clearTimeout(r.timer);
          r.expiresAt = null;
        }
        ready = true;
      } else this.#denyUserInput(r);
    }
    return ready;
  }
  invalidateUserInput(threadId) {
    for (const r of this.#active.values()) {
      if (r.threadId === threadId && r.method === userInputRequest) this.#denyUserInput(r);
    }
  }
  #denyUserInput(r) {
    void this.#deny(r).catch(() => this.onFailure?.('native-user-input-reply-failed', r.method));
  }
  hasOutstanding(threadId) {
    return [...this.#byId.values()].some(r => r.threadId === threadId);
  }
  forgetThread(threadId) {
    this.#fileTurns.delete(threadId);
    for (const [handle, record] of this.#history) {
      if (record.threadId === threadId) this.#history.delete(handle);
    }
  }
  userInputReceipt({ epoch, threadId, turnId, requestHandle }) {
    if (epoch !== this.epoch || !id(turnId) || !this.admitted(threadId) || this.isolated(threadId)) return;
    const receipt = this.#history.get(requestHandle);
    if (receipt?.userInput && receipt.threadId === threadId && receipt.turnId === turnId) {
      return this.#past(threadId, requestHandle);
    }
  }
  #publicParams(r) {
    // URL secrets may appear in any query key, the path, the fragment, or the
    // message. Keep all native approval payloads out of model-visible records.
    const scope = { threadId: r.threadId, turnId: r.turnId };
    if (r.questions) return { ...scope, isBlocking: r.params.isBlocking, questions: r.questions };
    if (r.method !== elicitation) return scope;
    return { ...scope, mode: r.safeParams.mode };
  }
  async browserPreview(threadId, requestHandle) {
    const r = this.#active.get(requestHandle);
    if (!this.admitted(threadId)) return { state: 'stale' };
    if (!r) return this.#past(threadId, requestHandle, true);
    if (r.method === userInputRequest) return { state: 'stale' };
    if (this.#closed || this.isolated(threadId) || r.threadId !== threadId || !this.canRespond(threadId, r.turnId)) return { state: 'stale' };
    if (r.expiresAt <= this.now()) return { state: 'stale', reason: 'expired' };
    if (r.responding) return { state: 'pending' };
    const environment = this.#commandEnvironment(r);
    if (!environment) return this.#publicPreview(this.#preview(r));
    const proof = await environment;
    if (this.#active.get(requestHandle) !== r || !this.canRespond(threadId, r.turnId) || this.isolated(threadId)) return { state: 'stale' };
    if (!this.#live(r)) return { state: 'stale', reason: 'expired' };
    if (r.responding) return { state: 'pending' };
    return this.#publicPreview(this.#preview(r, proof));
  }
  #publicPreview(card) {
    return publicApprovalPreview(card, value => projectApprovalForm(value, this.sanitize, (name, index) =>
      createHmac('sha256', this.#previewKey)
        .update(canonicalJson(['approval-option-v1', value.previewDigest, 'accept', name, index]))
        .digest('base64url')));
  }
  #past(threadId, requestHandle, approvalOnly = false) {
    const history = this.#history.get(requestHandle);
    if (history?.threadId !== threadId || (approvalOnly && history.userInput)) return { state: 'stale' };
    if (history.status === 'forwarded') return { state: 'alreadyResponded', decision: history.decision };
    if (history.status === 'expired') return { state: 'stale', reason: 'expired' };
    return { state: ({ forwarding: 'pending', unknown: 'unknown' }[history.status] ?? 'stale') };
  }
  #commandEnvironment(r) {
    if (r.method !== commandApproval) return;
    const { command, cwd, kind = 'command', environmentId, turnId, additionalPermissions, networkApprovalContext } = r.params;
    if (environmentId !== 'local' || turnId !== r.turnId || kind !== 'command' || additionalPermissions != null ||
        !sameJson(r.params, r.safeParams) || !singleLine(cwd) ||
        !this.#commandContext(command, cwd, networkApprovalContext != null, networkApprovalContext)) return;
    return this.verifyCommandEnvironment?.({ threadId: r.threadId, turnId, cwd });
  }
  #preview(r, environment) {
    const patch = this.#fileTurns.get(r.threadId);
    const snapshot = r.method === fileApproval && patch?.turnId === r.turnId ? patch.items.get(r.params.itemId) : undefined;
    const commandCwd = environment?.current() ? environment.cwd : undefined;
    const card = JSON.parse(JSON.stringify(this.#browserCard(r, snapshot, commandCwd)));
    const previewVersion = createHash('sha256').update(JSON.stringify([
      this.epoch, r.threadId, r.turnId, r.params.itemId ?? null, r.handle, snapshot?.revision ?? null,
      ...(commandCwd !== undefined ? [commandCwd] : [])
    ])).digest('hex');
    const previewDigest = createHmac('sha256', this.#previewKey).update(canonicalJson([previewVersion, card])).digest('hex');
    return { ...card, previewVersion, previewDigest };
  }
  #browserCard(r, snapshot, commandCwd) {
    const base = { state: 'ready', expiresAt: r.expiresAt, method: r.method };
    if (r.method === elicitation) {
      const { serverName, message } = r.safeParams;
      const { mode } = r.params;
      const summary = { ...base, kind: 'elicitation', serverName };
      const exactMessage = serverName === r.params.serverName && message === r.params.message;
      if (elicitationFormModes.has(mode)) {
        if (r.sensitiveForm) return { ...summary, mode: 'form', fields: null, restriction: 'credentialHandoff', decisions: ['cancel'] };
        const supported = exactMessage && r.form &&
          JSON.stringify(r.params.requestedSchema) === JSON.stringify(r.safeParams.requestedSchema);
        return { ...summary, mode: 'form', message, fields: supported ? r.form.fields : null,
          decisions: supported ? decisions : refusals };
      }
      if (mode === 'url') {
        return { ...summary, mode, restriction: 'unsafeUrl', decisions: refusals };
      }
    }
    const { reason } = r.safeParams;
    if (r.method === fileApproval) {
      const restriction = r.params.grantRoot != null ? 'fileGrantRoot'
        : !sameJson(r.params, r.safeParams) ? 'redacted' : snapshot?.restriction ?? (!snapshot ? 'missingPatch' : null);
      return { ...base, kind: 'fileChange', reason, changes: snapshot?.changes ?? null, restriction,
        decisions: this.#decisions(r.method, restriction ? refusals : decisions) };
    }
    if (r.method === permissions) {
      // The current V1 boundary forbids all non-empty additional grants.
      return { ...base, kind: 'permissions', reason, cwd: r.safeParams.cwd, scope: 'turn',
        permissionProfile: r.safeParams.permissions, restriction: 'permissionPolicy',
        decisions: this.protocol.reply(r.method, { permissions: {}, scope: 'turn' }) ? ['decline'] : [] };
    }
    const { kind = 'command', command, cwd, environmentId, networkApprovalContext, additionalPermissions, availableDecisions } = r.params;
    const safe = r.safeParams;
    const isNetwork = kind === 'command' && networkApprovalContext != null;
    let restriction = null;
    if (kind === 'writeStdin') restriction = 'stdinUnavailable';
    else if (kind === 'humanCommand') restriction = 'humanApprovalCapability';
    else if (kind !== 'command') restriction = 'unknownKind';
    else if (!sameJson(r.params, safe)) restriction = 'redacted';
    else if (additionalPermissions != null) restriction = 'permissionPolicy';
    else if (environmentId != null && commandCwd === undefined) restriction = 'unknownEnvironment';
    else if (!this.#commandContext(command, cwd, isNetwork, networkApprovalContext)) restriction = 'unsafeCommand';
    else if (isNetwork && !this.allowNetworkApproval) restriction = 'networkPolicy';
    const allowed = this.#decisions(r.method, nativeDecisions(availableDecisions));
    restriction ??= !allowed.includes('accept') ? 'nativeDecisions' : null;
    return { ...base, kind: 'command', commandKind: kind ?? 'unknown', reason,
      command: exactText(safe.command) ? safe.command : null, cwd: singleLine(safe.cwd) ? safe.cwd : null,
      network: safe.networkApprovalContext, permissionProfile: safe.additionalPermissions,
      restriction, decisions: restriction ? allowed.filter(decision => decision !== 'accept') : allowed };
  }
  #commandContext(command, cwd, network, context) {
    if (network && (!keys(context, ['host', 'protocol']) || !singleLine(context.host) ||
        /[\s/\\@?#]/u.test(context.host) || !['http', 'https', 'socks5Tcp', 'socks5Udp'].includes(context.protocol))) return false;
    if ((!network || command != null) && (!exactText(command) || !command.trim())) return false;
    if (network && cwd == null) return true;
    if (!singleLine(cwd)) return false;
    try { localPath(cwd); return true; } catch { return false; }
  }
  #decisions(method, candidates) {
    return [...new Set(candidates)].filter(decision => this.protocol.reply(method, { decision }));
  }
  fileTurnStarted(threadId, turnId) {
    if (this.#fileTurns.get(threadId)?.turnId !== turnId) this.#fileTurns.delete(threadId);
  }
  fileChanged({ threadId, turnId, itemId, changes, closed, fromUpdate }) {
    if (this.#closed || !this.admitted(threadId) || !id(turnId) || !id(itemId)) return;
    if (!this.#fileTurns.has(threadId)) this.#fileTurns.set(threadId, { turnId, items: new Map(), bytes: 0 });
    const turn = this.#fileTurns.get(threadId);
    if (turn.turnId !== turnId || turn.overflow) return;
    const previous = turn.items.get(itemId);
    if (previous?.closed || (previous?.fromUpdate && !fromUpdate && !closed)) return;
    const snapshot = { revision: ++this.#fileRevision, bytes: 0, closed, fromUpdate };
    const size = Array.isArray(changes) ? bytes(changes) : 0;
    if (closed) snapshot.restriction = 'closedPatch';
    else if (!size || size > maxPatchBytes || !changes.length || !changes.every(displayableChange)) snapshot.restriction = 'missingPatch';
    else if (!sameJson(changes, this.sanitize(changes))) snapshot.restriction = 'redacted';
    else {
      snapshot.changes = changes;
      snapshot.bytes = size;
    }
    turn.bytes += snapshot.bytes - (previous?.bytes ?? 0);
    turn.items.set(itemId, snapshot);
    if (turn.items.size > 64 || turn.bytes > 256 * 1024) {
      turn.overflow = true;
      turn.items.clear();
    }
  }
  resolved(threadId, id) {
    const r = this.#byId.get(this.idKey(id));
    if (r && r.threadId === threadId) this.#nativeDone(r);
  }
  completed(threadId, turnId) {
    if (this.#fileTurns.get(threadId)?.turnId === turnId) this.#fileTurns.delete(threadId);
    for (const r of this.#byId.values()) if (r.threadId === threadId && r.turnId === turnId) this.#nativeDone(r);
  }
  isolateThread(threadId) {
    this.#fileTurns.delete(threadId);
    for (const r of this.#byId.values()) {
      if (r.threadId !== threadId) continue;
      this.#interruptReply(r);
      if (r.method === userInputRequest) this.#denyUserInput(r);
      else void this.#deny(r).catch(() => this.onFailure?.('native-approval-reply-failed', r.method));
    }
  }
  async respond({ epoch, threadId, requestHandle, ...response }, { browser = false, recheckScope } = {}) {
    if (epoch !== this.epoch || !this.admitted(threadId)) return { state: 'stale' };
    const r = this.#active.get(requestHandle);
    if (!r) return this.#past(threadId, requestHandle, browser);
    const isUserInput = r.method === userInputRequest;
    if (this.#closed || this.isolated(threadId) || r.threadId !== threadId || (browser && isUserInput) || r.awaitingTurn ||
        !this.canRespond(threadId, r.turnId, r.method)) return { state: 'stale' };
    if (!this.#live(r)) { await this.#expire(r); return { state: 'stale', reason: 'expired' }; }
    if (r.responding) return { state: 'pending' };
    const current = () => this.#active.get(r.handle) === r && this.#open(r) && !this.isolated(threadId) &&
      this.#live(r) && this.canRespond(threadId, r.turnId, r.method) && (!recheckScope || recheckScope());
    const verifyEnvironment = (browser ? response.decision : response.result?.decision) === 'accept' && this.#commandEnvironment(r);
    let environment = verifyEnvironment ? await verifyEnvironment : undefined;
    if (!current()) return { state: 'stale' };
    if (r.responding) return { state: 'pending' };
    let card;
    if (browser) {
      const { decision, content, previewDigest } = response;
      card = this.#preview(r, environment);
      if (decision === 'accept' && previewDigest !== card.previewDigest) return approvalError('previewChanged', 'Approval preview changed. Reload the card.');
      const publicCard = this.#publicPreview(card);
      if (!publicCard.decisions.includes(decision)) return approvalError('invalidDecision', 'This request does not allow that decision');
      if (content !== null && (r.method !== elicitation || decision !== 'accept')) {
        return approvalError('invalidContent', 'This decision requires null content');
      }
      if (r.method === permissions) response = { result: { permissions: {}, scope: 'turn' } };
      else response = { result: r.method === elicitation ? {
        action: decision,
        content: decision === 'accept' ? decodeApprovalOptions(card.fields, publicCard.fields, content) : content
      } : { decision } };
    }
    const { payload, confirm } = isUserInput && Object.hasOwn(response, 'result') ?
      userInputReply(r.questions, response, this.sanitize) : approvalReply(r.method, response);
    const result = payload.result;
    if (r.sensitiveForm && result && result.action !== 'cancel') {
      return approvalError('invalidDecision', 'This form requires a trusted credential handoff');
    }
    if (result && !this.protocol.reply(r.method, result)) throw new BridgeRequestError('Reply does not match installed native schema');
    if (r.method === commandApproval && result && !nativeDecisions(r.params.availableDecisions).includes(result.decision)) {
      return approvalError('invalidDecision', 'This request does not allow that decision');
    }
    const acceptsFile = result?.decision === 'accept' && r.method === fileApproval;
    if (r.method === elicitation && result?.action === 'accept') {
      const isUrl = r.params.mode === 'url';
      if (isUrl) return approvalError('invalidDecision', 'No verified external authorization handoff is available');
      const valid = !!r.form && result.content !== null && r.form.validate(result.content);
      if (!valid) return approvalError('invalidContent', 'Content does not match the original elicitation request');
    }
    if (!browser && confirm) {
      card = this.#preview(r, environment);
      if (!(r.method === elicitation ? this.#publicPreview(card) : card).decisions.includes('accept')) return approvalError('invalidDecision', 'This request cannot be approved under the local policy or with the available preview');
    }
    const decision = isUserInput ? (result ? 'answered' : 'cancel') :
      result?.decision ?? result?.action ?? (r.method === permissions && result ? 'decline' : undefined);
    const confirmedResult = confirm ? canonicalJson(result) : undefined;
    r.responding = true;
    try {
      if (confirm) {
        if (!current()) return { state: 'stale' };
        // The Bridge supplies a trusted confirmation mechanism outside the tool payload.
        r.confirmation = new AbortController();
        const params = acceptsFile ? { ...r.params, changes: card.changes } : r.params;
        const allowed = this.confirmLocal && await this.confirmLocal({
          requestHandle: r.handle, method: r.method, params, result, expiresAt: r.expiresAt, signal: r.confirmation.signal
        });
        if (r.confirmation.signal.aborted) return { state: 'stale' };
        r.confirmation = undefined;
        if (allowed !== true) return approvalError('localConfirmationRequired', 'Local human confirmation required; decline or cancel instead');
        if (environment) environment = await this.#commandEnvironment(r);
      }
      const changed = () => confirm && (canonicalJson(result) !== confirmedResult ||
        this.#preview(r, environment).previewDigest !== card.previewDigest);
      if (!current()) return { state: 'stale' };
      if (changed()) return approvalError('previewChanged', 'Approval preview changed. Reload the card.');
      const interrupted = Promise.withResolvers();
      const unknown = { state: 'unknown' };
      try {
        const write = Promise.resolve(this.send(r.id, payload, () => {
          if (!current() || changed() || !this.#reserve(r)) return false;
          r.interruptReply = () => interrupted.resolve(unknown);
          return this.#hide(r, 'forwarding');
        })).then(written => {
          if (written !== false) this.#written(r);
          return written;
        }, () => this.#replyFailed(r));
        const written = await Promise.race([write, interrupted.promise]);
        if (written?.state) return written;
        if (written === false) return current() ? approvalError('previewChanged', 'Approval preview changed. Reload the card.') : { state: 'stale' };
      } catch {
        return this.#replyFailed(r);
      }
      if (this.#closed || this.isolated(threadId)) {
        this.#remember(r, 'unknown');
        return unknown;
      }
      this.#remember(r, 'forwarded', decision);
      return { state: 'forwarded', decision };
    } finally { r.interruptReply = undefined; r.confirmation = undefined; r.responding = false; }
  }
  #replyFailed(r) {
    const state = r.reply === 'open' ? 'stale' : 'unknown';
    this.#hide(r, state);
    this.#remember(r, state);
    this.onFailure?.(r.method === userInputRequest ? 'native-user-input-reply-failed' : 'native-approval-reply-failed', r.method);
    return { state };
  }
  disconnect() {
    this.#closed = true;
    this.#fileTurns.clear();
    for (const r of this.#byId.values()) {
      this.#interruptReply(r);
      this.#hide(r, 'stale');
    }
    this.#byId.clear();
  }
}
