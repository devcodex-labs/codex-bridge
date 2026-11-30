import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { NativeConnection, JsonlReader, parseNative, idKey, messageKind, filteredEnvironment } from '../src/app-server.mjs';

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
  else if (m.method === 'test/bad') process.stdout.write('not json\n');
  else if (m.method === 'test/hold') { /* intentionally unresolved */ }
  else if (!m.method && /"id":9223372036854775807[,}]/.test(line)) {
    out({method:'test/replySeen',params:{decision:m.result.decision}});
  }
});`;
function fixture(t, options) {
  const child = spawn(process.execPath, ['-e', childScript], { stdio: ['pipe', 'pipe', 'pipe'] });
  const connection = new NativeConnection(child, options);
  t.after(async () => { const done = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, 'close'); connection.close(); await done; });
  return connection;
}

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

test('protocol corruption closes owned native connection', async t => {
  const c = fixture(t); await c.initialize();
  await assert.rejects(c.request('test/bad').promise, /invalid-native-frame/);
  assert.equal(c.state, 'closed');
});

test('child environment excludes tunnel and model API secrets', () => {
  assert.deepEqual(filteredEnvironment({ Path: 'bin', HOME: '/home', CODEX_HOME: '/codex', CONTROL_PLANE_API_KEY: 'a', OPENAI_API_KEY: 'b', G01_POC_TOKEN: 'c', NODE_OPTIONS: '--unsafe' }), { Path: 'bin', HOME: '/home', CODEX_HOME: '/codex' });
});
