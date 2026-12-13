import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { bindingStore, deviceIdentifier, taskIdentity, taskScope } from './task-registry.mjs';
import { platform } from './launcher/platform/index.mjs';
import { readState, replaceState, stateDirectory } from './launcher/state.mjs';

const maxBytes = 4 * 1024 * 1024;
const maxRows = 1024;
const fits = row => Buffer.byteLength(JSON.stringify(row)) <= 16 * 1024;
const revision = z.int().positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const gitId = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
// Keep Unicode property checks in Zod. MCP hosts may reject these escapes
// in JSON Schema patterns, which cannot carry the JavaScript /u flag.
const label = z.string().min(1).max(180)
  .refine(s => s.trim() === s && /^[\p{L}\p{M}\p{N} .,_()，。、（）-]+$/u.test(s))
  .describe('Trimmed text with letters, marks, numbers, spaces or punctuation .,_()，。、（）-');
// The SDK formats validation errors before the tool callback. Do not echo unknown keys.
const fields = shape => z.strictObject(shape, { error: 'Invalid handoff fields' });
const model = fields({
  model: z.string().min(1).max(256).refine(s => /^[\p{L}\p{N}._/-]+$/u.test(s))
    .describe('Model identifier with letters, numbers or ._/-'),
  effort: z.string().max(64).regex(/^[a-z][a-z0-9_-]*$/)
});
const domain = { deviceId: deviceIdentifier, projectId: taskScope.projectId, cwd: taskScope.cwd };
const bindingFields = { taskKey: taskScope.taskKey, threadId: z.uuid(), bindingRevision: revision };
const exact = { ...domain, ...bindingFields };
const evidence = fields({
  basis: digest, role: z.enum(['author', 'reviewer', 'verifier', 'host']), scope: label,
  threadId: z.uuid(), turnId: z.uuid(), referenceDigest: digest,
  kind: z.enum(['received', 'inputCompared', 'understandingChecked', 'verified', 'correction', 'accepted'])
});
const content = {
  requirements: fields({ revision, digest, goal: label, limits: label, stop: label }),
  candidate: fields({ revision, commit: gitId, tree: gitId, diffDigest: digest, untrackedDigest: digest }),
  preference: model.optional(), restore: model.optional(),
  lastOperation: fields({ referenceDigest: digest, outcome: z.enum(['pending', 'ok', 'failed', 'unknown']) }).optional(),
  hostReport: fields({
    basis: digest, status: z.enum(['pending', 'waiting', 'blocked', 'completed']), waitingFor: label.optional(),
    steps: z.array(fields({ name: label, status: z.enum(['pending', 'active', 'done', 'blocked']) })).max(16),
    todo: z.array(label).max(8), evidence: z.array(evidence).max(16)
  }).nullable()
};
const toolScope = { expectedDeviceId: deviceIdentifier, projectId: domain.projectId, cwd: domain.cwd };
export const handoffReadInput = fields({
  ...toolScope, request: z.union([
    fields({ action: z.literal('discover'), afterTaskKey: taskScope.taskKey.optional() }),
    fields({ action: z.literal('read'), ...bindingFields })
  ])
});
export const handoffSaveInput = fields({
  ...toolScope, ...bindingFields, expectedRevision: z.int().nonnegative(),
  request: z.union([fields(content), fields({ resetBinding: z.literal(true) })])
});
// Bind declarations to the original task and candidate, even when two tasks
// share a Thread and revision numbers. This is not proof of the reported work.
export function handoffBasis({ deviceId, projectId, cwd, taskKey, threadId, bindingRevision, requirements: r, candidate: c }) {
  return createHash('sha256').update(JSON.stringify([deviceId, projectId, cwd, taskKey, threadId, bindingRevision,
    r.revision, r.digest, r.goal, r.limits, r.stop, c.revision, c.commit, c.tree, c.diffDigest, c.untrackedDigest])).digest('hex');
}
function currentReport(row) {
  if (!row.hostReport) return true;
  const basis = handoffBasis(row);
  return row.hostReport.basis === basis && row.hostReport.evidence.every(item => item.basis === basis);
}
const discover = z.strictObject({ ...domain, afterTaskKey: taskScope.taskKey.optional() });
const read = z.strictObject(exact);
const progress = fields({ ...exact, turnId: z.uuid() });
export const progressTask = fields({ ...taskIdentity, bindingRevision: revision });
const save = z.union([
  z.strictObject({ ...exact, expectedRevision: z.int().nonnegative(), ...content }),
  z.strictObject({ ...exact, expectedRevision: revision, resetBinding: z.literal(true) })
]);
const record = z.strictObject({ ...exact, revision, ...content, operationBasis: digest.optional() }).refine(currentReport);
const unresolved = op => op?.outcome === 'pending' || op?.outcome === 'unknown';
const snapshot = z.strictObject({ version: z.literal(1), records: z.array(record).max(maxRows) });
const key = row => JSON.stringify([row.projectId, row.taskKey]);
const sameDomain = (a, b) => a.deviceId === b.deviceId && a.projectId === b.projectId && a.cwd === b.cwd;
const sameTask = (a, b) => sameDomain(a, b) && a.taskKey === b.taskKey && a.threadId === b.threadId;
const blocked = Object.freeze({ state: 'blocked' });
const unavailable = Object.freeze({ state: 'unavailable' });

// Session numbers are local to one report. Never project identifiers or evidence references.
function forTurn(row, binding, turnId) {
  const { hostReport, revision } = row;
  if (binding.lastTurnId !== turnId && !hostReport?.evidence.some(e =>
    e.threadId === binding.threadId && e.turnId === turnId)) return { revision, detached: true };
  if (!hostReport) return { revision };
  const { status, steps, todo, waitingFor, evidence } = hostReport;
  const sessions = new Map(), groups = [];
  for (const { role, scope, threadId, kind } of evidence) {
    if (!sessions.has(threadId)) sessions.set(threadId, sessions.size + 1);
    const session = sessions.get(threadId);
    let group = groups.find(g => g.role === role && g.scope === scope && g.session === session);
    if (!group) groups.push(group = { role, scope, session, kinds: [] });
    if (!group.kinds.includes(kind)) group.kinds.push(kind);
  }
  const needsReconciliation = unresolved(row.lastOperation);
  return { revision, goal: row.requirements.goal, status: needsReconciliation && status === 'completed' ? 'pending' : status,
    steps, todo, ...(waitingFor && { waitingFor }), needsReconciliation, groups };
}

// Changing a basis requires an explicit reset. An old report cannot be carried
// forward by refreshing just the storage revision.
function transition(old, next) {
  if (next.expectedRevision !== (old?.revision ?? 0)) return 'conflict';
  if (!old) return;
  let changed = old.bindingRevision !== next.bindingRevision;
  for (const field of ['requirements', 'candidate']) {
    if (isDeepStrictEqual(old[field], next[field])) continue;
    if (next[field].revision <= old[field].revision) return 'conflict';
    changed = true;
  }
  const prior = old.lastOperation, operation = next.lastOperation;
  if (unresolved(prior) && (operation?.referenceDigest !== prior.referenceDigest ||
      (changed && operation.outcome !== prior.outcome) ||
      (prior.outcome === 'unknown' && operation.outcome === 'pending'))) return 'reconcileRequired';
  if (changed && next.hostReport !== null) return 'resetRequired';
}

export function createTaskHandoffs({ dataRoot, deviceId, isCurrentDirectory, sanitize }) {
  const store = bindingStore({ dataRoot, sanitize });
  const file = path.join(store.root, 'handoffs.json');
  const authorized = args => args.deviceId === deviceId && isCurrentDirectory(args.cwd) === true;
  const unsafe = value => store.containsSecret(value) ||
    /\b(?:sk-|tunnel_|bearer |password\b|api[_ -]?key\b|cookie\b|authorization\b|(?:token|secret) )|\ufffd/iu.test(JSON.stringify(value));

  async function load() {
    const data = await readState(file, { optional: true, limit: maxBytes });
    if (data === null) return [];
    const { records } = snapshot.parse(data);
    if (new Set(records.map(key)).size !== records.length || records.some(row => !fits(row) || unsafe(row))) {
      throw new Error('Invalid handoff storage');
    }
    return records;
  }

  function summaries(args, rows, bindings) {
    const tasks = new Map(bindings.filter(b => sameDomain(b, args) && b.status !== 'archived')
      .map(b => [b.taskKey, b]));
    const items = [];
    for (const row of rows.toSorted((a, b) => a.taskKey < b.taskKey ? -1 : a.taskKey > b.taskKey ? 1 : 0)) {
      if (args.afterTaskKey && row.taskKey <= args.afterTaskKey) continue;
      const binding = tasks.get(row.taskKey);
      if (!binding || !sameTask(row, binding) || row.bindingRevision !== binding.revision) continue;
      const status = row.hostReport?.status ?? 'pending';
      const needsReconciliation = unresolved(row.lastOperation);
      if (status === 'completed' && !needsReconciliation) continue;
      if (items.length === 16) return { state: 'ok', items, truncated: true, nextAfterTaskKey: items.at(-1).taskKey };
      items.push({ taskKey: row.taskKey, goal: row.requirements.goal, status: status === 'completed' ? 'pending' : status,
        ...(needsReconciliation && { needsReconciliation }) });
    }
    return { state: 'ok', items, truncated: false };
  }

  async function access(schema, input) {
    let release, publishing = false;
    try {
      const parsed = schema.safeParse(input);
      if (!parsed.success || unsafe(parsed.data)) return { state: 'invalid' };
      let args = parsed.data;
      if (!authorized(args)) return blocked;
      if (!await stateDirectory(dataRoot, dataRoot)) return unavailable;
      if (!await stateDirectory(store.root, dataRoot)) return schema === discover ? summaries(args, [], []) : blocked;
      if (schema === save) {
        release = await platform.lock(store.lock, 5000);
        if (!await stateDirectory(store.root, dataRoot)) return unavailable;
      }
      // Lock-free readers check the binding after the report. Writers share the
      // V1 lock through publication and never invoke a second registry action.
      const rows = await load();
      const bindings = await store.read();
      if (!authorized(args)) return blocked;
      if (schema === discover) return summaries(args, rows, bindings);
      const binding = bindings.find(b => sameTask(b, args));
      if (!binding || binding.status === 'archived' || binding.revision !== args.bindingRevision) return blocked;
      const index = rows.findIndex(row => key(row) === key(args));
      const old = rows[index];
      if (old && (!sameTask(old, args) || old.bindingRevision > binding.revision)) return blocked;
      if (schema === read || schema === progress) {
        if (!old) return { state: 'notFound' };
        if (old.bindingRevision !== binding.revision) return { state: 'stale', revision: old.revision };
        if (schema === progress) return { overall: forTurn(old, binding, args.turnId) };
        return { state: 'found', record: old, basis: handoffBasis(old), needsReconciliation: unresolved(old.lastOperation) };
      }

      // A stale read hides the operation reference. Carry it under the same
      // lock without accepting replacement content or settling it here.
      if (args.resetBinding) {
        if (!old || old.bindingRevision === binding.revision) return blocked;
        const { revision, operationBasis, ...prior } = old;
        args = { ...prior, bindingRevision: binding.revision, expectedRevision: args.expectedRevision, hostReport: null };
      }
      const problem = transition(old, args);
      if (problem) return { state: problem };
      if (!currentReport(args)) return { state: 'invalid' };
      const { expectedRevision, ...body } = args;
      const next = { ...body, revision: expectedRevision + 1 };
      if (old?.lastOperation && old.lastOperation.referenceDigest === next.lastOperation?.referenceDigest) {
        const origin = old.operationBasis ?? handoffBasis(old);
        if (origin !== handoffBasis(next)) next.operationBasis = origin;
      }
      if (!Number.isSafeInteger(next.revision) || !fits(next)) return { state: 'full' };
      const records = rows.slice();
      records[old ? index : records.length] = next;
      const data = { version: 1, records };
      if (records.length > maxRows || Buffer.byteLength(JSON.stringify(data) + '\n') > maxBytes) return { state: 'full' };
      publishing = true;
      try {
        await replaceState(file, data);
      } catch {
        // Publication may precede a sync failure. Only a proven unchanged
        // snapshot establishes failure. Never repeat the write here.
        return { state: isDeepStrictEqual(await load(), rows) ? 'failed' : 'unknown' };
      }
      return { state: 'saved', revision: next.revision, basis: handoffBasis(next), needsReconciliation: unresolved(next.lastOperation) };
    } catch {
      return publishing ? { state: 'unknown' } : unavailable;
    } finally {
      if (release) {
        try { await release(); } catch { return publishing ? { state: 'unknown' } : unavailable; }
      }
    }
  }
  return { discover: args => access(discover, args), read: args => access(read, args), save: args => access(save, args),
    progress: async args => (await access(progress, args)).overall };
}
