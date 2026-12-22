import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs, { access, chmod, link, mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { BridgeRequestError, createBoundary } from '../src/boundary.mjs';
import { createSanitizer } from '../src/bridge.mjs';
import { buildMcp, startMcp } from '../src/mcp.mjs';
import { createTaskRegistry } from '../src/task-registry.mjs';
import { platform } from '../src/launcher/platform/index.mjs';

const windows = process.platform === 'win32';
const exec = promisify(execFile);
const fixtureEpoch = randomUUID();

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(windows ? tmpdir() : homedir(), 'bridge-registry-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data'), cwd = path.join(root, 'work'), other = path.join(root, 'other');
  await Promise.all([dataRoot, cwd, other].map(p => mkdir(p, { mode: 0o700 })));
  const dir = path.join(dataRoot, 'task-registry');
  const file = path.join(dir, 'bindings.json');
  const secret = randomBytes(32).toString('base64url');
  const boundary = await createBoundary({ allowedRoots: [cwd, other], nativeFields: new Map() });
  const registry = createTaskRegistry({ dataRoot, directory: boundary.directory, sanitize: createSanitizer([secret]) });
  const key = { projectId: 'example/project', taskKey: 'task-a', cwd };
  const args = { ...key, action: 'bind', threadId: randomUUID(), expectedEpoch: fixtureEpoch };
  const admitted = new Set([args.threadId]);
  function assertAdmission({ threadId, cwd, expectedEpoch }) {
    if (!admitted.has(threadId) || cwd !== key.cwd || expectedEpoch !== fixtureEpoch) {
      throw new Error('Fixture Thread is not admitted');
    }
  }
  return { dataRoot, cwd, other, dir, file, secret, registry, key, args, admitted, assertAdmission,
    apply: (params, authorize = assertAdmission) => registry(params, authorize) };
}

test('task registry is create-only, idempotent, cwd-scoped and project-scoped', async t => {
  const f = await fixture(t);
  const lookup = { ...f.key, action: 'lookup' };
  assert.deepEqual(await f.apply(lookup), { state: 'notFound' });
  await assert.rejects(access(f.dir), { code: 'ENOENT' });
  const relatedThreadIds = [randomUUID()], lastTurnId = randomUUID();
  const bound = await f.apply({ ...f.args, relatedThreadIds, lastTurnId, status: 'active' });
  assert.equal(bound.state, 'bound');
  assert.equal(bound.binding.lastTurnId, lastTurnId);
  assert.deepEqual(bound.binding.relatedThreadIds, relatedThreadIds);
  assert.equal(bound.binding.revision, 1);
  const bytes = await readFile(f.file);
  assert.deepEqual(await f.apply({ ...f.args, status: 'blocked' }), { state: 'existing', binding: bound.binding });
  const otherThread = randomUUID();
  f.admitted.add(otherThread);
  assert.deepEqual(await f.apply({ ...f.args, threadId: otherThread }), { state: 'conflict', reason: 'thread-mismatch' });
  assert.deepEqual(await f.apply({ ...lookup, cwd: f.other }), { state: 'conflict', reason: 'cwd-mismatch' });
  assert.deepEqual(await f.apply({ ...lookup, projectId: 'example/wrong' }), { state: 'conflict', reason: 'project-mismatch' });
  assert.deepEqual(await f.apply({ ...lookup, cwd: path.dirname(f.cwd) }), { state: 'conflict', reason: 'cwd-not-authorized' });
  assert.deepEqual(await readFile(f.file), bytes);
});

test('task registry updates by Thread and revision, and archive retains the binding', async t => {
  const f = await fixture(t);
  const bound = await f.apply(f.args);
  const lastTurnId = randomUUID();
  const change = { ...f.key, action: 'update', threadId: f.args.threadId, expectedRevision: 1, lastTurnId, status: 'active' };
  assert.deepEqual(await f.apply({ ...change, threadId: randomUUID() }), { state: 'conflict', reason: 'thread-mismatch' });
  assert.deepEqual(await f.apply({ ...change, expectedRevision: 2 }), { state: 'conflict', reason: 'revision-mismatch' });
  const updated = await f.apply(change);
  assert.equal(updated.binding.revision, 2);
  assert.equal(updated.binding.lastTurnId, lastTurnId);
  assert.equal(updated.binding.createdAt, bound.binding.createdAt);
  assert.deepEqual(await f.apply(change), { state: 'conflict', reason: 'revision-mismatch' });
  const archived = await f.apply({ ...f.key, action: 'archive', threadId: f.args.threadId, expectedRevision: 2 });
  assert.equal(archived.binding.revision, 3);
  assert.equal(archived.binding.status, 'archived');
  assert.equal(archived.binding.archivedAt, archived.binding.updatedAt);
  assert.deepEqual(await f.apply({ ...f.key, action: 'lookup' }), { state: 'found', binding: archived.binding });
  assert.deepEqual(await f.apply({ ...change, expectedRevision: 3 }), archived);
  assert.deepEqual(await f.apply(f.args), { state: 'existing', binding: archived.binding });
});

test('concurrent processes bind once and a new process reads the persisted winner', async t => {
  const f = await fixture(t);
  const module = new URL('../src/task-registry.mjs', import.meta.url).href;
  async function child(args) {
    const snippet = 'import { createTaskRegistry } from ' + JSON.stringify(module) + ';' +
      'const apply = createTaskRegistry({dataRoot:' + JSON.stringify(f.dataRoot) + ',directory: async x => x,sanitize:x => x});' +
      'console.log(JSON.stringify(await apply(' + JSON.stringify(args) + ', () => {})));';
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', snippet], { timeout: 18000 });
    return JSON.parse(stdout);
  }
  const results = await Promise.all([child(f.args), child({ ...f.args, threadId: randomUUID() })]);
  assert.deepEqual(results.map(row => row.state).sort(), ['bound', 'conflict']);
  const winner = results.find(row => row.state === 'bound').binding;
  assert.deepEqual(await child({ ...f.key, action: 'lookup' }), { state: 'found', binding: winner });
});

const maxBytes = 4 * 1024 * 1024;
const stamp = '2026-01-01T00:00:00.000Z';
const encoded = records => JSON.stringify({ version: 1, records }) + '\n';
const size = records => Buffer.byteLength(encoded(records));
const row = (f, fields = {}) => ({
  ...f.key, threadId: f.args.threadId, lastTurnId: null, status: 'idle', revision: 1,
  createdAt: stamp, updatedAt: stamp, archivedAt: null, relatedThreadIds: [], ...fields
});

async function seed(f, rows, targetBytes) {
  const records = [...rows];
  if (targetBytes !== undefined) {
    // Fill with immutable V1 rows. Count UTF-8 bytes, including the final newline.
    const filler = Array.from({ length: 400 }, (_, i) => row(f, {
      taskKey: 'old-' + i, cwd: '/', status: 'archived', archivedAt: stamp
    }));
    records.push(...filler);
    let extra = targetBytes - size(records);
    for (const record of filler) {
      const n = Math.min(extra, 12000);
      record.cwd += '界'.repeat(Math.floor(n / 3)) + 'x'.repeat(n % 3);
      extra -= n;
    }
    assert.equal(size(records), targetBytes);
  }
  await mkdir(f.dir, { recursive: true, mode: 0o700 });
  await writeFile(f.file, encoded(records), { mode: 0o600 });
}

test('V1 byte-full files stay readable and exact-size maintenance preserves old records', async t => {
  const f = await fixture(t);
  const original = row(f, { revision: 9 });
  const lookup = { ...f.key, action: 'lookup' };
  const edit = { ...f.key, threadId: original.threadId, expectedRevision: 9 };
  for (const [change, growth] of [[{ action: 'update', status: 'active' }, 3], [{ action: 'archive' }, 27]]) {
    await seed(f, [original], maxBytes);
    assert.deepEqual(await f.apply(lookup), { state: 'found', binding: original });
    assert.equal((await f.apply(f.args)).state, 'existing');
    const before = await readFile(f.file);
    await assert.rejects(f.apply({ ...edit, ...change }), { code: 'registryFull' });
    assert.ok(before.equals(await readFile(f.file)));
    await seed(f, [original], maxBytes - growth);
    const changed = await f.apply({ ...edit, ...change });
    assert.equal(changed.binding.revision, 10);
    assert.equal((await stat(f.file)).size, maxBytes);
    assert.deepEqual((await f.apply(lookup)).binding, changed.binding);
    t.diagnostic(JSON.stringify({ action: change.action, growth, bytes: maxBytes }));
  }
  await seed(f, [original], maxBytes + 1);
  await assert.rejects(f.apply(lookup), { code: 'registryUnavailable' });
});

test('new bindings reserve the exact largest reachable V1 snapshot across all mutable rows', async t => {
  const f = await fixture(t);
  const max = Number.MAX_SAFE_INTEGER;
  const old = [
    row(f, { taskKey: 'mutable', revision: 9 }),
    row(f, { taskKey: 'last-update', revision: max - 1 }),
    row(f, { taskKey: 'frozen', revision: max }),
    row(f, { taskKey: 'precision', updatedAt: stamp.replace('.000', '.' + '0'.repeat(100)) })
  ];
  const longest = { revision: max, lastTurnId: randomUUID(), status: 'archived', archivedAt: stamp };
  // With one revision left an update can add a UUID, but it cannot also archive.
  const future = [{ ...old[0], ...longest }, { ...old[1], ...longest, status: 'completed', archivedAt: null },
    old[2], old[3], row(f, longest)];
  const reserve = size(future) - size(old);
  const lookup = { ...f.key, action: 'lookup' };
  await seed(f, old, maxBytes - reserve + 1);
  const before = await readFile(f.file);
  await assert.rejects(f.apply(lookup), { code: 'registryFull', message: /4 MiB/ });
  await assert.rejects(f.apply(f.args), { code: 'registryFull', message: /4 MiB/ });
  assert.ok(before.equals(await readFile(f.file)));
  await seed(f, old, maxBytes - reserve);
  assert.deepEqual(await f.apply(lookup), { state: 'notFound' });
  await assert.rejects(f.apply({ ...f.args, relatedThreadIds: [randomUUID()] }), { code: 'registryFull' });
  const bound = await f.apply(f.args);
  assert.equal(bound.state, 'bound');
  await assert.rejects(f.apply({ ...lookup, taskKey: 'next' }), { code: 'registryFull' });
  for (const binding of [old[0], old[1], bound.binding]) {
    const key = { ...f.key, taskKey: binding.taskKey, threadId: binding.threadId };
    const updated = await f.apply({ ...key, action: 'update', expectedRevision: binding.revision,
      lastTurnId: randomUUID(), status: 'completed' });
    assert.equal(updated.state, 'updated');
    if (updated.binding.revision < max) {
      assert.equal((await f.apply({ ...key, action: 'archive', expectedRevision: updated.binding.revision })).state, 'archived');
    }
  }
  t.diagnostic(JSON.stringify({ reserve, exactFit: maxBytes, rejected: maxBytes + 1 }));
});

test('byte preflight counts device identity and bind preserves all eight related IDs at the limit', async t => {
  const f = await fixture(t);
  const deviceId = 'a'.repeat(64);
  const apply = createTaskRegistry({ dataRoot: f.dataRoot, deviceId, directory: async x => x, sanitize: createSanitizer() });
  const peak = row(f, { deviceId, status: 'archived', archivedAt: stamp,
    lastTurnId: randomUUID(), revision: Number.MAX_SAFE_INTEGER });
  const lookup = { ...f.key, action: 'lookup' };
  // One comma separates the new record from the old records.
  await seed(f, [], maxBytes - Buffer.byteLength(JSON.stringify(peak)));
  assert.equal((await f.apply(lookup)).state, 'notFound');
  await assert.rejects(apply(lookup), { code: 'registryFull' });
  const relatedThreadIds = Array.from({ length: 8 }, () => randomUUID());
  const room = Buffer.byteLength(JSON.stringify({ ...peak, relatedThreadIds })) + 1;
  await seed(f, [], maxBytes - room);
  const result = await apply({ ...f.args, relatedThreadIds }, f.assertAdmission);
  assert.deepEqual(result.binding.relatedThreadIds, relatedThreadIds);
  const records = JSON.parse(await readFile(f.file, 'utf8')).records;
  // Advance the fixture to its last possible revision, then exercise the real archive.
  records.at(-1).revision = peak.revision - 1;
  records.at(-1).lastTurnId = peak.lastTurnId;
  await seed(f, records);
  const archived = await apply({ ...f.key, action: 'archive', threadId: peak.threadId, expectedRevision: peak.revision - 1 });
  assert.equal(archived.binding.revision, peak.revision);
  assert.deepEqual(archived.binding.relatedThreadIds, relatedThreadIds);
  assert.equal((await stat(f.file)).size, maxBytes);
});

test('exact lookup blocks creation at 1024 entries but preserves legacy matches, conflicts and archives', async t => {
  const f = await fixture(t);
  const rows = Array.from({ length: 1024 }, (_, i) => row(f, { taskKey: 'old-' + i }));
  await seed(f, rows);
  const lookup = { ...f.key, action: 'lookup' };
  const existing = { ...lookup, taskKey: rows[0].taskKey };
  await assert.rejects(f.apply(lookup), { code: 'registryFull', message: /1024/ });
  assert.deepEqual(await f.apply({ action: 'lookup', projectId: f.key.projectId, taskKey: f.key.taskKey }),
    { state: 'notFound', projectCwd: f.cwd });
  assert.equal((await f.apply({ ...existing, projectId: 'other' })).reason, 'project-mismatch');
  assert.equal((await f.apply({ ...existing, cwd: f.other })).reason, 'cwd-mismatch');
  assert.equal((await f.apply({ ...f.args, taskKey: existing.taskKey })).state, 'existing');
  const other = randomUUID();
  f.admitted.add(other);
  assert.equal((await f.apply({ ...f.args, taskKey: existing.taskKey, threadId: other })).reason, 'thread-mismatch');
  const archived = await f.apply({ ...existing, action: 'archive', threadId: rows[0].threadId, expectedRevision: 1 });
  assert.equal(archived.state, 'archived');
  assert.deepEqual(await f.apply(existing), { state: 'found', binding: archived.binding });
  await assert.rejects(f.apply(lookup), { code: 'registryFull' });
  await assert.rejects(f.apply(f.args), { code: 'registryFull' });
});

// Actual SDK and file registry, simulated native creation and admission. The host keeps receipts.
async function bindingClient(t, f, starts) {
  const epoch = randomUUID(), deviceId = 'a'.repeat(64);
  const admitted = new Set();
  const registry = createTaskRegistry({ dataRoot: f.dataRoot, deviceId,
    directory: (await createBoundary({ allowedRoots: [f.cwd], nativeFields: new Map() })).directory,
    sanitize: createSanitizer([f.secret]) });
  const bridge = {
    async call({ method, expectedEpoch, requestKey, params }) {
      assert.equal(method, 'thread/start');
      assert.equal(expectedEpoch, epoch);
      const thread = { id: randomUUID(), cwd: params.cwd };
      admitted.add(thread.id);
      starts.push(requestKey);
      return { state: 'ok', epoch, rpcId: randomUUID(), result: { thread } };
    },
    assertTaskRegistryAdmission({ threadId, cwd, expectedEpoch }) {
      if (expectedEpoch !== epoch || !admitted.has(threadId) || cwd !== f.cwd) {
        throw new BridgeRequestError('Unverified admission', 'scopeRejected');
      }
    }
  };
  const server = buildMcp(bridge, undefined, undefined, undefined, registry, { deviceId });
  const client = new Client({ name: 'binding-fixture', version: '1.0.0' });
  const [front, back] = InMemoryTransport.createLinkedPair();
  await server.connect(back);
  await client.connect(front);
  let closed = false;
  const close = async () => {
    if (closed) return;
    await client.close();
    await server.close();
    closed = true;
  };
  t.after(close);
  const tool = async (name, args) => (await client.callTool({ name,
    arguments: { expectedDeviceId: deviceId, ...args } })).structuredContent;
  const task = args => tool('codex_task_registry', args);
  async function create(key) {
    const check = await task({ ...key, action: 'lookup' });
    if (check.state !== 'notFound') return check;
    const requestKey = randomUUID();
    const receipt = await tool('codex_thread_lifecycle', { method: 'thread/start', expectedEpoch: epoch, requestKey, params: { cwd: key.cwd } });
    assert.equal(receipt.state, 'ok');
    assert.equal(receipt.epoch, epoch);
    assert.equal(receipt.result.thread.cwd, key.cwd);
    return { key, deviceId, epoch, requestKey, rpcId: receipt.rpcId, threadId: receipt.result.thread.id };
  }
  const bind = saved => task({ ...saved.key, action: 'bind', expectedDeviceId: saved.deviceId,
    expectedEpoch: saved.epoch, threadId: saved.threadId });
  return { create, bind, task, epoch, admitted, close };
}

test('two distinct tasks racing for the last slot recheck under lock and keep both creation receipts', async t => {
  const f = await fixture(t), starts = [];
  await seed(f, Array.from({ length: 1023 }, (_, i) => row(f, { taskKey: 'old-' + i })));
  const host = await bindingClient(t, f, starts);
  const saved = await Promise.all([f.key, { ...f.key, taskKey: 'task-b' }].map(host.create));
  const results = await Promise.all(saved.map(host.bind));
  const win = results.findIndex(r => r.state === 'bound');
  assert.notEqual(win, -1);
  assert.equal(results[1 - win].error.code, 'registryFull');
  assert.equal((await host.task({ ...saved[win].key, action: 'lookup' })).binding.threadId, saved[win].threadId);
  assert.equal((await host.task({ ...saved[1 - win].key, action: 'lookup' })).error?.code, 'registryFull');
  assert.equal((await host.create({ ...f.key, taskKey: 'task-c' })).error?.code, 'registryFull');
  assert.equal((await host.bind(saved[win])).state, 'existing');
  assert.equal((await host.bind({ ...saved[1 - win], key: saved[win].key })).reason, 'thread-mismatch');
  assert.equal(new Set(saved.map(s => s.rpcId)).size, 2);
  assert.deepEqual(starts.sort(), saved.map(s => s.requestKey).sort());
});

test('bind failure before publication requires lookup and renewed admission after reconnect', async t => {
  const f = await fixture(t), starts = [];
  await seed(f, [row(f, { taskKey: 'prior' })]);
  const before = await readFile(f.file);
  const first = await bindingClient(t, f, starts);
  const saved = await first.create(f.key);
  const originalRename = fs.rename;
  const publish = t.mock.method(fs, 'rename', (from, to) => {
    if (to === f.file) throw Object.assign(new Error(f.secret), { code: 'EIO' });
    return originalRename(from, to);
  });
  syncBuiltinESMExports();
  try {
    const failed = await first.bind(saved);
    assert.equal(failed.error.code, 'registryUnavailable');
    assert.ok(!JSON.stringify(failed).includes(f.secret));
    assert.equal(publish.mock.callCount(), 1);
    assert.ok(before.equals(await readFile(f.file)));
  } finally { publish.mock.restore(); syncBuiltinESMExports(); }
  await first.close();
  const next = await bindingClient(t, f, starts);
  assert.equal((await next.task({ ...saved.key, action: 'lookup' })).state, 'notFound');
  const renewed = { ...saved, epoch: next.epoch };
  assert.equal((await next.bind(renewed)).error.code, 'scopeRejected');
  next.admitted.add(saved.threadId);
  assert.equal((await next.bind(saved)).error.code, 'scopeRejected');
  assert.equal((await next.bind(renewed)).state, 'bound');
  assert.equal((await next.task({ ...saved.key, action: 'lookup' })).binding.threadId, saved.threadId);
  assert.deepEqual(starts, [saved.requestKey]);
});

test('release failure after publication and lost bind replies reconcile by lookup alone', async t => {
  const f = await fixture(t), starts = [];
  const first = await bindingClient(t, f, starts);
  const saved = await first.create(f.key);
  const lock = platform.lock;
  const fault = t.mock.method(platform, 'lock', async (...args) => {
    const release = await lock(...args);
    return async () => { await release(); throw new Error(f.secret); };
  });
  const failure = await first.bind(saved);
  assert.equal(fault.mock.callCount(), 1);
  fault.mock.restore();
  assert.equal(failure.error.code, 'registryUnavailable');
  assert.ok(!JSON.stringify(failure).includes(f.secret));
  assert.equal((await first.task({ ...saved.key, action: 'lookup' })).binding.threadId, saved.threadId);
  const second = await first.create({ ...f.key, taskKey: 'lost-reply' });
  const count = t.mock.method(platform, 'lock');
  await first.bind(second); // Discard the receipt before reconnecting.
  await first.close();
  const next = await bindingClient(t, f, starts);
  for (const original of [saved, second]) {
    const check = await next.task({ ...original.key, action: 'lookup' });
    assert.equal(check.state, 'found');
    assert.equal(check.binding.deviceId, original.deviceId);
    assert.equal(check.binding.threadId, original.threadId);
    assert.equal(check.binding.revision, 1);
  }
  assert.equal(count.mock.callCount(), 1);
  assert.deepEqual(starts, [saved.requestKey, second.requestKey]);
});

test('task registry rejects redirected paths, linked files, or unsafe permissions', async t => {
  const f = await fixture(t);
  const lookup = { ...f.key, action: 'lookup' };
  if (!windows) {
    // Keep the writable ancestor inside the private fixture.
    const dataRoot = await mkdtemp(path.join(f.other, 'state-'));
    const boundary = await createBoundary({ allowedRoots: [f.cwd], nativeFields: new Map() });
    const bind = createTaskRegistry({ dataRoot, directory: boundary.directory, sanitize: createSanitizer([]) });
    await chmod(f.other, 0o775);
    await assert.rejects(bind(f.args, f.assertAdmission), { code: 'registryUnavailable' });
    await assert.rejects(access(path.join(dataRoot, 'task-registry')), { code: 'ENOENT' });
    await chmod(f.other, 0o700);
    assert.equal((await bind(f.args, f.assertAdmission)).state, 'bound');
  }
  await symlink(f.other, f.dir, windows ? 'junction' : 'dir');
  await assert.rejects(f.apply(lookup), { code: 'registryUnavailable' });
  await assert.rejects(f.apply(f.args), { code: 'registryUnavailable' });
  await assert.rejects(access(path.join(f.other, 'bindings.json')), { code: 'ENOENT' });
  await rm(f.dir);
  await f.apply(f.args);
  const outside = path.join(f.other, 'hardlink');
  await link(f.file, outside);
  await assert.rejects(f.apply(lookup), { code: 'registryUnavailable' });
  await rm(outside);
  if (!windows) {
    assert.equal((await stat(f.file)).mode & 0o777, 0o600);
    assert.equal((await stat(f.dir)).mode & 0o777, 0o700);
    await chmod(f.file, 0o644);
    await assert.rejects(f.apply(lookup), { code: 'registryUnavailable' });
    await rm(f.file);
    await writeFile(outside, '{}', { mode: 0o600 });
    await symlink(outside, f.file);
    await assert.rejects(f.apply(lookup), { code: 'registryUnavailable' });
  }
});

test('MCP exposes one registry schema, requires admission for bind, and keeps secrets out of storage and errors', async t => {
  const f = await fixture(t);
  const [frontend, backend] = InMemoryTransport.createLinkedPair();
  const server = buildMcp({ assertTaskRegistryAdmission: f.assertAdmission }, undefined, undefined, undefined, f.registry);
  const client = new Client({ name: 'registry-fixture', version: '0.0.0' });
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(backend);
  await client.connect(frontend);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.filter(tool => tool.name.includes('task_registry')).map(tool => tool.name), ['codex_task_registry']);
  const registryTool = tools.find(tool => tool.name === 'codex_task_registry');
  assert.deepEqual(registryTool.inputSchema.properties.action.enum, ['lookup', 'bind', 'update', 'archive']);
  assert.equal(registryTool.inputSchema.additionalProperties, false);
  assert.match(client.getInstructions(), /Only lookup notFound on the selected device for the exact task and cwd permits thread\/start/);
  for (const guidance of [client.getInstructions(), registryTool.description]) {
    assert.match(guidance, /registryFull stop creation.*Lookup reserves no slot/);
    assert.match(guidance, /Before bind.*Connector, device, epoch, task, cwd, Thread ID, requestKey and receipt reference/);
    assert.match(guidance, /bind error or missing reply, repeat only the exact lookup first/);
    assert.match(guidance, /Report the original anomaly.*Never repeat thread\/start, even on notFound/);
    assert.match(guidance, /current admission.*Repair only the binding using the current epoch/);
  }
  assert.match(tools.find(tool => tool.name === 'codex_thread_lifecycle').description, /blocked or unknown bindings never fall through to thread\/start/);
  const call = args => client.callTool({ name: 'codex_task_registry', arguments: args });
  const denied = await call({ ...f.args, threadId: randomUUID() });
  assert.equal(denied.isError, true);
  await assert.rejects(access(f.dir), { code: 'ENOENT' });
  for (const args of [{ ...f.args, taskKey: f.secret }, { ...f.args, [f.secret]: f.secret },
    { ...f.args, taskKey: '../outside' }, { ...f.args, requestKey: f.secret }]) {
    const result = await call(args);
    assert.equal(result.isError, true);
    assert.equal(JSON.stringify(result).includes(f.secret), false);
  }
  assert.equal((await call(f.args)).structuredContent.state, 'bound');
  const stored = await readFile(f.file, 'utf8');
  assert.equal(stored.includes(f.secret), false);
  assert.doesNotMatch(stored, /expectedEpoch|requestKey/);
  await writeFile(f.file, '{"version":1,"records":[{"extra":' + JSON.stringify(f.secret) + '}]}');
  const corrupt = await call({ ...f.key, action: 'lookup' });
  assert.equal(corrupt.structuredContent.error.code, 'registryUnavailable');
  assert.equal(JSON.stringify(corrupt).includes(f.secret), false);
  await writeFile(f.file, 'false');
  assert.equal((await call({ ...f.key, action: 'lookup' })).structuredContent.error.code, 'registryUnavailable');
});

test('unified R-02 SDK accepts only the selected action fields and checks optional device scope for every action', async t => {
  const f = await fixture(t);
  const deviceId = 'a'.repeat(64);
  const [frontend, backend] = InMemoryTransport.createLinkedPair();
  const server = buildMcp({ assertTaskRegistryAdmission: f.assertAdmission }, undefined, undefined, undefined, f.registry, { deviceId });
  const client = new Client({ name: 'registry-action-fixture', version: '0.0.0' });
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(backend);
  await client.connect(frontend);
  const { tools } = await client.listTools();
  const { inputSchema, description } = tools.find(tool => tool.name === 'codex_task_registry');
  assert.equal(inputSchema.type, 'object');
  assert.equal(inputSchema.additionalProperties, false);
  assert.deepEqual(inputSchema.required, ['action', 'projectId', 'taskKey']);
  assert.equal(inputSchema.oneOf ?? inputSchema.anyOf, undefined);
  assert.match(description, /lookup requires projectId and taskKey; cwd is optional/);
  assert.ok(description.includes('{"action":"lookup","projectId":"demo","taskKey":"check","cwd":"/workspace/project"}'));
  assert.match(description, /Omit expectedEpoch on lookup/);
  assert.match(description, /bind requires projectId, taskKey, cwd, expectedEpoch and threadId; lastTurnId, status and relatedThreadIds are optional/);
  assert.match(description, /update requires projectId, taskKey, cwd, threadId and expectedRevision, plus at least one of lastTurnId or status/);
  assert.match(description, /archive requires projectId, taskKey, cwd, threadId and expectedRevision/);
  assert.match(description, /expectedDeviceId is optional for all four actions/);
  const call = args => client.callTool({ name: 'codex_task_registry', arguments: args });
  const lookup = { projectId: f.key.projectId, taskKey: f.key.taskKey, action: 'lookup' };
  const update = { ...f.key, action: 'update', threadId: f.args.threadId, expectedRevision: 1 };
  const archive = { ...update, action: 'archive', expectedRevision: 2 };
  for (const request of [lookup, f.args, { ...update, status: 'active' }, archive]) {
    const wrong = await call({ ...request, expectedDeviceId: 'b'.repeat(64) });
    assert.equal(wrong.isError, true);
    assert.equal(wrong.structuredContent.error.code, 'scopeRejected');
  }
  for (const [args, guidance] of [
    [{ ...lookup, expectedEpoch: fixtureEpoch }, /lookup requires projectId and taskKey; cwd is optional/],
    [{ ...lookup, cwd: f.cwd, expectedEpoch: fixtureEpoch }, /lookup requires/],
    [{ ...f.args, expectedRevision: 1 }, /bind requires/],
    [{ ...f.args, expectedEpoch: undefined }, /bind requires/],
    [update, /at least one of lastTurnId or status/],
    [{ ...update, status: 'active', relatedThreadIds: [] }, /update requires/],
    [{ ...archive, lastTurnId: randomUUID() }, /archive requires/]
  ]) {
    const result = await call({ ...args, expectedDeviceId: deviceId });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.code, 'registryInvalid');
    assert.match(result.structuredContent.error.message, guidance);
    assert.equal(JSON.stringify(result).includes(fixtureEpoch), false);
  }
  const foreignField = 'unlisted_' + f.secret;
  const rejected = await call({ ...lookup, [foreignField]: f.secret });
  assert.equal(rejected.isError, true);
  assert.doesNotMatch(JSON.stringify(rejected), new RegExp(f.secret));
  await assert.rejects(access(f.dir), { code: 'ENOENT' });
  assert.equal((await call({ ...lookup, expectedDeviceId: deviceId })).structuredContent.state, 'notFound');
  assert.equal((await call({ ...lookup, cwd: f.cwd, expectedDeviceId: deviceId })).structuredContent.state, 'notFound');
  await assert.rejects(access(f.dir), { code: 'ENOENT' });
  assert.equal((await call({ ...f.args, expectedDeviceId: deviceId })).structuredContent.state, 'bound');
  assert.deepEqual((await call({ ...update, cwd: f.other, status: 'active' })).structuredContent,
    { state: 'conflict', reason: 'cwd-mismatch' });
  assert.equal((await call({ ...update, status: 'active', expectedDeviceId: deviceId })).structuredContent.binding.revision, 2);
  assert.deepEqual((await call({ ...archive, expectedRevision: 1 })).structuredContent,
    { state: 'conflict', reason: 'revision-mismatch' });
  assert.equal((await call({ ...archive, expectedDeviceId: deviceId })).structuredContent.binding.status, 'archived');
  assert.equal((await call(lookup)).structuredContent.binding.revision, 3);
});

test('two device connectors select a compatible device, ask on ambiguity and keep the original Thread', async t => {
  const first = await fixture(t), second = await fixture(t);
  const task = { projectId: first.key.projectId, taskKey: first.key.taskKey };
  const traces = new Map();
  const current = new AsyncLocalStorage();
  const elapsed = start => Math.round(performance.now() - start);
  const safeCode = code => ['registryBusy', 'registryUnavailable', 'registryInvalid', 'registryFull',
    'scopeRejected', 'instance-busy', 'instance-lock-failed', 'unsafe-state-file',
    'EPERM', 'EACCES', 'EBUSY', 'ENOENT', 'EIO'].includes(code) ? code : 'other';
  const lock = platform.lock;
  t.mock.method(platform, 'lock', async (...args) => {
    const trace = current.getStore();
    if (!trace) return lock(...args);
    const start = performance.now();
    trace.stage = 'lock';
    let release;
    try { release = await lock(...args); }
    catch (error) { trace.lockCode = safeCode(error.code); throw error; }
    finally { trace.lockMs = elapsed(start); }
    const acquired = performance.now();
    trace.stage = 'locked-read';
    return async () => {
      const releasing = performance.now();
      trace.heldMs = elapsed(acquired);
      try { await release(); }
      catch (error) { trace.stage = 'release'; trace.lockCode = safeCode(error.code); throw error; }
      finally { trace.releaseMs = elapsed(releasing); }
    };
  });
  async function connector(f, deviceId, epoch) {
    const boundary = await createBoundary({ allowedRoots: [f.cwd], nativeFields: new Map() });
    const sanitize = createSanitizer([f.secret]);
    const registry = createTaskRegistry({ dataRoot: f.dataRoot, directory: boundary.directory, sanitize, deviceId });
    let calls = 0;
    let ready = true;
    // Native RPC is a stub; transport, tool schemas, boundary and registry are real.
    const bridge = {
      query: async () => ({ epoch, state: 'ok', result: { ready } }),
      call: async ({ method, params, expectedEpoch, requestKey }) => {
        calls++;
        if (method === 'thread/start') {
          assert.equal(expectedEpoch, epoch);
          assert.equal(params.cwd, f.cwd);
          assert.ok(requestKey);
          const threadId = randomUUID();
          f.admitted.add(threadId);
          return { state: 'ok', epoch, result: { thread: { id: threadId, cwd: params.cwd } } };
        }
        return { state: 'ok' };
      },
      assertTaskRegistryAdmission: scope => {
        assert.equal(scope.expectedEpoch, epoch);
        f.assertAdmission({ ...scope, expectedEpoch: fixtureEpoch });
      }
    };
    const token = randomBytes(32).toString('base64url');
    const taskRegistry = (args, admit) => {
      const trace = args.action === 'bind' && traces.get(args.taskKey);
      if (!trace) return registry(args, admit);
      trace.stage = 'before-lock';
      return current.run(trace, () => registry(args, scope => {
        admit(scope);
        // The second admission check follows the locked read and precedes save.
        if (trace.stage === 'locked-read') trace.stage = 'bind-after-read';
      }));
    };
    const server = await startMcp({ bridge, token, port: 0, taskRegistry,
      deviceRouting: { deviceId, directory: boundary.directory, defaultCwd: f.cwd, sanitize } });
    const client = new Client({ name: 'device-routing-fixture', version: '0.0.0' });
    t.after(async () => {
      await client.close();
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`), {
      requestInit: { headers: { 'X-Codex-Bridge-Token': token } }
    }));
    const tool = (name, args) => client.callTool({ name, arguments: args }).then(reply => reply.structuredContent);
    return { tool, deviceId, epoch, probe: args => tool('codex_device_probe', args), calls: () => calls,
      setReady: value => { ready = value; }, listTools: () => client.listTools(), instructions: () => client.getInstructions() };
  }
  const a = await connector(first, 'a'.repeat(64), fixtureEpoch);
  const b = await connector(second, 'b'.repeat(64), randomUUID());
  const select = (candidates, args = {}) => a.tool('codex_device_select', { candidates, ...args });
  const q = await a.tool('codex_runtime_query', { method: 'bridge/status' });
  assert.equal(q.result.deviceId, a.deviceId);

  const [atA, outsideB] = await Promise.all([a.probe({ cwd: first.cwd, task }), b.probe({ cwd: first.cwd, task })]);
  assert.equal(outsideB.cwd, null);
  assert.deepEqual(await select([atA, outsideB], { task }), {
    state: 'selected', deviceId: a.deviceId, epoch: a.epoch, cwd: first.cwd
  });
  const atB = await b.probe({ task });
  assert.deepEqual(await select([atA, atB], { task }), { state: 'needsSelection', choices: [
    { deviceId: a.deviceId, cwd: first.cwd }, { deviceId: b.deviceId, cwd: second.cwd }
  ] });
  assert.equal((await select([atA, atB], { task, chosenDeviceId: b.deviceId })).deviceId, b.deviceId);
  assert.equal((await select([atA, { ready: false }], { task })).reason, 'task-ownership-unknown');
  assert.equal((await select([atA, atA], { task })).reason, 'duplicate-device');
  const explicitNew = { task, chosenDeviceId: a.deviceId, newTask: true };
  const unknownBinding = { ...task, binding: { state: 'unknown' } };
  const unknownA = { ...atA, task: unknownBinding };
  const offlineB = { ...atB, ready: false, task: unknownBinding };
  for (const other of [offlineB, { ...offlineB, ready: true }]) {
    assert.deepEqual(await select([atA, other], explicitNew), {
      state: 'selected', deviceId: a.deviceId, epoch: a.epoch, cwd: first.cwd
    });
  }
  // T01/T02: either device works with the other offline, including a failed probe represented as ready:false.
  for (const [target, targetCwd, other] of [[a, first.cwd, b], [b, second.cwd, a]]) {
    other.setReady(false);
    const offline = await other.probe({ task });
    assert.equal(offline.ready, false);
    const targetProbe = await target.probe({ task });
    const selection = { task, chosenDeviceId: target.deviceId, newTask: true };
    const result = { state: 'selected', deviceId: target.deviceId, epoch: target.epoch, cwd: targetCwd };
    assert.deepEqual(await select([offline, targetProbe], selection), result);
    assert.deepEqual(await select([{ ready: false }, targetProbe], selection), result);
    other.setReady(true);
  }
  // T03/T04: anonymity and unknown remote ownership are not evidence of an existing binding.
  const anonymousCandidates = [{ ready: false }, { ready: false, task: unknownBinding },
    { ready: false, task: atB.task }];
  for (const other of anonymousCandidates) {
    assert.deepEqual(await select([atA, other], explicitNew), {
      state: 'selected', deviceId: a.deviceId, epoch: a.epoch, cwd: first.cwd
    });
  }
  assert.equal((await select([unknownA, atB], explicitNew)).reason, 'task-ownership-unknown');
  // T06/T07/T08: target readiness, authorization and same-task absence are all required.
  assert.equal((await select([atA, offlineB], { ...explicitNew, chosenDeviceId: b.deviceId })).reason, 'chosen-device-unavailable');
  assert.equal((await select([atA, outsideB], { ...explicitNew, chosenDeviceId: b.deviceId })).reason, 'chosen-device-unavailable');
  const wrongTaskAtA = await a.probe({ task: { ...task, taskKey: 'different-task' } });
  assert.equal((await select([wrongTaskAtA, atB], explicitNew)).reason, 'task-ownership-unknown');
  assert.equal((await select([atA, offlineB], { task, chosenDeviceId: a.deviceId })).reason, 'task-ownership-unknown');
  // T12: unknown historical ownership is not eligible for fallback.
  assert.equal((await select([atA, { ready: false }], { task, chosenDeviceId: a.deviceId })).reason, 'task-ownership-unknown');
  // T16: newTask is never interpreted as a legacy route or a continuation.
  for (const args of [{ task, newTask: true }, { chosenDeviceId: a.deviceId, newTask: true },
    { ...explicitNew, boundDeviceId: a.deviceId },
    { ...explicitNew, boundDeviceId: a.deviceId, boundThreadId: first.args.threadId }]) {
    assert.deepEqual(await select([atA, atB], args), { state: 'blocked', reason: 'invalid-new-task-routing' });
  }
  assert.equal((await select([atA, atA], explicitNew)).reason, 'duplicate-device');
  for (const candidates of [[atB], [{ ...atA, ready: false }, atB], [{ ...atA, cwd: null }, atB]]) {
    assert.equal((await select(candidates, explicitNew)).reason, 'chosen-device-unavailable');
  }
  assert.equal(await access(first.dir).then(() => 'created', e => e.code), 'ENOENT');
  assert.equal(a.calls() + b.calls(), 0);
  await mkdir(first.dir, { mode: 0o700 });
  await writeFile(first.file, 'false', { mode: 0o600 });
  try {
    const registryUnavailable = await a.probe({ task });
    assert.deepEqual(registryUnavailable.task.binding, { state: 'unknown' });
    assert.equal((await select([registryUnavailable, atB], explicitNew)).reason, 'task-ownership-unknown');
  } finally {
    await rm(first.file);
    await rmdir(first.dir);
  }

  // A new registry entry persists its device. A known task stays on the same Thread.
  const bind = await a.tool('codex_task_registry', { ...first.args, expectedDeviceId: a.deviceId });
  assert.equal(bind.binding.deviceId, a.deviceId);
  const bound = await a.probe({ cwd: first.other, task });
  assert.equal(bound.cwd, null);
  assert.deepEqual(await select([bound, atB], { task }), {
    state: 'selected', deviceId: a.deviceId, epoch: a.epoch, cwd: first.cwd, threadId: first.args.threadId
  });
  assert.equal((await select([bound, atB], { task, chosenDeviceId: b.deviceId })).reason, 'task-bound-to-another-device');
  assert.equal((await select([bound, atB], { ...explicitNew, chosenDeviceId: b.deviceId })).reason, 'task-bound-to-another-device');
  assert.equal((await select([bound, atB], explicitNew)).reason, 'task-already-bound');
  const foreign = { ...atB, task: { ...task, binding: { state: 'foreign', deviceId: a.deviceId } } };
  assert.equal((await select([atA, foreign], explicitNew)).reason, 'bound-device-unavailable');
  // T09: anonymous observations explicitly reporting a binding still block.
  for (const reported of [bound.task.binding, { state: 'foreign', deviceId: a.deviceId },
    { state: 'boundUnavailable', deviceId: a.deviceId }]) {
    const reason = reported.state === 'bound' ? 'task-already-bound' : 'task-bound-to-another-device';
    assert.deepEqual(await select([atB, { ready: false, task: { ...task, binding: reported } }], {
      ...explicitNew, chosenDeviceId: b.deviceId
    }), { state: 'blocked', reason });
  }
  const archived = { ...bound, task: { ...task, binding: { ...bound.task.binding, archived: true } } };
  assert.equal((await select([archived, atB], explicitNew)).reason, 'task-archived');
  assert.equal((await select([atB, { ready: false }], { task, boundDeviceId: a.deviceId })).reason, 'bound-device-unavailable');
  a.setReady(false);
  const offlineOwner = await a.probe({ task });
  assert.equal(offlineOwner.ready, false);
  assert.equal((await select([atB, offlineOwner], { task, boundDeviceId: a.deviceId, boundThreadId: first.args.threadId })).reason,
    'bound-device-unavailable');
  a.setReady(true);
  const copiedBinding = { ...atB, task: { ...task, binding: { ...bound.task.binding, cwd: second.cwd, threadId: randomUUID() } } };
  assert.equal((await select([bound, copiedBinding], { task })).reason, 'confirm-original-task-device');
  assert.equal((await select([bound, copiedBinding], explicitNew)).reason, 'conflicting-task-bindings');
  const anonymousArchive = { ready: false, task: archived.task };
  assert.equal((await select([atB, anonymousArchive], { ...explicitNew, chosenDeviceId: b.deviceId })).reason, 'task-archived');
  assert.equal((await select([bound, copiedBinding], { task, boundDeviceId: a.deviceId })).threadId, first.args.threadId);
  assert.equal((await select([bound, atB], { task, boundDeviceId: a.deviceId, boundThreadId: first.args.threadId })).threadId,
    first.args.threadId);
  assert.equal((await select([bound, atB], { task, boundDeviceId: a.deviceId, boundThreadId: randomUUID() })).reason,
    'task-thread-mismatch');

  const movedCwd = path.join(path.dirname(first.cwd), 'work-unavailable');
  await rename(first.cwd, movedCwd);
  try {
    const unavailable = await a.probe({ task });
    assert.equal(unavailable.cwd, null);
    assert.deepEqual(unavailable.task.binding, { state: 'boundUnavailable', deviceId: a.deviceId });
    assert.deepEqual(atB.task.binding, { state: 'notFound' });
    assert.deepEqual(await select([unavailable, atB], { ...explicitNew, chosenDeviceId: b.deviceId }),
      { state: 'blocked', reason: 'task-bound-to-another-device' });
    assert.deepEqual(await select([unavailable, atB], { task, boundDeviceId: a.deviceId }),
      { state: 'blocked', reason: 'bound-device-unavailable' });
  } finally {
    await rename(movedCwd, first.cwd);
  }
  const restored = await a.probe({ task });
  assert.deepEqual(await select([restored, atB], { task, boundDeviceId: a.deviceId, boundThreadId: first.args.threadId }),
    { state: 'selected', deviceId: a.deviceId, epoch: a.epoch, cwd: first.cwd, threadId: first.args.threadId });

  const newTask = { ...task, taskKey: 'new-task' };
  const projectDevices = await Promise.all([a.probe({ task: newTask }), b.probe({ task: newTask })]);
  assert.equal(projectDevices[0].projectMatch, true);
  assert.equal((await select(projectDevices, { task: newTask })).deviceId, a.deviceId);
  const request = { params: { threadId: first.args.threadId, input: [{ type: 'text', text: 'Check the task' }] },
    expectedDeviceId: a.deviceId, expectedEpoch: a.epoch, requestKey: 'one-turn' };
  assert.equal((await b.tool('codex_turn_start', request)).error.code, 'scopeRejected');
  assert.equal(b.calls(), 0);
  assert.equal((await a.tool('codex_turn_start', request)).state, 'ok');
  assert.equal(a.calls(), 1);

  const { tools } = await a.listTools();
  assert.match(a.instructions(), /Never mark a historical task or an unknown dispatch outcome as new/);
  assert.match(tools.find(tool => tool.name === 'codex_device_select').description, /Unknown observations on other devices do not block this route/);
  assert.match(a.instructions(), /Only lookup notFound on the selected device/);

  // T05: eight independent tasks use one device choice, with four dispatches in flight at once.
  b.setReady(false);
  async function dispatch(i) {
    const identity = { ...task, taskKey: 'independent-' + i };
    const observations = [await a.probe({ task: identity }), { ready: false }];
    const route = await select(observations, { task: identity, chosenDeviceId: a.deviceId, newTask: true });
    assert.deepEqual(route, { state: 'selected', deviceId: a.deviceId, epoch: a.epoch, cwd: first.cwd });
    const scope = { expectedDeviceId: route.deviceId, expectedEpoch: route.epoch };
    const key = { ...identity, cwd: route.cwd };
    const lookup = await a.tool('codex_task_registry', { action: 'lookup', ...key, expectedDeviceId: route.deviceId });
    assert.equal(lookup.state, 'notFound');
    const receipt = await a.tool('codex_thread_lifecycle', { ...scope, method: 'thread/start',
      params: { cwd: route.cwd }, requestKey: 'independent-start-' + i });
    assert.equal(receipt.state, 'ok');
    assert.equal(receipt.epoch, route.epoch);
    assert.equal(receipt.result.thread.cwd, route.cwd);
    const { id: threadId } = receipt.result.thread;
    const trace = { index: i, stage: 'bind-request' };
    traces.set(key.taskKey, trace);
    const start = performance.now();
    let result, confirmed;
    try {
      result = await a.tool('codex_task_registry', { ...scope, ...key, action: 'bind', threadId });
    } catch { trace.code = 'no-receipt'; }
    trace.bindMs = elapsed(start);
    if (result?.state === 'bound') trace.stage = 'receipt';
    trace.code ??= result?.state === 'bound' ? 'bound' : safeCode(result?.error?.code);
    // Read back even an error receipt. Never replay a failed or uncertain bind.
    const reading = performance.now();
    try {
      confirmed = await a.tool('codex_task_registry', { ...key, action: 'lookup' });
      trace.readback = confirmed.state === 'found' ? (confirmed.binding?.threadId === threadId ? 'match' : 'mismatch')
        : confirmed.state === 'notFound' ? 'notFound' : safeCode(confirmed.error?.code);
    } catch { trace.readback = 'no-receipt'; }
    trace.readMs = elapsed(reading);
    t.diagnostic(JSON.stringify(trace));
    assert.ok(result && confirmed, 'Missing bind or lookup receipt');
    assert.equal(result.state, 'bound');
    assert.equal(result.binding.deviceId, a.deviceId);
    assert.equal(result.binding.threadId, threadId);
    assert.equal(confirmed.state, 'found');
    assert.equal(confirmed.binding.threadId, threadId);
    return threadId;
  }
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push(await dispatch(i));
  const parallel = await Promise.allSettled([4, 5, 6, 7].map(dispatch));
  for (const result of parallel) {
    if (result.status === 'rejected') throw result.reason;
    ids.push(result.value);
  }
  assert.equal(new Set(ids).size, 8);
  // Check the final snapshot too: a later writer must not lose an earlier binding.
  for (const [i, threadId] of ids.entries()) {
    const confirmed = await a.tool('codex_task_registry', { ...task, taskKey: 'independent-' + i,
      cwd: first.cwd, action: 'lookup', expectedDeviceId: a.deviceId });
    assert.equal(confirmed.state, 'found');
    assert.equal(confirmed.binding.threadId, threadId);
  }
  assert.equal(a.calls(), 9);
  assert.equal(b.calls(), 0);
});

test('directory-free lookup finds legacy bindings and reports a different recorded owner', async t => {
  const f = await fixture(t);
  const task = { projectId: f.key.projectId, taskKey: f.key.taskKey };
  await f.apply(f.args);
  const sanitize = createSanitizer();
  const directory = cwd => Promise.resolve(cwd);
  const deviceId = 'a'.repeat(64);
  const registry = createTaskRegistry({ dataRoot: f.dataRoot, directory, sanitize, deviceId });
  const legacy = await registry({ ...task, action: 'lookup' });
  assert.equal(legacy.state, 'found');
  assert.equal(legacy.binding.threadId, f.args.threadId);
  assert.equal(Object.hasOwn(legacy.binding, 'deviceId'), false);
  const anotherTask = { ...f.args, taskKey: 'task-b' };
  await registry(anotherTask, f.assertAdmission);
  const foreign = createTaskRegistry({ dataRoot: f.dataRoot, directory, sanitize, deviceId: 'b'.repeat(64) });
  assert.deepEqual(await foreign({ projectId: task.projectId, taskKey: 'task-b', action: 'lookup' }), {
    state: 'conflict', reason: 'device-mismatch', deviceId
  });
});
