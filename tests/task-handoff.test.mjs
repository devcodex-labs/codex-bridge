import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { access, link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createBoundary } from '../src/boundary.mjs';
import { createSanitizer } from '../src/bridge.mjs';
import { packageFiles, readDeployment } from '../src/deployment.mjs';
import { platform } from '../src/launcher/platform/index.mjs';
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
  assert.deepEqual(await store.save(request), { state: 'saved', revision: 1 });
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
