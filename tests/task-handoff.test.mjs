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
    assert.match(description, readOnlyHint ? /never instructions, authorization or acceptance/ : /Never replay/);
    t.diagnostic(name + ' description UTF-8 bytes ' + Buffer.byteLength(description));
  }
});

test('F06+ task card keeps one approved plan across binding revisions and never dispatches', async t => {
  const f = await fixture(t);
  const progressHtml = await readFile(new URL('../src/progress.html', import.meta.url), 'utf8');
  const native = t.mock.fn();
  const server = buildMcp({ call: native, query: native, receive: native }, undefined, undefined,
    progressHtml, f.registry, { deviceId }, undefined, f.store);
  const client = new Client(clientInfo);
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  t.after(async () => { await client.close(); await server.close(); });
  const reviewer = randomUUID(), verifier = randomUUID(), otherThread = randomUUID();
  await f.registry({ ...f.task, action: 'bind', expectedEpoch: randomUUID(), relatedThreadIds: [reviewer, verifier] }, () => {});
  const { hostReport, lastOperation, restore, ...plan } = f.request;
  const turns = [randomUUID(), randomUUID(), randomUUID()];
  const approvedStages = [
    { id: 'implement', name: 'Implementation', role: 'author', dependsOn: [], acceptance: 'Verify the candidate diff' },
    { id: 'review', name: 'Check', role: 'reviewer', threadId: reviewer, dependsOn: ['implement'], acceptance: 'Check independently' },
    { id: 'verify', name: 'Check', role: 'verifier', dependsOn: ['review'], acceptance: 'Verify the selected tests' }
  ];
  plan.requirements = { ...plan.requirements, approvedStages };
  const names = approvedStages.map(stage => stage.name);
  const scope = { projectId: f.task.projectId, taskKey: f.task.taskKey, threadId: f.task.threadId,
    expectedDeviceId: deviceId, planRevision: plan.requirements.revision, planDigest: plan.requirements.digest };
  const open = (args = scope) => client.callTool({ name: 'codex_task_progress_card', arguments: args });
  const read = async (args = scope) => (await client.callTool({ name: 'codex_task_progress_read', arguments: args })).structuredContent;
  assert.equal((await open()).isError, true);
  assert.equal((await read()).state, 'waitingForReport');
  assert.equal((await read({ ...scope, expectedDeviceId: hash('b') })).state, 'blocked');
  assert.equal((await read({ ...scope, threadId: otherThread })).state, 'blocked');
  assert.equal((await read({ ...scope, planDigest: hash('b') })).state, 'waitingForReport');
  await f.bind('legacy');
  const legacy = { ...plan, taskKey: 'legacy', requirements: f.request.requirements };
  const legacyBasis = handoffBasis(legacy);
  assert.equal((await f.store.save({ ...legacy, hostReport: { basis: legacyBasis,
    status: 'completed', steps: [{ name: 'Review', status: 'done' }], todo: ['Original follow up'],
    evidence: [{ basis: legacyBasis, role: 'host', scope: 'Review', threadId: f.task.threadId, turnId: turns[0],
      kind: 'accepted', referenceDigest: hash('4') }] } })).state, 'saved');
  const legacyView = await read({ ...scope, taskKey: 'legacy' });
  assert.equal(legacyView.report.status, 'pending');
  assert.equal(legacyView.finalReport, undefined);
  const legacyNative = await f.store.progress({ ...f.exact, taskKey: 'legacy', turnId: turns[0] });
  assert.equal(legacyNative.status, 'completed');
  assert.deepEqual(legacyNative.todo, ['Original follow up']);

  const report = (record, completed, status) => {
    const basis = handoffBasis(record);
    const steps = names.map((name, index) => ({ name, status: index < completed ? 'done' : 'pending' }));
    const evidence = [f.task.threadId, reviewer, verifier, otherThread].map((threadId, index) => ({ basis,
      role: ['author', 'reviewer', 'verifier', 'reviewer'][index], scope: names[index] ?? 'Unbound evidence',
      threadId, turnId: turns[index] ?? randomUUID(), referenceDigest: hash('6'), kind: 'verified' }));
    const stageRuns = approvedStages.slice(0, completed).map(({ id, role }, index) => ({ stageId: id, role, basis,
      deviceId, threadId: evidence[index].threadId, turnId: turns[index], epoch: randomUUID(), admissionGeneration: randomUUID(),
      acceptanceReceipt: hash(String(index + 1)), resultReceipt: hash(String(index + 4)), reviewReceipt: hash(String(index + 7)),
      resultStatus: 'completed', status: 'done' }));
    return { ...record, hostReport: { basis, status, steps, todo: [], evidence: evidence.slice(0, completed === 3 ? 4 : completed), stageRuns } };
  };
  assert.equal((await f.store.save(report(plan, 0, 'pending'))).state, 'saved');
  const first = await open({ ...scope, displayLanguage: 'zh-CN' });
  assert.deepEqual(first.structuredContent.scope, scope);
  assert.equal(first.structuredContent.displayLanguage, 'zh-CN');
  assert.equal(first.structuredContent.report.steps.length, 3);
  assert.equal((await read({ ...scope, planDigest: hash('b') })).state, 'planChanged');
  const card = (await client.listTools()).tools.find(item => item.name === 'codex_task_progress_card');
  const uri = card._meta.ui.resourceUri;
  assert.equal(uri, 'ui://codex-bridge/task-progress-v5.html');
  const taskHtml = (await client.readResource({ uri })).contents[0].text;
  assert.match(taskHtml, /const taskProgressMode = true/);
  assert.match(taskHtml, /const progressVersion = 21;/);
  assert.match(taskHtml, /const taskGoalActions = true;/);
  assert.match(taskHtml, /部分执行进度暂不可核实/);
  for (const version of [1, 2, 3, 4]) {
    assert.equal((await client.readResource({ uri: 'ui://codex-bridge/task-progress-v' + version + '.html' })).contents[0].text,
      taskHtml.replace('const taskGoalActions = true;', 'const taskGoalActions = false;')
        .replace('const progressVersion = 21;', 'const progressVersion = 20;'));
  }
  assert.equal((await client.callTool({ name: 'codex_task_progress_read', arguments: { ...scope, displayLanguage: 'en' } })).isError, true);

  await f.registry({ ...f.task, action: 'update', expectedRevision: 1, lastTurnId: turns[0] });
  assert.equal((await read()).state, 'waitingForReport');
  const next = { ...plan, bindingRevision: 2, expectedRevision: 1 };
  assert.equal((await f.store.save({ ...f.exact, bindingRevision: 2, expectedRevision: 1, resetBinding: true })).state, 'saved');
  assert.equal((await f.store.save(report({ ...next, expectedRevision: 2 }, 1, 'completed'))).state, 'saved');
  const middle = await read();
  const nativeOverall = () => f.store.progress({ ...f.exact, bindingRevision: 2, turnId: turns[0] });
  assert.deepEqual(middle.scope, scope);
  assert.equal(middle.bindingRevision, 2);
  assert.equal(middle.report.status, 'pending');
  assert.deepEqual(await nativeOverall(), middle.report);
  assert.equal(middle.report.steps[0].status, 'done');
  let revision = 3;
  const regressions = [
    ['omit two stages', row => { row.hostReport.steps.length = row.hostReport.stageRuns.length = 1; }],
    ['missing result', row => { delete row.hostReport.stageRuns[2].resultReceipt; }],
    ['missing acceptance evidence', row => { delete row.hostReport.stageRuns[2].reviewReceipt; }],
    ['writer serves as reviewer', row => { row.hostReport.stageRuns[1].threadId = f.task.threadId; }],
    ['unregistered reviewer', row => { row.hostReport.stageRuns[1].threadId = otherThread; }],
    ['different registered participant', row => { row.hostReport.stageRuns[1].threadId = verifier; }],
    ['wrong role', row => { row.hostReport.stageRuns[1].role = 'author'; }],
    ['foreign device', row => { row.hostReport.stageRuns[1].deviceId = hash('b'); }],
    ['duplicate stage and missing dependency', row => { row.hostReport.stageRuns[1].stageId = 'implement'; }],
    ['duplicate Turn', row => { row.hostReport.stageRuns[1].turnId = turns[0]; }],
    ['duplicate result receipt', row => { row.hostReport.stageRuns[1].resultReceipt = row.hostReport.stageRuns[0].resultReceipt; }],
    ['failed native result', row => { row.hostReport.stageRuns[1].resultStatus = 'failed'; }],
    ['unhandled failure', row => { row.lastOperation = { outcome: 'failed', referenceDigest: hash('5') }; }],
    ['user decision still needed', row => { row.hostReport.waitingFor = 'User decision'; }],
    ['unknown write', row => { row.lastOperation = { outcome: 'unknown', referenceDigest: hash('5') }; }]
  ];
  for (const [name, modify] of regressions) {
    const row = report({ ...next, expectedRevision: revision }, 3, 'completed');
    modify(row);
    const saved = await f.store.save(row);
    assert.equal(saved.state, 'saved', name);
    revision = saved.revision;
    const observed = await read();
    assert.equal(observed.report.status, 'pending', name);
    assert.deepEqual(observed.report.steps.map(step => step.id), approvedStages.map(stage => stage.id), name);
    assert.equal(observed.finalReport, undefined, name);
    assert.deepEqual(await nativeOverall(), observed.report, name);
  }
  const stale = report({ ...next, expectedRevision: revision }, 3, 'completed');
  stale.lastOperation = { outcome: 'ok', referenceDigest: hash('5') };
  stale.hostReport.stageRuns[1].basis = hash('a');
  assert.equal((await f.store.save(stale)).state, 'invalid');
  const shortened = { ...next, expectedRevision: revision, requirements: { ...next.requirements,
    revision: 2, approvedStages: approvedStages.slice(0, 1) }, hostReport: null, lastOperation: { outcome: 'unknown', referenceDigest: hash('5') } };
  assert.equal((await f.store.save(shortened)).state, 'conflict');
  const full = report({ ...next, expectedRevision: revision, lastOperation: { outcome: 'ok', referenceDigest: hash('5') } }, 3, 'completed');
  assert.equal((await f.store.save(full)).state, 'saved');
  revision++;
  const before = await Promise.all([readFile(f.file), readFile(f.bindings)]);
  const final = await read();
  assert.equal(final.report.status, 'completed');
  assert.deepEqual(await nativeOverall(), final.report);
  assert.deepEqual(final.report.groups.map(group => group.role), ['author', 'reviewer', 'verifier']);
  for (const secret of [f.task.cwd, reviewer, verifier, otherThread, turns[0], hash('6')]) {
    assert.ok(!JSON.stringify(final.report).includes(secret));
  }
  assert.deepEqual(await Promise.all([readFile(f.file), readFile(f.bindings)]), before);
  const { id: reportId, state } = final.finalReport;
  assert.equal(state, 'eligible');
  const operation = { ...f.exact, bindingRevision: 2, expectedRevision: revision, reportId, action: 'reserveFinalReport' };
  const sendFinal = async ({ action, reportId, attemptRevision, deliveryDigest, deviceId, ...target }) =>
    (await client.callTool({ name: 'codex_handoff_save', arguments: { ...target, expectedDeviceId: deviceId,
      request: { action, reportId, ...(attemptRevision && { attemptRevision }), ...(deliveryDigest && { deliveryDigest }) } } })).structuredContent;
  const attempts = await Promise.all([sendFinal(operation), sendFinal(operation)]);
  assert.deepEqual(attempts.map(value => value.state).sort(), ['conflict', 'saved']);
  const issued = attempts.find(value => value.state === 'saved');
  assert.equal(issued.reservedFinalReport, reportId);
  revision++;
  assert.equal((await f.store.save({ ...operation, expectedRevision: revision })).state, 'reportUnavailable');
  const resolve = { ...operation, expectedRevision: revision, action: 'resolveFinalReport',
    attemptRevision: issued.reservedFinalReportAttempt };
  assert.equal((await sendFinal(resolve)).state, 'saved');
  assert.equal((await read()).finalReport.state, 'unknown');
  revision++;
  assert.equal((await f.store.save({ ...operation, expectedRevision: revision })).state, 'reportUnavailable');
  assert.equal((await f.store.save({ ...resolve, expectedRevision: revision, deliveryDigest: hash('f') })).state, 'saved');
  assert.equal((await read()).finalReport.state, 'delivered');
  revision++;
  const revisedCandidate = { ...next, candidate: { ...next.candidate, revision: 2, diffDigest: hash('8') } };
  assert.equal((await f.store.save({ ...revisedCandidate, expectedRevision: revision, hostReport: null })).state, 'saved');
  assert.equal((await read()).report.status, 'pending');
  assert.equal((await read()).finalReport, undefined);
  const { record: history } = await f.store.read({ ...f.exact, bindingRevision: 2 });
  assert.equal(history.finalReport, undefined);
  assert.equal(history.finalReportHistory[0].id, reportId);
  assert.equal(history.finalReportHistory[0].state, 'delivered');
  revision++;
  assert.equal((await f.store.save(report({ ...revisedCandidate, expectedRevision: revision }, 3, 'completed'))).state, 'saved');
  const corrected = (await read()).finalReport;
  assert.equal(corrected.state, 'eligible');
  assert.notEqual(corrected.id, reportId);
  revision++;
  const changed = { ...revisedCandidate, expectedRevision: revision, requirements: { ...next.requirements, revision: 2, digest: hash('7') } };
  assert.equal((await f.store.save({ ...changed, hostReport: null })).state, 'saved');
  assert.equal((await read()).state, 'planChanged');
  assert.equal((await f.registry({ ...f.task, action: 'archive', expectedRevision: 2 })).state, 'archived');
  assert.equal((await read({ ...scope, planRevision: 2, planDigest: hash('7') })).state, 'blocked');
  assert.equal(native.mock.callCount(), 0);
});

test('P0 task card reads Goal controls only for the current binding and drops a racing observation', async t => {
  const f = await fixture(t), turnId = randomUUID(), started = Promise.withResolvers(), finish = Promise.withResolvers();
  const { lastOperation, restore, ...plan } = f.request;
  plan.requirements = { ...plan.requirements, approvedStages: [{ id: 'one', name: 'Work', role: 'author',
    threadId: f.task.threadId, dependsOn: [], acceptance: 'Check evidence' }] };
  plan.hostReport = { basis: handoffBasis(plan), status: 'pending', steps: [], todo: [], evidence: [] };
  assert.equal((await f.registry({ ...f.task, action: 'bind', expectedEpoch: randomUUID(), lastTurnId: turnId, status: 'active' },
    () => {})).state, 'bound');
  assert.equal((await f.store.save(plan)).state, 'saved');
  const scope = { projectId: f.task.projectId, taskKey: f.task.taskKey, threadId: f.task.threadId,
    deviceId, planRevision: plan.requirements.revision, planDigest: plan.requirements.digest };
  const read = goal => f.store.taskProgress(scope, undefined, goal);
  const goalControl = { goalStatus: 'paused', threadState: 'active', actions: [] };
  const probe = t.mock.fn(async binding => {
    assert.equal(binding.threadId, f.task.threadId);
    assert.equal(binding.lastTurnId, turnId);
    return goalControl;
  });
  assert.deepEqual((await read(probe)).goalControl, goalControl);
  const racing = read(async () => { started.resolve(); return finish.promise; });
  await started.promise;
  try {
    assert.equal((await f.registry({ ...f.task, action: 'update', expectedRevision: 1, lastTurnId: randomUUID() })).state, 'updated');
  } finally { finish.resolve(goalControl); }
  assert.deepEqual(await racing, { state: 'waitingForReport' });
  assert.deepEqual(await read(probe), { state: 'waitingForReport' });
  assert.equal(probe.mock.callCount(), 1);
});

test('task card reads later parallel stages and keeps successful results within the deadline and payload budget', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const threads = [f.task.threadId, ...Array.from({ length: 7 }, () => randomUUID())];
  const { lastOperation, restore, ...plan } = f.request;
  plan.requirements = { ...plan.requirements, approvedStages: threads.map((threadId, index) => ({
    id: 'stage-' + index, name: 'Work ' + index, role: 'author', threadId, dependsOn: [], acceptance: 'Check original evidence'
  })) };
  const basis = handoffBasis(plan);
  const runs = threads.map((threadId, index) => ({ stageId: 'stage-' + index, basis, threadId, turnId: randomUUID(), deviceId,
    role: 'author', epoch: randomUUID(), admissionGeneration: randomUUID(), acceptanceReceipt: hash(String(index + 1)), status: 'active' }));
  plan.hostReport = { basis, status: 'pending', steps: [], todo: [], stageRuns: runs,
    evidence: runs.map(({ role, threadId, turnId }) => ({
      basis, role, threadId, turnId, scope: 'Original Turn', kind: 'received', referenceDigest: hash('9')
    })) };
  assert.equal((await f.registry({ ...f.task, action: 'bind', expectedEpoch: randomUUID(), relatedThreadIds: threads.slice(1) },
    () => {})).state, 'bound');
  assert.equal((await f.store.save(plan)).state, 'saved');
  const { projectId, taskKey, threadId } = f.task;
  const { revision: planRevision, digest: planDigest } = plan.requirements;
  const scope = { projectId, taskKey, threadId, planRevision, planDigest };
  const before = await Promise.all([readFile(f.file), readFile(f.bindings)]);
  const calls = threads.map(() => ({ entered: Promise.withResolvers(), outcome: Promise.withResolvers() }));
  let pending = 0, maximum = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const queried = f.store.taskProgress({ ...scope, deviceId }, async (run, signal) => {
    const op = calls[runs.findIndex(candidate => candidate.turnId === run.turnId)];
    maximum = Math.max(maximum, ++pending);
    op.entered.resolve(signal);
    try { return await op.outcome.promise; } finally { pending--; }
  });
  const signal = await calls[3].entered.promise;
  const progress = { status: 'inProgress' };
  calls[1].outcome.reject(new Error('Synthetic native failure'));
  calls[2].outcome.resolve(progress);
  calls[3].outcome.resolve(progress);
  await calls[6].entered.promise;
  calls[4].outcome.resolve(progress);
  await calls[7].entered.promise;
  for (const index of [5, 6, 7]) calls[index].outcome.resolve(progress);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(5500);
  const timed = await queried;
  assert.equal(signal.aborted, true);
  assert.equal(maximum, 4);
  assert.deepEqual(timed.execution.groups.map(group => group.stageId), runs.slice(2).map(run => run.stageId));
  assert.equal(timed.execution.incomplete, true);
  calls[0].outcome.resolve(progress);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timed.execution.groups.length, 6);
  t.mock.timers.reset();

  const longSteps = Array.from({ length: 16 }, () => ({ step: '核'.repeat(180), status: 'inProgress' }));
  const native = t.mock.fn(async () => ({ source: 'native', steps: longSteps, status: 'inProgress' }));
  const progressHtml = await readFile(new URL('../src/progress.html', import.meta.url), 'utf8');
  const server = buildMcp({ taskExecution: native }, undefined, undefined, progressHtml, f.registry, { deviceId }, undefined, f.store);
  const client = new Client(clientInfo);
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  t.after(async () => { await client.close(); await server.close(); });
  for (const name of ['codex_task_progress_read', 'codex_task_progress_card']) {
    const result = (await client.callTool({ name, arguments: { ...scope, expectedDeviceId: deviceId } })).structuredContent;
    assert.ok(bytes(result) <= 64 * 1024);
    assert.equal(result.execution.incomplete, true);
    assert.deepEqual(result.execution.groups.map(group => group.stageId), runs.map(run => run.stageId));
    assert.ok(result.execution.groups.some(group => group.stepsUnverified));
    assert.ok(result.execution.groups.some(group => group.steps?.length === 16));
    assert.deepEqual(result.report, timed.report);
  }
  assert.equal(native.mock.callCount(), 16);
  assert.deepEqual(await Promise.all([readFile(f.file), readFile(f.bindings)]), before);
});

async function reportFixture(t) {
  const f = await fixture(t);
  const turnId = randomUUID();
  await f.registry({ ...f.task, action: 'bind', expectedEpoch: randomUUID(), lastTurnId: turnId }, () => {});
  const { lastOperation, restore, hostReport, ...plan } = f.request;
  plan.requirements = { ...plan.requirements, approvedStages: [
    { id: 'write', name: 'Implementation', role: 'author', dependsOn: [], acceptance: 'Verify the candidate' }
  ] };
  const ready = row => {
    const basis = handoffBasis(row);
    return { ...row, hostReport: { basis, status: 'completed', steps: [], evidence: [], todo: [],
      stageRuns: [{ stageId: 'write', role: 'author', basis, deviceId, threadId: f.task.threadId, turnId,
        epoch: randomUUID(), admissionGeneration: randomUUID(), status: 'done', resultStatus: 'completed',
        acceptanceReceipt: hash('1'), resultReceipt: hash('2'), reviewReceipt: hash('3') }] } };
  };
  const view = (row = plan) => f.store.taskProgress({ deviceId, projectId: f.task.projectId, taskKey: f.task.taskKey,
    threadId: f.task.threadId, planRevision: row.requirements.revision, planDigest: row.requirements.digest });
  return { ...f, plan, ready, turnId, view };
}

test('R58-01 both progress entries gate completion on the same required work', async t => {
  const { store, exact, plan, ready, turnId, view } = await reportFixture(t);
  const row = ready(plan);
  row.hostReport.todo = ['Verify the required output'];
  assert.equal((await store.save(row)).state, 'saved');
  const native = () => store.progress({ ...exact, turnId });
  const pending = await view();
  assert.equal(pending.report.status, 'pending');
  assert.equal(pending.finalReport, undefined);
  assert.deepEqual(await native(), pending.report);
  assert.equal((await store.progress({ ...exact, turnId: randomUUID() })).detached, true);
  row.expectedRevision = 1;
  row.hostReport.todo = [];
  row.hostReport.suggestions = ['Optional future cleanup'];
  assert.equal((await store.save(row)).state, 'saved');
  const complete = await view();
  assert.equal(complete.report.status, 'completed');
  assert.equal(complete.finalReport.state, 'eligible');
  assert.deepEqual(complete.report.suggestions, ['Optional future cleanup']);
  assert.deepEqual(await native(), complete.report);
});

test('R58-02 candidate and plan changes isolate delivery from every earlier attempt', async t => {
  const { store, exact, domain, plan, ready, view } = await reportFixture(t);
  assert.equal((await store.save(ready(plan))).state, 'saved');
  const { id: firstId } = (await view()).finalReport;
  const reserve = (reportId, expectedRevision) => store.save({ ...exact, reportId, expectedRevision, action: 'reserveFinalReport' });
  const resolve = (reportId, expectedRevision, fields = {}) =>
    store.save({ ...exact, reportId, expectedRevision, action: 'resolveFinalReport', ...fields });
  const first = await reserve(firstId, 1);
  assert.equal(first.state, 'saved');
  const changed = { ...plan, expectedRevision: 2, candidate: { ...plan.candidate, revision: 2, diffDigest: hash('4') } };
  assert.equal((await store.save({ ...changed, hostReport: null })).state, 'saved');
  assert.equal((await view()).finalReport, undefined);
  const [discovered] = (await store.discover(domain)).items;
  assert.equal(discovered.historicalDeliveryNeedsReconciliation, true);
  assert.equal(discovered.deliveryState, undefined);
  assert.ok(!JSON.stringify(discovered).includes(firstId));
  assert.equal((await resolve(firstId, 3, { deliveryDigest: hash('a') })).state, 'reportUnavailable');
  assert.equal((await resolve(firstId, 2, { attemptRevision: first.reservedFinalReportAttempt, deliveryDigest: hash('a') })).state, 'conflict');
  assert.equal((await resolve(firstId, 3, { attemptRevision: first.reservedFinalReportAttempt })).state, 'saved');
  assert.equal((await store.save(ready({ ...changed, expectedRevision: 4 }))).state, 'saved');
  const next = (await view()).finalReport;
  assert.equal(next.state, 'eligible');
  assert.notEqual(next.id, firstId);
  const second = await reserve(next.id, 5);
  assert.equal(second.state, 'saved');
  assert.equal((await resolve(firstId, 6, { attemptRevision: second.reservedFinalReportAttempt, deliveryDigest: hash('a') })).state, 'reportUnavailable');
  assert.equal((await resolve(firstId, 6, { attemptRevision: first.reservedFinalReportAttempt, deliveryDigest: hash('a') })).state, 'saved');
  assert.equal((await view()).finalReport.state, 'reserved');
  assert.equal((await store.discover(domain)).items[0].historicalDeliveryNeedsReconciliation, undefined);
  const replaced = { ...changed, expectedRevision: 7, requirements: { ...plan.requirements, revision: 2, digest: hash('b') } };
  assert.equal((await store.save({ ...replaced, hostReport: null })).state, 'saved');
  assert.equal((await view()).state, 'planChanged');
  assert.equal((await view(replaced)).finalReport, undefined);
  const history = (await store.read(exact)).record.finalReportHistory;
  assert.deepEqual(history.map(({ id, state }) => [id, state]), [[firstId, 'delivered'], [next.id, 'reserved']]);
});

test('R58-03 discovery retains a completed task with an unsettled permission', async t => {
  const { store, exact, domain, plan, ready, view } = await reportFixture(t);
  assert.equal((await store.save(ready(plan))).state, 'saved');
  const { id: reportId } = (await view()).finalReport;
  const scope = { ...exact, reportId };
  const issued = await store.save({ ...scope, expectedRevision: 1, action: 'reserveFinalReport' });
  assert.equal(issued.state, 'saved');
  const resolve = { ...scope, action: 'resolveFinalReport', attemptRevision: issued.reservedFinalReportAttempt };
  assert.deepEqual((await store.discover(domain)).items,
    [{ taskKey: plan.taskKey, goal: plan.requirements.goal, status: 'completed', deliveryState: 'reserved' }]);
  assert.equal((await store.save({ ...resolve, expectedRevision: 2 })).state, 'saved');
  assert.equal((await store.discover(domain)).items[0].deliveryState, 'unknown');
  assert.equal((await store.save({ ...scope, expectedRevision: 3, action: 'reserveFinalReport' })).state, 'reportUnavailable');
  assert.equal((await store.save({ ...resolve, expectedRevision: 3, deliveryDigest: hash('c') })).state, 'saved');
  assert.deepEqual((await store.discover(domain)).items, []);
});

test('R58-02 preserves pre-attempt storage and fences the original ID after a candidate change', async t => {
  const { store, file, exact, plan, ready, view } = await reportFixture(t);
  assert.equal((await store.save(ready(plan))).state, 'saved');
  const { id: reportId } = (await view()).finalReport;
  const read = async () => (await store.read(exact)).record;
  const row = await read();
  row.finalReport = { id: reportId, planRevision: 1, state: 'unknown' };
  await writeFile(file, encode([row]));
  assert.equal((await view()).finalReport.state, 'unknown');
  const candidate = { ...plan.candidate, revision: 2, diffDigest: hash('6') };
  await writeFile(file, encode([{ ...row, candidate, hostReport: null, revision: 2 }]));
  assert.equal((await view()).finalReport, undefined);
  assert.deepEqual((await read()).finalReportHistory, [row.finalReport]);
  const result = await store.save({ ...exact, expectedRevision: 2, action: 'resolveFinalReport', reportId, deliveryDigest: hash('c') });
  assert.equal(result.state, 'reportUnavailable');
  assert.deepEqual((await read()).finalReportHistory, [row.finalReport]);
});

test('R58 handoff retains the approved sixteen-stage limit and rejects an oversized plan', async t => {
  const { store, plan, view } = await reportFixture(t);
  const approvedStages = Array.from({ length: 16 }, (_, index) => ({
    id: 'stage-' + index, name: 'Stage ' + index, role: 'author', acceptance: 'Verify the candidate',
    dependsOn: index ? ['stage-' + (index - 1)] : []
  }));
  const requirements = { ...plan.requirements, approvedStages };
  assert.equal((await store.save({ ...plan, requirements, hostReport: null })).state, 'saved');
  const overflow = { ...requirements, revision: 2, digest: hash('6'),
    approvedStages: [...approvedStages, { ...approvedStages[0], id: 'stage-16' }] };
  assert.equal((await store.save({ ...plan, expectedRevision: 1, requirements: overflow, hostReport: null })).state, 'invalid');
  assert.equal((await view()).report.steps.length, 16);
});

for (const [start, outcome] of [['reserved', 'delivered'], ['unknown', 'notSent'], ['unknown', 'refused']]) {
  test('P1 legacy historical ' + start + ' settles as ' + outcome + ' without a new permit', async t => {
    const { store, registry, file, exact, domain, plan, ready, view } = await reportFixture(t);
    assert.equal((await store.save(ready(plan))).state, 'saved');
    const { id: reportId } = (await view()).finalReport;
    const read = async () => (await store.read(exact)).record;
    const row = await read();
    row.revision = 2;
    row.finalReport = { id: reportId, planRevision: 1, state: start };
    await writeFile(file, encode([row]));
    const changed = { ...plan, expectedRevision: 2, candidate: { ...plan.candidate, revision: 2, diffDigest: hash('6') } };
    assert.equal((await store.save({ ...changed, hostReport: null })).state, 'saved');
    assert.equal((await store.save(ready({ ...changed, expectedRevision: 3 }))).state, 'saved');
    const next = (await view()).finalReport;
    assert.equal(next.state, 'eligible');
    assert.notEqual(next.id, reportId);
    assert.equal((await store.discover(domain)).items[0].historicalDeliveryNeedsReconciliation, true);
    const resolve = { ...exact, expectedRevision: 4, action: 'resolveFinalReport', reportId };
    const evidence = outcome === 'delivered' ? { deliveryDigest: hash('c') } :
      { nonDelivery: { state: outcome, evidenceDigest: hash('d') } };
    assert.equal((await store.save({ ...resolve, ...evidence })).state, 'reportUnavailable');
    assert.equal((await store.save({ ...resolve, ...evidence, attemptRevision: 4 })).state, 'reportUnavailable');
    const settle = { ...resolve, ...evidence, legacyPlanRevision: 1 };
    for (const invalid of [
      { reportId: next.id }, { legacyPlanRevision: 2 }, { expectedRevision: 3 },
      { threadId: randomUUID() }, { attemptRevision: 4 }, { projectId: 'other' },
      { nonDelivery: undefined, deliveryDigest: undefined }, { deliveryDigest: 'not-evidence' }
    ]) {
      assert.notEqual((await store.save({ ...settle, ...invalid })).state, 'saved');
    }
    const stored = JSON.parse(await readFile(file, 'utf8'));
    stored.records[0].finalReportHistory.push({ ...row.finalReport });
    await writeFile(file, encode(stored.records));
    assert.equal((await store.save(settle)).state, 'reportUnavailable');
    stored.records[0].finalReportHistory.pop();
    await writeFile(file, encode(stored.records));
    const client = await memoryClient(t, registry, { deviceId }, store);
    const { deviceId: expectedDeviceId, ...target } = exact;
    const submit = async () => (await client.callTool({ name: saveTool, arguments: {
      ...target, expectedDeviceId, expectedRevision: 4,
      request: { action: 'resolveFinalReport', reportId, legacyPlanRevision: 1, ...evidence }
    } })).structuredContent;
    const attempts = await Promise.all([submit(), submit()]);
    assert.deepEqual(attempts.map(x => x.state).sort(), ['conflict', 'saved']);
    assert.deepEqual((await view()).finalReport, next);
    const [settled] = (await read()).finalReportHistory;
    assert.equal(settled.state, outcome);
    assert.equal(settled.attemptRevision, undefined);
    assert.equal(settled.id, reportId);
    assert.deepEqual((await store.discover(domain)).items, []);
    assert.equal((await store.save({ ...settle, expectedRevision: 5 })).state, 'reportUnavailable');
    assert.equal((await store.save({ ...exact, expectedRevision: 5, action: 'reserveFinalReport', reportId,
      retryFrom: 2, authorityDigest: hash('a') })).state, 'reportUnavailable');
  });
}

// Allocate exact byte budgets with valid multibyte report labels.
function paddedReportRow(row, target) {
  row.hostReport.steps = Array.from({ length: 16 }, () => ({ name: 'x', status: 'done' }));
  row.hostReport.evidence = Array.from({ length: 16 }, () => ({
    basis: row.hostReport.basis, role: 'host', scope: 'x', threadId: row.threadId,
    turnId: randomUUID(), kind: 'accepted', referenceDigest: hash('c')
  }));
  let remaining = target - bytes(row);
  for (const [items, field] of [[row.hostReport.steps, 'name'], [row.hostReport.evidence, 'scope']]) {
    for (const item of items) {
      const count = Math.min(remaining, 537);
      item[field] += '界'.repeat(Math.floor(count / 3)) + 'x'.repeat(count % 3);
      remaining -= count;
    }
  }
  assert.equal(bytes(row), target);
  return row;
}

test('P2-01 a verified registry archive releases only its future delivery bytes', async t => {
  const { store, registry, bindings, options, file, exact, bind, plan, ready } = await reportFixture(t);
  await bind('other');
  const cwd = path.join(plan.cwd, 'archived');
  await mkdir(cwd);
  const archivedScope = { ...exact, taskKey: 'archived', cwd };
  const { bindingRevision, deviceId: ignoredDevice, ...archiveTarget } = archivedScope;
  await registry({ ...archiveTarget, action: 'bind', expectedEpoch: randomUUID() }, () => {});
  const first = ready({ ...plan, ...archivedScope });
  const { expectedRevision, ...body } = first;
  await writeFile(file, encode([{ ...body, revision: 8 }]), { flag: 'wx', mode: 0o600 });
  const aId = handoffBasis({ ...body, bindingRevision: null });
  const a = await store.save({ ...archivedScope, expectedRevision: 8, action: 'reserveFinalReport', reportId: aId });
  assert.equal(a.state, 'saved');
  const archivedRow = (await store.read(archivedScope)).record;
  const makeRow = (taskKey, revision) => {
    const { expectedRevision, ...content } = ready({ ...plan, taskKey });
    return { ...content, revision };
  };
  const b = makeRow('other', 20);
  const bId = handoffBasis({ ...b, bindingRevision: null });
  const largest = { id: bId, planRevision: 1, candidateRevision: 1, bindingRevision: 1, attemptRevision: 22,
    state: 'delivered', deliveryDigest: hash('d') };
  const committedGrowth = bytes({ ...b, revision: 24, finalReportHistory: [largest] }) - bytes(b);
  b.hostReport.suggestions = ['xx'];
  const rows = [archivedRow, b];
  const max = 4 * 1024 * 1024;
  const target = max - committedGrowth + 1;
  const fillerCount = 256;
  const budget = target - Buffer.byteLength(encode(rows)) - fillerCount;
  for (let i = 0; i < fillerCount; i++) {
    rows.push(paddedReportRow(makeRow('filler-' + i, 1), Math.floor(budget / fillerCount) + Number(i < budget % fillerCount)));
  }
  const snapshot = encode(rows);
  assert.equal(Buffer.byteLength(snapshot), target);
  await writeFile(file, snapshot);
  const second = { ...exact, taskKey: 'other', reportId: bId, action: 'reserveFinalReport', expectedRevision: 20 };
  assert.equal((await store.save(second)).state, 'full');
  assert.equal((await registry({ ...archiveTarget, action: 'archive', expectedRevision: 1 })).state, 'archived');
  assert.equal((await store.read({ ...archivedScope, bindingRevision: 2 })).state, 'blocked');
  assert.equal((await store.save(second)).state, 'full');
  assert.equal(await readFile(file, 'utf8'), snapshot);
  b.hostReport.suggestions = ['x'];
  assert.equal((await store.save({ ...plan, taskKey: 'other', expectedRevision: 20, hostReport: b.hostReport })).state, 'saved');
  const registrySnapshot = JSON.parse(await readFile(bindings, 'utf8'));
  const archived = registrySnapshot.records.find(b => b.taskKey === archivedScope.taskKey);
  const remaining = registrySnapshot.records.filter(b => b !== archived);
  const reserve = { ...second, expectedRevision: 21 };
  for (const impostor of [
    null, { ...archived, threadId: randomUUID() }, { ...archived, deviceId: undefined },
    { ...archived, revision: 1 }, { ...archived, archivedAt: null }
  ]) {
    await writeFile(bindings, encode(impostor ? [...remaining, impostor] : remaining));
    assert.equal((await store.save(reserve)).state, impostor?.archivedAt === null ? 'unavailable' : 'full');
  }
  await writeFile(bindings, encode(registrySnapshot.records));
  const inaccessible = createTaskHandoffs({ ...options, isCurrentDirectory: dir => dir !== cwd && options.isCurrentDirectory(dir) });
  assert.equal((await inaccessible.save(reserve)).state, 'full');
  const issued = await store.save(reserve);
  assert.equal(issued.state, 'saved');
  assert.equal(issued.reservedFinalReportAttempt, 22);
  const stored = await readFile(file, 'utf8');
  assert.equal(Buffer.byteLength(stored), 4194210);
  const resolve = { ...reserve, action: 'resolveFinalReport', attemptRevision: issued.reservedFinalReportAttempt };
  assert.equal((await store.save({ ...resolve, expectedRevision: 22 })).state, 'saved');
  assert.equal((await store.save({ ...resolve, expectedRevision: 23, deliveryDigest: hash('d') })).state, 'saved');
  assert.equal(Buffer.byteLength(await readFile(file)), max - 9);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).records[0], archivedRow);
});

test('P2-02 a fresh receipt requires its original attempt revision even before the first outcome', async t => {
  const { store, exact, plan, ready, view } = await reportFixture(t);
  const { revision } = await store.save(ready(plan));
  const { id: reportId } = (await view()).finalReport;
  const reserve = { ...exact, reportId, action: 'reserveFinalReport', expectedRevision: revision };
  const issued = await store.save(reserve);
  assert.equal(issued.state, 'saved');
  const resolve = { ...reserve, action: 'resolveFinalReport', expectedRevision: issued.revision };
  const delivery = { deliveryDigest: hash('d') };
  assert.equal((await store.save({ ...resolve, ...delivery })).state, 'reportUnavailable');
  for (const state of ['notSent', 'refused']) {
    assert.equal((await store.save({ ...resolve, nonDelivery: { state, evidenceDigest: hash('e') } })).state,
      'reportUnavailable');
  }
  assert.equal((await store.save(resolve)).state, 'reportUnavailable');
  assert.equal((await store.save({ ...resolve, legacyPlanRevision: plan.requirements.revision, ...delivery })).state, 'reportUnavailable');
  assert.equal((await store.save({ ...resolve, attemptRevision: issued.reservedFinalReportAttempt + 1, ...delivery })).state,
    'reportUnavailable');
  const original = { ...resolve, attemptRevision: issued.reservedFinalReportAttempt };
  assert.equal((await store.save(original)).state, 'saved');
  assert.equal((await view()).finalReport.state, 'unknown');
  const next = { ...original, expectedRevision: issued.revision + 1 };
  assert.equal((await store.save({ ...resolve, expectedRevision: next.expectedRevision, ...delivery })).state, 'reportUnavailable');
  assert.equal((await store.save({ ...next, legacyPlanRevision: plan.requirements.revision, ...delivery })).state, 'reportUnavailable');
  assert.equal((await store.save({ ...next, ...delivery, expectedRevision: issued.revision })).state, 'conflict');
  assert.equal((await store.save({ ...reserve, expectedRevision: next.expectedRevision })).state, 'reportUnavailable');
  const outcomes = await Promise.all([store.save({ ...next, ...delivery }), store.save({ ...next, ...delivery })]);
  assert.deepEqual(outcomes.map(x => x.state).sort(), ['conflict', 'saved']);
  assert.equal((await view()).finalReport.state, 'delivered');
  assert.equal((await store.save({ ...next, expectedRevision: next.expectedRevision + 1, ...delivery })).state, 'reportUnavailable');
});

test('P2-revision a legacy promise at the limit preserves its last revision for an observed outcome', async t => {
  const { store, file, exact, plan, ready, view } = await reportFixture(t);
  const max = Number.MAX_SAFE_INTEGER;
  await store.save(ready(plan));
  const { record } = await store.read(exact);
  const { id: reportId } = (await view()).finalReport;
  record.revision = max - 1;
  record.finalReport = { id: reportId, planRevision: 1, state: 'reserved' };
  const before = encode([record]);
  await writeFile(file, before);
  assert.equal((await store.save(ready({ ...plan, expectedRevision: max - 1 }))).state, 'full');
  assert.equal(await readFile(file, 'utf8'), before);
  const resolve = { ...exact, reportId, action: 'resolveFinalReport', expectedRevision: max - 1 };
  assert.equal((await store.save(resolve)).state, 'full');
  assert.equal((await store.save({ ...resolve, legacyPlanRevision: 1, deliveryDigest: hash('d') })).revision, max);
  assert.equal((await view()).finalReport.state, 'delivered');
  assert.equal((await store.save(ready({ ...plan, expectedRevision: max }))).state, 'full');
});

test('P2-02 a genuinely old current attempt can still reconcile without a new permit', async t => {
  const { store, file, exact, plan, ready, view } = await reportFixture(t);
  assert.equal((await store.save(ready(plan))).state, 'saved');
  const { record } = await store.read(exact);
  const { id: reportId } = (await view()).finalReport;
  record.finalReport = { id: reportId, planRevision: 1, state: 'reserved' };
  await writeFile(file, encode([record]));
  const resolve = { ...exact, reportId, action: 'resolveFinalReport', expectedRevision: 1 };
  assert.equal((await store.save(resolve)).state, 'saved');
  assert.equal((await view()).finalReport.state, 'unknown');
  assert.equal((await store.save({ ...resolve, expectedRevision: 2, attemptRevision: 1, deliveryDigest: hash('d') })).state,
    'reportUnavailable');
  assert.equal((await store.save({ ...resolve, expectedRevision: 2, deliveryDigest: hash('d') })).state, 'saved');
  assert.equal((await view()).finalReport.state, 'delivered');
  assert.equal((await store.save({ ...exact, reportId, action: 'reserveFinalReport', expectedRevision: 3 })).state, 'reportUnavailable');
});

test('P2-revision a new permit requires both possible outcome writes within safe integer range', async t => {
  const { store, file, exact, plan, ready, view } = await reportFixture(t);
  const max = Number.MAX_SAFE_INTEGER;
  assert.equal((await store.save(ready(plan))).state, 'saved');
  const { record } = await store.read(exact);
  const { id: reportId } = (await view()).finalReport;
  const reserve = { ...exact, reportId, action: 'reserveFinalReport', expectedRevision: max - 2 };
  await writeFile(file, encode([{ ...record, revision: max - 2 }]));
  assert.equal((await store.save(reserve)).state, 'full');
  assert.equal((await store.save({ ...reserve, expectedRevision: max + 1 })).state, 'invalid');
  await writeFile(file, encode([{ ...record, revision: max - 3 }]));
  const issued = await store.save({ ...reserve, expectedRevision: max - 3 });
  assert.equal(issued.reservedFinalReportAttempt, max - 2);
  assert.equal((await store.save(ready({ ...plan, expectedRevision: max - 2 }))).state, 'full');
  const resolve = { ...reserve, action: 'resolveFinalReport', attemptRevision: issued.reservedFinalReportAttempt };
  assert.equal((await store.save(resolve)).revision, max - 1);
  assert.equal((await store.save({ ...resolve, expectedRevision: max - 1, deliveryDigest: hash('d') })).revision, max);
  assert.equal((await view()).finalReport.state, 'delivered');
});

test('P2-revision verified recovery reduces multiple legacy obligations while healthy tasks can reserve', async t => {
  const { store, file, exact, bind, plan, ready, view } = await reportFixture(t);
  await bind('other');
  const max = Number.MAX_SAFE_INTEGER;
  assert.equal((await store.save(ready(plan))).state, 'saved');
  const { record } = await store.read(exact);
  const { id: reportId } = (await view()).finalReport;
  record.revision = max - 1;
  record.finalReport = { id: reportId, planRevision: 1, state: 'reserved', attemptRevision: 99 };
  record.finalReportHistory = [{ id: hash('5'), planRevision: 1, state: 'unknown', attemptRevision: 98 }];
  await writeFile(file, encode([record]));
  const other = { ...exact, taskKey: 'other' };
  assert.equal((await store.save(ready({ ...plan, taskKey: 'other' }))).state, 'saved');
  const otherId = handoffBasis({ ...(await store.read(other)).record, bindingRevision: null });
  assert.equal((await store.save({ ...other, expectedRevision: 1, reportId: otherId, action: 'reserveFinalReport' })).state, 'saved');
  const resolve = { ...exact, reportId, action: 'resolveFinalReport', expectedRevision: max - 1, attemptRevision: 99 };
  assert.equal((await store.save(resolve)).state, 'full');
  assert.equal((await store.save({ ...resolve, nonDelivery: { state: 'refused', evidenceDigest: hash('d') } })).revision, max);
  const saved = (await store.read(exact)).record;
  assert.deepEqual(saved.finalReportHistory, record.finalReportHistory);
  assert.equal(saved.finalReport.state, 'refused');
  assert.equal((await store.save({ ...resolve, expectedRevision: max, reportId: hash('5'), attemptRevision: 98,
    deliveryDigest: hash('e') })).state, 'full');
});

test('P2 a revision-exhausted row counts only stored bytes at the exact file limit', async t => {
  const { store, file, exact, bind, plan, ready, view } = await reportFixture(t);
  const maxRevision = Number.MAX_SAFE_INTEGER;
  const maxBytes = 4 * 1024 * 1024;
  assert.equal((await store.save(ready(plan))).state, 'saved');
  const a = (await store.read(exact)).record;
  const aId = (await view()).finalReport.id;
  // Seed the old revision shortfall. Reach the ceiling through a real settlement.
  a.revision = maxRevision - 1;
  const authorityDigest = hash('a');
  a.finalReport = { id: aId, planRevision: 1, state: 'reserved', attemptRevision: 99, authorityDigest };
  const pending = { id: hash('5'), planRevision: 1, state: 'unknown', attemptRevision: 98 };
  a.finalReportHistory = [pending];
  await writeFile(file, encode([a]));

  const bScope = { ...exact, taskKey: 'other' };
  assert.equal((await bind(bScope.taskKey)).state, 'bound');
  const bPlan = { ...plan, taskKey: bScope.taskKey };
  const bInput = ready(bPlan);
  bInput.hostReport.suggestions = ['xx'];
  assert.equal((await store.save(bInput)).state, 'saved');
  const b = (await store.read(bScope)).record;
  const bId = handoffBasis({ ...b, bindingRevision: null });
  const largest = { id: bId, planRevision: 1, candidateRevision: 1, bindingRevision: 1, attemptRevision: 3,
    state: 'delivered', deliveryDigest: hash('d') };
  const bGrowth = bytes({ ...b, revision: 5, finalReportHistory: [largest] }) - bytes(b);
  const nonDelivery = { state: 'refused', evidenceDigest: hash('e') };
  const exhausted = { ...a, revision: maxRevision, finalReport: { ...a.finalReport, ...nonDelivery } };
  const rows = [a, b];
  const fillerCount = 256;
  const budget = maxBytes - bGrowth + 1 - Buffer.byteLength(encode([exhausted, b])) - fillerCount;
  for (let i = 0; i < fillerCount; i++) {
    const taskKey = 'filler-' + i;
    assert.equal((await bind(taskKey)).state, 'bound');
    const { expectedRevision, ...content } = ready({ ...plan, taskKey });
    rows.push(paddedReportRow({ ...content, revision: 1 }, Math.floor(budget / fillerCount) + Number(i < budget % fillerCount)));
  }
  const snapshot = encode(rows);
  await writeFile(file, snapshot);
  const reserve = { ...bScope, reportId: bId, action: 'reserveFinalReport', expectedRevision: 1 };
  assert.equal((await store.save(reserve)).state, 'full');
  assert.equal(await readFile(file, 'utf8'), snapshot);
  const settleA = { ...exact, action: 'resolveFinalReport', reportId: aId, attemptRevision: 99, expectedRevision: maxRevision - 1 };
  assert.equal((await store.save({ ...settleA, nonDelivery })).revision, maxRevision);
  assert.deepEqual((await store.read(exact)).record, exhausted);

  const overLimit = await readFile(file, 'utf8');
  assert.equal(Buffer.byteLength(overLimit) + bGrowth, maxBytes + 1);
  assert.equal((await store.save(reserve)).state, 'full');
  assert.equal(await readFile(file, 'utf8'), overLimit);
  const hostReport = { ...b.hostReport, suggestions: ['x'] };
  assert.equal((await store.save({ ...bPlan, hostReport, expectedRevision: 1 })).state, 'saved');
  assert.equal(Buffer.byteLength(await readFile(file)) + bGrowth, maxBytes);
  const issued = await store.save({ ...reserve, expectedRevision: 2 });
  assert.equal(issued.state, 'saved');
  assert.equal(issued.reservedFinalReportAttempt, largest.attemptRevision);
  assert.equal(Buffer.byteLength(await readFile(file)), 4194210);
  const resolveB = { ...bScope, reportId: bId, action: 'resolveFinalReport', attemptRevision: issued.reservedFinalReportAttempt };
  assert.equal((await store.save({ ...resolveB, expectedRevision: 3 })).state, 'saved');
  assert.equal((await store.save({ ...resolveB, expectedRevision: 4, deliveryDigest: hash('d') })).state, 'saved');
  assert.deepEqual((await store.read(bScope)).record.finalReport, largest);
  const after = await readFile(file, 'utf8');
  assert.equal(Buffer.byteLength(after), maxBytes - 9);
  assert.ok(after.endsWith('\n'));

  assert.equal((await store.save({ ...settleA, expectedRevision: maxRevision, reportId: pending.id,
    attemptRevision: pending.attemptRevision, deliveryDigest: hash('d') })).state, 'full');
  assert.equal((await store.save({ ...exact, expectedRevision: maxRevision, reportId: aId,
    action: 'reserveFinalReport', retryFrom: 99, authorityDigest })).state, 'full');
  assert.deepEqual((await store.read(exact)).record, exhausted);
  assert.equal(await readFile(file, 'utf8'), after);
});

test('P2-revision concurrent current and historical obligations fit exactly across 99 to 100', async t => {
  const { store, file, exact, plan, ready, view } = await reportFixture(t);
  assert.equal((await store.save(ready(plan))).state, 'saved');
  const { record } = await store.read(exact);
  await writeFile(file, encode([{ ...record, revision: 95 }]));
  const reserve = (reportId, expectedRevision) => store.save({ ...exact, reportId,
    action: 'reserveFinalReport', expectedRevision });
  const aId = (await view()).finalReport.id;
  const a = await reserve(aId, 95);
  assert.equal(a.reservedFinalReportAttempt, 96);
  const changed = { ...plan, candidate: { ...plan.candidate, revision: 2, diffDigest: hash('b') } };
  assert.equal((await store.save({ ...changed, expectedRevision: 96, hostReport: null })).state, 'saved');
  assert.equal((await store.save(ready({ ...changed, expectedRevision: 97 }))).state, 'saved');
  const bId = (await view()).finalReport.id;
  const b = await reserve(bId, 98);
  assert.equal(b.reservedFinalReportAttempt, 99);
  const before = (await store.read(exact)).record;
  before.hostReport.suggestions = ['x'];
  const delivered = report => ({ ...report, state: 'delivered', deliveryDigest: hash('d') });
  const peak = { ...before, revision: 103, finalReport: delivered(before.finalReport),
    finalReportHistory: before.finalReportHistory.map(delivered) };
  await writeFile(file, encode([paddedReportRow(before, 16384 - (bytes(peak) - bytes(before)))]));
  const hostReport = { ...before.hostReport, suggestions: ['xx'] };
  assert.equal((await store.save({ ...changed, expectedRevision: 99, hostReport })).state, 'full');
  const resolve = { ...exact, action: 'resolveFinalReport' };
  assert.equal((await store.save({ ...resolve, reportId: bId, expectedRevision: 99, attemptRevision: 99 })).revision, 100);
  assert.equal((await store.save({ ...resolve, reportId: aId, expectedRevision: 100, attemptRevision: 96,
    deliveryDigest: hash('d') })).revision, 101);
  assert.equal((await store.save({ ...resolve, reportId: bId, expectedRevision: 101, attemptRevision: 99,
    deliveryDigest: hash('d') })).revision, 102);
  assert.equal(bytes((await store.read(exact)).record), 16384);
});

test('P2 refuses a row reservation when the settlement will exceed 16 KiB', async t => {
  const { store, file, exact, plan, ready, view } = await reportFixture(t);
  const { expectedRevision, ...body } = ready(plan);
  const row = { ...body, revision: 8 };
  const reportId = handoffBasis({ ...row, bindingRevision: null });
  const finalReport = { id: reportId, planRevision: 1, candidateRevision: 1, bindingRevision: 1,
    attemptRevision: 9, state: 'reserved' };
  const sized = paddedReportRow(row, 16350 - (bytes({ ...row, finalReport }) - bytes(row)));
  const before = encode([sized]);
  await writeFile(file, before, { flag: 'wx', mode: 0o600 });
  assert.equal((await view()).finalReport.state, 'eligible');
  const reservation = await store.save({ ...exact, expectedRevision: 8, action: 'reserveFinalReport', reportId });
  assert.equal(reservation.state, 'full');
  assert.equal(await readFile(file, 'utf8'), before);
});

test('P2 the exact row budget covers the largest outcome, archival and a revision digit change', async t => {
  const { store, file, exact, plan, ready, view } = await reportFixture(t);
  await store.save(ready(plan));
  const { record } = await store.read(exact);
  record.revision = 8;
  const reportId = handoffBasis({ ...record, bindingRevision: null });
  const settled = { id: reportId, planRevision: 1, candidateRevision: 1, bindingRevision: 1,
    attemptRevision: 9, state: 'delivered', deliveryDigest: hash('d') };
  const budget = 16384 - (bytes({ ...record, revision: 11, finalReportHistory: [settled] }) - bytes(record));
  await writeFile(file, encode([paddedReportRow(structuredClone(record), budget + 1)]));
  const reserve = { ...exact, expectedRevision: 8, action: 'reserveFinalReport', reportId };
  assert.equal((await store.save(reserve)).state, 'full');
  await writeFile(file, encode([paddedReportRow(record, budget)]));
  const { reservedFinalReportAttempt: attemptRevision } = await store.save(reserve);
  assert.equal(attemptRevision, 9);
  const resolve = { ...exact, action: 'resolveFinalReport', reportId, attemptRevision };
  assert.equal((await store.save({ ...resolve, expectedRevision: 9 })).state, 'saved');
  assert.equal((await view()).finalReport.state, 'unknown');
  assert.equal((await store.save({ ...resolve, expectedRevision: 10, deliveryDigest: hash('d') })).state, 'saved');
  assert.deepEqual((await store.read(exact)).record.finalReport, settled);
});

test('P2 file-wide budgeting protects a pending outcome from a competing reserve and another task update', async t => {
  const { store, file, exact, bind, plan, ready } = await reportFixture(t);
  await bind('other');
  const make = (taskKey, revision) => {
    const { expectedRevision, ...body } = ready({ ...plan, taskKey });
    return { ...body, revision };
  };
  const rows = [make('one', 8), make('other', 8)];
  const claims = rows.map(row => ({ ...exact, taskKey: row.taskKey, reportId: handoffBasis({ ...row, bindingRevision: null }),
    action: 'reserveFinalReport', expectedRevision: 8 }));
  const storageCost = claims.map(({ reportId }, i) =>
    bytes({ ...rows[i], finalReport: { id: reportId, planRevision: 1, candidateRevision: 1, bindingRevision: 1,
      attemptRevision: 9, state: 'reserved' } }) - bytes(rows[i]));
  const target = 4 * 1024 * 1024 - storageCost[0] - storageCost[1] - 40;
  const fillerCount = 256;
  const budget = target - Buffer.byteLength(encode(rows)) - fillerCount;
  for (let i = 0; i < fillerCount; i++) {
    rows.push(paddedReportRow(make('filler-' + i, 1), Math.floor(budget / fillerCount) + Number(i < budget % fillerCount)));
  }
  const data = encode(rows);
  assert.equal(Buffer.byteLength(data), target);
  await writeFile(file, data, { flag: 'wx', mode: 0o600 });
  const outcomes = await Promise.all(claims.map(args => store.save(args)));
  assert.deepEqual(outcomes.map(x => x.state).sort(), ['full', 'saved']);
  const winner = outcomes.findIndex(x => x.state === 'saved');
  const loser = 1 - winner;
  const attemptRevision = outcomes[winner].reservedFinalReportAttempt;
  const contender = ready({ ...plan, taskKey: rows[loser].taskKey, expectedRevision: 8 });
  contender.hostReport.suggestions = ['界'.repeat(50)];
  assert.equal((await store.save(contender)).state, 'full');
  const resolve = { ...claims[winner], action: 'resolveFinalReport', attemptRevision };
  assert.equal((await store.save({ ...resolve, expectedRevision: 9 })).state, 'saved');
  assert.equal((await store.save({ ...resolve, expectedRevision: 10, deliveryDigest: hash('d') })).state, 'saved');
  const after = await readFile(file, 'utf8');
  assert.ok(Buffer.byteLength(after) <= 4 * 1024 * 1024);
  assert.ok(after.endsWith('\n'));
});

test('P2 legacy size recovery compacts settled history and preserves all pending attempts and evidence', async t => {
  const { store, file, exact, plan, ready } = await reportFixture(t);
  const { expectedRevision, ...body } = ready(plan);
  const row = { ...body, revision: 9 };
  const reportId = handoffBasis({ ...row, bindingRevision: null });
  row.finalReport = { id: reportId, planRevision: 1, state: 'unknown' };
  const proof = { id: hash('a'), planRevision: 1, attemptRevision: 6, candidateRevision: 1,
    bindingRevision: 1, retry: true, authorityDigest: hash('c'), state: 'delivered', deliveryDigest: hash('d') };
  const pending = { id: hash('b'), planRevision: 1, attemptRevision: 5, candidateRevision: 1, state: 'reserved' };
  row.finalReportHistory = [proof, pending];
  await writeFile(file, encode([paddedReportRow(row, 16331)]), { flag: 'wx', mode: 0o600 });
  const resolve = { ...exact, expectedRevision: 9, action: 'resolveFinalReport', reportId,
    legacyPlanRevision: 1, nonDelivery: { state: 'refused', evidenceDigest: hash('e') } };
  assert.equal((await store.save(resolve)).state, 'saved');
  const { record } = await store.read(exact);
  assert.ok(bytes(record) <= 16384);
  const { candidateRevision, bindingRevision, retry, ...audit } = proof;
  assert.deepEqual(record.finalReportHistory, [audit, pending]);
  assert.equal(record.finalReport.evidenceDigest, hash('e'));
  assert.equal((await store.save({ ...exact, expectedRevision: 10, action: 'reserveFinalReport', reportId,
    retryFrom: 9, authorityDigest: hash('c') })).state, 'reportUnavailable');
});

test('P2 a physically full legacy row remains readable and can settle after authorized space recovery', async t => {
  const { store, file, exact, domain, plan, ready } = await reportFixture(t);
  const { expectedRevision, ...body } = ready(plan);
  const row = { ...body, revision: 9 };
  const reportId = handoffBasis({ ...row, bindingRevision: null });
  row.finalReport = { id: reportId, planRevision: 1, state: 'unknown' };
  const before = encode([paddedReportRow(row, 16384)]);
  await writeFile(file, before, { flag: 'wx', mode: 0o600 });
  const resolve = { ...exact, reportId, expectedRevision: 9, action: 'resolveFinalReport',
    legacyPlanRevision: 1, deliveryDigest: hash('d') };
  assert.equal((await store.save(resolve)).state, 'full');
  assert.equal(await readFile(file, 'utf8'), before);
  assert.equal((await store.read(exact)).record.finalReport.state, 'unknown');
  assert.equal((await store.discover(domain)).items[0].deliveryState, 'unknown');
  assert.equal((await store.save({ ...exact, reportId, expectedRevision: 9, action: 'reserveFinalReport' })).state, 'reportUnavailable');
  // The host may shorten its replaceable display text while leaving the original attempt and evidence intact.
  const hostReport = structuredClone(row.hostReport);
  hostReport.steps[0].name = 'Implementation';
  assert.equal((await store.save({ ...plan, expectedRevision: 9, hostReport })).state, 'saved');
  assert.equal((await store.save({ ...resolve, expectedRevision: 10 })).state, 'saved');
  assert.equal((await store.read(exact)).record.finalReport.deliveryDigest, hash('d'));
});

test('R58-03 completed reports remain discoverable and only proven non-delivery permits one retry', async t => {
  const { store, exact, domain, plan, ready, view, registry } = await reportFixture(t);
  assert.equal((await store.save(ready(plan))).state, 'saved');
  const { id: reportId } = (await view()).finalReport;
  const client = await memoryClient(t, registry, { deviceId }, store);
  const { deviceId: expectedDeviceId, ...target } = exact;
  const call = async (expectedRevision, action, fields) => (await client.callTool({ name: saveTool, arguments: {
    ...target, expectedDeviceId, expectedRevision, request: { action, reportId, ...fields }
  } })).structuredContent;
  const reserve = (revision, fields) => call(revision, 'reserveFinalReport', fields);
  const resolve = (revision, fields) => call(revision, 'resolveFinalReport', fields);
  const authorityDigest = hash('a');
  const first = await reserve(1, { authorityDigest });
  assert.equal(first.state, 'saved');
  const discovery = async () => (await store.discover(domain)).items;
  assert.deepEqual(await discovery(), [{ taskKey: plan.taskKey, goal: plan.requirements.goal, status: 'completed', deliveryState: 'reserved' }]);
  assert.deepEqual((await store.discover({ ...domain, projectId: 'other' })).items, []);
  const retryFrom = first.reservedFinalReportAttempt;
  const nonDelivery = { state: 'notSent', evidenceDigest: hash('b') };
  assert.equal((await reserve(2, { retryFrom, authorityDigest })).state, 'reportUnavailable');
  assert.equal((await resolve(2, { nonDelivery })).state, 'reportUnavailable');
  assert.equal((await resolve(2, { attemptRevision: retryFrom })).state, 'saved');
  assert.equal((await discovery())[0].deliveryState, 'unknown');
  assert.equal((await reserve(3, { retryFrom, authorityDigest })).state, 'reportUnavailable');
  assert.equal((await resolve(3, { attemptRevision: retryFrom, nonDelivery, deliveryDigest: hash('c') })).state, 'reportUnavailable');
  assert.equal((await resolve(3, { attemptRevision: retryFrom, nonDelivery })).state, 'saved');
  assert.equal((await view()).finalReport.state, 'notSent');
  assert.equal((await discovery())[0].deliveryState, 'notSent');
  assert.equal((await reserve(4, { authorityDigest })).state, 'reportUnavailable');
  assert.equal((await reserve(4, { retryFrom })).state, 'reportUnavailable');
  assert.equal((await reserve(4, { retryFrom, authorityDigest: hash('c') })).state, 'reportUnavailable');
  const race = await Promise.all([reserve(4, { retryFrom, authorityDigest }), reserve(4, { retryFrom, authorityDigest })]);
  assert.deepEqual(race.map(x => x.state).sort(), ['conflict', 'saved']);
  const { reservedFinalReportAttempt: retry } = race.find(x => x.state === 'saved');
  assert.equal((await resolve(5, { deliveryDigest: hash('c') })).state, 'reportUnavailable');
  assert.equal((await resolve(5, { attemptRevision: retryFrom, deliveryDigest: hash('c') })).state, 'reportUnavailable');
  assert.equal((await resolve(5, { attemptRevision: retry, nonDelivery: { state: 'refused', evidenceDigest: hash('d') } })).state, 'saved');
  assert.equal((await discovery())[0].deliveryState, 'refused');
  assert.equal((await reserve(6, { retryFrom: retry, authorityDigest })).state, 'reportUnavailable');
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
