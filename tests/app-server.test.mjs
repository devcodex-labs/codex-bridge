import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeConnection, JsonlReader, parseNative, idKey, messageKind, filteredEnvironment,
  shouldIncludeSkillDescriptions, spawnAppServer } from '../src/app-server.mjs';
import { Bridge } from '../src/bridge.mjs';

const childScript = String.raw`
const readline = require('node:readline');
const rl = readline.createInterface({input: process.stdin});
let initialized = false;
let initParams;
let first;
rl.on('line', line => {
  const m = JSON.parse(line);
  const out = x => process.stdout.write(JSON.stringify(x) + '\n');
  if (m.method === 'initialize') {
    if (initialized) process.exit(3);
    initParams = m.params;
    out({id:m.id,result:{userAgent:'fixture'}});
  } else if (m.method === 'initialized') { initialized = true; }
  else if (!initialized) process.exit(4);
  else if (m.method === 'test/initializeParams') out({id:m.id,result:initParams});
  else if (m.method === 'test/first') first = m.id;
  else if (m.method === 'test/second') {
    out({method:'turn/started',params:{threadId:'a'}});
    out({id:m.id,result:'second'});
    out({id:first,result:'first'});
    process.stdout.write('{"id":9223372036854775807,"method":"test/approval","params":{"threadId":"a"}}\n');
  } else if (m.method === 'test/error') {
    out({id:m.id,error:{code:-32602,message:'fixture rejected'}});
  } else if (m.method === 'test/exit') process.exit(0);
  else if (m.method === 'test/oversize') out({method:'fixture/unrecognized',params:{text:'x'.repeat(400)}});
  else if (m.method === 'test/truncated') process.stdout.write('{"method":', () => process.exit(7));
  else if (m.method === 'test/emit') out(m.params);
  else if (m.method === 'test/bad') process.stdout.write('not json\n');
  else if (m.method === 'test/hold') { /* intentionally unresolved */ }
  else if (!m.method && /"id":9223372036854775807[,}]/.test(line)) {
    out({method:'test/replySeen',params:{decision:m.result.decision}});
  }
});`;
function fixture(t, options) {
  const child = spawn(process.execPath, ['-e', childScript], { stdio: ['pipe', 'pipe', 'pipe'] });
  const connection = new NativeConnection(child, options);
  t.after(async () => { connection.close(); await connection.childClosed; });
  return connection;
}

test('skill descriptions only probe later stable versions when requested', { skip: process.platform === 'win32' }, async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'bridge-skill-descriptions-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const executable = join(cwd, 'codex');
  await writeFile(executable, `#!/usr/bin/env node\n${String.raw`
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync('argv.log', JSON.stringify(args) + '\n');
if (args[0] === 'features' && args[1] === 'list') {
  const listing = fs.readFileSync('features', 'utf8');
  if (listing === 'hang') setInterval(() => {}, 1000);
  else if (listing === 'fail') process.exitCode = 7;
  else process.stdout.write(listing);
} else {
  ${childScript}
}
`}`, { mode: 0o700 });
  const decide = (version, includeSkillDescriptions) => shouldIncludeSkillDescriptions({
    version, includeSkillDescriptions, executable, cwd, env: filteredEnvironment()
  });
  const invocations = async () => (await readFile(join(cwd, 'argv.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  for (const [version, preference, expected] of [
    ['codex-cli 0.176.0', undefined, true], ['codex-cli 0.180.9', true, true],
    ['codex-cli 0.180.0', false, false], ['codex-cli 0.175.9', true, false],
    ['codex-cli 0.180.0-alpha.1', true, false], ['codex-cli 0.181.0-rc.1', true, false],
    ['unknown', true, false], ['codex-cli 0.181.0', false, false]
  ]) assert.equal(await decide(version, preference), expected, version);
  await assert.rejects(invocations(), { code: 'ENOENT' });

  const row = 'omit_skill_descriptions  stable  true\n';
  const scenarios = [
    [row, true], [row.replace('true', 'false'), true], ['other_feature  stable  true\n', false],
    [row.replace('stable', 'removed'), false], [row + row, false], ['fail', false], ['hang', false]
  ];
  let includeSkillDescriptions;
  for (const [listing, expected] of scenarios) {
    await writeFile(join(cwd, 'features'), listing);
    const result = await decide('codex-cli 0.181.0', true);
    assert.equal(result, expected, listing);
    if (listing === row) includeSkillDescriptions = result;
  }
  for (const preference of [includeSkillDescriptions, includeSkillDescriptions, false]) {
    const connection = await spawnAppServer({ executable, cwd, includeSkillDescriptions: preference });
    try { await connection.initialize(); } finally { connection.close(); await connection.childClosed; }
  }
  assert.deepEqual(await invocations(), [
    ...scenarios.map(() => ['features', 'list']),
    ['--disable', 'omit_skill_descriptions', 'app-server'],
    ['--disable', 'omit_skill_descriptions', 'app-server'],
    ['app-server']
  ]);
});

function ownedChild() {
  const child = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), { destroy() {} });
  child.stdout = Object.assign(new EventEmitter(), { destroy() {} });
  child.exitCode = child.signalCode = null;
  child.kill = () => true;
  return child;
}

test('owned child close is separate from EOF, kill success and a late exit event', async () => {
  const child = ownedChild(), connection = new NativeConnection(child);
  child.stdout.emit('end');
  const first = connection.diagnostic;
  assert.equal(first.reason, 'native-eof');
  assert.equal(connection.childExit, null);
  child.exitCode = 23;
  child.emit('exit', 23, null);
  const observed = await Promise.race([connection.childClosed, Promise.resolve('waiting for close')]);
  assert.equal(observed, 'waiting for close');
  child.emit('close', 23, null);
  assert.equal((await connection.childClosed).exitCode, 23);
  assert.equal(connection.diagnostic, first);
  assert.equal(first.exitCode, undefined);
  child.emit('close', 99, 'fixture-private-value');
  assert.equal(connection.childExit.exitCode, 23);
});

test('the initialization deadline includes the initialized write callback', async () => {
  const child = ownedChild(), connection = new NativeConnection(child);
  const writeStarted = Promise.withResolvers();
  child.stdin.write = (line, callback) => {
    const request = JSON.parse(line);
    if (request.method === 'initialized') { writeStarted.resolve(callback); return true; }
    child.stdout.emit('data', Buffer.from(JSON.stringify({ id: request.id, result: { userAgent: 'fixture' } }) + '\n'));
    callback();
    return true;
  };
  const handshake = assert.rejects(connection.initialize(30), /initialization timed out/);
  const lateCallback = await writeStarted.promise;
  await handshake;
  lateCallback();
  assert.equal(connection.state, 'closed');
  assert.equal(connection.reason, 'native-initialize-failed');
  child.emit('close', null, 'SIGTERM');
  assert.equal((await connection.childClosed).signal, 'SIGTERM');
});

test('JSONL handles UTF-8 split, CRLF, multiple messages, and exact int64 IDs', () => {
  const messages = [];
  const reader = new JsonlReader((m, k) => messages.push([m, k]));
  const data = Buffer.from('{"method":"note","params":{"text":"中文🙂"}}\r\n{"id":9223372036854775807,"method":"request"}\n');
  for (const byte of data) reader.push(Buffer.from([byte]));
  reader.end();
  assert.equal(messages[0][0].params.text, '中文🙂');
  assert.equal(messages[0][1], 'notification');
  assert.equal(messages[1][1], 'request');
  assert.equal(idKey(messages[1][0].id), 'i:9223372036854775807');
  assert.equal(JSON.stringify(messages[1][0]), '{"id":9223372036854775807,"method":"request"}');
  assert.notEqual(idKey(messages[1][0].id), idKey('9223372036854775807'));
});

test('rejects malformed, oversized, invalid UTF-8, truncated frames and bad IDs', () => {
  assert.throws(() => new JsonlReader(() => {}).push(Buffer.from('oops\n')));
  assert.throws(() => new JsonlReader(() => {}, 3).push(Buffer.from('abcd')), /too large/);
  assert.throws(() => new JsonlReader(() => {}).push(Buffer.from([0xff, 10])));
  const r = new JsonlReader(() => {}); r.push(Buffer.from('{')); assert.throws(() => r.end(), /Truncated/);
  assert.throws(() => messageKind(parseNative('{"id":9223372036854775808,"result":{}}')), /Invalid native request ID/);
  assert.throws(() => messageKind({ id: 2, result: {}, error: {} }));
  assert.throws(() => messageKind({ id: 2, error: { code: 'x', message: '' } }));
});

test('native JSONL accepts exactly 4 MiB and rejects an unverified frame at 4 MiB plus one', () => {
  const limit = 4 * 1024 * 1024;
  const prefix = '{"method":"synthetic/large","params":{"text":"';
  const suffix = '"}}';
  const tail = suffix + '\n';
  const payload = Buffer.alloc(limit - Buffer.byteLength(prefix + suffix), 'x');
  const messages = [];
  const reader = new JsonlReader((message, kind) => messages.push([message.params.text.length, kind]));
  reader.push(Buffer.from(prefix)); reader.push(payload); reader.push(tail);
  assert.deepEqual(messages, [[payload.length, 'notification']]);
  reader.push(Buffer.from(prefix)); reader.push(payload); reader.push(Buffer.from('x'));
  assert.throws(() => reader.push(Buffer.from(tail)), cause => cause.reason === 'native-frame-too-large' &&
    cause.frameLimitBytes === limit && cause.frameBytes === limit + 1);
  assert.equal(messages.length, 1);
});

test('one native handshake, out-of-order RPCs, notifications and int64 approval roundtrip', async t => {
  const c = fixture(t);
  assert.throws(() => c.request('test/first'), /not ready/);
  assert.deepEqual(await c.initialize(), { userAgent: 'fixture' });
  await assert.rejects(c.initialize(), /exactly once/);
  const approval = once(c, 'request'), event = once(c, 'notification');
  const first = c.request('test/first'), second = c.request('test/second');
  assert.equal((await second.promise).result, 'second');
  assert.equal((await first.promise).result, 'first');
  assert.equal((await event)[0].params.threadId, 'a');
  const [request] = await approval;
  assert.equal(idKey(request.id), 'i:9223372036854775807');
  const observed = once(c, 'notification');
  assert.equal(await c.respond(request.id, { result: { decision: 'accept' } }, () => false), false);
  await c.respond(request.id, { result: { decision: 'decline' } });
  assert.equal((await observed)[0].params.decision, 'decline');
  assert.equal((await c.request('test/error').promise).error.code, -32602);
  assert.equal(c.pendingCount, 0);
});

test('bounded pending requests, no replay, and unknown outcome on native exit', async t => {
  const c = fixture(t, { maxPending: 2 });
  await c.initialize();
  const hold = c.request('test/hold'), end = c.request('test/exit');
  assert.throws(() => c.request('test/hold'), /capacity/);
  await assert.rejects(hold.promise, /outcome unknown/);
  await assert.rejects(end.promise, /outcome unknown/);
  assert.equal(c.state, 'closed');
  assert.equal(c.pendingCount, 0);
  assert.throws(() => c.request('test/hold'), /not ready/);
});

test('A1.2 native lanes reserve dispatch capacity and charge abandoned in-flight IDs until a reply', async t => {
  const child = ownedChild(), frames = [];
  const connection = new NativeConnection(child, { maxPending: 4 });
  t.after(() => connection.close());
  const reply = (id, result = {}) => child.stdout.emit('data', Buffer.from(JSON.stringify({ id, result }) + '\n'));
  child.stdin.write = (frame, done) => {
    const rpc = JSON.parse(frame);
    frames.push(rpc);
    if (rpc.method === 'initialize') reply(rpc.id);
    done();
    return true;
  };
  await connection.initialize();
  const reads = Array.from({ length: 3 }, () => connection.request('test/read', {}, undefined, 'query'));
  assert.throws(() => connection.request('test/read', {}, undefined, 'query'), /capacity/);
  const write = connection.request('test/write', {}, undefined, 'control');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(frames.filter(f => f.method === 'test/read').length, 3);
  assert.equal(frames.filter(f => f.method === 'test/write').length, 1);
  write.cancelWait();
  await assert.rejects(write.promise, /abandoned/);
  assert.equal(connection.pendingCount, 3);
  assert.equal(connection.rpcCapacity.abandoned, 1);
  assert.throws(() => connection.request('test/write', {}, undefined, 'control'), /capacity/);
  const late = once(connection, 'unmatchedResponse');
  reply(write.id);
  assert.deepEqual(await late, [idKey(write.id)]);
  assert.equal(connection.rpcCapacity.abandoned, 0);
  const next = connection.request('test/write', {}, undefined, 'control');
  assert.notEqual(next.id, write.id);
  await new Promise(resolve => setImmediate(resolve));
  reply(next.id, { own: true });
  for (const read of reads) reply(read.id);
  assert.deepEqual((await next.promise).result, { own: true });
  await Promise.all(reads.map(read => read.promise));
  assert.equal(connection.pendingCount, 0);
});

test('native writes carry large UTF-8 JSONL and distinguish a frame from the control lane budget', async t => {
  const child = ownedChild(), writes = [];
  const connection = new NativeConnection(child);
  t.after(() => connection.close());
  child.stdin.write = (frame, done) => {
    const rpc = JSON.parse(frame);
    if (rpc.method === 'turn/start') writes.push(Buffer.byteLength(rpc.params.input[0].text));
    if (rpc.id) child.stdout.emit('data', Buffer.from(JSON.stringify({ id: rpc.id, result: {} }) + '\n'));
    done();
    return true;
  };
  await connection.initialize();
  const send = text => connection.request('turn/start', { input: [{ type: 'text', text }] }, undefined, 'control').promise;
  await send('文'.repeat(89171) + 'x');
  await assert.rejects(send('x'.repeat(2 * 1024 * 1024)), /Native write buffer capacity exhausted before dispatch/);
  await assert.rejects(send('x'.repeat(4 * 1024 * 1024)), { reason: 'native-frame-too-large' });
  assert.deepEqual(writes, [267514]);
  assert.equal(connection.pendingCount, 0);
  assert.equal(connection.rpcCapacity.queuedBytes, 0);
});

test('A1.2 queued cancellation removes bytes without freeing a held pipe write callback', async t => {
  const child = ownedChild(), frames = [];
  const connection = new NativeConnection(child, { maxQueuedBytes: 1024 });
  t.after(() => connection.close());
  let drain;
  const reply = id => child.stdout.emit('data', Buffer.from(JSON.stringify({ id, result: {} }) + '\n'));
  child.stdin.write = (frame, done) => {
    const rpc = JSON.parse(frame);
    frames.push(rpc);
    if (rpc.method === 'initialize') reply(rpc.id);
    if (rpc.method === 'test/blocked') drain = done;
    else done();
    return true;
  };
  await connection.initialize();
  const active = connection.request('test/blocked', { data: 'x'.repeat(450) }, undefined, 'query');
  await new Promise(resolve => setImmediate(resolve));
  const actualBytes = connection.rpcCapacity.queuedBytes;
  assert.ok(actualBytes > 450);
  const rejected = connection.request('test/query-over-budget', { data: 'x'.repeat(300) }, undefined, 'query');
  await assert.rejects(rejected.promise, /buffer capacity/);
  const guard = t.mock.fn(() => true);
  const queued = connection.request('test/queued', { data: 'y'.repeat(100) }, guard, 'control');
  assert.ok(connection.rpcCapacity.queuedBytes > actualBytes);
  queued.cancelWait();
  await assert.rejects(queued.promise, /before dispatch/);
  assert.equal(connection.rpcCapacity.queuedBytes, actualBytes);
  active.cancelWait();
  await assert.rejects(active.promise, /abandoned/);
  assert.equal(connection.rpcCapacity.queuedBytes, actualBytes);
  assert.equal(connection.rpcCapacity.abandoned, 1);
  assert.equal(guard.mock.callCount(), 0);
  const next = connection.request('test/next', {}, undefined, 'control');
  drain();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(connection.rpcCapacity.queuedBytes, 0);
  assert.deepEqual(frames.slice(2).map(x => x.method), ['test/blocked', 'test/next']);
  reply(active.id); reply(next.id);
  await next.promise;
  assert.equal(connection.rpcCapacity.abandoned, 0);
});

test('native JSONL initialize advertises only the schema-gated OpenAI form opt-in', async t => {
  for (const supported of [false, true]) {
    const c = fixture(t, { openaiFormElicitation: supported });
    await c.initialize();
    const { result } = await c.request('test/initializeParams').promise;
    assert.deepEqual(result.capabilities, supported
      ? { experimentalApi: false, mcpServerOpenaiFormElicitation: true }
      : { experimentalApi: false });
  }
});

test('native JSONL initialize opts into experimental API when collaboration is enabled', async t => {
  const connection = fixture(t, { experimentalApi: true });
  await connection.initialize();
  const { result } = await connection.request('test/initializeParams').promise;
  assert.deepEqual(result.capabilities, { experimentalApi: true });
});

test('protocol corruption closes owned native connection', async t => {
  const c = fixture(t); await c.initialize();
  await assert.rejects(c.request('test/bad').promise, /invalid-native-frame/);
  assert.equal(c.state, 'closed');
});

test('transport diagnostics distinguish oversized frames and the first process termination observation', async t => {
  for (const [method, reasons] of [
    ['test/oversize', ['native-frame-too-large']],
    ['test/truncated', ['truncated-native-frame', 'native-process-exited']],
    ['test/exit', ['native-eof', 'native-process-exited']]
  ]) {
    const connection = fixture(t, { maxFrameBytes: 256 });
    await connection.initialize();
    const disconnected = once(connection, 'disconnected');
    await assert.rejects(connection.request(method).promise, /Native outcome unknown/);
    const [code, diagnostic] = await disconnected;
    assert.ok(reasons.includes(code));
    assert.equal(diagnostic, connection.diagnostic);
    assert.equal(diagnostic.stage, code === 'native-process-exited' ? 'process' : 'transport-read');
    assert.equal(new Date(diagnostic.at).toISOString(), diagnostic.at);
    if (method === 'test/oversize') assert.ok(diagnostic.frameBytes > diagnostic.frameLimitBytes);
    if (code === 'truncated-native-frame') assert.equal(diagnostic.frameBytes, 10);
    if (method === 'test/exit') assert.equal(diagnostic.frameBytes, undefined);
    assert.doesNotMatch(JSON.stringify(diagnostic), /fixture\/unrecognized|"text"/);
    connection.close('native-approval-reply-failed', { method: 'fixture/unrecognized' });
    assert.equal(connection.diagnostic, diagnostic);
  }
});

test('status after a notification failure shows only allowlisted diagnostics', async t => {
  for (const [kind, method, expected] of [
    ['schema', 'item/completed', { reason: 'native-notification-schema-mismatch', schemaKeyword: 'required', schemaField: 'completedAtMs' }],
    ['schema', 'turn/completed', { reason: 'native-notification-schema-mismatch', schemaKeyword: 'required' }],
    ['throw', 'fixture/private-method', { reason: 'native-notification-handler-failed' }]
  ]) {
    const connection = fixture(t);
    const protocol = {
      events: [method], approvals: [],
      notification: () => {
        if (kind === 'throw') throw new Error('fixture-private-message');
        return false;
      },
      notificationError: () => ({
        schemaKeyword: 'required',
        schemaField: method === 'item/completed' ? 'completedAtMs' : 'fixture-private-field'
      })
    };
    const bridge = new Bridge({ connection, protocol, boundary: { methods: [] }, idKey });
    await connection.initialize();
    const ready = await bridge.query({ method: 'bridge/status' });
    assert.equal(ready.result.nativeState, 'ready');
    assert.equal(ready.result.disconnect, null);
    await assert.rejects(connection.request('test/emit', {
      method, params: { text: 'fixture-private-payload' }
    }).promise, /Native outcome unknown/);
    const status = await bridge.query({ method: 'bridge/status' });
    assert.equal(status.epoch, ready.epoch);
    assert.equal(status.result.ready, false);
    assert.equal(status.result.nativeState, 'closed');
    const { at, ...diagnostic } = status.result.disconnect;
    assert.equal(new Date(at).toISOString(), at);
    assert.deepEqual(diagnostic, {
      ...expected, stage: 'notification', method: kind === 'throw' ? 'unknown' : method
    });
    assert.doesNotMatch(JSON.stringify(status), /fixture.private/);
  }
});

test('child environment excludes tunnel and model API secrets', () => {
  assert.deepEqual(filteredEnvironment({ Path: 'bin', HOME: '/home', CODEX_HOME: '/codex', CONTROL_PLANE_API_KEY: 'a', OPENAI_API_KEY: 'b', G01_POC_TOKEN: 'c', NODE_OPTIONS: '--unsafe' }), { Path: 'bin', HOME: '/home', CODEX_HOME: '/codex' });
});
