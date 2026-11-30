import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { NativeConnection, idKey } from '../src/app-server.mjs';
import { createBoundary } from '../src/boundary.mjs';
import { Bridge } from '../src/bridge.mjs';
import { canonicalJson, createBrowserApproval } from '../src/browser-approval.mjs';
import { startMcp } from '../src/mcp.mjs';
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

function nativeFixture(children, history, { handshake = 'ready', autoClose = false } = {}) {
  const child = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), { destroy() {} });
  child.stdout = Object.assign(new EventEmitter(), { destroy() {} });
  child.exitCode = child.signalCode = null;
  const frames = [], sent = new EventEmitter();
  const emit = message => child.stdout.emit('data', Buffer.from(JSON.stringify(message) + '\n'));
  const eof = () => child.stdout.emit('end');
  let killed = 0, initReply, writeCallback;
  const finish = (code = 0, signal = null) => {
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('close', code, signal);
  };
  child.kill = () => {
    killed++;
    if (autoClose) queueMicrotask(() => finish(null, 'SIGTERM'));
    return true;
  };
  const connection = new NativeConnection(child);
  const fixture = { child, connection, frames, sent, emit, eof, finish, kills: () => killed,
    finishInit: () => initReply?.(), finishWrite: () => writeCallback?.() };
  child.stdin.write = (frame, callback) => {
    const rpc = JSON.parse(frame);
    frames.push(rpc);
    const p = rpc.params;
    let result;
    if (rpc.method === 'initialize') {
      result = handshake === 'invalid' ? { userAgent: 7 } : { userAgent: handshake };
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
      else queueMicrotask(reply);
    }
    if (fixture.holdReply !== undefined && rpc.id === fixture.holdReply) writeCallback = callback;
    else callback();
    sent.emit('frame', rpc);
    return true;
  };
  children.push(fixture);
  return connection;
}

async function setup(t, { plans = [], timing = {}, dieDuringValidation = false } = {}) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'bridge-recovery-test-')));
  const children = [];
  const history = new Map([['saved', { id: 'saved', cwd, ephemeral: false, status: { type: 'notLoaded' }, turns: [] }]]);
  const boundary = await createBoundary({ allowedRoots: [cwd], nativeFields: fields });
  const pairing = createBrowserApproval();
  const controller = new NativeController({
    spawnConnection: async signal => {
      signal.throwIfAborted();
      return nativeFixture(children, history, plans[children.length]);
    },
    makeBridge: connection => new Bridge({ connection, protocol, boundary, idKey, waitMs: 25, verifyBrowserApproval: pairing.verify }),
    validateInitialization: result => {
      if (dieDuringValidation && result?.userAgent === 'die') children.at(-1).eof();
      return typeof result?.userAgent === 'string';
    },
    timing: { backoffMs: [2, 4, 8], closeMs: 600, initializeMs: 500, ...timing }
  });
  t.after(async () => {
    const recovery = controller.stop();
    for (const fixture of children) fixture.finish();
    await recovery;
    await rm(cwd, { recursive: true, force: true });
  });
  await controller.start();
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

test('same MCP listener pins exchanges to their original native generation through recovery', { timeout: 15000 }, async t => {
  const { controller, children, cwd, pairing } = await setup(t, { plans: [{}, { handshake: 'hold' }],
    timing: { closeMs: 2000, initializeMs: 3000 } });
  const token = randomBytes(32).toString('base64url');
  let observeCapture;
  const server = await startMcp({ capture: () => {
    const captured = controller.capture();
    observeCapture?.(captured);
    observeCapture = undefined;
    return captured;
  }, token, port: 0 });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = new URL(`http://127.0.0.1:${server.address().port}/mcp`);
  const headers = {
    'x-codex-bridge-token': token, 'mcp-protocol-version': '2025-06-18',
    accept: 'application/json, text/event-stream', 'content-type': 'application/json'
  };
  let requestId = 0, key = 0;
  const body = (method, params) => JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params });
  const post = async (method, params) => {
    const response = await fetch(url, { method: 'POST', headers, body: body(method, params) });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  const tool = async (name, args) => (await post('tools/call', { name, arguments: args })).structuredContent;
  const status = () => tool('codex_query', { method: 'bridge/status' });
  const call = (epoch, method, params, requestKey = 'key-' + ++key) => tool('codex_call', { method, params, expectedEpoch: epoch, requestKey });
  const receive = args => tool('codex_receive', args);
  const [old] = children;
  const initial = await status(), epoch = initial.epoch;
  const tools = await post('tools/list');
  const resources = await post('resources/list');
  const threadId = (await call(epoch, 'thread/start', { cwd }, 'thread-key')).result.thread.id;
  const other = (await call(epoch, 'thread/start', { cwd })).result.thread.id;
  const turnId = (await call(epoch, 'turn/start', { threadId, input })).result.turn.id;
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

  const detail = async frameEpoch => {
    const proof = createHmac('sha256', Buffer.from(pairing.pairingCode, 'hex')).update(canonicalJson([
      'codex-bridge/browser-approval/v3', 'detail', frameEpoch, threadId, requestHandle
    ])).digest('hex');
    return (await post('tools/call', { name: 'codex_approval_detail',
      arguments: { epoch: next, threadId, requestHandle, proof } }))._meta.approvalCard;
  };
  assert.equal((await detail(epoch)).error.code, 'invalidProof');
  assert.equal((await detail(next)).state, 'stale');
  assert.equal((await call(next, 'thread/resume', { threadId })).state, 'error');
  assert.ok(replacement.frames.every(frame => frame.method !== 'thread/resume'));
  const saved = await tool('codex_query', { method: 'thread/read', expectedEpoch: next, params: { threadId: 'saved' } });
  assert.equal(saved.result.thread.status.type, 'notLoaded');
  assert.equal((await call(next, 'thread/resume', { threadId: 'saved' })).state, 'ok');
  const fresh = await call(next, 'thread/start', { cwd }, 'thread-key');
  assert.notEqual(fresh.result.thread.id, threadId);
  assert.equal((await receive({ epoch: next, threadId: fresh.result.thread.id, cursor: before.nextCursor, waitMs: 0 })).state, 'error');
  assert.equal(replacement.frames.filter(frame => frame.method === 'thread/resume').length, 1);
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
    await controller.stop();
    children[0].finish(1);
    children[1]?.finishInit();
    assert.equal(recovery(await status()).state, 'stopped');
    assert.equal(children.length, phase === 'initialize' ? 2 : 1);
    if (phase === 'initialize') {
      assert.equal(children[1].connection.state, 'closed');
      assert.equal(children[1].kills(), 1);
    }
  });
}
