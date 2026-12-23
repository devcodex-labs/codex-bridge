import path from 'node:path';
import { z } from 'zod';
import { BridgeRequestError, localPath } from './boundary.mjs';
import { platform } from './launcher/platform/index.mjs';
import { readState, replaceState, stateDirectory } from './launcher/state.mjs';

const limit = 1024;
const bytes = 4 * 1024 * 1024;
const slug = '[A-Za-z0-9][A-Za-z0-9._-]*';
const projectId = z.string().max(128).regex(new RegExp('^' + slug + '(?:/' + slug + ')?$'));
const taskKey = z.string().max(128).regex(new RegExp('^' + slug + '$'));
const cwd = z.string().min(1).max(4096).regex(/^[^\u0000-\u001f\u007f]+$/u);
export const deviceIdentifier = z.string().regex(/^[a-f0-9]{64}$/);
export const taskIdentity = { projectId, taskKey };
const nativeId = z.uuid();
const maxRevision = Number.MAX_SAFE_INTEGER;
const revision = z.number().int().min(1).max(maxRevision);
const status = z.enum(['active', 'idle', 'blocked', 'completed']);
const action = z.enum(['lookup', 'bind', 'update', 'archive']);
const relatedThreadIds = z.array(nativeId).max(8);
const validRelated = (ids, threadId) => new Set(ids).size === ids.length && !ids.includes(threadId);
const scope = { ...taskIdentity, cwd };
export { scope as taskScope };
const binding = { threadId: nativeId, expectedRevision: revision };
const schemas = {
  lookup: z.strictObject({ action: z.literal('lookup'), ...taskIdentity, cwd: cwd.optional() }),
  bind: z.strictObject({ action: z.literal('bind'), ...scope, expectedEpoch: nativeId, threadId: nativeId,
    lastTurnId: nativeId.optional(), status: status.optional(), relatedThreadIds: relatedThreadIds.optional() }),
  update: z.strictObject({ action: z.literal('update'), ...scope, ...binding,
    lastTurnId: nativeId.optional(), status: status.optional() }),
  archive: z.strictObject({ action: z.literal('archive'), ...scope, ...binding })
};
export const taskRegistryActionFields = {
  lookup: 'lookup requires projectId and taskKey; cwd is optional.',
  bind: 'bind requires projectId, taskKey, cwd, expectedEpoch and threadId; lastTurnId, status and relatedThreadIds are optional.',
  update: 'update requires projectId, taskKey, cwd, threadId and expectedRevision, plus at least one of lastTurnId or status.',
  archive: 'archive requires projectId, taskKey, cwd, threadId and expectedRevision.'
};
export const taskRegistryInput = z.strictObject({ action, ...taskIdentity, cwd: cwd.optional(),
  expectedDeviceId: deviceIdentifier.optional(), threadId: nativeId.optional(),
  expectedEpoch: nativeId.optional(), expectedRevision: revision.optional(),
  lastTurnId: nativeId.optional(), status: status.optional(), relatedThreadIds: relatedThreadIds.optional()
}, { error: 'Invalid task registry fields' });

const recordSchema = z.strictObject({ ...scope, deviceId: deviceIdentifier.optional(), threadId: nativeId, lastTurnId: nativeId.nullable(),
  status: z.enum([...status.options, 'archived']), revision,
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(), archivedAt: z.iso.datetime().nullable(),
  relatedThreadIds
});
const fileSchema = z.strictObject({ version: z.literal(1), records: z.array(recordSchema).max(limit) });
const recordKey = (project, task) => JSON.stringify([project, task]);
const conflict = reason => ({ state: 'conflict', reason });
const invalid = hint => new BridgeRequestError(hint ? 'Invalid task registry parameters. ' + hint : 'Invalid task registry parameters', 'registryInvalid');
const unavailable = () => new BridgeRequestError('Task registry storage is unavailable', 'registryUnavailable');

// Only these fields can change after bind. Measure JSON values so that null,
// quotes, revision digits and the original timestamp precision are all counted.
const sampleId = '00000000-0000-4000-8000-000000000000';
const timestamp = new Date(0).toISOString();
const mutableBytes = (...values) => Buffer.byteLength(JSON.stringify(values));
const largestUpdate = mutableBytes(maxRevision, 'completed', sampleId, timestamp, null);
const largestArchive = mutableBytes(maxRevision, 'archived', sampleId, timestamp, timestamp);
function growth(row) {
  if (row.status === 'archived' || row.revision === maxRevision) return 0;
  const current = mutableBytes(row.revision, row.status, row.lastTurnId, row.updatedAt, row.archivedAt);
  // Archive preserves lastTurnId. With one revision left and no Turn, updating
  // to completed with a UUID is larger than archiving with null.
  const peak = row.revision === maxRevision - 1 && row.lastTurnId === null ? largestUpdate : largestArchive;
  return Math.max(0, peak - current);
}

function checkedSnapshot(records, adding) {
  if (records.length > limit) {
    throw new BridgeRequestError('Task registry reached 1024 bindings including archives. Keep existing bindings and any creation receipt. Do not start another Thread.', 'registryFull');
  }
  const value = { version: 1, records };
  const reserve = adding ? records.reduce((total, row) => total + growth(row), 0) : 0;
  if (Buffer.byteLength(JSON.stringify(value) + '\n') + reserve > bytes) {
    throw new BridgeRequestError(adding
      ? 'A new binding and maintenance space would exceed 4 MiB. Keep existing bindings and any creation receipt. Do not start another Thread.'
      : 'This change would exceed 4 MiB. Keep the existing binding.', 'registryFull');
  }
  return value;
}

export function bindingStore({ dataRoot, sanitize }) {
  localPath(dataRoot);
  const root = path.join(dataRoot, 'task-registry');
  const file = path.join(root, 'bindings.json');
  const lock = path.join(root, 'bindings.lock');
  const containsSecret = value => {
    if (typeof value === 'string') return /(?:^|[/\\])(?:sk-|tunnel_)/i.test(value) || sanitize(value) !== value;
    if (value && typeof value === 'object') return Object.values(value).some(containsSecret);
    return false;
  };

  async function read() {
    const data = await readState(file, { optional: true, limit: bytes });
    if (data === null) return [];
    const parsed = fileSchema.safeParse(data);
    if (!parsed.success || containsSecret(data)) throw unavailable();
    const records = parsed.data.records;
    const tasks = new Set(), projectsAtPath = new Set();
    for (const row of records) {
      const task = recordKey(row.projectId, row.taskKey), atPath = recordKey(row.cwd, row.taskKey);
      if (tasks.has(task) || projectsAtPath.has(atPath) || !validRelated(row.relatedThreadIds, row.threadId) ||
          (row.status === 'archived') !== (row.archivedAt !== null)) throw unavailable();
      tasks.add(task);
      projectsAtPath.add(atPath);
    }
    return records;
  }

  return { root, file, lock, containsSecret, read };
}

export function createTaskRegistry({ dataRoot, directory, sanitize, deviceId }) {
  const { root, file, lock, containsSecret, read } = bindingStore({ dataRoot, sanitize });
  async function apply(args, assertAdmission) {
    if (!Object.hasOwn(schemas, args?.action)) throw invalid();
    const parsed = schemas[args.action].safeParse(args);
    if (!parsed.success) throw invalid(taskRegistryActionFields[args.action]);
    if (containsSecret(parsed.data)) throw invalid();
    const { action, projectId, taskKey, threadId, expectedRevision, lastTurnId, status, relatedThreadIds = [] } = parsed.data;
    if (action === 'update' && lastTurnId === undefined && status === undefined) throw invalid(taskRegistryActionFields.update);
    if (!validRelated(relatedThreadIds, threadId)) throw invalid('relatedThreadIds must be distinct and exclude the bound Thread.');
    let cwd;
    if (parsed.data.cwd !== undefined) {
      try { cwd = await directory(parsed.data.cwd); } catch { return conflict('cwd-not-authorized'); }
    }
    if (containsSecret(cwd)) throw invalid();
    const bindingScope = { expectedEpoch: parsed.data.expectedEpoch, threadId, cwd };
    if (action === 'bind') assertAdmission(bindingScope);

    // An exact lookup can check only the minimum new binding. The locked bind
    // checks the actual immutable related IDs against the latest snapshot.
    const initialBinding = (id, now) => ({ projectId, taskKey, cwd, ...(deviceId && { deviceId }),
      threadId: id, lastTurnId: lastTurnId ?? null, status: status ?? 'idle', revision: 1,
      createdAt: now, updatedAt: now, archivedAt: null, relatedThreadIds });

    let release;
    try {
      if (!await stateDirectory(dataRoot, dataRoot)) throw unavailable();
      if (!await stateDirectory(root, dataRoot, action !== 'lookup')) return { state: 'notFound' };
      if (action !== 'lookup') {
        release = await platform.lock(lock, 5000);
        if (!await stateDirectory(root, dataRoot)) throw unavailable();
      }
      const records = await read();
      const index = records.findIndex(row => row.projectId === projectId && row.taskKey === taskKey);
      const existing = records[index];
      if (existing?.deviceId && existing.deviceId !== deviceId) {
        return { ...conflict('device-mismatch'), deviceId: existing.deviceId };
      }
      if (action === 'lookup' && cwd === undefined && existing) {
        try {
          if (await directory(existing.cwd) !== existing.cwd) return conflict('cwd-not-authorized');
        } catch { return conflict('cwd-not-authorized'); }
      }
      if (cwd !== undefined && existing && existing.cwd !== cwd) return conflict('cwd-mismatch');
      if (!existing && records.some(row => row.taskKey === taskKey && row.cwd === cwd)) return conflict('project-mismatch');
      if (action === 'lookup') {
        if (existing) return { state: 'found', binding: existing };
        if (cwd !== undefined) {
          checkedSnapshot([...records, initialBinding(sampleId, timestamp)], true);
          return { state: 'notFound' };
        }
        const directories = new Set(records.filter(row => row.projectId === projectId && row.status !== 'archived' &&
          (!row.deviceId || row.deviceId === deviceId)).map(row => row.cwd));
        if (directories.size === 1) {
          const projectCwd = directories.values().next().value;
          try {
            if (await directory(projectCwd) === projectCwd) return { state: 'notFound', projectCwd };
          } catch { /* An old project directory is only a routing hint while authorized. */ }
        }
        return { state: 'notFound' };
      }

      const now = new Date().toISOString();
      if (action === 'bind') {
        assertAdmission(bindingScope);
        if (existing) return existing.threadId === threadId
          ? { state: 'existing', binding: existing } : conflict('thread-mismatch');
        const binding = initialBinding(threadId, now);
        records.push(binding);
        await replaceState(file, checkedSnapshot(records, true));
        return { state: 'bound', binding };
      }
      if (!existing) return { state: 'notFound' };
      if (existing.threadId !== threadId) return conflict('thread-mismatch');
      if (existing.revision !== expectedRevision) return conflict('revision-mismatch');
      if (existing.status === 'archived') return { state: 'archived', binding: existing };
      if (existing.revision === maxRevision) throw unavailable();
      const archived = action === 'archive';
      const binding = { ...existing, status: archived ? 'archived' : status ?? existing.status, updatedAt: now,
        revision: existing.revision + 1, archivedAt: archived ? now : null,
        lastTurnId: lastTurnId ?? existing.lastTurnId };
      records[index] = binding;
      // Older snapshots may have no reserve. Allow every maintenance write that actually fits.
      await replaceState(file, checkedSnapshot(records, false));
      return { state: archived ? 'archived' : 'updated', binding };
    } catch (error) {
      if (error instanceof BridgeRequestError) throw error;
      if (error.code === 'instance-busy') throw new BridgeRequestError('Task registry is busy; retry lookup', 'registryBusy');
      throw unavailable();
    } finally {
      if (release) await release().catch(() => { throw unavailable(); });
    }
  }
  apply.withPlanBinding = async ({ projectId, taskKey, cwd, revision, threadIds }, run) => {
    if (!await stateDirectory(root, dataRoot)) throw unavailable();
    const release = await platform.lock(lock, 5000);
    try {
      if (!await stateDirectory(root, dataRoot)) throw unavailable();
      const record = (await read()).find(row => row.projectId === projectId && row.taskKey === taskKey);
      if (!deviceId || record?.deviceId !== deviceId || record.cwd !== cwd || record.revision !== revision ||
          !['idle', 'active'].includes(record.status) || await directory(cwd) !== cwd ||
          record.threadId !== threadIds[0] || !threadIds.slice(1).every(id => record.relatedThreadIds.includes(id))) {
        throw new BridgeRequestError('The plan no longer matches the original task binding', 'scopeRejected');
      }
      return await run(record);
    } finally {
      await release();
    }
  };
  return apply;
}
