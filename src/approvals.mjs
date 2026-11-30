import { createHash, randomUUID } from 'node:crypto';
import { localPath } from './boundary.mjs';
import { canonicalJson } from './browser-approval.mjs';
import { compileElicitationForm, elicitationFormModes, elicitationUrl, validApprovalContent } from './elicitation.mjs';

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
  if (!keys(response, ['result', 'error']) || Object.hasOwn(response, 'result') === Object.hasOwn(response, 'error')) throw new Error('Expected exactly one result or error');
  if (Object.hasOwn(response, 'error')) {
    if (!keys(response.error, ['code', 'message']) || response.error.code !== -32000 || response.error.message !== 'Cancelled by user') throw new Error('Unsupported native error reply');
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
    if ((r.action !== 'accept' && content !== null) || !validApprovalContent(content)) throw new Error('Invalid elicitation content');
    return { payload: { result: { action: r.action, content } }, confirm: r.action === 'accept' };
  }
  throw new Error('Unsupported or persistent approval decision');
}

// Only a bounded native request correlation table. No remote authorization flags.
export class PendingRequests {
  #active = new Map(); #history = new Map(); #byId = new Map(); #closed = false;
  #fileTurns = new Map();
  #fileRevision = 0;
  constructor({ epoch, send, idKey, protocol, admitted, canRespond = admitted, isolated = () => false, confirmLocal, allowNetworkApproval = false,
    sanitize = v => v, now = Date.now, ttlMs = 120000, capacity = 16 }) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 32 || !Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 300000) throw new Error('Invalid approval limits');
    Object.assign(this, { epoch, send, idKey, protocol, admitted, canRespond, isolated, confirmLocal, allowNetworkApproval, sanitize, now, ttlMs, capacity });
  }
  async #reject(id, threadId) {
    await this.send(id, { error: { code: -32000, message: 'Request unavailable or not authorized by Bridge' } },
      () => !this.isolated(threadId));
  }
  #remember(r, status, decision) {
    this.#history.delete(r.handle);
    this.#history.set(r.handle, { threadId: r.threadId, key: r.key, status, decision });
    while (this.#history.size > 128) this.#history.delete(this.#history.keys().next().value);
  }
  #finish(r, status) {
    if (this.#active.get(r.handle) !== r) return false;
    clearTimeout(r.timer); this.#active.delete(r.handle); this.#byId.delete(r.key);
    r.confirmation?.abort();
    this.#remember(r, status);
    return true;
  }
  async ingest(message, observedTurnId, starting = false) {
    if (this.#closed) throw new Error('Connection closed');
    const { id, method, params } = message, key = this.idKey(id);
    if (this.#byId.has(key) || [...this.#history.values()].some(record => record.key === key)) {
      throw new Error('Duplicate native server request ID');
    }
    const threadId = params?.threadId;
    const replyThreadId = this.protocol.approvals.includes(method) ? threadId : undefined;
    if (this.isolated(replyThreadId)) return false;
    const turnId = params?.turnId ?? observedTurnId;
    const canBind = typeof turnId === 'string' && turnId.length > 0 && turnId.length <= 512 &&
      (this.canRespond(threadId, turnId) || (starting && typeof params?.turnId === 'string'));
    if (typeof threadId !== 'string' || !threadId || threadId.length > 512 || !this.admitted(threadId) || !canBind ||
        bytes(params) > 6144 || this.#active.size >= this.capacity || !this.protocol.request(method, params) ||
        (method === elicitation && !elicitationFormModes.has(params.mode) && params.mode !== 'url')) {
      await this.#reject(id, replyThreadId); return false;
    }
    const safeParams = this.sanitize(params);
    if (bytes(safeParams) > 6144) { await this.#reject(id, replyThreadId); return false; }
    const handle = randomUUID();
    const r = { handle, key, id, method, params, safeParams, threadId, turnId, expiresAt: this.now() + this.ttlMs, responding: false };
    if (method === elicitation) {
      if (elicitationFormModes.has(params.mode)) r.form = compileElicitationForm(params.requestedSchema);
      if (params.mode === 'url') r.url = elicitationUrl(params.url);
    }
    this.#active.set(handle, r); this.#byId.set(key, r);
    r.timer = setTimeout(() => {
      this.#expire(r).catch(() => this.onFailure?.('native-approval-expiry-reply-failed', r.method));
    }, this.ttlMs);
    r.timer.unref?.();
    return true;
  }
  async #expire(r) {
    if (!this.#finish(r, 'expired')) return;
    await this.#reject(r.id, r.threadId);
  }
  list(threadId) {
    if (this.#closed || !this.admitted(threadId)) return [];
    return [...this.#active.values()].filter(r => r.threadId === threadId && r.expiresAt > this.now() && this.canRespond(threadId, r.turnId))
      .map(r => ({ requestHandle: r.handle, method: r.method, params: this.#publicParams(r), expiresAt: r.expiresAt, responding: r.responding }));
  }
  #publicParams(r) {
    // URL secrets may appear in any query key, the path, the fragment, or the
    // message. Keep all native approval payloads out of model-visible records.
    const scope = { threadId: r.threadId, turnId: r.turnId };
    if (r.method !== elicitation) return scope;
    return { ...scope, mode: r.safeParams.mode };
  }
  #cardUrl(r) {
    if (r.params.serverName === r.safeParams.serverName && r.params.message === r.safeParams.message &&
        r.params.url === r.safeParams.url) return r.url;
  }
  browserPreview(threadId, requestHandle) {
    const r = this.#active.get(requestHandle);
    if (this.#closed || !this.admitted(threadId)) return { state: 'stale' };
    if (!r) return this.#past(threadId, requestHandle);
    if (r.threadId !== threadId || !this.canRespond(threadId, r.turnId)) return { state: 'stale' };
    if (r.expiresAt <= this.now()) return { state: 'stale', reason: 'expired' };
    if (r.responding) return { state: 'pending' };
    return this.#preview(r);
  }
  #past(threadId, requestHandle) {
    const history = this.#history.get(requestHandle);
    if (history?.threadId !== threadId) return { state: 'stale' };
    if (history.status === 'forwarded') return { state: 'alreadyResponded', decision: history.decision };
    if (history.status === 'expired') return { state: 'stale', reason: 'expired' };
    return { state: ({ forwarding: 'pending', unknown: 'unknown' }[history.status] ?? 'stale') };
  }
  #preview(r) {
    const patch = this.#fileTurns.get(r.threadId);
    const snapshot = r.method === fileApproval && patch?.turnId === r.turnId ? patch.items.get(r.params.itemId) : undefined;
    const card = JSON.parse(JSON.stringify(this.#browserCard(r, snapshot)));
    const previewVersion = createHash('sha256').update(JSON.stringify([
      this.epoch, r.threadId, r.turnId, r.params.itemId ?? null, r.key, snapshot?.revision ?? null
    ])).digest('hex');
    const previewDigest = createHash('sha256').update(canonicalJson([previewVersion, card])).digest('hex');
    return { ...card, previewVersion, previewDigest };
  }
  #browserCard(r, snapshot) {
    const base = { state: 'ready', expiresAt: r.expiresAt, method: r.method };
    if (r.method === elicitation) {
      const { serverName, message } = r.safeParams;
      const { mode } = r.params;
      const summary = { ...base, kind: 'elicitation', serverName };
      const exactMessage = serverName === r.params.serverName && message === r.params.message;
      if (elicitationFormModes.has(mode)) {
        const supported = exactMessage && r.form &&
          JSON.stringify(r.params.requestedSchema) === JSON.stringify(r.safeParams.requestedSchema);
        return { ...summary, mode: 'form', message, fields: supported ? r.form.fields : null,
          decisions: supported ? decisions : refusals };
      }
      if (mode === 'url') {
        const url = this.#cardUrl(r);
        return { ...summary, mode, message, url: url ?? null, decisions: url ? decisions : refusals };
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
    else if (environmentId != null) restriction = 'unknownEnvironment';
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
    if (r?.threadId === threadId) this.#finish(r, 'stale');
  }
  completed(threadId, turnId) {
    if (this.#fileTurns.get(threadId)?.turnId === turnId) this.#fileTurns.delete(threadId);
    for (const r of this.#active.values()) if (r.threadId === threadId && r.turnId === turnId) this.#finish(r, 'stale');
  }
  isolateThread(threadId) {
    this.#fileTurns.delete(threadId);
    for (const r of this.#active.values()) if (r.threadId === threadId) this.#finish(r, 'stale');
  }
  async respond({ epoch, threadId, requestHandle, ...response }, { browser = false } = {}) {
    if (epoch !== this.epoch || this.#closed || !this.admitted(threadId)) return { state: 'stale' };
    const r = this.#active.get(requestHandle);
    if (!r) return this.#past(threadId, requestHandle);
    if (r.threadId !== threadId || !this.canRespond(threadId, r.turnId)) return { state: 'stale' };
    if (r.expiresAt <= this.now()) { await this.#expire(r); return { state: 'stale', reason: 'expired' }; }
    if (r.responding) return { state: 'pending' };
    let card;
    if (browser) {
      const { decision, content, previewDigest } = response;
      card = this.#preview(r);
      if (decision === 'accept' && previewDigest !== card.previewDigest) return approvalError('previewChanged', 'Approval preview changed. Reload the card.');
      if (!card.decisions.includes(decision)) return approvalError('invalidDecision', 'This request does not allow that decision');
      if (content !== null && (r.method !== elicitation || decision !== 'accept')) {
        return approvalError('invalidContent', 'This decision requires null content');
      }
      if (r.method === permissions) response = { result: { permissions: {}, scope: 'turn' } };
      else response = { result: r.method === elicitation ? { action: decision, content } : { decision } };
    }
    const { payload, confirm } = approvalReply(r.method, response);
    const result = payload.result;
    if (result && !this.protocol.reply(r.method, result)) throw new Error('Reply does not match installed native schema');
    if (r.method === commandApproval && result && !nativeDecisions(r.params.availableDecisions).includes(result.decision)) {
      return approvalError('invalidDecision', 'This request does not allow that decision');
    }
    // The fallback still requires local human confirmation and uses the same
    // display and policy restrictions as the card for native command/file accepts.
    const acceptsFile = result?.decision === 'accept' && r.method === fileApproval;
    if (!browser && result?.decision === 'accept' && decisionMethods.has(r.method)) {
      card = this.#preview(r);
      if (!card.decisions.includes('accept')) return approvalError('invalidDecision', 'This request cannot be approved under the local policy or with the available preview');
    }
    if (r.method === elicitation && result?.action === 'accept') {
      const valid = r.params.mode === 'url' ? !!r.url && result.content === null
        : !!r.form && result.content !== null && r.form.validate(result.content);
      if (!valid) return approvalError('invalidContent', 'Content does not match the original elicitation request');
    }
    const decision = result?.decision ?? result?.action ?? (r.method === permissions && result ? 'decline' : undefined);
    r.responding = true;
    try {
      if (confirm && !browser) {
        // The Bridge supplies a trusted confirmation mechanism outside the tool payload.
        r.confirmation = new AbortController();
        // Terminal diagnostics must not print the OAuth URL or associated
        // metadata. The card is the entry point to open the actual page.
        const params = r.method === elicitation && r.params.mode === 'url' ? this.#publicParams(r)
          : acceptsFile ? { ...r.params, changes: card.changes } : r.params;
        const allowed = this.confirmLocal && await this.confirmLocal({
          requestHandle: r.handle, method: r.method, params, result, expiresAt: r.expiresAt, signal: r.confirmation.signal
        });
        if (r.confirmation.signal.aborted) return { state: 'stale' };
        r.confirmation = undefined;
        if (!allowed) return { state: 'error', error: { message: 'Local human confirmation required; decline or cancel instead' } };
      }
      const current = () => this.#active.get(r.handle) === r && !this.#closed && r.expiresAt > this.now() && this.canRespond(threadId, r.turnId);
      const changed = () => acceptsFile && this.#preview(r).previewDigest !== card.previewDigest;
      if (!current()) return { state: 'stale' };
      if (changed()) return approvalError('previewChanged', 'Approval preview changed. Reload the card.');
      // Recheck after the transport queue and reserve immediately before writing.
      try {
        const written = await this.send(r.id, payload, () => current() && !changed() && this.#finish(r, 'forwarding'));
        if (written === false) return current() ? approvalError('previewChanged', 'Approval preview changed. Reload the card.') : { state: 'stale' };
      } catch {
        this.#finish(r, 'unknown');
        this.#remember(r, 'unknown');
        this.onFailure?.('native-approval-reply-failed', r.method);
        return { state: 'unknown' };
      }
      if (this.isolated(threadId)) {
        this.#remember(r, 'unknown');
        return { state: 'unknown' };
      }
      this.#remember(r, 'forwarded', decision);
      return { state: 'forwarded', decision };
    } finally { r.confirmation = undefined; r.responding = false; }
  }
  disconnect() {
    this.#closed = true;
    this.#fileTurns.clear();
    for (const r of this.#active.values()) this.#finish(r, 'stale');
  }
}
