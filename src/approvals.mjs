import { randomUUID } from 'node:crypto';
import { localPath } from './boundary.mjs';

const commandApproval = 'item/commandExecution/requestApproval';
const decisionMethods = new Set([commandApproval, 'item/fileChange/requestApproval']);
const permissions = 'item/permissions/requestApproval';
const elicitation = 'mcpServer/elicitation/request';
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const keys = (v, allowed) => object(v) && Object.keys(v).every(k => allowed.includes(k));
const bytes = v => Buffer.byteLength(JSON.stringify(v));
// Refuse persistent grants and arbitrary caller error payloads. Extra permission grants
// are not enabled in V1; the native empty grant represents refusal, not permission.
export function approvalReply(method, response) {
  if (!keys(response, ['result', 'error']) || Object.hasOwn(response, 'result') === Object.hasOwn(response, 'error')) throw new Error('Expected exactly one result or error');
  if (Object.hasOwn(response, 'error')) {
    if (!keys(response.error, ['code', 'message']) || response.error.code !== -32000 || response.error.message !== 'Cancelled by user') throw new Error('Unsupported native error reply');
    return { payload: { error: response.error }, confirm: false };
  }
  const r = response.result;
  if (decisionMethods.has(method) && keys(r, ['decision']) && ['accept', 'decline', 'cancel'].includes(r.decision)) {
    return { payload: { result: r }, confirm: r.decision === 'accept' };
  }
  if (method === permissions && keys(r, ['permissions', 'scope']) && keys(r.permissions, []) && (r.scope === undefined || r.scope === 'turn')) {
    return { payload: { result: { permissions: {}, scope: 'turn' } }, confirm: false };
  }
  if (method === elicitation && keys(r, ['action', 'content']) && ['accept', 'decline', 'cancel'].includes(r.action) && bytes(r) <= 8192) {
    if (r.action !== 'accept' && r.content != null) throw new Error('Decline/cancel cannot contain content');
    return { payload: { result: r }, confirm: r.action === 'accept' };
  }
  throw new Error('Unsupported or persistent approval decision');
}

// Only a bounded native request correlation table. No remote authorization flags.
export class PendingRequests {
  #active = new Map(); #history = new Map(); #byId = new Map(); #closed = false;
  constructor({ epoch, send, idKey, protocol, admitted, canRespond = admitted, confirmLocal, sanitize = v => v, now = Date.now, ttlMs = 120000, capacity = 16 }) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 32 || !Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 300000) throw new Error('Invalid approval limits');
    Object.assign(this, { epoch, send, idKey, protocol, admitted, canRespond, confirmLocal, sanitize, now, ttlMs, capacity });
  }
  async #reject(id) { await this.send(id, { error: { code: -32000, message: 'Request unavailable or not authorized by Bridge' } }); }
  #remember(r, status) {
    this.#history.delete(r.handle);
    this.#history.set(r.handle, { threadId: r.threadId, status });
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
    if (this.#byId.has(key)) throw new Error('Duplicate native server request ID');
    const threadId = params?.threadId;
    const turnId = params?.turnId ?? observedTurnId;
    const canBind = typeof turnId === 'string' && turnId.length > 0 && turnId.length <= 512 &&
      (this.canRespond(threadId, turnId) || (starting && typeof params?.turnId === 'string'));
    if (typeof threadId !== 'string' || !threadId || threadId.length > 512 || !this.admitted(threadId) || !canBind ||
        !this.protocol.request(method, params) || bytes(params) > 6144 || this.#active.size >= this.capacity) {
      await this.#reject(id); return false;
    }
    const safeParams = this.sanitize(params);
    if (bytes(safeParams) > 6144) { await this.#reject(id); return false; }
    const handle = randomUUID();
    const r = { handle, key, id, method, params, safeParams, threadId, turnId, expiresAt: this.now() + this.ttlMs, responding: false };
    this.#active.set(handle, r); this.#byId.set(key, r);
    r.timer = setTimeout(() => { this.#expire(r).catch(() => this.onFailure?.()); }, this.ttlMs);
    r.timer.unref?.();
    return true;
  }
  async #expire(r) {
    if (!this.#finish(r, 'stale')) return;
    await this.#reject(r.id);
  }
  list(threadId) {
    if (this.#closed || !this.admitted(threadId)) return [];
    return [...this.#active.values()].filter(r => r.threadId === threadId && r.expiresAt > this.now() && this.canRespond(threadId, r.turnId))
      .map(r => ({ requestHandle: r.handle, method: r.method, params: r.safeParams, expiresAt: r.expiresAt, responding: r.responding }));
  }
  browserPreview(threadId, requestHandle) {
    const r = this.#active.get(requestHandle);
    if (this.#closed || !r || r.threadId !== threadId || !this.canRespond(threadId, r.turnId) || r.expiresAt <= this.now()) {
      return { state: 'stale' };
    }
    const { command, cwd, networkApprovalContext, additionalPermissions, availableDecisions } = r.params;
    const terminalOnly = { state: 'error', error: { message: 'This request requires terminal confirmation' } };
    if (r.method !== commandApproval || typeof command !== 'string' || !command.trim() ||
        typeof cwd !== 'string' || !cwd.trim() || /[\p{Cc}\p{Cf}]/u.test(cwd) ||
        networkApprovalContext != null || additionalPermissions != null ||
        (availableDecisions != null && !availableDecisions.includes('accept')) ||
        JSON.stringify(r.params) !== JSON.stringify(r.safeParams) ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cf}]/u.test(command)) {
      return terminalOnly;
    }
    try { localPath(cwd); }
    catch { return terminalOnly; }
    const refusalDecision = ['decline', 'cancel'].find(decision =>
      (availableDecisions == null || availableDecisions.includes(decision)) && this.protocol.reply(r.method, { decision }));
    return { state: 'ready', responding: r.responding, expiresAt: r.expiresAt, params: r.safeParams, method: r.method, refusalDecision };
  }
  resolved(threadId, id) {
    const r = this.#byId.get(this.idKey(id));
    if (r?.threadId === threadId) this.#finish(r, 'stale');
  }
  completed(threadId, turnId) {
    for (const r of this.#active.values()) if (r.threadId === threadId && r.turnId === turnId) this.#finish(r, 'stale');
  }
  async respond({ epoch, threadId, requestHandle, ...response }, confirmHuman = this.confirmLocal) {
    if (epoch !== this.epoch || this.#closed || !this.admitted(threadId)) return { state: 'stale' };
    const r = this.#active.get(requestHandle);
    if (!r) {
      const h = this.#history.get(requestHandle);
      return { state: h?.threadId !== threadId ? 'stale' : ({ forwarded: 'alreadyResponded', forwarding: 'pending', unknown: 'unknown' }[h.status] ?? 'stale') };
    }
    if (r.threadId !== threadId || !this.canRespond(threadId, r.turnId)) return { state: 'stale' };
    if (r.expiresAt <= this.now()) { await this.#expire(r); return { state: 'stale' }; }
    if (r.responding) return { state: 'pending' };
    const { payload, confirm } = approvalReply(r.method, response);
    if (payload.result && !this.protocol.reply(r.method, payload.result)) throw new Error('Reply does not match installed native schema');
    r.responding = true;
    try {
      if (confirm) {
        // The Bridge supplies a trusted confirmation mechanism outside the tool payload.
        r.confirmation = new AbortController();
        const allowed = confirmHuman && await confirmHuman({ requestHandle: r.handle, method: r.method, params: r.params, result: payload.result, expiresAt: r.expiresAt, signal: r.confirmation.signal });
        if (r.confirmation.signal.aborted) return { state: 'stale' };
        r.confirmation = undefined;
        if (!allowed) return { state: 'error', error: { message: 'Local human confirmation required; decline or cancel instead' } };
      }
      if (this.#active.get(r.handle) !== r || this.#closed || r.expiresAt <= this.now() || !this.canRespond(threadId, r.turnId)) return { state: 'stale' };
      // Reserve terminal state before writing to prevent any second response.
      this.#finish(r, 'forwarding');
      try { await this.send(r.id, payload); }
      catch { this.#remember(r, 'unknown'); this.onFailure?.(); return { state: 'unknown' }; }
      this.#remember(r, 'forwarded');
      return { state: 'forwarded' };
    } finally { r.confirmation = undefined; r.responding = false; }
  }
  disconnect() { this.#closed = true; for (const r of this.#active.values()) this.#finish(r, 'stale'); }
}
