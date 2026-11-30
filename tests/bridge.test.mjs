import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { webcrypto } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createBoundary } from '../src/boundary.mjs';
import { PendingRequests, approvalReply } from '../src/approvals.mjs';
import { Bridge, createSanitizer } from '../src/bridge.mjs';
import { createBrowserApproval } from '../src/browser-approval.mjs';
import { loadProtocol } from '../src/protocol.mjs';

const command = 'item/commandExecution/requestApproval';
const file = 'item/fileChange/requestApproval';
const permission = 'item/permissions/requestApproval';
const elicitation = 'mcpServer/elicitation/request';
const sandboxTypes = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };
const protocolFields = new Map(Object.entries({
  'thread/start': ['cwd', 'ephemeral', 'sandbox', 'approvalPolicy', 'approvalsReviewer', 'config', 'model'],
  'thread/resume': ['threadId', 'cwd', 'sandbox', 'approvalPolicy', 'approvalsReviewer', 'config'],
  'thread/read': ['threadId', 'includeTurns'],
  'thread/list': ['cwd', 'cursor', 'limit', 'currentAccountOnly', 'includedThreadIds'],
  'thread/loaded/list': ['cursor', 'limit'], 'model/list': ['cursor', 'limit'],
  'turn/start': ['threadId', 'input', 'cwd', 'sandboxPolicy', 'approvalPolicy', 'approvalsReviewer'],
  'turn/steer': ['threadId', 'expectedTurnId', 'input'], 'turn/interrupt': ['threadId', 'turnId']
}).map(([m, f]) => [m, new Set(f)]));
const protocol = { fields: protocolFields, methods: [...protocolFields.keys()], approvals: [command, file, permission, elicitation],
  events: ['thread/started', 'turn/started', 'turn/completed', 'serverRequest/resolved', 'item/completed'],
  params: (m, p) => protocolFields.has(m) && Object.keys(p).every(k => protocolFields.get(m).has(k)),
  result: (m, r) => r && typeof r === 'object', request: m => [command, file, permission, elicitation].includes(m),
  reply: () => true, notification: m => protocol.events.includes(m) };
const idKey = id => JSON.isRawJSON(id) ? 'i:' + id.rawJSON : typeof id + ':' + id;
const nativeRequest = (id, threadId = 'a', turnId = 't', method = command) => ({ id, method, params: { threadId, turnId, command: 'echo test' } });
const turnInput = [{ type: 'text', text: 'test' }];

function pendingFixture(t, options = {}) {
  const sent = []; const admitted = new Set(['a', 'b']);
  const p = new PendingRequests({ epoch: 'e', protocol, idKey, admitted: id => admitted.has(id), send: async (id, payload) => sent.push({ id, payload }), ...options });
  t.after(() => p.disconnect());
  return { p, sent, admitted };
}
function replyArgs(requestHandle, decision = 'decline', threadId = 'a') { return { epoch: 'e', threadId, requestHandle, result: { decision } }; }

test('native approval replies restrict decisions and deny persistent/elevated grants', () => {
  assert.equal(approvalReply(command, { result: { decision: 'accept' } }).confirm, true);
  assert.equal(approvalReply(file, { result: { decision: 'cancel' } }).confirm, false);
  assert.deepEqual(approvalReply(permission, { result: { permissions: {} } }).payload, { result: { permissions: {}, scope: 'turn' } });
  assert.throws(() => approvalReply(permission, { result: { permissions: { network: { enabled: true } }, scope: 'session' } }));
  assert.throws(() => approvalReply(command, { result: { decision: 'acceptForSession' } }));
  assert.throws(() => approvalReply(elicitation, { result: { action: 'decline', content: { token: 'x' } } }));
  assert.throws(() => approvalReply(command, { result: { decision: 'accept', approvedByUser: true } }));
});

test('approval handles are scoped, non-consuming and preserve native int64 ID', async t => {
  const { p, sent } = pendingFixture(t); const id = JSON.rawJSON('9223372036854775807');
  await p.ingest(nativeRequest(id));
  const [r] = p.list('a'); assert.equal(p.list('b').length, 0); assert.deepEqual(p.list('a'), [r]);
  assert.equal((await p.respond(replyArgs(r.requestHandle, 'decline', 'b'))).state, 'stale');
  assert.equal((await p.respond({ ...replyArgs(r.requestHandle), epoch: 'old' })).state, 'stale');
  assert.equal((await p.respond(replyArgs(r.requestHandle, 'accept'))).state, 'error'); assert.equal(sent.length, 0);
  assert.equal((await p.respond(replyArgs(r.requestHandle))).state, 'forwarded');
  assert.equal(JSON.stringify(sent[0]), '{"id":9223372036854775807,"payload":{"result":{"decision":"decline"}}}');
  assert.equal((await p.respond(replyArgs(r.requestHandle))).state, 'alreadyResponded'); assert.equal(sent.length, 1);
});

test('positive approval requires local callback, simultaneous response does not send twice', async t => {
  let resolve; const { p, sent } = pendingFixture(t, { confirmLocal: () => new Promise(r => { resolve = r; }) });
  await p.ingest(nativeRequest('id')); const h = p.list('a')[0].requestHandle;
  const pending = p.respond(replyArgs(h, 'accept')); assert.equal((await p.respond(replyArgs(h, 'accept'))).state, 'pending');
  resolve(true); assert.equal((await pending).state, 'forwarded'); assert.equal(sent.length, 1);
});

test('native resolved/turn completed while local approval pending prevents late send', async t => {
  let resolve, signal; const { p, sent } = pendingFixture(t, { confirmLocal: confirmation => {
    signal = confirmation.signal;
    return new Promise(r => { resolve = r; });
  } });
  await p.ingest(nativeRequest(1)); const h = p.list('a')[0].requestHandle;
  const response = p.respond(replyArgs(h, 'accept')); p.resolved('b', 1); assert.equal(p.list('a').length, 1);
  p.resolved('a', 1); assert.equal(signal.aborted, true); resolve(true);
  assert.equal((await response).state, 'stale'); assert.equal(sent.length, 0);
  await p.ingest(nativeRequest(2)); const h2 = p.list('a')[0].requestHandle; p.completed('a', 't');
  assert.equal((await p.respond(replyArgs(h2))).state, 'stale');
});

test('unknown methods, capacity and expiration fail closed without approval', async t => {
  const { p, sent } = pendingFixture(t, { capacity: 1, ttlMs: 30 });
  assert.equal(await p.ingest(nativeRequest(1, 'a', 't', 'account/chatgptAuthTokens/refresh')), false);
  await p.ingest(nativeRequest(2)); const h = p.list('a')[0].requestHandle;
  assert.equal(await p.ingest(nativeRequest(3)), false);
  await new Promise(r => setTimeout(r, 45)); assert.equal(p.list('a').length, 0);
  assert.equal((await p.respond(replyArgs(h))).state, 'stale'); assert.equal(sent.length, 3); assert.ok(sent.every(s => s.payload.error));
});

test('reply transport failure yields unknown and never retries', async t => {
  let count = 0, failed = false; const { p } = pendingFixture(t, { send: async () => { count++; throw new Error('pipe'); } });
  p.onFailure = () => { failed = true; }; await p.ingest(nativeRequest(1)); const h = p.list('a')[0].requestHandle;
  assert.equal((await p.respond(replyArgs(h))).state, 'unknown'); assert.equal((await p.respond(replyArgs(h))).state, 'unknown');
  assert.equal(count, 1); assert.equal(failed, true);
});

class FixtureConnection extends EventEmitter {
  epoch = 'e'; state = 'ready'; history = []; threads = new Map(); sent = []; next = 0; finishEarly = false; malformedTurn = false;
  sandboxOverride;
  networkOverride;
  approvalOverride;
  reviewerOverride;
  modelOverride;
  effortOverride;
  request(method, p) {
    this.history.push({ method, p });
    const promise = Promise.resolve().then(() => {
      if (method === 'thread/start' || method === 'thread/resume') {
        const id = p.threadId ?? 'thread-' + ++this.next;
        const thread = { id, cwd: p.cwd, ephemeral: false, status: { type: 'idle' } };
        const model = p.model ?? this.threads.get(id)?.model ?? 'native-default';
        const reasoningEffort = this.effortOverride ?? p.config?.model_reasoning_effort ?? 'low';
        const networkAccess = this.networkOverride ?? p.config?.['sandbox_workspace_write.network_access'];
        this.threads.set(id, thread); this.emit('notification', { method: 'thread/started', params: { thread } });
        return { result: { thread, cwd: p.cwd, sandbox: { type: this.sandboxOverride ?? sandboxTypes[p.sandbox], networkAccess },
          approvalPolicy: this.approvalOverride ?? p.approvalPolicy, approvalsReviewer: this.reviewerOverride ?? p.approvalsReviewer,
          model: this.modelOverride ?? model, reasoningEffort } };
      }
      if (method === 'thread/read') {
        const thread = this.threads.get(p.threadId); return thread ? { result: { thread: structuredClone(thread) } } : { error: { code: -32602, message: 'not found' } };
      }
      if (method === 'thread/list') return { result: { data: [...this.threads.values()].filter(x => x.cwd === p.cwd && !x.otherAccount && (!p.includedThreadIds || p.includedThreadIds.includes(x.id))), nextCursor: null } };
      if (method === 'thread/loaded/list') return { result: { data: [...this.threads.keys()], nextCursor: null } };
      if (method === 'turn/start') {
        const thread = this.threads.get(p.threadId), turn = { id: 'turn-' + ++this.next, status: 'inProgress' };
        thread.status = { type: 'active' }; this.emit('notification', { method: 'turn/started', params: { threadId: thread.id, turn } });
        if (this.finishEarly) this.complete(thread.id, turn.id, 'failed');
        if (this.malformedTurn) return { result: {} };
        return { result: { turn } };
      }
      if (method === 'turn/steer') return { result: { turnId: p.expectedTurnId } };
      if (method === 'turn/interrupt') { this.complete(p.threadId, p.turnId, 'interrupted'); return { result: {} }; }
      if (method === 'model/list') return { result: { data: [{ apiKey: 'hidden', preview: 'private-test-secret' }] } };
      throw new Error('Unexpected fixture method');
    });
    return { id: String(this.history.length), promise };
  }
  complete(threadId, turnId, status = 'completed') {
    this.threads.get(threadId).status = { type: 'idle' };
    this.emit('notification', { method: 'turn/completed', params: { threadId, turn: { id: turnId, status } } });
  }
  async respond(id, payload) { this.sent.push({ id, payload }); }
  close() { if (this.state !== 'closed') { this.state = 'closed'; this.emit('disconnected'); } }
}
async function fixture(t, { sandbox, approvalPolicy, approvalsReviewer, networkAccess, defaultModel, defaultReasoningEffort,
  nativeProtocol = protocol, ...options } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-integrated-'))); const a = join(root, 'a'), b = join(root, 'b'), outside = join(root, 'outside');
  await Promise.all([a,b,outside].map(p => mkdir(p)));
  const boundary = await createBoundary({
    allowedRoots: [a,b], nativeFields: nativeProtocol.fields, sandbox, approvalPolicy, approvalsReviewer, networkAccess, defaultModel, defaultReasoningEffort
  });
  const connection = new FixtureConnection();
  const bridge = new Bridge({ connection, boundary, protocol: nativeProtocol, idKey, sanitize: createSanitizer(['private-test-secret']), ...options });
  t.after(async () => { connection.close(); await rm(root, { recursive: true, force: true }); });
  let next = 0; const call = (method, params, requestKey = 'k' + ++next) => bridge.call({ expectedEpoch: 'e', method, params, requestKey });
  const start = async cwd => (await call('thread/start', { cwd })).result.thread.id;
  return { bridge, connection, a, b, outside, call, start };
}

test('local full access delegates sandbox policy to native Codex within scoped sessions', async t => {
  const { bridge, connection, a, outside, start, call } = await fixture(t, { sandbox: 'danger-full-access' });
  assert.equal((await bridge.query({ method: 'bridge/status' })).result.sandbox, 'danger-full-access');
  assert.equal((await call('thread/start', { cwd: outside })).state, 'error');
  assert.equal((await call('thread/start', { cwd: a, approvalPolicy: 'never' })).state, 'error');
  assert.equal(connection.history.length, 0);

  const threadId = await start(a);
  connection.threads.set('saved', { id: 'saved', cwd: a, status: { type: 'idle' } });
  assert.equal((await call('thread/resume', { threadId: 'saved' })).state, 'ok');
  for (const method of ['thread/start', 'thread/resume']) {
    const entry = connection.history.find(entry => entry.method === method);
    assert.equal(entry.p.cwd, a);
    assert.equal(entry.p.sandbox, 'danger-full-access');
    assert.equal(entry.p.approvalPolicy, 'on-request');
    assert.equal(entry.p.approvalsReviewer, 'user');
  }
  assert.equal((await call('turn/start', { threadId, input: turnInput })).state, 'ok');
  const { p } = connection.history.find(entry => entry.method === 'turn/start');
  assert.equal(p.cwd, a);
  assert.equal(p.approvalPolicy, 'on-request');
  assert.equal(p.approvalsReviewer, 'user');
  assert.deepEqual(p.sandboxPolicy, { type: 'dangerFullAccess' });

  connection.sandboxOverride = 'workspaceWrite';
  assert.equal((await call('thread/start', { cwd: a })).state, 'unknown');
  const loaded = await bridge.query({ method: 'thread/loaded/list', expectedEpoch: 'e' });
  assert.deepEqual(loaded.result.data, [threadId, 'saved']);
});

test('local approvals, workspace networking and fresh-session model and effort are applied and verified', async t => {
  const defaultModel = 'test-model';
  const defaultReasoningEffort = 'high';
  const { bridge, connection, a, call } = await fixture(t, {
    sandbox: 'workspace-write', approvalsReviewer: 'auto_review', networkAccess: true, defaultModel, defaultReasoningEffort
  });
  const status = (await bridge.query({ method: 'bridge/status' })).result;
  assert.equal(status.approvalPolicy, 'on-request');
  assert.equal(status.approvalsReviewer, 'auto_review');
  assert.equal(status.defaultModel, defaultModel);
  assert.equal(status.defaultReasoningEffort, defaultReasoningEffort);
  assert.deepEqual(status.workspaceWrite, { networkAccess: true });
  for (const remote of [{ model: 'remote' }, { config: { 'sandbox_workspace_write.network_access': false } }, { approvalPolicy: 'never' }, { approvalsReviewer: 'user' }]) {
    assert.equal((await call('thread/start', { cwd: a, ...remote })).state, 'error');
  }
  assert.equal(connection.history.length, 0);

  const started = await call('thread/start', { cwd: a });
  assert.equal(started.result.model, defaultModel);
  assert.equal(started.result.reasoningEffort, defaultReasoningEffort);
  const threadId = started.result.thread.id;
  connection.threads.set('saved', { id: 'saved', cwd: a, status: { type: 'idle' }, model: 'saved-model' });
  assert.equal((await call('thread/resume', { threadId: 'saved' })).result.model, 'saved-model');
  for (const method of ['thread/start', 'thread/resume']) {
    const { p } = connection.history.find(entry => entry.method === method);
    assert.deepEqual(p.config, { 'sandbox_workspace_write.network_access': true,
      ...(method === 'thread/start' ? { model_reasoning_effort: defaultReasoningEffort } : {}) });
    assert.equal(p.approvalPolicy, 'on-request');
    assert.equal(p.approvalsReviewer, 'auto_review');
    assert.equal(p.model, method === 'thread/start' ? defaultModel : undefined);
  }
  assert.equal((await call('turn/start', { threadId, input: turnInput })).state, 'ok');
  const { p } = connection.history.find(entry => entry.method === 'turn/start');
  assert.equal(p.sandboxPolicy.networkAccess, true);
  assert.equal(p.approvalPolicy, 'on-request');
  assert.equal(p.approvalsReviewer, 'auto_review');
  assert.equal(p.model, undefined);
  assert.equal(p.effort, undefined);

  for (const [field, value] of [['modelOverride', 'different-model'], ['networkOverride', false],
    ['approvalOverride', 'never'], ['reviewerOverride', 'user'], ['effortOverride', 'low']]) {
    connection[field] = value;
    assert.equal((await call('thread/start', { cwd: a })).state, 'unknown');
    connection[field] = undefined;
  }
  const loaded = await bridge.query({ method: 'thread/loaded/list', expectedEpoch: 'e' });
  assert.deepEqual(loaded.result.data, [threadId, 'saved']);
});

test('four-tool controller handles isolated concurrent Threads, early events and read-only query', async t => {
  const { bridge, connection, a, b, start, call } = await fixture(t);
  const [x,y] = await Promise.all([start(a), start(b)]); assert.notEqual(x,y);
  const [rx,ry] = await Promise.all([call('turn/start', { threadId:x, input:turnInput }),call('turn/start', { threadId:y, input:turnInput })]);
  assert.equal(rx.state,'ok'); assert.equal(ry.state,'ok');
  const count = connection.history.filter(x=>x.method==='turn/start').length;
  const ev = await bridge.receive({ epoch:'e', threadId:x, waitMs:0 }); assert.ok(ev.messages.every(e=>[x,undefined].includes(e.message?.params?.threadId))); assert.ok(ev.messages.some(e=>e.message?.method==='thread/started'));
  await assert.rejects(bridge.receive({ epoch:'e',threadId:y,cursor:ev.nextCursor,waitMs:0 }));
  assert.equal(connection.history.filter(x=>x.method==='turn/start').length,count);
  const models = await bridge.query({ expectedEpoch:'e',method:'model/list' }); assert.equal(models.result.data[0].apiKey,'[REDACTED]'); assert.equal(models.result.data[0].preview,'[REDACTED]');
});

test('concurrent duplicate submission sends one native Turn and mismatched steer is rejected', async t => {
  const { connection, a, start, call } = await fixture(t); const x = await start(a);
  const [r,s] = await Promise.all([call('turn/start',{threadId:x,input:turnInput},'once'),call('turn/start',{threadId:x,input:turnInput},'once')]);
  assert.equal(r.rpcId,s.rpcId); assert.equal(connection.history.filter(x=>x.method==='turn/start').length,1);
  assert.equal((await call('turn/start',{threadId:x,input:turnInput})).state,'error');
  assert.equal((await call('turn/steer',{threadId:x,expectedTurnId:'wrong',input:turnInput})).state,'error');
  assert.equal((await call('turn/steer',{threadId:x,expectedTurnId:r.result.turn.id,input:turnInput})).state,'ok');
  assert.equal((await call('turn/interrupt',{threadId:x,turnId:r.result.turn.id})).state,'ok');
  assert.equal((await call('turn/start',{threadId:x,input:turnInput})).state,'ok');
});

test('scope preflight rejects other-account and out-of-root history, only idle resume allowed', async t => {
  const { bridge, connection, a, outside, call } = await fixture(t);
  connection.threads.set('foreign',{id:'foreign',cwd:a,otherAccount:true,status:{type:'idle'}});
  connection.threads.set('outside',{id:'outside',cwd:outside,status:{type:'idle'}});
  connection.threads.set('active',{id:'active',cwd:a,status:{type:'active'}});
  connection.threads.set('saved',{id:'saved',cwd:a,status:{type:'notLoaded'}});
  for(const id of ['foreign','outside']) assert.equal((await bridge.query({expectedEpoch:'e',method:'thread/read',params:{threadId:id,includeTurns:true}})).state,'error');
  assert.equal((await call('thread/resume',{threadId:'active'})).state,'error');
  assert.equal((await call('thread/resume',{threadId:'saved'})).state,'ok');
  assert.equal((await call('turn/start',{threadId:'saved',input:turnInput})).state,'ok');
});

test('saved Thread history and resume use account-scoped pagination without an installed ID filter', async t => {
  const fields = new Map(protocolFields);
  fields.set('thread/list', new Set(['cwd', 'cursor', 'limit', 'currentAccountOnly']));
  const nativeProtocol = { ...protocol, fields, params: (method, params) =>
    fields.has(method) && Object.keys(params).every(key => fields.get(method).has(key)) };
  const { bridge, connection, a, call } = await fixture(t, { nativeProtocol });
  const saved = { id: 'saved', cwd: a, status: { type: 'notLoaded' } };
  connection.threads.set(saved.id, saved);
  connection.threads.set('foreign', { ...saved, id: 'foreign', otherAccount: true });

  const request = connection.request.bind(connection);
  const listings = [];
  connection.request = (method, params) => {
    if (method !== 'thread/list') return request(method, params);
    listings.push(params);
    const result = params.cursor ? { data: [saved], nextCursor: null } : { data: [], nextCursor: 'second' };
    return { promise: Promise.resolve({ result }) };
  };
  const read = threadId => bridge.query({ expectedEpoch: 'e', method: 'thread/read', params: { threadId, includeTurns: true } });
  assert.equal((await read(saved.id)).result?.thread.id, saved.id);
  assert.equal((await call('thread/resume', { threadId: saved.id })).state, 'ok');
  assert.equal((await read('foreign')).state, 'error');
  const scope = { cwd: a, currentAccountOnly: true, limit: 100 };
  assert.deepEqual(listings, Array.from({ length: 3 }, () => [scope, { ...scope, cursor: 'second' }]).flat());
});

test('early completed and invalid native Turn response do not permit unsafe replay', async t => {
  const { bridge, connection, a, start, call } = await fixture(t); const x = await start(a); connection.finishEarly=true;
  assert.equal((await call('turn/start',{threadId:x,input:turnInput})).state,'ok');
  assert.ok((await bridge.receive({epoch:'e',threadId:x,waitMs:0})).messages.some(e=>e.message?.params?.turn?.status==='failed'));
  connection.malformedTurn=true; connection.finishEarly=false;
  assert.equal((await call('turn/start',{threadId:x,input:turnInput})).state,'unknown');
  assert.equal((await call('turn/start',{threadId:x,input:turnInput})).state,'error');
});

test('approval exposed only for owned active Turn and reply rejected after completion', async t => {
  const { bridge, connection, a, b, start, call } = await fixture(t, {
    approvalPolicy: 'on-request', confirmLocal: async () => true
  });
  const x = await start(a), y = await start(b);
  const turn=(await call('turn/start',{threadId:x,input:turnInput})).result.turn.id;
  connection.emit('request',nativeRequest(1,x,'wrong')); connection.emit('request',nativeRequest(2,x,turn));
  await new Promise(r=>setImmediate(r)); const ev=await bridge.receive({epoch:'e',threadId:x,waitMs:0}); assert.equal(ev.pendingRequests.length,1);
  assert.equal((await bridge.respond({epoch:'e',threadId:y,requestHandle:ev.pendingRequests[0].requestHandle,result:{decision:'accept'}})).state,'stale');
  assert.equal((await bridge.respond({epoch:'e',threadId:x,requestHandle:ev.pendingRequests[0].requestHandle,result:{decision:'accept'}})).state,'forwarded');
  assert.deepEqual(connection.sent.map(({id,payload}) => [id, payload.result?.decision ?? payload.error.code]), [[1,-32000],[2,'accept']]);
  connection.emit('request',nativeRequest(3,x,turn)); await new Promise(r=>setImmediate(r)); const pending=(await bridge.receive({epoch:'e',threadId:x,waitMs:0})).pendingRequests[0];
  connection.complete(x,turn); assert.equal((await bridge.respond({epoch:'e',threadId:x,requestHandle:pending.requestHandle,result:{decision:'decline'}})).state,'stale');
});

test('browser command approval requires the local pairing key and one active scoped request', async t => {
  const pairing = createBrowserApproval();
  const key = await webcrypto.subtle.importKey('raw', Buffer.from(pairing.pairingCode, 'hex'),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sign = async ({ epoch, threadId, requestHandle, decision = 'accept' }) => Buffer.from(await webcrypto.subtle.sign(
    'HMAC', key, Buffer.from(JSON.stringify(['codex-bridge/browser-approval/v1', epoch, threadId, requestHandle, decision]))
  )).toString('hex');
  const { bridge, connection, a, b, start, call } = await fixture(t, { verifyBrowserApproval: pairing.verify });
  const threadId = await start(a), otherThreadId = await start(b);
  const { result: { turn } } = await call('turn/start', { threadId, input: turnInput });
  const nativeId = JSON.rawJSON('9223372036854775807');
  const commandRequest = (id, changes) => {
    const request = nativeRequest(id, threadId, turn.id);
    Object.assign(request.params, { cwd: a }, changes);
    return request;
  };
  connection.emit('request', commandRequest(nativeId));
  await new Promise(resolve => setImmediate(resolve));
  const [{ requestHandle }] = (await bridge.receive({ epoch: 'e', threadId, waitMs: 0 })).pendingRequests;
  const scope = { epoch: 'e', threadId, requestHandle };
  const preview = await bridge.browserApprovalCard(scope);
  assert.equal(preview.state, 'ready');
  assert.equal(preview.params.command, 'echo test');
  assert.equal(preview.params.cwd, a);
  assert.equal(preview.refusalDecision, 'decline');
  assert.equal(JSON.stringify(preview).includes(pairing.pairingCode), false);
  assert.equal((await bridge.browserApprove({ ...scope, proof: '0'.repeat(64) })).state, 'error');
  assert.equal((await bridge.respond({ ...scope, result: { decision: 'accept' } })).state, 'error');
  const proof = await sign(scope);
  assert.equal((await bridge.browserApprove({ ...scope, decision: 'decline', proof })).state, 'error');
  assert.equal((await bridge.browserApprove({ ...scope, threadId: otherThreadId, proof })).state, 'error');
  await assert.rejects(bridge.browserApprove({ ...scope, epoch: 'old', proof }), /Stale epoch/);
  assert.equal(connection.sent.length, 0);
  assert.equal((await bridge.browserApprove({ ...scope, proof })).state, 'forwarded');
  assert.equal((await bridge.browserApprove({ ...scope, proof })).state, 'alreadyResponded');
  assert.deepEqual(connection.sent, [{ id: nativeId, payload: { result: { decision: 'accept' } } }]);

  const restricted = [
    { command: 'echo private-test-secret' },
    { cwd: null },
    { cwd: 'relative-directory' },
    { cwd: a + '\u202e' },
    { networkApprovalContext: { host: 'example.invalid' } },
    { additionalPermissions: { network: { enabled: true } } },
    { availableDecisions: ['cancel'] },
    { command: 'echo deceptive \u202e text' }
  ];
  for (const [index, changes] of restricted.entries()) {
    connection.emit('request', commandRequest(index + 10, changes));
    await new Promise(resolve => setImmediate(resolve));
    const pending = (await bridge.receive({ epoch: 'e', threadId, waitMs: 0 })).pendingRequests;
    const next = { ...scope, requestHandle: pending.at(-1).requestHandle };
    assert.equal((await bridge.browserApprovalCard(next)).state, 'error');
    assert.equal((await bridge.browserApprove({ ...next, proof: await sign(next) })).state, 'error');
  }
  assert.equal(connection.sent.length, 1);

  connection.emit('request', commandRequest(98, { availableDecisions: ['accept', 'cancel'] }));
  await new Promise(resolve => setImmediate(resolve));
  const refusal = (await bridge.receive({ epoch: 'e', threadId, waitMs: 0 })).pendingRequests.at(-1);
  const refusalScope = { ...scope, requestHandle: refusal.requestHandle };
  assert.equal((await bridge.browserApprovalCard(refusalScope)).refusalDecision, 'cancel');
  const invalidRefusal = { ...refusalScope, decision: 'decline' };
  assert.equal((await bridge.browserApprove({ ...invalidRefusal, proof: await sign(invalidRefusal) })).state, 'error');
  const cancel = { ...refusalScope, decision: 'cancel' };
  const cancelProof = await sign(cancel);
  assert.equal((await bridge.browserApprove({ ...refusalScope, proof: cancelProof })).state, 'error');
  assert.equal((await bridge.browserApprove({ ...cancel, proof: cancelProof })).state, 'forwarded');
  assert.equal((await bridge.browserApprove({ ...cancel, proof: cancelProof })).state, 'alreadyResponded');
  assert.deepEqual(connection.sent[1], { id: 98, payload: { result: { decision: 'cancel' } } });

  connection.emit('request', commandRequest(99));
  await new Promise(resolve => setImmediate(resolve));
  const pending = (await bridge.receive({ epoch: 'e', threadId, waitMs: 0 })).pendingRequests;
  const oldRequest = { ...scope, requestHandle: pending.at(-1).requestHandle };
  connection.complete(threadId, turn.id);
  assert.equal((await bridge.browserApprove({ ...oldRequest, proof: await sign(oldRequest) })).state, 'stale');
  assert.equal(connection.sent.length, 2);
});

test('disconnect invalidates event and write scope; status does not start native calls', async t => {
  const {bridge,connection,a,start,call}=await fixture(t); const x=await start(a); connection.close(); const n=connection.history.length;
  assert.equal((await bridge.query({method:'bridge/status'})).result.ready,false); assert.equal(connection.history.length,n);
  await assert.rejects(call('turn/start',{threadId:x,input:turnInput})); await assert.rejects(bridge.receive({epoch:'e',threadId:x,waitMs:0}));
  await assert.rejects(bridge.query({method:'bridge/status',expectedEpoch:'old'}));
});

test('schema loader selects only declared methods with result schemas (fixture compiler, not Ajv)', async t => {
  const root=await mkdtemp(join(tmpdir(),'bridge-schema-')); t.after(()=>rm(root,{recursive:true,force:true})); await mkdir(join(root,'v2'));
  const put=(f,v)=>writeFile(join(root,f),JSON.stringify(v));
  const variant=(m,p)=>({properties:{method:{enum:[m]},params:p}});
  const readParams={type:'object',properties:{threadId:{type:'string'}},required:['threadId']};
  await put('ClientRequest.json',{definitions:{Read:readParams},oneOf:[variant('thread/read',{$ref:'#/definitions/Read'}),variant('turn/start',readParams),variant('fs/readFile',readParams)]});
  await put('ServerRequest.json',{oneOf:[variant(command,readParams)]}); await put('ServerNotification.json',{oneOf:[variant('turn/completed',readParams)]});
  await put('v2/ThreadReadResponse.json',{type:'object',properties:{thread:{type:'object'}}}); await put('CommandExecutionRequestApprovalResponse.json',{type:'object',properties:{decision:{type:'string'}}});
  const compiler=s=>{ const resolved=s.$ref?s.definitions[s.$ref.split('/').at(-1)]:s; return v=>!!v&&(resolved.required??[]).every(k=>Object.hasOwn(v,k))&&Object.entries(resolved.properties??{}).every(([k,p])=>!Object.hasOwn(v,k)||typeof v[k]===p.type); };
  const loaded=await loadProtocol(root,{compile:compiler}); assert.deepEqual(loaded.methods,['thread/read']); assert.deepEqual(loaded.approvals,[command]);
  assert.equal(loaded.params('thread/read',{threadId:'x'}),true); assert.equal(loaded.params('thread/read',{threadId:1}),false); assert.equal(loaded.params('turn/start',{}),false); assert.equal(loaded.notification('turn/completed',{threadId:'x'}),true);
});

test('permission request without a native turnId binds only to observed owned Turn', async t => {
  const {bridge,connection,a,start,call}=await fixture(t); const x=await start(a);
  const turn=(await call('turn/start',{threadId:x,input:turnInput})).result.turn.id;
  connection.emit('request',{id:44,method:permission,params:{threadId:x,permissions:{network:{enabled:true}}}});
  await new Promise(r=>setImmediate(r)); const [p]=(await bridge.receive({epoch:'e',threadId:x,waitMs:0})).pendingRequests;
  assert.ok(p); await assert.rejects(bridge.respond({epoch:'e',threadId:x,requestHandle:p.requestHandle,result:{permissions:{network:{enabled:true}}}}));
  assert.equal((await bridge.respond({epoch:'e',threadId:x,requestHandle:p.requestHandle,result:{permissions:{}}})).state,'forwarded');
  connection.complete(x,turn);
});
