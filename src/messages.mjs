import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { BridgeRequestError } from './boundary.mjs';

const size = value => Buffer.byteLength(JSON.stringify(value));
const fail = (message, code) => { throw new BridgeRequestError(message, code); };
// Preserve the prior aggregate input allowances for the default pending read
// and write slots while allowing a single request to use more of its lane.
const rpcInputBudgets = { query: 16 * 1024 * 1024, write: 64 * 1024 * 1024 };
const fingerprintOf = (method, params) => createHash('sha256').update(JSON.stringify(stable({ method, params }))).digest('hex');
const sameProgressScope = (a, b) => !!a && a.admission === b.admission && a.turnId === b.turnId;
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
export class RpcCapacityError extends Error {}

// Per-connection temporary RPC records, not tasks or persistent sessions.
export class RpcLedger {
  #queries = new Map();
  #writes = new Map();
  #keys = new Map();
  #queryPending = 0;
  #pendingInputBytes = { query: 0, write: 0 };
  #closed = false;
  #waiters = 0;
  constructor(epoch, { capacity = 256, retentionMs = 1800000, queryCapacity = 128, queryPendingCapacity = 64,
    queryRetentionMs = 60000, associationMs = 120000, maxResultBytes = 128 * 1024 } = {}) {
    this.epoch = epoch;
    this.capacity = bound(capacity, 1, 4096);
    this.retentionMs = bound(retentionMs, 1, 86400000);
    this.queryCapacity = bound(queryCapacity, 1, 4096);
    this.queryPendingCapacity = bound(queryPendingCapacity, 1, queryCapacity);
    this.queryRetentionMs = bound(queryRetentionMs, 1, 86400000);
    this.associationMs = bound(associationMs, 1, 86400000);
    this.maxResultBytes = bound(maxResultBytes, 256, 1024 * 1024);
  }
  #check(epoch) { if (epoch !== this.epoch) fail('Stale epoch', 'scopeRejected'); }
  #prune() {
    const now = Date.now();
    for (const records of [this.#queries, this.#writes]) {
      for (const [id, r] of records) {
        if (r.finishedAt !== null && now - r.finishedAt >= r.retentionMs) {
          records.delete(id);
          if (r.key !== undefined) this.#keys.delete(r.key);
        }
      }
    }
  }
  get usage() {
    this.#prune();
    return { queries: this.#queries.size, queryLimit: this.queryCapacity,
      pendingQueries: this.#queryPending, pendingQueryLimit: this.queryPendingCapacity,
      writes: this.#writes.size, writeLimit: this.capacity, associationMs: this.associationMs };
  }
  submit({ epoch, requestKey, method, params, progress, writeScope, beforeNew }, run, onDisconnect) {
    this.#check(epoch);
    if (this.#closed) fail('Native connection closed');
    this.#prune();
    if (typeof method !== 'string' || !method || method.length > 128) fail('Invalid RPC method');
    if (requestKey !== undefined && (typeof requestKey !== 'string' || !requestKey || requestKey.length > 128)) fail('Invalid request key');
    if (!params || typeof params !== 'object' || Array.isArray(params)) fail('Invalid RPC parameters');
    const query = requestKey === undefined;
    if (progress && (!query || !['thread/turns/list', 'thread/items/list'].includes(method))) {
      fail('Invalid progress history query', 'scopeRejected');
    }
    const fingerprint = !query || progress ? fingerprintOf(method, writeScope === undefined ? params : { params, writeScope }) : undefined;
    if (!query && this.#keys.has(requestKey)) {
      const existing = this.#writes.get(this.#keys.get(requestKey));
      if (existing.fingerprint !== fingerprint) fail('Request key conflict');
      return existing.id;
    }
    if (progress) {
      const existing = [...this.#queries.values()].find(r => sameProgressScope(r.progress, progress) &&
        r.fingerprint === fingerprint && (r.finishedAt === null ||
          (progress.fromReceipt && r.progress.fromReceipt === progress.fromReceipt && r.value.error?.code !== 'rpcAssociationExpired')));
      if (existing) return existing.id;
    }
    const lane = query ? 'query' : 'write';
    const inputBytes = size(params);
    if (this.#pendingInputBytes[lane] + inputBytes > rpcInputBudgets[lane]) {
      throw new RpcCapacityError('Bridge in-flight RPC ' + lane + ' input budget exhausted before dispatch');
    }
    const receiptScope = beforeNew?.();
    if (query) {
      if (this.#queryPending >= this.queryPendingCapacity) throw new RpcCapacityError('Pending query capacity exhausted; retry the read later');
      if (this.#queries.size >= this.queryCapacity) {
        const evictable = [...this.#queries.values()].find(r => r.delivered);
        if (!evictable) throw new RpcCapacityError('Query result capacity exhausted; collect pending results or retry the read later');
        this.#queries.delete(evictable.id);
      }
    } else if (this.#writes.size >= this.capacity) {
      throw new RpcCapacityError('Write receipt capacity exhausted before dispatch; active request keys are retained');
    }
    const id = randomUUID();
    const controller = new AbortController();
    const r = { id, key: requestKey, fingerprint, progress, receiptScope, onDisconnect, dispatched: false, controller,
      retentionMs: query ? this.queryRetentionMs : this.retentionMs,
      waiters: new Set(), finishedAt: null, value: { state: 'pending' } };
    (query ? this.#queries : this.#writes).set(id, r);
    if (query) this.#queryPending++;
    else this.#keys.set(requestKey, id);
    this.#pendingInputBytes[lane] += inputBytes;
    r.timer = setTimeout(() => this.#stop(r, r.onExpire?.() ?? {
      state: r.dispatched && !query ? 'unknown' : 'error',
      error: { message: r.dispatched && !query ? 'RPC association expired; reconcile native state before any new action' : 'RPC association expired' }
    }), this.associationMs);
    r.timer.unref?.();
    // An expired receipt does not release bytes while its invocation still holds input.
    Promise.resolve().then(() => {
      if (!controller.signal.aborted) return run({
        signal: controller.signal,
        markDispatched: receipt => { r.dispatched = true; r.unknownReceipt = receipt; },
        onExpire: handler => { r.onExpire = handler; },
        onOversize: handler => { if (r.finishedAt === null) r.onOversize = handler; }
      });
    }).finally(() => {
      this.#pendingInputBytes[lane] -= inputBytes;
    }).then(value => this.#finish(r, value)).catch(() => this.#finish(r, {
      state: r.dispatched && !query ? 'unknown' : 'error',
      error: { message: r.dispatched && !query ? 'Native outcome unknown; inspect native state before retry' : 'RPC failed before a result was available' }
    }));
    return id;
  }
  #finish(r, value) {
    if (r.finishedAt !== null) return;
    if (!['ok', 'error', 'unknown'].includes(value?.state)) value = { state: 'unknown', error: { message: 'Invalid RPC completion' } };
    const originalBytes = size(this.#envelope(r, value));
    if (originalBytes > this.maxResultBytes) {
      const reduced = r.onOversize?.(originalBytes);
      value = reduced && size(this.#envelope(r, reduced)) <= this.maxResultBytes ? reduced : {
        state: 'unknown', truncated: true, originalBytes, error: { message: 'Use scoped native history to reconcile; do not replay writes' }
      };
    }
    r.value = value;
    clearTimeout(r.timer);
    r.timer = r.onExpire = r.onOversize = r.onDisconnect = r.unknownReceipt = r.controller = undefined;
    if (r.key === undefined) this.#queryPending--;
    r.finishedAt = Date.now();
    for (const wake of r.waiters) wake();
    r.waiters.clear();
  }
  #stop(r, value) {
    r.controller.abort();
    this.#finish(r, value);
  }
  #envelope(r, value) { return { epoch: this.epoch, rpcId: r.id, ...value, retentionMs: r.retentionMs,
    ...(r.receiptScope && { admissionGeneration: r.receiptScope.generation }) }; }
  #received(r, projectScope) {
    if (r.key === undefined && r.finishedAt !== null) r.delivered = true;
    return { ...this.#envelope(r, r.value), ...(r.receiptScope && projectScope?.(r.receiptScope, r.value)) };
  }
  receiveProgress({ epoch, rpcId, method, params }, progress) {
    this.#check(epoch);
    this.#prune();
    const r = this.#queries.get(rpcId);
    if (!r && !this.#writes.has(rpcId)) return null;
    if (!r?.progress || !sameProgressScope(r.progress, progress) || r.fingerprint !== fingerprintOf(method, params)) {
      fail('Invalid progress history receipt', 'scopeRejected');
    }
    return this.#received(r);
  }
  async receive({ epoch, rpcId, waitMs = 15000 }, { returnPendingAtCapacity = false, projectScope } = {}) {
    this.#check(epoch); this.#prune(); bound(waitMs, 0, 30000);
    const r = this.#queries.get(rpcId) ?? this.#writes.get(rpcId);
    if (!r) fail('Unknown or expired RPC. Reads can be retried. Reconcile unknown writes before taking another action.');
    if (r.finishedAt === null && waitMs) {
      if (this.#waiters >= 64) {
        if (returnPendingAtCapacity) return this.#received(r, projectScope);
        fail('RPC wait capacity exhausted; poll the same RPC ID without waiting', 'rpcBusy');
      }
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
    return this.#received(r, projectScope);
  }
  disconnect(reason) {
    this.#closed = true;
    for (const records of [this.#queries, this.#writes]) {
      for (const r of records.values()) {
        if (r.finishedAt === null) this.#stop(r, r.unknownReceipt?.() ?? r.onDisconnect?.(r.dispatched, reason) ??
          { state: 'unknown', error: { message: 'Native connection closed; do not replay' } });
      }
    }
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

function truncatedEvent(entry, threadId, maxBytes) {
  const { sequence, message, originalBytes = size(entry) } = entry;
  const placeholder = { sequence, truncated: true, originalBytes };
  const { method, params } = message ?? {};
  if (typeof method !== 'string') return placeholder;
  const nested = method === 'turn/started' || method === 'turn/completed' ? params?.turn?.id : undefined;
  const direct = params?.turnId;
  const turnId = nested ?? direct;
  const scoped = typeof turnId === 'string' && turnId.length > 0 && turnId.length <= 512 &&
    (nested === undefined || direct === undefined || nested === direct);
  const withScope = { ...placeholder, message: { method, params: { threadId, ...(scoped && { turnId }) } } };
  return size(withScope) <= maxBytes ? withScope : placeholder;
}

// Connection-local identity evidence. Moving a release out of the exact set must never make it look new.
export class ReleasedThreads {
  #recent = new Set();
  #older;
  #key = randomBytes(32);
  #markedBits = 0;
  constructor({ recentLimit = 64, summaryBytes = 64 * 1024 } = {}) {
    this.recentLimit = bound(recentLimit, 1, 1024);
    this.#older = Buffer.alloc(bound(summaryBytes, 1, 1024 * 1024));
  }
  #positions(id) {
    const digest = createHmac('sha256', this.#key).update(id).digest();
    return [0, 4, 8, 12, 16, 20].map(offset => digest.readUInt32BE(offset) % (this.#older.length * 8));
  }
  remember(id) {
    this.#recent.delete(id);
    this.#recent.add(id);
    if (this.#recent.size <= this.recentLimit) return;
    const oldest = this.#recent.values().next().value;
    for (const bit of this.#positions(oldest)) {
      const byte = bit >>> 3, mask = 1 << (bit & 7);
      if (!(this.#older[byte] & mask)) this.#markedBits++;
      this.#older[byte] |= mask;
    }
    this.#recent.delete(oldest);
  }
  risk(id) {
    if (this.#recent.has(id)) return 'releasedThread';
    if (this.#markedBits && this.#positions(id).every(bit => this.#older[bit >>> 3] & (1 << (bit & 7)))) {
      return 'possiblePastRelease';
    }
    return undefined;
  }
  get usage() {
    return { recent: this.#recent.size, recentLimit: this.recentLimit, summaryBytes: this.#older.length, markedBits: this.#markedBits };
  }
}

// A bounded, non-consuming event window per Thread; unknown scopes never exposed.
export class ThreadEvents {
  #threads = new Map();
  #secret = randomBytes(32);
  #earlyGap = false;
  #closed = false;
  #waiters = 0;
  #early = new Set();
  #content = new Set();
  #bytes = 0;
  #order = 0;
  constructor(epoch, { maxThreads = 32, maxEvents = 256, maxBytes = 256 * 1024,
    contentBudget = 32 * 1024 * 1024, active = () => false } = {}) {
    this.epoch = epoch;
    this.maxThreads = bound(maxThreads, 1, 128);
    this.maxEvents = bound(maxEvents, 1, 4096);
    this.maxBytes = bound(maxBytes, 512, 1024 * 1024);
    this.contentBudget = bound(contentBudget, 512, 32 * 1024 * 1024);
    this.active = active;
  }
  #delete(id) {
    const t = this.#threads.get(id);
    if (!t) return;
    this.#bytes -= t.bytes;
    this.#early.delete(id);
    this.#content.delete(id);
    this.#threads.delete(id);
    for (const wake of t.waiters) wake();
  }
  #get(id, admitted = false) {
    if (!this.#threads.has(id)) {
      if (!admitted && this.#early.size >= this.maxThreads) {
        this.#delete(this.#early.values().next().value);
        this.#earlyGap = true;
      }
      if (!admitted) this.#early.add(id);
      this.#threads.set(id, { admitted, generation: randomUUID(), sequence: 0, entries: [], bytes: 0,
        lost: this.#earlyGap, unknownPrefix: this.#earlyGap, gapAt: 0, waiters: new Set() });
    }
    return this.#threads.get(id);
  }
  admit(id, { retainEarly = true, historyScope } = {}) {
    if (this.#closed) fail('Native connection closed');
    if (typeof id !== 'string' || !id || id.length > 512) fail('Invalid thread ID');
    if (!retainEarly && !this.has(id)) this.#delete(id);
    // Without early notifications #get creates an already admitted window.
    // Capture the transition first so a repeat admission cannot reset the witness.
    const firstAdmission = !this.has(id);
    const t = this.#get(id, true);
    if (historyScope && firstAdmission && !t.lost) t.history = { scope: historyScope, turns: new Set() };
    t.admitted = true;
    this.#early.delete(id);
    return t.generation;
  }
  generation(id) { return this.#threads.get(id)?.admitted ? this.#threads.get(id).generation : undefined; }
  lastSequence(id) {
    const thread = this.#threads.get(id);
    return thread?.admitted ? thread.sequence : undefined;
  }
  // One constant-size witness per admission. A new dispatch starts before its
  // first notification, including notifications preceding the native receipt.
  beginReportWindow(id, observe) {
    const t = this.#threads.get(id);
    if (t?.admitted) t.reportWindow = { observe, uncertain: t.unknownPrefix };
  }
  reportPrefix(id, turnId) {
    const t = this.#threads.get(id), w = t?.reportWindow;
    if (!t?.admitted || !w || w.blocked) return 'unknown';
    if (!t.lost) return 'intact';
    return !w.uncertain && w.turnId === turnId ? 'evicted' : 'unknown';
  }
  get usage() { return { bytes: this.#bytes, budget: this.contentBudget, earlyWindows: this.#early.size }; }
  get windowCount() { return this.#threads.size; }
  release(id) {
    const t = this.#threads.get(id);
    if (!t?.admitted) return;
    this.#delete(id);
  }
  // A recorded gap still disqualifies display recovery after its marker is evicted.
  hasOnlyWindowLoss(id, retainedTurnId) {
    const t = this.#threads.get(id);
    if (!t?.admitted || !t.lost || t.gapAt || t.unknownPrefix) return false;
    if (retainedTurnId === undefined) return true;
    // Require this Turn's start to remain in the window and its events to be unclipped.
    const w = t.reportWindow;
    return w?.turnId === retainedTurnId && !w.displayClipped && w.startSequence >= t.entries[0]?.entry.sequence;
  }
  verifiedWindowLoss(id, turnId, firstRetainedSequence) {
    if (!this.hasOnlyWindowLoss(id) || this.reportPrefix(id, turnId) !== 'evicted') return false;
    const { startSequence, displayClipped } = this.#threads.get(id).reportWindow;
    // The Thread can lose older events while retaining this Turn's entire window.
    return !displayClipped && startSequence !== undefined && startSequence < firstRetainedSequence;
  }
  // Only a display read can use this exclusion. Never forget an affected Turn
  // to make room for another one. Unknown loss or overflow disables the proof.
  unrelatedHistoryPrefix(id, turnId) {
    const t = this.#threads.get(id);
    return !!t?.lost && this.#untouched(t, turnId);
  }
  #untouched(t, turnId) {
    if (!t.admitted || t.gapAt || !t.history || t.history.turns.has(turnId)) return false;
    // A scoped gap or clear may still be in the retained suffix.
    return t.entries.every(({ entry, bytes }) => {
      if (entry.truncated) return false;
      const id = t.history.scope(entry.message, bytes);
      return id !== undefined && id !== turnId;
    });
  }
  // One display-only witness for the latest dispatch. Losing the admission's
  // history proof also discards this witness, even during a native read.
  beginStepWindow(id, observe) {
    const t = this.#threads.get(id);
    if (t?.history) t.history.steps = { observe };
  }
  completedStepWindow(id, turnId) {
    const t = this.#threads.get(id), steps = t?.history?.steps;
    return !!(t?.admitted && t.lost && !t.gapAt && steps?.completed && steps.turnId === turnId);
  }
  #drop(id, t) {
    const { bytes, entry } = t.entries.shift();
    if (t.history) {
      const turn = entry.truncated ? undefined : t.history.scope(entry.message, bytes);
      if (turn) t.history.turns.add(turn);
      if (turn === undefined || t.history.turns.size > 16) t.history = undefined;
    }
    t.bytes -= bytes;
    this.#bytes -= bytes;
    t.lost = true;
    if (!t.entries.length) this.#content.delete(id);
    for (const wake of t.waiters) wake();
  }
  #trim() {
    while (this.#bytes > this.contentBudget) {
      let victim, order = Infinity, priority = Infinity;
      for (const id of this.#content) {
        const t = this.#threads.get(id);
        const rank = !t.admitted ? 0 : this.active(id) ? 2 : 1;
        const first = t.entries[0].order;
        if (rank < priority || (rank === priority && first < order)) {
          victim = id; order = first; priority = rank;
        }
      }
      this.#drop(victim, this.#threads.get(victim));
    }
  }
  has(id) { return this.#threads.get(id)?.admitted === true; }
  append(message, { gap = false, incomplete = false, displayOnly = false } = {}) {
    if (this.#closed) return false;
    const id = eventThread(message);
    if (!id) return false;
    const t = this.#get(id);
    if (!t) { this.#earlyGap = true; return false; }
    const sequence = ++t.sequence;
    let entry = { sequence, message };
    const originalBytes = size(entry);
    if (originalBytes > this.maxBytes / 2) {
      entry = truncatedEvent({ ...entry, originalBytes: size(message) }, id, this.maxBytes / 2);
    }
    const bytes = entry.truncated ? size(entry) : originalBytes;
    const w = t.reportWindow;
    if (w) {
      w.blocked ||= gap || incomplete || (!displayOnly && entry.truncated === true) || message.method === 'bridge/eventGap' ||
        message.method === 'bridge/threadUncertain';
      if (!w.observe(w, message, originalBytes, displayOnly, sequence)) w.uncertain = true;
    }
    const steps = t.history?.steps;
    if (steps) {
      const prior = steps.turnId;
      if (gap || incomplete || entry.truncated || !steps.observe(steps, message, bytes) ||
          (!prior && steps.turnId && !this.#untouched(t, steps.turnId))) t.history.steps = undefined;
    }
    t.entries.push({ entry, bytes, displayOnly, order: ++this.#order }); t.bytes += bytes;
    this.#bytes += bytes;
    this.#content.add(id);
    if (gap) t.gapAt = sequence;
    while (t.entries.length > this.maxEvents || t.bytes > this.maxBytes) {
      this.#drop(id, t);
    }
    this.#trim();
    for (const wake of t.waiters) wake();
    return true;
  }
  #cursor(id, t, sequence) {
    const tag = createHmac('sha256', this.#secret).update(JSON.stringify([this.epoch, id, t.generation, sequence])).digest('base64url');
    return `${sequence}.${tag}`;
  }
  #sequence(id, t, cursor) {
    if (typeof cursor !== 'string' || !/^\d{1,16}\.[A-Za-z0-9_-]{43}$/.test(cursor)) fail('Invalid cursor');
    const seq = Number(cursor.split('.')[0]);
    const expected = this.#cursor(id, t, seq);
    if (!Number.isSafeInteger(seq) || expected.length !== cursor.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(cursor))) {
      fail('Cursor scope mismatch', 'scopeRejected');
    }
    return seq;
  }
  windowPosition(id, cursor) {
    const t = this.#threads.get(id);
    if (!t?.admitted) fail('Thread not admitted', 'scopeRejected');
    const first = t.entries[0]?.entry.sequence ?? t.sequence + 1;
    const sequence = cursor === undefined ? first - 1 : this.#sequence(id, t, cursor);
    if (sequence > t.sequence) fail('Cursor beyond event window');
    return { first, last: t.sequence, sequence };
  }
  read({ epoch, threadId, cursor, limit = 20, detail = 'key', maxBytes = 128 * 1024, progressDisplay = false }) {
    if (epoch !== this.epoch) fail('Stale epoch', 'scopeRejected');
    if (this.#closed) fail('Native connection closed');
    if (!this.has(threadId)) fail('Thread not admitted', 'scopeRejected');
    bound(limit, 1, 100); bound(maxBytes, 512, 1024 * 1024);
    if (!['key', 'all'].includes(detail)) fail('Invalid detail');
    const t = this.#threads.get(threadId);
    const { first, sequence } = this.windowPosition(threadId, cursor);
    let seq = sequence;
    // Window loss is unscoped. Gap markers and truncations retain their position in the page.
    const windowGap = seq < first - 1 || (cursor === undefined && t.lost);
    let gap = windowGap || seq < t.gapAt;
    seq = Math.max(seq, first - 1);
    const messages = []; let bytes = 0, skipped = 0;
    for (const { entry, bytes: entryBytes, displayOnly } of t.entries) {
      if (entry.sequence <= seq) continue;
      if (messages.length >= limit) break;
      if (detail === 'key' && /delta$/i.test(entry.message?.method ?? '') && !entry.truncated) { seq = entry.sequence; skipped++; continue; }
      let output = entryBytes > maxBytes - 64
        ? truncatedEvent(entry, threadId, maxBytes - 64)
        : entry;
      if (progressDisplay && output.truncated && displayOnly) output = { ...output, displayOnly: true };
      const n = size(output) + 1;
      if (bytes + n > maxBytes) break;
      messages.push(output); bytes += n; seq = entry.sequence;
      if (output.truncated) gap = true;
    }
    return { epoch, threadId, messages, nextCursor: this.#cursor(threadId, t, seq), hasMore: seq < t.sequence,
      gap, windowGap, skipped, window: { first, last: t.sequence } };
  }
  async receive(options) {
    const waitMs = bound(options.waitMs ?? 15000, 0, 30000);
    const initial = this.read(options);
    if (!waitMs || initial.messages.length || initial.skipped || initial.gap || initial.hasMore) return initial;
    if (this.#waiters >= 64) fail('Event wait capacity exhausted', 'rpcBusy');
    const t = this.#threads.get(options.threadId);
    this.#waiters++;
    let wake, timer;
    try {
      await new Promise(resolve => { wake = resolve; t.waiters.add(wake); timer = setTimeout(resolve, waitMs); });
      if (this.#threads.get(options.threadId) !== t) fail('Thread admission is stale', 'scopeRejected');
      return this.read({ ...options, cursor: initial.nextCursor });
    } finally { clearTimeout(timer); t.waiters.delete(wake); this.#waiters--; }
  }
  disconnect() {
    this.#closed = true;
    for (const t of this.#threads.values()) for (const wake of t.waiters) wake();
  }
}
