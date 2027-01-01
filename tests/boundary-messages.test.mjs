import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createBoundary, localPath } from '../src/boundary.mjs';
import { ReleasedThreads, RpcLedger, ThreadEvents, eventThread } from '../src/messages.mjs';

function capabilities() {
  return new Map(Object.entries({
    'thread/start': ['cwd', 'ephemeral', 'sandbox', 'approvalPolicy', 'approvalsReviewer'],
    'thread/resume': ['threadId', 'cwd', 'sandbox', 'approvalPolicy'],
    'turn/start': ['threadId', 'input', 'cwd', 'sandboxPolicy', 'approvalPolicy', 'approvalsReviewer'],
    'turn/steer': ['threadId', 'expectedTurnId', 'input'],
    'turn/interrupt': ['threadId', 'turnId'],
    'thread/list': ['cwd', 'cursor', 'limit', 'currentAccountOnly'],
    'thread/read': ['threadId', 'includeTurns'],
    'thread/loaded/list': ['cursor', 'limit'],
    'model/list': ['cursor', 'limit']
  }).map(([m, fields]) => [m, new Set(fields)]));
}
async function fixture(t, opts = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-boundary-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const a = join(root, 'project'), b = join(root, 'project-other'), outside = join(root, 'private');
  await Promise.all([a, b, outside].map(p => mkdir(p)));
  const boundary = await createBoundary({ allowedRoots: [a, b], nativeFields: capabilities(), ...opts });
  const metadata = id => ({ id, cwd: id === 'a' ? a : id === 'b' ? b : outside, ephemeral: false });
  return { a, b, outside, root, boundary, metadata };
}
const prompt = [{ type: 'text', text: 'test' }];

test('thread start rejects a remote sandbox with a fixed local-policy explanation', async t => {
  const { boundary, a } = await fixture(t, { sandbox: 'danger-full-access' });
  const start = params => boundary.prepare('call', 'thread/start', params);
  const rejected = {
    code: 'requestRejected',
    message: 'Unsupported parameter for thread/start. The local Bridge policy controls sandbox. Only cwd and optional ephemeral: false are accepted. Check bridge/status and stop unless the effective local sandbox meets the requested permissions.'
  };
  await assert.rejects(start({ cwd: a, sandbox: 'read-only' }), rejected);
  await assert.rejects(start({ cwd: a, sandbox: { private: 'synthetic-private-value' }, 'untrusted-field': 'synthetic-private-key' }), rejected);
  await assert.rejects(start({ cwd: a, unrelated: true }), { message: 'Unsupported parameter' });
  await assert.rejects(boundary.prepare('call', 'thread/resume', { threadId: 'a', sandbox: 'read-only' }),
    { message: 'Unsupported parameter' });
  const valid = await start({ cwd: a, ephemeral: false });
  assert.equal(valid.sandbox, 'danger-full-access');
  assert.equal(valid.ephemeral, false);
});

test('task model and effort use the stable Turn fields without relaxing pinned policy', async t => {
  const nativeFields = capabilities();
  nativeFields.get('turn/start').add('model').add('effort');
  nativeFields.get('model/list').add('includeHidden');
  const { boundary, metadata, a } = await fixture(t, { nativeFields });
  assert.deepEqual(await boundary.prepare('query', 'model/list', { cursor: 'next', limit: 9 }),
    { cursor: 'next', limit: 9, includeHidden: false });
  assert.deepEqual(await boundary.prepare('query', 'model/list', { includeHidden: true }), { includeHidden: true });
  await assert.rejects(boundary.prepare('query', 'model/list', { includeHidden: 'false' }), /Invalid includeHidden/);
  await assert.rejects(boundary.prepare('query', 'model/list', { modelProvider: 'arbitrary' }), /Unsupported parameter/);
  const prepared = await boundary.prepare('call', 'turn/start', {
    threadId: 'a', input: prompt, model: 'fixture-model', effort: 'provider-effort'
  }, metadata);
  assert.equal(prepared.model, 'fixture-model');
  assert.equal(prepared.effort, 'provider-effort');
  assert.equal(prepared.cwd, a);
  assert.deepEqual(prepared.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.equal(prepared.approvalPolicy, 'on-request');
  const inherited = await boundary.prepare('call', 'turn/start', { threadId: 'a', input: prompt }, metadata);
  assert.equal(Object.hasOwn(inherited, 'model') || Object.hasOwn(inherited, 'effort'), false);
  await assert.rejects(boundary.prepare('call', 'turn/start', { threadId: 'a', input: prompt, effort: '' }, metadata));
  await assert.rejects(boundary.prepare('call', 'turn/steer', {
    threadId: 'a', input: prompt, expectedTurnId: 't', model: 'fixture-model'
  }, metadata), /Unsupported parameter/);
});

test('Plan and Default normalize model settings into the narrow native wire shape', async t => {
  const nativeFields = capabilities();
  nativeFields.get('turn/start').add('model').add('effort').add('collaborationMode');
  nativeFields.set('collaborationMode/list', new Set());
  const { boundary, metadata } = await fixture(t, { nativeFields });
  const start = settings => boundary.prepare('call', 'turn/start', { threadId: 'a', input: prompt, ...settings }, metadata);
  assert.ok(boundary.methods.includes('collaborationMode/list'));
  assert.deepEqual(await boundary.prepare('query', 'collaborationMode/list', {}), {});
  await assert.rejects(boundary.prepare('query', 'collaborationMode/list', { cursor: 'next' }));
  const plan = await start({ model: 'fixture-model', effort: 'provider-effort', collaborationMode: { mode: 'plan', settings: {} } });
  assert.deepEqual(plan.collaborationMode, {
    mode: 'plan', settings: { model: 'fixture-model', reasoning_effort: 'provider-effort', developer_instructions: null }
  });
  assert.equal(Object.hasOwn(plan, 'model') || Object.hasOwn(plan, 'effort'), false);
  const settings = { model: 'fixture-model', reasoning_effort: null, developer_instructions: null };
  const reset = await start({ model: 'fixture-model', effort: null, collaborationMode: { mode: 'default', settings } });
  assert.deepEqual(reset.collaborationMode, { mode: 'default', settings });
  const effortOmitted = await start({ collaborationMode: { mode: 'plan', settings: { model: 'fixture-model' } } });
  assert.deepEqual(effortOmitted.collaborationMode.settings, { model: 'fixture-model', developer_instructions: null });

  for (const invalid of [
    { model: 'another', collaborationMode: { mode: 'plan', settings } },
    { effort: 'different', collaborationMode: { mode: 'plan', settings } },
    { collaborationMode: { mode: 'unsupported', settings } },
    { collaborationMode: { mode: 'plan', settings: {} } },
    { collaborationMode: { mode: 'plan', settings: { model: 'contains whitespace' } } },
    { collaborationMode: { mode: 'plan', settings: { ...settings, developer_instructions: 'custom' } } },
    { collaborationMode: { mode: 'plan', settings: { ...settings, reasoningEffort: 'wrong-key' } } },
    { collaborationMode: { mode: 'plan', settings, extra: true } }
  ]) await assert.rejects(start(invalid), { code: 'requestRejected' });
});

test('an incomplete collaboration schema cannot expose either Plan entry point', async t => {
  for (const listOnly of [false, true]) {
    const nativeFields = capabilities();
    if (listOnly) nativeFields.set('collaborationMode/list', new Set());
    else nativeFields.get('turn/start').add('collaborationMode');
    const { boundary, metadata } = await fixture(t, { nativeFields });
    assert.equal(boundary.methods.includes('collaborationMode/list'), false);
    await assert.rejects(boundary.prepare('query', 'collaborationMode/list', {}), { code: 'requestRejected' });
    await assert.rejects(boundary.prepare('call', 'turn/start', {
      threadId: 'a', input: prompt, collaborationMode: { mode: 'plan', settings: { model: 'fixture-model' } }
    }, metadata), { code: 'requestRejected' });
  }
});

test('configured roots authorize descendants without authorizing siblings or links outside the roots', async t => {
  const { boundary, a, outside, root } = await fixture(t);
  const sub = join(a, 'projects', 'vextjs');
  const sibling = join(root, 'project-private');
  await mkdir(sub, { recursive: true });
  await mkdir(sibling);
  const alias = join(a, 'alias'); await symlink(outside, alias, 'junction');
  assert.equal(await boundary.directory(a), a);
  assert.equal(await boundary.directory(sub), sub);
  assert.equal(boundary.isCurrentDirectory(sub), true);
  assert.equal((await boundary.prepare('call', 'thread/start', { cwd: sub })).cwd, sub);
  assert.deepEqual(await boundary.prepare('query', 'thread/list', { cwd: sub }), { cwd: sub, currentAccountOnly: true });
  const entries = [{ id: 'root', cwd: a }, { id: 'child', cwd: sub }];
  assert.deepEqual(await boundary.filterResult('thread/list', { cwd: sub }, { data: entries }), { data: [entries[1]] });
  for (const denied of [root, outside, sibling, alias]) {
    await assert.rejects(boundary.directory(denied), { code: 'scopeRejected' });
    assert.equal(boundary.isCurrentDirectory(denied), false);
  }
  const link = join(a, 'good'); await symlink(sub, link, 'junction');
  assert.equal(await boundary.directory(link), sub);
  await rm(link); await symlink(outside, link, 'junction');
  await assert.rejects(boundary.directory(link), { code: 'scopeRejected' });
  await rm(sub, { recursive: true }); await symlink(outside, sub, 'junction');
  assert.equal(boundary.isCurrentDirectory(sub), false);
  await assert.rejects(boundary.prepare('call', 'thread/start', { cwd: sub }), { code: 'scopeRejected' });
});

test('Windows syntax rejects UNC, device, drive-relative, ADS and ambiguous paths', () => {
  assert.equal(localPath('D:\\work\\project', 'win32'), 'D:\\work\\project');
  for (const p of ['D:project', '\\\\server\\share', '\\\\?\\D:\\work', 'D:\\file:stream', 'D:\\project. ', 'D:\\x?']) {
    assert.throws(() => localPath(p, 'win32'));
  }
});

test('remote method and policy overrides rejected before native dispatch', async t => {
  const { boundary, a, metadata } = await fixture(t);
  assert.deepEqual(await boundary.prepare('call', 'thread/start', { cwd: a }), { cwd: a, ephemeral: false, sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user' });
  for (const params of [{ cwd: a, ephemeral: true }, { cwd: a, sandbox: 'danger-full-access' }, { cwd: a, config: {} }, { cwd: a, approvalPolicy: 'never' }, { cwd: a, approvalsReviewer: 'auto_review' }]) {
    await assert.rejects(boundary.prepare('call', 'thread/start', params));
  }
  for (const method of ['thread/shellCommand', 'command/exec', 'fs/readFile', 'account/login/start', 'constructor']) await assert.rejects(boundary.prepare('call', method, {}));
  await assert.rejects(boundary.prepare('query', 'thread/start', { cwd: a }));
  await assert.rejects(boundary.prepare('call', 'turn/start', { threadId: 'a', input: prompt, cwd: a }, metadata));
  await assert.rejects(boundary.prepare('call', 'turn/start', { threadId: 'a', input: prompt, sandboxPolicy: { type: 'dangerFullAccess' } }, metadata));
});

test('resume and turn start pin local cwd/policy and reject foreign IDs and file inputs', async t => {
  const { boundary, a, metadata } = await fixture(t, { sandbox: 'workspace-write' });
  assert.deepEqual(await boundary.prepare('call', 'thread/resume', { threadId: 'a' }, metadata), { threadId: 'a', cwd: a, sandbox: 'workspace-write', approvalPolicy: 'on-request' });
  const p = await boundary.prepare('call', 'turn/start', { threadId: 'a', input: prompt }, metadata);
  assert.deepEqual(p.input, prompt);
  assert.equal(p.cwd, a); assert.equal(p.sandboxPolicy.type, 'workspaceWrite'); assert.deepEqual(p.sandboxPolicy.writableRoots, []);
  assert.equal(p.sandboxPolicy.networkAccess, false); assert.equal(p.sandboxPolicy.excludeTmpdirEnvVar, true);
  await assert.rejects(boundary.prepare('call', 'turn/start', { threadId: 'outside', input: prompt }, metadata));
  await assert.rejects(boundary.prepare('call', 'turn/start', { threadId: 'a', input: [{ type: 'localImage', path: 'secret' }] }, metadata));
  await assert.rejects(boundary.prepare('call', 'turn/start', { threadId: 'a', input: prompt }, () => metadata('b')));
  await assert.rejects(boundary.prepare('call', 'turn/steer', { threadId: 'a', input: prompt }, metadata));
  assert.equal((await boundary.prepare('call', 'turn/interrupt', { threadId: 'a', turnId: 't' }, metadata)).turnId, 't');
});

test('temporary artifact configuration preserves every turn input item without granting extra writes', async t => {
  const { a, b, outside, root, metadata } = await fixture(t);
  const explicit = [
    { type: 'text', text: '  生成临时报告\n保留原文。  ' },
    { type: 'text', text: `将报告写入 ${join(root, 'explicit destination', 'report.txt')}` }
  ];
  const maxItems = Array.from({ length: 32 }, (_, index) => ({ type: 'text', text: `Item ${index + 1}` }));
  for (const tempArtifactsDir of [undefined, join(root, 'temporary outputs')]) {
    const boundary = await createBoundary({
      allowedRoots: [a, b], nativeFields: capabilities(), sandbox: 'workspace-write', tempArtifactsDir
    });
    for (const [threadId, cwd, input] of [['a', a, explicit], ['a', a, maxItems], ['b', b, prompt]]) {
      const prepared = await boundary.prepare('call', 'turn/start', { threadId, input }, metadata);
      assert.deepEqual(prepared.input, input);
      assert.deepEqual(prepared.sandboxPolicy.writableRoots, []);
      assert.equal(prepared.cwd, cwd);
    }
    const steer = await boundary.prepare('call', 'turn/steer', {
      threadId: 'a', expectedTurnId: 'active', input: explicit
    }, metadata);
    assert.deepEqual(steer.input, explicit);
    await assert.rejects(boundary.prepare('call', 'turn/start', {
      threadId: 'a', input: [...maxItems, ...prompt]
    }, metadata), /Invalid turn input/);
    await assert.rejects(boundary.prepare('call', 'turn/start', {
      threadId: 'a', input: prompt, tempArtifactsDir: outside
    }, metadata), /Unsupported parameter/);
  }
});

test('installed method/field capability gate and postfilter native scoped lists', async t => {
  const fields = capabilities(); fields.get('thread/list').delete('currentAccountOnly');
  const { boundary, a, metadata } = await fixture(t, { nativeFields: fields });
  assert.equal(boundary.methods.includes('thread/list'), false);
  await assert.rejects(boundary.prepare('query', 'thread/list', { cwd: a }), /unsupported/);
  await assert.rejects(boundary.prepare('query', 'thread/turns/list', { threadId: 'a' }, metadata), /not allowed/);
  const result = await boundary.filterResult('thread/list', { cwd: a }, { data: [metadata('a'), metadata('b'), metadata('outside')], nextCursor: 'native-cursor', readStates: { outside: {} } });
  assert.deepEqual(result, { data: [metadata('a')], nextCursor: 'native-cursor' });
  assert.deepEqual(await boundary.filterResult('thread/loaded/list', {}, { data: ['a', 'outside'], nextCursor: null }, { isAdmitted: id => id === 'a' }), { data: ['a'], nextCursor: null });
  await assert.rejects(boundary.filterResult('thread/resume', { threadId: 'a', cwd: a }, { thread: metadata('b') }));
});

test('requested options are rejected when the installed protocol lacks their fields', async t => {
  const { a } = await fixture(t);
  const options = { allowedRoots: [a], nativeFields: capabilities(), sandbox: 'workspace-write' };
  await assert.rejects(createBoundary({ ...options, networkAccess: true }), /does not support workspaceWrite.networkAccess/);
  await assert.rejects(createBoundary({ ...options, defaultModel: 'test-model' }), /does not support defaultModel/);
  await assert.rejects(createBoundary({ ...options, defaultReasoningEffort: 'high' }), /does not support defaultReasoningEffort/);
});

const request = { epoch: 'e', requestKey: 'k', method: 'turn/start', params: { threadId: 'a', input: prompt } };
const ok = result => ({ state: 'ok', result });
const note = (threadId, n, method = 'turn/completed') => ({ method, params: { threadId, turn: { id: String(n), status: 'completed' } } });

test('A1.2 delivered queries cannot consume keyed write retention', async () => {
  const ledger = new RpcLedger('e');
  const query = { epoch: 'e', method: 'model/list', params: {} };
  const read = () => ledger.submit(query, () => ok([]));
  let writes = 0;
  const key = ledger.submit(request, () => { writes++; return ok('saved'); });
  const saved = await ledger.receive({ epoch: 'e', rpcId: key });
  const first = read();
  await ledger.receive({ epoch: 'e', rpcId: first });
  for (let n = 1; n < 257; n++) await ledger.receive({ epoch: 'e', rpcId: read() });
  assert.equal(ledger.submit(request, () => { writes++; }), key);
  assert.deepEqual(await ledger.receive({ epoch: 'e', rpcId: key }), saved);
  assert.equal(writes, 1);
  await assert.rejects(ledger.receive({ epoch: 'e', rpcId: first }), /expired/);
  const last = ledger.submit({ ...request, requestKey: 'fresh' }, () => ok('fresh'));
  assert.equal((await ledger.receive({ epoch: 'e', rpcId: last })).state, 'ok');
});

test('A1.2 undelivered read results and pending reads stay bounded independently of writes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const ledger = new RpcLedger('e', { capacity: 1, queryCapacity: 2, queryPendingCapacity: 1,
    queryRetentionMs: 50, associationMs: 25 });
  const query = { epoch: 'e', method: 'model/list', params: {} };
  const write = ledger.submit(request, () => ok('receipt'));
  await ledger.receive({ epoch: 'e', rpcId: write });
  assert.throws(() => ledger.submit({ ...request, requestKey: 'new' }, () => {}), /capacity/);
  const hanging = ledger.submit(query, () => new Promise(() => {}));
  assert.throws(() => ledger.submit(query, () => ok(2)), /capacity/);
  assert.equal((await ledger.receive({ epoch: 'e', rpcId: hanging, waitMs: 0 })).state, 'pending');
  t.mock.timers.tick(25);
  const expired = await ledger.receive({ epoch: 'e', rpcId: hanging, waitMs: 0 });
  assert.equal(expired.state, 'error');
  assert.equal(ledger.submit(request, () => {}), write);
  const unread = ledger.submit(query, () => ok(1));
  await new Promise(resolve => setImmediate(resolve));
  const alsoUnread = ledger.submit(query, () => ok(2));
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => ledger.submit(query, () => ok(2)), /capacity/);
  t.mock.timers.tick(50);
  await assert.rejects(ledger.receive({ epoch: 'e', rpcId: unread }), /expired/);
  await assert.rejects(ledger.receive({ epoch: 'e', rpcId: alsoUnread }), /expired/);
  assert.equal((await ledger.receive({ epoch: 'e', rpcId: ledger.submit(query, () => ok(3)) })).result, 3);
});

test('RPC duplicate reservation before async work, pending then late result, same key conflict', async () => {
  const l = new RpcLedger('e'); let count = 0, release;
  const id = l.submit(request, () => { count++; return new Promise(resolve => { release = resolve; }); });
  assert.equal(l.submit({ ...request, params: { input: prompt, threadId: 'a' } }, () => { count++; }), id);
  assert.throws(() => l.submit({ ...request, params: { threadId: 'b' } }, () => {}), /conflict/);
  assert.equal((await l.receive({ epoch: 'e', rpcId: id, waitMs: 0 })).state, 'pending');
  release(ok({ turnId: 't' }));
  const result = await l.receive({ epoch: 'e', rpcId: id });
  assert.equal(result.state, 'ok'); assert.equal(result.result.turnId, 't'); assert.equal(count, 1);
  assert.deepEqual(await l.receive({ epoch: 'e', rpcId: id }), result);
});

test('RPC capacity never evicts pending, expired completed keys are outside dedupe window', async () => {
  const l = new RpcLedger('e', { capacity: 1, retentionMs: 30 }); let release;
  const id = l.submit(request, () => new Promise(resolve => { release = resolve; }));
  assert.throws(() => l.submit({ ...request, requestKey: 'other' }, () => {}), /capacity/);
  await l.receive({ epoch: 'e', rpcId: id, waitMs: 0 }); release(ok('done'));
  await l.receive({ epoch: 'e', rpcId: id });
  await new Promise(resolve => setTimeout(resolve, 45));
  await assert.rejects(l.receive({ epoch: 'e', rpcId: id, waitMs: 0 }), /expired/);
  assert.notEqual(l.submit(request, () => ok('new')), id);
});

test('RPC input budget rejects excess pending reads and reclaims bytes only when the invocation settles', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ledger = new RpcLedger('e', { associationMs: 15 });
  const read = { epoch: 'e', method: 'model/list', params: { text: 'x'.repeat(4 * 1024 * 1024 - 11) } };
  assert.equal(Buffer.byteLength(JSON.stringify(read.params)), 4 * 1024 * 1024);
  const held = Promise.withResolvers();
  const ids = Array.from({ length: 4 }, () => ledger.submit(read, () => held.promise));
  await new Promise(resolve => setImmediate(resolve));
  const small = { ...read, params: {} };
  assert.throws(() => ledger.submit(small, () => assert.fail('unexpected dispatch')), /Bridge in-flight RPC query input budget/);
  const write = ledger.submit(request, () => ok('reserved write'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await ledger.receive({ epoch: 'e', rpcId: write, waitMs: 0 })).state, 'ok');
  t.mock.timers.tick(15);
  assert.equal((await ledger.receive({ epoch: 'e', rpcId: ids[0], waitMs: 0 })).state, 'error');
  assert.throws(() => ledger.submit(small, () => assert.fail('unexpected dispatch')), /input budget/);
  held.resolve(ok('old'));
  await new Promise(resolve => setImmediate(resolve));
  const next = ledger.submit(small, () => ok('new'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await ledger.receive({ epoch: 'e', rpcId: next, waitMs: 0 })).result, 'new');
});

test('RPC disconnection wakes waits, rejects stale writes, ignores late results', async () => {
  const l = new RpcLedger('e'); let release;
  const id = l.submit(request, () => new Promise(resolve => { release = resolve; }));
  await l.receive({ epoch: 'e', rpcId: id, waitMs: 0 });
  const waiting = l.receive({ epoch: 'e', rpcId: id }); l.disconnect();
  assert.equal((await waiting).state, 'unknown'); release(ok('late'));
  assert.equal((await l.receive({ epoch: 'e', rpcId: id })).state, 'unknown');
  assert.throws(() => l.submit(request, () => {}), /closed/);
  await assert.rejects(l.receive({ epoch: 'other', rpcId: id }), /Stale/);
});

test('CB-02 RPC timeout detaches the waiter and releases wait capacity', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ledger = new RpcLedger('e'), run = Promise.withResolvers();
  let dispatched = 0;
  const rpcId = ledger.submit(request, () => { dispatched++; return run.promise; });
  const receive = waitMs => ledger.receive({ epoch: 'e', rpcId, waitMs });
  const then = Promise.prototype.then;
  const add = Set.prototype.add;
  const subscriptions = new Map();
  let track = false, waiters;
  const spy = t.mock.method(Promise.prototype, 'then', function (...args) {
    if (track) subscriptions.set(this, (subscriptions.get(this) ?? 0) + 1);
    return Reflect.apply(then, this, args);
  });
  const waitersSpy = t.mock.method(Set.prototype, 'add', function (value) {
    if (track && typeof value === 'function') waiters = this;
    return Reflect.apply(add, this, [value]);
  });
  for (let i = 0; i < 12; i++) {
    track = true;
    const waiting = receive(1);
    track = false;
    t.mock.timers.tick(1);
    assert.equal((await waiting).state, 'pending');
    if (waiters) assert.equal(waiters.size, 0);
  }
  spy.mock.restore();
  waitersSpy.mock.restore();
  assert.equal([...subscriptions.values()].some(count => count > 1), false,
    'Sequential timeouts must not subscribe repeatedly to the same unsettled promise');
  const full = Array.from({ length: 64 }, () => receive(1));
  await assert.rejects(receive(1), /wait capacity/);
  t.mock.timers.tick(1);
  assert.ok((await Promise.all(full)).every(result => result.state === 'pending'));
  const waitsForResult = receive(100);
  run.resolve(ok('once'));
  assert.deepEqual(await waitsForResult, { epoch: 'e', rpcId, state: 'ok', result: 'once', retentionMs: ledger.retentionMs });
  assert.equal(ledger.submit(request, () => { dispatched++; }), rpcId);
  assert.equal(dispatched, 1);

  const other = ledger.submit({ ...request, requestKey: 'disconnect' }, () => new Promise(() => {}));
  const duringTimeout = ledger.receive({ epoch: 'e', rpcId: other, waitMs: 1 });
  const active = ledger.receive({ epoch: 'e', rpcId: other, waitMs: 100 });
  t.mock.timers.tick(1);
  ledger.disconnect();
  assert.equal((await duringTimeout).state, 'unknown');
  assert.equal((await active).state, 'unknown');
});

test('RPC oversized results without a scoped receipt report unknown and fit the envelope budget', async () => {
  const l = new RpcLedger('e', { maxResultBytes: 256 });
  const id = l.submit(request, () => ok('x'.repeat(2000)));
  const r = await l.receive({ epoch: 'e', rpcId: id });
  assert.equal(r.state, 'unknown'); assert.equal(r.truncated, true); assert.ok(r.originalBytes > 2000);
  assert.ok(Buffer.byteLength(JSON.stringify(r)) <= 256);
});

test('Thread early events hidden until admitted; scopes and cursors cannot mix', () => {
  const events = new ThreadEvents('e');
  events.append({ method: 'thread/started', params: { thread: { id: 'a' } } }); events.append(note('b', 1));
  assert.throws(() => events.read({ epoch: 'e', threadId: 'a' }), /not admitted/);
  events.admit('a'); events.admit('b');
  const a = events.read({ epoch: 'e', threadId: 'a' }), b = events.read({ epoch: 'e', threadId: 'b' });
  assert.equal(a.messages[0].message.params.thread.id, 'a'); assert.equal(b.messages[0].message.params.threadId, 'b');
  assert.deepEqual(events.read({ epoch: 'e', threadId: 'a' }), a);
  assert.throws(() => events.read({ epoch: 'e', threadId: 'b', cursor: a.nextCursor }), /scope mismatch/);
  assert.throws(() => events.read({ epoch: 'old', threadId: 'a' }), /Stale/);
  assert.equal(eventThread({ method: 'thread/started', params: { threadId: 'b', thread: { id: 'a' } } }), null);
  assert.equal(events.append({ method: 'account/updated', params: {} }), false);
});

test('A1.3 event admission replacement invalidates old cursors and active long polls in the same tick', async () => {
  const events = new ThreadEvents('e');
  events.admit('a'); events.admit('b');
  const a = events.read({ epoch: 'e', threadId: 'a' }), b = events.read({ epoch: 'e', threadId: 'b' });
  const waiting = events.receive({ epoch: 'e', threadId: 'a', cursor: a.nextCursor, waitMs: 500 });
  events.release('a');
  events.admit('a', { retainEarly: false });
  events.append(note('a', 1));
  await assert.rejects(waiting, /admission is stale/);
  assert.throws(() => events.read({ epoch: 'e', threadId: 'a', cursor: a.nextCursor }), /scope mismatch/);
  assert.deepEqual(events.read({ epoch: 'e', threadId: 'b', cursor: b.nextCursor }), b);
});

test('R01-F01 a saturated release summary reports uncertainty and never forgets older releases', () => {
  const index = new ReleasedThreads({ recentLimit: 2, summaryBytes: 1 });
  index.remember('first');
  index.remember('second');
  assert.equal(index.risk('first'), 'releasedThread');
  assert.equal(index.risk('not released'), undefined);
  index.remember('third');
  assert.equal(index.risk('first'), 'possiblePastRelease');
  const ids = ['first', 'second', 'third'];
  for (let n = 0; n < 128; n++) {
    const id = 'released-' + n;
    index.remember(id);
    ids.push(id);
  }
  assert.deepEqual(index.usage, { recent: 2, recentLimit: 2, summaryBytes: 1, markedBits: 8 });
  assert.ok(ids.every(id => index.risk(id)));
  assert.equal(index.risk('not released'), 'possiblePastRelease');
  index.remember('first');
  assert.equal(index.risk('first'), 'releasedThread');
  assert.equal(index.risk('released-126'), 'possiblePastRelease');
});

test('Thread overflow gap, bounded output, and explicit skipped delta count', () => {
  const events = new ThreadEvents('e', { maxEvents: 2, maxBytes: 1024 }); events.admit('a');
  const cursor = events.read({ epoch: 'e', threadId: 'a' }).nextCursor;
  events.append(note('a', 1)); events.append(note('a', 2, 'item/agentMessage/delta')); events.append(note('a', 3));
  const r = events.read({ epoch: 'e', threadId: 'a', cursor });
  assert.equal(r.gap, true); assert.equal(r.skipped, 1); assert.equal(r.messages[0].message.params.turn.id, '3');
  assert.equal(events.read({ epoch: 'e', threadId: 'a', detail: 'all' }).messages.length, 2);
  events.append({ method: 'item/completed', params: { threadId: 'a', text: 'x'.repeat(5000) } });
  const big = events.read({ epoch: 'e', threadId: 'a', cursor: r.nextCursor, maxBytes: 512 });
  assert.equal(big.messages[0].truncated, true); assert.equal(big.hasMore, false);
});

test('Thread long poll is scoped and disconnect cancels waits without consuming events', async () => {
  const events = new ThreadEvents('e'); events.admit('a'); events.admit('b');
  const waiting = events.receive({ epoch: 'e', threadId: 'a', waitMs: 500 });
  events.append(note('b', 1)); events.append(note('a', 2));
  const r = await waiting; assert.equal(r.messages[0].message.params.threadId, 'a');
  assert.equal(events.read({ epoch: 'e', threadId: 'b' }).messages.length, 1);
  const pending = events.receive({ epoch: 'e', threadId: 'a', cursor: r.nextCursor, waitMs: 500 });
  events.disconnect(); await assert.rejects(pending, /closed/);
});

test('early identity eviction is visible as a gap and does not restrict admission', () => {
  const events = new ThreadEvents('e', { maxThreads: 1 });
  events.append(note('a', 1)); events.append(note('b', 1)); events.admit('a');
  assert.equal(events.read({ epoch: 'e', threadId: 'a' }).gap, true);
  assert.equal(events.append(note('b', 2)), true);
  events.admit('b');
  assert.equal(events.has('a'), true);
  assert.equal(events.has('b'), true);
});
