import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { NativeConnection, idKey } from '../src/app-server.mjs';
import { createBoundary } from '../src/boundary.mjs';
import { Bridge } from '../src/bridge.mjs';
import { canonicalJson, createBrowserApproval } from '../src/browser-approval.mjs';
import { startMcp } from '../src/mcp.mjs';
import { NativeIdentityError } from '../src/codex-executable.mjs';
import pkg from '../package.json' with { type: 'json' };
import { NativeController } from '../src/native-controller.mjs';

const command = 'item/commandExecution/requestApproval';
const fields = new Map(Object.entries({
  'thread/start': ['cwd', 'ephemeral', 'sandbox', 'approvalPolicy', 'approvalsReviewer'],
  'thread/resume': ['threadId', 'cwd', 'sandbox', 'approvalPolicy', 'approvalsReviewer'],
  'thread/read': ['threadId', 'includeTurns'],
  'thread/list': ['cwd', 'currentAccountOnly', 'includedThreadIds', 'limit'],
  'turn/start': ['threadId', 'input', 'cwd', 'sandboxPolicy', 'approvalPolicy', 'approvalsReviewer'],
  'turn/steer': ['threadId', 'expectedTurnId', 'input']
}).map(([method, names]) => [method, new Set(names)]));
const events = ['turn/started', 'item/completed'];
const protocol = {
  fields, events, approvals: [command],
  params: method => fields.has(method), result: (_method, result) => !!result,
  request: method => method === command, reply: () => true,
  notification: (method, params) => events.includes(method) &&
    (method !== 'item/completed' || Number.isSafeInteger(params?.completedAtMs))
};
const input = [{ type: 'text', text: 'synthetic fixture' }];

function nativeFixture(children, history, { handshake = 'ready', autoClose = false, killResult = true, earlyAccountUpdate,
  initialAccountSnapshot } = {}) {
  const child = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), { destroy() {} });
  child.stdout = Object.assign(new EventEmitter(), { destroy() {} });
  child.exitCode = child.signalCode = null;
  const frames = [], sent = new EventEmitter();
  const emit = message => child.stdout.emit('data', Buffer.from(JSON.stringify(message) + '\n'));
  const eof = () => child.stdout.emit('end');
  const signals = [];
  let unrefs = 0, initReply, writeCallback;
  const finish = (code = 0, signal = null) => {
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('close', code, signal);
  };
  child.kill = (signal = 'SIGTERM') => {
    signals.push(signal);
    if (autoClose && killResult) queueMicrotask(() => finish(null, signal));
    return killResult;
  };
  child.unref = () => { unrefs++; };
  const connection = new NativeConnection(child);
  const fixture = { child, connection, frames, sent, emit, eof, finish, signals, accountSnapshot: initialAccountSnapshot,
    kills: () => signals.length, unrefs: () => unrefs,
    finishInit: () => initReply?.(), finishWrite: () => writeCallback?.() };
  child.stdin.write = (frame, callback) => {
    const rpc = JSON.parse(frame);
    frames.push(rpc);
    const p = rpc.params;
    let result;
    if (rpc.method === 'initialize') {
      result = handshake === 'invalid' ? { userAgent: 7 } : { userAgent: handshake };
    } else if (rpc.method === 'initialized' && earlyAccountUpdate) {
      emit({ method: 'account/updated', params: earlyAccountUpdate });
    } else if (rpc.method === 'account/read') {
      result = fixture.accountSnapshot;
    } else if (rpc.method === 'thread/start' || rpc.method === 'thread/resume') {
      const thread = rpc.method === 'thread/resume' ? history.get(p.threadId) :
        { id: 'thread-' + (history.size + 1), cwd: p.cwd, ephemeral: false, status: { type: 'idle' }, turns: [] };
      thread.status = { type: 'idle' };
      history.set(thread.id, thread);
      result = { thread, cwd: p.cwd, sandbox: { type: 'readOnly' }, approvalPolicy: p.approvalPolicy, approvalsReviewer: 'user' };
    } else if (rpc.method === 'thread/read') {
      result = { thread: history.get(p.threadId) };
    } else if (rpc.method === 'thread/list') {
      result = { data: [...history.values()].filter(t => t.cwd === p.cwd && (!p.includedThreadIds || p.includedThreadIds.includes(t.id))) };
    } else if (rpc.method === 'turn/start') {
      const thread = history.get(p.threadId), turn = { id: 'turn-' + thread.id, status: 'inProgress', items: [] };
      thread.status = { type: 'active' };
      thread.turns.push(turn);
      emit({ method: 'turn/started', params: { threadId: thread.id, turn } });
      result = { turn };
    }
    if (result) {
      const reply = () => emit({ id: rpc.id, result });
      if (rpc.method === 'initialize' && handshake === 'hold') initReply = reply;
      else if (rpc.method === 'turn/start' && fixture.holdTurnStart) {
        const hold = fixture.holdTurnStart;
        fixture.holdTurnStart = undefined;
        hold(reply);
      } else queueMicrotask(reply);
    }
    if (fixture.holdReply !== undefined && rpc.id === fixture.holdReply) writeCallback = callback;
    else callback();
    sent.emit('frame', rpc);
    return true;
  };
  children.push(fixture);
  return connection;
}

async function setup(t, { plans = [], timing = {}, dieDuringValidation = false, holdSpawn, verifyIdentity, autoStart = true,
  nativeProtocol = protocol, rpcWaitMs = 25 } = {}) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'bridge-recovery-test-')));
  const children = [];
  const history = new Map([['saved', { id: 'saved', cwd, ephemeral: false, status: { type: 'notLoaded' }, turns: [] }]]);
  const boundary = await createBoundary({ allowedRoots: [cwd], nativeFields: fields });
  const pairing = createBrowserApproval();
  const controller = new NativeController({
    spawnConnection: async signal => {
      signal.throwIfAborted();
      if (holdSpawn) await holdSpawn(children.length);
      return nativeFixture(children, history, plans[children.length]);
    },
    makeBridge: connection => new Bridge({ connection, protocol: nativeProtocol, boundary, idKey, waitMs: rpcWaitMs, verifyBrowserApproval: pairing.verify }),
    validateInitialization: result => {
      if (dieDuringValidation && result?.userAgent === 'die') children.at(-1).eof();
      return typeof result?.userAgent === 'string';
    },
    verifyIdentity,
    timing: { backoffMs: [2, 4, 8], closeMs: 600, initializeMs: 500, ...timing }
  });
  t.after(async () => {
    const recovery = controller.stop();
    for (const fixture of children) fixture.finish();
    await recovery;
    await rm(cwd, { recursive: true, force: true });
  });
  if (autoStart) await controller.start();
  const status = () => controller.capture().queryStatus({ method: 'bridge/status' });
  return { controller, children, cwd, status, pairing };
}

async function until(read, matches) {
  for (let tries = 0; tries < 500; tries++) {
    const value = await read();
    if (matches(value)) return value;
    await delay(2);
  }
  assert.fail('Fixture did not reach the expected state');
}
const recovery = response => response.result.recovery;
const atPhase = (status, phase) => until(status, value => recovery(value).phase === phase);
const atState = (status, state) => until(status, value => recovery(value).state === state);

const routingReady = { authMode: 'chatgpt', planType: 'plus', reason: 'workspaceRoutingReady' };
const accountSnapshot = { account: { type: 'chatgpt', planType: 'plus', email: null }, userId: 'synthetic-owner',
  requiresOpenaiAuth: true };
const routingProtocol = { ...protocol, supportsWorkspaceRoutingReady: true, events: [...events, 'account/updated'],
  params: (method, params) => method === 'account/read' ? params.refreshToken === false : protocol.params(method, params),
  notification: (method, params) => method === 'account/updated'
    ? [undefined, null, 'unknown', 'workspaceRoutingReady'].includes(params.reason) : protocol.notification(method, params) };
const accountNotice = (fixture, params = routingReady) => fixture.emit({ method: 'account/updated', params });
const startupRoutingProtocol = { ...routingProtocol, supportsWorkspaceRoutingReady: false, supportsStartupWorkspaceRouting: true };
const startupNotice = { authMode: 'chatgpt', planType: 'plus' };
const routedAccount = { ...accountSnapshot, workspaceRouting: { chatgptAccountId: 'synthetic-workspace',
  backendOrigin: 'https://example.invalid', accountRoutingOverride: 'NO_CONSTRAINT' } };

test('startup account routing waits for the reasonless native notice before publishing', async t => {
  for (const early of [true, false]) await t.test(early ? 'notice before account read' : 'notice after account read', async t => {
    const { controller, children, status } = await setup(t, { nativeProtocol: startupRoutingProtocol, autoStart: false,
      plans: [{ earlyAccountUpdate: early ? startupNotice : undefined, autoClose: true }] });
    const starting = controller.start();
    const readAt = index => until(() => children[0]?.frames.filter(frame => frame.method === 'account/read')[index], Boolean);
    const first = await readAt(0);
    children[0].emit({ id: first.id, result: routedAccount });
    await delay(0);
    assert.throws(() => controller.capture(), /unavailable/);
    if (!early) accountNotice(children[0], startupNotice);
    const second = await readAt(1);
    assert.deepEqual([first.params, second.params], [{ refreshToken: false }, { refreshToken: false }]);
    assert.throws(() => controller.capture(), /unavailable/);
    children[0].emit({ id: second.id, result: routedAccount });
    await starting;
    const response = await status();
    assert.equal(response.epoch, children[0].connection.epoch);
    assert.equal(response.result.ready, true);
    assert.equal(response.result.recovery.attempts, 0);
    assert.deepEqual(children[0].signals, []);
    await assert.rejects(controller.capture().bridge.query({ expectedEpoch: response.epoch, method: 'account/read', params: {} }),
      { code: 'requestRejected' });
  });
});

test('startup account routing handles an unselected workspace and rejects unverified routing', async t => {
  const cases = [
    { label: 'no selected workspace', initial: accountSnapshot, ready: true },
    { label: 'selected workspace without its startup notice', initial: routedAccount },
    { label: 'same owner switched workspace', initial: routedAccount, notice: startupNotice,
      current: { ...routedAccount, workspaceRouting: { ...routedAccount.workspaceRouting, chatgptAccountId: 'other-workspace' } } },
    { label: 'explicit unknown reason', initial: routedAccount, notice: { ...startupNotice, reason: 'unknown' } }
  ];
  for (const { label, initial, notice, current, ready } of cases) await t.test(label, async t => {
    const { controller, children } = await setup(t, { nativeProtocol: startupRoutingProtocol, autoStart: false,
      plans: [{ autoClose: true }] });
    const starting = controller.start();
    const result = ready ? starting : assert.rejects(starting, /failed to initialize/);
    const readAt = index => until(() => children[0]?.frames.filter(frame => frame.method === 'account/read')[index], Boolean);
    const first = await readAt(0);
    const [child] = children;
    child.emit({ id: first.id, result: initial });
    if (notice) accountNotice(child, notice);
    if (current) child.emit({ id: (await readAt(1)).id, result: current });
    await result;
    if (ready) assert.equal(controller.capture().bridge.epoch, child.connection.epoch);
    else {
      assert.throws(() => controller.capture(), /unavailable/);
      assert.equal(child.connection.reason, 'native-account-scope-changed');
    }
  });
});

test('B2-R2 confirms startup routing readiness before publishing the same native generation', async t => {
  const { controller, children } = await setup(t, { nativeProtocol: routingProtocol, autoStart: false,
    plans: [{ earlyAccountUpdate: routingReady, autoClose: true }] });
  const starting = controller.start();
  const frame = await until(() => children[0]?.frames.find(frame => frame.method === 'account/read'), Boolean);
  assert.throws(() => controller.capture(), /unavailable/);
  children[0].emit({ id: frame.id, result: accountSnapshot });
  await starting;
  assert.equal(controller.capture().bridge.epoch, children[0].connection.epoch);
  assert.equal(children.length, 1);
  assert.deepEqual(children[0].signals, []);
});

test('B2-R2 keeps two active Thread scopes and their approval across verified routing readiness', async t => {
  const { controller, children, cwd, status } = await setup(t, { nativeProtocol: routingProtocol, rpcWaitMs: 1000 });
  const { bridge } = controller.capture(), epoch = bridge.epoch, first = children[0];
  const call = (method, params, requestKey) => bridge.call({ method, params, requestKey, expectedEpoch: epoch });
  const makeActive = async key => {
    const thread = (await call('thread/start', { cwd }, 'thread-' + key)).result.thread;
    const { result: { turn } } = await call('turn/start', { threadId: thread.id, input }, 'turn-' + key);
    return { threadId: thread.id, turnId: turn.id };
  };
  const a = await makeActive('a'), b = await makeActive('b');
  first.emit({ method: command, id: 77, params: { ...b, command: 'synthetic command' } });
  const read = ({ threadId }, cursor) => bridge.receive({ epoch, threadId, cursor, waitMs: 0 });
  const aBefore = await read(a), bBefore = await read(b);
  const approval = { epoch, threadId: b.threadId, requestHandle: bBefore.pendingRequests[0].requestHandle,
    result: { decision: 'decline' } };
  accountNotice(first);
  accountNotice(first); // Identical notices share the pending corroboration.
  await until(() => first.frames.some(frame => frame.method === 'account/read'), Boolean);
  const reads = first.frames.filter(frame => frame.method === 'account/read');
  assert.equal(reads.length, 1);
  assert.deepEqual(reads[0].params, { refreshToken: false });
  const eventRead = read(a, aBefore.nextCursor);
  const responding = bridge.respond(approval);
  assert.equal(first.frames.some(frame => frame.id === 77), false);
  first.emit({ id: reads[0].id, result: accountSnapshot });
  assert.equal((await eventRead).epoch, epoch);
  assert.equal((await responding).state, 'forwarded');
  assert.equal((await read(b, bBefore.nextCursor)).epoch, epoch);
  assert.equal((await bridge.respond(approval)).state, 'alreadyResponded');
  for (const active of [a, b]) {
    const result = await bridge.query({ expectedEpoch: epoch, method: 'thread/read', params: { threadId: active.threadId } });
    assert.equal(result.result.thread.status.type, 'active');
  }
  assert.equal((await status()).result.recovery.attempts, 0);
  assert.ok(!JSON.stringify(await status()).includes(accountSnapshot.userId));
  await assert.rejects(bridge.query({ expectedEpoch: epoch, method: 'account/read', params: {} }), { code: 'requestRejected' });
  assert.equal(children.length, 1);
  assert.equal(first.frames.filter(frame => frame.id === 77).length, 1);
  assert.deepEqual(first.signals, []);
});

test('B2-R2 retires unproved account notices, revokes old scope and never replays a dispatched write', async t => {
  const cases = [
    { label: 'old schema without reason', legacy: true, notice: { authMode: null, planType: null } },
    { label: 'old permissive schema with extra reason', legacy: true },
    { label: 'reasonless notice after compatible startup', startupCompatible: true, notice: startupNotice },
    { label: 'missing reason', notice: { authMode: 'chatgpt', planType: 'plus' } },
    { label: 'unknown', notice: { ...routingReady, reason: 'unknown' } },
    { label: 'invalid enum', notice: { ...routingReady, reason: 'future' } },
    { label: 'inconsistent mode', notice: { ...routingReady, authMode: 'apikey' } },
    { label: 'inconsistent plan', snapshot: { ...accountSnapshot, account: { ...accountSnapshot.account, planType: 'free' } } },
    { label: 'missing owner', snapshot: { ...accountSnapshot, userId: null } },
    { label: 'changed owner', snapshot: { ...accountSnapshot, userId: 'new-owner' }, verified: true }
  ];
  for (const { label, legacy, startupCompatible, notice, snapshot, verified } of cases) await t.test(label, async t => {
    const nativeProtocol = startupCompatible ? startupRoutingProtocol : legacy
      ? { ...routingProtocol, supportsWorkspaceRoutingReady: false } : routingProtocol;
    const { controller, children, cwd, status } = await setup(t, { rpcWaitMs: 1000, nativeProtocol,
      plans: [{ autoClose: true, initialAccountSnapshot: accountSnapshot }, { autoClose: true, initialAccountSnapshot: accountSnapshot }] });
    const { bridge } = controller.capture(), epoch = bridge.epoch, first = children[0];
    const call = (method, params, requestKey) => bridge.call({ method, params, requestKey, expectedEpoch: epoch });
    const threadId = (await call('thread/start', { cwd }, 'thread')).result.thread.id;
    const turnId = (await call('turn/start', { threadId, input }, 'turn')).result.turn.id;
    first.emit({ method: command, id: 79, params: { threadId, turnId, command: 'synthetic' } });
    const before = await bridge.receive({ epoch, threadId, waitMs: 0 });
    if (verified) {
      first.accountSnapshot = accountSnapshot;
      accountNotice(first);
      await bridge.verifyAccountRouting();
    }
    first.accountSnapshot = snapshot;
    const pending = Promise.withResolvers();
    first.sent.on('frame', frame => { if (frame.method === 'turn/steer') pending.resolve(); });
    const writing = call('turn/steer', { threadId, expectedTurnId: turnId, input }, 'held');
    await pending.promise;
    accountNotice(first, notice);
    const receipt = await writing;
    assert.equal(receipt.state, 'unknown');
    assert.ok(receipt.rpcId);
    await assert.rejects(bridge.receive({ epoch, threadId, cursor: before.nextCursor, waitMs: 0 }), { code: 'scopeRejected' });
    assert.equal((await bridge.respond({ epoch, threadId, requestHandle: before.pendingRequests[0].requestHandle,
      result: { decision: 'decline' } })).state, 'stale');
    const next = await until(status, response => response.result.ready && response.epoch !== epoch);
    assert.equal(next.result.recovery.previousEpoch, epoch);
    assert.equal(next.result.rpcCapacity.threads.admitted, 0);
    assert.deepEqual(first.signals, ['SIGTERM']);
    assert.equal(children[1].frames.filter(frame => frame.method?.startsWith('turn/')).length, 0);
  });
});

async function rpcResult(location, initial, receive, expectedState = 'ok') {
  const states = ['ok', 'pending', 'partial', 'error', 'unknown', 'stale'];
  const safeId = id => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id) ? id : '<unavailable>';
  let response, epoch, rpcId;
  const fail = reason => {
    const state = states.includes(response?.state) ? response.state : '<unavailable>';
    assert.fail(`${location}: ${reason} (state=${state}, epoch=${safeId(epoch)}, rpcId=${safeId(rpcId)})`);
  };
  try { response = await initial; }
  catch { fail('initial exchange failed'); }
  ({ epoch, rpcId } = response ?? {});
  if (response?.state === 'pending' && (safeId(epoch) === '<unavailable>' || safeId(rpcId) === '<unavailable>')) {
    fail('pending response omitted valid correlation');
  }
  const signal = AbortSignal.timeout(2500);
  for (let poll = 0; response?.state === 'pending' && poll < 8; poll++) {
    try { response = await receive({ epoch, rpcId, waitMs: 250 }, signal); }
    catch { fail(signal.aborted ? 'RPC polling deadline reached' : 'codex_receive failed'); }
    if (response?.epoch !== epoch || response?.rpcId !== rpcId) fail('RPC correlation changed');
  }
  if (response?.state !== expectedState) fail(response?.state === 'pending' ? 'RPC still pending after 8 polls' : `expected terminal ${expectedState}`);
  if (expectedState === 'ok' && !response.result) fail('ok response did not contain a result');
  return response.result;
}

test('same MCP listener pins exchanges to their original native generation through recovery', { timeout: 15000 }, async t => {
  const { controller, children, cwd, pairing } = await setup(t, { plans: [{}, { handshake: 'hold' }],
    timing: { closeMs: 2000, initializeMs: 3000 } });
  const token = randomBytes(32).toString('base64url');
  let observeCapture;
  const approvalHtml = await readFile(new URL('../src/approval.html', import.meta.url), 'utf8');
  const server = await startMcp({ capture: () => {
    const captured = controller.capture();
    observeCapture?.(captured);
    observeCapture = undefined;
    return captured;
  }, token, port: 0, approvalHtml });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = new URL(`http://127.0.0.1:${server.address().port}/mcp`);
  const headers = {
    'x-codex-bridge-token': token, 'mcp-protocol-version': '2025-06-18',
    accept: 'application/json, text/event-stream', 'content-type': 'application/json'
  };
  let requestId = 0, key = 0;
  const body = (method, params) => JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params });
  const post = async (method, params, signal) => {
    const response = await fetch(url, { method: 'POST', headers, body: body(method, params), signal });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  const tool = async (name, args, signal) => (await post('tools/call', { name, arguments: args }, signal)).structuredContent;
  const status = () => tool('codex_query', { method: 'bridge/status' });
  const call = (epoch, method, params, requestKey = 'key-' + ++key) => tool('codex_call', { method, params, expectedEpoch: epoch, requestKey });
  const receive = (args, signal) => tool('codex_receive', args, signal);
  const [old] = children;
  const initial = await status(), epoch = initial.epoch;
  const tools = await post('tools/list');
  const resources = await post('resources/list');
  const { thread: { id: threadId } } = await rpcResult('first thread/start', call(epoch, 'thread/start', { cwd }, 'thread-key'), receive);
  const { thread: { id: other } } = await rpcResult('second thread/start', call(epoch, 'thread/start', { cwd }), receive);
  const turnReplyAllowed = Promise.withResolvers();
  old.holdTurnStart = reply => { void turnReplyAllowed.promise.then(reply); };
  const initialTurn = await call(epoch, 'turn/start', { threadId, input });
  assert.equal(initialTurn.state, 'pending');
  let turnPolls = 0;
  const { turn: { id: turnId } } = await rpcResult('held turn/start', initialTurn, (args, signal) => {
    assert.equal(args.epoch, epoch);
    assert.equal(args.rpcId, initialTurn.rpcId);
    const poll = receive(args, signal);
    if (++turnPolls === 1) turnReplyAllowed.resolve();
    return poll;
  });
  assert.ok(turnPolls >= 1);
  assert.equal(old.frames.filter(frame => frame.method === 'turn/start').length, 1);
  const approvalId = 71;
  old.emit({ id: approvalId, method: command, params: { threadId, turnId, command: 'synthetic', cwd } });
  const before = await receive({ epoch, threadId, waitMs: 0 });
  const [{ requestHandle }] = before.pendingRequests;

  old.emit({ method: 'item/completed', params: { threadId: other, turnId: 'fixture-turn' } });
  assert.equal((await receive({ epoch, threadId: other, waitMs: 0 })).threadFault.method, 'item/completed');
  assert.equal((await status()).result.ready, true);
  assert.equal(children.length, 1);

  const pending = await call(epoch, 'turn/steer', { threadId, expectedTurnId: turnId, input });
  assert.equal(pending.state, 'pending');
  const waitingCaptured = Promise.withResolvers();
  observeCapture = waitingCaptured.resolve;
  const waiting = receive({ epoch, rpcId: pending.rpcId, waitMs: 5000 });
  await waitingCaptured.promise;
  old.holdReply = approvalId;
  const onWire = Promise.withResolvers();
  old.sent.on('frame', message => { if (message.id === approvalId) onWire.resolve(); });
  const reply = tool('codex_respond', { epoch, threadId, requestHandle, result: { decision: 'decline' } });
  await onWire.promise;

  const pinned = Promise.withResolvers(), delayedReply = Promise.withResolvers();
  observeCapture = pinned.resolve;
  const delayed = request(url, { method: 'POST', headers }, response => {
    let json = '';
    response.on('data', chunk => { json += chunk; });
    response.on('end', () => {
      try { delayedReply.resolve(JSON.parse(json).result.structuredContent); }
      catch (error) { delayedReply.reject(error); }
    });
  });
  delayed.on('error', delayedReply.reject);
  t.after(() => delayed.destroy());
  delayed.write('{');
  const oldCapture = await pinned.promise;

  old.eof();
  old.eof();
  old.child.exitCode = 23;
  old.child.emit('exit', 23, null);
  const closing = await atPhase(status, 'wait-close');
  assert.equal(closing.epoch, epoch);
  assert.equal(closing.result.ready, false);
  assert.equal(recovery(closing).exit, null);
  assert.equal(children.length, 1);
  assert.equal((await call(epoch, 'thread/start', { cwd }, 'thread-key')).state, 'error');
  assert.equal((await reply).state, 'unknown');
  assert.equal((await waiting).state, 'unknown');
  old.finishWrite();
  const steer = old.frames.find(frame => frame.method === 'turn/steer');
  old.emit({ id: steer.id, result: { turnId } });
  assert.equal((await receive({ epoch, rpcId: pending.rpcId, waitMs: 0 })).state, 'unknown');
  assert.equal((await tool('codex_respond', { epoch, threadId, requestHandle, result: { decision: 'decline' } })).state, 'unknown');

  old.finish(23);
  const starting = await atPhase(status, 'initialize');
  assert.equal(starting.epoch, epoch);
  assert.equal(recovery(starting).exit.exitCode, 23);
  const replacement = await until(() => children[1], child => child?.frames.length === 1);
  assert.equal((await call(epoch, 'thread/start', { cwd })).state, 'error');
  assert.deepEqual(replacement.frames.map(frame => frame.method), ['initialize']);
  replacement.finishInit();
  const recovered = await atState(status, 'ready'), next = recovered.epoch;
  assert.notEqual(next, epoch);
  assert.equal(recovery(recovered).previousEpoch, epoch);
  assert.equal(recovery(recovered).disconnect.reason, 'native-eof');
  assert.equal(recovery(recovered).exit.exitCode, 23);
  assert.equal(recovery(recovered).attempts, 1);
  assert.equal(children.length, 2);
  assert.equal(old.kills(), 1);
  assert.equal(recovery(await oldCapture.queryStatus({ method: 'bridge/status' })).state, 'retired');
  assert.deepEqual(await post('tools/list'), tools);
  assert.deepEqual(await post('resources/list'), resources);

  delayed.end(body('tools/call', { name: 'codex_call', arguments: {
    method: 'thread/start', expectedEpoch: next, requestKey: 'delayed-from-old-http', params: { cwd }
  } }).slice(1));
  assert.match((await delayedReply.promise).error.message, /Stale epoch/);
  assert.equal((await call(epoch, 'thread/start', { cwd }, 'thread-key')).state, 'error');
  assert.equal((await receive({ epoch, rpcId: pending.rpcId, waitMs: 0 })).state, 'error');
  assert.equal((await receive({ epoch: next, rpcId: pending.rpcId, waitMs: 0 })).state, 'error');
  assert.deepEqual(replacement.frames.map(frame => frame.method), ['initialize', 'initialized']);

  const detail = async keyEpoch => {
    const scope = { epoch: next, threadId, requestHandle };
    const key = pairing.issueKey({ ...scope, epoch: keyEpoch });
    const proof = createHmac('sha256', Buffer.from(key, 'hex')).update(canonicalJson([
      'codex-bridge/browser-approval/v3', 'detail', scope.epoch, scope.threadId, scope.requestHandle
    ])).digest('hex');
    return (await post('tools/call', { name: 'codex_approval_detail',
      arguments: { ...scope, proof } }))._meta.approvalCard;
  };
  assert.equal((await detail(epoch)).error.code, 'invalidProof');
  assert.equal((await detail(next)).state, 'stale');
  await rpcResult('retired thread/resume', call(next, 'thread/resume', { threadId }), receive, 'error');
  assert.ok(replacement.frames.every(frame => frame.method !== 'thread/resume'));
  const saved = await rpcResult('saved thread/read',
    tool('codex_query', { method: 'thread/read', expectedEpoch: next, params: { threadId: 'saved' } }), receive);
  assert.equal(saved.thread.status.type, 'notLoaded');
  await rpcResult('saved thread/resume', call(next, 'thread/resume', { threadId: 'saved' }), receive);
  const fresh = await rpcResult('replacement thread/start', call(next, 'thread/start', { cwd }, 'thread-key'), receive);
  assert.notEqual(fresh.thread.id, threadId);
  assert.equal((await receive({ epoch: next, threadId: fresh.thread.id, cursor: before.nextCursor, waitMs: 0 })).state, 'error');
  assert.equal(replacement.frames.filter(frame => frame.method === 'thread/resume').length, 1);
});

test('native identity veto before spawn or after initialize cannot publish a new generation', async t => {
  for (const afterInitialize of [false, true]) {
    let replaced = false;
    const drift = () => { if (replaced) throw new NativeIdentityError('native-identity-mismatch'); };
    const { children, controller, cwd, status } = await setup(t, { plans: [{}, { autoClose: true }],
      ...(afterInitialize ? { verifyIdentity: drift } : { holdSpawn: drift }) });
    const original = await status(), epoch = original.epoch;
    const old = children[0], bridge = controller.capture().bridge;
    const receive = args => bridge.receive(args);
    assert.equal(original.result.bridgeVersion, pkg.version);
    assert.equal(old.frames[0].params.clientInfo.version, pkg.version);
    const started = await rpcResult('start before identity drift', bridge.call({
      method: 'thread/start', expectedEpoch: epoch, requestKey: 'start-before-drift', params: { cwd }
    }), receive);
    const threadId = started.thread.id;
    const window = await receive({ epoch, threadId, waitMs: 0 });
    assert.ok(window.nextCursor);
    const dispatched = Promise.withResolvers();
    old.holdTurnStart = () => dispatched.resolve();
    const write = bridge.call({ method: 'turn/start', expectedEpoch: epoch, requestKey: 'pending-during-drift',
      params: { threadId, input } });
    await dispatched.promise;
    replaced = true;
    old.eof();
    old.finish();
    const receipt = await write;
    assert.ok(receipt.rpcId);
    await rpcResult('dispatched write during identity drift', Promise.resolve(receipt), receive, 'unknown');
    assert.equal((await receive({ epoch, rpcId: receipt.rpcId, waitMs: 0 })).state, 'unknown');
    await assert.rejects(receive({ epoch, threadId, cursor: window.nextCursor, waitMs: 0 }), /Native connection not ready/);
    const failure = await atState(status, 'failed');
    assert.equal(failure.epoch, original.epoch);
    assert.equal(failure.result.ready, false);
    assert.equal(recovery(failure).failure, 'native-identity-mismatch');
    assert.equal(recovery(failure).attempts, 1);
    assert.equal(children.length, afterInitialize ? 2 : 1);
    if (afterInitialize) assert.equal(children[1].kills(), 1);
  }
});

test('recovery retires failed candidates before retry and exhausts the attempt budget', async t => {
  const { children, status } = await setup(t, { plans: [{}, { handshake: 'invalid' },
    { handshake: 'hold', autoClose: true }, { handshake: 'die', autoClose: true }],
    timing: { initializeMs: 45 }, dieDuringValidation: true });
  const epoch = children[0].connection.epoch;
  children[0].eof();
  children[0].finish(2);
  const invalid = await until(status, value => recovery(value).lastAttempt?.reason === 'schema-mismatch');
  assert.equal(invalid.epoch, epoch);
  assert.equal(recovery(invalid).lastAttempt.exit, null);
  assert.equal(children.length, 2);
  assert.equal(children[1].kills(), 1);
  children[1].finish(9);
  const timedOut = await until(status, value => recovery(value).lastAttempt?.reason === 'initialization-failed');
  assert.equal(timedOut.epoch, epoch);
  assert.equal(recovery(timedOut).lastAttempt.disconnect.reason, 'native-initialize-failed');
  const failed = await atState(status, 'failed');
  assert.equal(failed.epoch, epoch);
  assert.equal(recovery(failed).failure, 'attempts-exhausted');
  assert.equal(recovery(failed).attempts, 3);
  assert.equal(recovery(failed).lastAttempt.reason, 'candidate-disconnected');
  assert.equal(recovery(failed).lastAttempt.exit.signal, 'SIGTERM');
  assert.equal(children.length, 4);
});

test('unconfirmed child close blocks all recovery, including a later close', async t => {
  const { children, status } = await setup(t, { timing: { closeMs: 25 } });
  const [owned] = children;
  owned.eof();
  owned.child.exitCode = 17;
  const failed = await atState(status, 'failed');
  assert.equal(recovery(failed).failure, 'close-unconfirmed');
  assert.equal(recovery(failed).attempts, 0);
  assert.equal(recovery(failed).exit, null);
  assert.equal(children.length, 1);
  owned.finish(17);
  await delay(20);
  assert.equal(recovery(await status()).exit.exitCode, 17);
  assert.equal(children.length, 1);
});

test('exit retires the connection before stdio EOF and recovery waits for child close', async t => {
  const { children, status, controller } = await setup(t);
  const [owned] = children;
  const epoch = owned.connection.epoch;
  owned.child.emit('exit', 23, null);
  const waiting = await atPhase(status, 'wait-close');
  assert.equal(waiting.epoch, epoch);
  assert.equal(waiting.result.ready, false);
  assert.equal(recovery(waiting).disconnect.reason, 'native-process-exited');
  assert.equal(recovery(waiting).disconnect.exitCode, 23);
  assert.equal(recovery(waiting).exit, null);
  assert.equal(recovery(waiting).attempts, 0);
  assert.equal(owned.kills(), 0);
  await assert.rejects(controller.capture().bridge.call({ method: 'thread/start', params: {}, expectedEpoch: epoch, requestKey: 'old' }),
    /Native connection not ready/);
  owned.eof();
  await delay(15);
  assert.equal(children.length, 1);
  assert.equal(recovery(await status()).disconnect.reason, 'native-process-exited');
  owned.finish(23);
  const restored = await atState(status, 'ready');
  assert.notEqual(restored.epoch, epoch);
  assert.equal(recovery(restored).exit.exitCode, 23);
  assert.equal(children.length, 2);
});

test('a quick disconnect after a successful recovery does not reset the budget', async t => {
  const { children, status } = await setup(t, { timing: { backoffMs: [2, 4] } });
  for (let generation = 0; generation < 3; generation++) {
    children[generation].eof();
    children[generation].finish(1);
    const result = await atState(status, generation === 2 ? 'failed' : 'ready');
    assert.equal(recovery(result).attempts, Math.min(generation + 1, 2));
  }
  assert.equal(children.length, 3);
});

test('a generation that stays ready through the stability interval receives a fresh budget', async t => {
  const { children, status } = await setup(t, { timing: { backoffMs: [2], stableMs: 25 } });
  children[0].eof();
  children[0].finish(1);
  assert.equal(recovery(await atState(status, 'ready')).attempts, 1);
  await delay(35);
  children[1].eof();
  children[1].finish(1);
  assert.equal(recovery(await atState(status, 'ready')).attempts, 1);
  assert.equal(children.length, 3);
});

for (const phase of ['wait-close', 'backoff', 'initialize']) {
  test(`shutdown cancels recovery during ${phase}`, async t => {
    const { children, controller, status } = await setup(t, { plans: [{}, { handshake: 'hold' }],
      timing: { backoffMs: [phase === 'backoff' ? 100 : 2], initializeMs: 1000 } });
    children[0].eof();
    if (phase !== 'wait-close') children[0].finish(1);
    await atPhase(status, phase);
    if (phase === 'initialize') await until(() => children[1], child => !!child?.frames.length);
    const stopping = controller.stop();
    const owned = phase === 'initialize' ? children[1] : children[0];
    if (phase !== 'backoff') {
      assert.equal(recovery(await status()).state, 'stopping');
      assert.equal(await beforeConfirmation(stopping), 'unconfirmed');
      owned.finish(1);
    }
    assert.deepEqual(await stopping, { state: 'stopped' });
    assert.equal(recovery(await status()).state, 'stopped');
    assert.equal(children.length, phase === 'initialize' ? 2 : 1);
    if (phase === 'initialize') {
      assert.equal(children[1].connection.state, 'closed');
      assert.equal(children[1].kills(), 1);
    }
  });
}

const beforeConfirmation = stopping => Promise.race([stopping, delay(0, 'unconfirmed')]);

test('stop closes writes immediately and shares one promise until child close is confirmed', async t => {
  const { controller, children, status } = await setup(t);
  const [owned] = children;
  const stop = controller.stop();
  assert.equal(controller.stop(), stop);
  assert.equal(owned.connection.state, 'closed');
  assert.deepEqual(owned.signals, ['SIGTERM']);
  owned.child.emit('exit', 0, null);
  assert.equal(recovery(await status()).state, 'stopping');
  assert.equal(await beforeConfirmation(stop), 'unconfirmed');
  owned.finish();
  assert.deepEqual(await stop, { state: 'stopped' });
  assert.equal(controller.stop(), stop);
  assert.equal(owned.connection.childExit.exitCode, 0);
  assert.equal(recovery(await status()).state, 'stopped');
  assert.equal(owned.unrefs(), 0);
});

test('kill false and no close ends shutdown as a bounded failure', async t => {
  const { controller, children, status } = await setup(t, { plans: [{ killResult: false }], timing: { closeMs: 40 } });
  const [owned] = children;
  const stop = controller.stop();
  assert.equal(await beforeConfirmation(stop), 'unconfirmed');
  const failed = { state: 'failed', reason: 'shutdown-close-unconfirmed' };
  assert.deepEqual(await stop, failed);
  assert.equal(owned.connection.childExit, null);
  assert.deepEqual(owned.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(owned.unrefs(), 1);
  assert.equal(recovery(await status()).failure, failed.reason);
  owned.finish(1);
  assert.equal(controller.stop(), stop);
  assert.deepEqual(await controller.stop(), failed);
  assert.equal(children.length, 1);
});

for (const during of ['initial', 'recovery']) {
  test(`shutdown waits for the child returned by an in-flight ${during} spawn`, async t => {
    const initial = during === 'initial', wanted = initial ? 0 : 1;
    const entered = Promise.withResolvers(), returned = Promise.withResolvers();
    const { controller, children, status } = await setup(t, {
      autoStart: !initial,
      holdSpawn: index => {
        if (index !== wanted) return;
        entered.resolve();
        return returned.promise;
      }
    });
    let starting;
    if (initial) starting = controller.start();
    else {
      children[0].eof();
      children[0].finish(1);
    }
    await entered.promise;
    const stopping = controller.stop();
    assert.equal(await beforeConfirmation(stopping), 'unconfirmed');
    returned.resolve();
    const late = await until(() => children[wanted], child => child?.connection.state === 'closed');
    assert.deepEqual(late.frames, []);
    assert.deepEqual(late.signals, ['SIGTERM']);
    assert.equal(await beforeConfirmation(stopping), 'unconfirmed');
    late.finish(null, 'SIGTERM');
    assert.deepEqual(await stopping, { state: 'stopped' });
    await starting;
    assert.equal(children.length, wanted + 1);
    if (initial) assert.throws(() => controller.capture(), /generation unavailable/);
    else {
      assert.equal((await status()).epoch, children[0].connection.epoch);
      assert.equal(recovery(await status()).state, 'stopped');
    }
  });
}

test('a spawn returned after the shutdown deadline is cleaned up without publication', async t => {
  const entered = Promise.withResolvers(), returned = Promise.withResolvers();
  const { controller, children, status } = await setup(t, { timing: { closeMs: 30 },
    holdSpawn: index => {
      if (index !== 1) return;
      entered.resolve();
      return returned.promise;
    }
  });
  const epoch = (await status()).epoch;
  children[0].eof();
  children[0].finish(1);
  await entered.promise;
  const stop = controller.stop();
  assert.deepEqual(await stop, { state: 'failed', reason: 'shutdown-launch-unconfirmed' });
  assert.equal(children.length, 1);
  returned.resolve();
  const late = await until(() => children[1], child => child?.unrefs() === 1);
  assert.deepEqual(late.frames, []);
  assert.deepEqual(late.signals, ['SIGTERM', 'SIGKILL']);
  late.finish(null, 'SIGKILL');
  assert.equal(controller.stop(), stop);
  assert.equal((await status()).epoch, epoch);
  assert.equal(recovery(await status()).state, 'failed');
  assert.equal(children.length, 2);
});

test('stop confirms the close event of a real owned Node child before completing', { timeout: 10000 }, async t => {
  let closed = false, connection;
  const controller = new NativeController({
    spawnConnection: () => {
      const child = spawn(process.execPath, ['-e', `const rl = require('node:readline').createInterface({ input: process.stdin });
        rl.on('line', line => { const rpc = JSON.parse(line);
          if (rpc.method === 'initialize') console.log(JSON.stringify({ id: rpc.id, result: { userAgent: 'shutdown-fixture' } }));
        });`], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      child.once('close', () => { closed = true; });
      connection = new NativeConnection(child);
      return connection;
    },
    makeBridge: () => ({}),
    validateInitialization: result => result.userAgent === 'shutdown-fixture'
  });
  t.after(() => controller.stop());
  await controller.start();
  assert.equal(closed, false);
  assert.deepEqual(await controller.stop(), { state: 'stopped' });
  assert.equal(closed, true);
  assert.ok(connection.childExit);
});
