import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { BridgeRequestError } from './boundary.mjs';
import { RpcLedger } from './messages.mjs';

const id = z.string().min(1).max(512);
const cursor = z.string().max(96).optional();
const limit = z.number().int().min(1).max(50).default(20);
const maxTargets = 1000;
const minutes = 60_000;
const day = 24 * 60 * minutes;
const days = { '24h': 1, '3d': 3, '7d': 7 };
const filter = z.strictObject({ search: z.string().max(256).optional(), cwd: z.string().max(4096).optional(),
  status: z.enum(['idleCandidate', 'active', 'blocked']).optional(), idle: z.enum(['24h', '3d', '7d']).optional() }).default({});
export const admissionList = z.strictObject({ filter, cursor, limit });
const selection = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('ids'), targets: z.array(z.strictObject({ threadId: id, generation: z.uuid() })).min(1).max(maxTargets) }),
  z.strictObject({ kind: z.literal('matching'), except: z.array(id).max(maxTargets).default([]) }),
  z.strictObject({ kind: z.literal('oldest'), count: z.union([z.literal(10), z.literal(50), z.literal(100)]) })
]);
export const releaseAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('preview'), filter, selection }),
  z.strictObject({ action: z.literal('inspect'), preview: z.uuid(), cursor, limit }),
  z.strictObject({ action: z.literal('confirm'), preview: z.uuid() }),
  z.strictObject({ action: z.literal('next'), preview: z.uuid(), index: z.number().int().min(0).max(maxTargets - 1) }),
  z.strictObject({ action: z.literal('stop'), preview: z.uuid() }),
  z.strictObject({ action: z.literal('close'), preview: z.uuid() })
]);
export function resourceInput(schema, data) {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new BridgeRequestError('Invalid Thread resource request');
  return parsed.data;
}

export function matchesAdmission(row, filter, now) {
  const term = filter.search?.toLowerCase();
  return (!term || [row.name, row.cwd, row.threadId].some(value => value?.toLowerCase().includes(term))) &&
    (!filter.cwd || row.cwd === filter.cwd) && (!filter.status || row.status === filter.status) &&
    (!filter.idle || row.status === 'idleCandidate' && typeof row.lastBridgeActivityAt === 'number' &&
      now - row.lastBridgeActivityAt >= days[filter.idle] * day);
}

export class ThreadResources {
  #key = randomBytes(32);
  #previews = new Map();
  #closed = new Map();
  #lists = new Map();
  constructor(epoch) { this.epoch = epoch; }
  page(rows, { limit, cursor }, scope) {
    const tag = offset => createHmac('sha256', this.#key).update(JSON.stringify([this.epoch, scope, offset])).digest('base64url');
    let offset = 0;
    if (cursor !== undefined) {
      const match = /^(\d{1,10})\.([\w-]{43})$/.exec(cursor);
      if (!match || match[2] !== tag(Number(match[1])) || Number(match[1]) >= rows.length) {
        throw new BridgeRequestError('Thread resource list changed; start a new read', 'scopeRejected');
      }
      offset = Number(match[1]);
    }
    const items = [];
    const pageCursor = `${offset}.${tag(offset)}`;
    let bytes = 0;
    while (offset < rows.length && items.length < limit) {
      const row = rows[offset];
      const size = Buffer.byteLength(JSON.stringify(row)) + 1;
      if (bytes + size > 24 * 1024) break;
      bytes += size;
      items.push(row);
      offset++;
    }
    return { items, total: rows.length, pageCursor, nextCursor: offset < rows.length ? `${offset}.${tag(offset)}` : null };
  }
  browse(matching, current, request) {
    const now = Date.now();
    for (const [id, list] of this.#lists) if (list.expires <= now) this.#lists.delete(id);
    let list, id, position;
    if (request.cursor) {
      const separator = request.cursor.indexOf('.');
      id = request.cursor.slice(0, separator);
      position = request.cursor.slice(separator + 1);
      list = this.#lists.get(id);
      if (!list) throw new BridgeRequestError('Thread resource list expired; refresh the list', 'scopeRejected');
    } else {
      if (this.#lists.size >= 8) this.#lists.delete(this.#lists.keys().next().value);
      id = randomUUID();
      const ids = matching.map(row => [row.threadId, row.generation]);
      if (Buffer.byteLength(JSON.stringify(ids)) > 1024 * 1024) throw new BridgeRequestError('Thread resource list is too large; narrow the filters');
      list = { ids, expires: now + minutes };
      this.#lists.set(id, list);
    }
    const live = new Map(current.map(row => [row.threadId, row]));
    const matches = new Set(matching.map(row => row.threadId));
    const rows = list.ids.map(([threadId, generation]) => {
      const row = live.get(threadId);
      return row?.generation !== generation ? { unavailable: true } : matches.has(threadId) ? row : { ...row, outsideFilter: true };
    });
    const page = this.page(rows, { ...request, cursor: position }, [id, request.filter, request.limit]);
    return { ...page, pageCursor: rows.length ? `${id}.${page.pageCursor}` : null, nextCursor: page.nextCursor && `${id}.${page.nextCursor}` };
  }
  #prune() {
    for (const [id, batch] of this.#closed) if (batch.expires <= Date.now()) this.#closed.delete(id);
    for (const [id, batch] of this.#previews) {
      if (!batch.busy && batch.expires <= Date.now() &&
          (batch.steps[batch.next]?.state !== 'inFlight' || batch.expires + 30 * minutes <= Date.now())) this.#previews.delete(id);
    }
  }
  create(rows, { selection, filter }) {
    this.#prune();
    if (this.#previews.size >= 4) throw new BridgeRequestError('Release preview capacity is full; stop or finish an existing preview', 'rpcBusy');
    const excluded = new Set(selection.except);
    const ids = new Map(selection.targets?.map(row => [row.threadId, row.generation]));
    const candidates = rows.filter(row => row.status === 'idleCandidate' && !excluded.has(row.threadId) &&
      (selection.kind !== 'ids' || ids.get(row.threadId) === row.generation));
    if (selection.kind === 'ids' && candidates.length !== ids.size) {
      throw new BridgeRequestError('A selected Thread changed; refresh the list and choose again', 'scopeRejected');
    }
    const targets = selection.kind === 'oldest' ? candidates.slice(0, selection.count) : candidates;
    if (!targets.length || targets.length > maxTargets) throw new BridgeRequestError('Select between 1 and 1000 idle candidates; narrow the filters if needed');
    const steps = targets.map(row => ({ row, state: 'unsent', requestKey: randomUUID() }));
    const batch = { id: randomUUID(), steps, filter, expires: Date.now() + 5 * minutes, next: 0,
      ledger: new RpcLedger(this.epoch, { capacity: steps.length, retentionMs: 3 * 60 * minutes, maxResultBytes: 1024 }) };
    if (Buffer.byteLength(JSON.stringify(steps)) > 2 * 1024 * 1024) throw new BridgeRequestError('Release preview is too large; narrow the selection');
    this.#previews.set(batch.id, batch);
    return batch;
  }
  get(id) {
    this.#prune();
    const batch = this.#previews.get(id) ?? this.#closed.get(id);
    if (!batch) throw new BridgeRequestError('Release preview expired or belongs to another connection', 'scopeRejected');
    return batch;
  }
  confirm(batch) {
    if (batch.stopped) throw new BridgeRequestError('Release preview stopped');
    if (batch.confirmed) return;
    batch.confirmed = true;
    batch.expires = Date.now() + 2 * 60 * minutes;
  }
  stop(batch) {
    batch.stopped = true;
    if (!batch.confirmed) this.#previews.delete(batch.id);
    else batch.expires = Math.min(batch.expires, Date.now() + 30 * minutes);
  }
  close(batch) {
    if (batch.closed) return this.summary(batch);
    if (batch.busy || batch.steps[batch.next]?.state === 'inFlight' || (!batch.stopped && batch.next < batch.steps.length)) {
      throw new BridgeRequestError('Wait for a terminal result and collect any in flight receipt before closing');
    }
    this.#previews.delete(batch.id);
    batch.closed = true;
    batch.ledger = undefined;
    batch.expires = Date.now() + 5 * minutes;
    if (this.#closed.size >= 4) this.#closed.delete(this.#closed.keys().next().value);
    this.#closed.set(batch.id, batch);
    return this.summary(batch);
  }
  summary(batch) {
    const counts = { success: 0, skipped: 0, failed: 0, unknown: 0, unsent: 0, inFlight: 0 };
    for (const { state } of batch.steps) counts[state]++;
    return { preview: batch.id, selected: batch.steps.length, next: batch.next, counts, confirmed: !!batch.confirmed,
      stopped: !!batch.stopped, closed: !!batch.closed,
      ...(!batch.confirmed && { estimatedRemaining: batch.estimatedRemaining }), expiresAt: batch.expires };
  }
  disconnect(reason) {
    for (const batch of this.#previews.values()) { this.stop(batch); batch.ledger.disconnect(reason); }
  }
}
