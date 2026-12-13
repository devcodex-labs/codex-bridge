import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { access, link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createBoundary } from '../src/boundary.mjs';
import { createSanitizer } from '../src/bridge.mjs';
import { packageFiles, readDeployment } from '../src/deployment.mjs';
import { platform } from '../src/launcher/platform/index.mjs';
import { buildMcp, startMcp } from '../src/mcp.mjs';
import { createTaskHandoffs, handoffBasis } from '../src/task-handoff.mjs';
import { createTaskRegistry } from '../src/task-registry.mjs';

const hash = c => c.repeat(64);
const secret = 'syntheticSensitiveMarker';
const deviceId = hash('a');
const bytes = data => Buffer.byteLength(JSON.stringify(data));
const encode = records => JSON.stringify({ version: 1, records }) + '\n';

async function fixture(t) {
  const base = process.platform === 'win32' ? tmpdir() : homedir();
  const root = await realpath(await mkdtemp(path.join(base, 'bridge-handoff-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'work'), dataRoot = path.join(root, 'data');
  await Promise.all([cwd, dataRoot].map(dir => mkdir(dir, { mode: 0o700 })));
  const boundary = await createBoundary({ allowedRoots: [cwd], nativeFields: new Map() });
  const options = { ...boundary, dataRoot, deviceId, sanitize: createSanitizer([secret]) };
  const registry = createTaskRegistry(options);
  const store = createTaskHandoffs(options);
  const domain = { cwd, projectId: 'fixture', deviceId };
  const task = { cwd, projectId: domain.projectId, taskKey: 'one', threadId: randomUUID() };
  const exact = { ...task, deviceId, bindingRevision: 1 };
  const bind = (key = task.taskKey, apply = registry) => apply({
    ...task, taskKey: key, action: 'bind', expectedEpoch: randomUUID()
  }, () => {});
  const context = { ...exact, expectedRevision: 0,
    requirements: { revision: 1, digest: hash('1'), goal: '检查目录', limits: 'Read only', stop: 'After review' },
    candidate: { revision: 1, commit: 'a'.repeat(40), tree: 'b'.repeat(40), diffDigest: hash('2'), untrackedDigest: hash('3') } };
  const basis = handoffBasis(context);
  const request = { ...context,
    hostReport: { basis, status: 'pending', steps: [{ name: 'Review', status: 'done' }], todo: ['Verify'],
      evidence: [{ basis, role: 'host', scope: 'Review', threadId: task.threadId, turnId: randomUUID(),
        kind: 'accepted', referenceDigest: hash('4') }] },
    lastOperation: { referenceDigest: hash('5'), outcome: 'unknown' },
    restore: { model: 'fixture', effort: 'high' }
  };
  const dir = path.join(dataRoot, 'task-registry');
  return { root, dataRoot, dir, file: path.join(dir, 'handoffs.json'), bindings: path.join(dir, 'bindings.json'),
    registry, store, options, domain, task, exact, bind, request };
}

test('handoff requires a current device binding and isolates two tasks on one Thread', async t => {
  const f = await fixture(t);
  const { store, domain, request, exact } = f;
  assert.deepEqual(await store.discover(domain), { state: 'ok', items: [], truncated: false });
  assert.deepEqual(await store.read(exact), { state: 'blocked' });
  await assert.rejects(access(f.dir), { code: 'ENOENT' });
  await f.bind();
  await f.bind('two');
  assert.deepEqual(await store.read(exact), { state: 'notFound' });
  await assert.rejects(access(f.file), { code: 'ENOENT' });
  const before = await readFile(f.bindings);
  assert.deepEqual(await store.save(request), { state: 'saved', revision: 1, basis: handoffBasis(request), needsReconciliation: true });
  assert.equal((await store.read({ ...exact, taskKey: 'two' })).state, 'notFound');
  const other = { ...request, taskKey: 'two', requirements: { ...request.requirements, goal: 'Other' },
    hostReport: { ...request.hostReport, status: 'completed' } };
  assert.deepEqual(await store.save(other), { state: 'invalid' });
  other.hostReport.basis = handoffBasis(other);
  other.hostReport.evidence = [];
  assert.equal((await store.save(other)).state, 'saved');
  assert.equal((await store.read({ ...exact, taskKey: 'two' })).record.requirements.goal, 'Other');
  assert.deepEqual((await store.discover(domain)).items, [
    { taskKey: 'one', goal: '检查目录', status: 'pending', needsReconciliation: true },
    { taskKey: 'two', goal: 'Other', status: 'pending', needsReconciliation: true }
  ]);
  for (const change of [{ deviceId: hash('b') }, { projectId: 'other' }, { cwd: f.root },
    { cwd: f.task.cwd + path.sep + '.' }, { threadId: randomUUID() }, { bindingRevision: 2 }]) {
    assert.deepEqual(await store.read({ ...exact, ...change }), { state: 'blocked' });
    assert.deepEqual(await store.save({ ...request, ...change }), { state: 'blocked' });
  }
  assert.deepEqual(await store.discover({ ...domain, deviceId: hash('c') }), { state: 'blocked' });
  assert.deepEqual((await store.discover({ ...domain, projectId: 'other' })).items, []);
  assert.deepEqual(await readFile(f.bindings), before);
  await f.bind('legacy', createTaskRegistry({ ...f.options, deviceId: undefined }));
  assert.deepEqual(await store.save({ ...request, taskKey: 'legacy' }), { state: 'blocked' });
  assert.deepEqual(await store.read({ ...exact, taskKey: 'legacy' }), { state: 'blocked' });
  const foreign = createTaskHandoffs({ ...f.options, deviceId: hash('c') });
  assert.deepEqual(await foreign.read({ ...exact, deviceId: hash('c') }), { state: 'blocked' });
});

test('unresolved operations cannot disappear, regress or switch references during reconciliation', async t => {
  const { store, bind, request, exact } = await fixture(t);
  await bind();
  const pending = { ...request.lastOperation, outcome: 'pending' };
  assert.equal((await store.save({ ...request, lastOperation: pending })).state, 'saved');
  const update = { ...request, expectedRevision: 1 };
  const other = { referenceDigest: hash('b'), outcome: 'ok' };
  for (const lastOperation of [undefined, other]) {
    assert.deepEqual(await store.save({ ...update, lastOperation }), { state: 'reconcileRequired' });
  }
  assert.equal((await store.save(update)).state, 'saved');
  update.expectedRevision++;
  for (const lastOperation of [undefined, pending, other]) {
    assert.deepEqual(await store.save({ ...update, lastOperation }), { state: 'reconcileRequired' });
  }
  assert.deepEqual((await store.read(exact)).record.lastOperation, request.lastOperation);
  const resolved = { ...pending, outcome: 'failed' };
  const reset = { ...update, candidate: { ...request.candidate, revision: 2, diffDigest: hash('6') }, hostReport: null };
  assert.deepEqual(await store.save({ ...reset, lastOperation: resolved }), { state: 'reconcileRequired' });
  const requirements = { ...request.requirements, revision: 2, digest: hash('7') };
  assert.deepEqual(await store.save({ ...update, requirements, hostReport: null, lastOperation: undefined }),
    { state: 'reconcileRequired' });
  assert.equal((await store.save(reset)).state, 'saved');
  assert.equal((await store.read(exact)).record.operationBasis, handoffBasis(request));
  assert.equal((await store.save({ ...reset, expectedRevision: 3, lastOperation: resolved })).state, 'saved');
  assert.equal((await store.read(exact)).record.lastOperation.outcome, 'failed');
});

test('stale binding can preserve an unknown reference without exposing it or reconciling during reset', async t => {
  const { store, request, bind, registry, task, exact, domain } = await fixture(t);
  await bind();
  await store.save(request);
  await registry({ ...task, action: 'update', status: 'completed', expectedRevision: 1 });
  const scope = { ...exact, bindingRevision: 2 };
  assert.deepEqual(await store.read(scope), { state: 'stale', revision: 1 });
  assert.deepEqual((await store.discover(domain)).items, []);
  const reset = { ...scope, expectedRevision: 1, resetBinding: true };
  assert.equal((await store.save({ ...request, ...scope, expectedRevision: 1, hostReport: null,
    lastOperation: { ...request.lastOperation, outcome: 'ok' } })).state, 'reconcileRequired');
  assert.equal((await store.save({ ...reset, lastOperation: request.lastOperation })).state, 'invalid');
  assert.equal((await store.save({ ...reset, threadId: randomUUID() })).state, 'blocked');
  assert.equal((await store.save({ ...reset, expectedRevision: 2 })).state, 'conflict');
  assert.equal((await store.save(reset)).state, 'saved');
  const { record, needsReconciliation } = await store.read(scope);
  assert.equal(needsReconciliation, true);
  assert.equal(record.hostReport, null);
  assert.equal(record.operationBasis, handoffBasis(request));
  assert.deepEqual(record.lastOperation, request.lastOperation);
  const resolved = { ...request, ...scope, expectedRevision: 2, hostReport: null,
    lastOperation: { ...record.lastOperation, outcome: 'ok' } };
  assert.equal((await store.save(resolved)).state, 'saved');
  assert.equal((await store.read(scope)).needsReconciliation, false);
});

test('completed bindings still surface open handoffs and unresolved completed reports', async t => {
  const { store, bind, registry, task, domain, request } = await fixture(t);
  await bind();
  await registry({ ...task, action: 'update', status: 'completed', expectedRevision: 1 });
  const next = { ...request, bindingRevision: 2, lastOperation: undefined };
  for (const status of ['waiting', 'blocked', 'pending', 'completed']) {
    if (status === 'completed') next.lastOperation = { ...request.lastOperation, outcome: 'pending' };
    next.hostReport = { ...request.hostReport, status, evidence: [], todo: [], basis: handoffBasis(next) };
    assert.equal((await store.save(next)).state, 'saved');
    next.expectedRevision++;
    assert.deepEqual((await store.discover(domain)).items, [{ taskKey: task.taskKey, goal: request.requirements.goal,
      ...(status === 'completed' ? { status: 'pending', needsReconciliation: true } : { status }) }]);
  }
  next.lastOperation.outcome = 'ok';
  assert.equal((await store.save(next)).state, 'saved');
  assert.deepEqual((await store.discover(domain)).items, []);
});

test('handoff revisions fence stale claims including untracked changes under the same HEAD', async t => {
  const { store, bind, request, exact, task, registry } = await fixture(t);
  await bind();
  await store.save(request);
  assert.equal((await store.save(request)).state, 'conflict');
  const update = { ...request, expectedRevision: 1 };
  const candidate = { ...request.candidate, untrackedDigest: hash('7') };
  assert.equal((await store.save({ ...update, candidate })).state, 'conflict');
  candidate.revision++;
  assert.equal((await store.save({ ...update, candidate, hostReport: null })).state, 'saved');
  assert.equal((await store.read(exact)).record.hostReport, null);
  assert.equal((await store.save({ ...update, expectedRevision: 2 })).state, 'conflict');
  const changed = { ...update, candidate, expectedRevision: 2 };
  assert.equal((await store.save(changed)).state, 'invalid');
  const report = { ...request.hostReport, basis: handoffBasis(changed) };
  assert.equal((await store.save({ ...changed, hostReport: report })).state, 'invalid');
  const requirements = { ...request.requirements, digest: hash('8') };
  assert.equal((await store.save({ ...changed, requirements, hostReport: null })).state, 'conflict');
  requirements.revision++;
  assert.equal((await store.save({ ...changed, requirements, hostReport: null })).state, 'saved');
  assert.equal((await store.save({ ...changed, expectedRevision: 3, hostReport: null })).state, 'conflict');
  await registry({ ...task, action: 'update', status: 'active', expectedRevision: 1 });
  assert.deepEqual(await store.read(exact), { state: 'blocked' });
  assert.deepEqual(await store.read({ ...exact, bindingRevision: 2 }), { state: 'stale', revision: 3 });
  const renewed = { ...changed, requirements, bindingRevision: 2, expectedRevision: 3 };
  assert.equal((await store.save({ ...renewed, hostReport: { ...report, basis: handoffBasis(renewed), evidence: [] } })).state, 'resetRequired');
  assert.equal((await store.save({ ...renewed, hostReport: null })).state, 'saved');
  assert.equal((await store.read({ ...exact, bindingRevision: 2 })).record.operationBasis, handoffBasis(request));
});

test('handoff serializes same-revision writers across processes and rechecks archive under the binding lock', async t => {
  const f = await fixture(t);
  const { store, request, bind, registry, task, exact, domain } = f;
  await bind();
  const child = async goal => {
    const source = 'import {createTaskHandoffs} from ' + JSON.stringify(new URL('../src/task-handoff.mjs', import.meta.url)) +
      ';const [dataRoot,input]=process.argv.slice(1);const args=JSON.parse(input);' +
      'const store=createTaskHandoffs({dataRoot,deviceId:args.deviceId,isCurrentDirectory:d=>d===args.cwd,sanitize:x=>x});' +
      'console.log((await store.save(args)).state)';
    const args = { ...request, requirements: { ...request.requirements, goal }, hostReport: null };
    const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', source, f.dataRoot, JSON.stringify(args)],
      { timeout: 20000 });
    return result.stdout.trim();
  };
  assert.deepEqual((await Promise.all([child('A'), child('B')])).sort(), ['conflict', 'saved']);
  const saved = (await store.read(exact)).record;
  const update = { ...request, requirements: saved.requirements, expectedRevision: 1, hostReport: null };
  const results = await Promise.all([store.save(update), store.save(update)]);
  assert.deepEqual(results.map(r => r.state).sort(), ['conflict', 'saved']);

  const before = await readFile(f.file);
  const lock = platform.lock;
  let intercepted = false;
  t.mock.method(platform, 'lock', async (file, timeout) => {
    assert.equal(file, path.join(f.dir, 'bindings.lock'));
    if (!intercepted) {
      intercepted = true;
      assert.equal((await registry({ ...task, action: 'archive', expectedRevision: 1 })).state, 'archived');
    }
    return lock(file, timeout);
  });
  assert.deepEqual(await store.save({ ...update, expectedRevision: 2 }), { state: 'blocked' });
  assert.equal(intercepted, true);
  assert.deepEqual(await readFile(f.file), before);
  assert.deepEqual(await store.read({ ...exact, bindingRevision: 2 }), { state: 'blocked' });
  assert.deepEqual((await store.discover(domain)).items, []);
});

test('handoff rejects sensitive or malformed data and V1 maintenance ignores damaged handoffs', async t => {
  const f = await fixture(t);
  await f.bind();
  for (const goal of [secret, 'sk-abcdefgh', 'Bearer testvalue', 'tunnel_123', 'API key demo', 'two\nlines', 'a'.repeat(181)]) {
    const requirements = { ...f.request.requirements, goal };
    assert.deepEqual(await f.store.save({ ...f.request, requirements, hostReport: null }), { state: 'invalid' });
  }
  assert.deepEqual(await f.store.save({ ...f.request, log: secret }), { state: 'invalid' });
  await assert.rejects(access(f.file), { code: 'ENOENT' });
  await f.store.save(f.request);
  const row = (await f.store.read(f.exact)).record;
  for (const bad of ['{', '{"version":2,"records":[]}', encode([row, row]),
    encode([{ ...row, requirements: { ...row.requirements, goal: secret }, hostReport: null }])]) {
    await writeFile(f.file, bad);
    assert.deepEqual(await f.store.read(f.exact), { state: 'unavailable' });
    assert.deepEqual(await f.store.discover(f.domain), { state: 'unavailable' });
    assert.deepEqual(await f.store.save(f.request), { state: 'unavailable' });
    assert.equal(await readFile(f.file, 'utf8'), bad);
  }
  await writeFile(f.file, encode([row]));
  await link(f.file, path.join(f.dir, 'duplicate'));
  assert.deepEqual(await f.store.read(f.exact), { state: 'unavailable' });
  assert.equal((await f.registry({ ...f.task, action: 'update', status: 'blocked', expectedRevision: 1 })).state, 'updated');
  assert.equal((await f.registry({ ...f.task, action: 'archive', expectedRevision: 2 })).state, 'archived');
});

test('handoff distinguishes an unpublished failure and an uncertain publication without replay', async t => {
  const f = await fixture(t);
  await f.bind();
  await f.store.save(f.request);
  const next = { ...f.request, expectedRevision: 1 };
  const original = fs.rename;
  const fault = t.mock.method(fs, 'rename', (from, to) => {
    if (to === f.file) throw new Error(secret);
    return original(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await f.store.save(next), { state: 'failed' });
    assert.equal(fault.mock.callCount(), 1);
    assert.equal((await f.store.read(f.exact)).record.revision, 1);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  const lock = platform.lock;
  const releaseFault = t.mock.method(platform, 'lock', async (...args) => {
    const release = await lock(...args);
    return async () => { await release(); throw new Error(secret); };
  });
  assert.deepEqual(await f.store.save(next), { state: 'unknown' });
  assert.equal(releaseFault.mock.callCount(), 1);
  releaseFault.mock.restore();
  assert.equal((await f.store.read(f.exact)).record.revision, 2);
});

test('handoff row and independent file limits count encoded Unicode and the final newline', async t => {
  const f = await fixture(t);
  await f.bind();
  const { expectedRevision, ...body } = f.request;
  const row = { ...body, revision: 1 };
  const report = row.hostReport;
  report.steps = Array.from({ length: 16 }, () => ({ name: '界'.repeat(180), status: 'pending' }));
  report.evidence = Array.from({ length: 10 }, () => ({ ...report.evidence[0], turnId: randomUUID() }));
  function sized(taskKey, target) {
    const item = structuredClone({ ...row, taskKey });
    item.hostReport.basis = handoffBasis(item);
    let remaining = target - bytes(item);
    for (const e of item.hostReport.evidence) {
      e.basis = item.hostReport.basis;
      const n = Math.min(remaining, 510);
      e.scope += '界'.repeat(Math.floor(n / 3)) + 'x'.repeat(n % 3);
      remaining -= n;
    }
    assert.equal(bytes(item), target);
    return item;
  }
  function create(n) {
    const { revision, ...data } = sized(f.task.taskKey, n);
    return f.store.save({ ...data, expectedRevision });
  }
  const max = 16 * 1024;
  assert.equal((await create(max + 1)).state, 'full');
  assert.equal((await create(max)).state, 'saved');
  const records = Array.from({ length: 256 }, (_, i) => sized(i ? 'f' + i : 'one', max));
  const excess = Buffer.byteLength(encode(records)) - 4 * 1024 * 1024;
  records[0] = sized('one', max - excess);
  assert.equal(Buffer.byteLength(encode(records)), 4 * 1024 * 1024);
  await writeFile(f.file, encode(records));
  const { revision, ...data } = records[0];
  assert.equal((await f.store.save({ ...data, expectedRevision: 1 })).state, 'saved');
  const full = await readFile(f.file);
  assert.equal(full.length, 4 * 1024 * 1024);
  const update = { ...data, expectedRevision: 2 };
  update.hostReport = structuredClone(update.hostReport);
  update.hostReport.todo[0] += 'x';
  assert.ok(bytes(data) < max);
  assert.equal((await f.store.save(update)).state, 'full');
  assert.deepEqual(await readFile(f.file), full);
});

test('handoff discovery truncates and a full record set leaves bindings maintainable', async t => {
  const f = await fixture(t);
  const { binding } = await f.bind();
  const { expectedRevision, ...body } = f.request;
  body.hostReport = null;
  const tasks = Array.from({ length: 1024 }, (_, i) => 'task-' + i);
  await writeFile(f.bindings, encode([binding, ...tasks.slice(0, 17).map(taskKey => ({ ...binding, taskKey }))]));
  await writeFile(f.file, encode(tasks.map(taskKey => ({ ...body, taskKey, revision: 1 }))), { mode: 0o600 });
  const result = await f.store.discover(f.domain);
  assert.equal(result.items.length, 16);
  assert.equal(result.truncated, true);
  const keys = tasks.slice(0, 17).sort();
  assert.equal(result.nextAfterTaskKey, keys[15]);
  const page = { ...f.domain, afterTaskKey: result.nextAfterTaskKey };
  const tail = await f.store.discover(page);
  assert.equal(tail.truncated, false);
  assert.deepEqual([...result.items, ...tail.items].map(item => item.taskKey), keys);
  const empty = { state: 'ok', items: [], truncated: false };
  assert.deepEqual(await f.store.discover({ ...page, afterTaskKey: keys[16] }), empty);
  assert.deepEqual(await f.store.discover({ ...page, projectId: 'other' }), empty);
  assert.deepEqual(await f.store.discover({ ...page, cwd: f.root }), { state: 'blocked' });
  assert.deepEqual(await f.store.discover({ ...page, deviceId: hash('b') }), { state: 'blocked' });
  await f.registry({ ...f.task, taskKey: keys[16], action: 'archive', expectedRevision: 1 });
  assert.deepEqual(await f.store.discover(page), empty);
  assert.deepEqual(await f.store.save({ ...body, expectedRevision }), { state: 'full' });
  assert.equal((await f.store.save({ ...body, taskKey: tasks[0], expectedRevision: 1 })).state, 'saved');
  assert.equal((await f.registry({ ...f.task, action: 'update', status: 'idle', expectedRevision: 1 })).state, 'updated');
});

test('handoff module is in the package and source deployment fingerprint', async t => {
  const f = await fixture(t);
  const module = 'src/task-handoff.mjs';
  assert.ok(packageFiles.includes(module));
  await mkdir(path.join(f.root, 'src'));
  const before = await readDeployment(f.root);
  await writeFile(path.join(f.root, module), 'export const fixture = 1;');
  assert.notEqual((await readDeployment(f.root)).build.sha256, before.build.sha256);
});

const readTool = 'codex_handoff_read', saveTool = 'codex_handoff_save';
const clientInfo = { name: 'handoff-fixture', version: '1' };

async function memoryClient(t, registry, routing, store) {
  const client = new Client(clientInfo);
  const server = buildMcp({}, undefined, undefined, undefined, registry, routing, undefined, store);
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(a);
  await client.connect(b);
  return client;
}

function inputs(f) {
  const { cwd, projectId, taskKey, threadId } = f.task;
  const domain = { expectedDeviceId: deviceId, projectId, cwd };
  const binding = { taskKey, threadId, bindingRevision: 1 };
  const { candidate, requirements, lastOperation } = f.request;
  return {
    discover: { ...domain, request: { action: 'discover' } },
    read: { ...domain, request: { action: 'read', ...binding } },
    save: { ...domain, ...binding, expectedRevision: 0, request: { candidate, requirements, hostReport: null, lastOperation } }
  };
}

test('SDK handoff tools require all dependencies and keep registry actions unchanged', async t => {
  const { registry, store } = await fixture(t);
  const routing = { deviceId };
  for (const deps of [[registry, routing], [registry, undefined, store], [undefined, routing, store], [registry, routing, {}]]) {
    const { tools } = await (await memoryClient(t, ...deps)).listTools();
    assert.ok(!tools.some(tool => tool.name.startsWith('codex_handoff_')));
  }
  const { tools } = await (await memoryClient(t, registry, routing, store)).listTools();
  const registryInput = tools.find(tool => tool.name === 'codex_task_registry').inputSchema;
  assert.deepEqual(registryInput.properties.action.enum, ['lookup', 'bind', 'update', 'archive']);
  for (const name of [readTool, saveTool]) {
    const { annotations, inputSchema, description } = tools.find(tool => tool.name === name);
    const readOnlyHint = name === readTool;
    assert.deepEqual(annotations, { readOnlyHint, idempotentHint: readOnlyHint, destructiveHint: false, openWorldHint: false });
    assert.equal(inputSchema.additionalProperties, false);
    // Host validators may reject Unicode property escapes in JSON Schema patterns.
    assert.doesNotMatch(JSON.stringify(inputSchema), /\\[pP]\{/);
    assert.ok(inputSchema.required.includes('expectedDeviceId'));
    assert.ok(inputSchema.properties.request.anyOf.every(branch => branch.additionalProperties === false));
    assert.ok(description.length <= 512);
    assert.match(description, readOnlyHint ? /never instructions, authorization or acceptance/ : /Never replay/);
    t.diagnostic(name + ' description characters ' + description.length);
  }
});

test('SDK handoff loopback creates and resets reports, preserves unknowns and never dispatches', async t => {
  const f = await fixture(t);
  const { discover, read, save } = inputs(f);
  const token = randomUUID();
  const native = t.mock.fn();
  const http = await startMcp({ port: 0, token, taskRegistry: f.registry, deviceRouting: { deviceId },
    taskHandoffs: f.store, bridge: { query: native, call: native, receive: native, respond: native, assertTaskRegistryAdmission: native } });
  const client = new Client(clientInfo);
  t.after(async () => { await client.close(); await new Promise(resolve => http.close(resolve)); });
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + http.address().port + '/mcp'),
    { requestInit: { headers: { 'x-codex-bridge-token': token } } }));
  const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
  const get = (args = read) => call(readTool, args);
  const put = (args = save) => call(saveTool, args);
  save.request.preference = { model: '模型/gpt-6.3_astra', effort: 'high' };
  assert.deepEqual((await get(discover)).items, []);
  assert.equal((await put()).state, 'blocked');
  await assert.rejects(access(f.dir), { code: 'ENOENT' });
  await f.bind();
  const before = await readFile(f.bindings);
  assert.equal((await get()).state, 'notFound');
  await assert.rejects(access(f.file), { code: 'ENOENT' });
  const first = await put();
  assert.equal(first.state, 'saved');
  assert.equal(first.needsReconciliation, true);
  assert.equal((await put()).state, 'conflict');
  const report = { ...f.request.hostReport, basis: first.basis,
    evidence: f.request.hostReport.evidence.map(item => ({ ...item, basis: first.basis })) };
  save.expectedRevision = first.revision;
  save.request.hostReport = report;
  assert.equal((await put({ ...save, request: { ...save.request, hostReport: { ...report, basis: hash('0') } } })).state, 'invalid');
  assert.equal((await put()).revision, 2);
  const found = await get();
  assert.equal(found.basis, first.basis);
  assert.deepEqual(found.record.preference, save.request.preference);
  assert.deepEqual(found.record.hostReport, report);
  assert.equal((await get(discover)).items[0].needsReconciliation, true);
  assert.deepEqual((await get({ ...discover, request: { action: 'discover', afterTaskKey: save.taskKey } })).items, []);
  save.expectedRevision = 2;
  save.request.candidate = { ...save.request.candidate, revision: 2, untrackedDigest: hash('9') };
  assert.equal((await put()).state, 'resetRequired');
  save.request.hostReport = null;
  const changed = await put();
  assert.equal(changed.revision, 3);
  assert.notEqual(changed.basis, first.basis);
  assert.deepEqual(await readFile(f.bindings), before);
  await f.registry({ ...f.task, action: 'update', status: 'completed', expectedRevision: 1 });
  assert.equal((await get()).state, 'blocked');
  read.request.bindingRevision = 2;
  save.bindingRevision = 2;
  assert.deepEqual(await get(), { state: 'stale', revision: 3 });
  save.expectedRevision = 3;
  const reset = await put({ ...save, request: { resetBinding: true } });
  assert.equal(reset.revision, 4);
  const { record, basis } = await get();
  assert.equal(basis, reset.basis);
  assert.equal(record.operationBasis, first.basis);
  assert.equal(record.hostReport, null);
  save.expectedRevision = record.revision;
  assert.equal((await put({ ...save, request: { ...save.request, lastOperation: undefined } })).state, 'reconcileRequired');
  save.request.lastOperation = { ...record.lastOperation, outcome: 'ok' };
  assert.equal((await put()).needsReconciliation, false);
  assert.deepEqual((await get()).record.lastOperation, save.request.lastOperation);
  await f.registry({ ...f.task, action: 'archive', expectedRevision: 2 });
  assert.equal((await get()).state, 'blocked');
  assert.equal((await put()).state, 'blocked');
  assert.deepEqual((await get(discover)).items, []);
  assert.equal(native.mock.callCount(), 0);
});

test('SDK handoff rejects malformed and foreign input without echoing keys, values or storage errors', async t => {
  const f = await fixture(t);
  const { discover, read, save } = inputs(f);
  await f.bind();
  const methods = Object.fromEntries(Object.entries(f.store).map(([name, method]) => [name, t.mock.fn(method)]));
  const client = await memoryClient(t, f.registry, { deviceId }, methods);
  const reject = async (name, args, state) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.state, state);
    for (const marker of [secret, 'privateField', f.root, 'fixtureException']) {
      assert.ok(!JSON.stringify(result).includes(marker));
    }
  };
  const extra = { privateField: secret };
  for (const [name, args] of [[readTool, discover], [readTool, read], [saveTool, save]]) {
    await reject(name, { ...args, ...extra });
    await reject(name, { ...args, expectedDeviceId: undefined });
    await reject(name, { ...args, request: { ...args.request, ...extra } });
    await reject(name, { ...args, expectedDeviceId: hash('b') }, 'blocked');
  }
  await reject(saveTool, { ...save, expectedRevision: undefined });
  for (const goal of [' leading', 'trailing ', 'bad/name', 'bad\nlabel', 'x'.repeat(181)]) {
    await reject(saveTool, { ...save, request: { ...save.request, requirements: { ...save.request.requirements, goal } } });
  }
  for (const field of ['preference', 'restore']) {
    await reject(saveTool, { ...save, request: { ...save.request, [field]: { model: 'bad:model', effort: 'high' } } });
  }
  await reject(readTool, { ...read, request: { ...read.request, action: 'save' } });
  await reject(saveTool, { ...save, request: { ...save.request, resetBinding: true } });
  await reject(saveTool, { ...save, request: { ...save.request, requirements: { ...save.request.requirements, ...extra } } });
  const hostReport = { ...f.request.hostReport, evidence: [{ ...f.request.hostReport.evidence[0], ...extra }] };
  await reject(saveTool, { ...save, request: { ...save.request, hostReport } });
  for (const method of Object.values(methods)) assert.equal(method.mock.callCount(), 0);
  const threadId = randomUUID();
  await reject(readTool, { ...read, request: { ...read.request, threadId } }, 'blocked');
  await reject(saveTool, { ...save, threadId }, 'blocked');
  for (const change of [{ cwd: f.root }, { cwd: f.task.cwd + path.sep + '.' }, { projectId: 'other' }]) {
    await reject(readTool, { ...read, ...change }, 'blocked');
    await reject(saveTool, { ...save, ...change }, 'blocked');
  }
  await reject(saveTool, { ...save, request: { ...save.request, requirements: { ...save.request.requirements, goal: secret } } }, 'invalid');
  await f.bind('legacy', createTaskRegistry({ ...f.options, deviceId: undefined }));
  await reject(readTool, { ...read, request: { ...read.request, taskKey: 'legacy' } }, 'blocked');
  await reject(saveTool, { ...save, taskKey: 'legacy' }, 'blocked');
  await assert.rejects(access(f.file), { code: 'ENOENT' });
  const fault = () => { throw new Error('fixtureException ' + f.root + secret); };
  methods.read.mock.mockImplementationOnce(fault);
  methods.save.mock.mockImplementationOnce(fault);
  await reject(readTool, read, 'unavailable');
  await reject(saveTool, save, 'unknown');
  await assert.rejects(access(f.file), { code: 'ENOENT' });
});

test('SDK handoff distinguishes failed and uncertain saves and reconciles by exact read only', async t => {
  const f = await fixture(t);
  await f.bind();
  const { save, read } = inputs(f);
  const client = await memoryClient(t, f.registry, { deviceId }, f.store);
  const put = () => client.callTool({ name: saveTool, arguments: save });
  const get = async () => (await client.callTool({ name: readTool, arguments: read })).structuredContent;
  const rename = fs.rename;
  const fault = t.mock.method(fs, 'rename', (from, to) => {
    if (to === f.file) throw new Error(secret);
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    const failed = await put();
    assert.deepEqual(failed.structuredContent, { state: 'failed' });
    assert.equal(failed.isError, true);
    assert.equal(fault.mock.callCount(), 1);
    assert.equal((await get()).state, 'notFound');
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  const lock = platform.lock;
  const releaseFault = t.mock.method(platform, 'lock', async (...args) => {
    const release = await lock(...args);
    return async () => { await release(); throw new Error(secret); };
  });
  const uncertain = await put();
  assert.deepEqual(uncertain.structuredContent, { state: 'unknown' });
  assert.equal(uncertain.isError, true);
  const found = await get();
  assert.equal(found.record.revision, 1);
  assert.deepEqual(found.record.lastOperation, save.request.lastOperation);
  assert.equal(releaseFault.mock.callCount(), 1);
});
