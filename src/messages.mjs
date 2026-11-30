import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const size = value => Buffer.byteLength(JSON.stringify(value));
const fail = message => { throw new Error(message); };
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    if (JSON.isRawJSON(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  }
  return value;
}
function bound(n, min, max) {
  if (!Number.isSafeInteger(n) || n < min || n > max) fail('Invalid communication limit');
  return n;
}
export function boundedResult(value, maxBytes = 128 * 1024) {
  const bytes = size(value);
  if (bytes <= maxBytes) return value;
  return { truncated: true, originalBytes: bytes, recovery: 'Use scoped native history queries; do not replay writes.' };
}

// Per-connection temporary RPC records, not tasks or persistent sessions.
export class RpcLedger {
  #records = new Map();
  #keys = new Map();
  #closed = false;
  #waiters = 0;
  constructor(epoch, { capacity = 256, retentionMs = 1800000, maxResultBytes = 128 * 1024 - 512 } = {}) {
    this.epoch = epoch;
    this.capacity = bound(capacity, 1, 4096);
    this.retentionMs = bound(retentionMs, 1, 86400000);
    this.maxResultBytes = bound(maxResultBytes, 256, 1024 * 1024);
  }
  #check(epoch) { if (epoch !== this.epoch) fail('Stale epoch'); }
  #prune() {
    const now = Date.now();
    for (const [id, r] of this.#records) {
      if (r.finishedAt !== null && now - r.finishedAt >= this.retentionMs) {
        this.#records.delete(id);
        if (r.key !== undefined) this.#keys.delete(r.key);
      }
    }
  }
  submit({ epoch, requestKey, method, params }, run) {
    this.#check(epoch);
    if (this.#closed) fail('Native connection closed');
    this.#prune();
    if (typeof method !== 'string' || !method || method.length > 128) fail('Invalid RPC method');
    if (requestKey !== undefined && (typeof requestKey !== 'string' || !requestKey || requestKey.length > 128)) fail('Invalid request key');
    if (!params || typeof params !== 'object' || Array.isArray(params)) fail('Invalid RPC parameters');
    if (size(params) > 256 * 1024) fail('RPC input too large');
    const fingerprint = createHash('sha256').update(JSON.stringify(stable({ method, params }))).digest('hex');
    if (requestKey !== undefined && this.#keys.has(requestKey)) {
      const existing = this.#records.get(this.#keys.get(requestKey));
      if (existing.fingerprint !== fingerprint) fail('Request key conflict');
      return existing.id;
    }
    if (this.#records.size >= this.capacity) fail('RPC association capacity exhausted; do not replay');
    const id = randomUUID();
    const r = { id, key: requestKey, fingerprint, waiters: new Set(), finishedAt: null, value: { state: 'pending' } };
    this.#records.set(id, r);
    if (requestKey !== undefined) this.#keys.set(requestKey, id);
    Promise.resolve().then(() => {
      if (this.#closed) return { state: 'unknown', error: { message: 'Connection closed' } };
      return run();
    }).then(value => this.#finish(r, value)).catch(() => this.#finish(r, { state: 'unknown', error: { message: 'Native outcome unknown; inspect native state before retry' } }));
    return id;
  }
  #finish(r, value) {
    if (r.finishedAt !== null) return;
    if (!['ok', 'error', 'unknown'].includes(value?.state)) value = { state: 'unknown', error: { message: 'Invalid RPC completion' } };
    r.value = size(value) <= this.maxResultBytes ? value : { state: value.state, ...boundedResult(value, this.maxResultBytes) };
    r.finishedAt = Date.now();
    for (const wake of r.waiters) wake();
    r.waiters.clear();
  }
  async receive({ epoch, rpcId, waitMs = 15000 }) {
    this.#check(epoch); this.#prune(); bound(waitMs, 0, 30000);
    const r = this.#records.get(rpcId);
    if (!r) fail('Unknown or expired RPC; inspect native state before retry');
    if (r.finishedAt === null && waitMs) {
      if (this.#waiters >= 64) fail('RPC wait capacity exhausted');
      this.#waiters++;
      let timer, wake;
      try {
        await new Promise(resolve => {
          wake = resolve;
          r.waiters.add(wake);
          timer = setTimeout(() => { r.waiters.delete(wake); resolve(); }, waitMs);
        });
      } finally {
        clearTimeout(timer);
        r.waiters.delete(wake);
        this.#waiters--;
      }
    }
    return { epoch, rpcId, ...r.value, retentionMs: this.retentionMs };
  }
  disconnect() {
    this.#closed = true;
    for (const r of this.#records.values()) this.#finish(r, { state: 'unknown', error: { message: 'Native connection closed; do not replay' } });
  }
}

export function eventThread(message) {
  const p = message?.params;
  const direct = p?.threadId;
  const nested = message?.method === 'thread/started' ? p?.thread?.id : undefined;
  if (direct !== undefined && nested !== undefined && direct !== nested) return null;
  const id = direct ?? nested;
  return typeof id === 'string' && id.length > 0 && id.length <= 512 ? id : null;
}

// A bounded, non-consuming event window per Thread; unknown scopes never exposed.
export class ThreadEvents {
  #threads = new Map();
  #secret = randomBytes(32);
  #earlyGap = false;
  #closed = false;
  #waiters = 0;
  constructor(epoch, { maxThreads = 32, maxEvents = 256, maxBytes = 256 * 1024 } = {}) {
    this.epoch = epoch;
    this.maxThreads = bound(maxThreads, 1, 128);
    this.maxEvents = bound(maxEvents, 1, 4096);
    this.maxBytes = bound(maxBytes, 512, 1024 * 1024);
  }
  #get(id) {
    if (!this.#threads.has(id)) {
      if (this.#threads.size >= this.maxThreads) {
        const early = [...this.#threads].find(([, t]) => !t.admitted);
        if (!early) return null;
        this.#threads.delete(early[0]); this.#earlyGap = true;
      }
      this.#threads.set(id, { admitted: false, sequence: 0, entries: [], bytes: 0, lost: this.#earlyGap, gapAt: 0, waiters: new Set() });
    }
    return this.#threads.get(id);
  }
  admit(id) {
    if (this.#closed) fail('Native connection closed');
    if (typeof id !== 'string' || !id || id.length > 512) fail('Invalid thread ID');
    const t = this.#get(id); if (!t) fail('Thread event capacity exhausted');
    t.admitted = true;
  }
  has(id) { return this.#threads.get(id)?.admitted === true; }
  append(message, { gap = false } = {}) {
    if (this.#closed) return false;
    const id = eventThread(message);
    if (!id) return false;
    const t = this.#get(id);
    if (!t) { this.#earlyGap = true; return false; }
    const sequence = ++t.sequence;
    const originalBytes = size(message);
    let entry = originalBytes > this.maxBytes / 2
      ? { sequence, message: { method: message.method, params: { threadId: id } }, truncated: true, originalBytes }
      : { sequence, message };
    if (size(entry) > this.maxBytes / 2) entry = { sequence, truncated: true, originalBytes };
    const bytes = size(entry);
    t.entries.push({ entry, bytes }); t.bytes += bytes;
    if (gap) t.gapAt = sequence;
    while (t.entries.length > this.maxEvents || t.bytes > this.maxBytes) {
      t.bytes -= t.entries.shift().bytes; t.lost = true;
    }
    for (const wake of t.waiters) wake();
    return true;
  }
  #cursor(id, sequence) {
    const tag = createHmac('sha256', this.#secret).update(JSON.stringify([this.epoch, id, sequence])).digest('base64url');
    return `${sequence}.${tag}`;
  }
  #sequence(id, cursor) {
    if (typeof cursor !== 'string' || !/^\d{1,16}\.[A-Za-z0-9_-]{43}$/.test(cursor)) fail('Invalid cursor');
    const seq = Number(cursor.split('.')[0]);
    const expected = this.#cursor(id, seq);
    if (!Number.isSafeInteger(seq) || expected.length !== cursor.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(cursor))) fail('Cursor scope mismatch');
    return seq;
  }
  read({ epoch, threadId, cursor, limit = 20, detail = 'key', maxBytes = 128 * 1024 }) {
    if (epoch !== this.epoch) fail('Stale epoch');
    if (this.#closed) fail('Native connection closed');
    if (!this.has(threadId)) fail('Thread not admitted');
    bound(limit, 1, 100); bound(maxBytes, 512, 1024 * 1024);
    if (!['key', 'all'].includes(detail)) fail('Invalid detail');
    const t = this.#threads.get(threadId);
    const first = t.entries[0]?.entry.sequence ?? t.sequence + 1;
    let seq = cursor === undefined ? first - 1 : this.#sequence(threadId, cursor);
    if (seq > t.sequence) fail('Cursor beyond event window');
    const gap = seq < first - 1 || seq < t.gapAt || (cursor === undefined && t.lost);
    seq = Math.max(seq, first - 1);
    const messages = []; let bytes = 0, skipped = 0;
    for (const { entry } of t.entries) {
      if (entry.sequence <= seq) continue;
      if (messages.length >= limit) break;
      if (detail === 'key' && /delta$/i.test(entry.message?.method ?? '') && !entry.truncated) { seq = entry.sequence; skipped++; continue; }
      const output = size(entry) > maxBytes - 64
        ? { sequence: entry.sequence, truncated: true, originalBytes: entry.originalBytes ?? size(entry) }
        : entry;
      const n = size(output) + 1;
      if (bytes + n > maxBytes) break;
      messages.push(output); bytes += n; seq = entry.sequence;
    }
    return { epoch, threadId, messages, nextCursor: this.#cursor(threadId, seq), hasMore: seq < t.sequence,
      gap, skipped, window: { first, last: t.sequence } };
  }
  async receive(options) {
    const waitMs = bound(options.waitMs ?? 15000, 0, 30000);
    const initial = this.read(options);
    if (!waitMs || initial.messages.length || initial.skipped || initial.gap || initial.hasMore) return initial;
    if (this.#waiters >= 64) fail('Event wait capacity exhausted');
    const t = this.#threads.get(options.threadId);
    this.#waiters++;
    let wake, timer;
    try {
      await new Promise(resolve => { wake = resolve; t.waiters.add(wake); timer = setTimeout(resolve, waitMs); });
      return this.read({ ...options, cursor: initial.nextCursor });
    } finally { clearTimeout(timer); t.waiters.delete(wake); this.#waiters--; }
  }
  disconnect() {
    this.#closed = true;
    for (const t of this.#threads.values()) for (const wake of t.waiters) wake();
  }
}
