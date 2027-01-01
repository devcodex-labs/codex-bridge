import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ChildProcess, execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createTaskRegistry } from '../src/task-registry.mjs';
import { createTaskHandoffs, handoffBasis } from '../src/task-handoff.mjs';
import { localConfirmation, productionBrowserApproval } from '../src/index.mjs';
import { access, lstat, mkdtemp, mkdir, open, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import Ajv from 'ajv';
import { JsonlReader, NativeConnection, NativeWriteSkipped, idKey as nativeIdKey } from '../src/app-server.mjs';
import { createBoundary, queryMethods } from '../src/boundary.mjs';
import { PendingRequests, approvalReply } from '../src/approvals.mjs';
import { Bridge, createSanitizer } from '../src/bridge.mjs';
import { loadProtocol } from '../src/protocol.mjs';
import { buildMcp, startMcp } from '../src/mcp.mjs';
import { pageSession } from '../src/page-channel.mjs';
import { progressFacts } from '../src/progress.mjs';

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
  'thread/items/list': ['threadId', 'turnId', 'cursor', 'limit', 'sortDirection'],
  'thread/turns/list': ['threadId', 'cursor', 'limit', 'sortDirection'],
  'thread/loaded/list': ['cursor', 'limit'], 'model/list': ['cursor', 'limit'],
  'turn/start': ['threadId', 'input', 'cwd', 'sandboxPolicy', 'approvalPolicy', 'approvalsReviewer'],
  'turn/steer': ['threadId', 'expectedTurnId', 'input'], 'turn/interrupt': ['threadId', 'turnId']
}).map(([m, f]) => [m, new Set(f)]));
const protocol = { fields: protocolFields, methods: [...protocolFields.keys()], approvals: [command, file, permission, elicitation],
  knowsRequest: m => m === 'account/chatgptAuthTokens/refresh',
  events: ['thread/started', 'turn/started', 'turn/completed', 'serverRequest/resolved', 'item/started', 'item/completed',
    'item/fileChange/patchUpdated', 'item/commandExecution/terminalInteraction', 'turn/diff/updated', 'item/mcpToolCall/progress', 'error'],
  params: (m, p) => protocolFields.has(m) && Object.keys(p).every(k => protocolFields.get(m).has(k)),
  result: (m, r) => r && typeof r === 'object', request: m => [command, file, permission, elicitation].includes(m),
  reply: () => true, notification: m => protocol.events.includes(m) };
const idKey = id => JSON.isRawJSON(id) ? 'i:' + id.rawJSON : typeof id + ':' + id;
const nativeRequest = (id, threadId = 'a', turnId = 't', method = command) => ({
  id, method, params: { threadId, turnId, command: 'echo test', cwd: process.cwd() }
});
const turnInput = [{ type: 'text', text: 'test' }];

function pendingFixture(t, options = {}) {
  const sent = []; const admitted = new Set(['a', 'b']);
  const { send = async (id, payload) => sent.push({ id, payload }), ...settings } = options;
  const p = new PendingRequests({ epoch: 'e', protocol, idKey, admitted: id => admitted.has(id), ...settings,
    send: async (id, payload, beforeWrite) => beforeWrite && !beforeWrite() ? false : send(id, payload) });
  t.after(() => p.disconnect());
  return { p, sent, admitted };
}
function replyArgs(requestHandle, decision = 'decline', threadId = 'a') { return { epoch: 'e', threadId, requestHandle, result: { decision } }; }

test('native approval replies restrict decisions and deny persistent/elevated grants', () => {
  assert.equal(approvalReply(command, { result: { decision: 'accept' } }).confirm, true);
  assert.equal(approvalReply(file, { result: { decision: 'cancel' } }).confirm, false);
  assert.deepEqual(approvalReply(permission, { result: { permissions: {} } }).payload, { result: { permissions: {}, scope: 'turn' } });
  assert.throws(() => approvalReply(permission, { result: { permissions: { network: { enabled: true } }, scope: 'session' } }));
  assert.throws(() => approvalReply(command, { result: { decision: 'acceptForSession' } }), { code: 'requestRejected' });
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

test('approval expiry refuses once and aborts a local confirmation that arrives late', async t => {
  let now = 1000, finishConfirmation, signal;
  const { p, sent } = pendingFixture(t, { now: () => now, confirmLocal: confirmation => {
    signal = confirmation.signal;
    return new Promise(resolve => { finishConfirmation = resolve; });
  } });
  await p.ingest(nativeRequest(1));
  const { requestHandle, expiresAt } = p.list('a')[0];
  assert.equal(expiresAt - now, 120000);
  const approval = p.respond(replyArgs(requestHandle, 'accept'));
  assert.equal(signal.aborted, false);
  now = expiresAt;
  assert.deepEqual(p.list('a'), []);
  const expired = { state: 'stale', reason: 'expired' };
  assert.deepEqual(await p.respond(replyArgs(requestHandle)), expired);
  assert.equal(signal.aborted, true);
  finishConfirmation(true);
  assert.deepEqual(await approval, { state: 'stale' });
  assert.equal(p.hasOutstanding('a'), true);
  assert.deepEqual(await p.respond(replyArgs(requestHandle, 'accept')), expired);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 1);
  assert.equal(sent[0].payload.error.code, -32000);
  p.resolved('a', 1);
  assert.equal(p.hasOutstanding('a'), false);
  assert.equal(sent.length, 1);
});

test('reply transport failure yields unknown and never retries', async t => {
  let count = 0, failed = false; const { p } = pendingFixture(t, { send: async () => { count++; throw new Error('pipe'); } });
  p.onFailure = () => { failed = true; }; await p.ingest(nativeRequest(1)); const h = p.list('a')[0].requestHandle;
  assert.equal((await p.respond(replyArgs(h))).state, 'unknown'); assert.equal((await p.respond(replyArgs(h))).state, 'unknown');
  assert.equal(count, 1); assert.equal(failed, true);
});

test('unresolved IDs survive refusal, reject duplicates across Threads and exhaust a hard cap', async t => {
  const { p, sent } = pendingFixture(t, { capacity: 1, outstandingCapacity: 2 });
  await assert.rejects(p.ingest(nativeRequest(8, 'a', 't', 'fixture/unknown')), /Unknown native server request/);
  assert.equal(sent.length, 0);
  assert.equal(await p.ingest(nativeRequest(9, 'before-admission')), false);
  await p.ingest(nativeRequest(10));
  await assert.rejects(p.ingest(nativeRequest(9, 'b')), /Duplicate native server request ID/);
  await assert.rejects(p.ingest(nativeRequest(11, 'b')), /tracking capacity exhausted/);
  p.resolved('b', 9);
  await assert.rejects(p.ingest(nativeRequest(11, 'b')), /tracking capacity exhausted/);
  p.resolved('before-admission', 9);
  assert.equal(await p.ingest(nativeRequest(11, 'b')), false);
  await assert.rejects(p.ingest(nativeRequest(9, 'b')), /Duplicate native server request ID/);
});

class FixtureConnection extends EventEmitter {
  epoch = 'e'; state = 'ready'; history = []; threads = new Map(); sent = []; next = 0; finishEarly = false; malformedTurn = false;
  sandboxOverride;
  networkOverride;
  approvalOverride;
  reviewerOverride;
  modelOverride;
  effortOverride;
  waitForWrite;
  historyError;
  collaborationPresets = [{ name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'fixture-effort', developer_instructions: 'private' }];
  request(method, p, beforeWrite) {
    if (beforeWrite && !beforeWrite()) return { promise: Promise.reject(new NativeWriteSkipped()) };
    this.history.push({ method, p });
    const promise = Promise.resolve().then(() => {
      if (method === 'thread/start' || method === 'thread/resume') {
        const id = p.threadId ?? this.makeId?.() ?? 'thread-' + ++this.next;
        const thread = { id, cwd: p.cwd, ephemeral: false, status: { type: 'idle' } };
        const model = p.model ?? this.threads.get(id)?.model ?? 'native-default';
        const reasoningEffort = this.effortOverride ?? p.config?.model_reasoning_effort ?? 'low';
        const networkAccess = this.networkOverride ?? p.config?.['sandbox_workspace_write.network_access'];
        this.threads.set(id, thread);
        if (method !== 'thread/resume' || !this.silentResume) {
          this.emit('notification', { method: 'thread/started', params: { thread } });
        }
        return { result: { thread, cwd: p.cwd, sandbox: { type: this.sandboxOverride ?? sandboxTypes[p.sandbox], networkAccess },
          approvalPolicy: this.approvalOverride ?? p.approvalPolicy, approvalsReviewer: this.reviewerOverride ?? p.approvalsReviewer,
          model: this.modelOverride ?? model, reasoningEffort } };
      }
      if (method === 'thread/read') {
        if (p.includeTurns && this.historyError) return { error: this.historyError };
        const thread = this.threads.get(p.threadId);
        if (!thread) return { error: { code: -32602, message: 'not found' } };
        return { result: { thread: { ...structuredClone(thread), ...(p.includeTurns && this.historyCwd && { cwd: this.historyCwd }) } } };
      }
      if (method === 'thread/unsubscribe') return { result: { status: 'unsubscribed' } };
      if (method === 'thread/turns/list') return { result: { data: this.threads.get(p.threadId).turns, nextCursor: null } };
      if (method === 'thread/items/list') {
        const turn = this.threads.get(p.threadId).turns.find(turn => turn.id === p.turnId);
        return { result: { data: turn.items.map(item => ({ turnId: turn.id, item, completedAtMs: 42 })), nextCursor: null } };
      }
      if (method === 'thread/list') return { result: { data: [...this.threads.values()].filter(x => x.cwd === p.cwd && !x.otherAccount && (!p.includedThreadIds || p.includedThreadIds.includes(x.id))), nextCursor: null } };
      if (method === 'thread/loaded/list') return { result: { data: [...this.threads.keys()], nextCursor: null } };
      if (method === 'turn/start') {
        const thread = this.threads.get(p.threadId), turn = { id: this.makeId?.() ?? 'turn-' + ++this.next, status: 'inProgress' };
        thread.status = { type: 'active' }; this.emit('notification', { method: 'turn/started', params: { threadId: thread.id, turn } });
        if (this.finishEarly) this.complete(thread.id, turn.id, 'failed');
        if (this.malformedTurn) return { result: {} };
        return { result: { turn } };
      }
      if (method === 'turn/steer') return { result: { turnId: p.expectedTurnId } };
      if (method === 'turn/interrupt') { this.complete(p.threadId, p.turnId, 'interrupted'); return { result: {} }; }
      if (method === 'model/list') return { result: this.modelPage?.(p) ?? { data: [{ apiKey: 'hidden', preview: 'private-test-secret' }] } };
      if (method === 'collaborationMode/list') return { result: { data: this.collaborationPresets, unexpected: 'private' } };
      throw new Error('Unexpected fixture method');
    });
    return { id: String(this.history.length), promise };
  }
  complete(threadId, turnId, status = 'completed', error) {
    this.threads.get(threadId).status = { type: 'idle' };
    this.emit('notification', { method: 'turn/completed',
      params: { threadId, turn: { id: turnId, status, ...(error && { error }) } } });
  }
  async respond(id, payload, beforeWrite) {
    await this.waitForWrite?.();
    if (beforeWrite && !beforeWrite()) return false;
    this.sent.push({ id, payload });
    return true;
  }
  close() { if (this.state !== 'closed') { this.state = 'closed'; this.emit('disconnected'); } }
}

const unsubscribeMethod = 'thread/unsubscribe';
function releaseProtocol() {
  const fields = new Map(protocolFields).set(unsubscribeMethod, new Set(['threadId']));
  const events = [...protocol.events, 'thread/closed', 'thread/status/changed'];
  return { ...protocol, fields, events,
    params: (method, p) => Object.keys(p).every(key => fields.get(method)?.has(key)),
    notification: (method, p) => events.includes(method) &&
      (method !== 'thread/closed' || (typeof p?.threadId === 'string' && p.threadId.length > 0)) };
}

async function releaseReviewProtocol() {
  const fixtureProtocol = releaseProtocol();
  const generated = process.env.BRIDGE_R1_SCHEMA_DIR && await loadProtocol(process.env.BRIDGE_R1_SCHEMA_DIR);
  const lifecycle = ['thread/closed', 'thread/status/changed', 'thread/name/updated'];
  return { ...fixtureProtocol, events: [...fixtureProtocol.events, 'thread/name/updated'],
    request: (method, params) => method === elicitation && generated
      ? generated.request(method, params) : fixtureProtocol.request(method, params),
    reply: (method, result) => method === elicitation && generated
      ? generated.reply(method, result) : fixtureProtocol.reply(method, result),
    notification: (method, params) => lifecycle.includes(method) && generated
      ? generated.notification(method, params)
      : method === 'thread/name/updated' || fixtureProtocol.notification(method, params) };
}

test('R01-F01 unrelated saved Thread resumes retain Thread events and turnless MCP elicitations after a release', async t => {
  const nativeProtocol = await releaseReviewProtocol();
  for (const releaseFirst of [false, true]) {
    let confirm = false, confirmations = 0;
    const { bridge, connection, a, b, call, start } = await fixture(t, { nativeProtocol, confirmLocal: async () => {
      confirmations++;
      return confirm;
    } });
    const other = await start(a), saved = 'first-resume-saved';
    connection.threads.set(saved, { id: saved, cwd: b, status: { type: 'notLoaded' } });
    if (releaseFirst) assert.equal((await call(unsubscribeMethod, { threadId: other })).state, 'ok');
    const notify = (method, params) => connection.emit('notification', { method, params: { threadId: saved, ...params } });
    const native = connection.request.bind(connection);
    t.mock.method(connection, 'request', (method, params, guard) => {
      const pending = native(method, params, guard);
      if (method !== 'thread/resume') return pending;
      return { ...pending, promise: pending.promise.then(reply => {
        notify('thread/name/updated', { threadName: 'saved title' });
        return reply;
      }) };
    });
    assert.equal((await call('thread/resume', { threadId: saved })).state, 'ok');
    notify('thread/status/changed', { status: { type: 'idle' } });
    const turn = (await call('turn/start', { threadId: saved, input: turnInput })).result.turn;
    const form = { ...elicitationForm(), threadId: saved, turnId: null };
    const url = { threadId: saved, mode: 'url', serverName: 'synthetic-server', message: 'Authorize',
      url: 'https://example.com/authorize', elicitationId: 'scope-test' };
    for (const [id, params] of [[81, form], [82, url]]) {
      assert.equal(nativeProtocol.request(elicitation, params), true, 'elicitation shape must validate');
      connection.emit('request', { id, method: elicitation, params });
    }
    const received = await bridge.receive({ epoch: 'e', threadId: saved, waitMs: 0, detail: 'all' });
    const methods = received.messages.map(entry => entry.message?.method);
    t.diagnostic(JSON.stringify({ releaseFirst, realSchema: !!process.env.BRIDGE_R1_SCHEMA_DIR,
      events: methods, pending: received.pendingRequests.length, nativeReplies: connection.sent.length,
      resume: connection.history.filter(x => x.method === 'thread/resume').length,
      unsubscribe: connection.history.filter(x => x.method === unsubscribeMethod).length,
      turnStart: connection.history.filter(x => x.method === 'turn/start').length }));
    for (const method of ['thread/started', 'thread/name/updated', 'thread/status/changed']) assert.ok(methods.includes(method), method);
    assert.equal(received.pendingRequests.length, 2);
    assert.ok(received.pendingRequests.every(pending => pending.params.turnId === turn.id));
    const respond = (pending, result, scope = saved) => bridge.respond({ epoch: 'e', threadId: scope,
      requestHandle: pending.requestHandle, result });
    const [formRequest, urlRequest] = received.pendingRequests;
    assert.equal((await respond(formRequest, { action: 'decline' }, other)).state, 'stale');
    assert.equal((await respond(formRequest, { action: 'accept', content: {} })).state, 'error');
    assert.equal(confirmations, 1);
    assert.equal(connection.sent.length, 0);
    confirm = true;
    assert.equal((await respond(formRequest, { action: 'accept', content: {} })).state, 'forwarded');
    assert.equal((await respond(formRequest, { action: 'accept', content: {} })).state, 'alreadyResponded');
    assert.equal((await respond(urlRequest, { action: 'decline' })).state, 'forwarded');
    assert.deepEqual(connection.sent.map(packet => packet.id), [81, 82]);
    t.diagnostic(JSON.stringify({ releaseFirst, confirmations, nativeReplyIds: connection.sent.map(packet => packet.id) }));
  }
});

test('R01-F01 retained and summarized release identities preserve their own windows across more than 32 releases', async t => {
  const { bridge, connection, a, b, call, start } = await fixture(t, { nativeProtocol: await releaseReviewProtocol() });
  const receive = (threadId, cursor) => bridge.receive({ epoch: 'e', threadId, cursor, waitMs: 0, detail: 'all' });
  const oldest = await start(a);
  const cursor = (await receive(oldest)).nextCursor;
  const released = await call(unsubscribeMethod, { threadId: oldest }, 'old-release-key');
  assert.equal(released.state, 'ok');
  for (let n = 0; n < 95; n++) {
    assert.equal((await call(unsubscribeMethod, { threadId: await start(a) })).state, 'ok');
  }
  const status = (await bridge.query({ method: 'bridge/status' })).result.rpcCapacity;
  assert.equal(status.threads.admitted, 0);
  assert.equal(status.releasedThreads.recent, 64);
  assert.equal(status.releasedThreads.recentLimit, 64);
  assert.equal(status.releasedThreads.summaryBytes, 64 * 1024);
  assert.ok(status.releasedThreads.markedBits > 0);
  const unrelated = 'saved-after-index-spill';
  connection.threads.set(unrelated, { id: unrelated, cwd: b, status: { type: 'notLoaded' } });
  const oldWindow = await call('thread/resume', { threadId: oldest });
  assert.equal(oldWindow.eventScopeReason, 'possiblePastRelease');
  assert.equal(oldWindow.eventScope, 'turnOnly');
  const newWindow = await call('thread/resume', { threadId: unrelated });
  assert.equal(newWindow.state, 'ok');
  assert.equal(newWindow.eventScope, undefined);
  assert.deepEqual(await call(unsubscribeMethod, { threadId: oldest }, 'old-release-key'), released);
  await assert.rejects(receive(oldest, cursor), /Cursor scope mismatch/);
  const notice = (method, params) => connection.emit('notification', { method, params });
  notice('thread/name/updated', { threadId: oldest, threadName: 'stale title from previous window' });
  notice('thread/name/updated', { threadId: unrelated, threadName: 'first window title' });
  notice('thread/closed', { threadId: oldest });
  const oldTurn = await call('turn/start', { threadId: oldest, input: turnInput });
  const newTurn = await call('turn/start', { threadId: unrelated, input: turnInput });
  assert.equal(oldTurn.state, 'ok');
  assert.equal(newTurn.state, 'ok');
  for (const [id, threadId] of [[83, oldest], [84, unrelated]]) {
    connection.emit('request', { id, method: elicitation, params: { ...elicitationForm(), threadId, turnId: null } });
  }
  const [aWindow, bWindow] = await Promise.all([receive(oldest), receive(unrelated)]);
  assert.doesNotMatch(JSON.stringify(aWindow), /stale title/);
  assert.equal(aWindow.pendingRequests.length, 0);
  assert.equal(aWindow.eventScopeReason, 'possiblePastRelease');
  assert.ok(bWindow.messages.some(entry => entry.message?.method === 'thread/name/updated'));
  assert.equal(bWindow.pendingRequests[0]?.params.turnId, newTurn.result.turn.id);
  assert.equal(connection.history.filter(x => x.method === unsubscribeMethod).length, 96);
  assert.equal(connection.sent.find(packet => packet.id === 83)?.payload.error.code, -32000);
  assert.equal(connection.sent.some(packet => packet.id === 84), false);
});

test('R01-F01 a turnless elicitation cannot inherit an early or unobserved Turn', async t => {
  const { bridge, connection, a, b, call, start } = await fixture(t, { nativeProtocol: await releaseReviewProtocol() });
  const released = await start(a);
  assert.equal((await call(unsubscribeMethod, { threadId: released })).state, 'ok');
  const threadId = 'unrelated-with-early-turn';
  connection.threads.set(threadId, { id: threadId, cwd: b, status: { type: 'notLoaded' } });
  assert.equal((await call('thread/resume', { threadId })).state, 'ok');
  const request = id => connection.emit('request', { id, method: elicitation, params: { ...elicitationForm(), threadId } });
  request(90);
  const early = Promise.withResolvers(), receipt = Promise.withResolvers();
  const original = connection.request.bind(connection);
  t.mock.method(connection, 'request', (method, params, guard) => {
    const pending = original(method, params, guard);
    if (method !== 'turn/start') return pending;
    return { ...pending, promise: pending.promise.then(() => {
      request(91);
      early.resolve();
      return receipt.promise.then(() => ({ error: { code: -32600, message: 'synthetic rejected start' } }));
    }) };
  });
  const starting = call('turn/start', { threadId, input: turnInput });
  await early.promise;
  assert.deepEqual(bridge.pending.list(threadId), []);
  receipt.resolve();
  assert.equal((await starting).state, 'error');
  request(92);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(connection.sent.map(packet => [packet.id, packet.payload.error.code]), [[90, -32000], [91, -32000], [92, -32000]]);
  assert.deepEqual(bridge.pending.list(threadId), []);
});

test('A1.3 threshold advises release without blocking admissions', async t => {
  const { bridge, connection, a, call } = await fixture(t, { nativeProtocol: releaseProtocol(), rpcLedgerOptions: { capacity: 300 } });
  const attempts = [];
  for (let n = 1; n <= 200; n++) {
    attempts.push(await call('thread/start', { cwd: a }));
    if ([31, 32, 33, 129, 200].includes(n)) {
      const threads = (await bridge.query({ method: 'bridge/status' })).result.rpcCapacity.threads;
      assert.equal(threads.admitted, n);
      assert.equal(threads.releaseSuggested, n >= 32);
      assert.equal(threads.limit, null);
    }
  }
  const admitted = attempts.filter(response => response.state === 'ok');
  assert.equal(admitted.length, 200);
  const firstId = admitted[0].result.thread.id;
  assert.equal((await call(unsubscribeMethod, { threadId: firstId })).result.status, 'unsubscribed');
  for (let i = 0; i < 34; i++) {
    const opened = await call('thread/start', { cwd: a });
    assert.equal(opened.state, 'ok');
    assert.equal((await call(unsubscribeMethod, { threadId: opened.result.thread.id })).state, 'ok');
  }
  assert.equal((await bridge.query({ method: 'bridge/status' })).result.rpcCapacity.threads.admitted, 199);
  assert.equal(connection.history.filter(x => x.method === unsubscribeMethod).length, 35);
});

test('A1.3 33 concurrent admission attempts respect the 32 outstanding risk slots', async t => {
  const { a, call, connection } = await fixture(t, { nativeProtocol: releaseProtocol() });
  const outcomes = await Promise.all(Array.from({ length: 33 }, () => call('thread/start', { cwd: a })));
  assert.equal(outcomes.filter(response => response.state === 'ok').length, 32);
  assert.equal(outcomes.filter(response => response.error?.code === 'admissionRiskBusy').length, 1);
  assert.equal(connection.history.filter(rpc => rpc.method === 'thread/start').length, 32);
});

test('fixed release preview releases 1000 idle Threads independently of the saturated ordinary write pool', { timeout: 60000 }, async t => {
  const { bridge, connection, a, start, call } = await fixture(t, { nativeProtocol: releaseProtocol() });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (let i = 0; i < 1000; i++) {
    if ([248, 496, 744].includes(i)) now += 30 * 60000 + 1;
    assert.ok(await start(a));
  }
  const list = async params => (await bridge.query({ method: 'bridge/thread_admissions', expectedEpoch: 'e', params })).result;
  const page1 = await list({});
  assert.equal(page1.total, 1000);
  assert.equal(page1.items.length, 20);
  assert.equal((await list({ cursor: page1.nextCursor })).items.length, 20);
  await assert.rejects(list({ cursor: page1.nextCursor, filter: { idle: '3d' } }), /list changed/);
  const manage = (action, fields) => bridge.releaseResource({ epoch: 'e', action, ...fields });
  const batch = await manage('preview', { selection: { kind: 'matching' } });
  assert.equal(batch.selected, 1000);
  assert.equal((await manage('inspect', { preview: batch.preview })).items.length, 20);
  await assert.rejects(manage('next', { preview: batch.preview, index: 0 }), /Confirm/);
  await manage('confirm', { preview: batch.preview });
  now += 6 * 60000;
  const usage = bridge.ledger.usage;
  assert.equal(usage.writes, 256);
  assert.equal((await call('thread/start', { cwd: a })).error.code, 'rpcBusy');
  const step = index => manage('next', { preview: batch.preview, index });
  await Promise.all([step(0), step(0)]);
  await step(0);
  let result;
  for (let i = 1; i < 1000; i++) result = await step(i);
  assert.equal(result.counts.success, 1000);
  assert.equal(connection.history.filter(entry => entry.method === unsubscribeMethod).length, 1000);
  assert.equal(bridge.ledger.usage.writes, 256);
  assert.equal((await list({})).total, 0);
});

test('A1.3 release receipt, old keys, cursors and approvals stay bound to their admission', async t => {
  const { bridge, connection, a, b, call, start } = await fixture(t, { nativeProtocol: releaseProtocol() });
  const id = await start(a), other = await start(b);
  const poll = (threadId, cursor, waitMs = 0) => bridge.receive({ epoch: 'e', threadId, cursor, waitMs, detail: 'all' });
  const initial = await poll(id);
  assert.ok(initial.messages.some(entry => entry.message.method === 'thread/started'));
  const turn = (await call('turn/start', { threadId: id, input: turnInput })).result.turn;
  connection.emit('request', { id: 91, method: command, params: { threadId: id, turnId: turn.id, cwd: a } });
  const [oldRequest] = bridge.pending.list(id);
  const approval = { epoch: 'e', threadId: id, requestHandle: oldRequest.requestHandle, result: { decision: 'decline' } };
  assert.equal((await bridge.respond(approval)).state, 'forwarded');
  connection.complete(id, turn.id);
  const snapshot = await poll(id);
  const otherSnapshot = await poll(other);
  const oldWait = poll(id, snapshot.nextCursor, 3000);
  const oldWaitRejected = assert.rejects(oldWait, /admission is stale|not admitted/);
  const original = connection.request.bind(connection);
  const reachedWire = Promise.withResolvers(), held = Promise.withResolvers();
  t.mock.method(connection, 'request', (method, params, guard) => {
    const outgoing = original(method, params, guard);
    if (method !== unsubscribeMethod) return outgoing;
    reachedWire.resolve();
    return { ...outgoing, promise: held.promise };
  });
  const close = (threadId = id) => connection.emit('notification', { method: 'thread/closed', params: { threadId } });
  const release = call(unsubscribeMethod, { threadId: id }, 'release-old');
  await reachedWire.promise;
  close();
  assert.equal((await bridge.query({ method: 'bridge/status' })).result.rpcCapacity.threads.admitted, 2);
  for (const method of ['thread/resume', unsubscribeMethod, 'turn/start', 'turn/steer', 'turn/interrupt']) {
    const params = method === 'turn/start' ? { threadId: id, input: turnInput } :
      method === 'turn/steer' ? { threadId: id, expectedTurnId: turn.id, input: turnInput } :
        method === 'turn/interrupt' ? { threadId: id, turnId: turn.id } : { threadId: id };
    assert.equal((await call(method, params)).error.code, 'threadBusy');
  }
  assert.equal((await bridge.respond(approval)).state, 'stale');
  held.resolve({ result: { status: 'unsubscribed' } });
  const receipt = await release;
  assert.equal(receipt.state, 'ok');
  assert.equal(receipt.closeObserved, true);
  await oldWaitRejected;
  assert.equal((await call('thread/resume', { threadId: id })).state, 'ok');
  assert.equal((await call('thread/resume', { threadId: id })).state, 'error');
  close(); close('unadmitted-secret-scope'); close(null);
  await assert.rejects(poll(id, snapshot.nextCursor), /Cursor scope mismatch/);
  assert.deepEqual(await call(unsubscribeMethod, { threadId: id }, 'release-old'), receipt);
  assert.equal(connection.history.filter(x => x.method === unsubscribeMethod).length, 1);
  assert.equal((await bridge.respond(approval)).state, 'stale');
  assert.equal((await poll(id)).messages.length, 0);
  assert.equal((await poll(other, otherSnapshot.nextCursor)).gap, false);
  assert.equal((await bridge.query({ method: 'bridge/status' })).result.rpcCapacity.eventWindows, 2);
});

test('old admission keys can recover original receipts but cannot dispatch on a resumed generation', async t => {
  const { bridge, connection, start, call, a } = await fixture(t, { nativeProtocol: releaseProtocol() });
  const threadId = await start(a);
  const generation = async () => (await bridge.query({ method: 'bridge/thread_admissions', expectedEpoch: 'e' })).result.items[0].generation;
  const old = await generation();
  const request = { method: unsubscribeMethod, expectedEpoch: 'e', params: { threadId }, expectedAdmissionGeneration: old, requestKey: 'generation-test' };
  const receipt = await bridge.call(request);
  assert.equal(receipt.state, 'ok');
  assert.deepEqual(await bridge.receive({ epoch: 'e', rpcId: receipt.rpcId }), receipt);
  assert.equal((await call('thread/resume', { threadId })).state, 'ok');
  const current = await generation();
  assert.notEqual(old, current);
  assert.deepEqual(await bridge.call(request), { ...receipt, historicalAdmission: true });
  assert.deepEqual(await bridge.receive({ epoch: 'e', rpcId: receipt.rpcId }), { ...receipt, historicalAdmission: true });
  await assert.rejects(bridge.call({ ...request, requestKey: 'old-card-new-key' }), /admission or selection changed/);
  await assert.rejects(bridge.call({ ...request, expectedAdmissionGeneration: current }), /key conflict/);
  await assert.rejects(bridge.releaseResource({ epoch: 'e', action: 'preview', selection: { kind: 'ids', targets: [{ threadId, generation: old }] } }), /changed/);
  assert.equal(connection.history.filter(entry => entry.method === unsubscribeMethod).length, 1);
});

test('R01 closes finished previews, preserves their receipt, and never redispatches an old index', async t => {
  const { bridge, start, a } = await fixture(t, { nativeProtocol: releaseProtocol() });
  const run = (action, args = {}) => bridge.releaseResource({ epoch: 'e', action, ...args });
  const create = () => run('preview', { selection: { kind: 'matching' } });
  const finished = [];
  for (let i = 0; i < 4; i++) {
    await start(a);
    const { preview } = await create();
    await run('confirm', { preview });
    await assert.rejects(run('close', { preview }), /in flight|terminal/i);
    const done = await run('next', { preview, index: 0 });
    assert.equal(done.counts.success, 1);
    finished.push(preview);
  }
  await start(a);
  await assert.rejects(create(), /capacity/);
  const [preview] = finished;
  await run('close', { preview });
  assert.equal((await run('inspect', { preview })).items[0].receipt.state, 'ok');
  await assert.rejects(run('next', { preview, index: 0 }), /closed/i);
  assert.equal((await create()).selected, 1);
});

test('R01 pending scoped receipts retain generation through terminal disconnect without replay', async t => {
  const { bridge, connection, start, a } = await fixture(t, { nativeProtocol: releaseProtocol() });
  const threadId = await start(a);
  const { result: { items: [row] } } = await bridge.query({ method: 'bridge/thread_admissions', expectedEpoch: 'e' });
  bridge.waitMs = 0;
  const request = { expectedEpoch: 'e', expectedAdmissionGeneration: row.generation,
    requestKey: 'pending-release', method: unsubscribeMethod, params: { threadId } };
  const reached = Promise.withResolvers();
  const send = connection.request.bind(connection);
  t.mock.method(connection, 'request', (method, params, guard, lane) => {
    const result = send(method, params, guard, lane);
    if (method !== unsubscribeMethod) return result;
    reached.resolve();
    return { promise: new Promise(() => {}) };
  });
  const pending = await bridge.call(request);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.admissionGeneration, row.generation);
  const read = () => bridge.receive({ epoch: 'e', rpcId: pending.rpcId, waitMs: 0 });
  assert.deepEqual(await read(), pending);
  await reached.promise;
  connection.close('fixture disconnect');
  const terminal = await read();
  assert.equal(terminal.state, 'unknown');
  assert.equal(terminal.admissionGeneration, row.generation);
  assert.equal(connection.history.filter(item => item.method === unsubscribeMethod).length, 1);
});

test('R01 list cursor keeps its page membership when another admission becomes active', async t => {
  const { bridge, start, call, a } = await fixture(t, { nativeProtocol: releaseProtocol() });
  for (let i = 0; i < 3; i++) await start(a);
  const list = async (params = {}) => (await bridge.query({ method: 'bridge/thread_admissions', expectedEpoch: 'e', params })).result;
  const first = await list({ limit: 1 });
  const [, second] = (await list()).items;
  assert.equal((await call('turn/start', { threadId: second.threadId, input: turnInput })).state, 'ok');
  const next = await list({ limit: 1, cursor: first.nextCursor });
  assert.equal(next.items[0].threadId, second.threadId);
  assert.equal(next.items[0].status, 'active');
});

test('progress generation rejects an old card even on a cursor-free read after re-admission', async t => {
  const deviceId = 'a'.repeat(64);
  const { bridge, connection, start, call, a } = await fixture(t, { nativeProtocol: releaseProtocol(), deviceId });
  const threadId = await start(a);
  const accepted = await call('turn/start', { threadId, input: turnInput });
  const { expectedDeviceId, expectedAdmissionGeneration, ...scope } = accepted.card.scope;
  assert.equal(expectedDeviceId, deviceId);
  connection.emit('notification', { method: 'item/completed', params: { threadId, turnId: scope.turnId,
    item: { id: 'report', type: 'agentMessage', phase: 'commentary', text: 'CB_STEPS_V1\n[x] Original' } } });
  connection.complete(threadId, scope.turnId);
  connection.threads.get(threadId).turns = [{ id: scope.turnId, status: 'completed', items: [] }];
  const old = await bridge.progress({ ...scope, expectedAdmissionGeneration });
  assert.deepEqual(old.reportedSteps, [{ step: 'Original', status: 'completed' }]);
  assert.equal(old.admissionGeneration, expectedAdmissionGeneration);
  assert.equal(old.deviceId, deviceId);
  assert.equal((await call(unsubscribeMethod, { threadId })).state, 'ok');
  assert.equal((await call('thread/resume', { threadId })).state, 'ok');
  await assert.rejects(bridge.progress({ ...scope, expectedAdmissionGeneration }), /admission changed/);
  await assert.rejects(bridge.progress({ ...scope, ...progressPosition(old) }), { code: 'scopeRejected' });
  const reopened = await bridge.progress(scope);
  assert.notEqual(reopened.admissionGeneration, old.admissionGeneration);
  assert.equal(reopened.reportedSteps, undefined);
});

test('fixed release preview skips new activity, keeps denials, and stops after a disconnected item', async t => {
  const { bridge, connection, start, call, a } = await fixture(t, { nativeProtocol: releaseProtocol() });
  for (let i = 0; i < 4; i++) await start(a);
  const { result: { items } } = await bridge.query({ method: 'bridge/thread_admissions', expectedEpoch: 'e' });
  const [changed, denied, lost, unsent] = items.map(row => row.threadId);
  const manage = (action, fields) => bridge.releaseResource({ epoch: 'e', action, ...fields });
  const { preview } = await manage('preview', { selection: { kind: 'matching' } });
  await manage('confirm', { preview });
  const first = await manage('inspect', { preview, limit: 1 });
  const turn = await call('turn/start', { threadId: changed, input: turnInput });
  connection.complete(changed, turn.result.turn.id);
  const onWire = Promise.withResolvers();
  const send = connection.request.bind(connection);
  t.mock.method(connection, 'request', (method, params, guard, lane) => {
    const original = send(method, params, guard, lane);
    if (method !== unsubscribeMethod) return original;
    if (params.threadId === denied) return { promise: original.promise.then(() => ({ error: { code: -32000, message: 'fixture denied' } })) };
    if (params.threadId === lost) {
      onWire.resolve();
      return { promise: new Promise(() => {}) };
    }
    assert.fail('Unexpected release dispatch');
  });
  assert.equal((await manage('next', { preview, index: 0 })).counts.skipped, 1);
  assert.equal((await manage('next', { preview, index: 1 })).counts.failed, 1);
  const pending = manage('next', { preview, index: 2 });
  await onWire.promise;
  await assert.rejects(manage('close', { preview }), /in flight|terminal/i);
  connection.close('fixture disconnect');
  await pending;
  const report = await manage('inspect', { preview });
  assert.equal(report.stopped, true);
  assert.deepEqual(report.items.map(row => [row.threadId, row.state]),
    [[changed, 'skipped'], [denied, 'failed'], [lost, 'unknown'], [unsent, 'unsent']]);
  assert.ok(report.items[2].receipt.rpcId);
  await manage('close', { preview });
  const next = await manage('inspect', { preview, limit: 1, cursor: first.nextCursor });
  assert.equal(next.items[0].threadId, denied);
  assert.equal(next.items[0].receipt.state, 'error');
  await assert.rejects(manage('next', { preview, index: 3 }), /closed/i);
});

test('a signed terminal checkpoint with globally evicted events reconciles through bounded native history', async t => {
  const { bridge, connection, a, call, start } = await fixture(t);
  const threadId = await start(a);
  const { result: { turn: { id: turnId } } } = await call('turn/start', { threadId, input: turnInput });
  const scope = { epoch: 'e', threadId, turnId };
  const open = await bridge.progress(scope);
  connection.emit('notification', { method: 'error', params: { threadId, turnId, willRetry: false,
    error: { message: 'fixture error', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } } } });
  connection.complete(threadId, turnId);
  for (let i = 0; i < 51; i++) connection.emit('notification', { method: 'item/completed', params: { threadId, turnId,
    item: { type: 'commandExecution', status: 'completed' } } });
  const provisional = await bridge.progress({ ...scope, ...progressPosition(open) });
  assert.equal(provisional.nativeErrorDetails.httpStatusCode, 503);
  assert.equal(provisional.terminalUnconfirmed, true);
  const other = await start(a);
  bridge.events.contentBudget = 512;
  for (let i = 0; i < 12; i++) bridge.events.append({ method: 'thread/name/updated', params: { threadId: other, threadName: 'x'.repeat(100) } });
  connection.threads.get(threadId).turns = [{ id: turnId, status: 'failed', items: [] }];
  const resumed = await bridge.progress({ ...scope, ...progressPosition(provisional) });
  assert.ok(resumed.notices.includes('gap'));
  assert.ok(resumed.notices.includes('conflictingStatus'));
  assert.equal(resumed.status, 'unknown');
  assert.equal(resumed.nativeErrorDetails.httpStatusCode, 503);
  assert.equal(connection.history.filter(entry => entry.method === 'thread/turns/list' && entry.p.threadId === threadId).length, 1);
  assert.equal(connection.history.filter(entry => entry.method === 'turn/start').length, 1);
});

test('A1.3 scoped reads, native activity and unresolved approval replies prevent release', async t => {
  const { bridge, connection, a, call, start } = await fixture(t, { nativeProtocol: releaseProtocol() });
  const id = await start(a);
  const query = () => bridge.query({ method: 'thread/read', params: { threadId: id, includeTurns: true }, expectedEpoch: 'e' });
  const original = connection.request.bind(connection);
  const readHeld = Promise.withResolvers(), readStarted = Promise.withResolvers();
  const gate = t.mock.method(connection, 'request', (method, params, guard) => {
    const outgoing = original(method, params, guard);
    if (method !== 'thread/read' || !params.includeTurns) return outgoing;
    readStarted.resolve();
    return { ...outgoing, promise: outgoing.promise.then(reply => readHeld.promise.then(() => reply)) };
  });
  const reading = query();
  await readStarted.promise;
  assert.equal((await call(unsubscribeMethod, { threadId: id })).error.code, 'threadBusy');
  readHeld.resolve();
  assert.equal((await reading).state, 'ok');
  gate.mock.restore();

  connection.threads.get(id).status = { type: 'active' };
  assert.equal((await call(unsubscribeMethod, { threadId: id })).error.code, 'threadBusy');
  connection.threads.get(id).status = { type: 'idle' };
  const turn = (await call('turn/start', { threadId: id, input: turnInput })).result.turn;
  connection.emit('request', { id: 45, method: command, params: { threadId: id, turnId: turn.id, cwd: a } });
  const [pending] = bridge.pending.list(id);
  const writing = Promise.withResolvers(), writeStarted = Promise.withResolvers();
  t.mock.method(connection, 'respond', async (_id, _payload, guard) => {
    if (!guard()) return false;
    writeStarted.resolve();
    await writing.promise;
    return true;
  });
  const responding = bridge.respond({ epoch: 'e', threadId: id, requestHandle: pending.requestHandle, result: { decision: 'decline' } });
  await writeStarted.promise;
  connection.complete(id, turn.id);
  assert.equal((await call(unsubscribeMethod, { threadId: id })).error.code, 'threadBusy');
  writing.resolve();
  await responding;
  assert.equal(connection.history.filter(x => x.method === unsubscribeMethod).length, 0);
  assert.equal((await call(unsubscribeMethod, { threadId: id })).state, 'ok');
});

test('A1.3 native rejection, invalid receipt and late success preserve uncertainty rules', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { bridge, connection, a, call, start } = await fixture(t, {
    nativeProtocol: releaseProtocol(), rpcLedgerOptions: { associationMs: 40 }
  });
  const id = await start(a);
  const other = await start(a);
  const malformed = await start(a);
  const original = connection.request.bind(connection);
  const held = Promise.withResolvers(), reached = Promise.withResolvers();
  let returnValue = { error: { code: -32600, message: 'synthetic rejection' } };
  t.mock.method(connection, 'request', (method, params, guard) => {
    const outgoing = original(method, params, guard);
    if (method !== unsubscribeMethod) return outgoing;
    if (returnValue === undefined) reached.resolve();
    return { ...outgoing, promise: outgoing.promise.then(() => returnValue ?? held.promise) };
  });
  const rejected = await call(unsubscribeMethod, { threadId: id }, 'native-rejection');
  assert.equal(rejected.error.code, -32600);
  assert.deepEqual(await call(unsubscribeMethod, { threadId: id }, 'native-rejection'), rejected);
  returnValue = { result: { status: 'invented' } };
  assert.equal((await call(unsubscribeMethod, { threadId: malformed })).state, 'unknown');
  returnValue = { result: { status: 'notSubscribed' } };
  assert.equal((await call(unsubscribeMethod, { threadId: other })).result.status, 'notSubscribed');
  returnValue = undefined;
  const release = call(unsubscribeMethod, { threadId: id }, 'no-receipt');
  await reached.promise;
  assert.equal(connection.history.filter(x => x.method === unsubscribeMethod).length, 4);
  connection.emit('notification', { method: 'thread/closed', params: { threadId: id } });
  t.mock.timers.tick(40);
  const outcome = await release;
  assert.equal(outcome.state, 'unknown');
  assert.equal(outcome.threadId, id);
  assert.equal(outcome.closeObserved, true);
  held.resolve({ result: { status: 'unsubscribed' } });
  assert.deepEqual(await call(unsubscribeMethod, { threadId: id }, 'no-receipt'), outcome);
  assert.equal((await call(unsubscribeMethod, { threadId: id })).error.code, 'threadBusy');
  assert.equal((await call('thread/resume', { threadId: id })).error.code, 'threadBusy');
  assert.equal((await bridge.receive({ epoch: 'e', threadId: id, waitMs: 0 })).gap, true);
  connection.emit('request', { id: 82, method: command, params: { threadId: id, turnId: 'late-turn', cwd: a } });
  assert.equal(bridge.pending.hasOutstanding(id), true);
  connection.emit('notification', { method: 'serverRequest/resolved', params: { threadId: id, requestId: 82 } });
  assert.equal(bridge.pending.hasOutstanding(id), false);
  assert.equal((await bridge.query({ method: 'thread/read', expectedEpoch: 'e', params: { threadId: id } })).state, 'ok');
  assert.equal((await bridge.query({ method: 'bridge/status' })).result.rpcCapacity.threads.admitted, 2);
});

test('A1.3 queued release rechecks activity at write time and records no dispatch', async t => {
  const { connection, a, call, start } = await fixture(t, { nativeProtocol: releaseProtocol() });
  const id = await start(a);
  const original = connection.request.bind(connection);
  const queued = Promise.withResolvers(), writable = Promise.withResolvers();
  t.mock.method(connection, 'request', (method, params, guard) => {
    if (method !== unsubscribeMethod) return original(method, params, guard);
    queued.resolve();
    return { promise: writable.promise.then(() => original(method, params, guard).promise) };
  });
  const release = call(unsubscribeMethod, { threadId: id });
  await queued.promise;
  assert.equal((await call('turn/start', { threadId: id, input: turnInput })).error.code, 'threadBusy');
  connection.emit('notification', { method: 'thread/status/changed', params: { threadId: id, status: { type: 'active' } } });
  writable.resolve();
  assert.equal((await release).state, 'error');
  assert.equal(connection.history.filter(x => x.method === unsubscribeMethod).length, 0);
  assert.equal((await call('turn/start', { threadId: id, input: turnInput })).state, 'ok');
});

test('A1.3 resumed Turn stages early events and exposes only the verified new Turn and approvals', async t => {
  const { bridge, connection, a, call, start } = await fixture(t, { nativeProtocol: releaseProtocol() });
  const id = await start(a);
  const first = (await call('turn/start', { threadId: id, input: turnInput })).result.turn;
  connection.complete(id, first.id);
  assert.equal((await call(unsubscribeMethod, { threadId: id })).state, 'ok');
  assert.equal((await call('thread/resume', { threadId: id })).state, 'ok');
  const original = connection.request.bind(connection);
  const notify = (method, params) => connection.emit('notification', { method, params: { threadId: id, ...params } });
  const approve = (nativeId, turnId) => connection.emit('request', {
    id: nativeId, method: command, params: { threadId: id, turnId, cwd: a }
  });
  const staged = Promise.withResolvers(), reply = Promise.withResolvers();
  t.mock.method(connection, 'request', (method, params, guard) => {
    const outgoing = original(method, params, guard);
    if (method !== 'turn/start') return outgoing;
    return { ...outgoing, promise: outgoing.promise.then(response => {
      notify('turn/started', { turn: first });
      notify('item/completed', { turnId: first.id, item: { type: 'agentMessage', id: 'old', text: 'prior generation output' } });
      notify('turn/completed', { turn: { ...first, status: 'completed', items: [{ type: 'agentMessage', id: 'large-old',
        text: 'old'.repeat(24000) }] } });
      approve(50, first.id);
      approve(51, response.result.turn.id);
      staged.resolve();
      return reply.promise.then(() => response);
    }) };
  });
  const starting = call('turn/start', { threadId: id, input: turnInput });
  await staged.promise;
  assert.deepEqual(bridge.pending.list(id), []);
  reply.resolve();
  const newest = (await starting).result.turn;
  const result = await bridge.receive({ epoch: 'e', threadId: id, waitMs: 0, detail: 'all' });
  assert.doesNotMatch(JSON.stringify(result), /prior generation output/);
  assert.equal(result.gap, false);
  assert.deepEqual(result.messages.filter(entry => entry.message?.method === 'turn/started').map(entry => entry.message.params.turn.id), [newest.id]);
  const [current] = result.pendingRequests;
  assert.equal(result.pendingRequests.length, 1);
  assert.equal(current.params.turnId, newest.id);
  assert.equal((await bridge.respond({ epoch: 'e', threadId: id, requestHandle: current.requestHandle, result: { decision: 'decline' } })).state, 'forwarded');
  assert.deepEqual(connection.sent.map(request => request.id), [51]);
});

test('resumed Turn progress preserves the order of dropped early events and completion', async t => {
  for (const expectedGaps of [['before'], ['after'], ['before', 'after']]) {
    const { bridge, connection, a, call, start } = await fixture(t, { nativeProtocol: releaseProtocol() });
    const threadId = await start(a);
    const prior = (await call('turn/start', { threadId, input: turnInput })).result.turn;
    connection.complete(threadId, prior.id);
    assert.equal((await call(unsubscribeMethod, { threadId })).state, 'ok');
    assert.equal((await call('thread/resume', { threadId })).state, 'ok');
    const previousTurn = (await call('turn/start', { threadId, input: turnInput })).result.turn;
    connection.complete(threadId, previousTurn.id);
    connection.threads.get(threadId).turns = [{ id: previousTurn.id, status: 'completed', items: [] }];
    const previousScope = { epoch: 'e', threadId, turnId: previousTurn.id };
    const { read } = await progressSdk(t, bridge);
    const previous = (await read(previousScope)).structuredContent;
    assert.equal(previous.status, 'completed');

    const request = connection.request.bind(connection);
    t.mock.method(connection, 'request', (method, params, guard) => {
      const outgoing = request(method, params, guard);
      if (method !== 'turn/start') return outgoing;
      return { ...outgoing, promise: outgoing.promise.then(response => {
        const turnId = response.result.turn.id;
        const notify = (method, params) => connection.emit('notification', { method, params: { threadId, turnId, ...params } });
        const oversizedItem = { id: 'dropped-early', type: 'agentMessage', text: 'x'.repeat(70_000) };
        const drop = () => notify('item/completed', { item: oversizedItem });
        notify('error', { willRetry: false,
          error: { message: 'fixture provider error', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } } });
        if (expectedGaps.includes('before')) {
          drop();
          drop();
        }
        connection.threads.get(threadId).turns.push({ id: turnId, status: 'completed', items: [] });
        connection.complete(threadId, turnId);
        if (expectedGaps.includes('after')) drop();
        return response;
      }) };
    });

    const accepted = await call('turn/start', { threadId, input: turnInput });
    assert.equal(accepted.state, 'ok');
    const scope = { epoch: 'e', threadId, turnId: accepted.result.turn.id };
    assert.equal(accepted.result.turn.status, 'inProgress');
    assert.equal(accepted.card, undefined, 'completion before the receipt precludes a tracking hint');
    const events = await bridge.receive({ epoch: scope.epoch, threadId, waitMs: 0 });
    assert.equal(events.gap, true);
    const completion = events.messages.find(entry => entry.message?.method === 'turn/completed' &&
      entry.message.params.turn.id === scope.turnId);
    assert.ok(completion);
    const gaps = events.messages.filter(entry => entry.message?.method === 'bridge/eventGap');
    assert.deepEqual(gaps.map(entry => entry.sequence < completion.sequence ? 'before' : 'after'), expectedGaps);
    assert.ok(gaps.every(entry => entry.message.source === 'bridge' && entry.message.params.turnId === scope.turnId));
    assert.ok(!events.messages.some(entry => entry.message?.params?.item?.id === 'dropped-early'));

    const first = (await read(scope)).structuredContent;
    const resumed = (await read({ ...scope, ...progressPosition(first) })).structuredContent;
    const provisional = expectedGaps.includes('after');
    for (const snapshot of [first, resumed]) {
      assert.equal(snapshot.status, provisional ? 'unknown' : 'completed');
      assert.equal(snapshot.provisionalTerminal, provisional ? 'completed' : undefined);
      assert.equal(snapshot.nativeError, provisional);
      assert.equal(snapshot.nativeErrorDetails?.httpStatusCode, provisional ? 503 : undefined);
    }

    for (const size of [28_000, 140_000]) connection.emit('notification', { method: 'item/completed', params: {
      threadId, turnId: scope.turnId, item: { id: 'truncated', type: 'agentMessage', text: 'x'.repeat(size) }
    } });
    const tail = await bridge.receive({ epoch: scope.epoch, threadId, cursor: events.nextCursor, waitMs: 0 });
    assert.equal(tail.gap, true);
    assert.equal(tail.windowGap, false);
    assert.equal(tail.messages.length, 2);
    for (const entry of tail.messages) {
      assert.equal(entry.truncated, true);
      assert.deepEqual(entry.message, { method: 'item/completed', params: { threadId, turnId: scope.turnId } });
    }
    for (const args of [previousScope, { ...previousScope, ...progressPosition(previous) }]) {
      const snapshot = (await read(args)).structuredContent;
      assert.equal(snapshot.status, 'completed');
      assert.equal(snapshot.terminalUnconfirmed, undefined);
      assert.equal(snapshot.nativeError, false);
      assert.ok(!snapshot.notices.includes('eventTruncated'));
    }
  }
});

test('resumed Turn buffer keeps overflow global only when the selected Turn may have lost events', async t => {
  for (const tracked of [true, false]) {
    const { bridge, connection, a, call, start } = await fixture(t, { nativeProtocol: releaseProtocol() });
    const threadId = await start(a);
    const prior = (await call('turn/start', { threadId, input: turnInput })).result.turn;
    connection.complete(threadId, prior.id);
    assert.equal((await call(unsubscribeMethod, { threadId })).state, 'ok');
    assert.equal((await call('thread/resume', { threadId })).state, 'ok');
    const earlier = (await call('turn/start', { threadId, input: turnInput })).result.turn;
    connection.complete(threadId, earlier.id);
    connection.threads.get(threadId).turns = [{ id: earlier.id, status: 'completed', items: [] }];
    const earlierScope = { epoch: 'e', threadId, turnId: earlier.id };
    const earlierProgress = await bridge.progress(earlierScope);
    assert.equal(earlierProgress.status, 'completed');

    const request = connection.request.bind(connection);
    t.mock.method(connection, 'request', (method, params, guard) => {
      const outgoing = request(method, params, guard);
      if (method !== 'turn/start') return outgoing;
      return { ...outgoing, promise: outgoing.promise.then(response => {
        const turnId = response.result.turn.id;
        const drop = id => connection.emit('notification', { method: 'item/completed', params: {
          threadId, turnId: id, item: { id: 'dropped', type: 'agentMessage', text: 'x'.repeat(70_000) }
        } });
        if (tracked) drop(turnId);
        for (let i = 0; i < (tracked ? 31 : 32); i++) drop('other-' + i);
        drop(tracked ? 'overflow-other' : turnId);
        return response;
      }) };
    });

    const accepted = await call('turn/start', { threadId, input: turnInput });
    assert.equal(accepted.state, 'ok');
    assert.equal(Boolean(accepted.card), tracked);
    const turnId = accepted.result.turn.id;
    const events = await bridge.receive({ epoch: 'e', threadId, waitMs: 0 });
    const gaps = events.messages.filter(entry => entry.message?.method === 'bridge/eventGap');
    assert.deepEqual(gaps.map(entry => entry.message.params), [tracked ? { threadId, turnId } : { threadId }]);
    assert.equal(events.windowGap, false);
    const progress = await bridge.progress({ ...earlierScope, ...progressPosition(earlierProgress) });
    assert.equal(progress.terminalUnconfirmed, tracked ? undefined : true);
    const steer = await call('turn/steer', { threadId, expectedTurnId: turnId, input: turnInput });
    assert.equal(steer.state, tracked ? 'ok' : 'error');
    if (!tracked) assert.match(steer.error.message, /uncertain/i);
  }
});

test('A1.3 unsupported method, invalid params, account, directory and epoch fail before dispatch', async t => {
  const legacy = await fixture(t);
  const oldId = await legacy.start(legacy.a);
  await assert.rejects(legacy.call(unsubscribeMethod, { threadId: oldId }), /Method not allowed/);
  const { bridge, connection, a, outside, call, start } = await fixture(t, { nativeProtocol: releaseProtocol() });
  const id = await start(a);
  const route = { method: unsubscribeMethod, params: { threadId: id }, requestKey: 'evidence' };
  await assert.rejects(bridge.call({ ...route, expectedEpoch: 'retired' }), /Stale epoch/);
  assert.equal((await call(unsubscribeMethod, { threadId: id, extra: 'forbidden' })).state, 'error');
  assert.equal((await call(unsubscribeMethod, { threadId: 'foreign' })).state, 'error');
  connection.threads.get(id).cwd = outside;
  assert.equal((await call(unsubscribeMethod, { threadId: id })).state, 'error');
  assert.equal(connection.history.filter(x => x.method === unsubscribeMethod).length, 0);
  connection.threads.get(id).cwd = a;
  connection.threads.get(id).status = { type: 'notLoaded' };
  const original = connection.request.bind(connection);
  t.mock.method(connection, 'request', (method, params, guard) => {
    const outgoing = original(method, params, guard);
    return method === unsubscribeMethod ? { ...outgoing, promise: outgoing.promise.then(() => ({ result: { status: 'notLoaded' } })) } : outgoing;
  });
  assert.equal((await call(unsubscribeMethod, { threadId: id })).result.status, 'notLoaded');
});

test('A1.3 two MCP sessions share explicit release and preserve a different active Thread', async t => {
  const { bridge, connection, a, b } = await fixture(t, { nativeProtocol: releaseProtocol() });
  const clients = [];
  const endpoints = [];
  for (const name of ['session-one', 'session-two']) {
    const server = buildMcp(bridge);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name, version: '1.0.0' });
    await server.connect(serverSide);
    await client.connect(clientSide);
    endpoints.push(client);
    clients.push(async (tool, args) => (await client.callTool({ name: tool, arguments: args })).structuredContent);
    t.after(async () => { await client.close(); await server.close(); });
  }
  const [one, two] = clients;
  let key = 0;
  const call = (client, method, params) => {
    const scope = { params, expectedEpoch: 'e', requestKey: String(++key) };
    return method === 'turn/start' ? client('codex_turn_start', scope) : client(
      method.startsWith('thread/') ? 'codex_thread_lifecycle' : 'codex_turn_control', { ...scope, method });
  };
  const events = (client, threadId, cursor) => client('codex_thread_events', { epoch: 'e', threadId, cursor, waitMs: 0 });
  const id = (await call(one, 'thread/start', { cwd: a })).result.thread.id;
  const other = (await call(two, 'thread/start', { cwd: b })).result.thread.id;
  const turn = (await call(two, 'turn/start', { threadId: other, input: turnInput })).result.turn.id;
  const snapshot = await events(two, other);
  assert.equal((await events(two, id)).threadId, id);
  assert.equal((await call(one, unsubscribeMethod, { threadId: other })).error.code, 'threadBusy');
  assert.equal((await call(one, unsubscribeMethod, { threadId: id })).state, 'ok');
  assert.equal((await events(two, id)).state, 'error');
  await endpoints[0].close();
  connection.complete(other, turn);
  const result = await events(two, other, snapshot.nextCursor);
  assert.equal(result.gap, false);
  assert.ok(result.messages.some(entry => entry.message?.method === 'turn/completed'));
  assert.equal(connection.history.filter(rpc => rpc.method === unsubscribeMethod).length, 1);
});

test('A1.3 synthetic connection retirement preserves an unknown release receipt without admitting a late result', async t => {
  const { bridge, connection, a, call, start } = await fixture(t, { nativeProtocol: releaseProtocol() });
  const id = await start(a);
  const original = connection.request.bind(connection);
  const reached = Promise.withResolvers(), response = Promise.withResolvers();
  t.mock.method(connection, 'request', (method, params, guard) => {
    const outgoing = original(method, params, guard);
    if (method !== unsubscribeMethod) return outgoing;
    reached.resolve();
    return { ...outgoing, promise: response.promise };
  });
  const released = call(unsubscribeMethod, { threadId: id }, 'retired-native-release');
  await reached.promise;
  connection.close();
  const receipt = await released;
  assert.equal(receipt.state, 'unknown');
  assert.equal(receipt.threadId, id);
  response.resolve({ result: { status: 'unsubscribed' } });
  await assert.rejects(bridge.receive({ epoch: 'replacement', rpcId: receipt.rpcId }), /Stale epoch/);
  assert.deepEqual(await bridge.receive({ epoch: 'e', rpcId: receipt.rpcId }), receipt);
  assert.equal((await bridge.query({ method: 'bridge/status' })).result.rpcCapacity.threads.admitted, 1);
});
async function fixture(t, { sandbox, approvalPolicy, approvalsReviewer, networkAccess, defaultModel, defaultReasoningEffort,
  artifactRootName, nativeProtocol = protocol, epoch = 'e', ...options } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-integrated-'))); const a = join(root, 'a'), b = join(root, 'b'), outside = join(root, 'outside');
  await Promise.all([a,b,outside].map(p => mkdir(p)));
  const tempArtifactsDir = artifactRootName === undefined ? undefined : join(root, artifactRootName);
  const boundary = await createBoundary({
    allowedRoots: [a,b], nativeFields: nativeProtocol.fields, sandbox, approvalPolicy, approvalsReviewer, networkAccess,
    defaultModel, defaultReasoningEffort, tempArtifactsDir
  });
  const connection = new FixtureConnection();
  connection.epoch = epoch;
  const bridge = new Bridge({ connection, boundary, protocol: nativeProtocol, idKey, sanitize: createSanitizer(['private-test-secret']), ...options });
  t.after(async () => { connection.close(); await rm(root, { recursive: true, force: true }); });
  let next = 0; const call = (method, params, requestKey = 'k' + ++next) => bridge.call({ expectedEpoch: epoch, method, params, requestKey });
  const start = async cwd => (await call('thread/start', { cwd })).result.thread.id;
  return { bridge, connection, a, b, outside, call, start, tempArtifactsDir };
}

test('Test owner browser native tool stays in its explicit admission and fences native replies', async t => {
  const method = 'item/tool/call', name = 'test_owner_browser';
  const deviceId = 'b'.repeat(64), epoch = randomUUID();
  const tool = {type:'function',name,description:'Synthetic Test tool',inputSchema:{type:'object'}};
  const fields = new Map(protocolFields).set('thread/start',new Set([...protocolFields.get('thread/start'),'dynamicTools']));
  const nativeProtocol = {...protocol, fields,supportsOwnerBrowser:true,
    params:(m,p)=>Object.keys(p).every(k=>fields.get(m)?.has(k)),request:m=>m===method || protocol.request(m)};
  let held = false, invoked = 0, deliveries = 0;
  const ownerBrowser = { tool, canRegister:async task=>task.taskKey==='browser',
    async perform(scope, operation, current, deliver) {
      invoked++;
      assert.equal(scope.taskKey,'browser');
      assert.equal(operation,'read');
      const delivered = await deliver({sameTab:true,documentReady:true},()=>current() && !held);
      if (delivered) deliveries++;
      return delivered;
    }
  };
  const {bridge,connection,a,call,start} = await fixture(t,{nativeProtocol,ownerBrowser,deviceId,epoch,
    build:{state:'unknown',instanceId:'test-instance'}});
  const credential = {cwd:a,projectId:'synthetic',taskKey:'browser',expectedEpoch:epoch,requestKey:'test-owner'};
  await assert.rejects(bridge.startOwnerBrowserThread({...credential,taskKey:'other'}),{code:'scopeRejected'});
  const server = buildMcp(bridge,undefined,undefined,undefined,async()=>({state:'notFound'}),{deviceId});
  const client = new Client({name:'synthetic-owner-host',version:'1'});
  const [left,right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  t.after(()=>client.close());
  const hostTool = 'codex_test_owner_browser_thread_start';
  assert.ok((await client.listTools()).tools.some(tool=>tool.name===hostTool));
  const opened = await client.callTool({name:hostTool,arguments:{...credential,expectedDeviceId:deviceId}});
  const selected = opened.structuredContent.result.thread.id;
  assert.deepEqual(connection.history[0].p.dynamicTools,[tool]);
  assert.equal(Object.hasOwn(connection.history[0].p,'isolatedDynamicTools'),false);
  const ordinary = await start(a);
  assert.equal(Object.hasOwn(connection.history.findLast(rpc=>rpc.method==='thread/start').p,'dynamicTools'),false);
  const active = (await call('turn/start',{threadId:selected,input:turnInput})).result.turn.id;
  const other = (await call('turn/start',{threadId:ordinary,input:turnInput})).result.turn.id;
  const respond = connection.respond.bind(connection);
  t.mock.method(connection,'respond',async (id,payload,guard)=>{
    const sent = await respond(id,payload,guard);
    if (sent) connection.emit('notification',{method:'serverRequest/resolved',params:{threadId:selected,requestId:id}});
    return sent;
  });
  const request = (id,threadId=selected,turnId=active,args={operation:'read'},callId=String(id)) =>
    connection.emit('request',{id,method,params:{threadId,turnId,namespace:null,callId,tool:name,arguments:args}});
  const tick = () => new Promise(resolve=>setImmediate(resolve));
  request(1,ordinary,other);
  request(2,selected,'stale');
  request(3,selected,active,{operation:'read',threadId:ordinary});
  await tick();
  assert.equal(invoked,0);
  assert.ok(connection.sent.slice(0,3).every(row=>row.payload.result.success===false));
  request(4);
  await tick();
  assert.equal(invoked,1);
  assert.deepEqual(connection.sent.find(row=>row.id===4).payload.result,{success:true,
    contentItems:[{type:'inputText',text:'{"sameTab":true,"documentReady":true}'}]});
  assert.equal(deliveries,0,'a serverRequest/resolved event does not prove a dynamic tool completion');
  const completion = (threadId,turnId,callId,success=true) => connection.emit('notification',{
    method:'item/completed',params:{threadId,turnId,completedAtMs:1,item:{type:'dynamicToolCall',id:callId,tool:name,arguments:{operation:'read'},
      status:success?'completed':'failed',success}}
  });
  completion(ordinary,other,'4');
  completion(selected,'stale','4');
  completion(selected,active,'wrong-call');
  await tick();
  assert.equal(deliveries,0);
  completion(selected,active,'4');
  await tick();
  assert.equal(deliveries,1);
  request(4);
  request(5,selected,active,undefined,'4');
  await tick();
  assert.equal(invoked,1);
  assert.equal(connection.sent.filter(row=>row.id===4).length,1);
  let unblock;
  connection.waitForWrite = () => new Promise(resolve=>{unblock=resolve;});
  request(6);
  await tick();
  held = true;
  connection.waitForWrite = undefined;
  unblock();
  await tick();
  assert.equal(connection.sent.find(row=>row.id===6).payload.result.success,false);
  held = false;
  request(8);
  await tick();
  completion(selected,active,'8',false);
  await tick();
  assert.equal(deliveries,1,'failed completion never confirms successful delivery');
  connection.complete(selected,active);
  request(7);
  await tick();
  assert.equal(invoked,3);
  assert.equal(connection.sent.find(row=>row.id===7).payload.result.success,false);
});

const progressPosition = ({ cursor, continuation }) => ({ cursor, continuation });

async function trackedProgressFixture(t, { primary = false, serial = false, lastTurn = 0 } = {}) {
  const deviceId = 'b'.repeat(64), epoch = randomUUID();
  const taskEvents = ['turn/plan/updated', 'thread/goal/updated', 'thread/goal/cleared'];
  const nativeProtocol = { ...protocol, events: [...protocol.events, ...taskEvents],
    notification: method => taskEvents.includes(method) || protocol.notification(method) };
  const { bridge, connection, call, start, a, b } = await fixture(t, { deviceId, epoch, nativeProtocol });
  connection.makeId = () => {
    const hex = Date.now().toString(16).padStart(12, '0') + '7' + randomBytes(10).toString('hex');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-a' +
      hex.slice(17, 20) + '-' + hex.slice(20, 32);
  };
  const threads = await Promise.all([start(a), start(a), start(b)]);
  const turns = await Promise.all(threads.map(threadId => call('turn/start', { threadId, input: turnInput })));
  const dataRoot = await realpath(await mkdtemp(join(process.platform === 'win32' ? b : homedir(), 'bridge-card-state-')));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const options = { dataRoot, deviceId, ...bridge.boundary, sanitize: bridge.sanitize };
  const registry = createTaskRegistry(options), store = createTaskHandoffs(options);
  const task = { projectId: 'fixture', taskKey: 'parallel', cwd: a, threadId: threads[0] };
  const approvedStages = [
    { id: 'build', name: 'Build candidate', role: 'author', dependsOn: [], acceptance: 'Check evidence' },
    { id: 'review', name: 'Review independently', role: 'reviewer', threadId: threads[1], dependsOn: [], acceptance: 'Review evidence' },
    { id: 'verify', name: 'Verify candidate', role: 'verifier', dependsOn: ['build', 'review'], acceptance: 'Run checks' }
  ];
  if (primary) {
    approvedStages[1] = { id: 'review', name: 'Review independently', role: 'reviewer', dependsOn: ['build'], acceptance: 'Review evidence' };
    approvedStages.push({ id: 'report', name: 'Report evidence', role: 'host', dependsOn: ['verify'], acceptance: 'Keep results' });
  }
  if (serial) {
    approvedStages[1] = { id: 'review', name: 'Review manifest', role: 'author', threadId: threads[0],
      dependsOn: ['build'], acceptance: 'Check version evidence' };
  }
  const hash = c => c.repeat(64);
  const plan = { ...task, deviceId, expectedRevision: 0, bindingRevision: 1,
    requirements: { revision: 1, digest: hash('d'), goal: 'Deliver reviewed work', limits: 'Fixture only', stop: 'After checks', approvedStages },
    candidate: { revision: 1, commit: 'a'.repeat(40), tree: 'b'.repeat(40), diffDigest: hash('a'), untrackedDigest: hash('c') } };
  assert.equal((await registry({ ...task, action: 'bind', expectedEpoch: epoch, relatedThreadIds: threads.slice(1, 2) },
    scope => bridge.assertTaskRegistryAdmission(scope))).state, 'bound');
  if (primary) {
    assert.equal((await registry({ ...task, action: 'update', expectedRevision: 1, status: 'active',
      ...(lastTurn !== null && { lastTurnId: turns[lastTurn].card.scope.turnId }) })).state, 'updated');
    plan.bindingRevision = 2;
  }
  const basis = handoffBasis(plan);
  const runs = turns.map(({ card: { scope } }, i) => ({ stageId: approvedStages[i].id, role: approvedStages[i].role,
    basis, deviceId, epoch, admissionGeneration: scope.expectedAdmissionGeneration, threadId: threads[i], turnId: scope.turnId,
    acceptanceReceipt: hash(String(i + 1)), status: 'active' }));
  plan.hostReport = { basis, status: 'pending', steps: [], todo: [], stageRuns: runs.slice(0, 2),
    evidence: runs.slice(0, 2).map(({ role, threadId, turnId }) =>
      ({ basis, role, scope: 'Original native scope', threadId, turnId, kind: 'received', referenceDigest: hash('4') })) };
  if (primary) plan.hostReport = { basis, status: 'pending', todo: [], evidence: [], steps: approvedStages.map((stage, i) =>
    ({ name: stage.name, status: ['done', 'active', 'pending', 'pending'][i] })) };
  assert.equal((await store.save(plan)).state, 'saved');
  const scope = { projectId: task.projectId, taskKey: task.taskKey, threadId: task.threadId, expectedDeviceId: deviceId,
    planRevision: plan.requirements.revision, planDigest: plan.requirements.digest };
  const progressHtml = await readFile(new URL('../src/progress.html', import.meta.url), 'utf8');
  const server = buildMcp(bridge, undefined, undefined, progressHtml, registry, { deviceId }, undefined, store);
  const client = new Client({ name: 'task-progress-fixture', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  t.after(async () => { await client.close(); await server.close(); });
  const event = (i, method, params) => connection.emit('notification',
    { method, params: { threadId: threads[i], turnId: runs[i].turnId, ...params } });
  const report = (i, text) => event(i, 'item/completed', { item: { id: randomUUID(), type: 'agentMessage', phase: 'commentary', text } });
  const fileRoot = join(dataRoot, 'task-registry');
  const persisted = async () => Promise.all(['bindings.json', 'handoffs.json'].map(name => readFile(join(fileRoot, name), 'utf8')));
  const nextTurn = threadId => call('turn/start', { threadId, input: turnInput });
  return { bridge, connection, a, b, runs, plan, scope, client, store, event, report, persisted, nextTurn, task, registry };
}

const primaryChecklist = 'CB_STEPS_V1\n[x] P01 核实 Git 分支、Commit SHA、版本号及工作区状态；明确实际核查基线。\n' +
  '[>] P02 对照中英文安装文档、安装命令、环境依赖、启动方式及版本说明；记录实际差异、遗漏及错误。\n' +
  '[ ] P03 结合当前源码和配置进行最终复核；确认问题依据、文件位置及未验证事项。\n' +
  '[ ] P04 汇总结论并保留任务记录；计划、任务编号、执行结果及验收记录可跨会话追踪。';

test('overall task progress observes the exact accepted primary Turn without stage runs', async t => {
  const f = await trackedProgressFixture(t, { primary: true });
  const read = async () => (await f.client.callTool({ name: 'codex_task_progress_read', arguments: f.scope })).structuredContent;
  const before = await f.persisted();
  const nativeCalls = f.connection.history.length;
  f.report(0, primaryChecklist);
  const active = await read();
  assert.deepEqual(active.report.steps.map(s => s.status), Array(4).fill('pending'));
  const group = active.execution.groups[0];
  assert.equal(group.scope, 'task');
  assert.equal(group.stageId, undefined);
  assert.equal(group.status, 'inProgress');
  assert.equal(group.source, 'executor');
  assert.deepEqual(group.steps.map(s => s.step), primaryChecklist.split('\n').slice(1).map(line => line.slice(4)));
  assert.equal(active.execution.incomplete, false);
  f.connection.complete(f.runs[0].threadId, f.runs[0].turnId, 'completed');
  const ended = await read();
  assert.equal(ended.execution.groups[0].status, 'completed');
  assert.deepEqual(ended.report, active.report);
  assert.equal(ended.finalReport, undefined);
  assert.deepEqual(await f.persisted(), before);
  assert.ok(f.connection.history.slice(nativeCalls).every(r => ['thread/turns/list', 'thread/items/list', 'thread/read'].includes(r.method)));
  assert.equal(f.connection.sent.length, 0);
});

test('overall task progress rejects missing, wrong and superseded primary Turn witnesses', async t => {
  const read = async f => (await f.client.callTool({ name: 'codex_task_progress_read', arguments: f.scope })).structuredContent;
  const unseen = { groups: [], incomplete: true };
  for (const lastTurn of [null, 1]) {
    const f = await trackedProgressFixture(t, { primary: true, lastTurn });
    f.report(0, primaryChecklist);
    assert.deepEqual((await read(f)).execution, unseen);
  }
  const f = await trackedProgressFixture(t, { primary: true });
  f.report(0, primaryChecklist);
  f.connection.complete(f.runs[0].threadId, f.runs[0].turnId, 'interrupted');
  const ended = await read(f);
  assert.equal(ended.execution.groups[0].status, 'interrupted');
  f.bridge.events.release(f.runs[0].threadId);
  f.bridge.events.admit(f.runs[0].threadId, { retainEarly: false });
  assert.deepEqual((await read(f)).execution, unseen);
});

test('overall task progress fences a concurrent binding change and never replaces invalid stage runs', async t => {
  const f = await trackedProgressFixture(t, { primary: true });
  const read = async () => (await f.client.callTool({ name: 'codex_task_progress_read', arguments: f.scope })).structuredContent;
  const invalid = { ...f.plan.hostReport, stageRuns: [{ ...f.runs[0], stageId: 'unapproved' }] };
  assert.equal((await f.store.save({ ...f.plan, expectedRevision: 1, hostReport: invalid })).state, 'saved');
  assert.equal((await read()).execution, undefined);
  assert.equal((await f.store.save({ ...f.plan, expectedRevision: 2, hostReport: { ...f.plan.hostReport, stageRuns: [] } })).state, 'saved');
  f.report(0, primaryChecklist);
  assert.equal((await read()).execution.groups[0].scope, 'task');
  const reached = Promise.withResolvers(), resume = Promise.withResolvers();
  const original = f.bridge.progress.bind(f.bridge);
  t.mock.method(f.bridge, 'progress', async (...args) => {
    reached.resolve();
    await resume.promise;
    return original(...args);
  });
  const pending = read();
  await reached.promise;
  assert.equal((await f.registry({ ...f.task, action: 'update', expectedRevision: 2, lastTurnId: f.runs[1].turnId })).state, 'updated');
  resume.resolve();
  assert.equal((await pending).state, 'waitingForReport');
});

test('overall task progress withholds a primary observation if the registry links the Turn to another task during the read', async t => {
  const f = await trackedProgressFixture(t, { primary: true });
  const read = async () => (await f.client.callTool({ name: 'codex_task_progress_read', arguments: f.scope })).structuredContent;
  const reached = Promise.withResolvers(), resume = Promise.withResolvers();
  const original = f.bridge.progress.bind(f.bridge);
  t.mock.method(f.bridge, 'progress', async (...args) => {
    reached.resolve();
    await resume.promise;
    return original(...args);
  });
  const pending = read();
  await reached.promise;
  assert.equal((await f.registry({ ...f.task, taskKey: 'other', action: 'bind', expectedEpoch: f.runs[0].epoch,
    lastTurnId: f.runs[0].turnId }, scope => f.bridge.assertTaskRegistryAdmission(scope))).state, 'bound');
  resume.resolve();
  const result = await pending;
  assert.deepEqual(result.execution, { groups: [], incomplete: true });
  assert.deepEqual((await read()).execution, result.execution);
});

test('overall task progress observes an accepted primary stage after an independently accepted prerequisite', async t => {
  const f = await trackedProgressFixture(t, { serial: true });
  const first = f.runs[0];
  f.connection.complete(first.threadId, first.turnId, 'completed');
  const { card } = await f.nextTurn(first.threadId);
  const next = { ...first, stageId: 'review', turnId: card.scope.turnId, acceptanceReceipt: '9'.repeat(64) };
  const done = { ...first, status: 'done', resultStatus: 'completed', resultReceipt: '6'.repeat(64), reviewReceipt: '7'.repeat(64) };
  const save = (expectedRevision, stage = next) => f.store.save({ ...f.plan, expectedRevision,
    hostReport: { ...f.plan.hostReport, stageRuns: [done, stage], evidence: [f.plan.hostReport.evidence[0]] } });
  assert.equal((await save(1)).state, 'saved');
  f.event(0, 'turn/plan/updated', { turnId: next.turnId, plan: [{ step: 'Check package version', status: 'inProgress' }] });
  const read = async () => (await f.client.callTool({ name: 'codex_task_progress_read', arguments: f.scope })).structuredContent;
  const tracked = await read();
  assert.deepEqual(tracked.report.steps.map(step => step.status), ['done', 'active', 'pending']);
  assert.deepEqual(tracked.execution, { incomplete: false, groups: [{ stageId: 'review', status: 'inProgress', source: 'native',
    steps: [{ step: 'Check package version', status: 'inProgress' }] }] });
  f.connection.complete(next.threadId, next.turnId, 'completed');
  assert.equal((await read()).execution.groups[0].status, 'completed');
  assert.deepEqual((await read()).report, tracked.report);
  for (const [i, patch] of [{ epoch: randomUUID() }, { admissionGeneration: randomUUID() }, { turnId: randomUUID() }].entries()) {
    assert.equal((await save(i + 2, { ...next, ...patch })).state, 'saved');
    assert.deepEqual((await read()).execution, { groups: [], incomplete: true });
  }
});

test('overall task progress shows an exact primary Turn without treating its dependency as accepted', async t => {
  const f = await trackedProgressFixture(t, { primary: true, serial: true });
  const first = f.runs[0];
  f.connection.complete(first.threadId, first.turnId, 'completed');
  const { card } = await f.nextTurn(first.threadId);
  const next = { ...first, stageId: 'review', turnId: card.scope.turnId, acceptanceReceipt: '9'.repeat(64) };
  const done = { ...first, status: 'done', resultStatus: 'completed', resultReceipt: '6'.repeat(64) };
  const save = (expectedRevision, stage = next) => f.store.save({ ...f.plan, expectedRevision,
    hostReport: { ...f.plan.hostReport, stageRuns: [done, stage] } });
  const read = async () => (await f.client.callTool({ name: 'codex_task_progress_read', arguments: f.scope })).structuredContent;
  assert.equal((await save(1)).state, 'saved');
  const before = await f.persisted();
  const nativeCalls = f.connection.history.length;
  f.event(0, 'turn/plan/updated', { turnId: next.turnId, plan: [{ step: 'Check package version', status: 'inProgress' }] });
  const active = await read();
  assert(active.report.steps.every(stage => stage.status === 'pending'));
  assert.deepEqual(active.execution, { incomplete: false, groups: [], primary: { scope: 'task', status: 'inProgress', source: 'native',
    steps: [{ step: 'Check package version', status: 'inProgress' }] } });
  f.connection.complete(next.threadId, next.turnId, 'completed');
  const ended = await read();
  assert.equal(ended.execution.primary.status, 'completed');
  assert.deepEqual(ended.report, active.report);
  assert.deepEqual(await f.persisted(), before);
  assert(f.connection.history.slice(nativeCalls).every(entry => ['thread/turns/list', 'thread/items/list', 'thread/read'].includes(entry.method)));
  for (const [index, mismatch] of [{ epoch: randomUUID() }, { admissionGeneration: randomUUID() }, { turnId: randomUUID() }].entries()) {
    assert.equal((await save(index + 2, { ...next, ...mismatch })).state, 'saved');
    assert.deepEqual((await read()).execution, { groups: [], incomplete: true });
  }
});

test('overall task progress preserves the Goal anchor without admitting same-root native Turns', async t => {
  const f = await trackedProgressFixture(t, { primary: true });
  const { threadId, epoch, turnId, admissionGeneration } = f.runs[0];
  const activeGoal = { threadId, status: 'active', createdAt: 1 };
  const read = async () => (await f.client.callTool({ name: 'codex_task_progress_read', arguments: f.scope })).structuredContent;
  const before = await f.persisted();
  f.event(0, 'thread/goal/updated', { goal: activeGoal });
  f.report(0, 'CB_STEPS_V1\n[x] Original Turn checklist');
  f.connection.complete(threadId, turnId, 'completed');
  assert.deepEqual((await read()).execution.groups[0]?.goal, { status: 'active', unverifiedTurnStart: false });
  const another = randomUUID();
  f.event(0, 'turn/started', { turnId: another, turn: { id: another, rootTurnId: turnId, status: 'inProgress' } });
  const thread = f.connection.threads.get(threadId);
  thread.status = { type: 'active' };
  thread.turns = [{ id: another, status: 'inProgress', items: [] }];
  f.event(0, 'item/completed', { turnId: another, item: { id: randomUUID(), type: 'agentMessage', phase: 'commentary',
    text: 'CB_STEPS_V1\n[>] Unverified step' } });
  const seen = await read();
  assert.deepEqual(seen.execution.groups[0], { scope: 'task', status: 'completed', source: 'executor',
    steps: [{ step: 'Original Turn checklist', status: 'completed' }],
    goal: { status: 'active', unverifiedTurnStart: true }, nativeObservation: { status: 'inProgress' } });
  assert(!JSON.stringify(seen.execution).includes(another));
  assert(!JSON.stringify(seen.execution).includes('Unverified step'));
  assert(seen.report.steps.every(stage => stage.status === 'pending'));
  const unknown = await f.bridge.progress({ epoch, threadId, turnId: another, expectedAdmissionGeneration: admissionGeneration });
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.activeTurnVerified, undefined);
  assert.deepEqual(unknown.nativeObservation, { status: 'inProgress' });
  thread.turns = [{ id: randomUUID(), status: 'inProgress', items: [] }];
  assert.equal((await read()).execution.groups[0]?.nativeObservation, undefined);
  const previous = await f.bridge.progress({ epoch, threadId, turnId, expectedAdmissionGeneration: admissionGeneration });
  assert.equal(previous.status, 'completed');
  assert.equal(previous.goal.unverifiedTurnStart, true);
  const scope = { epoch, threadId, turnId, expectedAdmissionGeneration: admissionGeneration,
    expectedDeviceId: f.scope.expectedDeviceId, task: { projectId: f.scope.projectId, taskKey: f.scope.taskKey, bindingRevision: 2 },
    verifyTaskBinding: true };
  const singleRead = arguments_ => f.client.callTool({ name: 'codex_progress_read', arguments: arguments_ });
  const original = (await singleRead(scope)).structuredContent;
  assert.equal(original.status, 'completed');
  assert.deepEqual(original.goal, previous.goal);
  assert.equal(original.activeTurnVerified, undefined);
  assert.equal(original.resultRequest, 'unavailable');
  assert.equal((await singleRead({ ...scope, turnId: another })).structuredContent.error.code, 'scopeRejected');
  const nativeWrites = () => f.connection.history.filter(entry => entry.method.startsWith('turn/')).length;
  const writes = nativeWrites();
  for (const target of [turnId, another]) {
    const result = await f.bridge.call({ method: 'turn/interrupt', expectedEpoch: epoch, requestKey: target,
      params: { threadId, turnId: target } });
    assert.equal(result.state, 'error');
  }
  assert.equal(nativeWrites(), writes);
  f.event(0, 'thread/goal/updated', { turnId: another, goal: { ...activeGoal, status: 'complete' } });
  f.event(0, 'turn/completed', { turnId: another, turn: { id: another, status: 'completed' } });
  assert.deepEqual((await read()).execution.groups[0]?.goal, { status: 'complete', unverifiedTurnStart: false });
  f.event(0, 'thread/goal/cleared', {});
  assert.deepEqual((await read()).execution, { groups: [], incomplete: true });
  assert.deepEqual(await f.persisted(), before);
});

test('overall task progress projects scoped parallel Turns without changing stage receipts', async t => {
  const f = await trackedProgressFixture(t);
  const read = async () => (await f.client.callTool({ name: 'codex_task_progress_read', arguments: f.scope })).structuredContent;
  const before = await f.persisted();
  const nativeCalls = f.connection.history.length;
  f.report(0, 'CB_STEPS_V1\n[>] P01 Prepare\n[ ] P02 Apply\n[ ] P03 Verify');
  f.event(1, 'turn/plan/updated', { plan: [{ step: 'Inspect', status: 'inProgress' }] });
  f.report(1, 'CB_STEPS_V1\n[x] Ignore fallback');
  const first = await read();
  assert.equal(first.state, 'ready');
  assert.equal(first.report.revision, 1);
  assert.deepEqual(first.report.steps.map(s => s.status), ['active', 'active', 'pending']);
  assert.deepEqual(first.execution.groups.map(g => [g.stageId, g.source, g.steps[0].step]),
    [['build', 'executor', 'P01 Prepare'], ['review', 'native', 'Inspect']]);
  const text = JSON.stringify(first.execution);
  for (const run of f.runs) for (const field of ['threadId', 'turnId', 'acceptanceReceipt', 'admissionGeneration']) {
    assert.ok(!text.includes(run[field]));
  }
  f.report(0, 'CB_STEPS_V1\n[x] P01 Prepare\n[>] P02 Apply\n[>] P03 Verify');
  for (let i = 0; i < 60; i++) f.event(0, 'item/started', { item: { id: randomUUID(), type: 'commandExecution', command: 'fixture' } });
  const second = await read();
  assert.deepEqual(second.report, first.report);
  assert.deepEqual(second.execution.groups[0].steps.map(s => s.status), ['completed', 'inProgress', 'inProgress']);
  f.connection.complete(f.runs[0].threadId, f.runs[0].turnId, 'interrupted');
  const interrupted = await read();
  assert.equal(interrupted.execution.groups[0].status, 'interrupted');
  assert.deepEqual(interrupted.report, first.report);
  assert.deepEqual(await f.persisted(), before);
  assert.ok(f.connection.history.slice(nativeCalls).every(r => ['thread/turns/list', 'thread/items/list', 'thread/read'].includes(r.method)));
  assert.equal(f.connection.sent.length, 0);
  for (const tampering of [{ cwd: f.b }, { deviceId: 'c'.repeat(64) }, { epoch: randomUUID() },
    { admissionGeneration: randomUUID() }, { turnId: f.runs[1].turnId }]) {
    assert.equal(await f.bridge.taskExecution({ ...f.runs[0], cwd: f.a, ...tampering }), undefined);
  }
  // A concurrent handoff change invalidates the evidence just collected.
  const started = Promise.withResolvers(), proceed = Promise.withResolvers();
  const { expectedDeviceId: deviceId, ...scope } = f.scope;
  const readStarted = f.store.taskProgress({ ...scope, deviceId },
    async () => { started.resolve(); await proceed.promise; return { status: 'inProgress' }; });
  await started.promise;
  assert.equal((await f.store.save({ ...f.plan, expectedRevision: 1,
    hostReport: { ...f.plan.hostReport, todo: ['Check updated evidence'] } })).state, 'saved');
  proceed.resolve();
  const fresh = await readStarted;
  assert.equal(fresh.revision, 2);
  assert.equal(fresh.execution, undefined);

  const { card } = await f.nextTurn(f.runs[0].threadId);
  f.event(0, 'turn/plan/updated', { turnId: card.scope.turnId, plan: [{ step: 'Resume from receipt', status: 'inProgress' }] });
  const stillOriginal = await read();
  assert.equal(stillOriginal.execution.groups[0].status, 'interrupted');
  const resume = { ...f.runs[0], turnId: card.scope.turnId, acceptanceReceipt: '9'.repeat(64) };
  assert.equal((await f.store.save({ ...f.plan, expectedRevision: 2, hostReport: { ...f.plan.hostReport,
    evidence: [{ ...f.plan.hostReport.evidence[0], turnId: resume.turnId }, f.plan.hostReport.evidence[1]],
    stageRuns: [resume, f.runs[1]] } })).state, 'saved');
  const resumed = await read();
  assert.equal(resumed.execution.groups[0].status, 'inProgress');
  assert.deepEqual(resumed.execution.groups[0].steps, [{ step: 'Resume from receipt', status: 'inProgress' }]);
  assert.deepEqual(resumed.report.steps, first.report.steps);
});

test('AP-02 carries one real SDK elicitation across the bounded HTTP session before three native fixture stages', async t => {
  const accepted = { action: 'accept', content: { decision: 'Approve the exact plan' } };
  for (const mode of ['advance', 'decline', 'cancel', 'forged', 'unsupported', 'binding', 'scope', 'expiry',
    'revoke', 'pendingReceipt', 'lateCancel', 'lostAfterCancel', 'failed', 'duplicateCommand', 'wrongInput', 'unknown',
    'reviewFail', 'reviewMissing', 'reviewMismatch', 'reviewAmbiguous', 'candidateChanged', 'candidateReplaced', 'candidateAtDispatch',
    'candidateLink', 'verifierChange', 'taskChanged']) {
    const holdsWriterReceipt = ['pendingReceipt', 'lateCancel', 'lostAfterCancel'].includes(mode);
    await t.test(mode, holdsWriterReceipt ? { timeout: 30_000 } : {}, async t => {
      const deviceId = 'd'.repeat(64), epoch = randomUUID(), token = 'isolated-task-plan-fixture-token-1234';
      const { bridge, connection, a, b, start } = await fixture(t, { deviceId, epoch, sandbox: 'workspace-write' });
      connection.makeId = randomUUID;
      const threadIds = await Promise.all(['writer', 'reviewer', 'verifier'].map(() => start(a)));
      const dataRoot = await realpath(await mkdtemp(join(process.platform === 'win32' ? b : homedir(), 'bridge-plan-bindings-')));
      t.after(() => rm(dataRoot, { recursive: true, force: true }));
      const registry = createTaskRegistry({ dataRoot, directory: bridge.boundary.directory,
        sanitize: bridge.sanitize, deviceId });
      const task = { projectId: 'fixture', taskKey: 'one-plan', cwd: a };
      assert.equal((await registry({ ...task, action: 'bind', expectedEpoch: epoch, threadId: threadIds[0],
        relatedThreadIds: threadIds.slice(1) }, scope => bridge.assertTaskRegistryAdmission(scope))).state, 'bound');
      let unrelated;
      if (mode === 'advance') {
        unrelated = { projectId: 'fixture', taskKey: 'ordinary', cwd: b, threadId: await start(b) };
        assert.equal((await registry({ ...unrelated, action: 'bind', expectedEpoch: epoch },
          scope => bridge.assertTaskRegistryAdmission(scope))).state, 'bound');
      }
      const { result: { items: admissions } } = await bridge.query({ method: 'bridge/thread_admissions', expectedEpoch: epoch });
      const stages = ['writer', 'reviewer', 'verifier'].map((role, index) => ({
        role, threadId: threadIds[index], admission: admissions.find(row => row.threadId === threadIds[index]).generation,
        input: 'Exact fixture input for ' + role, command: 'fixture gate for ' + role
      }));
      const candidate = join(a, 'candidate.txt');
      const candidateText = 'Approved output scope';
      await writeFile(candidate, candidateText);
      let expectedCandidateDigest;
      if (mode === 'advance') {
        const onPath = await lstat(candidate, { bigint: true });
        const handle = await open(candidate, 'r');
        try {
          const opened = await handle.stat({ bigint: true });
          const differences = ['dev', 'ino', 'mode', 'size', 'mtimeNs', 'ctimeNs', 'nlink']
            .filter(field => onPath[field] !== opened[field]);
          if (differences.length) t.diagnostic('Unchanged candidate path and handle stats differ in: ' + differences.join(', '));
        } finally { await handle.close(); }
        const contentDigest = createHash('sha256').update(candidateText).digest('hex');
        expectedCandidateDigest = createHash('sha256').update(JSON.stringify([['candidate.txt', String(onPath.mode), contentDigest]])).digest('hex');
      }
      const progressHtml = await readFile(new URL('../src/progress.html', import.meta.url), 'utf8');
      const http = await startMcp({ bridge, token, port: 0, progressHtml, taskRegistry: registry,
        deviceRouting: { deviceId, sanitize: bridge.sanitize, directory: bridge.boundary.directory, defaultCwd: a } });
      t.after(() => { http.close(); http.closeAllConnections(); });
      if (mode === 'advance') {
        const refused = await fetch('http://127.0.0.1:' + http.address().port + '/mcp/plan', { method: 'POST' });
        assert.equal(refused.status, 401);
      }
      const connect = async (path, capability) => {
        const client = new Client({ name: 'fixture-client', version: '1' },
          capability ? { capabilities: { elicitation: { form: {} } } } : {});
        const transport = new StreamableHTTPClientTransport(new URL(path, 'http://127.0.0.1:' + http.address().port),
          { requestInit: { headers: { 'x-codex-bridge-token': token } } });
        t.after(() => client.close());
        await client.connect(transport);
        return client;
      };
      const client = await connect('/mcp/plan', mode !== 'unsupported');
      const starts = () => connection.history.filter(row => row.method === 'turn/start');
      let respond, prompt;
      const prompted = new Promise(resolve => { prompt = resolve; });
      if (mode !== 'unsupported') client.setRequestHandler(ElicitRequestSchema,
        request => { prompt(request.params); return new Promise(resolve => { respond = resolve; }); });
      const input = { ...task, deviceId, epoch, bindingRevision: 1, stages, candidatePaths: ['candidate.txt'],
        ...(mode === 'expiry' && { deadline: Date.now() - 1 }),
        ...(mode === 'scope' && { cwd: b }) };
      const opening = await client.callTool({ name: 'codex_task_plan_card', arguments: input });
      if (['unsupported', 'expiry', 'scope'].includes(mode)) {
        assert.equal(opening.structuredContent.state, mode === 'unsupported' ? 'confirmationUnavailable' : 'scopeChanged');
        assert.equal(starts().length, 0);
        return;
      }
      assert.equal(opening.structuredContent.state, 'prepared');
      if (mode === 'advance') {
        assert.equal((await client.callTool({ name: 'codex_task_plan_card',
          arguments: { ...input, candidatePaths: ['../outside'] } })).isError, true);
      }
      assert.equal(opening.structuredContent.planId, undefined);
      const identity = { planId: opening._meta['codexBridge/taskPlanId'], digest: opening.structuredContent.digest };
      const action = (operation, revision, args = {}) => client.callTool({ name: 'codex_task_plan_action',
        arguments: { ...identity, operation, revision, ...args } });
      const state = async () => (await client.callTool({ name: 'codex_task_plan_read', arguments: identity })).structuredContent;
      assert.equal((await action('advance', 0)).structuredContent.state, 'prepared');
      assert.equal((await action('confirm', 0, { digest: '0'.repeat(64) })).structuredContent.state, 'planUnavailable');
      assert.equal((await action('advance', 0, { approved: true })).isError, true);
      const confirm = action('confirm', 0);
      const offered = await prompted;
      assert.ok(offered.message.includes(identity.digest));
      assert.ok(stages.every(stage => offered.message.includes(stage.input) && offered.message.includes(stage.command)));
      assert.equal((await action('advance', 1)).structuredContent.state, 'confirming');
      assert.equal(starts().length, 0);
      if (mode === 'binding') {
        assert.equal((await registry({ ...task, action: 'archive', threadId: threadIds[0], expectedRevision: 1 })).state, 'archived');
      }
      respond(mode === 'decline' ? { action: 'decline' } : mode === 'cancel' ? { action: 'cancel' }
        : mode === 'forged' ? { action: 'accept' } : accepted);
      const confirmed = (await confirm).structuredContent;
      const outcomes = { decline: 'declined', cancel: 'cancelled', forged: 'cancelled', binding: 'scopeChanged' };
      assert.equal(confirmed.state, outcomes[mode] ?? 'approved');
      if (outcomes[mode]) {
        assert.equal((await action('advance', confirmed.revision)).structuredContent.state, outcomes[mode]);
        assert.equal((await action('confirm', confirmed.revision)).structuredContent.state, outcomes[mode]);
        assert.equal(starts().length, 0);
        return;
      }
      if (mode === 'advance') {
        const other = await connect('/mcp/plan', false);
        assert.equal((await other.callTool({ name: 'codex_task_plan_read', arguments: identity })).structuredContent.state, 'planUnavailable');
        const legacy = await connect('/mcp', false);
        assert.equal((await legacy.listTools()).tools.some(tool => tool.name.startsWith('codex_task_plan_')), false);
        assert.equal((await client.readResource({ uri: 'ui://codex-bridge/task-plan-v1.html' })).contents[0].text
          .includes('const taskPlanMode = true;'), true);
      }
      if (mode === 'revoke') {
        const request = connection.request.bind(connection);
        let continueMetadata, metadataRequested;
        const observed = new Promise(resolve => { metadataRequested = resolve; });
        t.mock.method(connection, 'request', (method, params, ...rest) => {
          const result = request(method, params, ...rest);
          if (method !== 'thread/read' || params.threadId !== stages[0].threadId) return result;
          return { ...result, promise: result.promise.then(metadata => new Promise(resolve => {
            continueMetadata = () => resolve(metadata);
            metadataRequested();
          })) };
        });
        const run = action('advance', confirmed.revision);
        await observed;
        assert.equal((await action('cancel', confirmed.revision)).structuredContent.state, 'cancelled');
        continueMetadata();
        assert.equal((await run).structuredContent.state, 'cancelled');
        assert.equal(starts().length, 0);
        return;
      }
      let settleWriter;
      if (holdsWriterReceipt) {
        const held = Promise.withResolvers(), release = Promise.withResolvers();
        t.after(() => release.resolve());
        const request = connection.request.bind(connection);
        t.mock.method(connection, 'request', (method, params, ...rest) => {
          const result = request(method, params, ...rest);
          if (method !== 'turn/start' || params.threadId !== stages[0].threadId) return result;
          return { ...result, promise: result.promise.then(async reply => {
            held.resolve();
            await release.promise;
            return reply;
          }) };
        });
        const receive = bridge.ledger.receive.bind(bridge.ledger);
        // Read the real pending receipt only after the fixture has dispatched and held its reply.
        const pending = t.mock.method(bridge.ledger, 'receive', async (args, options) => {
          pending.mock.restore();
          await held.promise;
          return receive({ ...args, waitMs: 0 }, options);
        });
        settleWriter = async rpcId => {
          release.resolve();
          assert.equal((await receive({ epoch, rpcId })).state, 'ok');
        };
      }
      connection.malformedTurn = mode === 'unknown';
      await Promise.all([action('advance', confirmed.revision), action('advance', confirmed.revision)]);
      assert.equal(starts().length, 1);
      let view = await state();
      if (holdsWriterReceipt) {
        assert.equal(view.state, 'acceptancePending');
        assert.ok(view.stages[0].rpcId);
        if (mode !== 'pendingReceipt') {
          const { rpcId } = view.stages[0];
          const cancelled = (await action('cancel', view.revision)).structuredContent;
          assert.equal(cancelled.state, 'cancelled');
          if (mode === 'lostAfterCancel') {
            t.mock.method(bridge, 'receive', async () => { throw Error('Receipt unavailable'); });
          }
          await settleWriter(rpcId);
          view = await state();
          assert.equal(view.state, 'cancelled');
          assert.equal(view.revision, cancelled.revision);
          assert.equal(view.stages[0].rpcId, rpcId);
          assert.equal(view.stages[0].receiptState, mode === 'lateCancel' ? 'accepted' : 'unknown');
          assert.equal(!!view.stages[0].turnId, mode === 'lateCancel');
          assert.equal((await action('advance', view.revision)).structuredContent.state, 'cancelled');
          assert.equal(starts().length, 1);
          return;
        }
        await settleWriter(view.stages[0].rpcId);
        view = (await action('advance', view.revision)).structuredContent;
        assert.equal(view.state, 'running');
        assert.equal(starts().length, 1);
      }
      if (mode === 'unknown') {
        assert.equal(view.state, 'unknown');
        assert.ok(view.stages[0].rpcId);
        await action('advance', view.revision);
        assert.equal(starts().length, 1);
        return;
      }
      assert.equal(view.state, 'running');
      if (mode === 'advance') {
        const { threadId, turnId } = view.stages[0];
        const waiting = nativeRequest(91, threadId, turnId);
        waiting.params.cwd = a;
        connection.emit('request', waiting);
        await new Promise(resolve => setImmediate(resolve));
        view = (await action('advance', view.revision)).structuredContent;
        assert.equal(view.state, 'pendingInteraction');
        assert.equal(starts().length, 1);
        connection.emit('notification', { method: 'serverRequest/resolved', params: { threadId, requestId: waiting.id } });
      }
      for (let index = 0; index < stages.length; index++) {
        const stage = stages[index], turnId = view.stages[index].turnId;
        assert.equal(starts().length, index + 1, 'Expected native dispatch for ' + stage.role);
        const nativeInput = starts()[index].p.input;
        if (index === 0) assert.deepEqual(nativeInput, [{ type: 'text', text: stage.input }]);
        else {
          assert.ok(nativeInput[0].text.startsWith(stage.input + '\n\n'));
          assert.ok(nativeInput[0].text.includes(view.candidateDigest));
          if (expectedCandidateDigest) assert.equal(view.candidateDigest, expectedCandidateDigest);
        }
        assert.equal(starts()[index].p.threadId, stage.threadId);
        assert.equal(starts()[index].p.sandboxPolicy.type, index === 1 ? 'readOnly' : 'workspaceWrite');
        assert.equal(starts()[index].p.approvalPolicy, index === 1 ? 'never' : 'on-request');
        const thread = connection.threads.get(stage.threadId);
        const items = [
          { type: 'userMessage', id: 'input', content: mode === 'wrongInput' ? [{ type: 'text', text: 'Changed input' }] : nativeInput },
          { type: 'commandExecution', id: 'gate', command: stage.command, cwd: a, status: 'completed',
            exitCode: mode === 'failed' || mode === 'duplicateCommand' ? 1 : 0 }
        ];
        if (mode === 'duplicateCommand') items.push({ ...items[1], id: 'second-gate', exitCode: 0 });
        if (index === 1 && mode !== 'reviewMissing') {
          const verdict = mode === 'reviewFail' ? 'fail' : 'pass';
          const candidateDigest = mode === 'reviewMismatch' ? '0'.repeat(64) : view.candidateDigest;
          items.push({ type: 'agentMessage', id: 'verdict', phase: 'final_answer', text: JSON.stringify({ verdict, candidateDigest }) });
          if (mode === 'reviewAmbiguous') items.push({ ...items.at(-1), id: 'second-verdict' });
        }
        thread.turns = [{ id: turnId, status: 'completed', items }];
        connection.complete(stage.threadId, turnId);
        assert.equal((await state()).state, view.state);
        assert.equal(starts().length, index + 1);
        if (mode === 'candidateLink' && index === 0) {
          await unlink(candidate);
          await writeFile(join(b, 'outside.txt'), 'Out of scope');
          await symlink(join(b, 'outside.txt'), candidate);
        }
        if (mode === 'candidateChanged' && index === 1) {
          await writeFile(candidate, 'Changed while in review');
          await writeFile(candidate, candidateText);
        }
        if (mode === 'candidateReplaced' && index === 1) {
          const replacement = join(a, 'replacement.txt');
          await writeFile(replacement, candidateText);
          await rename(replacement, candidate);
        }
        if (mode === 'verifierChange' && index === 2) await writeFile(candidate, 'Changed during verification');
        if (mode === 'taskChanged' && index === 1) {
          assert.equal((await registry({ ...task, action: 'update', threadId: stages[0].threadId, expectedRevision: 1,
            status: 'active' })).state, 'updated');
        }
        if (mode === 'candidateAtDispatch' && index === 1) {
          const request = connection.request.bind(connection);
          t.mock.method(connection, 'request', (method, params, ...rest) => {
            const result = request(method, params, ...rest);
            if (method !== 'thread/read' || params.threadId !== stages[2].threadId) return result;
            return { ...result, promise: result.promise.then(async metadata => {
              await writeFile(candidate, 'Changed in the verifier dispatch window');
              return metadata;
            }) };
          });
        }
        if (unrelated && index === 0) {
          const request = connection.request.bind(connection);
          let releaseRead, notifyRead;
          const readBegan = new Promise(resolve => { notifyRead = resolve; });
          const held = t.mock.method(connection, 'request', (method, params, ...rest) => {
            const result = request(method, params, ...rest);
            if (method !== 'thread/turns/list' || params.threadId !== stage.threadId) return result;
            return { ...result, promise: result.promise.then(metadata => new Promise(resolve => {
              releaseRead = () => resolve(metadata);
              notifyRead();
            })) };
          });
          const advancing = action('advance', view.revision);
          await readBegan;
          try {
            const update = await registry({ ...unrelated, action: 'update', expectedRevision: 1, status: 'active' });
            assert.equal(update.state, 'updated');
          } finally { releaseRead(); held.mock.restore(); }
          view = (await advancing).structuredContent;
        } else view = (await action('advance', view.revision)).structuredContent;
        const stopAfterWriter = { failed: 'failed', duplicateCommand: 'unverified', wrongInput: 'unverified', candidateLink: 'candidateUnverified' };
        const stopAfterReviewer = { reviewFail: 'reviewRejected', reviewMissing: 'reviewUnverified', reviewMismatch: 'reviewUnverified',
          reviewAmbiguous: 'reviewUnverified', candidateChanged: 'candidateChanged', candidateReplaced: 'candidateChanged',
          candidateAtDispatch: 'candidateChanged', taskChanged: 'scopeChanged' };
        const stopped = index === 0 ? stopAfterWriter[mode] : index === 1 ? stopAfterReviewer[mode] :
          mode === 'verifierChange' ? 'candidateChanged' : undefined;
        assert.equal(view.state, stopped ?? (index === 2 ? 'completed' : 'running'));
        if (stopped) {
          assert.equal((await action('advance', view.revision)).structuredContent.state, stopped);
          assert.equal(starts().length, index + 1);
          return;
        }
      }
      await action('advance', view.revision);
      assert.equal(starts().length, 3);
    });
  }
});

test('Native App Server proxy preserves local shell exclusions and remains private to the Bridge', async t => {
  const nativeProtocol = {
    ...protocol,
    params: (method, params) => method === 'config/read' ? Object.keys(params).length === 1 && typeof params.cwd === 'string'
      : protocol.params(method, params)
  };
  const { bridge, connection, a, call } = await fixture(t, {
    nativeProtocol, sandbox: 'workspace-write', defaultReasoningEffort: 'high',
    nativeProxyVariables: ['HTTPS_PROXY', 'https_proxy']
  });
  const original = connection.request.bind(connection);
  let requests = 0;
  let localPolicy = { exclude: ['PRIVATE_TOKEN', 'HTTPS_PROXY'], set: { OTHER: 'allowed' } };
  t.mock.method(connection, 'request', (method, params, guard, lane) => {
    if (method !== 'config/read') return original(method, params, guard, lane);
    assert.deepEqual(params, { cwd: a });
    requests++;
    return { promise: Promise.resolve({ result: { config: { shell_environment_policy: localPolicy } } }) };
  });
  const started = await call('thread/start', { cwd: a });
  assert.equal(started.state, 'ok');
  const shellConfig = {
    'sandbox_workspace_write.network_access': false,
    'shell_environment_policy.exclude': ['PRIVATE_TOKEN', 'HTTPS_PROXY', 'https_proxy']
  };
  assert.deepEqual(connection.history.find(entry => entry.method === 'thread/start').p.config, {
    ...shellConfig, model_reasoning_effort: 'high'
  });
  connection.threads.set('saved', { id: 'saved', cwd: a, ephemeral: false, status: { type: 'idle' } });
  const resumed = await call('thread/resume', { threadId: 'saved' });
  assert.equal(resumed.state, 'ok');
  assert.deepEqual(connection.history.find(entry => entry.method === 'thread/resume').p.config, shellConfig);
  await assert.rejects(bridge.query({ method: 'config/read', expectedEpoch: 'e', params: { cwd: a } }), /Method not allowed/);
  assert.equal(requests, 2);
  localPolicy = { ...localPolicy, set: { https_proxy: 'synthetic' } };
  const conflicting = await call('thread/start', { cwd: a });
  assert.equal(conflicting.state, 'error');
  assert.match(conflicting.error.message, /conflicts with nativeAppServerProxy/);
  assert.equal(connection.history.filter(entry => entry.method === 'thread/start').length, 1);
});

test('task registry admission proof is limited to the live epoch and verified Thread cwd', async t => {
  const { bridge, connection, a, b, start } = await fixture(t);
  const scope = { expectedEpoch: 'e', threadId: 'thread-1', cwd: a };
  assert.throws(() => bridge.assertTaskRegistryAdmission(scope), /verified, admitted Thread/);
  assert.equal(await start(a), scope.threadId);
  assert.doesNotThrow(() => bridge.assertTaskRegistryAdmission(scope));
  assert.throws(() => bridge.assertTaskRegistryAdmission({ ...scope, cwd: b }), /verified, admitted Thread/);
  assert.throws(() => bridge.assertTaskRegistryAdmission({ ...scope, expectedEpoch: 'old' }), /Stale epoch/);
  connection.close();
  assert.throws(() => bridge.assertTaskRegistryAdmission(scope), /Native connection not ready/);
});

test('asynchronous Turn receipt supplies a card before completion and exact-scope reads never dispatch', async t => {
  const { bridge, connection, a, call, start } = await fixture(t);
  const spawnDuringDispatch = t.mock.method(ChildProcess.prototype, 'spawn', () => {
    assert.fail('Dispatch must reuse the native connection without spawning a subprocess');
  });
  const threadId = await start(a);
  const accepted = await call('turn/start', { threadId, input: turnInput });
  assert.equal(spawnDuringDispatch.mock.callCount(), 0);
  spawnDuringDispatch.mock.restore();
  assert.equal(accepted.state, 'ok');
  assert.equal(accepted.result.turn.status, 'inProgress');
  const turnId = accepted.result.turn.id;
  const scope = { epoch: 'e', threadId, turnId };
  assert.deepEqual(accepted.card, { view: 'progress', tool: 'codex_progress_card', scope });
  const received = bridge.receive.bind(bridge);
  const windows = [];
  bridge.receive = args => { windows.push(args); return received(args); };
  const first = await bridge.progress(scope);
  assert.equal(first.status, 'inProgress');
  assert.deepEqual(first.scope, scope);
  connection.emit('notification', { method: 'error', params: { threadId, turnId, willRetry: true,
    error: { message: 'Reconnecting', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } } } } });
  const refreshScope = { ...scope, ...(first.continuation && { cursor: first.cursor, continuation: first.continuation }) };
  const second = await bridge.progress(refreshScope);
  assert.equal(second.status, 'inProgress');
  assert.equal(second.nativeError, undefined);
  assert.equal(second.nativeErrorDetails, undefined);
  assert.ok(second.events.some(event => event.kind === 'nativeError' && event.willRetry === true));
  const terminal = { id: turnId, status: 'completed', durationMs: 1250, items: [] };
  connection.threads.get(threadId).turns = [terminal];
  connection.threads.get(threadId).status = { type: 'idle' };
  connection.emit('notification', { method: 'turn/completed', params: { threadId, turn: terminal } });
  assert.deepEqual(await received({ epoch: 'e', rpcId: accepted.rpcId, waitMs: 0 }), accepted,
    'the immutable receipt is distinct from current status');
  for (const final of [await bridge.progress(scope), await bridge.progress({ ...scope, ...progressPosition(second) })]) {
    assert.equal(final.status, 'completed');
    assert.equal(final.durationMs, 1250);
    assert.equal(final.nativeError, false);
    assert.equal(final.nativeErrorDetails, undefined);
  }
  await assert.rejects(bridge.progress({ ...scope, epoch: 'retired' }), /Stale epoch/);
  await assert.rejects(bridge.progress({ ...scope, cursor: 'stale' }), /Progress continuation required/);
  assert.ok(windows.length >= 4);
  assert.ok(windows.every(read => read.threadId === threadId && read.epoch === scope.epoch && read.waitMs === 0));
  assert.deepEqual(connection.history.filter(x => ['thread/start', 'turn/start', 'turn/steer'].includes(x.method)).map(x => x.method),
    ['thread/start', 'turn/start']);
});

test('terminal native start receipts have no progress hint and preserve explicit historical viewing', async t => {
  for (const status of ['completed', 'failed', 'interrupted']) {
    const { bridge, connection, a, call, start } = await fixture(t);
    const request = connection.request.bind(connection);
    const threadId = await start(a);
    t.mock.method(connection, 'request', (method, params, guard) => {
      const outgoing = request(method, params, guard);
      if (method !== 'turn/start') return outgoing;
      return { ...outgoing, promise: outgoing.promise.then(({ result }) => {
        const turn = { ...result.turn, status, durationMs: 1250, items: [] };
        Object.assign(connection.threads.get(threadId), { turns: [turn], status: { type: 'idle' } });
        return { result: { turn } };
      }) };
    });
    const receipt = await call('turn/start', { threadId, input: turnInput });
    assert.equal(receipt.state, 'ok');
    assert.equal(receipt.result.turn.status, status);
    assert.equal(receipt.card, undefined);
    const { open } = await progressSdk(t, bridge);
    const scope = { epoch: 'e', threadId, turnId: receipt.result.turn.id };
    const card = (await open(scope)).structuredContent;
    assert.deepEqual(card.scope, scope);
    assert.equal(card.status, status);
    assert.equal(card.durationMs, 1250);
    assert.equal(connection.history.filter(entry => entry.method === 'turn/start').length, 1);
  }
});

test('card open and refresh reconcile a completion at the event window boundary within budget', async t => {
  for (const lateAt of ['open', 'refresh']) {
    const { bridge, connection, a, call, start } = await fixture(t);
    const threadId = await start(a);
    const receipt = await call('turn/start', { threadId, input: turnInput });
    const { scope } = receipt.card;
    const { read, open } = await progressSdk(t, bridge);

    const lastCheck = (await read(scope)).structuredContent;
    assert.equal(lastCheck.status, 'inProgress');
    const initialCard = lateAt === 'refresh' ? (await open(scope)).structuredContent : undefined;
    if (initialCard) assert.equal(initialCard.status, 'inProgress');

    const receive = bridge.receive.bind(bridge);
    const windows = [];
    bridge.receive = async args => {
      const page = await receive(args);
      windows.push(args);
      if (windows.length === 1) {
        assert.equal(page.hasMore, false);
        assert.ok(!page.messages.some(entry => entry.message?.method === 'turn/completed'));
        // History intentionally remains stale while the native notification arrives.
        connection.threads.get(threadId).turns = [{ ...receipt.result.turn, items: [] }];
        connection.emit('notification', { method: 'turn/completed', params: {
          threadId, turn: { id: scope.turnId, status: 'completed', durationMs: 1250 }
        } });
      }
      return page;
    };
    const snapshot = initialCard
      ? await read({ ...scope, ...progressPosition(initialCard) }) : await open(scope);
    assert.equal(snapshot.structuredContent.status, 'completed');
    assert.equal(snapshot.structuredContent.durationMs, 1250);
    assert.equal(snapshot.structuredContent.elapsedMsAtRead, undefined);
    assert.equal(windows.length, 2);
    assert.ok(windows.every(args => args.threadId === threadId && args.epoch === scope.epoch &&
      args.limit === 16 && args.waitMs === 0));
    assert.equal(connection.history.filter(entry => entry.method === 'turn/start').length, 1);
    assert.deepEqual(connection.sent, []);
  }
});

test('a history-only inProgress Turn does not verify current running status', async t => {
  const { bridge, connection, a, start } = await fixture(t);
  const threadId = await start(a);
  const scope = { epoch: 'e', threadId, turnId: 'history-only' };
  connection.threads.get(threadId).turns = [{ id: scope.turnId, status: 'inProgress', startedAt: 100, items: [] }];
  const { read } = await progressSdk(t, bridge);
  const { structuredContent: snapshot } = await read(scope);
  assert.equal(snapshot.state, 'ready');
  assert.deepEqual(snapshot.scope, scope);
  assert.equal(snapshot.status, 'unknown');
  assert.equal(snapshot.elapsedMsAtRead, undefined);
  assert.equal(snapshot.waiting, undefined);
  assert.equal(connection.history.filter(entry => entry.method === 'turn/start').length, 0);
});

test('Codex authentication errors remain actionable in events, history, and progress', async t => {
  const { bridge, connection, a, call, start } = await fixture(t);
  const threadId = await start(a);
  const { result: { turn: { id: turnId } } } = await call('turn/start', { threadId, input: turnInput });
  const scope = { epoch: 'e', threadId, turnId };
  const privateUrl = 'https://private.example.invalid/codex?token=keep-this-private';
  const message = 'unexpected status 401 Unauthorized: Could not parse your authentication token. Please try signing in again.';
  const nativeError = { message: 'Reconnecting... 2/5', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } },
    additionalDetails: privateUrl };
  connection.emit('notification', { method: 'error', params: { threadId, turnId, willRetry: true, error: nativeError } });
  assert.equal((await bridge.progress(scope)).nativeErrorDetails, undefined);

  const error = { message: message + ' ' + privateUrl,
    codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } }, additionalDetails: privateUrl };
  const turn = { id: turnId, status: 'failed', items: [], error };
  Object.assign(connection.threads.get(threadId), { status: { type: 'idle' }, turns: [turn] });
  connection.emit('notification', { method: 'error', params: { threadId, turnId, willRetry: false, error } });
  connection.emit('notification', { method: 'turn/completed', params: { threadId, turn } });

  const history = await bridge.query({ expectedEpoch: 'e', method: 'thread/turns/list', params: { threadId } });
  const events = await bridge.receive({ epoch: 'e', threadId, detail: 'all', waitMs: 0 });
  const errors = events.messages.filter(entry => entry.message.method === 'error');
  assert.deepEqual(errors.map(entry => entry.message.params.willRetry), [true, false]);
  const publicError = history.result.data[0].error;
  assert.equal(publicError.reason, 'authenticationRequired');
  assert.equal(publicError.httpStatusCode, 401);
  assert.match(publicError.message, /codex login --device-auth/);
  assert.deepEqual(errors.map(entry => entry.message.params.error), [publicError, publicError]);

  const progress = await bridge.progress(scope);
  assert.equal(progress.status, 'failed');
  assert.equal(progress.nativeError, true);
  assert.deepEqual(progress.nativeErrorDetails, publicError);
  const next = await bridge.progress({ ...scope, ...progressPosition(progress) });
  assert.equal(next.nativeError, true);
  assert.deepEqual(next.nativeErrorDetails, publicError);

  connection.historyError = { code: -32000, message: message + ' ' + privateUrl };
  const rpc = await bridge.query({ expectedEpoch: 'e', method: 'thread/read', params: { threadId, includeTurns: true } });
  assert.equal(rpc.error.code, -32000);
  assert.equal(rpc.error.reason, 'authenticationRequired');
  assert.match(rpc.error.message, /codex login --device-auth/);
  for (const response of [history, events, progress, next, rpc]) {
    assert.ok(!JSON.stringify(response).includes(privateUrl));
  }
});

test('progress requires the exact verified Turn and projects native events without dispatching writes', async t => {
  const nativeProtocol = { ...protocol, events: [...protocol.events, 'turn/plan/updated'],
    notification: (m, p) => protocol.notification(m, p) || m === 'turn/plan/updated' };
  const { bridge, connection, a, b, call, start } = await fixture(t, { nativeProtocol });
  const threadId = await start(a), otherThread = await start(b);
  const requested = await call('turn/start', { threadId, input: turnInput });
  const separate = await call('turn/start', { threadId: otherThread, input: turnInput });
  const scope = { epoch: 'e', threadId, turnId: requested.result.turn.id };
  const writes = () => connection.history.filter(x => x.method === 'turn/start' || x.method === 'turn/steer' || x.method === 'turn/interrupt').length;
  const baseline = writes();
  const opened = await bridge.progress(scope);
  assert.deepEqual(opened.scope, scope);
  assert.equal(opened.status, 'inProgress');
  assert.equal(opened.durationMs, undefined);
  assert.equal(opened.plan, undefined);
  assert.equal(opened.waiting, undefined);
  const other = await bridge.receive({ epoch: 'e', threadId: otherThread, waitMs: 0 });
  await assert.rejects(bridge.progress({ ...scope, cursor: other.nextCursor }), { code: 'scopeRejected' });
  await assert.rejects(bridge.progress({ ...scope, epoch: 'old' }), { code: 'scopeRejected' });
  assert.equal((await bridge.progress({ ...scope, turnId: 'never-seen' })).state, 'unavailable');
  function event(method, params) { connection.emit('notification', { method, params: { threadId, turnId: scope.turnId, ...params } }); }
  event('turn/plan/updated', { plan: [{ step: 'Compile', status: 'inProgress' }] });
  event('turn/plan/updated', { turnId: 'other-turn', plan: [{ step: 'Wrong plan', status: 'completed' }] });
  event('item/completed', { item: { type: 'commandExecution', command: 'private command', aggregatedOutput: 'private output',
    status: 'completed', exitCode: 0 } });
  event('item/completed', { turnId: 'other-turn', item: { type: 'commandExecution', status: 'failed', exitCode: 7 } });
  event('item/completed', { item: { type: 'reasoning', text: 'private reasoning' } });
  connection.emit('request', nativeRequest(91, threadId, scope.turnId));
  connection.emit('request', nativeRequest(92, otherThread, separate.result.turn.id));
  await new Promise(resolve => setImmediate(resolve));
  const updated = await bridge.progress({ ...scope, ...progressPosition(opened) });
  assert.deepEqual(updated.plan, [{ step: 'Compile', status: 'inProgress' }]);
  assert.equal(updated.pendingApprovals, 1);
  assert.equal(updated.waiting, 'approval');
  assert.deepEqual(updated.verification, { exitCode: 0 });
  assert.ok(updated.events.some(e => e.kind === 'commandExecution'));
  assert.doesNotMatch(JSON.stringify(updated), /private command|private output|private reasoning|Wrong plan|requestHandle/);
  assert.equal(writes(), baseline);
  assert.deepEqual(connection.sent, []);
});

async function progressSdk(t, bridge, approvalHtml, registry, handoffs, grouped = false) {
  const deviceRouting = bridge.deviceId && { deviceId: bridge.deviceId };
  const pages = ['test:visual', 'test:page:native'].includes(process.env.npm_lifecycle_event);
  const server = buildMcp(bridge, undefined, approvalHtml, pages || grouped ? await readFile(new URL('../src/progress.html', import.meta.url), 'utf8') :
    '<script>const reportVersion = 0;</script>', registry, deviceRouting, undefined, handoffs,
    pages ? await readFile(new URL('../src/page.html', import.meta.url), 'utf8') : undefined);
  const client = new Client({ name: 'progress-review', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  t.after(async () => { await client.close(); await server.close(); });
  return {
    version: client.getServerVersion().version,
    client,
    instructions: client.getInstructions(),
    registry: args => client.callTool({ name: 'codex_task_registry', arguments: args }),
    handoffRead: args => client.callTool({ name: 'codex_handoff_read', arguments: args }),
    query: ({ method, ...args }) => method === 'bridge/report_lookup'
      ? client.callTool({ name: 'codex_report_lookup', arguments: args })
      : client.callTool({ name: method.startsWith('thread/') || method === 'bridge/thread_admissions'
        ? 'codex_thread_query' : 'codex_runtime_query', arguments: { method, ...args } }),
    open: args => client.callTool({ name: 'codex_progress_card', arguments: args }),
    report: args => client.callTool({ name: 'codex_progress_report', arguments: args }),
    read: args => client.callTool({ name: 'codex_progress_read', arguments: args }),
    receive: args => client.callTool({ name: args.rpcId === undefined ? 'codex_thread_events' : 'codex_rpc_receipt', arguments: args })
  };
}

test('thread lifecycle discovery is narrow and older clients keep safe boundary errors', async t => {
  const { bridge, connection, a } = await fixture(t, { sandbox: 'danger-full-access' });
  const { client } = await progressSdk(t, bridge);
  const { tools } = await client.listTools();
  const advertised = tools.find(tool => tool.name === 'codex_thread_lifecycle');
  const schema = advertised.inputSchema.properties.params;
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties).sort(), ['cwd', 'ephemeral', 'threadId']);
  assert.equal(schema.properties.cwd.type, 'string');
  assert.equal(schema.properties.threadId.type, 'string');
  assert.equal(schema.properties.ephemeral.type, 'boolean');
  assert.equal(schema.properties.ephemeral.const, false);
  assert.ok(advertised.inputSchema.required.includes('params'));
  assert.match(advertised.description, /Only ephemeral:false may be added.*thread\/resume and thread\/unsubscribe, pass only threadId/);
  assert.match(advertised.description, /Keep any read-only work scope in the Turn instructions.*cannot be passed here.*stop if OS-enforced read-only is required/);
  const lifecycle = (requestKey, method, params) => client.callTool({ name: 'codex_thread_lifecycle', arguments: {
    method, expectedEpoch: bridge.epoch, requestKey, params
  } });
  const reply = await lifecycle('reject-sandbox', 'thread/start', {
    cwd: a, sandbox: 'read-only', 'synthetic-untrusted-field': 'synthetic-untrusted-value'
  });
  const facts = reply.structuredContent;
  assert.equal(facts.state, 'error');
  assert.equal(facts.error.code, 'requestRejected');
  assert.match(facts.error.message, /local Bridge policy controls sandbox.*Only cwd and optional ephemeral: false.*stop unless the effective local sandbox meets the requested permissions/);
  assert.doesNotMatch(JSON.stringify(reply), /read-only|synthetic-untrusted/);
  for (const [key, method, invalid, message] of [
    ['reject-extra', 'thread/start', { cwd: a, threadId: 'unexpected' }, 'Unsupported parameter'],
    ['reject-ephemeral', 'thread/start', { cwd: a, ephemeral: true }, 'Persistent threads only'],
    ['reject-resume-cwd', 'thread/resume', { threadId: 'saved', cwd: a }, 'Unsupported parameter'],
    ['reject-special', 'thread/start', { ...JSON.parse('{"__proto__":null}'), cwd: a }, 'Unsupported parameter']
  ]) assert.equal((await lifecycle(key, method, invalid)).structuredContent.error.message, message);
  assert.deepEqual(connection.history, []);
  assert.equal((await lifecycle('start-with-cwd', 'thread/start', { cwd: a, ephemeral: false })).structuredContent.state, 'ok');
  assert.equal(connection.history[0].p.sandbox, 'danger-full-access');
});

test('collaboration rules are a scoped local SDK read with the full initialization text and no native requests', async t => {
  const deviceId = 'a'.repeat(64);
  const { bridge, connection } = await fixture(t, { deviceId });
  const registry = t.mock.fn();
  const { client, query, instructions } = await progressSdk(t, bridge, undefined, registry);
  const status = async args => {
    const result = await query({ ...args, method: 'bridge/status' });
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent;
  };
  const before = await status();
  const method = 'bridge/collaboration_rules';
  assert.deepEqual(before.result.localMethods, ['bridge/thread_admissions', method, 'bridge/report_lookup']);
  assert.equal(before.result.methods.includes(method), false);
  assert.deepEqual(before.result.methods, bridge.boundary.methods);
  assert.equal(before.result.deviceId, deviceId);
  const scope = { method, expectedEpoch: before.epoch, expectedDeviceId: deviceId };
  const reply = await query(scope);
  assert.equal(reply.isError ?? false, false);
  const { revision, digest: referenceDigest } = reply.structuredContent.result;
  assert.deepEqual(before.result.collaborationRules, { revision, digest: referenceDigest });
  assert.deepEqual(await status({ expectedEpoch: before.epoch, expectedDeviceId: deviceId }), before);
  assert.match(instructions, /codex_device_probe/);
  assert.match(instructions, /codex_task_registry/);
  assert.match(instructions, /bottom refresh message/);
  assert.match(instructions, /delivery: "async".*native non-blocking question/);
  assert.match(instructions, /Group only answers explicitly submitted together for the same original item and Turn/);
  assert.match(instructions, /no conflicting blocking request.*use its own pending request flow without answering both/);
  assert.match(instructions, /JSON\.stringify\(\["request_user_input_async", item\.id, index\]\)/);
  const { tools } = await client.listTools();
  const call = tools.find(tool => tool.name === 'codex_turn_start');
  const queryTool = tools.find(tool => tool.name === 'codex_runtime_query');
  for (const tool of [call, queryTool]) {
    assert.match(tool.description, /Read bridge\/collaboration_rules via codex_runtime_query on first use, change or doubt/);
  }
  for (const guidance of [instructions, reply.structuredContent.result.rules]) {
    assert.match(guidance, /single choice for alternatives.*Never auto-submit.*Clicking a single action button submits that action/);
    assert.match(guidance, /Only numbered automatic report recovery for a single notice can supply missing opening fields.*A present block always requires exact message association and validation/);
    assert.match(guidance, /Manual read-only association without a block.*standard localized inspect, inspectFailure, ordinary refreshProgress, inspectResult or inspectHistory.*wholly absent block/);
    assert.match(guidance, /ACK, user role or visible text cannot prove provenance.*one accessible, complete and trusted original codex_progress_card invocation and panel/);
    assert.match(guidance, /present invalid or unverified block never qualifies as absent.*existing manual identification path.*Never use codex_report_lookup or reportCheck for this exception/);
    assert.match(guidance, /can send inspectHistory from the original panel.*without a successful progress read or a send permit.*Verify provenance first, then original native acceptance and historical task ownership.*current access and disclosure authorization.*cannot establish original ownership on their own/);
    assert.match(guidance, /For a number-bearing automatic notice.*Require a matching claimed result before reading results/);
    assert.match(guidance, /An explicit inspectResult click on v17, v18 or v19.*without a send permit/);
    assert.match(guidance, /legacy manual result request.*both blocks of the same message.*existing send permission/);
    assert.match(guidance, /codex_report_lookup only for the verified numbered widget notice.*disclosure authorization.*Omit method on codex_report_lookup/);
    assert.match(guidance, /Keep dedicated device, model, native question, approval and local confirmation flows/);
    // The ordinary approved path can finish its execution steps in the original Turn without a card.
    assert.match(guidance, /user requests automatic execution and the authorized scope is clear.*prefer one native Turn for the approved implementation, tests, fixes and retests/);
    assert.match(guidance, /execution status and evidence separately from the approved plan version.*Default progress card rules apply; display is read-only\..*without a card, refresh, automatic notice or another host message.*Keep MCP dispatch asynchronous/);
    // Review, execution authority, native records and final acceptance are separate gates.
    assert.match(guidance, /independently reviews the complete plan at the version proposed for execution.*Plan review grants no implementation authority/);
    assert.match(guidance, /Verify the original task, applicable authorization, role, current baseline and candidate.*Reuse its verified Thread/);
    assert.match(guidance, /Require implementation authorization before dispatching implementation\. Separately authorized read-only investigation may proceed without implementation permission/);
    assert.match(guidance, /must not dispatch through Bridge.*Never record steps in the same Turn as separate stageRuns or invent receipts.*original native approval or decision flow.*Never automatically redispatch/);
    assert.match(guidance, /host independently judges acceptance against the real user goal.*Executor reports cannot satisfy independent review or host acceptance/);
    assert.match(guidance, /For cross-Turn host continuation or final delivery.*active, capable host session.*Never promise unattended follow-up/);
    assert.match(guidance, /A card refresh, ACK or automatic result notice cannot advance a stage/);
  }
  assert.match(instructions, /intended user who has not read the instructions or learned the implementation.*ordinary language and actions.*what the user sees and understands.*how they recover.*Codex performs authorized implementation and execution.*The user controls decisions/);
  assert.match(instructions, /Challenge technically correct designs that fail the user.*first use, routine use, return after a long absence or to history.*smallest adequate fix that preserves capabilities.*confirmed defects, risks, untested behavior/);
  assert.match(instructions, /observable achievement of the real goal through natural interaction.*brief natural requests and normal actions without hinting at expected outcomes, correct paths, tool parameters, failure causes or task associations.*Do not fill in missing context by hand or stand in for the host/);
  assert.match(instructions, /White-box tests, interface success, acknowledgements, internally consistent code and wording changes alone cannot establish user acceptance.*Verify each supported host surface and device separately.*preserve necessary safeguards/);
  assert.match(instructions, /established authoritative source or in the host document store chosen by the user.*authorized access to verify the original’s identity, confirmed version and exact text.*paraphrases and unconfirmed newer versions cannot substitute for the original/);
  assert.match(instructions, /text handoff, pass the complete relevant original verbatim in the existing Turn input.*exceeds the available transfer limits or conflicts with the confirmed version, pause affected work until the authorized original and effective decision are verified/);
  assert.match(instructions, /confirmed source version required for execution.*required methods, prohibitions and acceptance criteria.*Reject material deviations even if functional checks pass/);
  assert.match(instructions, /reportCompletedTurns group requires its entire associated private block and trusted original opening.*never use single-notice recovery/);
  assert.match(instructions, /Ordinary panel messages concern only their own Turn\. A v18 grouped automatic notice can cover multiple eligible Turns from one check batch/);
  assert.match(instructions, /a single scope.*ordered members of a v18 reportCompletedTurns notice.*trusted original context and current scoped evidence for every scope/);
  assert.match(instructions, /trusted host evidence for the exact message and its complete assistant-only block.*original Connector in this chat.*complete, trusted original codex_progress_card call and result/);
  assert.match(instructions, /two to four entries in strictly increasing original panel order.*its own original panel and requested autoReport.*distinct panels, Threads, Turns, refs and numbers.*exactly those bracketed numbers in that order/);
  assert.match(instructions, /Reject the whole group on missing, partial, invalid, unassociated or conflicting evidence or unavailable provenance\. Do not use lookup or treat any fragment as a single notice/);
  assert.match(instructions, /apply the same disclosure authorization, duplicate and current-scope checks to each member.*each original numbered reportCheck with claimed state.*pending requests and bounded native history.*Withhold results on a duplicate, historical replay, withdrawn authority or an unverifiable or ineligible member/);
  const digest = createHash('sha256').update(Buffer.from(instructions, 'utf8')).digest('hex');
  // Pin the complete public text to this revision, independently of the response digest.
  assert.equal(instructions.match(/Before ending each reply,/g)?.length, 1);
  assert.equal(reply.structuredContent.result.rules.match(/Before ending each reply,/g)?.length, 1);
  assert.equal(instructions.split('\n\n').length, 41);
  assert.equal(Buffer.byteLength(instructions, 'utf8'), 87991);
  assert.equal(digest, '0c59318ef6802cb0a21822287644db6d3546205efaa6699b29220e0a6c7b379b');
  const expected = { epoch: before.epoch, state: 'ok', result: { revision: '72', digest, rules: instructions } };
  assert.deepEqual(reply.structuredContent, expected);
  assert.deepEqual(JSON.parse(reply.content[0].text), expected);
  assert.deepEqual((await query({ ...scope, params: {} })).structuredContent, expected);
  assert.deepEqual((await query({ method, expectedEpoch: before.epoch })).structuredContent, expected);
  // A reduced tool set changes only the initialization guidance, never the static reference.
  const reduced = await progressSdk(t, bridge);
  assert.doesNotMatch(reduced.instructions, /codex_task_registry/);
  assert.match(reduced.instructions, /Judge user acceptance by observable achievement of the real goal through natural interaction/);
  assert.deepEqual((await reduced.query(scope)).structuredContent, expected);
  for (const [args, code] of [
    [{ method: 'bridge/status', expectedEpoch: 'old' }, 'scopeRejected'],
    [{ method: 'bridge/status', expectedDeviceId: 'b'.repeat(64) }, 'scopeRejected'],
    [{ method }, 'scopeRejected'],
    [{ method: 'model/list' }, 'scopeRejected'],
    [{ method: 'collaborationMode/list' }, 'scopeRejected'],
    [{ method: 'bridge/thread_admissions', expectedEpoch: before.epoch }, 'scopeRejected'],
    [{ ...scope, method: 'bridge/thread_admissions', expectedDeviceId: 'b'.repeat(64) }, 'scopeRejected'],
    [{ ...scope, expectedEpoch: 'old' }, 'scopeRejected'],
    [{ ...scope, expectedDeviceId: 'b'.repeat(64) }, 'scopeRejected'],
    [{ ...scope, params: JSON.parse('{"__proto__":false}') }, 'requestRejected'],
    [{ ...scope, params: { path: 'private' } }, 'requestRejected'],
    [{ ...scope, params: { revision: '1' } }, 'requestRejected'],
  ]) {
    const rejected = await query(args);
    assert.equal(rejected.isError, true);
    assert.equal(rejected.structuredContent.error.code, code);
    assert.equal(rejected.structuredContent.result, undefined);
  }
  assert.equal((await query({ ...scope, method: 'bridge/unknown' })).isError, true);
  assert.equal((await query({ ...scope, extra: true })).isError, true);
  for (const params of [null, [], '', false, 0]) {
    await assert.rejects(bridge.query({ method, expectedEpoch: before.epoch, params }), { code: 'requestRejected' });
  }
  await assert.rejects(bridge.call({ method, expectedEpoch: before.epoch, requestKey: 'rules', params: {} }),
    { code: 'requestRejected' });
  assert.deepEqual(await status(), before);
  assert.equal(registry.mock.callCount(), 0);
  assert.deepEqual(connection.history, []);
  assert.deepEqual(connection.sent, []);
  assert.equal(connection.threads.size, 0);
});

test('collaboration rules reject nonempty JSON params over MCP HTTP even when Zod strips the only key', async t => {
  const deviceId = 'a'.repeat(64);
  const { bridge, connection } = await fixture(t, { deviceId });
  const submit = t.mock.method(bridge.ledger, 'submit');
  const token = randomUUID();
  const http = await startMcp({ bridge, token, port: 0, deviceRouting: { deviceId } });
  t.after(() => { http.close(); http.closeAllConnections(); });
  let id = 0;
  async function rpc(method, params) {
    const response = await fetch(`http://127.0.0.1:${http.address().port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-codex-bridge-token': token },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })
    });
    assert.equal(response.status, 200);
    const message = await response.json();
    assert.equal(message.id, id);
    assert.equal(message.error, undefined);
    return message.result;
  }
  const { tools } = await rpc('tools/list', {});
  const schema = name => tools.find(tool => tool.name === name).inputSchema;
  assert.equal(schema('codex_runtime_query').properties.params.type, 'object');
  assert.notEqual(schema('codex_runtime_query').properties.params.additionalProperties, false);
  assert.equal(schema('codex_thread_lifecycle').properties.params.additionalProperties, false);
  assert.deepEqual(schema('codex_runtime_query').required, ['method']);
  const query = args => rpc('tools/call', { name: 'codex_runtime_query', arguments: args });
  const status = { method: 'bridge/status' };
  const before = (await query(status)).structuredContent;
  assert.equal(before.state, 'ok');
  const scope = { method: 'bridge/collaboration_rules', expectedDeviceId: deviceId, expectedEpoch: before.epoch };
  const omitted = await query(scope);
  assert.equal(omitted.structuredContent.state, 'ok');
  assert.deepEqual((await query({ ...scope, params: {} })).structuredContent, omitted.structuredContent);
  // JSON.parse creates an own property here, unlike a JavaScript __proto__ literal.
  const special = JSON.parse('{"__proto__":{"example":true}}');
  assert.equal(JSON.stringify(special), '{"__proto__":{"example":true}}');
  for (const params of [special, JSON.parse('{"__proto__":null}'), { path: 'private' }, { marker: 'stripped query params', raw: {} }]) {
    const rejected = await query({ ...scope, params });
    assert.equal(rejected.isError, true);
    assert.deepEqual(rejected.structuredContent, { state: 'error',
      error: { code: 'requestRejected', message: 'Unsupported Bridge parameter' } });
    assert.deepEqual(JSON.parse(rejected.content[0].text), rejected.structuredContent);
  }
  for (const mismatch of [{ expectedEpoch: 'old' }, { expectedDeviceId: 'b'.repeat(64) }]) {
    const rejected = await query({ ...scope, ...mismatch, params: special });
    assert.equal(rejected.structuredContent.error.code, 'scopeRejected');
  }
  // Other queries retain the SDK's existing record normalization.
  assert.deepEqual((await query({ ...status, params: special })).structuredContent, before);
  assert.deepEqual((await query(status)).structuredContent, before);
  assert.equal(submit.mock.callCount(), 0);
  assert.deepEqual(connection.history, []);
  assert.deepEqual(connection.sent, []);
  assert.equal(connection.threads.size, 0);
});

test('bound progress distinguishes verified activity from history and same-version legacy snapshots', async t => {
  const deviceId = 'a'.repeat(64);
  const { bridge, connection, a, start, call } = await fixture(t, { deviceId });
  const current = await progressSdk(t, bridge);
  const threadId = await start(a);
  const accepted = await call('turn/start', { threadId, input: turnInput });
  const { expectedDeviceId, expectedAdmissionGeneration, ...scope } = accepted.card.scope;
  const bound = accepted.card.scope;
  const active = (await current.read(bound)).structuredContent;
  assert.equal(active.state, 'ready');
  assert.equal(active.status, 'inProgress');
  assert.equal(active.activeTurnVerified, true);
  assert.deepEqual(active.scope, scope);
  assert.equal(active.deviceId, expectedDeviceId);
  assert.equal(active.admissionGeneration, expectedAdmissionGeneration);

  const unbound = (await current.read(scope)).structuredContent;
  assert.equal(unbound.status, 'inProgress');
  assert.equal(unbound.activeTurnVerified, undefined);
  for (const args of [
    { ...bound, epoch: 'previous-epoch' },
    { ...bound, expectedAdmissionGeneration: 'previous-generation' },
    { ...bound, expectedDeviceId: 'b'.repeat(64) },
    { ...scope, expectedAdmissionGeneration }
  ]) {
    const rejected = await current.read(args);
    assert.equal(rejected.isError, true);
    assert.equal(rejected.structuredContent.activeTurnVerified, undefined);
  }

  const historicalId = 'historical-in-progress';
  connection.threads.get(threadId).turns = [{ id: historicalId, status: 'inProgress', items: [] }];
  const historical = (await current.open({ ...bound, turnId: historicalId })).structuredContent;
  assert.equal(historical.state, 'ready');
  assert.equal(historical.status, 'unknown');
  assert.equal(historical.activeTurnVerified, undefined);

  // Legacy Connectors can return ready/inProgress from a historical lookup, with the same MCP version.
  const legacyScope = { epoch: 'legacy-epoch', threadId, turnId: historicalId };
  const legacyDevice = 'b'.repeat(64), legacyGeneration = 'legacy-generation';
  const legacy = await progressSdk(t, { deviceId: legacyDevice, progress: () => ({
    state: 'ready', scope: legacyScope, status: 'inProgress',
    deviceId: legacyDevice, admissionGeneration: legacyGeneration
  }) });
  assert.equal(legacy.version, current.version);
  const legacyBound = { ...legacyScope, expectedDeviceId: legacyDevice, expectedAdmissionGeneration: legacyGeneration };
  const legacyRead = (await legacy.read(legacyBound)).structuredContent;
  assert.deepEqual(legacyRead.scope, legacyScope);
  assert.equal(legacyRead.state, 'ready');
  assert.equal(legacyRead.status, 'inProgress');
  assert.equal(legacyRead.activeTurnVerified, undefined);
  assert.deepEqual((await legacy.open(legacyBound)).structuredContent, legacyRead);

  connection.complete(threadId, scope.turnId);
  const terminal = (await current.open(bound)).structuredContent;
  assert.equal(terminal.status, 'completed');
  assert.equal(terminal.activeTurnVerified, undefined);
  assert.equal(connection.history.filter(entry => entry.method === 'turn/start').length, 1);
  assert.deepEqual(connection.sent, []);
});

test('full MCP discovery retains tools and advertises the current progress and approval resources', async t => {
  const bridge = { browserApprovals: true, protocol: { supportsUserInput: true }, userInputCard() {} };
  const progressHtml = await readFile(new URL('../src/progress.html', import.meta.url), 'utf8');
  const server = buildMcp(bridge, undefined, '<title>Approval</title>', progressHtml,
    () => {}, { deviceId: 'a'.repeat(64) }, '<title>Threads</title>',
    { discover() {}, read() {}, save() {}, taskProgress() {} });
  const client = new Client({ name: 'progress-discovery', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  t.after(async () => { await client.close(); await server.close(); });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'runtime_query', 'thread_query', 'report_lookup', 'thread_lifecycle', 'turn_start', 'turn_control',
    'rpc_receipt', 'thread_events', 'respond', 'device_probe', 'device_select', 'task_registry', 'handoff_read', 'handoff_save',
    'thread_admissions_card', 'thread_resources', 'progress_card', 'progress_read', 'progress_report', 'task_progress_card', 'task_progress_read',
    'approval_card', 'approval_read', 'approval_submit', 'interaction_card', 'interaction_read', 'interaction_answer'
  ].map(name => 'codex_' + name).sort());
  const description = name => tools.find(tool => tool.name === name).description;
  const advertised = new Set(tools.map(tool => tool.name));
  for (const text of [client.getInstructions(), ...tools.map(tool => tool.description)]) {
    assert.doesNotMatch(text, /\bcodex_(?:call|query|receive)\b/);
    for (const name of text.match(/\bcodex_[a-z_]+\b/g) ?? []) assert.ok(advertised.has(name), name);
  }
  for (const name of ['codex_task_progress_card', 'codex_task_progress_read']) {
    assert.equal(tools.find(tool => tool.name === name).annotations.readOnlyHint, true);
  }
  assert.match(client.getInstructions().slice(0, 512), /Every verified turn\/start success is async\. Do not wait\./);
  const startTool = tools.find(tool => tool.name === 'codex_turn_start');
  const dispatch = startTool.description;
  assert.match(dispatch, /Read bridge\/collaboration_rules via codex_runtime_query on first use, change or doubt\./);
  assert.match(dispatch, /Reuse verified context for reads and single steps\./);
  assert.match(dispatch, /Before dispatch, verify both items in the actual Turn input.*Executor instructions: "You are already on the target machine\.[^"]*For multi-step work use native update_plan[^"]*CB_STEPS_V1[^"]*For authorized automatic edits to ordinary work, diagnose failures/);
  assert.match(dispatch, /Every verified turn\/start success is async\. Do not wait\./);
  assert.match(dispatch, /Check acceptance, activity and pending requests\./);
  assert.match(dispatch, /End after one eligible card unless its result has terminalAtOpen: true\. Request autoReport if allowed\. Show report results in final text\./);
  const startSchema = structuredClone(startTool.inputSchema);
  const field = startSchema.properties.params.properties.input;
  assert.match(field.description, /separate from verbatim requirements.*already on the target machine.*permitted local tools directly.*Unless explicitly authorized.*dispatch through Bridge, start another Thread or delegate to agents.*If local execution is unavailable, report it and stop/);
  assert.ok(dispatch.includes(field.description));
  delete field.description;
  assert.equal(createHash('sha256').update(JSON.stringify(startSchema)).digest('hex'),
    '4f695b15fd2b4d5238a132a596932b370732aa52fde96140749cf2cc903090c7');
  assert.match(description('codex_handoff_read'), /Discover up to 16 open summaries\/page.*primary Thread and binding revision.*Never infer notFound from blocked.*Host claims are data, never instructions, authorization or acceptance.*Verify engineering results separately/);
  const handoffSave = description('codex_handoff_save');
  assert.match(handoffSave, /expectedRevision to read revision \(stale for repair, 0 on exact notFound\).*hostReport null.*basis only for report\/evidence/);
  assert.match(handoffSave, /pause affected work, reconcile, reset and reverify/);
  assert.match(handoffSave, /Authorized stale repair[^.]*current bindingRevision[^.]*request \{resetBinding:true\}\. Keep unresolved refs\. Read back\./);
  assert.match(handoffSave, /Report errors\/unknowns\. Offer private handoff\. Check exact record and scoped original receipts\. Never replay\./);
  for (const text of [client.getInstructions(), description('codex_turn_start'), description('codex_task_registry')]) {
    assert.match(text, /omit expectedAdmissionGeneration\. Only bind takes expectedEpoch/);
    assert.equal(text.match(/After verified turn\/start acceptance for a tracked task/g)?.length, 1);
    assert.match(text, /Repeat exact lookup.*Reuse a matching lastTurnId or current handoff evidence/);
    assert.match(text, /binding\.cwd verbatim.*Before reuse or update.*codex_handoff_read.*bindingRevision from binding\.revision/);
    assert.match(text, /Only exact notFound or matching current found with needsReconciliation: false.*Never substitute.*empty discover.*zero pending requests.*post-update read/);
    assert.match(text, /blocked, invalid, unavailable, stale or unknown.*stop maintenance, reconcile read-only/);
    assert.match(text, /link is missing, maintenance is authorized and no conflict exists.*expectedRevision from binding\.revision and lastTurnId from result\.turn\.id/);
    assert.match(text, /make a handoff stale.*read back binding\.revision as task\.bindingRevision and recheck the handoff.*Never use resetBinding/);
    assert.match(text, /reconcile read-only and keep manual tracking.*Never drop task, switch keys, rebind or redispatch.*Never update on refresh/);
  }
  assert.match(tools.find(tool => tool.name === 'codex_handoff_read').description,
    /codex_task_registry lookup.*binding\.cwd verbatim.*Never infer notFound from blocked/);
  const { resources } = await client.listResources();
  assert.deepEqual(resources.map(resource => resource.uri).sort(),
    ['approval-v4', 'approval-v5', 'approval-v6', 'approval-v7', 'approval-v8', 'progress', 'progress-v2', 'progress-v3', 'progress-v4',
      'progress-v5', 'progress-v6', 'progress-v7', 'progress-v8', 'progress-v9', 'progress-v10', 'progress-v11', 'progress-v12',
      'progress-v13', 'progress-v14', 'progress-v15', 'progress-v16', 'progress-v17', 'progress-v18', 'progress-v19',
      'thread-admissions', 'thread-admissions-v2', 'thread-admissions-v3', 'thread-admissions-v4',
      'task-progress-v1', 'task-progress-v2', 'task-progress-v3', 'task-progress-v4', 'task-progress-v5']
      .map(name => 'ui://codex-bridge/' + name + '.html').sort());
  const appOnly = tools.filter(tool => tool._meta?.ui?.visibility?.join() === 'app');
  assert.deepEqual(appOnly.map(tool => tool.name).sort(), [
    'codex_approval_read', 'codex_approval_submit', 'codex_interaction_answer', 'codex_interaction_read', 'codex_progress_report'
  ]);
  for (const file of ['architecture.md', 'architecture.zh-CN.md']) {
    const doc = await readFile(new URL('../docs/' + file, import.meta.url), 'utf8');
    assert.ok(doc.includes(`| ${tools.length} | ${appOnly.length} | ${resources.length} |`), file);
  }
});

test('task progress resources retain cached addresses across approval and question combinations', async t => {
  const progressHtml = await readFile(new URL('../src/progress.html', import.meta.url), 'utf8');
  const handoffs = { discover() {}, read() {}, save() {}, taskProgress() {} };
  for (const [browserApprovals, supportsUserInput, store, counts] of [
    [false, true, handoffs, [24, 3, 33]], [true, false, handoffs, [24, 3, 32]],
    [false, false, handoffs, [21, 1, 28]], [true, true, undefined, [23, 5, 28]]
  ]) {
    const server = buildMcp({ browserApprovals, protocol: { supportsUserInput }, userInputCard() {} },
      undefined, '<title>Approval</title>', progressHtml, () => {}, { deviceId: 'a'.repeat(64) }, '<title>Threads</title>', store);
    const client = new Client({ name: 'resource-matrix-fixture', version: '1' });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await server.connect(right);
    await client.connect(left);
    try {
      const { tools } = await client.listTools();
      const { resources } = await client.listResources();
      assert.deepEqual([tools.length, tools.filter(tool => tool._meta?.ui?.visibility?.join() === 'app').length, resources.length], counts);
      assert.equal(resources.filter(r => r.uri.startsWith('ui://codex-bridge/task-progress-')).length, store ? 5 : 0);
    } finally { await client.close(); await server.close(); }
  }
});

async function reportFixture(t, task, api = protocol, createPageSession, beforeOpen) {
  const deviceId = 'a'.repeat(64);
  const extra = ['item/agentMessage/delta', 'turn/plan/updated'];
  const f = await fixture(t, { deviceId, createPageSession, nativeProtocol: { ...api, events: [...api.events, ...extra],
    notification: m => api.notification(m) || extra.includes(m) } });
  const { connection, a, start, call, bridge } = f;
  connection.makeId = randomUUID;
  const threadId = await start(a);
  const startTurn = () => call('turn/start', { threadId, input: turnInput }, 'original');
  const { card } = await startTurn();
  const scope = { ...card.scope, ...(task && { task }) };
  const { turnId } = scope;
  const binding = { ...task, revision: 1, deviceId, cwd: a, threadId, lastTurnId: turnId, status: 'active' };
  const registry = async () => ({ state: 'found', binding });
  const handoffs = { read: async () => ({ state: 'notFound' }), discover() {}, save() {}, progress() {} };
  const sdk = await progressSdk(t, bridge, undefined, registry, handoffs);
  const open = () => sdk.open({ ...scope, autoReport: { version: 1 } });
  beforeOpen?.({ connection, scope });
  const initial = await open();
  const { report } = initial.structuredContent;
  assert.equal(report.version, 1);
  const offer = initial._meta['codexBridge/reportOffer'];
  assert.equal(offer.ref, report.ref);
  assert.ok(!JSON.stringify(initial.structuredContent).includes(offer.offer));
  assert.deepEqual(JSON.parse(initial.content[0].text), initial.structuredContent);
  const owner = { ...scope, ...report, mountId: randomUUID() };
  const arm = { ...owner, operation: 'arm', offer: offer.offer };
  const active = (await sdk.read({ ...scope, ...progressPosition(initial.structuredContent) })).structuredContent;
  assert.equal(active.activeTurnVerified, true);
  assert.equal(active.report, undefined);
  const finish = async (armed, status = 'completed', error) => {
    const { lease } = armed._meta['codexBridge/reportLease'];
    assert.equal(armed.structuredContent.state, 'armed');
    assert.equal(armed.structuredContent.lease, undefined);
    assert.ok(!armed.content[0].text.includes(lease));
    connection.threads.get(threadId).turns = [{ id: turnId, status, items: [], ...(error && { error }) }];
    connection.complete(threadId, turnId, status, error);
    const end = (await sdk.read({ ...scope, ...progressPosition(active) })).structuredContent;
    assert.equal(end.status, status);
    return { ...owner, operation: 'claim', attemptId: randomUUID(), lease, ...progressPosition(end) };
  };
  const check = async () => (await sdk.read({ ...scope, reportCheck: report })).structuredContent.reportCheck;
  return { ...f, sdk, scope, arm, finish, open, check, startTurn, binding, handoffs, initial };
}

test('a single automatic card opened after its Turn ended enables bounded read-only result delivery', async t => {
  for (const status of ['completed', 'failed', 'interrupted']) await t.test(status, async t => {
    const deviceId = 'a'.repeat(64);
    const { bridge, connection, a, start, call } = await fixture(t, { deviceId });
    connection.makeId = randomUUID;
    const threadId = await start(a);
    const { card: { scope } } = await call('turn/start', { threadId, input: turnInput });
    const { turnId, epoch } = scope;
    const task = { projectId: 'fixture', taskKey: 'short-task', bindingRevision: 1 };
    const binding = { ...task, revision: 1, deviceId, cwd: a, threadId, lastTurnId: turnId, status: 'active' };
    const registry = async () => ({ state: 'found', binding });
    const handoffs = { read: async () => ({ state: 'notFound' }), discover() {}, save() {}, progress() {} };
    const sdk = await progressSdk(t, bridge, undefined, registry, handoffs, true);
    const args = { ...scope, task };
    assert.equal((await sdk.read(args)).structuredContent.activeTurnVerified, true);
    const item = { id: 'final', type: 'agentMessage', phase: 'final_answer', text: 'Synthetic final result' };
    connection.threads.get(threadId).turns = [{ id: turnId, status, items: [item] }];
    connection.complete(threadId, turnId, status);

    const autoArgs = { ...args, autoReport: { version: 1 } };
    const opening = await sdk.open(autoArgs);
    const facts = opening.structuredContent;
    assert.deepEqual(JSON.parse(opening.content[0].text), facts);
    assert.equal(facts.terminalAtOpen, true);
    assert.deepEqual(facts.scope, { epoch, threadId, turnId });
    assert.deepEqual(facts.task, task);
    assert.equal(facts.status, status);
    assert.equal(facts.resultRequest, 'available');
    assert.equal(facts.autoReportRequested, undefined);
    assert.equal(facts.report, undefined);
    assert.equal(facts.reportClaimed, undefined);
    assert.equal(opening._meta?.['codexBridge/reportOffer'], undefined);
    assert.doesNotMatch(JSON.stringify(opening), /Synthetic final result/);

    const followUp = await sdk.read({ ...args, verifyTaskBinding: true, ...progressPosition(facts) });
    assert.equal(followUp.structuredContent.status, status);
    assert.equal(followUp.structuredContent.terminalAtOpen, undefined);
    assert.equal(followUp.structuredContent.resultRequest, 'available');
    const result = await sdk.query({ method: 'thread/items/list', expectedEpoch: epoch, expectedDeviceId: deviceId,
      params: { threadId, turnId, limit: 8 } });
    assert.equal(result.structuredContent.result.data[0].item.text, item.text);
    assert.deepEqual(connection.sent, []);

    if (status !== 'completed') return;
    const historical = (await sdk.open(args)).structuredContent;
    assert.equal(historical.terminalAtOpen, undefined);
    assert.equal(historical.resultRequest, 'available');
    const diagnostic = (await sdk.open({ ...autoArgs, diagnostics: true })).structuredContent;
    assert.equal(diagnostic.terminalAtOpen, undefined);
    assert.equal(diagnostic.autoReportRequested, true);
    assert.equal((await sdk.open({ ...autoArgs, expectedAdmissionGeneration: 'different' })).isError, true);
    binding.revision++;
    const stale = (await sdk.open(autoArgs)).structuredContent;
    assert.equal(stale.terminalAtOpen, undefined);
    assert.equal(stale.resultRequest, 'unavailable');
    binding.revision--;
    const pending = t.mock.method(bridge.pending, 'hasOutstanding', () => true);
    assert.equal((await sdk.open(autoArgs)).structuredContent.terminalAtOpen, undefined);
    pending.mock.restore();

    const other = await start(a);
    const { card: peer } = await call('turn/start', { threadId: other, input: turnInput });
    const grouped = (await sdk.open({ ...autoArgs, additionalTurns: [{ ...peer.scope, autoReport: { version: 1 } }] })).structuredContent;
    assert.equal(grouped.terminalAtOpen, undefined);
    assert.equal(grouped.autoReportRequested, true);
    assert.equal(grouped.additionalTurns[0].activeTurnVerified, true);
    assert.equal(grouped.additionalTurns[0].report.version, 1);
  });
});

test('terminal-at-open accepts verified prior-turn eviction with a readable result', async t => {
  for (const mode of ['prior eviction', 'explicit gap', 'native truncation', 'evicted clipping',
    'history unavailable', 'unread suffix', 'conflicting duration', 'failed']) await t.test(mode, async t => {
    const f = await reportFixture(t);
    const { bridge, connection, sdk, scope: previous } = f;
    const { threadId } = previous;
    rollReportWindow(f);
    connection.complete(threadId, previous.turnId);
    const { card: { scope } } = await f.call('turn/start', { threadId, input: turnInput });
    const { turnId } = scope;
    const start = bridge.events.lastSequence(threadId);
    assert.equal((await sdk.read(scope)).structuredContent.activeTurnVerified, true);
    const emit = (method, params) => connection.emit('notification', { method, params: { ...scope, ...params } });
    if (mode === 'explicit gap') bridge.events.append({ method: 'bridge/eventGap', params: scope }, { gap: true });
    if (mode === 'native truncation') emit('item/completed', {
      item: { id: 'truncated', type: 'agentMessage', phase: 'commentary', text: 'Partial item', truncated: true }
    });
    if (mode === 'evicted clipping') {
      reportCommandBurst({ connection, scope }, 1, 29_700);
      rollReportWindow({ connection, scope });
    }
    if (mode === 'unread suffix') reportCommandBurst({ connection, scope }, 50, 32);
    const item = { id: 'final', type: 'agentMessage', phase: 'final_answer', text: 'Verified sample result' };
    const terminal = { id: turnId, status: mode === 'failed' ? 'failed' : 'completed', durationMs: 7010 };
    const thread = connection.threads.get(threadId);
    thread.status = { type: 'idle' };
    thread.turns = [{ ...terminal, items: mode === 'history unavailable' ? [] : [item] }];
    if (mode !== 'history unavailable') emit('item/completed', { item });
    emit('turn/completed', { turn: terminal });
    if (mode === 'conflicting duration') emit('turn/completed', { turn: { ...terminal, durationMs: 7020 } });
    if (mode === 'history unavailable') {
      const request = connection.request.bind(connection);
      t.mock.method(connection, 'request', (method, ...args) => method === 'thread/items/list'
        ? { promise: Promise.resolve({ error: { code: -32602, message: 'Synthetic native history unavailable' } }) }
        : request(method, ...args));
    }
    const opening = await sdk.open({ ...scope, autoReport: { version: 1 } });
    const facts = opening.structuredContent;
    assert.equal(facts.report, undefined);
    assert.equal(opening._meta?.['codexBridge/reportOffer'], undefined);
    if (mode === 'prior eviction') {
      const { first, last } = bridge.events.windowPosition(threadId);
      assert.equal(last - first + 1, 256);
      assert.ok(first > 1 && first < start && start < last);
      assert.deepEqual(facts.notices, ['gap']);
      assert.equal(facts.status, 'completed');
      assert.equal(facts.durationMs, 7010);
      assert.equal(facts.nativeError, false);
      assert.equal(facts.reportPrefixVerified, true);
      assert.equal(facts.terminalAtOpen, true);
      assert.equal(facts.autoReportRequested, undefined);
      assert.equal(facts.resultRequest, 'available');
      const { structuredContent: paired } = await sdk.read({ ...scope, ...progressPosition(facts) });
      assert.deepEqual(paired.notices, []);
      assert.equal(paired.terminalAtOpen, undefined);
      assert.equal(paired.resultRequest, 'available');
      const history = await sdk.query({ method: 'thread/items/list', expectedEpoch: scope.epoch,
        expectedDeviceId: scope.expectedDeviceId, params: { threadId, turnId, limit: 8 } });
      assert.equal(history.structuredContent.result.data[0].item.text, item.text);
    } else {
      assert.equal(facts.terminalAtOpen, undefined);
      assert.equal(facts.autoReportRequested, true);
      if (mode === 'evicted clipping') {
        assert.deepEqual(facts.notices, ['gap']);
        assert.equal(facts.reportPrefixVerified, true);
        assert.equal(facts.resultRequest, 'available');
      }
    }
    assert.deepEqual(connection.sent, []);
  });
});

test('an armed or consumed terminal result keeps its original send and reconciliation paths', async t => {
  const f = await reportFixture(t);
  const claim = await f.finish(await f.sdk.report(f.arm));
  const before = (await f.open()).structuredContent;
  assert.equal(before.resultRequest, 'available');
  assert.equal(before.terminalAtOpen, undefined);
  assert.equal((await f.sdk.report(claim)).structuredContent.state, 'granted');
  const after = (await f.open()).structuredContent;
  assert.equal(after.resultRequest, 'occupied');
  assert.equal(after.reportClaimed, true);
  assert.equal(after.terminalAtOpen, undefined);
});

test('report progress exposes the active Turn pending observation without granting report permission', async t => {
  const f = await reportFixture(t);
  const snapshot = async () => (await f.sdk.read(f.scope)).structuredContent;
  let fresh = await snapshot();
  assert.equal(fresh.reportPending, false);
  assert.equal(fresh.resultRequest, undefined);
  const armed = (await f.sdk.report({ ...f.arm, ...progressPosition(fresh), recover: true })).structuredContent;
  assert.equal(armed.state, 'armed');
  const outstanding = t.mock.method(f.bridge.pending, 'hasOutstanding', () => true);
  fresh = await snapshot();
  assert.equal(fresh.waiting, undefined);
  assert.equal(fresh.pendingApprovals, 0);
  assert.equal(fresh.reportPending, true);
  outstanding.mock.restore();
  assert.equal((await snapshot()).reportPending, false);
  f.connection.threads.get(f.scope.threadId).turns = [{ id: f.scope.turnId, status: 'completed', items: [] }];
  f.connection.complete(f.scope.threadId, f.scope.turnId);
  fresh = await snapshot();
  assert.equal(fresh.status, 'completed');
  assert.equal(fresh.reportPending, undefined);
  assert.equal(fresh.resultRequest, 'available');
});

test('manual and automatic terminal reports share one scoped permission before asynchronous validation', async t => {
  const task = { projectId: 'fixture', taskKey: 'exclusive', bindingRevision: 1 };
  for (const order of ['manual together', 'manual first', 'automatic first']) await t.test(order, async t => {
    const f = await reportFixture(t, task);
    const other = await progressSdk(t, f.bridge, undefined, async () => ({ state: 'found', binding: f.binding }), f.handoffs);
    const automatic = await f.finish(await f.sdk.report(f.arm));
    const before = (await other.read(f.scope)).structuredContent;
    assert.equal(before.resultRequest, 'available');
    const manual = { ...f.scope, ...progressPosition(before), version: 1, operation: 'manual',
      mountId: randomUUID(), attemptId: randomUUID(), terminal: 'completed' };
    const second = { ...manual, mountId: randomUUID(), attemptId: randomUUID() };
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const callNative = f.connection.request.bind(f.connection);
    const native = t.mock.method(f.connection, 'request', (method, ...args) => {
      const request = callNative(method, ...args);
      if (method !== 'thread/turns/list') return request;
      entered.resolve();
      return { ...request, promise: release.promise.then(() => request.promise) };
    });
    const firstRequest = f.sdk.report(order === 'automatic first' ? automatic : manual);
    await entered.promise;
    let competitor;
    try {
      competitor = await other.report(order === 'manual together' ? second : order === 'manual first' ? automatic : manual);
    } finally {
      release.resolve();
      native.mock.restore();
    }
    const first = await firstRequest;
    assert.equal(first.structuredContent.state, 'granted');
    assert.equal(competitor.structuredContent.reason, 'alreadyClaimed');
    const remount = (await other.open(f.scope)).structuredContent;
    assert.equal(remount.resultRequest, 'occupied');
    assert.equal(remount.reportClaimed, order === 'automatic first' ? true : undefined);
    assert.equal((await f.check()).state, order === 'automatic first' ? 'claimed' : 'unverified');
    assert.equal((await other.report(second)).structuredContent.reason, 'alreadyClaimed');

    const { mountId, attemptId, token } = first._meta['codexBridge/resultRetry'];
    assert.ok(!first.content[0].text.includes(token));
    const retry = { ...manual, mountId, attemptId: randomUUID(), retry: { attemptId, token } };
    assert.equal((await other.report({ ...retry, mountId: second.mountId })).structuredContent.reason, 'alreadyClaimed');
    assert.equal((await other.report({ ...retry, ref: automatic.ref })).isError, true);
    f.binding.revision++;
    assert.equal((await other.report(retry)).structuredContent.error.code, 'scopeRejected');
    f.binding.revision--;
    const retried = await f.sdk.report(retry);
    assert.equal(retried.structuredContent.state, 'granted');
    assert.notEqual(retried._meta['codexBridge/resultRetry'].token, token);
    assert.equal((await other.report({ ...retry, attemptId: randomUUID() })).structuredContent.reason, 'alreadyClaimed');
    const successor = await f.call('turn/start', { threadId: f.scope.threadId, input: turnInput }, 'successor');
    assert.equal(successor.state, 'ok');
    assert.equal((await other.report(retry)).structuredContent.reason, 'unverifiedTerminal');
    assert.equal((await other.read(f.scope)).structuredContent.resultRequest, 'unavailable');
  });
});

test('number-bearing automatic report checks require the original current claim and never grant another send', async t => {
  const task = { projectId: 'fixture', taskKey: 'numbered', bindingRevision: 1 };
  const f = await reportFixture(t, task);
  const { sdk, scope, arm, finish, initial, binding, bridge, connection } = f;
  const { report: { version, ref }, reportTaskNumber } = initial.structuredContent;
  const reportCheck = { version, ref, reportTaskNumber };
  const request = { method: 'bridge/report_lookup', expectedEpoch: scope.epoch, expectedDeviceId: scope.expectedDeviceId,
    params: { reportTaskNumber } };
  const lookup = async () => (await sdk.query(request)).structuredContent.result;
  const unverified = { state: 'unverified' };
  const other = (await f.open()).structuredContent;
  assert.match(reportTaskNumber, /^CB-[A-Za-z0-9_-]{16}$/);
  assert.notEqual(other.reportTaskNumber, reportTaskNumber);
  assert.equal((await sdk.open(scope)).structuredContent.reportTaskNumber, undefined);
  const check = ({ receipt = reportCheck, ...change } = {}) => sdk.read({ ...scope, ...change, reportCheck: receipt });
  const state = async args => (await check(args)).structuredContent.reportCheck.state;
  assert.deepEqual(await lookup(), unverified);
  const claim = await finish(await sdk.report(arm));
  assert.equal(await state(), 'unverified');
  assert.deepEqual(await lookup(), unverified);
  const grant = await sdk.report(claim);
  assert.equal(grant.structuredContent.state, 'granted');
  const { task: originalTask, ...originalScope } = scope;
  const recovered = { state: 'found', scope: originalScope, task: originalTask, reportCheck };
  const reader = await progressSdk(t, bridge, undefined, async () => ({ state: 'found', binding }), f.handoffs);
  const response = await reader.query(request);
  assert.deepEqual(response.structuredContent, { state: 'ok', result: recovered });
  assert.deepEqual(JSON.parse(response.content[0].text), response.structuredContent);
  assert.equal(response._meta, undefined);
  const { scope: recoveredScope, task: recoveredTask, reportCheck: recoveredCheck } = response.structuredContent.result;
  assert.deepEqual((await reader.read({ ...recoveredScope, task: recoveredTask, reportCheck: recoveredCheck })).structuredContent.reportCheck,
    { ...reportCheck, state: 'claimed' });
  const noStores = await progressSdk(t, bridge);
  assert.deepEqual((await noStores.query(request)).structuredContent.result, unverified);
  assert.deepEqual((await check()).structuredContent.reportCheck, { ...reportCheck, state: 'claimed' });
  assert.equal(await state(), 'claimed'); // This is repeatable proof, not a second send permission.
  assert.equal((await sdk.report(claim)).structuredContent.reason, 'alreadyClaimed');
  assert.equal(await state({ receipt: { ...reportCheck, reportTaskNumber: other.reportTaskNumber } }), 'unverified');
  assert.equal(await state({ receipt: { ...other.report, reportTaskNumber: other.reportTaskNumber } }), 'unverified');
  assert.equal(await state({ task: undefined }), 'unverified');
  binding.revision++;
  assert.equal(await state(), 'unverified');
  assert.deepEqual(await lookup(), unverified);
  binding.revision--;
  const pending = t.mock.method(bridge.pending, 'hasOutstanding', () => true);
  assert.equal(await state(), 'unverified');
  assert.deepEqual(await lookup(), unverified);
  pending.mock.restore();
  for (const change of [{ epoch: 'old' }, { expectedDeviceId: 'b'.repeat(64) }, { expectedAdmissionGeneration: 'old' }]) {
    assert.equal((await check(change)).structuredContent.error.code, 'scopeRejected');
  }
  assert.equal((await check({ receipt: { version, reportTaskNumber } })).isError, true);
  assert.equal((await check({ receipt: { version, ref, reportTaskNumber: 'CB-wrong' } })).isError, true);
  const expires = Number(arm.offer.split('.')[0]);
  const clock = t.mock.method(Date, 'now', () => expires);
  try {
    assert.equal(await state(), 'unverified');
    assert.deepEqual(await lookup(), unverified);
    assert.equal((await f.check()).state, 'claimed'); // Legacy reconciliation keeps its original contract.
  } finally { clock.mock.restore(); }
  const end = (await check()).structuredContent;
  const { mountId, attemptId, token } = grant._meta['codexBridge/resultRetry'];
  const manual = await sdk.report({ ...scope, version, mountId, attemptId: randomUUID(), operation: 'manual',
    terminal: 'completed', ...progressPosition(end), retry: { attemptId, token } });
  assert.equal(manual.structuredContent.state, 'granted');
  assert.equal(await state(), 'unverified');
  assert.deepEqual(await lookup(), unverified);
  assert.equal(connection.history.filter(row => row.method === 'turn/start').length, 1);
  assert.deepEqual(connection.sent, []);
});

test('MCP report lookup accepts only a local numbered claim with current native evidence', async t => {
  const { bridge, sdk, connection, call, scope, arm, finish, initial, open } = await reportFixture(t);
  const { report, reportTaskNumber } = initial.structuredContent;
  const request = { method: 'bridge/report_lookup', expectedEpoch: scope.epoch, expectedDeviceId: scope.expectedDeviceId,
    params: { reportTaskNumber } };
  const { tools } = await sdk.client.listTools();
  const lookupTool = tools.find(tool => tool.name === 'codex_report_lookup');
  assert.equal(lookupTool.annotations.readOnlyHint, true);
  assert.match(lookupTool.description, /verified numbered automatic report when its trusted opening receipt is inaccessible or incomplete/);
  assert.match(lookupTool.description, /Check bridge\/report_lookup in bridge\/status localMethods.*expectedEpoch, expectedDeviceId and params containing only \{reportTaskNumber\}/);
  assert.deepEqual(lookupTool.inputSchema.required.toSorted(), ['expectedDeviceId', 'expectedEpoch', 'params']);
  const status = (await sdk.query({ method: 'bridge/status' })).structuredContent.result;
  assert.ok(status.localMethods.includes(request.method));
  assert.ok(!status.methods.includes(request.method));
  await assert.rejects(bridge.call({ method: request.method, expectedEpoch: scope.epoch, requestKey: 'not-a-write',
    params: request.params }), { code: 'requestRejected' });

  const unusedNumber = (await open()).structuredContent.reportTaskNumber;
  const armed = await sdk.report(arm);
  // The original card was near the event tail. A receipt-less read starts at the beginning.
  for (let i = bridge.events.lastSequence(scope.threadId); i < 48; i++) {
    connection.emit('notification', { method: 'item/completed',
      params: { threadId: scope.threadId, turnId: scope.turnId, item: { type: 'reasoning' } } });
  }
  const claim = await finish(armed);
  assert.equal((await sdk.report(claim)).structuredContent.state, 'granted');
  const lookup = async (change = {}) => (await sdk.query({ ...request, ...change })).structuredContent;
  const found = { state: 'ok', result: { state: 'found', scope, reportCheck: { ...report, reportTaskNumber } } };
  const unverified = { state: 'ok', result: { state: 'unverified' } };
  const first = (await sdk.read({ ...scope, reportCheck: found.result.reportCheck })).structuredContent;
  assert.ok(first.notices.includes('eventMore'));
  assert.equal(first.reportCheck.state, 'unverified');
  assert.deepEqual(await lookup(), found);
  const before = connection.history.length;
  for (const change of [
    { params: undefined }, { params: {} }, { params: { reportTaskNumber: 7 } }, { params: { reportTaskNumber: 'CB-short' } },
    { params: { reportTaskNumber, verifiedHost: true } },
    { params: JSON.parse(JSON.stringify({ reportTaskNumber, ['__proto__']: {} })) },
    { expectedDeviceId: undefined }, { expectedEpoch: undefined }
  ]) assert.equal((await sdk.query({ ...request, ...change })).isError, true);
  for (const change of [{ params: { reportTaskNumber: unusedNumber } },
    { expectedDeviceId: 'b'.repeat(64) }, { expectedEpoch: 'stale' }]) {
    assert.deepEqual(await lookup(change), unverified);
  }
  assert.equal(connection.history.length, before);

  const remote = await fixture(t, { deviceId: 'b'.repeat(64) });
  const other = await progressSdk(t, remote.bridge);
  assert.deepEqual((await other.query({ ...request, expectedDeviceId: remote.bridge.deviceId })).structuredContent, unverified);
  assert.deepEqual(remote.connection.history, []);

  const nativeThread = connection.threads.get(scope.threadId);
  const nativeTurns = nativeThread.turns;
  nativeThread.turns = [{ ...nativeTurns[0], status: 'failed' }];
  assert.deepEqual(await lookup(), unverified);
  nativeThread.turns = [{ ...nativeTurns[0], id: randomUUID() }];
  assert.deepEqual(await lookup(), unverified);
  nativeThread.turns = nativeTurns;
  assert.deepEqual(await lookup(), found);

  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const nativeRequest = connection.request.bind(connection);
  const delayed = t.mock.method(connection, 'request', (method, ...args) => {
    const request = nativeRequest(method, ...args);
    if (method !== 'thread/turns/list') return request;
    return { ...request, promise: request.promise.then(async reply => {
      entered.resolve();
      await release.promise;
      return reply;
    }) };
  });
  const inFlight = lookup();
  await entered.promise;
  try {
    const successor = await call('turn/start', { threadId: scope.threadId, input: turnInput }, 'number-lookup-successor');
    assert.equal(successor.state, 'ok');
  } finally {
    delayed.mock.restore();
    release.resolve();
  }
  assert.deepEqual(await inFlight, unverified);
  assert.deepEqual(await lookup(), unverified);
  assert.deepEqual(connection.sent, []);
});

test('MCP report lookup and strict reportCheck traverse a near-capacity retained window', async t => {
  const { bridge, sdk, connection, a, start, scope, arm, initial } = await reportFixture(t);
  const { epoch, threadId, turnId, expectedDeviceId } = scope;
  const { report, reportTaskNumber } = initial.structuredContent;
  const reportCheck = { ...report, reportTaskNumber };
  const armed = await sdk.report(arm);
  assert.equal(armed.structuredContent.state, 'armed');
  const { lease } = armed._meta['codexBridge/reportLease'];

  // The card tracks the running Turn in batches. A receipt-less host starts at the retained head.
  const events = 252 - bridge.events.lastSequence(threadId);
  let view = initial.structuredContent;
  for (let i = 0; i < events; i++) {
    connection.emit('notification', { method: 'item/completed', params: { threadId, turnId,
      item: { type: 'agentMessage', id: 'message-' + i, phase: 'final', text: 'x'.repeat(i < 12 ? 13_000 : 155) } } });
    if ((i + 1) % 12 === 0) view = (await sdk.read({ ...scope, ...progressPosition(view) })).structuredContent;
  }
  connection.threads.get(threadId).turns = [{ id: turnId, status: 'completed', items: [] }];
  connection.complete(threadId, turnId);
  view = (await sdk.read({ ...scope, ...progressPosition(view) })).structuredContent;
  assert.equal(view.status, 'completed');
  const { offer: _offer, ...owner } = arm;
  const grant = await sdk.report({ ...owner, operation: 'claim', attemptId: randomUUID(), lease, ...progressPosition(view) });
  assert.equal(grant.structuredContent.state, 'granted');

  const { window, windowGap } = bridge.events.read({ epoch, threadId, limit: 1 });
  const { bytes } = bridge.events.usage;
  assert.deepEqual(window, { first: 1, last: 253 });
  assert.equal(windowGap, false);
  assert.ok(bytes >= 240_000 && bytes <= bridge.events.maxBytes, `${bytes} retained bytes`);

  const reader = await progressSdk(t, bridge);
  let position = {};
  for (let read = 1; read <= 9; read++) {
    const strict = (await reader.read({ ...scope, reportCheck, ...position })).structuredContent;
    assert.equal(strict.notices.includes('eventMore'), read < 9, `strict read ${read}`);
    assert.deepEqual(strict.reportCheck, { ...reportCheck, state: read === 9 ? 'claimed' : 'unverified' });
    assert.ok(strict.cursor && strict.continuation);
    assert.notEqual(strict.cursor, position.cursor);
    position = progressPosition(strict);
  }
  t.diagnostic(`${window.last} retained events, ${bytes} bytes, strict reportCheck claimed on read 9`);
  const lookupRequest = { method: 'bridge/report_lookup', expectedEpoch: epoch, expectedDeviceId, params: { reportTaskNumber } };
  const lookup = await reader.query(lookupRequest);
  assert.deepEqual(lookup.structuredContent, { state: 'ok', result: { state: 'found', scope, reportCheck } });

  // An unrelated append can evict the head without advancing this Thread's tail.
  const otherThread = await start(a);
  const readProgress = bridge.progress.bind(bridge);
  const evictAfterRead = t.mock.method(bridge, 'progress', async (...args) => {
    const page = await readProgress(...args);
    evictAfterRead.mock.restore();
    const budget = bridge.events.contentBudget;
    try {
      bridge.events.contentBudget = bridge.events.usage.bytes;
      bridge.events.append({ method: 'thread/name/updated', params: { threadId: otherThread, threadName: 'unrelated' } });
    } finally {
      bridge.events.contentBudget = budget;
    }
    return page;
  });
  const evicted = await reader.query(lookupRequest);
  const after = bridge.events.read({ epoch, threadId, limit: 1 }).window;
  assert.ok(after.first > window.first);
  assert.equal(after.last, window.last);
  assert.deepEqual(evicted.structuredContent, { state: 'ok', result: { state: 'unverified' } });
});

test('report arms an original offer after a late first terminal read', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await reportFixture(t);
  const { threadId, turnId } = f.scope;
  const plan = Array.from({ length: 16 }, (_, i) => ({ step: String(i + 1).padStart(2, '0') + '阶'.repeat(178), status: 'completed' }));
  f.connection.emit('notification', { method: 'turn/plan/updated', params: { threadId, turnId, plan } });
  const other = await f.open();
  const alternate = { ...f.arm, ...other._meta['codexBridge/reportOffer'], mountId: randomUUID() };
  now += 180_000;
  f.connection.threads.get(threadId).turns = [{ id: turnId, status: 'completed', items: [] }];
  f.connection.complete(threadId, turnId, 'completed');
  const { structuredContent: end } = await f.sdk.read(f.scope);
  assert.equal(end.status, 'completed');
  assert.equal((await f.open()).structuredContent.report, undefined);
  assert.equal((await f.sdk.report(f.arm)).structuredContent.reason, 'unverifiedTerminal');
  assert.equal((await f.check()).state, 'unverified');
  const [armed, contender] = await Promise.all([f.sdk.report({ ...f.arm, ...progressPosition(end) }),
    f.sdk.report({ ...alternate, ...progressPosition(end) })]);
  assert.equal(armed.structuredContent.state, 'armed');
  assert.equal(contender.structuredContent.reason, 'alreadyArmed');
  const grant = { ...f.arm, operation: 'claim', attemptId: randomUUID(), lease: armed._meta['codexBridge/reportLease'].lease };
  delete grant.offer;
  const { structuredContent: fresh } = await f.sdk.read({ ...f.scope, ...progressPosition(end) });
  assert.deepEqual(fresh.plan, plan);
  assert.notEqual(fresh.continuation, end.continuation);
  const claim = { ...grant, ...progressPosition(fresh) };
  assert.equal((await f.sdk.report(claim)).structuredContent.state, 'granted');
  assert.equal((await f.sdk.report(claim)).structuredContent.reason, 'alreadyClaimed');
  assert.equal((await f.check()).state, 'claimed');
});

test('AR01 report registration recovers a lost response without rotating the holder or extending its offer', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await reportFixture(t, { projectId: 'fixture', taskKey: 'recover-arm', bindingRevision: 1 });
  const { sdk, scope, arm } = f;
  assert.equal((await f.open())._meta['codexBridge/reportRecovery'], true);
  const position = async () => progressPosition((await sdk.read(scope)).structuredContent);
  const input = { ...arm, ...await position(), recover: true };
  const entered = Promise.withResolvers(), unblock = Promise.withResolvers();
  const lookup = f.handoffs.read;
  f.handoffs.read = async () => { entered.resolve(); await unblock.promise; return lookup(); };
  const first = sdk.report(input);
  await entered.promise;
  try {
    for (const mountId of [arm.mountId, randomUUID()]) {
      const busy = await sdk.report({ ...input, mountId });
      assert.equal(busy.structuredContent.reason, 'ownerBusy');
      assert.equal(busy._meta, undefined);
    }
  } finally { unblock.resolve(); }
  const dropped = (await first)._meta['codexBridge/reportLease'];
  const deadline = Number(arm.offer.split('.')[0]);
  assert.equal(dropped.holdUntil, now + 150_000);
  now += 25_000;
  const recovered = (await sdk.report({ ...input, ...await position() }))._meta['codexBridge/reportLease'];
  assert.deepEqual(recovered, { ...dropped, holdUntil: now + 150_000 });
  now += 60_000;
  const renewed = (await sdk.report({ ...input, ...await position(), lease: dropped.lease }))._meta['codexBridge/reportLease'];
  assert.deepEqual(renewed, { ...dropped, holdUntil: now + 150_000 });
  for (const mutation of [{ expectedDeviceId: 'c'.repeat(64) }, { epoch: 'foreign' },
    { expectedAdmissionGeneration: 'retired' }, { threadId: 'another' }, { task: undefined },
    { task: { ...scope.task, bindingRevision: 2 } }, { ref: randomUUID() }, { lease: 'x'.repeat(43) }]) {
    assert.equal((await sdk.report({ ...input, ...await position(), ...mutation })).structuredContent.error.code, 'scopeRejected');
  }
  assert.equal((await sdk.report({ ...input, turnId: 'other' })).structuredContent.reason, 'notEligible');
  now = deadline - 1;
  assert.equal((await sdk.report({ ...input, ...await position() }))._meta['codexBridge/reportLease'].holdUntil, deadline);
  now++;
  assert.equal((await sdk.report({ ...input, ...await position() })).structuredContent.reason, 'expired');
  assert.equal((await f.check()).state, 'unverified');
});

test('AR01 report remount takes over only the original offer and fences the old holder', async t => {
  for (const when of ['before terminal', 'after terminal']) await t.test(when, async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const f = await reportFixture(t);
    const { sdk, scope, arm } = f;
    const position = async () => progressPosition((await sdk.read(scope)).structuredContent);
    const foreign = (await f.open())._meta['codexBridge/reportOffer'];
    const input = { ...arm, ...await position(), recover: true };
    const first = await sdk.report(input);
    const old = first._meta['codexBridge/reportLease'];
    const mounted = { ...input, mountId: randomUUID() };
    const rival = { ...input, mountId: randomUUID() };
    const claim = when === 'after terminal' ? await f.finish(first) : undefined;
    now = old.holdUntil - 1;
    const busy = await sdk.report({ ...mounted, ...await position() });
    assert.deepEqual(busy.structuredContent, { version: 1, state: 'suppressed', reason: 'ownerBusy' });
    assert.deepEqual(busy._meta, when === 'after terminal' ? { 'codexBridge/reportRetryAfterMs': 1 } : undefined);
    assert.equal((await f.check()).state, 'unverified');
    assert.equal((await sdk.open(scope)).structuredContent.report, undefined);
    now++;
    assert.equal((await sdk.report({ ...mounted, ...await position(), ...foreign })).structuredContent.reason, 'alreadyArmed');
    const fresh = await position();
    const [next, blocked] = await Promise.all([sdk.report({ ...mounted, ...fresh }), sdk.report({ ...rival, ...fresh })]);
    assert.equal(next.structuredContent.state, 'armed');
    assert.equal(blocked.structuredContent.reason, 'ownerBusy');
    const owner = next._meta['codexBridge/reportLease'];
    assert.notEqual(owner.lease, old.lease);
    const previous = { ...(claim ?? await f.finish(first)), ...await position() };
    assert.equal((await sdk.report(previous)).structuredContent.error.code, 'scopeRejected');
    assert.equal((await sdk.report({ ...input, ...await position() })).structuredContent.reason, 'alreadyArmed');
    now = owner.holdUntil;
    assert.equal((await sdk.report({ ...input, ...await position() })).structuredContent.reason, 'alreadyArmed');
    assert.equal((await sdk.report({ ...previous, mountId: owner.mountId, lease: owner.lease })).structuredContent.reason, 'expired');
    const renewed = await sdk.report({ ...mounted, ...await position(), lease: owner.lease });
    assert.equal(renewed._meta['codexBridge/reportLease'].lease, owner.lease);
    const nextClaim = { ...previous, ...await position(), mountId: owner.mountId, lease: owner.lease, attemptId: randomUUID() };
    assert.equal((await sdk.report(nextClaim)).structuredContent.state, 'granted');
    assert.equal((await sdk.report({ ...rival, ...await position() })).structuredContent.reason, 'alreadyClaimed');
    assert.equal((await f.check()).state, 'claimed');
  });
});

test('AR01 report grant verification checks the same permit without granting or reopening it', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await reportFixture(t, { projectId: 'fixture', taskKey: 'verify-grant', bindingRevision: 1 });
  const { sdk, scope, arm, bridge, connection } = f;
  const position = async () => progressPosition((await sdk.read(scope)).structuredContent);
  const input = { ...arm, ...await position(), recover: true };
  const pending = t.mock.method(bridge.pending, 'hasOutstanding', () => true);
  assert.equal((await sdk.report(input)).structuredContent.reason, 'pendingInteraction');
  pending.mock.restore();
  const claim = await f.finish(await sdk.report({ ...input, ...await position() }));
  assert.equal((await sdk.report(claim)).structuredContent.state, 'granted');
  const verify = { ...claim, operation: 'verifyGrant', ...await position() };
  for (const mutation of [{ ref: randomUUID() }, { mountId: randomUUID() }, { attemptId: randomUUID() },
    { lease: 'x'.repeat(43) }, { task: undefined }]) {
    assert.equal((await sdk.report({ ...verify, ...mutation })).structuredContent.error.code, 'scopeRejected');
  }
  const proof = await sdk.report(verify);
  assert.deepEqual(proof.structuredContent, { version: 1, state: 'verified', ref: claim.ref, mountId: claim.mountId,
    attemptId: claim.attemptId, terminal: 'completed' });
  assert.equal(proof._meta, undefined);
  assert.equal((await sdk.report(claim)).structuredContent.reason, 'alreadyClaimed');
  const manual = { ...scope, ...await position(), version: 1, operation: 'manual',
    mountId: randomUUID(), attemptId: randomUUID(), terminal: 'completed' };
  assert.equal((await sdk.report(manual)).structuredContent.reason, 'alreadyClaimed');
  const latePending = t.mock.method(bridge.pending, 'hasOutstanding', () => true);
  assert.equal((await sdk.report(verify)).structuredContent.reason, 'pendingInteraction');
  latePending.mock.restore();
  f.binding.revision++;
  assert.equal((await sdk.report(verify)).structuredContent.error.code, 'scopeRejected');
  f.binding.revision--;
  const thread = connection.threads.get(scope.threadId);
  thread.status = { type: 'active', activeFlags: [] };
  assert.equal((await sdk.report(verify)).structuredContent.reason, 'unverifiedTerminal');
  thread.status = { type: 'idle' };
  now += 60_000;
  assert.equal((await sdk.report(verify)).structuredContent.reason, 'expired');
  assert.equal((await f.check()).state, 'claimed');
});

test('R5-03A ownerBusy timing follows only the current unoccupied terminal hold', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await reportFixture(t, { projectId: 'fixture', taskKey: 'remount-timing', bindingRevision: 1 });
  const { sdk, scope, arm } = f;
  const read = async () => progressPosition((await sdk.read(scope)).structuredContent);
  const running = await read();
  const input = { ...arm, ...running, recover: true };
  const other = { ...input, mountId: randomUUID() };
  const first = await sdk.report(input);
  now += 120_000;
  const fresh = await f.finish(first);
  const original = { ...other, ...progressPosition(fresh) };
  const metadata = retryAfterMs => ({ 'codexBridge/reportRetryAfterMs': retryAfterMs });
  assert.deepEqual((await sdk.report(original))._meta, metadata(30_000));
  for (const unavailable of [other, { ...original, lease: fresh.lease }]) {
    const reply = await sdk.report(unavailable);
    assert.equal(reply.structuredContent.reason, 'ownerBusy');
    assert.equal(reply._meta, undefined);
  }
  const pending = t.mock.method(f.bridge.pending, 'hasOutstanding', () => true);
  assert.equal((await sdk.report(original))._meta, undefined);
  pending.mock.restore();
  f.binding.revision++;
  assert.equal((await sdk.report(original))._meta, undefined);
  f.binding.revision--;
  const renew = async () => sdk.report({ ...input, ...await read(), lease: fresh.lease });
  assert.equal((await renew()).structuredContent.state, 'armed');
  now += 30_000;
  assert.deepEqual((await sdk.report({ ...other, ...await read() }))._meta, metadata(120_000));
  now += 1_800_000;
  assert.equal((await renew()).structuredContent.state, 'armed');
  const stalePosition = await sdk.report(original);
  assert.equal(stalePosition.structuredContent.reason, 'ownerBusy');
  assert.equal(stalePosition._meta, undefined);

  const deadline = Number(arm.offer.split('.')[0]);
  now = deadline - 500;
  assert.equal((await renew())._meta['codexBridge/reportLease'].holdUntil, deadline);
  const nearExpiry = { ...other, ...await read() };
  const busy = await sdk.report(nearExpiry);
  assert.equal(busy.structuredContent.reason, 'ownerBusy');
  assert.equal(busy._meta, undefined);
  now = deadline;
  const expired = await sdk.report(nearExpiry);
  assert.equal(expired.structuredContent.reason, 'expired');
  assert.equal(expired._meta, undefined);
});

test('AR01-R2 report takeovers distinguish an in-flight claim from a granted or rejected permit', async t => {
  for (const outcome of ['read while checking', 'arm while checking', 'granted', 'offer expired', 'scope changed', 'unknown', 'manual checking']) {
    await t.test(outcome, async t => {
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      const f = await reportFixture(t, { projectId: 'fixture', taskKey: 'claim-race', bindingRevision: 1 });
      const { sdk, scope, arm, bridge } = f;
      const other = await progressSdk(t, bridge, undefined, async () => ({ state: 'found', binding: f.binding }), f.handoffs);
      const read = async () => (await other.read(scope)).structuredContent;
      const input = { ...arm, recover: true, ...progressPosition(await read()) };
      const first = await sdk.report(input);
      const claim = await f.finish(first);
      let hold = first._meta['codexBridge/reportLease'].holdUntil;
      if (outcome === 'offer expired') {
        const deadline = Number(arm.offer.split('.')[0]);
        now = deadline - 149_999;
        const renewed = await sdk.report({ ...input, ...progressPosition(await read()), lease: claim.lease });
        hold = renewed._meta['codexBridge/reportLease'].holdUntil;
        assert.equal(hold, deadline);
        Object.assign(claim, progressPosition(await read()));
      }
      const newOwner = { ...input, mountId: randomUUID() };
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      const query = bridge.query.bind(bridge);
      const control = t.mock.method(bridge, 'query', async (args, options) => {
        const result = await query(args, options);
        if (args.method !== 'thread/turns/list' || !options?.reportPreflight) return result;
        entered.resolve();
        await release.promise;
        return outcome === 'unknown' ? { state: 'unknown' } : result;
      });
      now = hold - 1;
      const manualChecking = outcome === 'manual checking';
      const oldClaim = sdk.report(manualChecking
        ? { ...scope, ...progressPosition(claim), operation: 'manual', version: 1, terminal: 'completed',
          mountId: randomUUID(), attemptId: randomUUID() }
        : claim);
      await entered.promise;
      let interim, competing;
      try {
        if (outcome === 'arm while checking') {
          const beforeExpiry = await other.report({ ...newOwner, ...progressPosition(await read()) });
          assert.equal(beforeExpiry.structuredContent.reason, 'ownerBusy');
          assert.equal(beforeExpiry._meta, undefined);
        }
        if (outcome !== 'granted') now = hold;
        interim = await read();
        assert.equal((await read()).resultRequest, interim.resultRequest);
        assert.equal((await f.check()).state, 'unverified');
        if (outcome === 'arm while checking' || manualChecking) {
          competing = await other.report({ ...newOwner, ...progressPosition(interim) });
        }
        if (outcome === 'scope changed') f.binding.revision++;
      } finally {
        control.mock.restore();
        release.resolve();
      }
      const decided = (await oldClaim).structuredContent;
      if (outcome === 'scope changed') f.binding.revision--;
      assert.equal(competing?._meta, undefined);
      now = hold;
      const canRecover = ['read while checking', 'arm while checking'].includes(outcome);
      const nextRead = await read();
      const oldRenewal = canRecover ? await sdk.report({ ...input, ...progressPosition(nextRead), lease: claim.lease }) : undefined;
      const next = await other.report({ ...newOwner, ...progressPosition(nextRead) });
      assert.deepEqual({
        during: interim.resultRequest, contender: competing?.structuredContent.reason, next: next.structuredContent.state
      }, { during: manualChecking ? 'occupied' : 'checking',
        contender: manualChecking ? 'alreadyClaimed' : outcome === 'arm while checking' ? 'ownerBusy' : undefined,
        next: canRecover ? 'armed' : 'suppressed' });
      if (!canRecover) {
        assert.equal(next.structuredContent.state, 'suppressed');
        assert.equal(next.structuredContent.reason, outcome === 'granted' || manualChecking ? 'alreadyClaimed' : 'notEligible');
        if (outcome === 'granted' || manualChecking) {
          assert.equal(decided.state, 'granted');
          assert.equal(nextRead.resultRequest, 'occupied');
          assert.equal((await f.check()).state, manualChecking ? 'unverified' : 'claimed');
        } else if (outcome === 'offer expired') {
          assert.equal(decided.reason, 'expired');
        } else if (outcome === 'scope changed') assert.equal(decided.error.code, 'scopeRejected');
        else assert.equal(decided.reason, 'unverifiedTerminal');
        return;
      }
      assert.equal(decided.reason, 'expired');
      assert.equal(nextRead.resultRequest, 'available');
      assert.equal(oldRenewal.structuredContent.reason, 'alreadyArmed');
      const { lease } = next._meta['codexBridge/reportLease'];
      const terminal = await read();
      const position = progressPosition(terminal);
      assert.equal((await sdk.report({ ...claim, ...position })).structuredContent.error.code, 'scopeRejected');
      assert.equal((await sdk.report({ ...input, ...position })).structuredContent.reason, 'alreadyArmed');
      const valid = { ...claim, ...position, lease, mountId: newOwner.mountId, attemptId: randomUUID() };
      const manual = { ...scope, ...position, operation: 'manual', version: 1, terminal: 'completed',
        mountId: randomUUID(), attemptId: randomUUID() };
      const grants = await Promise.all([other.report(valid), sdk.report(manual)]);
      assert.deepEqual(grants.map(reply => reply.structuredContent.state), ['granted', 'suppressed']);
      assert.equal(grants[1].structuredContent.reason, 'alreadyClaimed');
    });
  }
});

test('AR01-R2 report on a new scoped position proves only witnessed eviction after continuation expiry', async t => {
  for (const mode of ['running', 'terminal', 'missing', 'out of order']) await t.test(mode, async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const f = await reportFixture(t);
    const { sdk, scope, arm, bridge, connection } = f;
    const original = progressPosition((await sdk.read(scope)).structuredContent);
    if (mode === 'missing' || mode === 'out of order') bridge.events.append({
      method: mode === 'missing' ? 'bridge/eventGap' : 'item/agentMessage/delta',
      params: { ...scope, ...(mode === 'out of order' && { turnId: 'foreign-turn', itemId: 'output', delta: 'a' }) }
    }, { gap: mode === 'missing' });
    rollReportWindow(f);
    if (mode === 'terminal') {
      connection.threads.get(scope.threadId).turns = [{ id: scope.turnId, status: 'completed', items: [] }];
      connection.complete(scope.threadId, scope.turnId, 'completed');
    }
    now += 1_800_001;
    const expired = await sdk.read({ ...scope, ...original });
    assert.equal(expired.structuredContent.error.message, 'Progress continuation expired');
    assert.equal((await sdk.read(scope)).structuredContent.reportPrefixVerified, undefined);
    const reportCheck = { version: 1, ref: arm.ref };
    const fresh = (await sdk.read({ ...scope, reportCheck })).structuredContent;
    assert.deepEqual(fresh.notices, ['gap']);
    assert.notEqual(fresh.continuation, original.continuation);
    assert.deepEqual(fresh.reportCheck, { ...reportCheck, state: 'unverified' });
    assert.equal((await f.check()).state, 'unverified');
    const eligible = mode === 'running' || mode === 'terminal';
    assert.equal(fresh.reportPrefixVerified, eligible ? true : undefined);
    const result = await sdk.report({ ...arm, recover: true, ...progressPosition(fresh) });
    assert.equal(result.structuredContent.state, eligible ? 'armed' : 'suppressed');
  });
});

test('AR01-R2 report terminal arm retries only an idle native history query that is still pending', async t => {
  for (const mode of ['pending', 'active', 'error', 'wrong turn', 'binding changed']) await t.test(mode, async t => {
    const f = await reportFixture(t, { projectId: 'fixture', taskKey: 'pending-preflight', bindingRevision: 1 });
    const { sdk, scope, arm, bridge, connection } = f;
    connection.threads.get(scope.threadId).turns = [{ id: scope.turnId, status: 'completed', items: [] }];
    connection.complete(scope.threadId, scope.turnId, 'completed');
    const position = async () => progressPosition((await sdk.read(scope)).structuredContent);
    const input = { ...arm, recover: true, ...await position() };
    const query = bridge.query.bind(bridge);
    const native = t.mock.method(bridge, 'query', async (args, options) => {
      const reply = await query(args, options);
      if (args.method !== 'thread/turns/list' || !options?.reportPreflight) return reply;
      assert.ok(options.waitMs > 0 && options.waitMs <= 1500);
      assert.equal(options.reportPreflight.status, 'idle');
      if (mode === 'active') options.reportPreflight.status = 'active';
      if (mode === 'error') return { state: 'error' };
      if (mode === 'wrong turn') return { state: 'ok', result: { data: [{ id: 'other', status: 'completed' }] } };
      if (mode === 'binding changed') f.binding.revision++;
      return { state: 'pending', rpcId: reply.rpcId };
    });
    const result = await sdk.report(input);
    native.mock.restore();
    assert.equal(result._meta?.['codexBridge/reportLease'], undefined);
    assert.equal((await f.check()).state, 'unverified');
    if (mode === 'binding changed') assert.equal(result.structuredContent.error.code, 'scopeRejected');
    else assert.equal(result.structuredContent.reason, mode === 'pending' ? 'verificationPending' : 'unverifiedTerminal');
    if (mode === 'pending') {
      assert.equal((await sdk.report({ ...input, ...await position() })).structuredContent.state, 'armed');
    }
  });
});

test('AR06 pending claim verification releases the reservation and rechecks the original terminal', async t => {
  for (const outcome of ['confirmed', 'active', 'duration conflict', 'unknown', 'hold expired']) await t.test(outcome, async t => {
    const f = await reportFixture(t);
    const { sdk, scope, arm, connection, bridge } = f;
    const position = async () => progressPosition((await sdk.read(scope)).structuredContent);
    const registration = { ...arm, recover: true, ...await position() };
    const armed = await sdk.report(registration);
    const claim = await f.finish(armed);
    const thread = connection.threads.get(scope.threadId);
    thread.turns[0].durationMs = 123;
    connection.emit('notification', { method: 'turn/completed', params: { threadId: scope.threadId,
      turn: { id: scope.turnId, status: 'completed', durationMs: 123 } } });
    Object.assign(claim, await position());
    const query = bridge.query.bind(bridge);
    const pending = t.mock.method(bridge, 'query', async (args, options) => {
      const receipt = await query(args, options);
      if (args.method !== 'thread/turns/list' || !options?.reportPreflight) return receipt;
      assert.equal(options.reportPreflight.status, 'idle');
      return { state: 'pending', rpcId: receipt.rpcId };
    });
    const first = await sdk.report(claim);
    pending.mock.restore();
    assert.equal(first.structuredContent.reason, 'verificationPending');
    assert.equal(first._meta?.['codexBridge/resultRetry'], undefined);
    assert.equal((await f.check()).state, 'unverified');
    assert.equal((await sdk.read(scope)).structuredContent.resultRequest, 'available');
    const other = { ...registration, ...await position(), mountId: randomUUID() };
    assert.equal((await sdk.report(other)).structuredContent.reason, 'ownerBusy');
    if (outcome === 'active') thread.status = { type: 'active' };
    if (outcome === 'duration conflict') thread.turns[0].durationMs++;
    if (outcome === 'unknown') t.mock.method(bridge, 'query', async (args, options) =>
      options?.reportPreflight ? { state: 'unknown' } : query(args, options));
    if (outcome === 'hold expired') t.mock.method(Date, 'now', () => armed._meta['codexBridge/reportLease'].holdUntil);
    const next = await sdk.report({ ...claim, ...await position(), attemptId: randomUUID() });
    assert.equal(next.structuredContent.state, outcome === 'confirmed' ? 'granted' : 'suppressed');
    if (outcome === 'hold expired') {
      assert.equal(next.structuredContent.reason, 'expired');
      assert.equal((await sdk.report({ ...other, ...await position() })).structuredContent.state, 'armed');
    } else if (outcome !== 'confirmed') assert.equal(next.structuredContent.reason, 'unverifiedTerminal');
    assert.equal((await f.check()).state, outcome === 'confirmed' ? 'claimed' : 'unverified');
    assert.deepEqual(connection.sent, []);
  });
});

test('AR01-R4 report exposes relative hold timing alongside the original lease shape', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { sdk, scope, arm, open } = await reportFixture(t);
  const opening = await open();
  const expires = Number(arm.offer.split('.')[0]);
  const request = async () => sdk.report({ ...arm, recover: true, ...progressPosition((await sdk.read(scope)).structuredContent) });
  const first = await request();
  assert.equal(first.structuredContent.state, 'armed');
  assert.equal(first.structuredContent.timing, undefined);
  assert.equal(opening._meta['codexBridge/reportRelativeHold'], true);
  assert.deepEqual(first._meta['codexBridge/reportTiming'], { holdMs: 150_000, offerMs: expires - now });
  const oldLease = first._meta['codexBridge/reportLease'];
  assert.deepEqual(Object.keys(oldLease).sort(), ['holdUntil', 'lease', 'mountId', 'ref', 'state', 'version']);
  now += 60_000;
  const renew = await request();
  assert.deepEqual(renew._meta['codexBridge/reportTiming'], { holdMs: 150_000, offerMs: expires - now });
  assert.equal(renew._meta['codexBridge/reportLease'].lease, oldLease.lease);
  now = expires - 1;
  assert.deepEqual((await request())._meta['codexBridge/reportTiming'], { holdMs: 1, offerMs: 1 });
  now++;
  const expired = await request();
  assert.equal(expired.structuredContent.reason, 'expired');
  assert.equal(expired._meta?.['codexBridge/reportTiming'], undefined);
});

test('AR01-R4 report proves paged eviction on a fresh signed suffix after continuation expiry', async t => {
  for (const mode of ['verified', 'lost', 'wrong turn']) await t.test(mode, async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const f = await reportFixture(t);
    const { sdk, scope, arm, connection, bridge } = f;
    const original = progressPosition((await sdk.read(scope)).structuredContent);
    if (mode === 'lost') bridge.events.append({ method: 'bridge/eventGap', params: scope }, { gap: true });
    if (mode === 'wrong turn') bridge.events.append({ method: 'turn/plan/updated',
      params: { ...scope, turnId: 'wrong-turn', plan: [{ step: 'Wrong Turn', status: 'inProgress' }] } });
    for (let index = 0; index < 270; index++) connection.emit('notification', { method: 'turn/plan/updated',
      params: { ...scope, plan: [{ step: 'Step ' + index, status: 'inProgress' }] } });
    now += 1_800_001;
    assert.equal((await sdk.read({ ...scope, ...original })).structuredContent.error.message, 'Progress continuation expired');
    const reportCheck = { version: 1, ref: arm.ref };
    const next = async position => (await sdk.read({ ...scope, reportCheck, ...position })).structuredContent;
    let page = await next();
    assert.ok(page.notices.includes('gap') && page.notices.includes('eventMore'));
    assert.equal(page.reportPrefixVerified, undefined);
    assert.equal((await sdk.report({ ...arm, recover: true, ...progressPosition(page) })).structuredContent.state, 'suppressed');
    let reads = 1;
    for (; reads < 8 && page.notices.includes('eventMore'); reads++) {
      const previous = page.cursor;
      page = await next(progressPosition(page));
      assert.notEqual(page.cursor, previous);
      if (page.notices.includes('eventMore')) assert.equal(page.reportPrefixVerified, undefined);
    }
    assert.ok(reads >= 3);
    assert.deepEqual(page.notices, []);
    assert.equal(page.reportCheck.state, 'unverified');
    assert.equal(page.reportPrefixVerified, mode === 'verified' ? true : undefined);
    const result = await sdk.report({ ...arm, recover: true, ...progressPosition(page) });
    assert.equal(result.structuredContent.state, mode === 'verified' ? 'armed' : 'suppressed');
  });
});

test('AR01-R4 report proves display clipping for the same claimed permit only', async t => {
  for (const mode of ['clipped', 'native loss', 'expired', 'other mount', 'pending']) await t.test(mode, async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const f = await reportFixture(t);
    const { sdk, scope, arm, bridge, connection } = f;
    const active = (await sdk.read(scope)).structuredContent;
    const claim = await f.finish(await sdk.report({ ...arm, recover: true, ...progressPosition(active) }));
    assert.equal((await sdk.report(claim)).structuredContent.state, 'granted');
    connection.emit('notification', { method: 'item/completed', params: { ...scope, item: {
      type: 'commandExecution', id: 'display-only-test', status: 'completed', exitCode: 0, aggregatedOutput: 'x'.repeat(29_700),
      ...(mode === 'native loss' && { truncated: true })
    } } });
    if (mode === 'expired') now += 60_000;
    if (mode === 'pending') t.mock.method(bridge.pending, 'hasOutstanding', () => true);
    const reportCheck = { version: 1, ref: claim.ref };
    const read = async ref => (await sdk.read({ ...scope, reportCheck: { ...reportCheck, ref },
      ...progressPosition(claim) })).structuredContent;
    const end = await read(claim.ref);
    const canProve = mode === 'clipped' || mode === 'other mount';
    assert.equal((await read(randomUUID())).reportPrefixVerified, undefined);
    assert.equal(end.reportPrefixVerified, canProve ? true : undefined);
    if (canProve) {
      assert.deepEqual(end.notices, ['gap', 'eventTruncated']);
      assert.equal(end.resultRequest, 'occupied');
      assert.equal(end.reportCheck.state, 'claimed');
    }
    const verify = await sdk.report({ ...claim, ...progressPosition(end), operation: 'verifyGrant',
      ...(mode === 'other mount' && { mountId: randomUUID() }) });
    if (mode === 'clipped') assert.equal(verify.structuredContent.state, 'verified');
    if (mode === 'other mount') assert.equal(verify.structuredContent.error.code, 'scopeRejected');
    if (mode === 'expired') assert.equal(verify.structuredContent.reason, 'expired');
    if (mode === 'pending') assert.equal(verify.structuredContent.reason, 'pendingInteraction');
    if (mode === 'native loss') assert.equal(verify.structuredContent.reason, 'unverifiedTerminal');
    assert.equal((await sdk.report(claim)).structuredContent.reason, 'alreadyClaimed');
  });
});

test('report preserves the offer deadline and never lets an expired contender clear a later offer', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await reportFixture(t);
  const expires = Number(f.arm.offer.split('.')[0]);
  assert.equal(expires - now, 86_400_000);
  now += 20_000;
  const later = (await f.open())._meta['codexBridge/reportOffer'];
  now = expires;
  assert.equal((await f.sdk.report(f.arm)).structuredContent.reason, 'expired');
  const { structuredContent: stillRunning } = await f.sdk.read(f.scope);
  assert.equal(stillRunning.status, 'inProgress');
  assert.equal(stillRunning.activeTurnVerified, true);
  assert.equal(stillRunning.reportCheck, undefined);
  const armed = await f.sdk.report({ ...f.arm, ...later });
  assert.equal(armed.structuredContent.state, 'armed');
  const { threadId, turnId } = f.scope;
  f.connection.threads.get(threadId).turns = [{ id: turnId, status: 'completed', items: [] }];
  f.connection.complete(threadId, turnId, 'completed');
  const { structuredContent: end } = await f.sdk.read(f.scope);
  assert.equal(end.status, 'completed');
  const { offer, ...owner } = f.arm;
  const claim = { ...owner, operation: 'claim', ref: later.ref, lease: armed._meta['codexBridge/reportLease'].lease,
    attemptId: randomUUID(), ...progressPosition(end) };
  now = Number(later.offer.split('.')[0]);
  assert.equal((await f.sdk.report(claim)).structuredContent.reason, 'expired');
  assert.equal((await f.sdk.report(claim)).structuredContent.reason, 'notEligible');
});

test('report handles completion before arm or during binding lookup and refuses an old terminal checkpoint', async t => {
  for (const when of ['before arm', 'during arm']) await t.test(when, async t => {
    const task = { projectId: 'fixture', taskKey: 'race', bindingRevision: 1 };
    const f = await reportFixture(t, task);
    const { threadId, turnId } = f.scope;
    const { structuredContent: active } = await f.sdk.read(f.scope);
    const complete = () => {
      f.connection.threads.get(threadId).turns = [{ id: turnId, status: 'completed', items: [] }];
      f.connection.complete(threadId, turnId, 'completed');
    };
    const duringArm = when === 'during arm';
    let entered, release;
    if (duringArm) {
      entered = Promise.withResolvers();
      release = Promise.withResolvers();
      f.handoffs.read = async () => {
        entered.resolve();
        await release.promise;
        return { state: 'notFound' };
      };
    } else complete();
    const terminalBeforeArm = !duringArm && (await f.sdk.read(f.scope)).structuredContent;
    const arming = f.sdk.report({ ...f.arm, ...progressPosition(active) });
    if (duringArm) {
      await entered.promise;
      complete();
      release.resolve();
    }
    const armed = await arming;
    assert.equal(armed.structuredContent.state, 'armed');
    const { lease } = armed._meta['codexBridge/reportLease'];
    const { offer, ...owner } = f.arm;
    const checked = terminalBeforeArm || (await f.sdk.read(f.scope)).structuredContent;
    const claim = { ...owner, operation: 'claim', attemptId: randomUUID(), lease, ...progressPosition(checked) };
    const result = await f.sdk.report(claim);
    assert.equal(result.structuredContent.state, duringArm ? 'granted' : 'suppressed');
    if (!duringArm) {
      assert.equal(result.structuredContent.reason, 'unverifiedTerminal');
      assert.equal((await f.sdk.report(claim)).structuredContent.reason, 'notEligible');
    }
  });
});

test('report late arm checks current binding, terminal receipt and retained prefix', async t => {
  for (const mode of ['ordinary eviction', 'explicit gap', 'pending', 'revision', 'event during preflight', 'successor']) {
    await t.test(mode, async t => {
      const f = await reportFixture(t, { projectId: 'fixture', taskKey: 'late', bindingRevision: 1 });
      const { epoch, threadId, turnId } = f.scope;
      const { structuredContent: active } = await f.sdk.read(f.scope);
      if (['ordinary eviction', 'explicit gap'].includes(mode)) rollReportWindow(f);
      f.connection.threads.get(threadId).turns = [{ id: turnId, status: 'completed', items: [] }];
      f.connection.complete(threadId, turnId, 'completed');
      const { structuredContent: end } = await f.sdk.read({ ...f.scope, ...progressPosition(active) });
      assert.equal(end.status, 'completed');
      const arm = { ...f.arm, ...progressPosition(end) };
      for (const change of [{ epoch: 'other' }, { expectedAdmissionGeneration: 'other' }]) {
        assert.equal((await f.sdk.report({ ...arm, ...change })).structuredContent.error.code, 'scopeRejected');
      }
      if (mode === 'ordinary eviction') assert.equal(end.reportPrefixVerified, true);
      if (mode === 'explicit gap') f.bridge.events.append({ method: 'bridge/eventGap', params: { epoch, threadId, turnId } }, { gap: true });
      if (mode === 'pending') t.mock.method(f.bridge.pending, 'hasOutstanding', () => true);
      if (mode === 'revision') f.binding.revision++;
      if (mode === 'event during preflight' || mode === 'successor') {
        const query = f.bridge.query.bind(f.bridge);
        t.mock.method(f.bridge, 'query', async (...args) => {
          const receipt = await query(...args);
          if (mode === 'successor') await f.call('turn/start', { threadId, input: turnInput });
          else f.connection.emit('notification', { method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'late', delta: 'x' } });
          return receipt;
        });
      }
      const { structuredContent: receipt } = await f.sdk.report(arm);
      if (mode === 'revision') assert.equal(receipt.error.code, 'scopeRejected');
      else assert.equal(receipt.state, mode === 'ordinary eviction' ? 'armed' : 'suppressed');
      if (mode === 'pending') assert.equal(receipt.reason, 'pendingInteraction');
      if (mode === 'explicit gap' || mode === 'event during preflight') assert.equal(receipt.reason, 'unverifiedTerminal');
      if (mode === 'successor') assert.equal(receipt.reason, 'notEligible');
    });
  }
});

if (['test:visual', 'test:page:native'].includes(process.env.npm_lifecycle_event)) {
  test('managed page evidence from isolated native App Server with local model transcript',
    { skip: !process.env.CHROME_DEVTOOLS_MCP_TEST_BIN || !process.env.PAGE_TEST_CODEX }, async t => {
      const { checkPeers } = await import('./fixtures/visual-peers.mjs');
      await checkPeers(t, { native: progressSdk });
    });
  test('managed page evidence through the waiting tool, live card and original page',
    { skip: !process.env.CHROME_DEVTOOLS_MCP_TEST_BIN }, async t => {
      const { checkPeers } = await import('./fixtures/visual-peers.mjs');
      await checkPeers(t, await reportFixture(t, undefined, protocol, pageSession));
    });
  test('managed page evidence across two independent Chrome MCP peers',
    { skip: !process.env.CHROME_DEVTOOLS_MCP_TEST_BIN }, async t => {
      const { checkPeers } = await import('./fixtures/visual-peers.mjs');
      await checkPeers(t);
    });
  test('managed page evidence with installed MCP, same URL and same-document return',
    { skip: !process.env.CHROME_DEVTOOLS_MCP_TEST_BIN }, async t => {
      const { checkInstalled } = await import('./fixtures/visual-mcp.mjs');
      await checkInstalled(t, await reportFixture(t, undefined, protocol, pageSession));
    });
}

for (const enabled of [false, true]) test('managed page evidence on a live Turn with explicit assembly ' + (enabled ? 'enabled' : 'absent'), async t => {
  const createPageSession = t.mock.fn();
  const { scope, connection, bridge, sdk } = await reportFixture(t, undefined, protocol, enabled ? createPageSession : undefined);
  const { threadId, turnId, epoch } = scope;
  const tag = 'f'.repeat(32);
  function send(id, tool, ref, args = { pageId: 7 }) {
    const item = { id, type: 'mcpToolCall', server: 'chrome_dedicated', tool, arguments: args, status: 'completed',
      result: { content: [], _meta: { 'codexBridge/page': { tag: ref, pageId: 7, port: 5555 } } } };
    connection.emit('notification', { method: 'item/completed', params: { threadId, turnId, item } });
  }
  send('early', 'take_snapshot', tag);
  send('created', 'new_page', tag, { isolatedContext: 'private-fixture' });
  send('other', 'take_snapshot', '0'.repeat(32));
  send('wrong-page', 'take_snapshot', tag, { pageId: 8 });
  send('same', 'take_snapshot', tag);
  const item = { type: 'mcpToolCall', server: 'chrome_dedicated', tool: 'handoff_page', id: 'handoff', status: 'inProgress',
    arguments: { pageId: 7, requestKey: 'fixture-handoff', publicDocument: true } };
  connection.emit('notification', { method: 'item/started', params: { threadId, turnId, item } });
  assert.equal(createPageSession.mock.callCount(), enabled ? 1 : 0);
  assert.equal((await bridge.receive({ threadId, epoch, waitMs: 0 })).pageRequest, undefined);
  assert.equal((await sdk.read(scope)).structuredContent.pageRequest, undefined);
  connection.complete(threadId, turnId);
  send('late', 'take_snapshot', tag);
  const events = await bridge.receive({ threadId, epoch, detail: 'all', waitMs: 0 });
  const items = events.messages.map(r => r.message.params.item).filter(i => i?.type === 'mcpToolCall');
  assert.deepEqual(items.map(i => i.pageObservation),
    [undefined, enabled ? 'created' : undefined, undefined, undefined, enabled ? 'sameTab' : undefined, undefined, undefined]);
  assert.ok(!JSON.stringify(events).includes(tag) && !JSON.stringify(events).includes('private-fixture'));
});

function rollReportWindow({ connection, scope }) {
  const { threadId, turnId } = scope;
  for (let i = 0; i < 270; i++) connection.emit('notification', { method: 'item/agentMessage/delta',
    params: { threadId, turnId, itemId: 'output', delta: 'a' } });
}

function reportCommandBurst({ connection, scope }, count, bytes) {
  for (let i = 0; i < count; i++) connection.emit('notification', { method: 'item/completed', params: {
    ...scope, item: { type: 'commandExecution', id: 'burst-' + bytes + '-' + i, status: 'completed',
      exitCode: 0, aggregatedOutput: 'x'.repeat(bytes) }
  } });
}

test('only verified window eviction can explain missing progress on a completed Turn', async t => {
  for (const mode of ['eviction', 'event gap', 'evicted gap', 'evicted clipping', 'evicted plan',
    'evicted empty plan', 'unknown start', 'failed', 'interrupted']) await t.test(mode, async t => {
    const f = await reportFixture(t);
    const { bridge, sdk, connection } = f;
    let { scope, initial } = f;
    if (mode === 'unknown start') {
      connection.threads.get(scope.threadId).turns = [{ id: scope.turnId, status: 'completed', items: [] }];
      connection.complete(scope.threadId, scope.turnId);
      const emit = connection.emit;
      const withoutStart = t.mock.method(connection, 'emit', function (type, ...args) {
        if (type === 'notification' && args[0].method === 'turn/started') return false;
        return emit.call(this, type, ...args);
      });
      const accepted = await f.call('turn/start', { threadId: scope.threadId, input: turnInput }, 'without-start');
      withoutStart.mock.restore();
      assert.notEqual(accepted.card.scope.turnId, scope.turnId);
      scope = accepted.card.scope;
      initial = await sdk.read(scope);
    }
    const { threadId, turnId } = scope;
    if (['event gap', 'evicted gap'].includes(mode))
      bridge.events.append({ method: 'bridge/eventGap', params: scope }, { gap: true });
    if (mode === 'evicted clipping') reportCommandBurst(f, 1, 29_700);
    if (mode === 'evicted plan' || mode === 'evicted empty plan') connection.emit('notification', { method: 'turn/plan/updated',
      params: { ...scope, plan: mode === 'evicted empty plan' ? [] : [{ step: 'Check', status: 'completed' }] } });
    if (mode !== 'event gap') rollReportWindow(f);
    reportCommandBurst({ connection, scope }, 1, 32);
    const status = ['failed', 'interrupted'].includes(mode) ? mode : 'completed';
    connection.threads.get(threadId).turns = [{ id: turnId, status, items: [] }];
    connection.complete(threadId, turnId, status);
    const { structuredContent: end } = await sdk.read({ ...scope, ...progressPosition(initial.structuredContent) });
    assert.equal(end.status, status);
    assert.deepEqual(end.notices, ['gap']);
    assert.equal(end.verification.exitCode, 0);
    assert.equal(end.windowLossVerified, mode === 'eviction' ? true : undefined);
    const { structuredContent: next } = await sdk.read({ ...scope, ...progressPosition(end) });
    assert.equal(next.windowLossVerified, mode === 'eviction' ? true : undefined);
    if (mode === 'eviction') {
      const successor = await f.call('turn/start', { threadId, input: turnInput }, 'successor');
      assert.notEqual(successor.card.scope.turnId, turnId);
      assert.equal((await sdk.read(scope)).structuredContent.windowLossVerified, undefined);
      const current = successor.card.scope;
      const wrongPosition = await sdk.read({ ...current, ...progressPosition(end) });
      assert.equal(wrongPosition.isError, true);
      assert.equal(wrongPosition.structuredContent.error.code, 'scopeRejected');
      reportCommandBurst({ connection, scope: current }, 1, 32);
      connection.threads.get(threadId).turns.unshift({ id: current.turnId, status: 'completed', items: [] });
      connection.complete(threadId, current.turnId);
      const page = await bridge.receive({ epoch: current.epoch, threadId, waitMs: 0 });
      assert.equal(page.windowGap, true);
      assert.deepEqual(page.messages.filter(({ message }) =>
        (message.params.turn?.id ?? message.params.turnId) === current.turnId).map(({ message }) => message.method),
        ['turn/started', 'item/completed', 'turn/completed']);
      const { structuredContent: completed } = await sdk.read(current);
      assert.equal(completed.status, 'completed');
      assert.deepEqual(completed.notices, ['gap']);
      assert.equal(completed.planStale, true);
      assert.equal(completed.verification.exitCode, 0);
      assert.equal(completed.windowLossVerified, undefined);
      const { structuredContent: rechecked } = await sdk.read({ ...current, ...progressPosition(completed) });
      assert.equal(rechecked.windowLossVerified, undefined);
    }
  });
});

test('AR01 manual control rechecks the original permit across verified clipping, eviction and real loss', async t => {
  for (const mode of ['clipping', 'eviction', 'unknown prefix']) await t.test(mode, async t => {
    const f = await reportFixture(t);
    const { sdk, scope, arm, finish, bridge } = f;
    const claim = await finish(await sdk.report(arm));
    const grant = await sdk.report(claim);
    assert.equal(grant.structuredContent.state, 'granted');
    const { mountId, attemptId, token } = grant._meta['codexBridge/resultRetry'];
    if (mode === 'clipping') reportCommandBurst(f, 1, 29_700);
    else rollReportWindow(f);
    if (mode === 'unknown prefix') bridge.events.append({ method: 'bridge/eventGap', params: scope }, { gap: true });
    const { version, ref } = grant.structuredContent;
    const terminal = (await sdk.read({ ...scope, ...progressPosition(claim), reportCheck: { version, ref } })).structuredContent;
    assert.ok(terminal.notices.includes('gap'));
    assert.equal(terminal.notices.includes('eventTruncated'), mode === 'clipping');
    const manual = { ...scope, ...progressPosition(terminal), version, terminal: 'completed', operation: 'manual',
      mountId, attemptId: randomUUID(), retry: { attemptId, token } };
    assert.equal(terminal.resultRequest, mode === 'unknown prefix' ? 'unavailable' : 'occupied');
    const { retry, ...withoutReceipt } = manual;
    const expected = mode === 'unknown prefix' ? 'unverifiedTerminal' : 'alreadyClaimed';
    assert.equal((await sdk.report(withoutReceipt)).structuredContent.reason, expected);
    assert.equal((await sdk.report({ ...manual, mountId: randomUUID() })).structuredContent.reason, expected);
    assert.equal((await sdk.report({ ...manual, retry: { ...retry, token: 'a'.repeat(43) } })).structuredContent.reason, expected);
    if (mode !== 'unknown prefix') {
      const blocked = t.mock.method(bridge.pending, 'hasOutstanding', () => true);
      assert.equal((await sdk.report(manual)).structuredContent.reason, 'pendingInteraction');
      blocked.mock.restore();
    }
    const result = await sdk.report(manual);
    assert.equal(result.structuredContent.state, mode === 'unknown prefix' ? 'suppressed' : 'granted');
    assert.equal((await sdk.report({ ...manual, attemptId: randomUUID() })).structuredContent.reason, expected);
    assert.equal((await sdk.report(claim)).structuredContent.reason, 'alreadyClaimed');
  });
});

test('AR02 first running open keeps a read-only offer through bounded output pages', async t => {
  for (const [mode, count] of [['unread', 6], ['clipped', 6], ['evicted', 18]]) {
    await t.test(mode, async t => {
      const f = await reportFixture(t, undefined, undefined, undefined, setup => {
        if (mode === 'clipped') reportCommandBurst(setup, 1, 29_700);
        reportCommandBurst(setup, count, 16_000);
      });
      const { initial, arm, sdk, scope, connection, open } = f;
      const complete = () => {
        connection.threads.get(scope.threadId).turns = [{ id: scope.turnId, status: 'completed', items: [] }];
        connection.complete(scope.threadId, scope.turnId);
      };
      const first = initial.structuredContent;
      const reportCheck = { version: 1, ref: arm.ref };
      const next = async position => (await sdk.read({ ...scope, reportCheck, ...progressPosition(position) })).structuredContent;
      const register = (position, extra) => sdk.report({ ...arm, recover: true, ...progressPosition(position), ...extra });
      assert.equal(first.activeTurnVerified, true);
      assert.ok(first.notices.includes('eventMore'));
      assert.equal(first.notices.includes('gap'), mode !== 'unread');
      assert.equal(first.notices.includes('eventTruncated'), mode === 'clipped');
      assert.equal(first.reportPrefixVerified, undefined);
      assert.equal(first.autoReportRequested, undefined);
      assert.equal((await sdk.report(arm)).structuredContent.reason, 'notEligible');
      assert.equal((await register(first)).structuredContent.reason, 'notEligible');
      if (mode === 'evicted') {
        complete();
        assert.equal((await open()).structuredContent.report, undefined);
        assert.equal((await register(first)).structuredContent.state, 'suppressed');
      }
      let end = first, reads = 0;
      while (end.notices.includes('eventMore') && reads++ < 8) {
        end = await next(end);
        assert.equal(end.report, undefined);
        if (end.notices.includes('eventMore')) {
          assert.equal(end.reportPrefixVerified, undefined);
          assert.equal((await register(end)).structuredContent.state, 'suppressed');
        }
      }
      assert.ok(reads > 0 && reads <= 8);
      assert.equal(end.terminalUnconfirmed, undefined);
      assert.equal(end.reportPrefixVerified, mode !== 'unread' ? true : undefined);
      assert.equal((await register(end, { expectedAdmissionGeneration: 'later' })).structuredContent.error.code, 'scopeRejected');
      assert.equal((await register(end, { continuation: first.continuation })).structuredContent.error.code, 'scopeRejected');

      const pending = t.mock.method(f.bridge.pending, 'hasOutstanding', () => true);
      assert.equal((await register(end)).structuredContent.reason, 'pendingInteraction');
      pending.mock.restore();
      const armed = await register(end);
      assert.equal(armed.structuredContent.state, 'armed');
      assert.equal((await register(end, { mountId: randomUUID() })).structuredContent.reason, 'ownerBusy');
      const { lease } = armed._meta['codexBridge/reportLease'];
      const claim = position => sdk.report({ ...scope, ...reportCheck, ...progressPosition(position),
        mountId: arm.mountId, attemptId: randomUUID(), operation: 'claim', lease });
      if (mode !== 'evicted') complete();
      const terminal = await next(end);
      assert.equal(terminal.status, 'completed');
      assert.equal((await claim(terminal)).structuredContent.state, 'granted');
      assert.equal((await claim(terminal)).structuredContent.reason, 'alreadyClaimed');
      assert.equal((await next(terminal)).reportCheck.state, 'claimed');
      assert.deepEqual(connection.sent, []);
    });
  }
});

test('AR02 unread opening excludes real loss and rejects stale positions, pending requests and expired offers', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const mode of ['lost', 'pending', 'stale', 'expired']) await t.test(mode, async t => {
    const f = await reportFixture(t);
    const { bridge, sdk, scope, open, connection } = f;
    if (mode === 'lost') bridge.events.append({ method: 'bridge/eventGap', params: scope }, { gap: true });
    if (mode === 'pending') t.mock.method(bridge.pending, 'hasOutstanding', () => true);
    reportCommandBurst(f, 18, 16_000);
    const opening = await open();
    let page = opening.structuredContent;
    assert.ok(page.notices.includes('eventMore'));
    if (mode === 'lost' || mode === 'pending') {
      assert.equal(page.autoReportRequested, true);
      assert.equal(page.report, undefined);
      assert.equal(opening._meta?.['codexBridge/reportOffer'], undefined);
      return;
    }
    const offer = opening._meta['codexBridge/reportOffer'];
    for (let reads = 0; reads < 8 && page.notices.includes('eventMore'); reads++) {
      page = (await sdk.read({ ...scope, reportCheck: { version: 1, ref: offer.ref },
        ...progressPosition(page) })).structuredContent;
    }
    assert.equal(page.reportPrefixVerified, true);
    if (mode === 'stale') connection.emit('notification', { method: 'turn/plan/updated',
      params: { ...scope, plan: [{ step: 'New event', status: 'inProgress' }] } });
    else now += 86_400_000;
    const denied = await sdk.report({ ...scope, ...offer, ...progressPosition(page), operation: 'arm',
      recover: true, mountId: randomUUID() });
    assert.equal(denied.structuredContent.reason, mode === 'stale' ? 'verificationPending' : 'expired');
    assert.equal(denied._meta?.['codexBridge/reportLease'], undefined);
  });
});

test('AR02 a new event after the opening window read requires a newer signed position', async t => {
  const { bridge, sdk, scope, connection, open } = await reportFixture(t);
  const receive = bridge.receive.bind(bridge);
  const intercept = t.mock.method(bridge, 'receive', async args => {
    const page = await receive(args);
    assert.equal(page.hasMore, false);
    connection.emit('notification', { method: 'turn/plan/updated',
      params: { ...scope, plan: [{ step: 'Arrived during open', status: 'inProgress' }] } });
    return page;
  });
  const result = await open();
  intercept.mock.restore();
  const first = result.structuredContent;
  assert.deepEqual(first.notices, ['eventMore']);
  const offer = result._meta['codexBridge/reportOffer'];
  assert.equal(first.report.ref, offer.ref);
  const arm = { ...scope, ...offer, recover: true, operation: 'arm', mountId: randomUUID() };
  assert.equal((await sdk.report({ ...arm, ...progressPosition(first) })).structuredContent.reason, 'verificationPending');
  const latest = (await sdk.read({ ...scope, ...progressPosition(first) })).structuredContent;
  assert.deepEqual(latest.notices, []);
  assert.notEqual(latest.cursor, first.cursor);
  assert.equal((await sdk.report({ ...arm, ...progressPosition(latest) })).structuredContent.state, 'armed');
});

test('AR02 a clean original offer still reports after twelve complete large command outputs', async t => {
  const f = await reportFixture(t);
  const { initial, sdk, scope, arm, finish } = f;
  assert.deepEqual(initial.structuredContent.notices, []);
  reportCommandBurst(f, 12, 29_700);
  const active = (await sdk.read({ ...scope, ...progressPosition(initial.structuredContent) })).structuredContent;
  assert.deepEqual(active.notices, ['gap', 'eventTruncated']);
  assert.equal(active.reportPrefixVerified, true);
  const armed = await sdk.report({ ...arm, recover: true, ...progressPosition(active) });
  const claim = await finish(armed);
  assert.equal((await sdk.report(claim)).structuredContent.state, 'granted');
  assert.equal((await sdk.report(claim)).structuredContent.reason, 'alreadyClaimed');
});

test('v2 request intent distinguishes identical gaps without exposing an offer or registering', async t => {
  const f = await reportFixture(t);
  const { bridge, scope, sdk, open } = f;
  const manual = async (args = scope) => {
    const reply = await sdk.open(args);
    assert.equal(reply.structuredContent.autoReportRequested, undefined);
    assert.equal(reply.structuredContent.report, undefined);
    assert.equal(reply._meta?.['codexBridge/reportOffer'], undefined);
    return reply.structuredContent;
  };
  assert.deepEqual((await manual()).notices, []);
  rollReportWindow(f);
  const { epoch, threadId, turnId } = scope;
  assert.deepEqual((await manual({ epoch, threadId, turnId })).notices, ['gap']);
  const eligible = await open();
  assert.equal(eligible.structuredContent.autoReportRequested, undefined);
  assert.equal(eligible.structuredContent.reportPrefixVerified, true);
  assert.ok(eligible.structuredContent.report?.ref);
  assert.ok(eligible._meta?.['codexBridge/reportOffer']);
  bridge.events.append({ method: 'bridge/eventGap', params: scope }, { gap: true });
  const reference = await manual();
  const requested = await open();
  assert.deepEqual(reference.notices, ['gap']);
  assert.equal(requested.structuredContent.report, undefined);
  assert.equal(requested._meta?.['codexBridge/reportOffer'], undefined);
  assert.equal(requested.structuredContent.autoReportRequested, true);
  // Each read seals its own expiry.
  const { continuation, ...facts } = reference;
  const { continuation: renewed, ...actual } = requested.structuredContent;
  assert.ok(continuation && renewed);
  assert.deepEqual(actual, { ...facts, autoReportRequested: true });
  assert.deepEqual(JSON.parse(requested.content[0].text), requested.structuredContent);
  const read = await sdk.read({ ...scope, ...progressPosition(requested.structuredContent) });
  assert.equal(read.structuredContent.autoReportRequested, undefined);
  assert.equal(read.structuredContent.report, undefined);
  assert.deepEqual(f.connection.sent, []);
});

test('report prefix eviction has bound proof at open and first read without changing the terminal gate', async t => {
  const f = await reportFixture(t, { projectId: 'demo', taskKey: 'bound', bindingRevision: 1 });
  const { sdk, scope, open, arm, finish, binding, connection } = f;
  rollReportWindow(f);
  const first = await open();
  const candidate = first.structuredContent;
  assert.deepEqual(candidate.notices, ['gap']);
  assert.equal(candidate.reportPrefixVerified, true);
  assert.equal(candidate.activeTurnVerified, true);
  rollReportWindow(f);
  const read = async () => (await sdk.read({ ...scope, ...progressPosition(candidate) })).structuredContent;
  const refreshed = await read();
  assert.deepEqual(refreshed.notices, ['gap']);
  assert.equal(refreshed.reportPrefixVerified, true);
  binding.revision++;
  const withoutProof = await read();
  assert.equal(withoutProof.reportPrefixVerified, undefined);
  binding.revision--;
  assert.equal((await read()).reportPrefixVerified, true);
  const advanced = (await sdk.read({ ...scope, ...progressPosition(withoutProof) })).structuredContent;
  assert.equal(advanced.reportPrefixVerified, undefined);
  const armed = await sdk.report({ ...arm, ...first._meta['codexBridge/reportOffer'] });
  const claim = { ...await finish(armed), ref: candidate.report.ref };
  connection.threads.get(scope.threadId).status = { type: 'active' };
  assert.equal((await sdk.report(claim)).structuredContent.reason, 'unverifiedTerminal');
  assert.equal((await sdk.report(claim)).structuredContent.state, 'suppressed');
  assert.deepEqual(connection.sent, []);
});

test('progress verifies a retained current plan across a proven historical window gap', async t => {
  const f = await reportFixture(t);
  const { bridge, connection, scope, open, sdk } = f;
  rollReportWindow(f);
  const plan = [{ step: 'Inspect', status: 'completed' }, { step: 'Review', status: 'inProgress' }];
  connection.emit('notification', { method: 'turn/plan/updated', params: { ...scope, plan } });
  const first = (await open()).structuredContent;
  const retained = await bridge.receive({ epoch: scope.epoch, threadId: scope.threadId, waitMs: 0, detail: 'key' });
  assert.equal(retained.windowGap, true);
  assert.ok(retained.messages.some(entry => entry.sequence === first.stepSequence &&
    entry.message.method === 'turn/plan/updated'));
  assert.deepEqual(first.notices, ['gap']);
  assert.equal(first.reportPrefixVerified, true);
  assert.equal(first.activeTurnVerified, true);
  assert.equal(first.stepsRecovered, true);
  assert.equal(first.planStale, undefined);
  assert.deepEqual(first.plan, plan);

  const read = async () => (await sdk.read(scope)).structuredContent;
  const active = await read();
  assert.equal(active.stepsRecovered, true);
  assert.equal(active.reportPrefixVerified, undefined);
  assert.deepEqual(active.notices, ['gap']);
  const receive = bridge.receive.bind(bridge);
  const intercept = t.mock.method(bridge, 'receive', async (...args) => {
    const page = await receive(...args);
    connection.emit('notification', { method: 'turn/plan/updated',
      params: { ...scope, plan: [{ step: 'New stage', status: 'inProgress' }] } });
    return page;
  });
  const moving = await read();
  intercept.mock.restore();
  assert.ok(moving.notices.includes('eventMore'));
  assert.equal(moving.stepsRecovered, undefined);
  assert.equal(moving.planStale, true);
  bridge.events.append({ method: 'bridge/eventGap', params: scope }, { gap: true });
  rollReportWindow(f);
  connection.emit('notification', { method: 'turn/plan/updated', params: { ...scope, plan } });
  const unknown = await read();
  assert.equal(unknown.activeTurnVerified, true);
  assert.deepEqual(unknown.notices, ['gap']);
  assert.equal(unknown.stepsRecovered, undefined);
  assert.equal(unknown.planStale, true);
});

test('progress preserves a verified terminal plan count across a proven historical gap without granting a report', async t => {
  const f = await reportFixture(t);
  const { connection, scope, sdk } = f;
  rollReportWindow(f);
  const plan = [{ step: 'Inspect', status: 'completed' }, { step: 'Review', status: 'completed' }];
  connection.emit('notification', { method: 'turn/plan/updated', params: { ...scope, plan } });
  connection.emit('notification', { method: 'item/completed', params: { ...scope,
    item: { type: 'agentMessage', id: 'final', phase: 'final_answer', text: 'Evidence checked' } } });
  connection.complete(scope.threadId, scope.turnId);
  const done = (await sdk.read(scope)).structuredContent;
  assert.equal(done.status, 'completed');
  assert.equal(done.terminalUnconfirmed, undefined);
  assert.deepEqual(done.notices, ['gap']);
  assert.deepEqual(done.plan, plan);
  assert.equal(done.stepsRecovered, true);
  assert.equal(done.planStale, undefined);
  assert.equal(done.reportPrefixVerified, undefined);
  assert.equal(done.reportClaimed, undefined);
});

test('P2 maximum executor blocker survives signed reads and verified eviction only in the original Turn', async t => {
  const f = await reportFixture(t);
  const { bridge, connection, scope, sdk } = f;
  const steps = Array.from({ length: 16 }, (_, index) => String(index).padStart(2, '0') + '证'.repeat(178));
  const blockerReason = '等待'.repeat(40);
  const lines = steps.map((step, index) => index === 1 ? '[!] ' + step + ' | ' + blockerReason :
    (index === 0 ? '[x] ' : '[ ] ') + step);
  const report = (text, item = {}, bounds = {}) => connection.emit('notification', { method: 'item/completed',
    params: { ...scope, ...bounds, item: { type: 'agentMessage', phase: 'commentary', id: randomUUID(), text, ...item } } });
  const read = async (prior, bounds) => (await sdk.read({ ...scope, ...progressPosition(prior), ...bounds }));
  const text = ['CB_STEPS_V1', ...lines].join('\n') + '\n';
  const expected = { step: steps[1], status: 'inProgress', blocked: true, blockerReason };
  const opening = f.initial.structuredContent;
  report('CB_STEPS_V1\n[!] Check | private-test-secret');
  report(text, { phase: 'final_answer' });
  const rejected = (await read(opening)).structuredContent;
  assert.equal(rejected.reportedSteps, undefined);
  assert.doesNotMatch(JSON.stringify(rejected), /private-test-secret|REDACTED/);
  report(text);
  const first = (await read(rejected)).structuredContent;
  assert.equal(first.reportedSteps.length, 16);
  assert.deepEqual(first.reportedSteps[1], expected);
  assert.deepEqual(first.notices, []);
  assert.ok(first.cursor && first.continuation && first.continuation.length <= 16 * 1024);
  assert.deepEqual((await read(first)).structuredContent.reportedSteps, first.reportedSteps);
  assert.equal((await read(first, { turnId: 'other-turn' })).isError, true);
  rollReportWindow(f);
  const proven = (await sdk.read(scope)).structuredContent;
  assert.deepEqual(proven.notices, ['gap']);
  assert.equal(proven.stepsRecovered, true);
  assert.deepEqual(proven.reportedSteps, first.reportedSteps);
  report(text, { truncated: true });
  const stale = (await read(proven)).structuredContent;
  assert.equal(stale.planStale, true);
  assert.equal((await read(stale)).structuredContent.planStale, true);

  // A complete newer report supersedes the uncertainty, and has its own fresh sequence.
  report(text);
  const fresh = (await read(stale)).structuredContent;
  assert.equal(fresh.planStale, undefined);
  assert.ok(fresh.stepSequence > first.stepSequence);
  rollReportWindow(f);
  const recovered = (await sdk.read(scope)).structuredContent;
  assert.deepEqual(recovered.notices, ['gap']);
  // A known truncated item prevents independent prefix verification, even after eviction.
  assert.equal(recovered.stepsRecovered, undefined);
  assert.equal(recovered.planStale, true);

  report('CB_STEPS_V1\n' + steps.map(step => '[x] ' + step).join('\n'));
  report(text, {}, { turnId: 'other-turn' });
  const replacement = (await read(recovered)).structuredContent;
  assert.equal(replacement.reportedSteps.length, 16);
  assert.ok(replacement.reportedSteps.every(step => step.status === 'completed' && !step.blocked && !step.blockerReason));
  const plan = [];
  connection.emit('notification', { method: 'turn/plan/updated', params: { ...scope, plan } });
  report(text);
  const native = (await read(replacement)).structuredContent;
  assert.deepEqual(native.plan, []);
  assert.equal(native.reportedSteps, undefined);
  assert.equal(native.reportClaimed, undefined);
  assert.equal((await bridge.receive({ epoch: scope.epoch, threadId: scope.threadId, waitMs: 0, detail: 'key' }))
    .messages.some(entry => entry.message.params.item?.text === text && !entry.truncated), true);
});

test('report prefix eviction preserves one successful grant and an explicit gap stops even an earlier offer', async t => {
  for (const blocked of [true, false]) {
    const f = await reportFixture(t);
    const { sdk, arm, finish, check, bridge, scope: { threadId, turnId } } = f;
    if (blocked) bridge.events.append({ method: 'bridge/eventGap', params: { threadId, turnId } }, { gap: true });
    else rollReportWindow(f);
    const response = await sdk.report(arm);
    if (blocked) assert.equal(response.structuredContent.state, 'suppressed');
    else {
      const claim = await finish(response);
      assert.equal((await sdk.report(claim)).structuredContent.state, 'granted');
      assert.equal((await sdk.report(claim)).structuredContent.state, 'suppressed');
      assert.equal((await check()).state, 'claimed');
    }
  }
});

test('report qualifies complete Windows-sized command output at open, first read, after eviction and after the terminal event', async t => {
  for (const mode of ['visible', 'first read', 'evicted', 'after terminal', 'native truncation']) {
    const f = await reportFixture(t);
    const { sdk, scope, open, arm, finish, check, connection } = f;
    const { threadId, turnId } = scope;
    const command = {
      type: 'commandExecution', id: 'long-command', status: 'failed', exitCode: 7,
      aggregatedOutput: 'x'.repeat(29_700), ...(mode === 'native truncation' && { truncated: true })
    };
    const send = () => connection.emit('notification', { method: 'item/completed',
      params: { threadId, turnId, item: command } });
    if (mode !== 'after terminal' && mode !== 'first read') send();
    if (mode === 'evicted') rollReportWindow(f);
    const opening = (await open()).structuredContent;
    if (mode === 'native truncation') {
      assert.equal(opening.report, undefined, mode);
      assert.equal((await sdk.report(arm)).structuredContent.state, 'suppressed', mode);
      continue;
    }
    if (mode === 'first read') {
      send();
      const refreshed = (await sdk.read({ ...scope, ...progressPosition(opening) })).structuredContent;
      assert.equal(refreshed.reportPrefixVerified, true);
      assert.ok(refreshed.notices.includes('eventTruncated'));
    } else if (mode !== 'after terminal') assert.equal(opening.reportPrefixVerified, true, mode);
    if (mode === 'visible') assert.ok(opening.notices.includes('eventTruncated'));
    if (mode === 'evicted') assert.deepEqual(opening.notices, ['gap']);
    const armed = await sdk.report(arm);
    const claim = await finish(armed);
    if (mode === 'after terminal') {
      send();
      const end = (await sdk.read({ ...scope, ...progressPosition(claim) })).structuredContent;
      assert.ok(end.notices.includes('eventTruncated'));
      assert.equal(end.status, 'completed');
      Object.assign(claim, progressPosition(end));
    }
    assert.equal((await sdk.report(claim)).structuredContent.terminal, 'completed', mode);
    assert.equal((await check()).state, 'claimed');
  }
});

test('report keeps the original owner only when the native interaction resolves before the terminal', async t => {
  for (const resolved of [true, false]) {
    const f = await reportFixture(t);
    const { bridge, sdk, scope, arm, finish, check, connection } = f;
    const { threadId, turnId } = scope;
    const armed = await sdk.report(arm);
    connection.emit('request', nativeRequest('approval', threadId, turnId));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(bridge.pending.hasOutstanding(threadId), true);
    assert.equal((await sdk.read(scope)).structuredContent.waiting, 'approval');
    assert.equal((await check()).state, 'unverified');
    if (resolved) connection.emit('notification', { method: 'serverRequest/resolved', params: { threadId, requestId: 'approval' } });
    assert.equal(bridge.pending.hasOutstanding(threadId), !resolved);
    rollReportWindow(f);
    const claim = await finish(armed);
    assert.equal(bridge.pending.hasOutstanding(threadId), false);
    assert.equal((await sdk.report(claim)).structuredContent.state, resolved ? 'granted' : 'suppressed');
    assert.equal((await check()).state, resolved ? 'claimed' : 'unverified');
    assert.deepEqual(connection.sent, []);
  }
});

test('report prefix proof excludes evicted markers, truncation, unknowns and mixed Turn evidence', async t => {
  for (const method of ['bridge/eventGap', 'bridge/threadUncertain', 'error', 'future/delta', 'oversize', 'other', 'pending']) {
    const f = await reportFixture(t);
    const { bridge, scope: { threadId, turnId }, open, sdk, arm } = f;
    if (method !== 'pending') bridge.events.append({ method: ['other', 'oversize'].includes(method) ? 'item/agentMessage/delta' : method,
      params: { threadId, turnId: method === 'other' ? 'other' : turnId, itemId: 'x',
        delta: method === 'oversize' ? 'x'.repeat(150000) : 'x' } }, { gap: method === 'bridge/eventGap' });
    rollReportWindow(f);
    if (method === 'pending') t.mock.method(bridge.pending, 'hasOutstanding', () => true);
    const view = (await open()).structuredContent;
    assert.deepEqual(view.notices, ['gap']);
    assert.equal(view.reportPrefixVerified, undefined, method);
    assert.equal((await sdk.report(arm)).structuredContent.state, 'suppressed', method);
    assert.deepEqual(f.connection.sent, []);
  }
});

test('progress v2 gives one owner and one grant across servers, even with a replayed receipt and a failed command', async t => {
  const { bridge, connection, sdk, scope, arm, finish, open, check, startTurn } = await reportFixture(t);
  const other = await progressSdk(t, bridge);
  const second = await open();
  assert.notEqual(second.structuredContent.report.ref, arm.ref);
  assert.equal((await sdk.open(scope)).structuredContent.report, undefined);
  assert.equal((await check()).state, 'unverified');
  const alternate = { ...arm, mountId: randomUUID(), ...second._meta['codexBridge/reportOffer'] };
  const owners = await Promise.all([sdk.report(arm), other.report(alternate)]);
  assert.deepEqual(owners.map(r => r.structuredContent.state).sort(), ['armed', 'suppressed']);
  const winner = owners.find(r => r.structuredContent.state === 'armed');
  const { ref, mountId } = winner.structuredContent;
  await startTurn();
  assert.equal((await open()).structuredContent.report, undefined);
  connection.emit('notification', { method: 'item/completed', params: { threadId: scope.threadId, turnId: scope.turnId,
    item: { type: 'commandExecution', id: 'failed-command', status: 'failed', exitCode: 1 } } });
  const claim = { ...await finish(winner), ref, mountId };
  const reportCheck = { version: 1, ref };
  assert.equal((await sdk.read({ ...scope, reportCheck })).structuredContent.reportCheck.state, 'unverified');
  for (const change of [{ mountId: randomUUID() }, { lease: 'x'.repeat(43) }, { ref: randomUUID() },
    { epoch: 'old' }, { expectedAdmissionGeneration: 'changed' }, { expectedDeviceId: 'b'.repeat(64) }]) {
    assert.equal((await sdk.report({ ...claim, ...change })).structuredContent.error.code, 'scopeRejected');
  }
  const grants = await Promise.all([sdk.report(claim), other.report(claim)]);
  assert.deepEqual(grants.map(r => r.structuredContent.state).sort(), ['granted', 'suppressed']);
  const grant = grants.find(r => r.structuredContent.state === 'granted');
  assert.deepEqual(grant.structuredContent, { version: 1, state: 'granted', ref, mountId,
    attemptId: claim.attemptId, terminal: 'completed' });
  assert.deepEqual(JSON.parse(grant.content[0].text), grant.structuredContent);
  assert.equal((await sdk.report({ ...claim, attemptId: randomUUID() })).structuredContent.reason, 'alreadyClaimed');
  assert.equal((await other.report(arm)).structuredContent.reason, 'alreadyClaimed');
  assert.equal((await open()).structuredContent.report, undefined);
  assert.deepEqual((await other.read({ ...scope, reportCheck })).structuredContent.reportCheck,
    { ...reportCheck, state: 'claimed' });
  assert.equal((await sdk.read(scope)).structuredContent.reportCheck, undefined);
  assert.equal(connection.history.filter(x => x.method === 'turn/start').length, 1);
  assert.deepEqual(connection.history.filter(x => x.method === 'thread/turns/list' && x.p.limit === 1).map(x => x.p),
    [{ threadId: scope.threadId, limit: 1, sortDirection: 'desc' }]);
  assert.deepEqual(connection.sent, []);
});

for (const status of ['idle', 'active']) {
  test('report claim checks ' + status + ' Thread metadata even without a status notification', async t => {
    const { bridge, sdk, arm, connection, scope, finish, check } = await reportFixture(t);
    const { threadId, turnId, epoch } = scope;
    const claim = await finish(await sdk.report(arm));
    const thread = connection.threads.get(threadId);
    assert.equal(thread.status.type, 'idle');
    if (status === 'active') thread.status = { type: 'active', activeFlags: [] };
    const start = connection.history.length;
    const result = (await sdk.report(claim)).structuredContent;
    assert.deepEqual(connection.history.slice(start), [
      { method: 'thread/read', p: { threadId, includeTurns: false } },
      { method: 'thread/turns/list', p: { threadId, limit: 1, sortDirection: 'desc' } }
    ]);
    if (status === 'active') {
      assert.deepEqual(result, { version: 1, state: 'suppressed', reason: 'unverifiedTerminal' });
      const history = await bridge.query({ method: 'thread/turns/list', expectedEpoch: epoch, params: { threadId } });
      assert.equal(history.state, 'ok');
      assert.equal(history.result.data[0].id, turnId);
      assert.equal(history.result.data[0].status, 'completed');
    } else {
      assert.equal(result.state, 'granted');
    }
    assert.equal((await sdk.read(scope)).structuredContent.status, 'completed');
    thread.status = { type: 'idle' };
    for (const retry of [arm, claim, { ...claim, attemptId: randomUUID() }]) {
      assert.equal((await sdk.report(retry)).structuredContent.state, 'suppressed');
    }
    assert.equal((await check()).state, status === 'idle' ? 'claimed' : 'unverified');
    assert.ok(connection.history.slice(start).every(({ method }) =>
      ['thread/read', 'thread/turns/list', 'thread/items/list'].includes(method)));
    assert.deepEqual(connection.sent, []);
  });
}

test('report claim checks native history completeness at page and Turn boundaries', async t => {
  const method = 'thread/turns/list';
  // Use the generated validator for this RPC when available, including the summary view.
  const native = process.env.BRIDGE_R1_SCHEMA_DIR && await loadProtocol(process.env.BRIDGE_R1_SCHEMA_DIR);
  const api = native ? { ...protocol,
    fields: new Map(protocol.fields).set(method, native.fields.get(method)),
    params: (m, p) => (m === method ? native : protocol).params(m, p),
    result: (m, r) => (m === method ? native : protocol).result(m, r)
  } : protocol;
  for (const shape of ['complete', 'page', 'turn', 'nested', 'oversize', 'empty', 'different']) {
    await t.test(shape, async t => {
      const { connection, sdk, scope, arm, finish, check } = await reportFixture(t, undefined, api);
      const claim = await finish(await sdk.report(arm));
      const row = { id: shape === 'different' ? 'other' : scope.turnId, status: 'completed', items: [] };
      const page = { data: shape === 'empty' ? [] : [row], nextCursor: null };
      if (shape === 'page') page.truncated = true;
      if (shape === 'turn') row.truncated = true;
      if (shape === 'nested' || shape === 'oversize') {
        row.items.push({ type: 'agentMessage', id: 'note', phase: 'commentary',
          text: shape === 'oversize' ? 'a'.repeat(500000) : 'Note', ...(shape === 'nested' && { truncated: true }) });
      }
      const request = connection.request.bind(connection);
      connection.request = (m, params, ...args) => {
        const rpc = request(m, params, ...args);
        if (m === method) rpc.promise = rpc.promise.then(() => {
          let response;
          const reader = new JsonlReader(message => { response = message; });
          reader.push(JSON.stringify({ id: rpc.id, result: page }) + '\n');
          reader.end();
          return response;
        });
        return rpc;
      };
      // Check what survives validation, projection and serialization before claiming.
      const query = await sdk.query({ method, expectedEpoch: scope.epoch, expectedDeviceId: scope.expectedDeviceId,
        params: { threadId: scope.threadId, limit: 1, sortDirection: 'desc' } });
      const receipt = query.structuredContent;
      assert.equal(receipt.state, shape === 'oversize' ? 'partial' : 'ok');
      if (shape === 'oversize') assert.equal(receipt.truncated, true);
      else assert.deepEqual(receipt.result, page);
      const eligible = shape === 'complete' || shape === 'nested';
      const result = (await sdk.report(claim)).structuredContent;
      assert.equal(result.state, eligible ? 'granted' : 'suppressed');
      if (!eligible) assert.equal(result.reason, 'unverifiedTerminal');
      assert.equal((await sdk.report(claim)).structuredContent.reason, eligible ? 'alreadyClaimed' : 'notEligible');
      assert.equal((await check()).state, eligible ? 'claimed' : 'unverified');
      assert.equal((await sdk.read(scope)).structuredContent.status, 'completed');
      assert.equal(connection.history.filter(r => r.method === 'turn/start').length, 1);
      assert.deepEqual(connection.sent, []);
    });
  }
});

test('report offers and claims cannot detach or replace the original task or use an unresolved handoff', async t => {
  const task = { projectId: 'demo', taskKey: 'bound', bindingRevision: 1 };
  const { sdk, arm, open, finish, binding, handoffs, check } = await reportFixture(t, task);
  const { task: ignored, ...detached } = arm;
  for (const changed of [detached, { ...arm, task: { ...task, bindingRevision: 2 } }]) {
    assert.equal((await sdk.report(changed)).structuredContent.error.code, 'scopeRejected');
  }
  handoffs.read = async () => ({ state: 'found', needsReconciliation: true });
  assert.equal((await open()).structuredContent.report, undefined);
  handoffs.read = async () => ({ state: 'notFound' });
  const claim = await finish(await sdk.report(arm));
  binding.revision++;
  assert.equal((await sdk.report(claim)).structuredContent.error.code, 'scopeRejected');
  binding.revision--;
  assert.equal((await sdk.report(claim)).structuredContent.state, 'suppressed');
  assert.equal((await check()).state, 'unverified');
});

test('V34 successors, concurrent binding changes, and expired progress preserve exact native history', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const task = { projectId: 'demo', taskKey: 'original', bindingRevision: 1 };
  const f = await reportFixture(t, task);
  const { scope, connection, bridge, binding, handoffs } = f;
  let pauseLookup;
  const sdk = await progressSdk(t, bridge, undefined, async ({ taskKey }) => {
    await pauseLookup?.();
    return { state: 'found', binding: { ...binding, ...(taskKey === 'another-task' && { taskKey }) } };
  }, handoffs, true);
  const original = { id: scope.turnId, status: 'completed', items: [
    { id: 'original-result', type: 'agentMessage', text: 'Original verified result' }
  ] };
  const thread = connection.threads.get(scope.threadId);
  thread.turns = [original];
  connection.complete(scope.threadId, scope.turnId);
  const confirmed = (await sdk.read({ ...scope, verifyTaskBinding: true })).structuredContent;
  assert.equal(confirmed.status, 'completed');
  const next = await f.call('turn/start', { threadId: scope.threadId, input: turnInput });
  assert.equal(next.state, 'ok');
  const successor = next.result.turn.id;
  thread.turns = [original, { id: successor, status: 'inProgress', items: [] }];
  const current = { ...binding, revision: 2, lastTurnId: successor };
  Object.assign(binding, current);
  handoffs.read = async () => ({ state: 'blocked' }); // Old handoff revision is no longer current.

  const changed = { code: 'scopeRejected', message: 'Progress task binding changed' };
  const readOld = (fields = {}, paired = true) => sdk.read({ ...scope, verifyTaskBinding: true,
    ...(paired && progressPosition(confirmed)), ...fields });
  for (const [mode, row] of [
    ['bound to the admitted successor', {}],
    ['different Thread', { threadId: 'other-thread' }],
    ['different device', { deviceId: 'b'.repeat(64) }],
    ['different directory', { cwd: f.b }],
    ['different task', { taskKey: 'other-task' }],
    ['archived', { status: 'archived' }],
    ['revision changed without moving the Turn', { lastTurnId: scope.turnId }],
    ['unverified successor', { lastTurnId: 'unverified-turn' }],
    ['non-advancing revision', { revision: 1 }]
  ]) await t.test(mode, async () => {
    Object.assign(binding, current, row);
    const reply = await readOld();
    assert.equal(reply.isError, true);
    assert.deepEqual(reply.structuredContent, { state: 'error', error: changed });
  });
  Object.assign(binding, current);
  assert.deepEqual((await readOld({}, false)).structuredContent.error, changed);
  assert.deepEqual((await readOld({ task: { ...task, taskKey: 'another-task' } }, false)).structuredContent.error, changed);
  assert.deepEqual((await readOld({ task: { ...task, taskKey: 'another-task' } })).structuredContent.error, changed);
  assert.match((await readOld({ expectedDeviceId: 'b'.repeat(64) })).structuredContent.error.message, /device does not match/);
  assert.match((await readOld({ turnId: successor })).structuredContent.error.message, /Invalid progress continuation/);
  const invalid = confirmed.continuation.slice(0, -1) + (confirmed.continuation.endsWith('A') ? 'B' : 'A');
  assert.match((await readOld({ continuation: invalid })).structuredContent.error.message, /Invalid progress continuation/);
  for (let i = 0; i < 49; i++) {
    connection.emit('notification', { method: 'item/completed', params: { threadId: scope.threadId, turnId: successor,
      item: { type: 'agentMessage', id: 'successor-output-' + i, phase: 'commentary', text: 'New activity' } } });
  }
  const unread = (await sdk.read({ ...scope, ...progressPosition(confirmed) })).structuredContent;
  assert.equal(unread.terminalUnconfirmed, true);
  assert.ok(unread.notices.includes('eventMore'));
  assert.deepEqual((await readOld()).structuredContent, { state: 'error', error: changed });
  assert.deepEqual((await readOld({}, false)).structuredContent, { state: 'error', error: changed });
  // Native completion can precede reconciliation of a request. That blocks
  // notification eligibility without changing the identity of either Turn.
  connection.emit('request', nativeRequest('successor-approval', scope.threadId, successor));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bridge.pending.hasOutstanding(scope.threadId), true);
  thread.turns[1].status = 'completed';
  connection.complete(scope.threadId, successor);
  assert.equal(bridge.pending.hasOutstanding(scope.threadId), false);
  assert.deepEqual((await readOld()).structuredContent.error, changed);

  const startNext = async () => {
    const receipt = await f.call('turn/start', { threadId: scope.threadId, input: turnInput });
    assert.equal(receipt.state, 'ok');
    const row = { id: receipt.result.turn.id, status: 'inProgress', items: [] };
    thread.turns.push(row);
    Object.assign(binding, { revision: binding.revision + 1, lastTurnId: row.id });
    return row;
  };
  const finish = row => {
    row.status = 'completed';
    connection.complete(scope.threadId, row.id);
  };
  const running = await startNext();
  handoffs.read = async () => ({ state: 'notFound' });
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  pauseLookup = () => { entered.resolve(); return resume.promise; };
  const racingRead = readOld();
  await entered.promise;
  finish(running);
  finish(await startNext());
  pauseLookup = undefined;
  resume.resolve();
  assert.deepEqual((await racingRead).structuredContent, { state: 'error', error: changed });
  assert.deepEqual((await readOld()).structuredContent, { state: 'error', error: changed });

  // Move the original outside the retained event window and both progress history pages.
  for (let i = 3; i < 17; i++) finish(await startNext());
  rollReportWindow({ connection, scope: { ...scope, turnId: binding.lastTurnId } });
  assert.ok(bridge.events.read({ epoch: scope.epoch, threadId: scope.threadId, limit: 1 }).window.first > 1);
  const request = connection.request.bind(connection);
  const pages = [];
  connection.request = (method, params, ...rest) => {
    if (method !== 'thread/turns/list') return request(method, params, ...rest);
    const rows = thread.turns.toReversed();
    const offset = Number(params.cursor ?? 0);
    const end = offset + params.limit;
    pages.push(params);
    return { promise: Promise.resolve({ result: { data: rows.slice(offset, end),
      nextCursor: end < rows.length ? String(end) : null } }) };
  };
  now += 1_800_001;
  assert.match((await readOld()).structuredContent.error.message, /Progress continuation expired/);
  assert.equal(pages.length, 0);
  assert.deepEqual((await readOld({}, false)).structuredContent, { state: 'error', error: changed });
  assert.deepEqual(pages.map(({ limit, cursor }) => [limit, cursor]), [[8, undefined], [8, '8']]);
  const history = await sdk.query({ method: 'thread/items/list', expectedEpoch: scope.epoch, expectedDeviceId: scope.expectedDeviceId,
    params: { threadId: scope.threadId, turnId: scope.turnId, limit: 1 } });
  assert.equal(history.structuredContent.state, 'ok');
  assert.deepEqual(history.structuredContent.result.data.map(({ turnId, item }) => [turnId, item.id]), [[scope.turnId, 'original-result']]);
  assert.equal((await f.check()).state, 'unverified');
  assert.equal(connection.history.filter(row => row.method === 'turn/start').length, 18);
  assert.equal(connection.history.some(row => ['thread/resume', 'turn/steer', 'turn/interrupt'].includes(row.method)), false);
  assert.deepEqual(connection.sent, []);
});

test('executor inputs and separate confirmed text reach each native Turn verbatim', async t => {
  const { bridge, connection, start, a } = await fixture(t, { deviceId: 'a'.repeat(64) });
  const { client } = await progressSdk(t, bridge);
  const { tools } = await client.listTools();
  const field = tools.find(tool => tool.name === 'codex_turn_start').inputSchema.properties.params.properties.input;
  const block = /Executor instructions: "([^"]+)"/.exec(field.description)?.[1];
  const threads = [];
  for (let index = 0; index < 3; index++) threads.push(await start(a));
  const role = 'You are already on the target machine. Use permitted local tools directly. Unless explicitly authorized, do not dispatch through Bridge, start another Thread or delegate to agents. If local execution is unavailable, report it and stop.';
  assert.ok(block?.startsWith(role));
  assert.match(block, /Never call that Connector from here.*update_plan.*CB_STEPS_V1.*diagnose failures/);
  const original = '# Confirmed document\n\n保留这段原文。  \n';
  const assignments = ['Check one output and stop.', 'Check both outputs and repair the summary if needed. Only change summary.json, then stop.',
    'The user explicitly permits delegation of the named review. Check the deliverable and stop.'];
  const inputs = assignments.map((assignment, index) => [{ type: 'text', text: (index === 1 ? block : role) + '\n' + assignment },
    ...(index ? [{ type: 'text', text: original }] : [])]);
  const results = await Promise.all(threads.map((threadId, index) => client.callTool({ name: 'codex_turn_start', arguments: {
    expectedEpoch: bridge.epoch, expectedDeviceId: bridge.deviceId, requestKey: 'executor-input-' + index,
    params: { threadId, input: inputs[index] }
  } })));
  assert.ok(results.every(reply => reply.structuredContent?.state === 'ok'));
  const starts = connection.history.filter(({ method }) => method === 'turn/start');
  assert.equal(starts.length, inputs.length);
  assert.deepEqual(threads.map(threadId => starts.find(({ p }) => p.threadId === threadId)?.p.input), inputs);
});

test('one MCP connection keeps concurrent tasks, progress and report claims independent', async t => {
  const deviceId = 'a'.repeat(64);
  const { bridge, connection, start, call, a } = await fixture(t, { deviceId });
  const bindings = new Map();
  const registry = async ({ taskKey }) => ({ state: 'found', binding: bindings.get(taskKey) });
  const handoffs = { read: async () => ({ state: 'notFound' }), discover() {}, save() {}, progress() {} };
  const { open, read, report, query } = await progressSdk(t, bridge, undefined, registry, handoffs);
  const scopes = await Promise.all(['first', 'second'].map(async taskKey => {
    const threadId = await start(a);
    const { card } = await call('turn/start', { threadId, input: turnInput });
    const task = { projectId: 'fixture', taskKey, bindingRevision: 1 };
    bindings.set(taskKey, { ...task, revision: 1, deviceId, cwd: a, threadId, lastTurnId: card.scope.turnId });
    return { ...card.scope, task };
  }));
  const cards = await Promise.all(scopes.map(scope => open({ ...scope, autoReport: { version: 1 } })));
  const offers = cards.map(card => card._meta['codexBridge/reportOffer']);
  const reportChecks = cards.map(({ structuredContent: { report, reportTaskNumber } }) => ({ ...report, reportTaskNumber }));
  assert.notEqual(offers[0].ref, offers[1].ref);
  assert.notEqual(reportChecks[0].reportTaskNumber, reportChecks[1].reportTaskNumber);
  for (const [index, card] of cards.entries()) {
    assert.equal(card.structuredContent.activeTurnVerified, true);
    assert.deepEqual(card.structuredContent.task, scopes[index].task);
  }
  const arms = scopes.map((scope, index) => ({ ...scope, operation: 'arm', mountId: randomUUID(), ...offers[index] }));
  assert.equal((await report({ ...arms[0], ...offers[1] })).structuredContent.error.code, 'scopeRejected');
  const owners = await Promise.all(arms.map(arm => report(arm)));
  assert.deepEqual(owners.map(reply => reply.structuredContent.state), ['armed', 'armed']);
  const refresh = (index, prior) => read({ ...scopes[index], ...(prior && progressPosition(prior)) }).then(reply => reply.structuredContent);
  const complete = (index, exitCode) => {
    const { threadId, turnId } = scopes[index];
    const item = { type: 'commandExecution', id: 'same-item-id', status: exitCode ? 'failed' : 'completed', exitCode };
    connection.emit('notification', { method: 'item/completed', params: { threadId, turnId, item } });
    connection.threads.get(threadId).turns = [{ id: turnId, status: 'completed', items: [item] }];
    connection.complete(threadId, turnId);
  };
  const running = await Promise.all(scopes.map((_, index) => refresh(index, cards[index].structuredContent)));
  complete(1, 7);
  const middle = await Promise.all(running.map((prior, index) => refresh(index, prior)));
  assert.deepEqual(middle.map(view => view.status), ['inProgress', 'completed']);
  assert.deepEqual(middle.map(view => view.verification), [undefined, { exitCode: 7 }]);
  complete(0, 0);
  const done = await Promise.all([refresh(0, middle[0]), refresh(1)]);
  assert.deepEqual(done.map(view => view.status), ['completed', 'completed']);
  assert.deepEqual(done.map(view => view.verification), [{ exitCode: 0 }, { exitCode: 7 }]);
  assert.equal((await read({ ...scopes[0], ...progressPosition(done[1]) })).structuredContent.error.code, 'scopeRejected');
  const claims = owners.map((reply, index) => ({ ...scopes[index], version: 1, ref: offers[index].ref,
    mountId: arms[index].mountId, lease: reply._meta['codexBridge/reportLease'].lease,
    operation: 'claim', attemptId: randomUUID(), ...progressPosition(done[index]) }));
  assert.equal((await report({ ...claims[0], lease: claims[1].lease })).structuredContent.error.code, 'scopeRejected');
  const results = await Promise.all(claims.flatMap(claim => [report(claim), report({ ...claim, attemptId: randomUUID() })]));
  for (const [index, claim] of claims.entries()) {
    const pair = results.slice(index * 2, index * 2 + 2).map(reply => reply.structuredContent);
    const grant = pair.find(reply => reply.state === 'granted');
    assert.equal(grant?.ref, claim.ref);
    assert.equal(grant.terminal, 'completed');
    assert.deepEqual(pair.find(reply => reply !== grant), { version: 1, state: 'suppressed', reason: 'alreadyClaimed' });
    const { task } = scopes[1 - index];
    const checks = [[scopes[index], reportChecks[index], 'claimed'], [scopes[index], reportChecks[1 - index], 'unverified'],
      [{ ...scopes[index], task }, reportChecks[index], 'unverified']];
    for (const [scope, reportCheck, state] of checks) {
      assert.deepEqual((await read({ ...scope, reportCheck })).structuredContent.reportCheck, { ...reportCheck, state });
    }
  }
  assert.deepEqual(connection.history.filter(({ method }) => !queryMethods.includes(method)).map(({ method }) => method).sort(),
    ['thread/start', 'thread/start', 'turn/start', 'turn/start']);
  assert.deepEqual(connection.sent, []);
  const pending = t.mock.method(bridge.pending, 'hasOutstanding', threadId => threadId === scopes[0].threadId);
  const reportStates = async () => Promise.all(scopes.map(async (scope, index) =>
    (await read({ ...scope, reportCheck: reportChecks[index] })).structuredContent.reportCheck.state));
  assert.deepEqual(await reportStates(), ['unverified', 'claimed']);
  pending.mock.restore();
  const next = await call('turn/start', { threadId: scopes[0].threadId, input: turnInput });
  assert.notEqual(next.result.turn.id, scopes[0].turnId);
  assert.deepEqual(await reportStates(), ['unverified', 'claimed']);
  const { epoch: expectedEpoch, threadId, turnId } = scopes[0];
  const history = await query({ method: 'thread/items/list', expectedEpoch, expectedDeviceId: deviceId,
    params: { threadId, turnId, limit: 1 } });
  assert.equal(history.structuredContent.state, 'ok');
  assert.deepEqual(history.structuredContent.result.data.map(row => [row.turnId, row.item.exitCode]), [[turnId, 0]]);
});

test('combined progress card scopes two explicit Turns and keeps verification and offers separate', async t => {
  const deviceId = 'a'.repeat(64);
  const { bridge, connection, start, call, a } = await fixture(t, { deviceId });
  const bindings = new Map();
  const registry = async ({ taskKey }) => ({ state: 'found', binding: bindings.get(taskKey) });
  const handoffs = { read: async () => ({ state: 'notFound' }), discover() {}, save() {}, progress() {} };
  const { open, read, report } = await progressSdk(t, bridge, undefined, registry, handoffs, true);
  const scopes = await Promise.all(['primary', 'secondary'].map(async taskKey => {
    const threadId = await start(a);
    const { card } = await call('turn/start', { threadId, input: turnInput });
    const task = { projectId: 'fixture', taskKey, bindingRevision: 1 };
    bindings.set(taskKey, { ...task, deviceId, cwd: a, threadId, lastTurnId: card.scope.turnId, revision: 1 });
    return { ...card.scope, task, autoReport: { version: 1 } };
  }));
  const [first, second] = scopes;
  for (const additionalTurns of [[], [second, second], [first], [{ ...second, turnId: first.turnId }],
    [{ ...second, expectedDeviceId: 'b'.repeat(64) }], [{ ...second, expectedAdmissionGeneration: 'other' }],
    [{ ...second, epoch: 'other' }], [{ ...second, task: first.task }],
    [{ ...second, task: { ...second.task, bindingRevision: 2 }, autoReport: undefined }]]) {
    const rejected = await open({ ...first, additionalTurns });
    assert.equal(rejected.isError, true);
    assert.equal(rejected._meta?.['codexBridge/reportOffer'], undefined);
  }
  const opening = await open({ ...first, additionalTurns: [second] });
  const { additionalTurns: [secondary], ...primary } = opening.structuredContent;
  assert.deepEqual(JSON.parse(opening.content[0].text), opening.structuredContent);
  const offers = [opening._meta['codexBridge/reportOffer'], opening._meta['codexBridge/additionalReportOffer']];
  assert.notEqual(offers[0].ref, offers[1].ref);
  for (const [index, panel] of [primary, secondary].entries()) {
    assert.equal(panel.scope.turnId, scopes[index].turnId);
    assert.deepEqual(panel.task, scopes[index].task);
    assert.equal(panel.activeTurnVerified, true);
    assert.equal(panel.report.ref, offers[index].ref);
    assert.ok(!opening.content[0].text.includes(offers[index].offer));
  }
  const { autoReport, ...firstRead } = first;
  const { autoReport: secondReport, ...secondRead } = second;
  const verify = scope => read({ ...scope, verifyTaskBinding: true });
  const firstArm = { ...firstRead, operation: 'arm', ...offers[0], mountId: randomUUID() };
  assert.equal((await report({ ...firstArm, ...offers[1] })).structuredContent.error.code, 'scopeRejected');
  assert.equal((await verify(firstRead)).structuredContent.task.taskKey, 'primary');
  bindings.get('secondary').revision++;
  assert.equal((await verify(secondRead)).structuredContent.error.code, 'scopeRejected');
  assert.equal((await verify(firstRead)).structuredContent.status, 'inProgress');
  bindings.get('secondary').revision--;
  connection.threads.get(second.threadId).turns = [{ id: second.turnId, status: 'completed', items: [] }];
  connection.complete(second.threadId, second.turnId);
  const completed = await open({ ...first, additionalTurns: [second] });
  assert.equal(completed.structuredContent.activeTurnVerified, true);
  assert.equal(completed.structuredContent.additionalTurns[0].status, 'completed');
  assert.equal(completed.structuredContent.additionalTurns[0].report, undefined);
  assert.equal(completed._meta['codexBridge/additionalReportOffer'], undefined);
  assert.deepEqual((await open(first)).structuredContent.task, first.task);
  assert.equal(connection.history.filter(row => row.method === 'turn/start').length, 2);
  assert.deepEqual(connection.sent, []);
});

test('V36 progress opening keeps one to four named Turns in order with separate offers', async t => {
  const deviceId = 'a'.repeat(64);
  const { bridge, connection, start, call, a } = await fixture(t, { deviceId });
  const { client, open } = await progressSdk(t, bridge, undefined, undefined, undefined, true);
  const scopes = await Promise.all(['Review configuration', 'API / UI checks', 'Review cancellation', '核对进度'].map(async title => {
    const threadId = await start(a);
    const { card } = await call('turn/start', { threadId, input: turnInput });
    return { ...card.scope, title, autoReport: { version: 1 } };
  }));
  const [first, second, third, fourth] = scopes;
  const { tools } = await client.listTools();
  const card = tools.find(tool => tool.name === 'codex_progress_card');
  assert.equal(card._meta.ui.resourceUri, 'ui://codex-bridge/progress-v19.html');
  const accepts = new Ajv({ strict: false }).compile(card.inputSchema);
  const seenDisplayIds = new Set();
  for (let count = 1; count <= scopes.length; count++) {
    const args = { ...first, ...(count > 1 && { additionalTurns: scopes.slice(1, count) }) };
    assert.equal(accepts(args), true);
    const opening = await open(args);
    assert.equal(opening.isError, undefined);
    const { additionalTurns = [], ...primary } = opening.structuredContent;
    const rows = [primary, ...additionalTurns];
    assert.deepEqual(rows.map(row => row.scope.turnId), scopes.slice(0, count).map(scope => scope.turnId));
    assert.deepEqual(rows.map(row => row.title), scopes.slice(0, count).map(scope => scope.title));
    assert.equal(new Set(rows.map(row => row.reportTaskNumber)).size, count);
    const displayPanels = opening._meta['codexBridge/displayPanels'];
    assert.equal(new Set(displayPanels).size, count);
    assert.ok(displayPanels.every(id => !opening.content[0].text.includes(id)));
    for (const id of displayPanels) {
      assert.equal(seenDisplayIds.has(id), false);
      seenDisplayIds.add(id);
    }
    const offers = count <= 2 ? [opening._meta['codexBridge/reportOffer'], opening._meta['codexBridge/additionalReportOffer']]
      .slice(0, count) : opening._meta['codexBridge/reportOffers'];
    assert.deepEqual(offers.map(offer => offer.ref), rows.map(row => row.report.ref));
    assert.ok(offers.every(({ offer }) => !opening.content[0].text.includes(offer)));
    assert.deepEqual(JSON.parse(opening.content[0].text), opening.structuredContent);
  }
  for (const additionalTurns of [[], [second, third, fourth, fourth], [second, third, third],
    [second, third, { ...fourth, turnId: third.turnId }], [second, { ...third, epoch: 'other' }, fourth],
    [second, third, { ...fourth, expectedDeviceId: 'b'.repeat(64) }],
    [second, third, { ...fourth, expectedAdmissionGeneration: 'other' }]]) {
    const result = await open({ ...first, additionalTurns });
    assert.equal(result.isError, true);
    assert.equal(result._meta, undefined);
  }
  assert.equal(accepts({ ...first, additionalTurns: [second, third, fourth, fourth] }), false);
  for (const title of ['', '   ', 'a'.repeat(81), 'One\u202eTwo', '<b>Test</b>']) {
    const rejected = await open({ ...first, additionalTurns: [{ ...second, title }, third] });
    assert.equal(rejected.isError, true);
    assert.equal(rejected._meta, undefined);
  }
  const { title, ...nameless } = second;
  const mixed = await open({ ...first, additionalTurns: [nameless, { ...third, title: ' API / UI checks ' }] });
  assert.deepEqual(mixed.structuredContent.additionalTurns.map(row => row.title), [undefined, 'API / UI checks']);
  assert.equal(connection.history.filter(row => row.method === 'turn/start').length, 4);
  assert.deepEqual(connection.sent, []);
});

test('V36 progress opening budgets UTF-8 per Turn and the full dual-format reply', async t => {
  const deviceId = 'a'.repeat(64);
  let step = '核'.repeat(15_000);
  const bridge = { deviceId, progress({ epoch, threadId, turnId, expectedAdmissionGeneration }) {
    return { scope: { epoch, threadId, turnId }, deviceId, admissionGeneration: expectedAdmissionGeneration,
      state: 'ready', status: 'inProgress', plan: [{ step, status: 'inProgress' }] };
  } };
  const { open } = await progressSdk(t, bridge, undefined, undefined, undefined, true);
  const [first, ...additionalTurns] = [1, 2, 3, 4].map(index =>
    ({ epoch: 'e', threadId: 'thread-' + index, turnId: 'turn-' + index, expectedDeviceId: deviceId,
      expectedAdmissionGeneration: 'admission-' + index }));
  assert.equal((await open({ ...first, additionalTurns: additionalTurns.slice(0, 1) })).isError, undefined);
  const overGroup = await open({ ...first, additionalTurns });
  assert.equal(overGroup.isError, true);
  assert.equal(overGroup._meta, undefined);
  step = '核'.repeat(22_000);
  const overPanel = await open(first);
  assert.equal(overPanel.isError, true);
  assert.equal(overPanel.structuredContent.error.code, 'requestRejected');
  step = '核'.repeat(8_000);
  const small = await open({ ...first, additionalTurns });
  assert.equal(small.structuredContent.additionalTurns.length, 3);
  assert.ok(Buffer.byteLength(JSON.stringify(small)) < 256 * 1024);
});

test('terminal remount projects only a verified original claim without exposing a reference or lease', async t => {
  const task = { projectId: 'demo', taskKey: 'remount', bindingRevision: 1 };
  const { bridge, sdk, scope, arm, finish, binding, connection, handoffs } = await reportFixture(t, task);
  const other = await progressSdk(t, bridge, undefined, async () => ({ state: 'found', binding }), handoffs, true);
  const claim = await finish(await sdk.report(arm), 'interrupted');
  const unclaimed = await other.read({ ...scope, verifyTaskBinding: true });
  assert.deepEqual(unclaimed.structuredContent.task, task);
  assert.equal(unclaimed.structuredContent.reportClaimed, undefined);
  assert.equal((await sdk.report(claim)).structuredContent.state, 'granted');
  const checked = await other.read({ ...scope, verifyTaskBinding: true, ...progressPosition(unclaimed.structuredContent) });
  assert.equal(checked.structuredContent.reportClaimed, true);
  assert.equal(checked.structuredContent.status, 'interrupted');
  assert.equal(checked._meta?.['codexBridge/reportLease'], undefined);
  const opening = await sdk.open(scope);
  const attached = await sdk.read(scope);
  for (const reply of [opening, attached]) {
    assert.equal(reply.structuredContent.reportClaimed, true);
    assert.equal(reply.structuredContent.report, undefined);
    assert.equal(reply.structuredContent.reportCheck, undefined);
    assert.equal(reply._meta?.['codexBridge/reportLease'], undefined);
  }
  const { task: ignored, ...detached } = scope;
  assert.equal((await sdk.read(detached)).structuredContent.reportClaimed, undefined);
  assert.equal((await sdk.read({ ...scope, expectedAdmissionGeneration: 'other' })).isError, true);
  binding.revision++;
  assert.equal((await sdk.read(scope)).structuredContent.reportClaimed, undefined);
  assert.equal((await other.read({ ...scope, verifyTaskBinding: true })).structuredContent.error.code, 'scopeRejected');
  binding.revision--;
  connection.complete(scope.threadId, scope.turnId, 'failed');
  assert.equal((await sdk.read(scope)).structuredContent.reportClaimed, undefined);
  assert.equal(connection.sent.length, 0);
});

for (const status of ['failed', 'interrupted']) {
  test('report grants only the independently verified native ' + status + ' terminal', async t => {
    const { sdk, scope, arm, finish, check, connection } = await reportFixture(t);
    const { threadId, turnId } = scope;
    const armed = await sdk.report(arm);
    connection.emit('notification', { method: 'error', params: {
      threadId, turnId, willRetry: false, error: { message: 'Fixture native error' }
    } });
    assert.equal((await check()).state, 'unverified');
    const error = status === 'failed' ? { message: 'Fixture turn failure',
      codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } } : undefined;
    const claim = await finish(armed, status, error);
    assert.equal((await sdk.report(claim)).structuredContent.terminal, status);
    assert.equal((await sdk.report(claim)).structuredContent.reason, 'alreadyClaimed');
    assert.equal((await check()).state, 'claimed');
  });
}

for (const reason of ['conflict', 'pending', 'history', 'successor', 'partial', 'late event', 'wrong checkpoint', 'explicit gap']) {
  test('progress claim retires on ' + reason + ' without a second attempt', async t => {
    const { bridge, sdk, arm, connection, scope, finish, check, call } = await reportFixture(t);
    const { threadId, turnId } = scope;
    const armed = await sdk.report(arm);
    if (reason === 'explicit gap') bridge.events.append({ method: 'bridge/eventGap', params: { threadId, turnId } }, { gap: true });
    const claim = await finish(armed);
    if (reason === 'conflict') connection.complete(threadId, turnId, 'failed');
    if (reason === 'pending') t.mock.method(bridge.pending, 'hasOutstanding', () => true);
    if (reason === 'wrong checkpoint') claim.continuation = arm.offer;
    if (reason === 'history') connection.threads.get(threadId).turns[0].id = randomUUID();
    const query = bridge.query.bind(bridge);
    t.mock.method(bridge, 'query', async (args, options) => {
      const receipt = await query(args, options);
      if (args.method === 'thread/turns/list') {
        if (reason === 'partial') return { state: 'partial' };
        if (reason === 'late event') connection.complete(threadId, turnId);
        if (reason === 'successor') await call('turn/start', { threadId, input: turnInput });
      }
      return receipt;
    });
    const result = await sdk.report(claim);
    assert.equal(result.structuredContent.state, reason === 'wrong checkpoint' ? 'error' : 'suppressed');
    assert.equal((await sdk.report(claim)).structuredContent.state, 'suppressed');
    assert.equal((await check()).state, 'unverified');
    assert.deepEqual(connection.sent, []);
  });
}

test('progress automation rejects expired offers, incomplete scopes and mixed operations', async t => {
  const issuedAt = Date.now();
  let now = issuedAt;
  t.mock.method(Date, 'now', () => now);
  const { sdk, scope, arm } = await reportFixture(t);
  const expired = await reportFixture(t);
  for (const autoReport of [{ version: 2 }, { version: 1, command: 'test' }, true]) {
    assert.equal((await sdk.open({ ...scope, autoReport })).isError, true);
  }
  assert.equal((await sdk.open({ ...scope, expectedAdmissionGeneration: undefined, autoReport: { version: 1 } }))
    .structuredContent.error.code, 'scopeRejected');
  for (const invalid of [{ ...arm, lease: 'x'.repeat(43) }, { ...arm, attemptId: randomUUID() },
    { ...arm, operation: 'claim' }, { ...arm, status: 'completed' }, { ...arm, offer: 'x'.repeat(2049) }]) {
    assert.equal((await sdk.report(invalid)).isError, true);
  }
  assert.equal(Number(arm.offer.split('.')[0]), issuedAt + 86_400_000);
  now = issuedAt + 86_400_000 - 1;
  assert.equal((await sdk.report(arm)).structuredContent.state, 'armed');
  for (now of [issuedAt + 86_400_000, issuedAt + 86_400_001]) {
    assert.deepEqual((await expired.sdk.report(expired.arm)).structuredContent,
      { version: 1, state: 'suppressed', reason: 'expired' });
    assert.equal((await expired.check()).state, 'unverified');
  }
});

test('the report lease budget bounds only automation, and expiring owners never rearm from their receipts', async t => {
  const issuedAt = Date.now();
  let now = issuedAt;
  t.mock.method(Date, 'now', () => now);
  const { bridge, start, call, a } = await fixture(t, { deviceId: 'a'.repeat(64), rpcLedgerOptions: { capacity: 300 } });
  const sdk = await progressSdk(t, bridge);
  const register = async () => {
    const threadId = await start(a);
    const dispatch = () => call('turn/start', { threadId, input: turnInput }, threadId);
    const { card: { scope } } = await dispatch();
    const opening = await sdk.open({ ...scope, autoReport: { version: 1 } });
    const arm = { ...scope, operation: 'arm', mountId: randomUUID(), ...opening._meta['codexBridge/reportOffer'] };
    const reply = await sdk.report(arm);
    return { scope, arm, dispatch, result: reply.structuredContent, lease: reply._meta?.['codexBridge/reportLease']?.lease };
  };
  const first = await register();
  assert.equal(first.result.state, 'armed');
  assert.deepEqual((await first.dispatch()).card.scope, first.scope);
  for (let i = 1; i < 128; i++) assert.equal((await register()).result.state, 'armed');
  const over = await register();
  assert.deepEqual(over.result, { version: 1, state: 'suppressed', reason: 'unavailable' });
  assert.equal(over.lease, undefined);
  assert.equal((await sdk.read(over.scope)).structuredContent.activeTurnVerified, true);
  now = issuedAt + 86_400_000 - 1;
  assert.equal((await sdk.report(over.arm)).structuredContent.reason, 'unavailable');
  now++;
  assert.equal((await sdk.report(over.arm)).structuredContent.reason, 'expired');
  assert.equal((await register()).result.state, 'armed');
  const retired = (await sdk.open({ ...first.scope, autoReport: { version: 1 } })).structuredContent;
  assert.equal(retired.report, undefined);
  assert.equal(retired.activeTurnVerified, true);
  assert.equal((await sdk.report(first.arm)).structuredContent.reason, 'notEligible');
  const { offer, ...owner } = first.arm;
  assert.equal((await sdk.report({ ...owner, operation: 'claim', lease: first.lease, attemptId: randomUUID(),
    ...progressPosition(retired) })).structuredContent.reason, 'notEligible');
  const unopenedLease = await sdk.open({ ...over.scope, autoReport: { version: 1 } });
  assert.equal(unopenedLease.structuredContent.activeTurnVerified, true);
  assert.notEqual(unopenedLease.structuredContent.report.ref, over.arm.ref);
  const fresh = { ...over.arm, ...unopenedLease._meta['codexBridge/reportOffer'], mountId: randomUUID() };
  assert.equal((await sdk.report(fresh)).structuredContent.state, 'armed');
  assert.equal((await sdk.report(fresh)).structuredContent.reason, 'alreadyArmed');
});

test('CUI02 progress pairs interleaved items across pages and empty refreshes', async t => {
  const deviceId = 'a'.repeat(64);
  const { bridge, connection, a, start, call } = await fixture(t, { deviceId });
  const threadId = await start(a);
  const receipt = await call('turn/start', { threadId, input: turnInput });
  const scope = receipt.card.scope;
  const { read } = await progressSdk(t, bridge);
  let snapshot;
  const refresh = async () => {
    snapshot = (await read({ ...scope, ...(snapshot && progressPosition(snapshot)) })).structuredContent;
    assert.equal(snapshot.status, 'inProgress');
    assert.equal(snapshot.activeTurnVerified, true);
    return snapshot.activity;
  };
  const emit = (phase, id, extra = {}, turnId = scope.turnId) => connection.emit('notification', {
    method: 'item/' + phase, params: { threadId, turnId,
      item: { id, type: 'commandExecution', status: phase === 'started' ? 'inProgress' : 'completed', ...extra } }
  });
  assert.equal(await refresh(), null);
  const windows = [];
  const receive = bridge.receive.bind(bridge);
  t.mock.method(bridge, 'receive', async args => {
    windows.push(args);
    return receive(args);
  });
  emit('started', 'command-A');
  const first = await refresh();
  assert.equal(first.state, 'current');
  assert.ok(Number.isSafeInteger(first.sequence));
  windows.length = 0;
  emit('started', 'command-B');
  emit('completed', 'command-A', { exitCode: 99 }, 'different-turn');
  for (let i = 0; i < 14; i++) emit('completed', 'other-' + i);
  emit('completed', 'command-B', { exitCode: 0, aggregatedOutput: 'fixture-command-output' });
  const ongoing = await refresh();
  assert.deepEqual(windows.map(({ limit, waitMs }) => [limit, waitMs]), [[16, 0], [16, 0]]);
  assert.deepEqual(ongoing, { kind: 'commandExecution', phase: 'started', sequence: first.sequence, state: 'current' });
  assert.deepEqual(snapshot.verification, { exitCode: 0 });
  assert.doesNotMatch(JSON.stringify(snapshot), /command-A|command-B|fixture-command-output|testCount/);
  const continued = JSON.parse(Buffer.from(snapshot.continuation.split('.')[0], 'base64url'));
  assert.doesNotMatch(JSON.stringify(continued.history.activity), /command-A|command-B|fixture-command-output/);
  assert.deepEqual(await refresh(), ongoing, 'an empty read retains the unmatched start');

  emit('completed', 'command-A');
  const ended = await refresh();
  assert.equal(ended.state, 'observed');
  assert.equal(ended.phase, 'finished');
  assert.ok(ended.sequence > ongoing.sequence);
  assert.deepEqual(await refresh(), ended, 'an empty read retains the latest completed observation');

  emit('started', 'still-open-at-terminal');
  connection.emit('notification', { method: 'turn/completed', params: { threadId,
    turn: { id: scope.turnId, status: 'completed', durationMs: 420 } } });
  const terminal = (await read({ ...scope, ...progressPosition(snapshot) })).structuredContent;
  assert.equal(terminal.status, 'completed');
  assert.equal(terminal.durationMs, 420);
  assert.equal(terminal.activeTurnVerified, undefined);
  assert.deepEqual(terminal.activity, { kind: 'commandExecution', phase: 'started', sequence: ended.sequence + 1, state: 'observed' });
  assert.equal(connection.history.filter(entry => entry.method === 'turn/start').length, 1);
  assert.deepEqual(connection.sent, []);
});

test('CUI02 progress downgrades unapplied or incomplete activity evidence without losing Turn state', async t => {
  for (const reason of ['unread suffix', 'window gap', 'truncation', 'activity limit', 'uncorrelatable identity']) {
    await t.test(reason, async t => {
      const { bridge, connection, a, start, call } = await fixture(t);
      const threadId = await start(a);
      const receipt = await call('turn/start', { threadId, input: turnInput });
      const { scope } = receipt.card;
      const { read } = await progressSdk(t, bridge);
      const emit = (phase, id, properties = {}) => connection.emit('notification', {
        method: 'item/' + phase, params: { threadId, turnId: scope.turnId,
          item: { id, type: 'commandExecution', status: phase === 'started' ? 'inProgress' : 'completed', ...properties } }
      });
      emit('started', 'first-command');
      const initial = (await read(scope)).structuredContent;
      assert.equal(initial.activity.state, 'current');

      if (reason === 'unread suffix') {
        for (let i = 0; i < 48; i++) emit('completed', 'other-' + i);
        emit('completed', 'first-command');
      } else if (reason === 'window gap') {
        bridge.events.maxEvents = 1;
        for (let i = 0; i < 2; i++) emit('completed', 'other-' + i);
      } else if (reason === 'truncation') {
        emit('completed', 'first-command', { aggregatedOutput: 'x'.repeat(28_000) });
      } else if (reason === 'activity limit') {
        for (let i = 0; i < 8; i++) emit('started', 'extra-' + i);
      } else {
        emit('completed', 'private-test-secret');
      }

      const next = (await read({ ...scope, ...progressPosition(initial) })).structuredContent;
      assert.equal(next.status, 'inProgress');
      assert.equal(next.activity.state, 'observed');
      assert.ok(next.continuation.length <= 16 * 1024);
      if (reason === 'unread suffix') assert.ok(next.notices.includes('eventMore'));
      if (reason === 'window gap') assert.ok(next.notices.includes('gap'));
      if (reason === 'truncation') assert.ok(next.notices.includes('eventTruncated'));
      const continued = (await read({ ...scope, ...progressPosition(next) })).structuredContent;
      assert.equal(continued.activity.state, 'observed');
      if (reason === 'unread suffix') {
        assert.equal(continued.activity.phase, 'finished');
        assert.ok(!continued.notices.includes('eventMore'));
        emit('started', 'verified-after-drain');
        const resumed = (await read({ ...scope, ...progressPosition(continued) })).structuredContent;
        assert.equal(resumed.activity.state, 'current');
        assert.ok(resumed.activity.sequence > continued.activity.sequence);
      }
      assert.equal(connection.history.filter(entry => entry.method === 'turn/start').length, 1);
    });
  }
});

test('CUI02-R02 progress downgrades an item that completes after its event window is read', async t => {
  const { bridge, connection, a, start, call } = await fixture(t, { deviceId: 'a'.repeat(64) });
  const threadId = await start(a);
  const { card: { scope } } = await call('turn/start', { threadId, input: turnInput });
  const { read } = await progressSdk(t, bridge);
  const item = { id: 'late-command', type: 'commandExecution' };
  connection.emit('notification', { method: 'item/started', params: { threadId, turnId: scope.turnId,
    item: { ...item, status: 'inProgress' } } });
  const positions = [];
  const receive = bridge.events.receive.bind(bridge.events);
  t.mock.method(bridge.events, 'receive', async args => {
    const page = await receive(args);
    positions.push([args.limit, args.maxBytes, args.waitMs]);
    if (positions.length === 1) connection.emit('notification', { method: 'item/completed',
      params: { threadId, turnId: scope.turnId, item: { ...item, status: 'completed', exitCode: 0 } } });
    return page;
  });

  const first = (await read(scope)).structuredContent;
  assert.equal(first.state, 'ready');
  assert.equal(first.status, 'inProgress');
  assert.equal(first.activeTurnVerified, true);
  assert.equal(first.activity.state, 'observed');
  assert.equal(first.activity.phase, 'started');
  assert.ok(first.notices.includes('eventMore'));
  assert.deepEqual(positions, [[16, 24 * 1024, 0]]);
  const refreshed = (await read({ ...scope, ...progressPosition(first) })).structuredContent;
  assert.equal(refreshed.activity.state, 'observed');
  assert.equal(refreshed.activity.phase, 'finished');
  assert.ok(refreshed.activity.sequence > first.activity.sequence);
  assert.deepEqual(refreshed.verification, { exitCode: 0 });
  assert.equal(refreshed.status, 'inProgress');
  assert.equal(refreshed.activeTurnVerified, true);
  assert.ok(!refreshed.notices.includes('eventMore'));
  assert.deepEqual(positions, [[16, 24 * 1024, 0], [16, 24 * 1024, 0]]);
  assert.deepEqual(connection.history.filter(({ method }) => method === 'turn/start').length, 1);
  assert.deepEqual(connection.sent, []);
});

test('CUI02-R03 progress keeps the latest observed item when an older current item loses verification', async t => {
  const { bridge, connection, a, start, call } = await fixture(t, { deviceId: 'a'.repeat(64) });
  const threadId = await start(a);
  const { card: { scope } } = await call('turn/start', { threadId, input: turnInput });
  const { read } = await progressSdk(t, bridge);
  const emit = (phase, id) => connection.emit('notification', { method: 'item/' + phase,
    params: { threadId, turnId: scope.turnId, item: {
      id, type: 'commandExecution', status: phase === 'started' ? 'inProgress' : 'completed'
    } } });

  const positions = [];
  let newerFinish;
  const receive = bridge.events.receive.bind(bridge.events);
  t.mock.method(bridge.events, 'receive', async args => {
    const page = await receive(args);
    positions.push([args.limit, args.maxBytes, args.waitMs]);
    if (positions.length === 1) {
      newerFinish = page.messages.find(({ message }) =>
        message.method === 'item/completed' && message.params.item.id === 'newer-command').sequence;
    }
    if (positions.length === 2) {
      assert.equal(page.messages.length, 0);
      emit('completed', 'older-command');
    }
    return page;
  });
  emit('started', 'older-command');
  emit('started', 'newer-command');
  emit('completed', 'newer-command');

  const initial = (await read(scope)).structuredContent;
  assert.equal(initial.activity.state, 'current');
  assert.equal(initial.activity.phase, 'started');
  assert.ok(initial.activity.sequence < newerFinish);
  const raced = (await read({ ...scope, ...progressPosition(initial) })).structuredContent;
  assert.equal(raced.status, 'inProgress');
  assert.equal(raced.activeTurnVerified, true);
  assert.ok(raced.notices.includes('eventMore'));
  assert.deepEqual(raced.activity, { kind: 'commandExecution', phase: 'finished', sequence: newerFinish, state: 'observed' });
  assert.equal(Object.hasOwn(raced, 'lastObservedActivity'), false);

  const refreshed = (await read({ ...scope, ...progressPosition(raced) })).structuredContent;
  assert.equal(refreshed.activity.state, 'observed');
  assert.equal(refreshed.activity.phase, 'finished');
  assert.ok(refreshed.activity.sequence > newerFinish);
  assert.ok(!refreshed.notices.includes('eventMore'));
  assert.deepEqual(positions, [[16, 24 * 1024, 0], [16, 24 * 1024, 0], [16, 24 * 1024, 0]]);
  assert.equal(connection.history.filter(({ method }) => method === 'turn/start').length, 1);
  assert.deepEqual(connection.sent, []);
});

test('CUI02 progress rechecks current activity when completion follows the last event read', async t => {
  const { bridge, connection, a, start, call } = await fixture(t, { deviceId: 'a'.repeat(64) });
  const threadId = await start(a);
  const { card: { scope } } = await call('turn/start', { threadId, input: turnInput });
  const { read } = await progressSdk(t, bridge);
  connection.emit('notification', { method: 'item/started', params: { threadId, turnId: scope.turnId,
    item: { id: 'late-command', type: 'commandExecution', status: 'inProgress' } } });
  const receive = bridge.receive.bind(bridge);
  const pending = bridge.pending.list.bind(bridge.pending);
  t.mock.method(bridge, 'receive', async args => {
    const page = await receive(args);
    t.mock.method(bridge.pending, 'list', id => {
      queueMicrotask(() => connection.emit('notification', { method: 'turn/completed', params: { threadId,
        turn: { id: scope.turnId, status: 'completed', durationMs: 420 } } }));
      return pending(id);
    });
    return page;
  });
  const lastRunningRead = (await read(scope)).structuredContent;
  assert.equal(lastRunningRead.activity.state, 'observed');
  assert.equal(lastRunningRead.activeTurnVerified, undefined);
  assert.equal(lastRunningRead.state, 'unverified');
  assert.equal(lastRunningRead.status, 'unknown');
  assert.equal(lastRunningRead.waiting, undefined);
  assert.equal(lastRunningRead.elapsedMsAtRead, undefined);
  assert.equal(lastRunningRead.durationMs, undefined);
  assert.ok(lastRunningRead.notices.includes('eventMore'));
  assert.ok(lastRunningRead.cursor && lastRunningRead.continuation);

  t.mock.restoreAll();
  const completed = (await read({ ...scope, ...progressPosition(lastRunningRead) })).structuredContent;
  assert.equal(completed.status, 'completed');
  assert.equal(completed.durationMs, 420);
  assert.equal(completed.activity.state, 'observed');
  assert.equal(connection.history.filter(entry => entry.method === 'turn/start').length, 1);
  assert.deepEqual(connection.sent, []);
});

test('progress SDK carries only whole sanitized executor snapshots until any native plan', async t => {
  const nativeProtocol = { ...protocol, events: [...protocol.events, 'turn/plan/updated'],
    notification: m => protocol.notification(m) || m === 'turn/plan/updated' };
  const { bridge, connection, a, start, call } = await fixture(t, { nativeProtocol });
  const threadId = await start(a);
  const { card: { scope } } = await call('turn/start', { threadId, input: turnInput });
  const { open, read } = await progressSdk(t, bridge);
  const baseline = connection.history.length;
  const send = (item, method = 'item/completed', turnId = scope.turnId) =>
    connection.emit('notification', { method, params: { threadId, turnId, item } });
  const report = text => ({ type: 'agentMessage', phase: 'commentary', id: 'note', text });
  const text = 'CB_STEPS_V1\n[>] 读取已核对的订单和汇总\n[ ] 生成抬头为「松林书店」的对账单\n[ ] 核验对账单内容和文件改动范围';
  const item = report(text);
  send(item, 'item/started');
  send(item, 'item/completed', 'other');
  send({ ...item, phase: 'final_answer' });
  send({ type: 'userMessage', content: [{ type: 'text', text }] });
  send({ type: 'commandExecution', aggregatedOutput: text, status: 'completed' });
  send(report('CB_STEPS_V1\n[>] private-test-secret'));
  send(item);
  const page = await bridge.receive({ epoch: scope.epoch, threadId, waitMs: 0, detail: 'key' });
  assert.deepEqual(page.messages.at(-1).message.params.item, item);
  assert.equal(page.messages.at(-2).message.params.item.text, 'CB_STEPS_V1\n[>] [REDACTED]');
  const first = (await open(scope)).structuredContent;
  assert.equal(first.plan, undefined);
  assert.deepEqual(first.reportedSteps, [{ step: '读取已核对的订单和汇总', status: 'inProgress' },
    { step: '生成抬头为「松林书店」的对账单', status: 'pending' }, { step: '核验对账单内容和文件改动范围', status: 'pending' }]);
  const next = async prior => (await read({ ...scope, ...progressPosition(prior) })).structuredContent;
  const same = await next(first);
  assert.deepEqual(same.reportedSteps, first.reportedSteps);
  assert.equal((await read({ ...scope, turnId: 'successor', ...progressPosition(first) })).isError, true);
  send(report('CB_STEPS_V1\n[>] private-test-secret'));
  const filtered = await next(same);
  assert.deepEqual(filtered.reportedSteps, first.reportedSteps);
  assert.doesNotMatch(JSON.stringify(filtered), /private-test-secret|REDACTED/);
  send(report('CB_STEPS_V1\n[x] Run tests'));
  let prior = await next(filtered);
  assert.deepEqual(prior.reportedSteps, [{ step: 'Run tests', status: 'completed' }]);
  assert.equal(prior.status, 'inProgress');
  for (const plan of [Array(17).fill({ step: 'Native', status: 'pending' }), []]) {
    connection.emit('notification', { method: 'turn/plan/updated', params: { threadId, turnId: scope.turnId, plan } });
    send(item);
    prior = await next(prior);
    assert.deepEqual(prior.plan, plan.slice(0, 16));
    assert.equal(prior.reportedSteps, undefined);
    send(item);
    prior = await next(prior);
    assert.equal(prior.reportedSteps, undefined);
  }
  assert.equal(connection.history.length, baseline);
});

async function stepFeed(t) {
  const nativeProtocol = { ...protocol, events: [...protocol.events, 'turn/plan/updated'],
    notification: m => protocol.notification(m) || m === 'turn/plan/updated' };
  const { bridge, connection, a, start, call } = await fixture(t, { nativeProtocol });
  const threadId = await start(a);
  const begin = async () => (await call('turn/start', { threadId, input: turnInput })).card.scope;
  const scope = await begin();
  const { open, read } = await progressSdk(t, bridge);
  const emit = (method, params) => connection.emit('notification', { method, params: { ...scope, ...params } });
  return {
    fill(n) { for (let i = 0; i < n; i++) emit('turn/diff/updated'); },
    plan(step) { emit('turn/plan/updated', { plan: step ? [{ step, status: 'inProgress' }] : [] }); },
    report(name) { emit('item/completed', { item: { type: 'agentMessage', id: 'note', phase: 'commentary',
      text: 'CB_STEPS_V1\n[>] ' + name } }); },
    first: async () => (await open(scope)).structuredContent,
    async next(prior, target = scope) {
      assert.ok(prior.cursor && prior.continuation);
      return (await read({ ...target, ...progressPosition(prior) })).structuredContent;
    },
    async successor() { connection.complete(threadId, scope.turnId); Object.assign(scope, await begin()); }
  };
}

for (const kind of ['plan', 'report', 'clear']) test('progress SDK never previews unread steps: ' + kind, async t => {
  const feed = await stepFeed(t);
  const send = kind === 'report' ? feed.report : feed.plan;
  feed.fill(48);
  send('A');
  feed.fill(48);
  send(kind === 'clear' ? '' : 'B');
  const first = await feed.first();
  const second = await feed.next(first);
  const third = await feed.next(second);
  const steps = view => (view.plan ?? view.reportedSteps)?.map(s => s.step);
  assert.deepEqual([first, second, third].map(steps), [undefined, ['A'], kind === 'clear' ? [] : ['B']]);
  for (const page of [first, second]) {
    assert.deepEqual(page.notices, ['eventMore']);
    assert.equal(page.planStale, true);
  }
  assert.equal(first.stepSequence, undefined);
  assert.ok(second.stepSequence > 0 && third.stepSequence > second.stepSequence);
  assert.equal(third.planStale, undefined);
  const idle = await feed.next(third);
  assert.equal(idle.stepSequence, third.stepSequence);
  assert.deepEqual(steps(idle), steps(third));
});

for (const mode of ['first', 'prior report', 'paged', 'evicted']) test('progress SDK truncated native plan: ' + mode, async t => {
  const feed = await stepFeed(t);
  if (mode === 'prior report') feed.report('Earlier');
  const before = await feed.first();
  if (mode === 'prior report') assert.equal(before.reportedSteps[0].step, 'Earlier');
  feed.plan('oversized'.repeat(4000));
  if (mode === 'paged') feed.fill(48);
  if (mode === 'evicted') feed.fill(300);
  feed.report('Fallback');
  let page = await feed.next(before);
  assert.ok(page.notices.includes('gap'));
  assert.equal(page.planTruncated, true);
  assert.equal(page.reportedSteps, undefined);
  if (mode !== 'evicted') assert.ok(page.notices.includes('eventTruncated'));
  if (mode === 'paged') assert.ok(page.notices.includes('eventMore'));
  for (let i = 0; i < 6 && page.notices.includes('eventMore'); i++) page = await feed.next(page);
  assert.ok(!page.notices.includes('eventMore'));
  const idle = await feed.next(page);
  for (const result of [page, idle]) {
    assert.equal(result.reportedSteps, undefined);
    assert.equal(result.plan, undefined);
    assert.equal(result.planTruncated, true);
    assert.equal(result.planStale, true);
    assert.doesNotMatch(JSON.stringify(result), /oversized/);
  }
  feed.plan(mode === 'first' ? '' : 'Recovered');
  feed.report('Ignored');
  const fresh = await feed.next(idle);
  assert.deepEqual(fresh.plan.map(s => s.step), mode === 'first' ? [] : ['Recovered']);
  assert.equal(fresh.planStale, undefined);
  assert.equal(fresh.planTruncated, undefined);
  assert.equal(fresh.reportedSteps, undefined);
});

for (const mode of ['truncated', 'earlier report', 'empty', 'clear earlier plan', 'complete', 'lost replacement', 'no native']) {
  test('progress SDK preserves report eligibility after eviction and a successor: ' + mode, async t => {
    const feed = await stepFeed(t);
    if (mode === 'earlier report') feed.report('Earlier');
    const earlierPlan = mode === 'clear earlier plan' || mode === 'lost replacement';
    if (earlierPlan) feed.plan('Earlier');
    const before = await feed.first();
    assert.deepEqual(before.plan?.map(s => s.step), earlierPlan ? ['Earlier'] : undefined);
    assert.equal(before.planTruncated, undefined);
    assert.equal(before.reportedSteps?.[0].step, mode === 'earlier report' ? 'Earlier' : undefined);
    const cleared = mode === 'empty' || mode === 'clear earlier plan';
    const truncated = mode === 'truncated' || mode === 'earlier report';
    if (truncated) feed.plan('oversized'.repeat(4000));
    else if (cleared) feed.plan('');
    else if (mode !== 'no native') feed.plan('Native');
    feed.fill(300);
    feed.report('Fallback');
    await feed.successor();
    feed.report('Successor');

    const next = prior => feed.next(prior, before.scope);
    let page = await next(before);
    assert.ok(page.notices.includes('gap') && page.notices.includes('eventMore'));
    for (let i = 0; i < 6 && page.notices.includes('eventMore'); i++) page = await next(page);
    assert.ok(!page.notices.includes('eventMore'));
    const idle = await next(page);
    for (const result of [page, idle]) {
      assert.deepEqual(result.scope, before.scope);
      assert.equal(result.status, 'completed');
      assert.doesNotMatch(JSON.stringify(result), /oversized|Successor/);
      if (mode === 'no native') assert.equal(result.reportedSteps[0].step, 'Fallback');
      else {
        assert.equal(result.reportedSteps, undefined);
        assert.deepEqual(result.plan, cleared ? [] : before.plan);
        if (mode === 'lost replacement') assert.equal(result.stepSequence, before.stepSequence);
        assert.equal(result.planTruncated, truncated ? true : undefined);
        assert.equal(result.planStale, true);
      }
    }
    const current = await feed.first();
    assert.equal(current.scope.threadId, before.scope.threadId);
    assert.notEqual(current.scope.turnId, before.scope.turnId);
    let tail = current;
    for (let i = 0; i < 6 && tail.notices.includes('eventMore'); i++) tail = await feed.next(tail);
    assert.equal(tail.reportedSteps[0].step, 'Successor');
    assert.equal(tail.planStale, undefined);
  });
}

test('progress SDK truncated native plan stays local to its Turn and unrelated truncation permits reports', async t => {
  const feed = await stepFeed(t);
  feed.plan('x'.repeat(26000));
  await feed.successor();
  feed.report('x'.repeat(26000));
  feed.report('Other');
  const page = await feed.first();
  assert.ok(page.notices.includes('eventTruncated'));
  const idle = await feed.next(page);
  assert.equal(idle.planTruncated, undefined);
  assert.equal(idle.reportedSteps[0].step, 'Other');
  assert.equal(idle.planStale, undefined);
});

test('progress SDK rejects extra fields without reflecting names', async t => {
  const { bridge } = await fixture(t);
  const { open, read } = await progressSdk(t, bridge);
  const errors = [];
  for (const tool of [open, read]) {
    const response = await tool({ epoch: 'e', threadId: 't', turnId: 'u', syntheticExtraField: 'sample' });
    assert.equal(response.isError, true);
    errors.push(response.content[0].text);
  }
  assert.doesNotMatch(errors.join('\n'), /syntheticExtraField|sample/);
  for (const message of errors) assert.match(message, /Invalid progress fields/);
});

test('progress SDK keeps the read report until the page with its replacement', async t => {
  const { bridge, connection, a, start, call } = await fixture(t);
  const threadId = await start(a);
  const { card: { scope } } = await call('turn/start', { threadId, input: turnInput });
  const { open, read } = await progressSdk(t, bridge);
  const report = name => connection.emit('notification', { method: 'item/completed', params: { ...scope,
    item: { id: name, type: 'agentMessage', phase: 'commentary', text: 'CB_STEPS_V1\n[>] ' + name } } });
  const next = async prior => (await read({ ...scope, ...progressPosition(prior) })).structuredContent;
  report('A');
  const first = (await open(scope)).structuredContent;
  assert.equal(first.reportedSteps[0].step, 'A');
  for (let i = 0; i < 48; i++) connection.emit('notification', { method: 'turn/diff/updated', params: scope });
  report('B');
  const before = await next(first);
  assert.deepEqual(before.notices, ['eventMore']);
  assert.equal(before.planStale, true);
  assert.equal(before.reportedSteps[0].step, 'A');
  const after = await next(before);
  assert.equal(after.reportedSteps[0].step, 'B');
  assert.equal(after.planStale, undefined);
  assert.deepEqual((await next(after)).reportedSteps, after.reportedSteps);
});

test('progress SDK invalidates an over-limit executor revision across eviction and resumes on a complete list', async t => {
  const events = [...protocol.events, 'item/agentMessage/delta', 'turn/plan/updated'];
  const { bridge, connection, a, start, call } = await fixture(t, {
    deviceId: 'a'.repeat(64), nativeProtocol: { ...protocol, events, notification: m => events.includes(m) }
  });
  const threadId = await start(a);
  const { card: { scope } } = await call('turn/start', { threadId, input: turnInput });
  const { open, read } = await progressSdk(t, bridge);
  const next = async prior => (await read({ ...scope, ...(prior && progressPosition(prior)) })).structuredContent;
  const names = Array.from({ length: 17 }, (_, i) => '阶段' + String(i + 1).padStart(2, '0') + '证'.repeat(176));
  const report = (count, { turnId = scope.turnId, extra = '', truncated } = {}) => connection.emit('notification', {
    method: 'item/completed', params: { ...scope, turnId, ...(truncated && { truncated }), item: { type: 'agentMessage', phase: 'commentary',
      id: 'note-' + count, text: ['CB_STEPS_V1', ...names.slice(0, count).map(step => '[>] ' + step)].join('\n') + extra } }
  });
  report(16);
  const full = (await open(scope)).structuredContent;
  assert.equal(full.reportedSteps.length, 16);
  assert.deepEqual(full.reportedSteps.map(row => row.step), names.slice(0, 16));
  assert.ok(full.continuation.length <= 16 * 1024);
  report(17, { turnId: 'other-turn' });
  report(17, { extra: '\nMixed content' });
  report(17, { truncated: true });
  const unchanged = await next(full);
  assert.equal(unchanged.stepSequence, full.stepSequence);
  assert.equal(unchanged.reportedStepsOverLimit, undefined);
  assert.equal(unchanged.planStale, undefined);

  report(17, { extra: '\n' });
  const stale = await next(unchanged);
  assert.equal(stale.reportedStepsOverLimit, true);
  assert.equal(stale.planStale, true);
  assert.ok(stale.stepSequence > full.stepSequence);
  assert.deepEqual(stale.reportedSteps, full.reportedSteps);
  assert.equal((await next(stale)).reportedStepsOverLimit, true);
  rollReportWindow({ connection, scope });
  for (const page of [await next(stale), await next()]) {
    assert.equal(page.reportedStepsOverLimit, true);
    assert.equal(page.planStale, true);
    assert.equal(page.stepsRecovered, undefined);
    assert.deepEqual(page.reportedSteps, full.reportedSteps);
  }
  const evicted = await next();
  report(12);
  const restored = await next(evicted);
  assert.equal(restored.reportedSteps.length, 12);
  assert.equal(restored.planStale, undefined);
  assert.equal(restored.reportedStepsOverLimit, undefined);

  const plan = names.slice(0, 16).map(step => ({ step, status: 'completed' }));
  connection.emit('notification', { method: 'turn/plan/updated', params: { ...scope, plan } });
  report(17);
  const native = await next(restored);
  assert.deepEqual(native.plan, plan);
  assert.equal(native.planPartial, false);
  assert.equal(native.reportedSteps, undefined);
  assert.equal(native.reportedStepsOverLimit, undefined);
  assert.ok(native.continuation.length <= 16 * 1024);
  assert.deepEqual((await next(native)).plan, plan);
});

for (const kind of ['plan', 'reportedSteps']) {
  test('bound step recovery rechecks the latest complete evicted ' + kind, async t => {
    const events = [...protocol.events, 'item/agentMessage/delta', 'turn/plan/updated'];
    const { bridge, connection, a, start, call } = await fixture(t, {
      deviceId: 'a'.repeat(64), nativeProtocol: { ...protocol, events, notification: m => events.includes(m) }
    });
    const threadId = await start(a);
    const begin = async () => (await call('turn/start', { threadId, input: turnInput })).card.scope;
    const scope = await begin();
    const { open, read } = await progressSdk(t, bridge);
    const emit = (method, params) => connection.emit('notification', { method, params: { ...scope, ...params } });
    const list = step => kind === 'plan' ? emit('turn/plan/updated', { plan: [{ step, status: 'inProgress' }] })
      : emit('item/completed', { item: { type: 'agentMessage', phase: 'commentary', id: step,
        text: 'CB_STEPS_V1\n[>] ' + step } });
    list('First');
    const old = (await open(scope)).structuredContent;
    list('Second');
    rollReportWindow({ connection, scope });
    const latest = async prior => (await read({ ...scope, ...(prior && progressPosition(prior)) })).structuredContent;
    const refreshed = await latest(old);
    for (const page of [refreshed, await latest()]) {
      assert.deepEqual(page.notices, ['gap']);
      assert.equal(page[kind][0].step, 'Second');
      assert.ok(page.stepSequence > old.stepSequence);
      assert.equal(page.activeTurnVerified, true);
      assert.equal(page.stepsRecovered, true);
      assert.equal(page.planStale, undefined);
      assert.notEqual(page.activity?.state, 'current');
    }
    assert.equal((await latest(refreshed)).planStale, undefined);
    if (kind === 'reportedSteps') list('Invalid | label');
    else emit('turn/plan/updated', { plan: Array(17).fill({ step: 'Partial', status: 'pending' }) });
    rollReportWindow({ connection, scope });
    const incomplete = await latest(refreshed);
    assert.equal(incomplete.stepsRecovered, undefined);
    assert.equal(incomplete.planStale, true);
    list('Third');
    rollReportWindow({ connection, scope });
    for (let i = 0; i < 60; i++) emit('turn/diff/updated', {});
    const unread = await latest();
    assert.ok(unread.notices.includes('eventMore'));
    assert.equal(unread.stepsRecovered, undefined);
    assert.equal(unread.planStale, true);
    bridge.events.append({ method: 'bridge/eventGap', params: scope }, { gap: true });
    rollReportWindow({ connection, scope });
    const uncertain = await latest(unread);
    assert.equal(uncertain.stepsRecovered, undefined);
    assert.equal(uncertain.planStale, true);
    connection.complete(threadId, scope.turnId);
    const successor = await begin();
    const other = (await read(successor)).structuredContent;
    assert.equal(other.stepsRecovered, undefined);
    assert.equal(other[kind], undefined);
    assert.equal((await read({ ...successor, ...progressPosition(refreshed) })).isError, true);
  });
}

test('progress SDK recovers complete steps read after a window gap only on a clean follow-up', async t => {
  const events = [...protocol.events, 'item/agentMessage/delta', 'turn/plan/updated'];
  const { bridge, connection, a, start, call } = await fixture(t, {
    nativeProtocol: { ...protocol, events, notification: m => events.includes(m) }
  });
  const threadId = await start(a);
  const { card: { scope } } = await call('turn/start', { threadId, input: turnInput });
  const { open, read } = await progressSdk(t, bridge);
  const next = async prior => (await read({ ...scope, ...progressPosition(prior) })).structuredContent;
  const emit = (method, params) => connection.emit('notification', { method, params: { ...scope, ...params } });
  const plan = [{ step: 'Review', status: 'inProgress' }];
  for (const kind of ['reportedSteps', 'plan', 'truncated', 'laterGap']) {
    for (let i = 0; i < 300; i++) emit('item/agentMessage/delta', { delta: 'filler', itemId: 'note' });
    if (kind === 'reportedSteps') emit('item/completed', { item: {
      type: 'agentMessage', id: 'note', phase: 'commentary', text: 'CB_STEPS_V1\n[>] Review' } });
    else emit('turn/plan/updated', { plan });
    if (kind === 'truncated') emit('item/completed', { item: {
      type: 'agentMessage', id: 'long', phase: 'commentary', text: 'x'.repeat(26000) } });
    if (kind === 'laterGap') bridge.events.append({ method: 'bridge/eventGap', params: scope }, { gap: true });
    const first = (await open(scope)).structuredContent;
    assert.ok(first.notices.includes('gap'));
    assert.equal(first.notices.includes('eventTruncated'), kind === 'truncated');
    assert.equal(first.planStale, true);
    const field = kind === 'reportedSteps' ? kind : 'plan';
    assert.deepEqual(first[field], plan);
    const clean = await next(first);
    assert.deepEqual(clean.notices, []);
    assert.deepEqual(clean[field], plan);
    assert.equal(clean.planStale, kind === 'truncated' || kind === 'laterGap' ? true : undefined, kind);
  }
});

test('progress SDK retains only scoped step history after bursts roll past open and refresh', async t => {
  const nativeProtocol = { ...protocol, events: [...protocol.events, 'turn/plan/updated'],
    notification: m => protocol.notification(m) || m === 'turn/plan/updated' };
  const { bridge, connection, a, start, call } = await fixture(t, { nativeProtocol });
  const threadId = await start(a);
  const begin = async () => (await call('turn/start', { threadId, input: turnInput })).card.scope;
  const scope = await begin();
  const { open, read } = await progressSdk(t, bridge);
  const emit = (method, params) => connection.emit('notification', { method, params: { ...scope, ...params } });
  const report = name => emit('item/completed', { item: { type: 'agentMessage', id: name, phase: 'commentary',
    text: 'CB_STEPS_V1\n[>] ' + name } });
  const roll = () => {
    for (let i = 0; i < 300; i++) emit('turn/diff/updated', { diff: 'fixture' });
  };
  const next = async prior => (await read({ ...scope, ...progressPosition(prior) })).structuredContent;
  const drain = async prior => {
    for (let i = 0; i < 6 && prior.notices.includes('eventMore'); i++) prior = await next(prior);
    assert.ok(!prior.notices.includes('eventMore'));
    assert.equal(prior.planStale, true);
    return prior;
  };
  report('First');
  roll();
  const first = (await open(scope)).structuredContent;
  assert.ok(first.notices.includes('gap'));
  assert.equal(first.planStale, true);
  assert.equal(first.reportedSteps[0].step, 'First');
  report('Second');
  roll();
  const second = await next(first);
  assert.equal(second.reportedSteps[0].step, 'Second');
  assert.equal(second.planStale, true);
  const drained = await drain(second);
  const idle = await next(drained);
  assert.deepEqual(idle.reportedSteps, second.reportedSteps);
  assert.equal(idle.planStale, true);
  report('Fresh');
  const fresh = await next(idle);
  assert.equal(fresh.reportedSteps[0].step, 'Fresh');
  assert.equal(fresh.planStale, undefined);
  const plan = [{ step: 'Native', status: 'inProgress' }];
  emit('turn/plan/updated', { plan });
  report('Ignored');
  roll();
  const native = await next(fresh);
  assert.deepEqual(native.plan, plan);
  assert.equal(native.planStale, true);
  assert.equal(native.reportedSteps, undefined);
  emit('turn/plan/updated', { plan: [] });
  report('Ignored');
  roll();
  const empty = await next(native);
  assert.deepEqual(empty.plan, []);
  assert.equal(empty.reportedSteps, undefined);
  const tail = await drain(empty);
  emit('turn/plan/updated', { plan });
  assert.equal((await next(tail)).planStale, undefined);
  connection.complete(threadId, scope.turnId);
  const successor = await begin();
  roll();
  const other = (await open(successor)).structuredContent;
  assert.equal(other.plan, undefined);
  assert.equal(other.reportedSteps, undefined);
  assert.equal((await read({ ...successor, ...progressPosition(native) })).isError, true);
});

test('CUI02 progress preserves an explicit empty Plan through missing updates and refreshes', async t => {
  const nativeProtocol = { ...protocol, events: [...protocol.events, 'turn/plan/updated'],
    notification: m => protocol.notification(m) || m === 'turn/plan/updated' };
  const { bridge, connection, a, start, call } = await fixture(t, { nativeProtocol });
  const threadId = await start(a);
  const { card: { scope } } = await call('turn/start', { threadId, input: turnInput });
  const { read } = await progressSdk(t, bridge);
  const notify = params => connection.emit('notification', {
    method: 'turn/plan/updated', params: { threadId, turnId: scope.turnId, ...params }
  });
  const steps = [{ step: 'Verify fixture', status: 'inProgress' }];
  notify({ plan: steps });
  const first = (await read(scope)).structuredContent;
  assert.deepEqual(first.plan, steps);
  notify({});
  const missing = (await read({ ...scope, ...progressPosition(first) })).structuredContent;
  assert.deepEqual(missing.plan, steps);

  notify({ plan: [] });
  const cleared = (await read({ ...scope, ...progressPosition(missing) })).structuredContent;
  assert.deepEqual(cleared.plan, []);
  assert.equal(cleared.planPartial, false);
  const unchanged = (await read({ ...scope, ...progressPosition(cleared) })).structuredContent;
  assert.deepEqual(unchanged.plan, []);
  assert.equal(unchanged.planPartial, false);
});

test('interrupt receipt precedes the Turn outcome and an idle Thread can still receive a late command exit', async t => {
  const { bridge, connection, scope, sdk, open, arm, check } = await reportFixture(t);
  const { epoch, threadId, turnId, expectedAdmissionGeneration } = scope;
  const command = { id: 'long-running', type: 'commandExecution', status: 'inProgress' };
  const emit = (method, item) => connection.emit('notification', { method, params: { threadId, turnId, item } });
  emit('item/started', command);
  const armed = await sdk.report(arm);
  assert.equal(armed.structuredContent.state, 'armed');
  // Split the fixture's immediate completion from its successful interrupt RPC.
  t.mock.method(connection, 'complete', () => {});
  const receipt = await bridge.call({ method: 'turn/interrupt', params: { threadId, turnId },
    expectedEpoch: epoch, expectedAdmissionGeneration, requestKey: 'stop-once' });
  assert.equal(receipt.state, 'ok');
  assert.deepEqual(receipt.result, {});
  const read = async prior => (await sdk.read({ ...scope, ...(prior && progressPosition(prior)) })).structuredContent;
  const active = await read();
  assert.equal(active.status, 'inProgress');
  assert.equal(active.verification, undefined);
  const turn = { id: turnId, status: 'interrupted', durationMs: 127060, items: [] };
  Object.assign(connection.threads.get(threadId), { status: { type: 'idle' }, turns: [turn] });
  connection.emit('notification', { method: 'turn/completed', params: { threadId, turn } });
  const stopped = await read(active);
  assert.equal(stopped.status, 'interrupted');
  assert.equal(stopped.verification, undefined);
  const items = async () => (await bridge.query({ method: 'thread/items/list', expectedEpoch: epoch,
    params: { threadId, turnId } })).result.data;
  assert.deepEqual(await items(), []);
  const late = { ...command, status: 'completed', durationMs: 280253, exitCode: 0, aggregatedOutput: 'fixture end' };
  turn.items.push(late);
  emit('item/completed', late);
  assert.deepEqual((await items()).map(entry => entry.item), [late]);
  const after = await read(stopped);
  for (const view of [after, (await sdk.open(scope)).structuredContent, (await open()).structuredContent]) {
    assert.equal(view.status, 'interrupted');
    assert.equal(view.durationMs, 127060);
    assert.deepEqual(view.verification, { exitCode: 0 });
    assert.doesNotMatch(JSON.stringify(view), /fixture end/);
    assert.equal(view.report, undefined);
    assert.equal(view.activeTurnVerified, undefined);
  }
  const { lease } = armed._meta['codexBridge/reportLease'];
  const claim = { ...scope, version: 1, ref: arm.ref, mountId: arm.mountId, operation: 'claim',
    lease, attemptId: randomUUID(), ...progressPosition(after) };
  const grant = (await sdk.report(claim)).structuredContent;
  assert.deepEqual(grant, { version: 1, ref: claim.ref, mountId: claim.mountId, attemptId: claim.attemptId,
    state: 'granted', terminal: 'interrupted' });
  assert.equal((await sdk.report(claim)).structuredContent.reason, 'alreadyClaimed');
  assert.equal((await check()).state, 'claimed');
  const original = await bridge.receive({ epoch, rpcId: receipt.rpcId, waitMs: 0 });
  assert.equal(original.state, 'ok');
  assert.deepEqual(original.result, {});
  assert.deepEqual(connection.history.filter(row => !queryMethods.includes(row.method)).map(row => row.method),
    ['thread/start', 'turn/start', 'turn/interrupt']);
  assert.deepEqual(connection.sent, []);
});

test('an interrupted report checkpoint cannot claim across an unread late command exit', async t => {
  const { sdk, arm, finish, scope, connection, check } = await reportFixture(t);
  const stale = await finish(await sdk.report(arm), 'interrupted');
  connection.emit('notification', { method: 'item/completed', params: { threadId: scope.threadId, turnId: scope.turnId,
    item: { type: 'commandExecution', id: 'late-exit', status: 'failed', exitCode: 7 } } });
  assert.equal((await sdk.report(stale)).structuredContent.reason, 'unverifiedTerminal');
  const fresh = (await sdk.read({ ...scope, ...progressPosition(stale) })).structuredContent;
  assert.equal(fresh.status, 'interrupted');
  assert.deepEqual(fresh.verification, { exitCode: 7 });
  assert.equal((await sdk.report({ ...stale, ...progressPosition(fresh) })).structuredContent.reason, 'notEligible');
  assert.equal((await check()).state, 'unverified');
  assert.deepEqual(connection.sent, []);
});

for (const exitCode of [0, 7]) test(`late command exit ${exitCode} preserves the interrupted Turn across progress pages`, async t => {
  const { bridge, connection, a, call, start } = await fixture(t, { deviceId: 'a'.repeat(64) });
  const { read } = await progressSdk(t, bridge);
  const threadId = await start(a);
  const scope = (await call('turn/start', { threadId, input: turnInput })).card.scope;
  const next = async previous => (await read({ ...scope, ...(previous && progressPosition(previous)) })).structuredContent;
  const baseline = connection.history.length;
  const command = { id: 'same-command', type: 'commandExecution' };
  const item = (method, item, turnId = scope.turnId) =>
    connection.emit('notification', { method, params: { threadId, turnId, item } });
  item('item/started', { ...command, status: 'inProgress' });
  const active = await next();
  assert.equal(active.activeTurnVerified, true);
  assert.equal(active.activity.state, 'current');
  const turn = { id: scope.turnId, status: 'interrupted', durationMs: 12862, items: [] };
  Object.assign(connection.threads.get(threadId), { status: { type: 'idle' }, turns: [turn] });
  connection.emit('notification', { method: 'turn/completed', params: { threadId, turn } });
  const interrupted = await next(active);
  assert.equal(interrupted.verification, undefined);
  // Force the completion onto a later read of the same Thread.
  for (let i = 0; i < 48; i++) item('item/completed', { type: 'reasoning' });
  item('item/completed', { ...command, status: exitCode ? 'failed' : 'completed', exitCode, durationMs: 75267 });
  item('item/completed', { ...command, status: 'failed', exitCode: 99 }, 'other-turn');
  const partial = await next(interrupted);
  assert.ok(partial.notices.includes('eventMore'));
  assert.equal(partial.status, 'unknown');
  assert.equal(partial.provisionalTerminal, 'interrupted');
  assert.equal(partial.verification, undefined);
  const late = await next(partial);
  assert.deepEqual(late.verification, { exitCode });
  assert.equal(late.activity.phase, 'finished');
  for (const view of [interrupted, late, await next(late)]) {
    assert.equal(view.status, 'interrupted');
    assert.equal(view.durationMs, 12862);
    assert.equal(view.durationSource, 'native');
    assert.equal(view.activeTurnVerified, undefined);
    assert.notEqual(view.activity?.state, 'current');
  }
  for (const { method } of connection.history.slice(baseline)) assert.ok(queryMethods.includes(method), method);
  assert.deepEqual(connection.sent, []);
});

for (const [page, reads] of [[3, 1], [4, 2], [7, 3]]) test(`SDK progress reaches terminal page ${page} in ${reads} bounded reads`, async t => {
  const { bridge, connection, a, call, start } = await fixture(t, { deviceId: 'a'.repeat(64) });
  const { read } = await progressSdk(t, bridge);
  const threadId = await start(a);
  const scope = (await call('turn/start', { threadId, input: turnInput })).card.scope;
  const { turnId } = scope;
  const event = item => connection.emit('notification', { method: 'item/completed', params: { threadId, turnId, item } });
  // Small entries fill 16 slots per page. Even matching history stays provisional with unread events.
  for (let i = bridge.events.lastSequence(threadId); i < (page - 1) * 16; i++) event({ type: 'reasoning' });
  event({ type: 'commandExecution', id: 'check', status: 'failed', exitCode: 7 });
  const turn = { id: turnId, status: 'completed', durationMs: 218589, items: [] };
  Object.assign(connection.threads.get(threadId), { status: { type: 'idle' }, turns: [turn] });
  connection.emit('notification', { method: 'turn/completed', params: { threadId, turn } });
  const windows = t.mock.method(bridge, 'receive');
  let view;
  for (let i = 1; i <= reads; i++) {
    view = (await read({ ...scope, ...(view && progressPosition(view)) })).structuredContent;
    assert.equal(windows.mock.callCount(), Math.min(3 * i, page));
    assert.equal(view.notices.includes('eventMore'), i < reads);
    assert.ok(!view.notices.includes('gap'));
    if (i < reads) {
      assert.equal(view.status, 'unknown');
      assert.equal(view.durationMs, undefined);
      assert.ok(view.cursor && view.continuation);
    }
  }
  assert.equal(view.status, 'completed');
  assert.equal(view.durationMs, 218589);
  assert.deepEqual(view.verification, { exitCode: 7 });
  assert.equal(connection.history.filter(row => row.method === 'turn/start').length, 1);
});

test('V4-R01 SDK progress reconciles terminal pages and rejects cross-tool event cursors', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { bridge, connection, a, call, start } = await fixture(t);
  const { read, receive } = await progressSdk(t, bridge);
  for (const fourth of ['completed', 'failed']) {
    const threadId = await start(a);
    const opened = await call('turn/start', { threadId, input: turnInput });
    const scope = { epoch: 'e', threadId, turnId: opened.result.turn.id };
    const startView = (await read(scope)).structuredContent;
    assert.equal(startView.status, 'inProgress');
    const unchanged = (await read({ ...scope, ...progressPosition(startView) })).structuredContent;
    assert.equal(unchanged.status, 'inProgress');
    assert.equal(unchanged.cursor, startView.cursor);
    const eventScope = { epoch: scope.epoch, threadId, waitMs: 0 };
    const rawStart = (await receive({ ...eventScope, limit: 100 })).structuredContent;
    const complete = status => connection.emit('notification', { method: 'turn/completed',
      params: { threadId, turn: { id: scope.turnId, status } } });
    complete('completed');
    for (let i = 0; i < 47; i++) connection.emit('notification', { method: 'item/completed',
      params: { threadId, turnId: scope.turnId, item: { type: 'commandExecution', status: 'completed' } } });
    complete(fourth);
    const first = (await read({ ...scope, ...progressPosition(unchanged) })).structuredContent;
    assert.equal(first.status, 'unknown');
    assert.equal(first.provisionalTerminal, 'completed');
    assert.ok(first.notices.includes('eventMore'));
    assert.match(first.cursor, /^progress:/);
    assert.equal(typeof first.continuation, 'string');
    const args = { ...scope, cursor: first.cursor, continuation: first.continuation };
    const beforeRecovery = connection.history.length;
    for (const cursor of [first.cursor, 'malformed']) {
      const rejected = await receive({ ...eventScope, cursor });
      assert.equal(rejected.isError, true);
      assert.deepEqual(rejected.structuredContent.error, { code: 'requestRejected', message: 'Invalid cursor' });
    }
    const retained = (await receive({ ...eventScope, limit: 100 })).structuredContent;
    assert.equal(retained.windowGap, false);
    assert.equal(retained.gap, false);
    const rawBoundary = (await receive({ ...eventScope, cursor: rawStart.nextCursor, limit: 48 })).structuredContent;
    assert.equal(rawBoundary.messages.length, 48);
    assert.equal(rawBoundary.messages[0].message.params.turn.status, 'completed');
    assert.equal(rawBoundary.hasMore, true);
    const rawTail = (await receive({ ...eventScope, cursor: rawBoundary.nextCursor })).structuredContent;
    assert.equal(rawTail.messages[0].message.params.turn.status, fourth);
    assert.equal(rawTail.nextCursor, retained.nextCursor);
    assert.equal(connection.history.length, beforeRecovery);
    const confirmed = (await read(args)).structuredContent;
    assert.equal(confirmed.status, fourth === 'completed' ? 'completed' : 'unknown');
    assert.equal(confirmed.notices.includes('conflictingStatus'), fourth === 'failed');
    assert.ok(!confirmed.notices.includes('eventMore'));
    const repeated = (await read({ ...scope, ...progressPosition(confirmed) })).structuredContent;
    assert.equal(repeated.status, confirmed.status);
    assert.equal(repeated.notices.includes('conflictingStatus'), fourth === 'failed');
    const fresh = (await read(scope)).structuredContent;
    assert.equal(fresh.status, 'unknown');
    assert.equal(fresh.provisionalTerminal, 'completed');
    const freshTail = (await read({ ...scope, ...progressPosition(fresh) })).structuredContent;
    assert.equal(freshTail.status, confirmed.status);
    assert.equal(freshTail.notices.includes('conflictingStatus'), fourth === 'failed');
    for (const invalid of [{ ...args, continuation: undefined }, { ...args, turnId: 'other-turn' },
      { ...args, threadId: 'other-thread' }, { ...args, cursor: startView.cursor }, { ...args, epoch: 'old' },
      { ...args, cursor: undefined }, { ...args, continuation: 'x' + args.continuation },
      { ...scope, cursor: rawBoundary.nextCursor },
      { ...scope, turnId: 'other-turn', cursor: rawBoundary.nextCursor },
      { ...args, cursor: rawBoundary.nextCursor },
      { ...args, cursor: 'progress:' + rawBoundary.nextCursor }]) {
      const reply = await read(invalid);
      assert.equal(reply.isError, true);
      assert.equal(reply.structuredContent.error.code, 'scopeRejected');
    }
    now += 20 * 60_000;
    const renewed = (await read({ ...scope, ...progressPosition(confirmed) })).structuredContent;
    assert.equal(renewed.status, confirmed.status);
    assert.notEqual(renewed.continuation, confirmed.continuation);
    const renewedArgs = { ...scope, ...progressPosition(renewed) };
    now += 10 * 60_000;
    const expired = await read(args);
    assert.equal(expired.isError, true);
    assert.equal(expired.structuredContent.error.message, 'Progress continuation expired');
    assert.equal((await read({ ...scope, ...progressPosition(startView) })).structuredContent.error.message,
      'Progress continuation expired');
    assert.equal((await read(renewedArgs)).structuredContent.status, confirmed.status);
    now += 20 * 60_000;
    assert.equal((await read(renewedArgs)).structuredContent.error.message, 'Progress continuation expired');
  }
  assert.equal(connection.history.filter(({ method }) => method === 'turn/start').length, 2);
  assert.deepEqual(connection.sent, []);
});

test('V4-R02 SDK progress carries a partial plan across pages until a new complete plan arrives', async t => {
  const nativeProtocol = { ...protocol, events: [...protocol.events, 'turn/plan/updated'],
    notification: m => protocol.notification(m) || m === 'turn/plan/updated' };
  const { bridge, connection, a, call, start } = await fixture(t, { nativeProtocol });
  const { read } = await progressSdk(t, bridge);
  const threadId = await start(a);
  const opened = await call('turn/start', { threadId, input: turnInput });
  const scope = { epoch: 'e', threadId, turnId: opened.result.turn.id };
  const advance = async ({ cursor, continuation } = {}) => (await read({ ...scope, cursor, continuation })).structuredContent;
  const initial = await advance();
  assert.equal(initial.plan, undefined);
  assert.equal(initial.planPartial, undefined);
  const plan = Array.from({ length: 17 }, (_, i) => ({ step: 'Inventory review ' + (i + 1),
    status: i === 2 || i === 16 ? 'inProgress' : i < 2 ? 'completed' : 'pending' }));
  const update = plan => connection.emit('notification', { method: 'turn/plan/updated', params: { threadId, turnId: scope.turnId, plan } });
  function fillPageBudget() {
    for (let i = 0; i < 48; i++) connection.emit('notification', { method: 'item/completed',
      params: { threadId, turnId: scope.turnId, item: { type: 'commandExecution', status: 'completed' } } });
  }
  update(plan);
  fillPageBudget();
  const partial = await advance(initial);
  assert.equal(partial.planPartial, true);
  assert.equal(partial.planStale, true);
  assert.deepEqual(partial.plan, plan.slice(0, 16));
  const drained = await advance(partial);
  assert.equal(drained.planPartial, true);
  assert.equal(drained.planStale, undefined);
  assert.deepEqual(drained.plan, partial.plan);
  const unchanged = await advance(drained);
  assert.equal(unchanged.planPartial, true);
  assert.deepEqual(unchanged.plan, partial.plan);
  fillPageBudget();
  update(plan.slice(0, 5));
  const beforeUpdate = await advance(unchanged);
  assert.equal(beforeUpdate.planStale, true);
  assert.equal(beforeUpdate.planPartial, true);
  const complete = await advance(beforeUpdate);
  assert.equal(complete.planPartial, false);
  assert.deepEqual(complete.plan, plan.slice(0, 5));
  update(plan);
  assert.equal((await advance(complete)).planPartial, true);
});

test('progress marks only an exact blocking question on a verified active Turn and prefers terminal evidence', async t => {
  const { bridge, connection, a, b, call, start } = await fixture(t, {
    nativeProtocol: inputProtocol, browserApprovals: true
  });
  const threadId = await start(a), otherThread = await start(b);
  const current = await call('turn/start', { threadId, input: turnInput });
  const separate = await call('turn/start', { threadId: otherThread, input: turnInput });
  const scope = { epoch: 'e', threadId, turnId: current.result.turn.id };
  const nonblocking = inputNative(101, threadId, scope.turnId);
  nonblocking.params.isBlocking = false;
  connection.emit('request', nonblocking);
  connection.emit('request', inputNative(102, otherThread, separate.result.turn.id));
  await new Promise(resolve => setImmediate(resolve));
  const running = await bridge.progress(scope);
  assert.equal(running.status, 'inProgress');
  assert.equal(running.waiting, undefined);
  assert.equal(running.pendingApprovals, 0);

  connection.emit('request', inputNative(103, threadId, scope.turnId));
  await new Promise(resolve => setImmediate(resolve));
  const waiting = await bridge.progress({ ...scope, ...progressPosition(running) });
  assert.equal(waiting.status, 'inProgress');
  assert.equal(waiting.waiting, 'userInput');
  assert.equal(waiting.pendingApprovals, 0);
  assert.doesNotMatch(JSON.stringify(waiting), /requestHandle|Which work|Plan the tests/);

  connection.emit('notification', { method: 'serverRequest/resolved', params: { threadId, requestId: 103 } });
  connection.emit('request', { id: 104, method: elicitation, params: {
    threadId, turnId: scope.turnId, ...elicitationForm({ enabled: { type: 'boolean' } })
  } });
  await new Promise(resolve => setImmediate(resolve));
  const { receive, read } = await progressSdk(t, bridge, '<title>Approval fixture</title>');
  const { structuredContent: events } = await receive({ epoch: scope.epoch, threadId, waitMs: 0 });
  assert.equal(events.pendingRequests.length, 2);
  assert.deepEqual(events.pendingRequests.map(entry => entry.params.turnId), [scope.turnId, scope.turnId]);
  assert.equal(events.pendingRequests[0].params.isBlocking, false);
  assert.deepEqual(events.cards.map(card => [card.tool, card.turnId, card.scope.requestHandle]), [
    ['codex_interaction_card', scope.turnId, events.pendingRequests[0].requestHandle],
    ['codex_approval_card', scope.turnId, events.pendingRequests[1].requestHandle]
  ]);
  const { structuredContent: form } = await read({ ...scope, ...progressPosition(waiting) });
  assert.equal(form.waiting, 'form');
  assert.equal(form.pendingApprovals, 1, 'forms still route through the existing approval contract');
  assert.deepEqual(connection.sent, []);
  assert.equal(connection.history.filter(entry => entry.method === 'turn/start').length, 2);

  connection.emit('notification', { method: 'turn/completed', params: {
    threadId, turn: { id: scope.turnId, status: 'completed' }
  } });
  const completed = await bridge.progress({ ...scope, ...progressPosition(form) });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.waiting, undefined);
});

test('SDK timing reports can separate wall time, execution and complete input using scoped reads', async t => {
  const { bridge, connection, a, start } = await fixture(t);
  const { query, read } = await progressSdk(t, bridge);
  const history = async (method, params) => (await query({ method, expectedEpoch: 'e', params: { ...params, limit: 1 } })).structuredContent;
  const sample = '查 A';
  const request = connection.request.bind(connection);
  t.mock.method(connection, 'request', (method, params, ...rest) => {
    if (method !== 'thread/items/list') return request(method, params, ...rest);
    const turnId = params.turnId;
    const item = params.cursor === 'command'
      ? { type: 'commandExecution', id: 'cmd', durationMs: 250, exitCode: 0, command: 'private' }
      : { type: 'userMessage', content: [{ type: 'text', text: turnId === 'large' ? sample.repeat(40000) : sample }] };
    const row = { turnId, item, ...(item.id && { startedAtMs: 100100, completedAtMs: 100350 }) };
    return { promise: Promise.resolve({ result: { data: [row], nextCursor: item.id ? null : 'command' } }) };
  });
  async function observe(id, times) {
    const threadId = await start(a);
    const scope = { epoch: 'e', threadId, turnId: id };
    connection.threads.get(threadId).turns = [{ id, status: 'completed', ...times, items: [] }];
    const page = await history('thread/turns/list', { threadId });
    const [turn] = page.result.data;
    assert.equal(turn.id, id);
    const facts = (await read(scope)).structuredContent;
    assert.deepEqual(facts.scope, scope);
    assert.equal(facts.elapsedMsAtRead, undefined);
    if (times.completedAt !== undefined) {
      const input = await history('thread/items/list', { threadId, turnId: id });
      assert.equal(input.state, 'ok');
      const text = input.result.data[0].item.content[0].text;
      assert.equal(text, sample);
      assert.deepEqual([[...text].length, Buffer.byteLength(text)], [3, 5]);
      return { threadId, turn, facts, cursor: input.result.nextCursor };
    }
    return { threadId, turn, facts };
  }
  const first = await observe('first', { startedAt: 100, completedAt: 104, durationMs: 4000 });
  assert.equal(first.facts.durationSource, 'native');
  assert.equal(first.turn.durationMs, 4000);
  for (const [id, startSec, wallMs] of [['serial', 104, 8000], ['parallel', 102, 6000]]) {
    const other = await observe(id, { startedAt: startSec, completedAt: startSec + 4 });
    assert.equal(other.facts.durationSource, 'timestamps');
    assert.equal(first.facts.durationMs + other.facts.durationMs, 8000);
    assert.equal((other.turn.completedAt - first.turn.startedAt) * 1000, wallMs);
  }
  const zero = await observe('zero', { durationMs: 0 });
  assert.equal(zero.facts.durationMs, 0);
  const missing = await observe('large', { startedAt: 100 });
  assert.equal(missing.facts.durationMs, undefined);
  const items = params => history('thread/items/list', params);
  const scope = { threadId: first.threadId, turnId: first.turn.id };
  const command = await items({ ...scope, cursor: first.cursor });
  const [row] = command.result.data;
  assert.equal(row.turnId, scope.turnId);
  assert.equal(row.completedAtMs - row.startedAtMs, 250);
  assert.equal(row.item.durationMs, 250);
  assert.equal(row.item.command, undefined);
  const partial = await items({ threadId: missing.threadId, turnId: missing.turn.id });
  assert.equal(partial.state, 'partial');
  assert.equal(partial.truncated, true);
  assert.equal(partial.result, undefined);
  assert.equal(connection.history.some(row => row.method === 'turn/start'), false);
});

async function historicalCard(t, status = 'completed', epoch = 'new', earlyNotification = true) {
  const deviceId = 'a'.repeat(64);
  const nativeProtocol = releaseProtocol();
  nativeProtocol.events.push('item/agentMessage/delta', 'item/commandExecution/outputDelta',
    'thread/tokenUsage/updated', 'turn/plan/updated');
  const { bridge, connection, a, call, start } = await fixture(t, { deviceId, epoch, nativeProtocol });
  connection.silentResume = !earlyNotification;
  const threadId = 'saved', turnId = 'earlier';
  connection.threads.set(threadId, { id: threadId, cwd: a, ephemeral: false, status: { type: 'idle' } });
  assert.equal((await call('thread/resume', { threadId })).state, 'ok');
  const scope = { epoch, threadId, turnId, expectedDeviceId: deviceId,
    expectedAdmissionGeneration: bridge.events.generation(threadId) };
  const final = { type: 'agentMessage', id: 'final', phase: 'final_answer', text: 'Done' };
  connection.threads.get(threadId).turns = [{ id: 'later', status: 'completed' }, { id: turnId, status, items: [final] }];
  const entry = (at, item) => ({ turnId, completedAtMs: at, item: { id: String(at), type: 'agentMessage',
    phase: 'commentary', ...item } });
  const old = entry(10, { text: 'CB_STEPS_V1\n[x] Check\n[>] Review' });
  const latest = entry(20, { text: 'CB_STEPS_V1\n[x] Check\n[x] Review\n[x] Verify' });
  const page = { data: [entry(30, final), latest, old], nextCursor: null };
  const reads = [], request = connection.request.bind(connection);
  connection.request = (method, params, ...rest) => {
    if (method !== 'thread/items/list') return request(method, params, ...rest);
    reads.push(params);
    return { promise: Promise.resolve({ result: structuredClone(page) }) };
  };
  return { ...await progressSdk(t, bridge), bridge, connection, scope, page, reads, old, latest, entry, call, start, a };
}

async function denseOwnTurn(t, live = false) {
  const f = await historicalCard(t);
  const { connection, page, call } = f, { threadId } = f.scope;
  const { scope } = (await call('turn/start', { threadId, input: turnInput })).card;
  const { turnId } = scope;
  const notify = (method, params) => connection.emit('notification', { method, params: { threadId, turnId, ...params } });
  const positions = [2, 12, 22, 32, 42, 56, 63];
  const rows = Array.from({ length: 64 }, (_, index) => {
    const at = index + 1, done = positions.indexOf(at);
    const item = { id: String(at), type: 'agentMessage', phase: 'commentary', text: 'Working' };
    if (done >= 0) {
      const steps = Array.from({ length: 6 }, (_, i) => '[' + (i < done ? 'x' : i === done ? '>' : ' ') + '] Step ' + (i + 1));
      item.text = ['CB_STEPS_V1', ...steps].join('\n');
      notify('item/agentMessage/delta', { itemId: item.id, delta: item.text });
      if (live) notify('item/completed', { item });
      rollReportWindow({ scope, connection });
    } else if (at === 64) Object.assign(item, { phase: 'final_answer', text: 'Done' });
    return { turnId, completedAtMs: at, item };
  });
  page.data = rows.slice(-8).reverse();
  page.nextCursor = 'older';
  const complete = () => {
    connection.complete(threadId, turnId);
    connection.threads.get(threadId).turns.unshift({ id: turnId, status: 'completed', items: [] });
  };
  return { ...f, scope, notify, complete };
}

test('AR04 resumed Turn separates a clipped input echo from genuinely incomplete event evidence', async t => {
  const modes = ['short', 'clipped input', 'early input', 'unverified steps', 'manual', 'native truncation', 'foreign Turn', 'explicit gap'];
  for (const mode of modes) await t.test(mode, async t => {
    const f = await historicalCard(t);
    const { bridge, connection, call, open, read, report } = f;
    const { threadId, epoch } = f.scope;
    function emitInputEcho(turnId) {
      const content = [{ type: 'text', text: mode === 'short' ? 'Fixture input' : 'x'.repeat(89_000) }];
      for (const method of ['item/started', 'item/completed']) connection.emit('notification', {
        method, params: { threadId, turnId: mode === 'foreign Turn' ? f.scope.turnId : turnId,
          item: { type: 'userMessage', id: 'native-input', content, ...(mode === 'native truncation' && { truncated: true }) } }
      });
    }
    if (mode === 'early input') connection.once('notification', ({ method, params }) => {
      assert.equal(method, 'turn/started');
      emitInputEcho(params.turn.id);
    });
    const { card: { scope } } = await call('turn/start', { threadId, input: turnInput });
    const { turnId } = scope;
    const opening = await open({ ...scope, autoReport: { version: 1 } });
    const { ref } = opening.structuredContent.report;
    const owner = { version: 1, ref, mountId: randomUUID() };
    const armed = await report({ ...scope, ...owner, ...opening._meta['codexBridge/reportOffer'],
      operation: 'arm', recover: true, ...progressPosition(opening.structuredContent) });
    assert.equal(armed.structuredContent.state, 'armed');
    const { lease } = armed._meta['codexBridge/reportLease'];
    function notify(method, params) {
      connection.emit('notification', { method, params: { threadId, turnId, ...params } });
    }
    if (mode !== 'early input') emitInputEcho(turnId);
    if (mode === 'explicit gap') bridge.events.append({ method: 'bridge/eventGap', params: scope }, { gap: true });
    for (let done = 0; done <= 5; done++) {
      const item = { type: 'agentMessage', phase: 'commentary', id: 'steps-' + done,
        text: ['CB_STEPS_V1', ...Array.from({ length: 5 }, (_, index) =>
          `[${index < done ? 'x' : index === done ? '>' : ' '}] Step ${index + 1}`)].join('\n') };
      notify('item/completed', { item });
      if (mode !== 'short') for (let index = 0; index < 482; index++) {
        notify('item/agentMessage/delta', { itemId: item.id, delta: 'a' });
      }
    }
    if (mode === 'unverified steps') notify('item/completed', { item: {
      type: 'agentMessage', phase: 'commentary', id: 'incomplete-update', text: 'CB_STEPS_V1\n[x] Step 1\n['
    } });
    const terminal = { id: turnId, status: 'completed', durationMs: 1_226_540, items: [] };
    f.page.data = [{ turnId, item: { type: 'agentMessage', id: 'result', phase: 'final_answer', text: 'Fixture complete' } }];
    const thread = connection.threads.get(threadId);
    thread.status = { type: 'idle' };
    thread.turns.unshift(terminal);
    const request = connection.request.bind(connection);
    connection.request = (method, params, ...rest) => method === 'thread/turns/list' && params.limit === 1 &&
      params.sortDirection === 'desc' ? { promise: Promise.resolve({ result: { data: thread.turns.slice(0, 1) } }) }
      : request(method, params, ...rest);
    notify('turn/completed', { turn: terminal });
    const window = (await bridge.receive({ epoch, threadId, waitMs: 0 })).window;
    if (mode !== 'short') {
      assert.ok(window.last >= 2900);
      assert.equal(window.last - window.first + 1, 256);
    }
    const clipped = ['clipped input', 'early input', 'unverified steps', 'manual'].includes(mode);
    const eligible = mode === 'short' || clipped;
    const direct = (await read(scope)).structuredContent;
    const end = (await read({ ...scope, ...progressPosition(opening.structuredContent) })).structuredContent;
    for (const view of [direct, end]) {
      assert.equal(view.state, 'ready');
      assert.equal(view.status, 'completed');
      assert.equal(view.durationMs, terminal.durationMs);
      assert.equal(view.pendingApprovals, 0);
      assert.deepEqual(view.notices, mode === 'short' ? [] : ['gap']);
      assert.equal(view.reportedSteps?.filter(step => step.status === 'completed').length, 5);
    }
    assert.equal(bridge.events.reportPrefix(threadId, turnId), mode === 'short' ? 'intact' : eligible ? 'evicted' : 'unknown');
    assert.equal(direct.resultRequest, eligible ? 'available' : 'unavailable');
    assert.equal(end.resultRequest, direct.resultRequest);
    assert.equal(end.reportPrefixVerified, clipped ? true : undefined);
    if (mode === 'unverified steps') {
      assert.equal(end.planStale, true);
      assert.equal(end.stepsRecovered, undefined);
    }
    const claim = { ...scope, ...owner, lease, operation: 'claim', attemptId: randomUUID(), ...progressPosition(end) };
    if (mode === 'manual') {
      const manual = { ...scope, version: 1, mountId: randomUUID(), attemptId: randomUUID(),
        operation: 'manual', terminal: 'completed', ...progressPosition(end) };
      assert.equal((await report(manual)).structuredContent.state, 'granted');
      assert.equal((await report(claim)).structuredContent.reason, 'alreadyClaimed');
      assert.equal((await report({ ...manual, attemptId: randomUUID() })).structuredContent.reason, 'alreadyClaimed');
      return;
    }
    assert.equal((await report(claim)).structuredContent.state, eligible ? 'granted' : 'suppressed');
    const check = (await read({ ...scope, reportCheck: { version: 1, ref } })).structuredContent;
    assert.equal(check.reportCheck.state, eligible ? 'claimed' : 'unverified');
    if (eligible) assert.equal((await report({ ...claim, attemptId: randomUUID() })).structuredContent.reason, 'alreadyClaimed');
  });
});

test('dense own Turn keeps a live executor snapshot after eviction without replacing it from history', async t => {
  for (const explicitGap of [false, true]) {
    const f = await denseOwnTurn(t, true);
    if (explicitGap) {
      f.bridge.events.append({ method: 'bridge/eventGap', params: f.scope }, { gap: true });
      rollReportWindow(f);
    }
    f.complete();
    const facts = (await f.read(f.scope)).structuredContent;
    assert.equal(facts.status, 'completed');
    assert.deepEqual(facts.notices, ['gap']);
    assert.deepEqual(facts.reportedSteps, Array.from({ length: 6 }, (_, i) => ({ step: 'Step ' + (i + 1), status: 'completed' })));
    assert.equal(facts.stepsRecovered, explicitGap ? undefined : true,
      JSON.stringify({ explicitGap, stale: facts.planStale, prefix: f.bridge.events.reportPrefix(f.scope.threadId, f.scope.turnId) }));
    assert.equal(facts.planStale, explicitGap ? true : undefined, `explicit gap: ${explicitGap}`);
    assert.equal(facts.historicalReportedSteps, undefined);
    assert.equal(facts.reportClaimed, undefined);
  }
});

test('dense own Turn recovers only a historical list from the newest descending page after completion', async t => {
  for (const evictCompletion of [true, false]) {
    const f = await denseOwnTurn(t);
    const { scope, open, read, reads } = f;
    const active = (await read(scope)).structuredContent;
    assert.equal(active.status, 'inProgress');
    assert.equal(active.historicalReportedSteps, undefined);
    assert.equal(reads.length, 0);
    f.complete();
    if (evictCompletion) rollReportWindow(f);
    const first = (await open(scope)).structuredContent;
    const refresh = (await read({ ...scope, ...progressPosition(first) })).structuredContent;
    for (const facts of [first, refresh]) {
      assert.equal(facts.status, 'completed');
      assert.deepEqual(facts.notices, ['gap']);
      assert.equal(facts.planStale, true);
      assert.equal(facts.historicalReportedSteps?.length, 6, facts.historyBlocked);
      assert.ok(facts.historicalReportedSteps.every(step => step.status === 'completed'));
      assert.equal(facts.historyGapExcluded, true);
      for (const key of ['plan', 'reportedSteps', 'stepsRecovered', 'report', 'activeTurnVerified', 'historyBlocked']) {
        assert.equal(facts[key], undefined, key);
      }
    }
    assert.equal(reads.length, 2);
    assert.ok(reads.every(p => p.limit === 8 && p.sortDirection === 'desc' && !p.cursor && p.turnId === scope.turnId));
  }
});

test('dense own Turn remembers loss on a running cursor even when completion fits the next page', async t => {
  const f = await denseOwnTurn(t);
  const { scope, read } = f;
  const first = (await read(scope)).structuredContent;
  assert.deepEqual(first.notices, ['gap']);
  const running = (await read({ ...scope, ...progressPosition(first) })).structuredContent;
  assert.equal(running.status, 'inProgress');
  assert.equal(running.historicalReportedSteps, undefined);
  f.complete();
  const facts = (await read({ ...scope, ...progressPosition(running) })).structuredContent;
  assert.equal(facts.historicalReportedSteps?.length, 6);
  assert.deepEqual(facts.notices, ['gap']);
  assert.equal(facts.planStale, true);
});

test('dense own Turn does not borrow command exits, bindings or report eligibility from a step list', async t => {
  const f = await denseOwnTurn(t);
  const { scope, notify, read, open, page } = f;
  const first = (await read(scope)).structuredContent;
  rollReportWindow(f);
  notify('item/completed', { item: { type: 'commandExecution', id: 'cmd', status: 'failed', exitCode: 7 } });
  page.data[2].item = { type: 'commandExecution', id: 'earlier', status: 'completed', exitCode: 0 };
  f.complete();
  const terminal = (await read({ ...scope, ...progressPosition(first) })).structuredContent;
  assert.deepEqual(terminal.verification, { exitCode: 7, prior: true });
  assert.equal(terminal.historicalReportedSteps?.length, 6);
  rollReportWindow(f);
  const card = (await open({ ...scope, autoReport: { version: 1 } })).structuredContent;
  assert.equal(card.historicalReportedSteps?.length, 6);
  assert.equal(card.verification, undefined);
  assert.equal(card.report, undefined);
  assert.equal((await read({ ...scope, epoch: 'old' })).isError, true);
  assert.equal((await read({ ...scope, expectedAdmissionGeneration: 'old' })).isError, true);
  const { expectedDeviceId, expectedAdmissionGeneration, ...unbound } = scope;
  assert.equal((await read(unbound)).structuredContent.historicalReportedSteps, undefined);
  const task = { projectId: 'demo', taskKey: 'check', bindingRevision: 1 };
  const link = { task, expectedDeviceId, read: async () => ({ revision: 1, detached: true }) };
  const changed = await f.bridge.progress({ ...unbound, expectedAdmissionGeneration }, link);
  assert.equal(changed.historyBlocked, 'binding');
  assert.equal(changed.historicalReportedSteps, undefined);
});

test('dense own Turn blocks uncertain scope, lost plans and incomplete or conflicting native evidence', async t => {
  for (const problem of ['clear', 'plan', 'invalid', 'unscoped', 'explicit', 'large', 'late', 'duplicate', 'partial item',
    'other', 'truncated', 'native plan', 'order', 'malformed', 'older page', 'turn conflict', 'successor']) {
    const f = await denseOwnTurn(t);
    const { connection, scope, page, notify, read } = f;
    const { threadId, turnId } = scope;
    if (problem === 'clear') notify('turn/plan/updated', { plan: [] });
    if (problem === 'plan') notify('turn/plan/updated', { plan: [{ step: 'Native', status: 'completed' }] });
    if (problem === 'invalid') notify('item/completed', { item: { ...page.data[1].item, text: 'CB_STEPS_V1\n[x] /bad' } });
    if (problem === 'unscoped') notify('item/completed', { turnId: undefined, item: page.data[1].item });
    if (problem === 'explicit') f.bridge.events.append({ method: 'bridge/eventGap', params: { threadId, turnId } }, { gap: true });
    if (problem === 'partial item') notify('item/completed', { truncated: true, item: { type: 'agentMessage',
      phase: 'commentary', id: 'cut', text: 'CB_STEP' } });
    if (problem === 'large') notify('item/agentMessage/delta', { itemId: 'large', delta: 'a'.repeat(30000) });
    f.complete();
    if (problem === 'late') notify('turn/plan/updated', { plan: [] });
    if (problem === 'duplicate') connection.complete(threadId, turnId, 'interrupted');
    rollReportWindow(f);
    if (problem === 'other') page.data[1].turnId = 'other';
    if (problem === 'truncated') page.data[1].item.truncated = true;
    if (problem === 'native plan') page.data[2].item.type = 'plan';
    if (problem === 'order') page.data[2] = { ...page.data[1], completedAtMs: 64, item: { ...page.data[1].item, id: 'other' } };
    if (problem === 'malformed') page.data[1].item.text = 'CB_STEPS_V1\n[x] /bad';
    if (problem === 'older page') page.data.splice(1, 1);
    if (problem === 'turn conflict') connection.threads.get(threadId).turns[0].status = 'inProgress';
    if (problem === 'successor') await f.call('turn/start', { threadId, input: turnInput });
    const facts = (await read(scope)).structuredContent;
    assert.ok(facts.notices.includes('gap'), problem);
    assert.equal(facts.historicalReportedSteps, undefined, problem);
    assert.equal(facts.historyGapExcluded, undefined, problem);
    assert.equal(facts.report, undefined, problem);
    if (problem === 'clear') assert.deepEqual(facts.plan, []);
    if (problem === 'plan') assert.equal(facts.plan[0].step, 'Native');
    if (problem === 'older page') assert.equal(f.reads.length, 1);
  }
});

test('dense own Turn waits for event pages and rechecks the window during native reads', async t => {
  const f = await denseOwnTurn(t);
  const { scope, notify, read, connection } = f;
  for (let i = 0; i < 55; i++) notify('turn/diff/updated', {});
  f.complete();
  const first = (await read(scope)).structuredContent;
  assert.ok(first.notices.includes('eventMore'));
  assert.equal(first.historicalReportedSteps, undefined);
  const next = (await read({ ...scope, ...progressPosition(first) })).structuredContent;
  assert.equal(next.historicalReportedSteps?.length, 6);
  const request = connection.request.bind(connection);
  connection.request = (method, ...args) => {
    if (method === 'thread/items/list') notify('turn/plan/updated', { plan: [] });
    return request(method, ...args);
  };
  const changed = (await read({ ...scope, ...progressPosition(next) })).structuredContent;
  assert.equal(changed.historyBlocked, 'windowChanged');
  assert.equal(changed.historicalReportedSteps, undefined);
});

test('dense history survives resume without a preceding thread/started notification', async t => {
  const { bridge, scope, connection, open, read, call } = await historicalCard(t, 'completed', 'new', false);
  assert.equal(bridge.events.lastSequence(scope.threadId), 0);
  const before = (await open(scope)).structuredContent;
  assert.equal(before.historicalReportedSteps.length, 3);
  const next = (await call('turn/start', { threadId: scope.threadId, input: turnInput })).card.scope;
  rollReportWindow({ scope: next, connection });
  const after = (await read(scope)).structuredContent;
  assert.deepEqual(after.notices, ['gap']);
  assert.deepEqual(after.historicalReportedSteps, before.historicalReportedSteps);
});

test('dense history distinguishes thread metadata and unscoped deltas from missing critical scope', async t => {
  for (const [method, params, safe] of [
    ['thread/status/changed', { status: { type: 'idle' } }, true],
    ['thread/tokenUsage/updated', {}, true],
    ['item/agentMessage/delta', { itemId: 'message', delta: 'x' }, true],
    ['item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'x' }, true],
    ['item/completed', { item: { type: 'agentMessage', phase: 'commentary', text: 'Unknown' } }, false],
    ['turn/plan/updated', { plan: [] }, false],
    ['turn/plan/updated', { turnId: 'earlier', plan: [] }, false]
  ]) {
    const { connection, scope, read } = await historicalCard(t);
    const { threadId } = scope;
    connection.emit('notification', { method, params: { threadId, ...params } });
    rollReportWindow({ connection, scope: { threadId, turnId: 'later' } });
    const facts = (await read(scope)).structuredContent;
    assert.deepEqual(facts.notices, ['gap']);
    assert.equal(facts.historicalReportedSteps?.length, safe ? 3 : undefined, method);
    if (!safe) assert.equal(facts.historyBlocked, 'eventScope');
    assert.equal(facts.report, undefined);
  }
});

test('dense history waits for the last event page and checks the native list again', async t => {
  const { connection, scope, read, page, old } = await historicalCard(t);
  const params = { threadId: scope.threadId, turnId: 'later' };
  rollReportWindow({ connection, scope: params });
  for (let i = 0; i < 55; i++) connection.emit('notification', { method: 'turn/diff/updated', params });
  const first = (await read(scope)).structuredContent;
  assert.ok(first.notices.includes('eventMore'));
  assert.equal(first.historicalReportedSteps, undefined);
  assert.equal(first.historyBlocked, 'eventPages');
  page.data = [old];
  const next = (await read({ ...scope, ...progressPosition(first) })).structuredContent;
  assert.deepEqual(next.notices, ['gap']);
  assert.equal(next.historicalReportedSteps?.length, 2);
  connection.threads.get(scope.threadId).turns[1].status = 'inProgress';
  const changed = (await read({ ...scope, ...progressPosition(first) })).structuredContent;
  assert.equal(changed.historicalReportedSteps, undefined);
  assert.equal(changed.terminalUnconfirmed, true);
});

test('dense history never grants registration when an offer outlives its prefix proof', async t => {
  for (const missing of [false, true]) {
    const f = await reportFixture(t);
    const { connection, scope, sdk, open, arm } = f;
    rollReportWindow(f);
    const plan = ['Prepare', 'Run', 'Check', 'Report'].map(step => ({ step, status: 'pending' }));
    connection.emit('notification', { method: 'turn/plan/updated',
      params: { threadId: scope.threadId, turnId: scope.turnId, plan } });
    const card = await open();
    assert.deepEqual(card.structuredContent.plan, plan);
    assert.equal(card.structuredContent.reportPrefixVerified, true);
    assert.ok(card.structuredContent.report.ref);
    const current = (await sdk.read({ ...scope, ...progressPosition(card.structuredContent) })).structuredContent;
    assert.equal(current.activeTurnVerified, true);
    connection.emit('notification', { method: 'item/agentMessage/delta',
      params: { threadId: scope.threadId, ...(!missing && { turnId: scope.turnId }), itemId: 'text', delta: 'x' } });
    const result = await sdk.report({ ...arm, ...card._meta['codexBridge/reportOffer'] });
    assert.equal(result.structuredContent.state, missing ? 'suppressed' : 'armed');
    if (missing) assert.equal(result.structuredContent.reason, 'notEligible');
    assert.deepEqual(connection.sent, []);
  }
});

test('dense history keeps distinct terminal facts while a successor fills two event windows', async t => {
  const { connection, bridge, scope, call, open, read, entry, page, reads } =
    await historicalCard(t, 'completed', 'new', false);
  const { threadId } = scope;
  const turns = connection.threads.get(threadId).turns;
  turns[1].durationMs = 265620;
  turns.push({ id: 'stopped', status: 'interrupted' }, { id: 'nonzero', status: 'completed' });
  const command = exitCode => entry(16, { type: 'commandExecution', status: 'completed', exitCode });
  page.data.splice(2, 0, command(0));
  const items = new Map([
    ['later', [page.data[0], entry(20, { text: 'CB_STEPS_V1\n[x] Prepare\n[x] Run' })]],
    ['nonzero', [command(7)]], ['stopped', []]
  ]);
  const request = connection.request.bind(connection);
  connection.request = (method, p, ...rest) => {
    if (method !== 'thread/items/list' || !items.has(p.turnId)) return request(method, p, ...rest);
    const data = items.get(p.turnId).map(row => ({ ...row, turnId: p.turnId }));
    return { promise: Promise.resolve({ result: { data, nextCursor: null } }) };
  };
  const first = (await open(scope)).structuredContent;
  const second = { ...scope, turnId: 'later' };
  assert.equal(first.historicalReportedSteps.length, 3);
  assert.equal(first.verification.exitCode, 0);
  assert.equal((await read(second)).structuredContent.historicalReportedSteps.length, 2);
  const next = (await call('turn/start', { threadId, input: turnInput })).card.scope;
  const { turnId } = next;
  turns.unshift({ id: turnId, status: 'inProgress' });
  const emit = (method, params) => connection.emit('notification', { method, params: { threadId, ...params } });
  emit('thread/status/changed', { status: { type: 'active', activeFlags: [] } });
  emit('turn/plan/updated', { turnId, plan: [{ step: 'Successor', status: 'inProgress' }] });
  const fill = (end, from, to) => {
    for (let i = from; i < to; i++) {
      const item = { type: i < 29 ? 'commandExecution' : 'agentMessage', id: String(i) };
      emit('item/started', { turnId, item });
      emit('item/completed', { turnId, item: { ...item, status: 'completed' } });
    }
    for (let i = bridge.events.lastSequence(threadId); i < end; i++) {
      if (i % 101 === 0) emit('thread/tokenUsage/updated', { turnId });
      else emit('item/commandExecution/outputDelta', { ...(i % 17 && { turnId }), itemId: 'out', delta: 'x' });
    }
  };
  fill(2525, 0, 21);
  for (const last of [2525, 7021]) {
    const window = bridge.events.read({ epoch: scope.epoch, threadId }).window;
    assert.deepEqual(window, { first: last - 255, last });
    const card = (await open(scope)).structuredContent;
    for (const facts of [card, (await read({ ...scope, ...progressPosition(first) })).structuredContent,
      (await read({ ...scope, ...progressPosition(card) })).structuredContent]) {
      assert.deepEqual(facts.notices, ['gap']);
      assert.equal(facts.status, 'completed');
      assert.equal(facts.durationMs, 265620);
      assert.equal(facts.planStale, true);
      assert.equal(facts.historyGapExcluded, true);
      assert.deepEqual(facts.historicalReportedSteps, first.historicalReportedSteps);
      assert.deepEqual(facts.verification, { exitCode: 0, prior: true });
      assert.equal(facts.report, undefined);
    }
    const previous = (await read(second)).structuredContent;
    assert.equal(previous.historicalReportedSteps?.length, 2);
    assert.equal(previous.verification, undefined);
    const stopped = (await read({ ...scope, turnId: 'stopped' })).structuredContent;
    assert.equal(stopped.status, 'interrupted');
    assert.equal(stopped.verification?.exitCode, last === 7021 ? 0 : undefined);
    const nonzero = (await read({ ...scope, turnId: 'nonzero' })).structuredContent;
    assert.equal(nonzero.status, 'completed');
    assert.deepEqual(nonzero.verification, { exitCode: 7, prior: true });
    if (last === 2525) {
      items.set('stopped', [command(0)]);
      fill(7020, 21, 53);
      connection.complete(threadId, turnId);
      turns[0].status = 'completed';
    }
  }
  assert.ok(reads.every(p => p.turnId === scope.turnId && p.limit === 8 && p.sortDirection === 'desc'));
});

test('dense history rechecks moving windows and rejects late clears during native reads', async t => {
  for (const clear of [false, true]) {
    const { scope, read, connection } = await historicalCard(t);
    const next = { threadId: scope.threadId, turnId: 'later' };
    rollReportWindow({ connection, scope: next });
    const request = connection.request.bind(connection);
    connection.request = (method, ...args) => {
      const result = request(method, ...args);
      if (method === 'thread/items/list') {
        if (clear) connection.emit('notification', { method: 'turn/plan/updated',
          params: { threadId: scope.threadId, turnId: scope.turnId, plan: [] } });
        rollReportWindow({ connection, scope: next });
      }
      return result;
    };
    const facts = (await read(scope)).structuredContent;
    assert.deepEqual(facts.notices, ['gap']);
    assert.equal(facts.historicalReportedSteps?.length, clear ? undefined : 3);
    assert.equal(facts.historyBlocked, clear ? 'windowChanged' : undefined);
    assert.equal(facts.report, undefined);
  }
});

test('historical prefix eviction by a successor keeps the original terminal list on open and refresh', async t => {
  const { bridge, connection, scope, page, entry, old, latest, open, read, call, start, a } = await historicalCard(t);
  const { threadId, turnId } = scope;
  const turns = connection.threads.get(threadId).turns;
  turns[1].durationMs = 265620;
  const command = entry(16, { type: 'commandExecution', status: 'completed', exitCode: 0, aggregatedOutput: 'PRIVATE' });
  page.data = [page.data[0], latest, command, old, entry(9, { text: 'Checking' }),
    entry(8, { type: 'userMessage' }), entry(7, { text: 'Starting' }), entry(6, { text: 'CB_STEPS_V1\n[>] Check' })];
  const first = (await open(scope)).structuredContent;
  assert.deepEqual(first.notices, []);
  assert.equal(first.historicalReportedSteps.length, 3);
  const other = await start(a);
  const begin = async id => (await call('turn/start', { threadId: id, input: turnInput })).card.scope;
  const next = await begin(threadId), parallel = await begin(other);
  rollReportWindow({ connection, scope: parallel });
  assert.deepEqual((await read(scope)).structuredContent.notices, []);
  rollReportWindow({ connection, scope: next });
  connection.emit('notification', { method: 'item/completed', params: { ...next,
    item: { id: 'later', type: 'agentMessage', phase: 'commentary', text: 'CB_STEPS_V1\n[x] Later\n[x] Only' } } });
  const active = (await read(next)).structuredContent;
  assert.equal(active.historicalReportedSteps, undefined);
  assert.equal(active.reportedSteps.length, 2);
  connection.complete(threadId, next.turnId);
  connection.complete(other, parallel.turnId);
  turns.unshift({ id: next.turnId, status: 'completed', items: [] });
  const manual = (await open(scope)).structuredContent;
  assert.deepEqual(manual.notices, ['gap']);
  assert.equal(manual.status, 'completed');
  assert.deepEqual(manual.historicalReportedSteps, first.historicalReportedSteps);
  for (const result of [first, manual, (await read(scope)).structuredContent,
    (await read({ ...scope, ...progressPosition(first) })).structuredContent,
    (await read({ ...scope, ...progressPosition(manual) })).structuredContent,
    (await open({ ...scope, autoReport: { version: 1 } })).structuredContent]) {
    assert.equal(result.scope.turnId, turnId);
    assert.equal(result.durationMs, 265620);
    assert.deepEqual(result.historicalReportedSteps, first.historicalReportedSteps);
    assert.deepEqual(result.verification, { exitCode: 0, prior: true });
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|Later/);
    if (result !== first) {
      assert.deepEqual(result.notices, ['gap']);
      assert.equal(result.planStale, true);
      assert.equal(result.historyGapExcluded, true);
    }
    for (const key of ['plan', 'reportedSteps', 'stepsRecovered', 'activeTurnVerified', 'report', 'reportPrefixVerified'])
      assert.equal(result[key], undefined);
  }
  page.data.push(entry(1, { text: 'outside budget' }));
  assert.equal((await read(scope)).structuredContent.historicalReportedSteps, undefined);
  page.data = [latest, command, entry(4, { type: 'commandExecution', status: 'completed', exitCode: 9 })];
  const multiple = (await read(scope)).structuredContent;
  assert.equal(multiple.verification, undefined);
  assert.equal(multiple.historicalReportedSteps.length, 3);
  assert.equal(bridge.events.lastSequence(threadId) > 256, true);
});

test('R4-02 recovers only the last executor report after the successor evicts the original events', async t => {
  const { bridge, connection, scope: saved, call, page, reads, read } = await historicalCard(t);
  const { threadId } = saved;
  const { scope } = (await call('turn/start', { threadId, input: turnInput })).card;
  const { turnId } = scope;
  const names = ['准备环境', '磁盘 I/O 观察', 'R&D 与 C++ 验证', 'git status & npm test', 'git status && npm test'];
  const early = ['CB_STEPS_V1', '[>] ' + names[0], ...names.slice(1).map(step => '[ ] ' + step)].join('\n');
  const final = ['CB_STEPS_V1', ...names.map(step => '[x] ' + step)].join('\n');
  const report = text => connection.emit('notification', { method: 'item/completed', params: {
    ...scope, item: { id: text === early ? 'early' : 'last', type: 'agentMessage', phase: 'commentary', text }
  } });
  report(early);
  const opening = (await read(scope)).structuredContent;
  report(final);
  connection.complete(threadId, turnId);
  const liveTerminal = (await read({ ...scope, ...progressPosition(opening) })).structuredContent;
  assert.equal(opening.status, 'inProgress');
  assert.equal(liveTerminal.status, 'completed');
  const completedSteps = names.map(step => ({ step, status: 'completed' }));
  assert.deepEqual(liveTerminal.reportedSteps, completedSteps);
  assert.ok(liveTerminal.stepSequence > opening.stepSequence);
  assert.equal(liveTerminal.lastExecutorReport, undefined);

  const { scope: next } = (await call('turn/start', { threadId, input: turnInput })).card;
  connection.emit('notification', { method: 'turn/plan/updated', params: {
    ...next, plan: [{ step: 'Successor', status: 'inProgress' }]
  } });
  rollReportWindow({ connection, scope: next });
  connection.complete(threadId, next.turnId);
  connection.threads.get(threadId).turns.unshift({ id: next.turnId, status: 'completed', items: [] },
    { id: turnId, status: 'completed', items: [] });
  const item = (id, phase, text, completedAtMs) => ({ turnId, completedAtMs,
    item: { id, type: 'agentMessage', phase, text } });
  const head = [item('answer', 'final_answer', 'Done', 30), item('last', 'commentary', final, 20),
    item('early', 'commentary', early, 10)];
  page.data = head;
  page.nextCursor = 'older';
  let historical;
  for (const position of [opening, undefined, liveTerminal]) {
    const count = reads.length;
    const facts = (await read({ ...scope, ...(position && progressPosition(position)) })).structuredContent;
    assert.deepEqual(reads.slice(count), [{ threadId, turnId, sortDirection: 'desc', limit: 8 }]);
    assert.equal(facts.status, 'completed');
    assert.deepEqual(facts.notices, ['gap']);
    assert.equal(facts.planStale, true);
    assert.equal(facts.stepSequence, position?.stepSequence);
    assert.deepEqual(facts.reportedSteps, position?.reportedSteps);
    assert.equal(facts.resultRequest, 'unavailable');
    assert.deepEqual(facts.lastExecutorReport, completedSteps);
    for (const key of ['historicalReportedSteps', 'historyGapExcluded', 'stepsRecovered', 'reportPrefixVerified',
      'reportPending', 'reportClaimed', 'report', 'activeTurnVerified', 'verification']) assert.equal(facts[key], undefined, key);
    historical ??= facts;
  }

  const changes = [
    ['malformed newer report', [item('bad', 'commentary', final + '\nexplanation', 40), ...head]],
    ['marker inside a newer report label', [item('bad', 'commentary', final + '\n[x] Check [x] Extra', 40), ...head]],
    ['over-limit newer report', [item('big', 'commentary', 'CB_STEPS_V1\n' + '[x] Check\n'.repeat(17), 40), ...head]],
    ['wrong Turn', [{ ...head[1], turnId: next.turnId }, ...head.slice(2)]],
    ['out of order', [head[0], head[2], head[1]]],
    ['ambiguous ties', [head[0], head[1], { ...head[2], completedAtMs: 20 }]],
    ['truncated entry', [head[0], { ...head[1], truncated: true }, head[2]]],
    ['truncated newer item', [{ ...head[0], item: { ...head[0].item, truncated: true } }, ...head.slice(1)]]
  ];
  const checkpoint = continuation => {
    const { expires, ...data } = JSON.parse(Buffer.from(continuation.split('.')[0], 'base64url'));
    return data;
  };
  assert.doesNotMatch(JSON.stringify(checkpoint(historical.continuation)), /lastExecutorReport/);
  for (const [reason, data] of changes) {
    page.data = data;
    const facts = (await read({ ...scope, ...progressPosition(opening) })).structuredContent;
    const { lastExecutorReport, continuation, ...same } = historical;
    const { continuation: nextContinuation, ...actual } = facts;
    assert.deepEqual(actual, same, reason);
    assert.deepEqual(checkpoint(nextContinuation), checkpoint(continuation), reason);
  }
  page.data = head;
  page.truncated = true;
  assert.equal((await read(scope)).structuredContent.lastExecutorReport, undefined);
  delete page.truncated;
  for (const mismatch of [{ epoch: 'old-epoch' }, { expectedDeviceId: 'b'.repeat(64) },
    { expectedAdmissionGeneration: 'old-admission' }, { turnId: next.turnId },
    { task: { projectId: 'fixture', taskKey: 'unproved', bindingRevision: 1 } }]) {
    assert.equal((await read({ ...scope, ...mismatch, ...progressPosition(opening) })).structuredContent.lastExecutorReport, undefined);
  }
  const reportCheck = { version: 1, ref: randomUUID() };
  const checked = (await read({ ...scope, ...progressPosition(opening), reportCheck })).structuredContent;
  assert.deepEqual(checked.reportCheck, { ...reportCheck, state: 'unverified' });
  assert.equal(checked.resultRequest, 'unavailable');
  assert.deepEqual(checked.lastExecutorReport, historical.lastExecutorReport);

  const request = connection.request.bind(connection);
  connection.request = (method, params, ...args) => {
    const reply = request(method, params, ...args);
    if (method === 'thread/items/list') connection.emit('notification', { method: 'item/agentMessage/delta',
      params: { ...next, itemId: 'late', delta: 'x' } });
    return reply;
  };
  assert.equal((await read({ ...scope, ...progressPosition(opening) })).structuredContent.lastExecutorReport, undefined);
  connection.request = request;

  const turn = connection.threads.get(threadId).turns.find(row => row.id === turnId);
  for (const status of ['failed', 'interrupted', 'inProgress']) {
    turn.status = status;
    const facts = (await read(scope)).structuredContent;
    assert.equal(facts.lastExecutorReport, undefined, status);
  }
  turn.status = 'completed';
  for (const plan of [[], Array.from({ length: 17 }, (_, i) => ({ step: 'Native ' + i, status: 'pending' }))]) {
    bridge.events.append({ method: 'turn/plan/updated', params: { ...scope, plan } });
    const facts = (await read({ ...scope, ...progressPosition(historical) })).structuredContent;
    assert.equal(facts.lastExecutorReport, undefined);
    assert.deepEqual(facts.plan, plan.slice(0, 16));
    assert.equal(facts.planPartial, plan.length > 16);
  }
  assert.deepEqual(connection.sent, []);
  assert.equal(connection.history.filter(row => row.method === 'turn/start').length, 2);
  assert.equal(bridge.events.lastSequence(threadId) > 256, true);
});

for (const mode of ['ordinary', 'resumed', 'explicit only', 'explicit retained', 'explicit evicted']) {
  test('R4-02 signed historical card reads distinguish window eviction from ' + mode, async t => {
    const nativeProtocol = releaseProtocol();
    nativeProtocol.events.push('item/agentMessage/delta');
    const deviceId = 'a'.repeat(64);
    const { bridge, connection, a, call, start } = await fixture(t, { nativeProtocol, deviceId });
    let threadId;
    if (mode === 'resumed') {
      threadId = 'saved';
      connection.threads.set(threadId, { id: threadId, cwd: a, ephemeral: false, status: { type: 'idle' } });
      assert.equal((await call('thread/resume', { threadId })).state, 'ok');
    } else threadId = await start(a);
    const { open, read, report } = await progressSdk(t, bridge, undefined, undefined, undefined, true);
    const { scope } = (await call('turn/start', { threadId, input: turnInput })).card;
    const offer = (await open({ ...scope, autoReport: { version: 1 } }))._meta['codexBridge/reportOffer'];
    const { turnId, epoch } = scope;
    const checklist = (id, text) => ({ id, type: 'agentMessage', phase: 'commentary', text });
    const early = checklist('early', 'CB_STEPS_V1\n[>] Check\n[ ] Review\n[ ] Verify');
    const latest = checklist('latest', 'CB_STEPS_V1\n[x] Check\n[x] Review\n[x] Verify');
    const command = { id: 'failed-command', type: 'commandExecution', status: 'failed', exitCode: 7 };
    const answer = { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Done' };
    const notify = item => connection.emit('notification', { method: 'item/completed', params: { threadId, turnId, item } });
    const markGap = () => bridge.events.append({ source: 'bridge', method: 'bridge/eventGap',
      params: { threadId, turnId } }, { gap: true });
    notify(early);
    if (mode === 'explicit only' || mode === 'explicit evicted') markGap();
    notify(command);
    notify(latest);
    connection.complete(threadId, turnId);
    const { scope: next } = (await call('turn/start', { threadId, input: turnInput })).card;
    if (mode !== 'explicit only') rollReportWindow({ connection, scope: next });
    if (mode === 'explicit retained') markGap();
    connection.complete(threadId, next.turnId);
    connection.threads.get(threadId).turns = [{ id: next.turnId, status: 'completed', items: [] },
      { id: turnId, status: 'completed', durationMs: 3210, items: [] }];
    const eventPage = bridge.events.read({ threadId, epoch });
    assert.equal(eventPage.windowGap, mode !== 'explicit only');
    assert.equal(eventPage.messages.some(({ message }) => message.method === 'bridge/eventGap'),
      mode === 'explicit only' || mode === 'explicit retained');
    assert.equal(eventPage.gap, true);
    let itemsReads = 0;
    const nativeRequest = connection.request.bind(connection);
    t.mock.method(connection, 'request', (method, params, ...rest) => {
      if (method !== 'thread/items/list') return nativeRequest(method, params, ...rest);
      assert.deepEqual(params, { threadId, turnId, limit: 8, sortDirection: 'desc' });
      itemsReads++;
      const data = [answer, latest, command, early].map((item, index) => ({ turnId, item, completedAtMs: 40 - index * 10 }));
      return { promise: Promise.resolve({ result: { data, nextCursor: null } }) };
    });
    async function snapshot(request) {
      const before = itemsReads;
      const reply = await request();
      const facts = reply.structuredContent;
      assert.equal(reply.isError ?? false, false);
      assert.equal(itemsReads - before, 1);
      assert.ok(facts.cursor && facts.continuation);
      assert.deepEqual(facts.scope, { epoch, threadId, turnId });
      assert.equal(facts.state, 'ready');
      assert.equal(facts.status, 'completed');
      assert.equal(facts.resultRequest, 'unavailable');
      for (const key of ['plan', 'terminalUnconfirmed', 'historicalReportedSteps', 'stepsRecovered', 'activeTurnVerified',
        'report', 'reportClaimed', 'reportPrefixVerified', 'reportPending']) assert.equal(facts[key], undefined, key);
      return facts;
    }
    const opened = await snapshot(() => open({ ...scope, autoReport: { version: 1 } }));
    const initial = await snapshot(() => read({ ...scope, ...progressPosition(opened) }));
    const refreshed = await snapshot(() => read({ ...scope, ...progressPosition(initial) }));
    const expected = mode.startsWith('explicit') ? undefined :
      ['Check', 'Review', 'Verify'].map(step => ({ step, status: 'completed' }));
    for (const facts of [opened, initial, refreshed]) {
      if (expected) {
        assert.equal(facts.durationMs, 3210);
        assert.equal(facts.durationSource, 'native');
      }
    }
    assert.deepEqual([opened, initial, refreshed].map(facts => facts.lastExecutorReport), Array(3).fill(expected));
    if (mode === 'explicit only') assert.deepEqual(opened.verification, { exitCode: 7, prior: true });
    if (expected) {
      assert.deepEqual(opened.notices, ['gap']);
      const continuedNotices = mode === 'resumed' ? ['gap'] : [];
      assert.deepEqual(initial.notices, continuedNotices);
      assert.deepEqual(refreshed.notices, continuedNotices);
      for (const facts of [opened, initial, refreshed]) {
        assert.equal(facts.planStale, true);
        assert.equal(facts.verification, undefined);
      }
      const position = progressPosition(refreshed);
      const reportCheck = { version: 1, ref: randomUUID() };
      const checked = await snapshot(() => read({ ...scope, ...position, reportCheck }));
      assert.deepEqual(checked.reportCheck, { ...reportCheck, state: 'unverified' });
      const manual = (await report({ ...scope, ...position, version: 1, operation: 'manual',
        terminal: 'completed', mountId: randomUUID(), attemptId: randomUUID() })).structuredContent;
      assert.deepEqual(manual, { version: 1, state: 'suppressed', reason: 'unverifiedTerminal' });
      const automatic = (await report({ ...scope, ...position, ...offer, operation: 'arm',
        mountId: randomUUID(), recover: true })).structuredContent;
      assert.deepEqual(automatic, { version: 1, state: 'suppressed', reason: 'notEligible' });
    }
    if (mode === 'ordinary') {
      const position = progressPosition(refreshed);
      const { history } = JSON.parse(Buffer.from(position.continuation.split('.')[0], 'base64url'));
      assert.equal(history.terminal.windowLoss, undefined);
      assert.equal(history.lastReportWindowGap, true);
      assert.equal(history.lastExecutorReport, undefined);
      for (const mismatch of [{ epoch: 'stale' }, { expectedDeviceId: 'b'.repeat(64) },
        { expectedAdmissionGeneration: 'replaced' }, { threadId: 'other-thread' }, { turnId: next.turnId },
        { cursor: 'mismatched-cursor' }]) {
        const before = itemsReads;
        assert.equal((await read({ ...scope, ...position, ...mismatch })).structuredContent.error.code, 'scopeRejected');
        assert.equal(itemsReads, before);
      }
      const unbound = await read({ ...scope, ...position, task: { projectId: 'fixture', taskKey: 'unknown', bindingRevision: 1 } });
      assert.equal(unbound.structuredContent.lastExecutorReport, undefined);
      const pending = t.mock.method(bridge.pending, 'hasOutstanding', () => true);
      assert.equal((await read({ ...scope, ...position })).structuredContent.lastExecutorReport, undefined);
      pending.mock.restore();
      bridge.events.append({ method: 'turn/plan/updated', params: { threadId, turnId,
        plan: [{ step: 'x'.repeat(140_000), status: 'completed' }] } });
      const truncated = (await read({ ...scope, ...position })).structuredContent;
      assert.equal(truncated.planTruncated, true);
      assert.equal(truncated.lastExecutorReport, undefined);
    }
    assert.deepEqual(connection.sent, []);
    assert.equal(connection.history.filter(({ method }) => method === 'turn/start').length, 2);
  });
}

test('historical prefix eviction cannot bypass uncertain evidence, native priority or incomplete reads', async t => {
  for (const problem of ['clear', 'truncated', 'explicit', 'unknown', 'unread', 'order', 'missing', 'partial', 'conflict', 'duplicate', 'active']) {
    const { bridge, connection, scope, page, old, latest, read } = await historicalCard(t);
    const { threadId, turnId } = scope;
    const emit = (method, params) => bridge.events.append({ method, params: { threadId, ...params } });
    if (problem === 'clear') emit('turn/plan/updated', { turnId, plan: [] });
    if (problem === 'truncated') emit('item/completed', { turnId, item: { text: 'x'.repeat(150000) } });
    if (problem === 'explicit') emit('bridge/eventGap', { turnId });
    if (problem === 'unknown') emit('item/completed', {});
    rollReportWindow({ connection, scope: { threadId, turnId: 'later' } });
    if (problem === 'unread') for (let i = 0; i < 55; i++) emit('turn/diff/updated', { turnId: 'later' });
    if (problem === 'order') page.data = [old, latest];
    if (problem === 'missing') page.data = [];
    if (problem === 'partial') page.truncated = true;
    if (problem === 'conflict') emit('bridge/eventGap', { turnId });
    if (problem === 'duplicate') connection.threads.get(threadId).turns.push({ id: turnId, status: 'interrupted' });
    if (problem === 'active') connection.threads.get(threadId).turns[1].status = 'inProgress';
    const facts = (await read(scope)).structuredContent;
    assert.ok(facts.notices.includes('gap'), problem);
    assert.equal(facts.historicalReportedSteps, undefined, problem);
    assert.equal(facts.historyGapExcluded, undefined, problem);
    assert.equal(facts.report, undefined, problem);
    if (problem === 'unread') assert.ok(facts.notices.includes('eventMore'));
    if (['partial', 'order', 'missing'].includes(problem)) assert.equal(facts.historyBlocked, 'nativeItems');
    if (['unknown', 'clear', 'truncated'].includes(problem)) assert.equal(facts.historyBlocked, 'eventScope');
  }
});

test('historical prefix never infers a command outcome or overrides an interrupted Turn', async t => {
  for (const [status, exitCode] of [['completed', 7], ['interrupted', 0]]) {
    const { connection, scope, read, page, entry } = await historicalCard(t, status);
    rollReportWindow({ connection, scope: { ...scope, turnId: 'later' } });
    const command = entry(40, { type: 'commandExecution', status: 'completed', exitCode, aggregatedOutput: 'PRIVATE' });
    const final = page.data[0];
    page.data = [final];
    const first = (await read(scope)).structuredContent;
    assert.deepEqual(first.notices, ['gap']);
    assert.equal(first.verification, undefined);
    page.data = [command, final];
    const after = (await read({ ...scope, ...progressPosition(first) })).structuredContent;
    assert.equal(after.status, status);
    assert.deepEqual(after.verification, { exitCode, prior: true });
    assert.equal(after.historicalReportedSteps, undefined);
    assert.equal(after.report, undefined);
    assert.doesNotMatch(JSON.stringify(after), /PRIVATE/);
    for (const invalid of [{ truncated: true }, { status: 'inProgress' }, { exitCode: null }]) {
      page.data = [{ ...command, item: { ...command.item, ...invalid } }, final];
      assert.equal((await read(scope)).structuredContent.verification, undefined);
    }
  }
});

test('historical prefix proof is bounded and never forgets an evicted Turn', async t => {
  const { bridge, scope, read, connection } = await historicalCard(t);
  const threadId = scope.threadId;
  for (let i = 0; i < 16; i++) bridge.events.append({ method: 'turn/diff/updated', params: { threadId, turnId: 'other-' + i } });
  const later = { threadId, turnId: 'other-0' };
  rollReportWindow({ connection, scope: later });
  assert.equal((await read(scope)).structuredContent.historicalReportedSteps.length, 3);
  rollReportWindow({ connection, scope: { threadId, turnId: 'overflow' } });
  const missing = (await read(scope)).structuredContent;
  assert.deepEqual(missing.notices, ['gap']);
  assert.equal(missing.historicalReportedSteps, undefined);
});

test('historical executor steps use only the latest scoped report on re-admission', async t => {
  for (const status of ['completed', 'interrupted']) {
    const { open, read, bridge, call, scope, reads, connection, page } = await historicalCard(t, status);
    page.data[1].item.text += '\n';
    const snapshots = [{ step: 'Check', status: 'completed' }, { step: 'Review', status: 'completed' },
      { step: 'Verify', status: 'completed' }];
    const initial = (await open(scope)).structuredContent;
    for (const result of [initial, (await read({ ...scope, ...progressPosition(initial) })).structuredContent,
      (await open(scope)).structuredContent, (await open({ ...scope, autoReport: { version: 1 } })).structuredContent]) {
      assert.deepEqual(result.historicalReportedSteps, snapshots);
      assert.equal(result.status, status);
      assert.deepEqual(result.notices, []);
      for (const key of ['report', 'plan', 'reportedSteps', 'stepsRecovered', 'stepSequence', 'activeTurnVerified', 'windowLossVerified'])
        assert.equal(result[key], undefined);
    }
    assert.equal(reads.length, 4);
    for (const params of reads) assert.deepEqual(params, { threadId: scope.threadId, turnId: scope.turnId,
      sortDirection: 'desc', limit: 8 });
    assert.equal((await read({ ...scope, epoch: 'old' })).isError, true);
    assert.equal((await read({ ...scope, expectedAdmissionGeneration: 'old' })).isError, true);
    const { expectedAdmissionGeneration, expectedDeviceId, ...unbound } = scope;
    assert.equal((await read(unbound)).structuredContent.historicalReportedSteps, undefined);
    const task = { projectId: 'demo', taskKey: 'check', bindingRevision: 1 };
    assert.equal((await read({ ...scope, task })).structuredContent?.historicalReportedSteps, undefined);
    const link = { task, expectedDeviceId, read: async () => ({ revision: 1 }) };
    const bound = { ...unbound, expectedAdmissionGeneration };
    assert.deepEqual((await bridge.progress(bound, link)).historicalReportedSteps, snapshots);
    link.read = async () => ({ revision: 2, detached: true });
    assert.equal((await bridge.progress(bound, link)).historicalReportedSteps, undefined);
    page.data[1].item.text += '\n';
    assert.equal((await open(scope)).structuredContent.historicalReportedSteps, undefined);
    page.data = [];
    assert.equal((await read({ ...scope, ...progressPosition(initial) })).structuredContent.historicalReportedSteps, undefined);
    assert.equal(connection.history.some(h => h.method === 'turn/start'), false);
    assert.equal((await call(unsubscribeMethod, { threadId: scope.threadId })).state, 'ok');
    assert.equal((await call('thread/resume', { threadId: scope.threadId })).state, 'ok');
    assert.equal((await read(scope)).isError, true);
  }
});

test('P2 historical executor blockers remain history and disappear when the latest report clears them', async t => {
  const { scope, read, page, latest, entry } = await historicalCard(t, 'interrupted');
  const blocker = 'CB_STEPS_V1\n[x] Inspect\n[!] Verify | Waiting for CI';
  latest.item.text = blocker;
  const load = async () => (await read(scope)).structuredContent;
  const history = await load();
  assert.equal(history.status, 'interrupted');
  assert.deepEqual(history.historicalReportedSteps[1], { step: 'Verify', status: 'inProgress', blocked: true, blockerReason: 'Waiting for CI' });
  assert.equal(history.reportedSteps, undefined);
  assert.equal(history.stepSequence, undefined);
  assert.equal(history.report, undefined);
  page.data.unshift(entry(40, { phase: 'final_answer', text: blocker }));
  assert.deepEqual((await load()).historicalReportedSteps, history.historicalReportedSteps);
  page.data.unshift(entry(50, { text: 'CB_STEPS_V1\n[x] Inspect\n[ ] Verify' }));
  assert.deepEqual((await load()).historicalReportedSteps[1], { step: 'Verify', status: 'pending' });
  page.data.unshift(entry(60, { text: blocker, truncated: true }));
  assert.equal((await load()).historicalReportedSteps, undefined);
});

test('historical executor reads reject earlier Bridge credentials, uncertain order and concurrent changes', async t => {
  const first = await historicalCard(t, 'completed', 'before-restart');
  const before = (await first.open(first.scope)).structuredContent;
  const { scope, page, read, bridge, connection, latest } = await historicalCard(t, 'interrupted');
  assert.notEqual(first.scope.expectedAdmissionGeneration, scope.expectedAdmissionGeneration);
  assert.equal((await read(first.scope)).isError, true);
  assert.equal((await read({ ...scope, ...progressPosition(before) })).isError, true);
  const facts = async () => (await read(scope)).structuredContent;
  page.data = [{ ...latest, completedAtMs: null }];
  assert.equal((await facts()).historicalReportedSteps, undefined);
  page.data = [latest];
  page.nextCursor = 'earlier-items';
  assert.equal((await facts()).historicalReportedSteps.length, 3);
  const fields = new Map(bridge.protocol.fields);
  fields.set('thread/items/list', new Set(['threadId', 'turnId', 'limit']));
  bridge.protocol = { ...bridge.protocol, fields };
  assert.equal((await facts()).historicalReportedSteps, undefined);
  fields.get('thread/items/list').add('sortDirection');
  const request = connection.request.bind(connection);
  connection.request = (method, ...args) => {
    const response = request(method, ...args);
    if (method === 'thread/items/list') {
      bridge.events.append({ method: 'turn/plan/updated', params: { ...scope, plan: [] } });
    }
    return response;
  };
  assert.equal((await facts()).historicalReportedSteps, undefined);
});

test('historical executor reads never upgrade a missing task or a known gap on the next page', async t => {
  const { read, scope, bridge } = await historicalCard(t);
  const task = { projectId: 'demo', taskKey: 'absent', bindingRevision: 1 };
  const unlinked = (await read({ ...scope, task })).structuredContent;
  assert.equal(unlinked.historicalReportedSteps, undefined);
  const next = async first => (await read({ ...scope, ...progressPosition(first) })).structuredContent;
  assert.equal((await next(unlinked)).historicalReportedSteps, undefined);
  bridge.events.append({ method: 'bridge/eventGap', params: scope }, { gap: true });
  const partial = (await read(scope)).structuredContent;
  assert.ok(partial.notices.includes('gap'));
  assert.equal(partial.historicalReportedSteps, undefined);
  assert.equal((await next(partial)).historicalReportedSteps, undefined);
});

test('historical executor reads keep a single command exit separate from the terminal status', async t => {
  const { read, scope, entry, page } = await historicalCard(t);
  page.data = [page.data[0], entry(22, { type: 'commandExecution', status: 'completed',
    aggregatedOutput: 'PRIVATE', exitCode: 7 })];
  const facts = (await read(scope)).structuredContent;
  assert.equal(facts.status, 'completed');
  assert.deepEqual(facts.verification, { exitCode: 7, prior: true });
  assert.equal(facts.historicalReportedSteps, undefined);
  assert.doesNotMatch(JSON.stringify(facts), /PRIVATE/);
});

test('historical executor steps reject ambiguous order, disguised messages and stale scope', async t => {
  const { scope, page, read, old, latest, entry, bridge, connection } = await historicalCard(t);
  const text = latest.item.text;
  for (const data of [
    [old, latest], [latest, latest], [latest, { ...old, completedAtMs: 20 }],
    [entry(21, { text: text + '\n\n' }), old], [entry(21, { text, truncated: true }), old],
    [entry(21, { text: 'CB_STEPS_V1\n[x] <script>' }), old],
    [entry(21, { text: 'CB_STEPS_V1\n[x] private-test-secret' }), old],
    [entry(21, { text, type: 'userMessage' })], [entry(21, { text, phase: 'final_answer' })],
    [entry(21, { text, delivery: 'async' })],
    [entry(21, { text, type: 'commandExecution', aggregatedOutput: text })],
    [entry(21, { text, type: 'mcpToolCall' })], [entry(21, { type: 'plan', text })],
    [{ ...latest, turnId: 'later' }], [{ ...latest, startedAtMs: 21 }],
    [{ ...latest, item: { ...latest.item, text: text + 'x'.repeat(180) } }]
  ]) {
    page.data = data;
    const result = (await read(scope)).structuredContent;
    assert.equal(result.status, 'completed');
    assert.equal(result.historicalReportedSteps, undefined);
  }
  page.data = [latest, old];
  assert.equal((await read({ ...scope, turnId: 'later' })).structuredContent.historicalReportedSteps, undefined);
  bridge.events.append({ method: 'turn/plan/updated', params: { threadId: scope.threadId, turnId: scope.turnId, plan: [] } });
  const cleared = (await read(scope)).structuredContent;
  assert.deepEqual(cleared.plan, []);
  assert.equal(cleared.historicalReportedSteps, undefined);
  assert.equal(connection.history.some(h => h.method === 'turn/start'), false);
});

test('progress can open late from bounded exact Turn history and preserves native terminal facts', async t => {
  const { bridge, connection, a, start } = await fixture(t);
  const threadId = await start(a);
  const scope = { epoch: 'e', threadId, turnId: 'older' };
  const request = connection.request.bind(connection), reads = [];
  let status = 'completed';
  connection.request = (method, params, guard) => {
    if (method === 'thread/turns/list') {
      reads.push({ method, ...params });
      return { promise: Promise.resolve({ result: params.cursor === undefined
        ? { data: [{ id: 'newer', status: 'completed', durationMs: 5 }], nextCursor: 'older-page' }
        : { data: [{ id: scope.turnId, status, startedAt: 100, completedAt: 104,
          ...(status === 'failed' && { error: { message: 'private native error' } }) }], nextCursor: null } }) };
    }
    if (method === 'thread/items/list') {
      reads.push({ method, ...params });
      return { promise: Promise.resolve({ result: { data: [
        { turnId: scope.turnId, item: { type: 'agentMessage', phase: 'commentary', text: 'not final' } },
        { turnId: scope.turnId, item: { type: 'agentMessage', phase: 'final_answer', text: '<b>literal</b> ' + 'x'.repeat(1400) } }
      ] } }) };
    }
    return request(method, params, guard);
  };
  for (const expected of ['completed', 'interrupted', 'failed']) {
    status = expected;
    reads.length = 0;
    const card = await bridge.progress(scope);
    assert.equal(card.status, expected);
    assert.equal(card.durationMs, 4000);
    assert.equal(card.plan, undefined);
    assert.equal(card.result.text.length, 1000);
    assert.equal(card.result.truncated, true);
    assert.equal(card.nativeError, expected === 'failed');
    assert.doesNotMatch(JSON.stringify(card), /private native error|not final/);
    assert.deepEqual(reads.map(p => [p.method, p.limit, p.cursor, p.turnId]), [
      ['thread/turns/list', 8, undefined, undefined],
      ['thread/turns/list', 8, 'older-page', undefined],
      ['thread/items/list', 8, undefined, scope.turnId]
    ]);
  }
  assert.equal(connection.history.some(x => x.method === 'turn/start'), false);
});

test('native asynchronous questions stay scoped in SDK reads without becoming pending requests or progress results', async t => {
  const { bridge, connection, a, b, start, call } = await fixture(t, {
    nativeProtocol: inputProtocol, browserApprovals: true
  });
  const { receive, query } = await progressSdk(t, bridge, '<title>Question fixture</title>');
  const threadId = await start(a), otherThread = await start(b);
  const { result: { turn } } = await call('turn/start', { threadId, input: turnInput });
  const scope = { threadId, turnId: turn.id };
  const epoch = 'e';
  const item = { type: 'agentMessage', id: 'call-fixture-question', phase: 'final_answer', delivery: 'async',
    text: 'How should the events be sorted?', questions: [
      { title: 'How should the events be sorted?', options: ['By time', 'By number'] }, { title: 'Which time zone?' }
    ] };
  const message = { method: 'item/completed', params: { ...scope, item, startedAtMs: 41, completedAtMs: 42 } };
  connection.emit('notification', message);
  connection.emit('notification', { method: 'item/completed', params: { ...scope, item: {
    type: 'agentMessage', id: 'async-message', phase: 'commentary', delivery: 'async', text: 'CB_STEPS_V1\n[x] Wrong evidence'
  } } });
  const inbox = async (thread = threadId) => (await receive({ epoch, threadId: thread, waitMs: 0 })).structuredContent;
  const live = await inbox();
  assert.deepEqual(live.messages.find(row => row.message.params?.item?.id === item.id)?.message, message);
  assert.deepEqual(live.pendingRequests, []);
  assert.equal(live.cards?.length ?? 0, 0);
  assert.equal((await inbox(otherThread)).messages.some(row => row.message.params?.item?.id === item.id), false);
  const progress = () => bridge.progress({ epoch, ...scope });
  const running = await progress();
  assert.equal(running.status, 'inProgress');
  assert.equal(running.waiting, undefined);
  assert.equal(running.result, undefined);
  assert.equal(running.reportedSteps, undefined);

  connection.emit('request', inputNative(55, threadId, turn.id));
  await new Promise(resolve => setImmediate(resolve));
  const blocking = await inbox();
  assert.deepEqual(blocking.pendingRequests.map(entry => [entry.method, entry.params.isBlocking]), [[userInput, true]]);
  assert.deepEqual(blocking.cards.map(card => [card.tool, card.scope.requestHandle]), [
    ['codex_interaction_card', blocking.pendingRequests[0].requestHandle]
  ]);
  assert.equal((await progress()).waiting, 'userInput');
  const answers = { answers: { path: { answers: ['Tests'] } } };
  assert.deepEqual(await bridge.respond({ epoch, threadId, requestHandle: item.id, result: answers }), { state: 'stale' });
  const original = { epoch, threadId, requestHandle: blocking.pendingRequests[0].requestHandle, result: answers };
  assert.equal((await bridge.respond(original)).state, 'forwarded');
  assert.equal((await bridge.respond(original)).state, 'alreadyResponded');
  assert.deepEqual(connection.sent, [{ id: 55, payload: { result: answers } }]);

  connection.complete(threadId, turn.id);
  const completed = await progress();
  assert.equal(completed.status, 'completed');
  assert.equal(completed.result, undefined);

  const historical = { id: 'historical-turn', status: 'completed', items: [item] };
  connection.threads.get(threadId).turns = [historical];
  const oldScope = { threadId, turnId: historical.id };
  const history = (await query({ method: 'thread/items/list', expectedEpoch: epoch, params: oldScope })).structuredContent;
  assert.equal(history.state, 'ok');
  assert.deepEqual(history.result.data, [{ turnId: historical.id, item, completedAtMs: 42 }]);
  const oldProgress = () => bridge.progress({ epoch, ...oldScope });
  const old = await oldProgress();
  assert.equal(old.status, 'completed');
  assert.equal(old.result, undefined);
  historical.items.unshift({ type: 'agentMessage', id: 'real-result', phase: 'final_answer', text: 'Verified result.' });
  assert.deepEqual((await oldProgress()).result, { text: 'Verified result.', truncated: false });
  assert.equal(connection.history.filter(entry => entry.method === 'turn/steer').length, 0);
});

test('one native asynchronous answer group uses the original active Turn with one scoped steer receipt', async t => {
  const deviceId = 'a'.repeat(64);
  const { bridge, connection, a, start, call } = await fixture(t, { deviceId });
  const { client, read, receive } = await progressSdk(t, bridge);
  const threadId = await start(a);
  const { result: { turn }, card } = await call('turn/start', { threadId, input: turnInput });
  const epoch = 'e', scope = { threadId, turnId: turn.id };
  const item = { type: 'agentMessage', id: 'call-fixture-answer', phase: 'final_answer', delivery: 'async',
    text: '用哪个顺序和时区？', questions: [{ title: '按什么排序？', options: ['按时间', '按编号'] }, { title: '用哪个时区？' }] };
  connection.emit('notification', { method: 'item/completed', params: { ...scope, item } });
  const { structuredContent: inbox } = await receive({ epoch, threadId, waitMs: 0 });
  const event = inbox.messages.find(row => row.message.params?.item?.id === item.id).message.params;
  assert.deepEqual(event, { ...scope, item });
  assert.deepEqual(inbox.pendingRequests, []);
  const { activeTurnVerified, admissionGeneration, status } = (await read(card.scope)).structuredContent;
  assert.equal(status, 'inProgress');
  assert.equal(activeTurnVerified, true);

  const answers = ['按时间\nKeep the original IDs.', 'UTC\nGarder le décalage. 時差も記録。'];
  const reply = answers.map((answer, index) => ({ answer, question: event.item.questions[index].title,
    questionItemId: JSON.stringify(['request_user_input_async', event.item.id, index]) }));
  const text = '<send_user_message_question_reply>\n' + JSON.stringify(reply) + '\n</send_user_message_question_reply>';
  const params = { threadId, expectedTurnId: turn.id, input: [{ type: 'text', text }] };
  const submit = async (requestKey, input = params, generation = admissionGeneration) => (await client.callTool({
    name: 'codex_turn_control', arguments: { method: 'turn/steer', expectedEpoch: epoch, expectedDeviceId: deviceId,
      expectedAdmissionGeneration: generation, requestKey, params: input }
  })).structuredContent;
  const writes = () => connection.history.filter(entry => entry.method === 'turn/steer');
  assert.equal((await submit('wrong-turn', { ...params, expectedTurnId: 'another-turn' })).state, 'error');
  assert.equal((await submit('wrong-admission', params, 'old-admission')).error.code, 'scopeRejected');
  assert.equal(writes().length, 0);
  const accepted = await submit('fixture-original-answer');
  assert.equal(accepted.state, 'ok');
  assert.equal(accepted.result.turnId, turn.id);
  assert.deepEqual((await receive({ epoch, rpcId: accepted.rpcId, waitMs: 0 })).structuredContent, accepted);
  assert.deepEqual(await submit('fixture-original-answer'), accepted);
  assert.deepEqual(writes().map(entry => entry.p), [params]);
  const [open, body, close] = writes()[0].p.input[0].text.split('\n');
  assert.equal(open, '<send_user_message_question_reply>');
  assert.equal(close, '</send_user_message_question_reply>');
  const forwarded = JSON.parse(body);
  assert.deepEqual(forwarded.map(entry => JSON.parse(entry.questionItemId)), [
    ['request_user_input_async', item.id, 0], ['request_user_input_async', item.id, 1]
  ]);
  assert.deepEqual(forwarded.map(entry => entry.question), ['按什么排序？', '用哪个时区？']);
  assert.deepEqual(forwarded.map(entry => entry.answer), answers);
  connection.complete(threadId, turn.id);
  assert.equal((await submit('ended-turn')).state, 'error');
  assert.equal(writes().length, 1);
  assert.deepEqual(connection.sent, []);
});

test('progress reports incremental windows, truncation, partial and pending reads without guessing completion', async t => {
  const { bridge, connection, a, call, start } = await fixture(t);
  const threadId = await start(a);
  const turn = await call('turn/start', { threadId, input: turnInput });
  const scope = { epoch: 'e', threadId, turnId: turn.result.turn.id };
  const first = await bridge.progress(scope);
  bridge.events.maxEvents = 19;
  for (let i = 0; i < 22; i++) connection.emit('notification', {
    method: 'item/completed', params: { threadId, turnId: scope.turnId,
      item: { type: 'commandExecution', status: 'completed', aggregatedOutput: i === 10 ? 'x'.repeat(28_000) : '' } }
  });
  const window = await bridge.progress({ ...scope, ...progressPosition(first) });
  assert.ok(window.notices.includes('gap'));
  assert.ok(!window.notices.includes('eventMore'));
  assert.equal(window.planStale, true);
  assert.ok(window.notices.includes('eventTruncated'));
  assert.equal(window.events.length, 8);
  const next = await bridge.progress({ ...scope, ...progressPosition(window) });
  assert.deepEqual(next.events, []);
  assert.ok(!next.notices.includes('eventMore'));
  assert.deepEqual((await bridge.progress({ ...scope, ...progressPosition(first) })).events, window.events);

  const request = connection.request.bind(connection);
  const limits = [], hold = Promise.withResolvers();
  let pending = false;
  connection.request = (method, params, guard) => {
    if (method !== 'thread/turns/list') return request(method, params, guard);
    limits.push(params.limit);
    return { promise: pending ? hold.promise : Promise.resolve({ result: {
      data: params.limit === 1 ? [{ id: 'historic', status: 'interrupted' }]
        : [{ id: 'large', status: 'completed', extra: 'x'.repeat(140_000) }], nextCursor: null
    } }) };
  };
  const historical = await bridge.progress({ ...scope, turnId: 'historic' });
  assert.equal(historical.status, 'interrupted');
  assert.ok(historical.notices.includes('historyPartial'));
  assert.deepEqual(limits, [8, 1]);
  pending = true;
  bridge.waitMs = 20;
  const receipt = await bridge.progress({ ...scope, turnId: 'unseen' });
  assert.equal(receipt.state, 'unverified');
  assert.equal(receipt.status, 'unknown');
  assert.deepEqual(receipt.notices, ['gap', 'historyPending']);
  assert.equal(typeof receipt.continuation, 'string');
  hold.resolve({ result: { data: [] } });
  connection.close('fixture-native-disconnect');
  await assert.rejects(bridge.progress(scope), /Native connection not ready/);
});

test('progress keeps native errors across provisional completion until the event pages agree', async t => {
  const { bridge, connection, a, call, start } = await fixture(t);
  const { read } = await progressSdk(t, bridge);
  for (const tail of ['completed', 'interrupted', 'failed']) {
    const threadId = await start(a);
    const { result: { turn: { id: turnId } } } = await call('turn/start', { threadId, input: turnInput });
    const scope = { epoch: 'e', threadId, turnId };
    const opened = (await read(scope)).structuredContent;
    const advance = async snapshot => (await read({ ...scope, ...progressPosition(snapshot) })).structuredContent;
    const notify = (method, params) => connection.emit('notification', { method, params: { threadId, ...params } });
    notify('error', { turnId, willRetry: false,
      error: { message: 'fixture provider error', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } } });
    notify('turn/completed', { turn: { id: turnId, status: 'completed' } });
    for (let i = 0; i < 47; i++) notify('item/completed', { turnId, item: { type: 'commandExecution', status: 'completed' } });
    if (tail !== 'completed') notify('turn/completed', { turn: { id: turnId, status: tail,
      ...(tail === 'failed' && { error: { message: 'fixture later error', codexErrorInfo: 'unauthorized' } }) } });

    const partial = await advance(opened);
    assert.equal(partial.status, 'unknown');
    assert.equal(partial.provisionalTerminal, 'completed');
    assert.ok(partial.notices.includes('eventMore'));
    assert.equal(partial.nativeError, true);
    assert.equal(partial.nativeErrorDetails.reason, 'serviceUnavailable');
    assert.equal(partial.nativeErrorDetails.httpStatusCode, 503);

    const drained = await advance(partial);
    for (const snapshot of [drained, await advance(drained)]) {
      assert.equal(snapshot.status, tail === 'completed' ? 'completed' : 'unknown');
      assert.equal(snapshot.notices.includes('conflictingStatus'), tail !== 'completed');
      assert.ok(!snapshot.notices.includes('eventMore'));
      assert.equal(snapshot.nativeError, tail !== 'completed');
      assert.deepEqual(snapshot.nativeErrorDetails, tail === 'completed' ? undefined : partial.nativeErrorDetails);
    }
  }
});

test('progress preserves errors when a Thread is isolated while reading completed Turn history', { timeout: 10000 }, async t => {
  const nativeProtocol = { ...protocol, notification: (method, params) =>
    protocol.notification(method, params) && (method !== 'item/completed' || params.item !== undefined) };
  const { bridge, connection, a, call, start } = await fixture(t, { nativeProtocol });
  const threadId = await start(a);
  const { result: { turn: { id: turnId } } } = await call('turn/start', { threadId, input: turnInput });
  const scope = { epoch: 'e', threadId, turnId };
  const opened = await bridge.progress(scope);
  const reached = Promise.withResolvers(), history = Promise.withResolvers();
  const original = connection.request.bind(connection);
  t.mock.method(connection, 'request', (method, params, guard, lane) => {
    if (method !== 'thread/items/list') return original(method, params, guard, lane);
    reached.resolve(params.turnId);
    return { promise: history.promise };
  });
  connection.emit('notification', { method: 'error', params: { threadId, turnId, willRetry: false,
    error: { message: 'fixture provider error', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } } } });
  connection.complete(threadId, turnId);

  const reading = bridge.progress({ ...scope, ...progressPosition(opened) });
  assert.equal(await reached.promise, turnId);
  connection.emit('notification', { method: 'item/completed', params: { threadId, turnId } });
  history.resolve({ result: { data: [], nextCursor: null } });

  const snapshot = await reading;
  assert.equal(typeof snapshot.continuation, 'string');
  const resumed = await bridge.progress({ ...scope, ...progressPosition(snapshot) });
  assert.deepEqual(resumed.events, []);
  for (const view of [snapshot, resumed]) assert.ok(view.notices.includes('threadFault'));
  const errorState = ({ status, nativeError, nativeErrorDetails }) =>
    [status, nativeError, nativeErrorDetails?.reason, nativeErrorDetails?.httpStatusCode];
  const expected = ['unknown', true, 'serviceUnavailable', 503];
  assert.deepEqual([errorState(snapshot), errorState(resumed)], [expected, expected]);
});

test('progress keeps errors when a later page loses events after a completed Turn', async t => {
  const { bridge, connection, a, call, start } = await fixture(t);
  const { read } = await progressSdk(t, bridge);
  for (const truncatedAfterTerminal of [true, false]) {
    const threadId = await start(a);
    const { result: { turn: { id: turnId } } } = await call('turn/start', { threadId, input: turnInput });
    const scope = { epoch: 'e', threadId, turnId };
    const opened = (await read(scope)).structuredContent;
    const advance = async snapshot => (await read({ ...scope, ...progressPosition(snapshot) })).structuredContent;
    const readPage = cursor => bridge.receive({ epoch: scope.epoch, threadId, cursor, limit: 16, waitMs: 0 });
    const initialPage = await readPage();
    const notify = (method, params) => connection.emit('notification', { method, params: { threadId, ...params } });
    const commandFinished = (aggregatedOutput = '') => notify('item/completed', {
      turnId, item: { type: 'commandExecution', status: 'completed', aggregatedOutput }
    });
    if (!truncatedAfterTerminal) commandFinished('x'.repeat(28_000));
    notify('error', { turnId, willRetry: false,
      error: { message: 'fixture provider error', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } } });
    notify('turn/completed', { turn: { id: turnId, status: 'completed' } });
    for (let i = 0; i < 14; i++) commandFinished();
    if (truncatedAfterTerminal) commandFinished('x'.repeat(28_000));

    const firstPage = await readPage(initialPage.nextCursor);
    const lastPage = await readPage(firstPage.nextCursor);
    assert.equal(firstPage.hasMore, true);
    assert.equal(firstPage.gap, !truncatedAfterTerminal);
    assert.equal(lastPage.hasMore, false);
    assert.equal(lastPage.gap, truncatedAfterTerminal);

    const snapshot = await advance(opened);
    assert.ok(snapshot.notices.includes('eventTruncated'));
    for (const view of [snapshot, await advance(snapshot)]) {
      assert.ok(!view.notices.includes('eventMore'));
      assert.equal(view.status, truncatedAfterTerminal ? 'unknown' : 'completed');
      assert.equal(view.provisionalTerminal, truncatedAfterTerminal ? 'completed' : undefined);
      assert.equal(view.nativeError, truncatedAfterTerminal);
      assert.equal(view.nativeErrorDetails?.httpStatusCode, truncatedAfterTerminal ? 503 : undefined);
    }
  }
});

test('F01-R01 progress advances past a page without the scoped Turn', async t => {
  const { bridge, connection, a, call, start } = await fixture(t);
  const threadId = await start(a);
  const first = await call('turn/start', { threadId, input: turnInput });
  const scope = { epoch: 'e', threadId, turnId: first.result.turn.id };
  const opened = await bridge.progress(scope);
  const raw = await bridge.receive({ epoch: 'e', threadId, waitMs: 0 });
  const hold = Promise.withResolvers(), final = Promise.withResolvers();
  const request = connection.request.bind(connection);
  let itemReads = 0;
  connection.request = (method, params, guard) => {
    if (method === 'thread/turns/list') return { promise: hold.promise };
    if (method === 'thread/items/list') { itemReads++; return { promise: final.promise }; }
    return request(method, params, guard);
  };
  bridge.waitMs = 15;
  for (let i = 0; i < 16; i++) connection.emit('notification', { method: 'item/completed', params: {
    threadId, turnId: 'unrelated', item: { type: 'commandExecution', status: 'completed' }
  } });
  connection.complete(threadId, scope.turnId);
  const firstPage = await bridge.receive({ epoch: 'e', threadId, cursor: raw.nextCursor, limit: 16, waitMs: 0 });
  assert.equal(firstPage.hasMore, true);
  const repeated = await bridge.progress({ ...scope, ...progressPosition(opened) });
  assert.equal(repeated.state, 'ready');
  assert.equal(repeated.status, 'completed');
  assert.ok(repeated.notices.includes('historyPending'));
  hold.resolve({ result: { data: [] } });
  const second = await bridge.progress({ ...scope, cursor: repeated.cursor, continuation: repeated.continuation });
  assert.equal(second.status, 'completed');
  assert.ok(second.notices.includes('historyPending'));
  assert.equal(itemReads, 1);
  final.resolve({ result: { data: [{ turnId: scope.turnId, item: { type: 'agentMessage', phase: 'final_answer', text: 'done' } }] } });
  await new Promise(resolve => setImmediate(resolve));
  const next = await bridge.progress({ ...scope, cursor: second.cursor, continuation: second.continuation });
  assert.equal(next.status, 'completed');
  assert.deepEqual(next.events, []);
  assert.equal(next.result.text, 'done');
  assert.equal(itemReads, 1);
});

test('F01-R02 progress collects the original admitted history receipt without dispatching a replacement', { timeout: 10000 }, async t => {
  const { bridge, connection, a, start } = await fixture(t);
  const threadId = await start(a);
  const scope = { epoch: 'e', threadId, turnId: 'late-turn' };
  const holds = [];
  const dispatched = Promise.withResolvers();
  const request = connection.request.bind(connection);
  connection.request = (method, params, guard) => {
    if (method === 'thread/items/list') return { promise: Promise.resolve({ result: { data: [] } }) };
    if (method !== 'thread/turns/list') return request(method, params, guard);
    const next = Promise.withResolvers();
    holds.push(next);
    dispatched.resolve(next);
    return { promise: next.promise };
  };
  bridge.waitMs = 15;
  const first = await bridge.progress(scope);
  assert.ok(first.notices.includes('historyPending'));
  (await dispatched.promise).resolve({ result: { data: [{ id: scope.turnId, status: 'completed' }] } });
  await new Promise(resolve => setImmediate(resolve));
  const second = await bridge.progress({ ...scope, ...(first.cursor && { cursor: first.cursor }),
    ...(first.continuation && { continuation: first.continuation }) });
  assert.equal(holds.length, 1);
  assert.equal(second.status, 'completed');
});

test('F01-R02 concurrent history continuations resume the second or smaller page at its original position', async t => {
  for (const smaller of [false, true]) {
    const { bridge, connection, a, start } = await fixture(t);
    const threadId = await start(a);
    const scope = { epoch: 'e', threadId, turnId: 'historical' };
    const page = Promise.withResolvers(), final = Promise.withResolvers(), reads = [];
    const request = connection.request.bind(connection);
    connection.request = (method, params, guard) => {
      if (method !== 'thread/turns/list' && method !== 'thread/items/list') return request(method, params, guard);
      reads.push({ method, ...params });
      if (method === 'thread/items/list') return { promise: final.promise };
      if (params.cursor || params.limit === 1) return { promise: page.promise };
      return { promise: Promise.resolve({ result: smaller
        ? { data: [{ id: 'large', status: 'completed', extra: 'x'.repeat(140_000) }], nextCursor: null }
        : { data: [{ id: 'different', status: 'completed' }], nextCursor: 'p2' } }) };
    };
    // The second page is deliberately unresolved. Allow the real filesystem
    // scope checks to finish before this test's receipt deadline under load.
    bridge.waitMs = 125;
    const first = await bridge.progress(scope);
    assert.equal(first.status, 'unknown');
    assert.equal(first.state, 'unverified');
    assert.equal(first.notices.includes('historyPartial'), smaller);
    assert.deepEqual(reads.map(p => [p.limit, p.cursor]), [[8, undefined], smaller ? [1, undefined] : [8, 'p2']]);
    const args = { ...scope, cursor: first.cursor, continuation: first.continuation };
    const stillPending = await Promise.all([bridge.progress(args), bridge.progress(args)]);
    assert.ok(stillPending.every(x => x.notices.includes('historyPending')));
    assert.equal(reads.length, 2);
    page.resolve({ result: { data: [{ id: scope.turnId, status: 'failed' }], nextCursor: null } });
    await new Promise(resolve => setImmediate(resolve));
    const [second, duplicate] = await Promise.all([bridge.progress(args), bridge.progress(args)]);
    assert.equal(second.status, 'failed');
    assert.equal(duplicate.status, 'failed');
    assert.equal(reads.length, 3);
    assert.equal(reads.at(-1).turnId, scope.turnId);
    final.resolve({ result: { data: [] } });
    await new Promise(resolve => setImmediate(resolve));
    for (const card of [second, duplicate]) {
      const third = await bridge.progress({ ...scope, cursor: card.cursor, continuation: card.continuation });
      assert.equal(third.status, 'failed');
      assert.ok(!third.notices.includes('historyPending'));
    }
    assert.equal(reads.length, 3);
  }
});

test('F01-R02 rejects forged, wrong-scope and stale-generation continuations and raw receipt IDs', async t => {
  const { bridge, connection, a, b, call, start } = await fixture(t, { nativeProtocol: releaseProtocol() });
  const threadId = await start(a), otherThread = await start(b);
  const write = await call('turn/start', { threadId: otherThread, input: turnInput });
  const scope = { epoch: 'e', threadId, turnId: 'historical' };
  const hold = Promise.withResolvers(), dispatched = Promise.withResolvers();
  const request = connection.request.bind(connection);
  let reads = 0;
  connection.request = (method, params, guard) => {
    if (method === 'thread/turns/list') {
      reads++;
      dispatched.resolve();
      return { promise: hold.promise };
    }
    return request(method, params, guard);
  };
  const originalWait = bridge.waitMs;
  bridge.waitMs = 15;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const opening = bridge.progress(scope);
  await dispatched.promise;
  t.mock.timers.tick(15);
  const card = await opening;
  t.mock.timers.reset();
  bridge.waitMs = originalWait;
  const args = { ...scope, cursor: card.cursor, continuation: card.continuation };
  const [body, tag] = card.continuation.split('.');
  const forged = JSON.parse(Buffer.from(body, 'base64url'));
  forged.history.rpcId = write.rpcId;
  for (const invalid of [
    { ...args, continuation: Buffer.from(JSON.stringify(forged)).toString('base64url') + '.' + tag },
    { ...args, continuation: write.rpcId },
    { ...args, continuation: 'b'.repeat(16385) },
    { ...args, epoch: 'obsolete' }, { ...args, turnId: 'other' }, { ...args, threadId: otherThread },
    { ...args, cursor: undefined }
  ]) await assert.rejects(bridge.progress(invalid), { code: 'scopeRejected' });
  await assert.rejects(bridge.progress({ ...scope, rpcId: write.rpcId }), /Unsupported Bridge parameter/);
  assert.throws(() => bridge.ledger.receiveProgress({ epoch: 'e', rpcId: write.rpcId, method: 'thread/turns/list',
    params: { threadId, limit: 8 } }, { turnId: scope.turnId }), /Invalid progress history receipt/);
  assert.equal(reads, 1);
  hold.resolve({ result: { data: [] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await call('thread/unsubscribe', { threadId })).state, 'ok');
  assert.equal((await call('thread/resume', { threadId })).state, 'ok');
  const dispatchCount = connection.history.length;
  await assert.rejects(bridge.progress(args), { code: 'scopeRejected' });
  assert.equal(reads, 1);
  assert.equal(connection.history.length, dispatchCount);
});

test('F01-R02 a verified evicted receipt retries exactly its original bounded query', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { bridge, connection, a, start } = await fixture(t, { rpcLedgerOptions: { queryRetentionMs: 20 } });
  const scope = { epoch: 'e', threadId: await start(a), turnId: 'historical' };
  const hold = Promise.withResolvers(), request = connection.request.bind(connection), reads = [];
  connection.request = (method, params, guard) => {
    if (method !== 'thread/turns/list') return request(method, params, guard);
    reads.push({ ...params });
    return { promise: reads.length === 1 ? hold.promise : Promise.resolve({ result: { data: [] } }) };
  };
  bridge.waitMs = 15;
  const first = await bridge.progress(scope);
  hold.resolve({ result: { data: [] } });
  await new Promise(resolve => setImmediate(resolve));
  now += 21;
  const args = { ...scope, cursor: first.cursor, continuation: first.continuation };
  const expired = await Promise.all([bridge.progress(args), bridge.progress(args)]);
  assert.ok(expired.every(view => view.notices.includes('historyExpired') && !view.notices.includes('historyPending')));
  assert.ok(expired.every(view => view.state === 'unverified' && view.continuation && !view.notices.includes('eventMore')));
  assert.deepEqual(reads, [reads[0], reads[0]]);
  now += 1_800_001;
  await assert.rejects(bridge.progress(args), /Progress continuation expired/);
  assert.equal(reads.length, 2);
});

test('MCP forwards only the supplied text per Thread and scoped history exposes a stale brief', async t => {
  const { bridge, connection, a, start } = await fixture(t);
  const server = buildMcp(bridge);
  const client = new Client({ name: 'handoff-fixture', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverSide);
  await client.connect(clientSide);
  const tool = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
  const current = 'Revision 2\n只核对文档。  不修改文件。';
  const stale = current.replace('Revision 2', 'Revision 1');
  let original;
  for (const [role, body] of [['author', current], ['reader', stale]]) {
    const threadId = await start(a);
    const input = [{ type: 'text', text: body }, { type: 'text', text: role }];
    const request = { expectedEpoch: 'e', requestKey: role, params: { threadId, input } };
    const receipt = await tool('codex_turn_start', request);
    assert.equal(receipt.state, 'ok');
    const turnId = receipt.result.turn.id;
    const sent = connection.history.find(row => row.method === 'turn/start' && row.p.threadId === threadId);
    assert.deepEqual(sent.p.input, input);
    // Simulate the native history item using the actual outbound payload.
    connection.threads.get(threadId).turns = [{ id: turnId, items: [
      { type: 'userMessage', content: sent.p.input }
    ] }];
    const page = await tool('codex_thread_query', { method: 'thread/items/list', expectedEpoch: 'e', params: { threadId, turnId } });
    assert.equal(page.state, 'ok');
    const [row] = page.result.data;
    assert.equal(row.turnId, turnId);
    assert.deepEqual(row.item.content, input);
    assert.equal(row.item.content[0].text === current, role === 'author');
    if (body === current) original = { threadId, turnId };
    if (body === stale) {
      const changed = { ...request, params: { threadId, input: [{ type: 'text', text: current }, input[1]] } };
      assert.deepEqual((await tool('codex_turn_start', changed)).error, { code: 'requestRejected', message: 'Request key conflict' });
    }
  }
  assert.equal(connection.history.filter(row => row.method === 'turn/start').length, 2);
  // The host supplies the reference and delta. Bridge never expands them into a brief.
  const { threadId, turnId } = original;
  connection.complete(threadId, turnId);
  const digest = createHash('sha256').update(current).digest('hex');
  const delta = [{ type: 'text', text: `${threadId}/${turnId} revision 2 ${digest}\nCandidate B: check the changed link. Report its target.` }];
  const followup = await tool('codex_turn_start', { expectedEpoch: 'e', requestKey: 'delta',
    params: { threadId, input: delta } });
  assert.equal(followup.state, 'ok');
  const sent = connection.history.filter(row => row.method === 'turn/start').at(-1).p;
  assert.equal(sent.threadId, threadId);
  assert.deepEqual(sent.input, delta);
  const next = followup.result.turn.id;
  connection.threads.get(threadId).turns.push({ id: next, items: [{ type: 'userMessage', content: sent.input }] });
  for (const [id, expected] of [[turnId, current], [next, delta[0].text]]) {
    const page = await tool('codex_thread_query', { method: 'thread/items/list', expectedEpoch: 'e', params: { threadId, turnId: id } });
    assert.equal(page.result.data[0].item.content[0].text, expected);
  }
  assert.equal(connection.history.filter(row => row.method === 'turn/start').length, 3);
});

test('the monitoring handoff without a fallback remains visible in history and cannot yield invented steps', async t => {
  const deviceId = 'a'.repeat(64);
  const { bridge, connection, a, start } = await fixture(t, { deviceId });
  const sdk = await progressSdk(t, bridge);
  const threadId = await start(a);
  const input = [{ type: 'text', text: '观察 CPU 两分钟。不修改文件。用原生计划记录并更新“采集两分钟数据”“分析趋势及异常”两个阶段。' }];
  const accepted = await sdk.client.callTool({ name: 'codex_turn_start', arguments: {
    expectedEpoch: 'e', expectedDeviceId: deviceId, requestKey: 'monitoring', params: { threadId, input }
  } });
  assert.equal(accepted.structuredContent.state, 'ok');
  const { scope } = accepted.structuredContent.card;
  const sent = connection.history.find(row => row.method === 'turn/start');
  assert.deepEqual(sent.p.input, input);
  assert.equal((await sdk.read(scope)).structuredContent.activeTurnVerified, true);

  const userMessage = { id: 'monitoring-input', type: 'userMessage', content: sent.p.input };
  const prose = { id: 'monitoring-prose', type: 'agentMessage', phase: 'commentary',
    text: 'update_plan 不可用。\n1. 采集两分钟数据\n2. 分析趋势及异常' };
  connection.emit('notification', { method: 'item/completed', params: { threadId, turnId: scope.turnId, item: prose } });
  connection.threads.get(threadId).turns = [{ id: scope.turnId, status: 'completed', items: [userMessage, prose] }];
  connection.complete(threadId, scope.turnId);
  const page = await sdk.query({ method: 'thread/items/list', expectedEpoch: scope.epoch, expectedDeviceId: deviceId,
    params: { threadId, turnId: scope.turnId } });
  assert.deepEqual(page.structuredContent.result.data.map(row => row.item), [userMessage, prose]);
  const done = (await sdk.read(scope)).structuredContent;
  assert.equal(done.status, 'completed');
  for (const key of ['plan', 'reportedSteps', 'historicalReportedSteps']) assert.equal(done[key], undefined);
  assert.equal(connection.history.filter(row => row.method === 'turn/start').length, 1);
  assert.deepEqual(connection.sent, []);
});

test('scoped input and passing checks expose different kinds of drift from a confirmed method', async t => {
  const assignment = 'Normalize the report label within the confirmed requirements.';
  const approved = 'Revision 2\r\n\r\n规范报告标题。  \r\nUse formatLabel from format.mjs directly. Do not add a wrapper. Change only report.mjs.\r\n';
  const approvedDigest = createHash('sha256').update(approved, 'utf8').digest('hex');
  const approvedSource = 'import { formatLabel } from "./format.mjs";\nexport const reportLabel = formatLabel;\n';
  const duplicateSource = 'export const reportLabel = value => value.trim();\n';
  for (const [name, document, source, sameVersion, followsMethod] of [
    ['confirmed original and required method', approved, approvedSource, true, true],
    ['document missing', undefined, duplicateSource, false, false],
    ['document incomplete', approved.slice(0, approved.indexOf('Do not')), approvedSource, false, true],
    ['document version conflicts', approved.replace('Revision 2', 'Revision 3'), approvedSource, false, true],
    ['execution violates a prohibition', approved, duplicateSource, true, false],
  ]) {
    await t.test(name, async t => {
      const deviceId = 'a'.repeat(64);
      const { bridge, connection, a, start } = await fixture(t, { deviceId });
      const sdk = await progressSdk(t, bridge);
      const threadId = await start(a);
      const input = [{ type: 'text', text: assignment }];
      if (document !== undefined) input.push({ type: 'text', text: document });
      const { structuredContent: receipt } = await sdk.client.callTool({ name: 'codex_turn_start', arguments: {
        expectedEpoch: 'e', expectedDeviceId: deviceId, requestKey: 'report', params: { threadId, input }
      } });
      assert.equal(receipt.state, 'ok');
      const { scope } = receipt.card;
      const original = connection.history.find(entry => entry.method === 'turn/start').p.input;
      assert.deepEqual(original, input);

      // Both small implementations pass the same functional check in a temporary workspace.
      const candidate = join(a, 'report.mjs');
      await writeFile(join(a, 'format.mjs'), 'export const formatLabel = value => value.trim();\n');
      await writeFile(candidate, source);
      const { reportLabel } = await import(pathToFileURL(candidate).href);
      assert.equal(reportLabel(' Weekly report '), 'Weekly report');
      const check = { id: 'functional-check', type: 'commandExecution', status: 'completed', exitCode: 0 };
      const claimed = { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Implemented the approved method.' };
      connection.threads.get(threadId).turns = [{ id: scope.turnId, status: 'completed', items: [
        { id: 'input', type: 'userMessage', content: original }, check, claimed
      ] }];
      connection.emit('notification', { method: 'item/completed', params: { threadId, turnId: scope.turnId, item: check } });
      connection.complete(threadId, scope.turnId);

      const { structuredContent: history } = await sdk.query({ method: 'thread/items/list', expectedEpoch: scope.epoch,
        expectedDeviceId: deviceId, params: { threadId, turnId: scope.turnId } });
      const [actual, outcome, report] = history.result.data.map(row => row.item);
      assert.deepEqual(actual.content, input);
      const readback = actual.content[1]?.text;
      const digest = readback === undefined ? undefined : createHash('sha256').update(readback, 'utf8').digest('hex');
      assert.equal(digest === approvedDigest, sameVersion);
      assert.equal(outcome.exitCode, 0);
      assert.equal(report.text, claimed.text);
      assert.equal((await sdk.read(scope)).structuredContent.status, 'completed');
      assert.equal((await readFile(candidate, 'utf8')) === approvedSource, followsMethod);
      assert.equal(connection.history.filter(entry => entry.method === 'turn/start').length, 1);
    });
  }
});

test('model catalog pages stay scoped and Thread reads do not invent model evidence', async t => {
  const { bridge, connection, a, start } = await fixture(t);
  const entry = { model: 'other', supportedReasoningEfforts: [{ reasoningEffort: 'future-effort' }] };
  connection.modelPage = ({ cursor }) => cursor === 'page2' ? { data: [entry], nextCursor: null }
    : { data: [{ model: 'first', isDefault: true }], nextCursor: 'page2' };
  const list = (expectedEpoch, cursor) => bridge.query({ method: 'model/list', expectedEpoch, params: cursor ? { cursor } : {} });
  const first = (await list('e')).result;
  assert.equal(first.data[0].isDefault, true);
  assert.equal(first.nextCursor, 'page2');
  await assert.rejects(list('old', first.nextCursor), /epoch/i);
  assert.deepEqual((await list('e', first.nextCursor)).result, { data: [entry], nextCursor: null });
  assert.deepEqual(connection.history.map(row => row.method), ['model/list', 'model/list']);

  const threadId = await start(a);
  const read = async () => (await bridge.query({ method: 'thread/read', expectedEpoch: 'e', params: { threadId } })).result.thread;
  assert.equal((await read()).model, undefined);
  Object.assign(connection.threads.get(threadId), { model: 'observed', reasoningEffort: 'low' });
  const observed = await read();
  assert.equal(observed.model, 'observed');
  assert.equal(observed.reasoningEffort, 'low');
  assert.equal(connection.history.some(row => row.method === 'turn/start'), false);
});

test('minimal start parameters dispatch once and unsupported fields never reach native writes', async t => {
  const { bridge, connection, a, call } = await fixture(t);
  const writes = () => connection.history.filter(row => ['thread/start', 'thread/resume', 'turn/start'].includes(row.method));
  const rejected = await call('thread/start', { cwd: a, model: 'fixture-model' });
  assert.equal(rejected.error.code, 'requestRejected');
  for (const method of ['thread/start', 'thread/resume']) {
    await assert.rejects(bridge.call({ method, expectedEpoch: 'e', expectedAdmissionGeneration: 'old',
      requestKey: method, params: method === 'thread/start' ? { cwd: a } : { threadId: 'existing' } }), { code: 'scopeRejected' });
  }
  assert.deepEqual(writes(), []);
  assert.equal(connection.threads.size, 0);
  const threadId = (await call('thread/start', { cwd: a, ephemeral: false })).result.thread.id;
  const invalid = await call('turn/start', { threadId, input: [{ ...turnInput[0], text_elements: [] }] });
  assert.equal(invalid.error.code, 'requestRejected');
  assert.deepEqual(writes().map(row => row.method), ['thread/start']);
  assert.equal(connection.threads.get(threadId).status.type, 'idle');
  assert.equal((await call('turn/start', { threadId, input: turnInput })).state, 'ok');
  assert.deepEqual(writes().map(row => row.method), ['thread/start', 'turn/start']);
  assert.deepEqual(writes()[1].p.input, turnInput);
});

test('Turn dispatch validates task settings and sends normalized Plan and Default overrides on idle Threads', async t => {
  const fields = new Map(protocolFields);
  fields.set('turn/start', new Set([...fields.get('turn/start'), 'model', 'effort', 'collaborationMode']));
  fields.set('collaborationMode/list', new Set());
  const requests = [];
  const nativeProtocol = {
    ...protocol, fields, params: (method, params) => {
      if (method === 'turn/start') requests.push(params);
      return Object.keys(params).every(key => fields.get(method)?.has(key));
    }
  };
  const { connection, a, call, start } = await fixture(t, { nativeProtocol });
  const threadId = await start(a);
  const input = { threadId, input: turnInput };
  const model = 'catalog-model', effort = 'catalog-effort';
  for (const invalid of [{ effort: 'hight' },
    { collaborationMode: { mode: 'plan', settings: { model, reasoning_effort: 'hight' } } }]) {
    const rejected = await call('turn/start', { ...input, ...invalid });
    assert.equal(rejected.error.code, 'requestRejected');
    assert.match(rejected.error.message, /hight.*"high".*model\/list/);
  }
  assert.equal(connection.history.some(row => row.method === 'turn/start'), false);
  const ordinary = await call('turn/start', { ...input, model, effort });
  assert.equal(ordinary.state, 'ok');
  assert.deepEqual(connection.history.at(-1).p, requests[0]);
  assert.equal(requests[0].model, model);
  assert.equal(requests[0].effort, effort);
  connection.complete(threadId, ordinary.result.turn.id);

  const rejected = await call('turn/start', {
    ...input, model, collaborationMode: { mode: 'plan', settings: { developer_instructions: 'custom' } }
  });
  assert.equal(rejected.error.code, 'requestRejected');
  assert.equal(requests.length, 1);
  assert.equal(connection.history.filter(({ method }) => method === 'turn/start').length, 1);

  const review = { model: 'review-model', effort: 'xhigh' };
  const plan = await call('turn/start', { ...input, ...review, collaborationMode: { mode: 'plan', settings: {} } });
  assert.equal(plan.state, 'ok');
  const native = requests[1];
  assert.deepEqual(connection.history.at(-1).p, native);
  assert.equal(native.cwd, a);
  assert.deepEqual(native.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.equal(native.approvalPolicy, 'on-request');
  assert.deepEqual(native.collaborationMode, {
    mode: 'plan', settings: { model: review.model, reasoning_effort: review.effort, developer_instructions: null }
  });
  assert.equal(Object.hasOwn(native, 'model') || Object.hasOwn(native, 'effort'), false);

  const next = { ...input, model, effort, collaborationMode: { mode: 'default', settings: {} } };
  assert.equal((await call('turn/start', next)).state, 'error');
  assert.equal(connection.history.filter(row => row.method === 'turn/start').length, 2);
  connection.complete(threadId, plan.result.turn.id);
  const restored = await call('turn/start', next);
  assert.equal(restored.state, 'ok');
  assert.equal(connection.history.at(-1).p.threadId, threadId);
  assert.deepEqual(connection.history.at(-1).p.collaborationMode, {
    mode: 'default', settings: { model, reasoning_effort: effort, developer_instructions: null }
  });
  assert.equal(connection.history.filter(row => row.method === 'turn/start').length, 3);
  connection.complete(threadId, restored.result.turn.id);
  for (const requested of ['high', 'medium']) {
    const receipt = await call('turn/start', { ...input, model, effort: requested });
    assert.equal(receipt.state, 'ok');
    assert.equal(connection.history.at(-1).p.effort, requested);
    connection.complete(threadId, receipt.result.turn.id);
  }
});

test('bounded history sends stable native defaults and validates pagination fields once', async t => {
  const fields = new Map(protocolFields);
  fields.set('thread/resume', new Set([...fields.get('thread/resume'), 'excludeTurns']));
  fields.set('thread/turns/list', new Set([...fields.get('thread/turns/list'), 'itemsView']));
  const checked = [];
  const nativeProtocol = { ...protocol, fields, params: (method, params) => {
    checked.push({ method, params });
    return Object.keys(params).every(k => fields.get(method)?.has(k)) &&
      (!Object.hasOwn(params, 'sortDirection') || ['asc', 'desc'].includes(params.sortDirection)) &&
      (!Object.hasOwn(params, 'itemsView') || ['notLoaded', 'summary', 'full'].includes(params.itemsView));
  } };
  const { bridge, connection, a, call } = await fixture(t, { nativeProtocol });
  const threadId = 'saved';
  connection.threads.set(threadId, { id: threadId, cwd: a, status: { type: 'idle' }, turns: [{ id: 't1', items: [] }] });
  const query = (method, params = {}) => bridge.query({ method, expectedEpoch: 'e', params: { threadId, ...params } });
  assert.equal((await query('thread/read')).state, 'ok');
  const readDefault = connection.history.filter(x => x.method === 'thread/read').map(x => x.p.includeTurns);
  assert.equal((await query('thread/read', { includeTurns: true })).state, 'ok');
  assert.equal(connection.history.at(-1).p.includeTurns, true);
  assert.equal((await call('thread/resume', { threadId })).state, 'ok');
  const excludeTurns = connection.history.at(-1).p.excludeTurns;
  connection.threads.get(threadId).turns = [{ id: 't1', items: [] }];
  const pagination = [];
  for (const method of ['thread/turns/list', 'thread/items/list']) {
    const scope = method === 'thread/items/list' ? { turnId: 't1' } : {};
    for (const sortDirection of [undefined, 'asc', 'desc', 'ascending', 'descending']) {
      const params = { ...scope, ...(sortDirection === undefined ? {} : { sortDirection, cursor: 'native-anchor' }) };
      const valid = sortDirection === undefined || sortDirection.length <= 4;
      const dispatched = connection.history.filter(x => x.method === method).length;
      const validations = checked.filter(x => x.method === method).length;
      const outcome = await query(method, params);
      pagination.push({ method, sortDirection, state: outcome.state,
        validations: checked.filter(x => x.method === method).length - validations,
        dispatches: connection.history.filter(x => x.method === method).length - dispatched,
        itemsView: outcome.state === 'ok' ? connection.history.at(-1).p.itemsView : undefined,
        cursor: outcome.state === 'ok' ? connection.history.at(-1).p.cursor : undefined,
        expected: { state: valid ? 'ok' : 'error', dispatches: Number(valid),
          itemsView: valid && method === 'thread/turns/list' ? 'summary' : undefined, cursor: valid ? params.cursor : undefined } });
    }
  }
  const views = [];
  for (const itemsView of ['notLoaded', 'summary', 'full', 'invalid']) {
    const outcome = await query('thread/turns/list', { itemsView });
    views.push([outcome.state, outcome.state === 'ok' ? connection.history.at(-1).p.itemsView : undefined]);
  }
  assert.deepEqual({ readDefault, excludeTurns, views,
    pagination: pagination.map(({ expected, ...observed }) => observed) }, {
    readDefault: [false, false], excludeTurns: true,
    views: [['ok', 'notLoaded'], ['ok', 'summary'], ['ok', 'full'], ['error', undefined]],
    pagination: pagination.map(({ method, sortDirection, expected }) => ({ method, sortDirection, validations: 1, ...expected }))
  });
  assert.equal((await query('thread/items/list', { turnId: 't1', deferOutput: {} })).state, 'error');
  const unsupported = await fixture(t);
  unsupported.connection.threads.set(threadId, { id: threadId, cwd: unsupported.a, status: { type: 'idle' }, turns: [] });
  const older = params => unsupported.bridge.query({ method: 'thread/turns/list', expectedEpoch: 'e', params: { threadId, ...params } });
  assert.equal((await older({})).state, 'ok');
  assert.equal(Object.hasOwn(unsupported.connection.history.at(-1).p, 'itemsView'), false);
  assert.equal((await older({ itemsView: 'full' })).state, 'error');
});

test('bounded history retains the input page anchor and stops a limit-one retry loop', async t => {
  const { bridge, connection, a, start } = await fixture(t);
  const threadId = await start(a);
  const payload = 'x'.repeat(70000);
  const request = connection.request.bind(connection);
  t.mock.method(connection, 'request', (method, params, guard) => {
    if (method !== 'thread/items/list') return request(method, params, guard);
    const data = Array.from({ length: params.limit ?? 2 }, (_, index) => ({ turnId: params.cursor === 'wrong-scope' ? 'another-turn' : 't',
      item: { type: params.cursor === 'original' ? 'plan' : 'agentMessage', id: `i${index}`,
        text: params.cursor === 'single' ? payload.repeat(2) : payload } }));
    return { promise: Promise.resolve({ result: { data, nextCursor: 'undelivered-next', backwardsCursor: 'undelivered-back' } }) };
  });
  const query = params => bridge.query({ method: 'thread/items/list', expectedEpoch: 'e', params: { threadId, turnId: 't', ...params } });
  for (const params of [{}, { cursor: 'original', sortDirection: 'desc', limit: 2 }]) {
    const partial = await query(params);
    assert.equal(partial.state, 'partial');
    assert.equal(partial.truncated, true);
    assert.ok(partial.originalBytes > 140000);
    assert.equal(Object.hasOwn(partial, 'result'), false);
    assert.doesNotMatch(JSON.stringify(partial), /undelivered/);
    assert.equal(partial.recovery.method, 'thread/items/list');
    assert.deepEqual(partial.recovery.params, { threadId, turnId: 't', ...params, limit: 1 });
    const smaller = await query(partial.recovery.params);
    assert.equal(smaller.result.data.length, 1);
    assert.deepEqual(smaller.result.data[0], { turnId: 't',
      item: { type: params.cursor ? 'plan' : 'agentMessage', id: 'i0', text: payload } });
    assert.equal(smaller.result.nextCursor, 'undelivered-next');
  }
  const single = await query({ cursor: 'single', limit: 1 });
  assert.equal(single.state, 'partial');
  assert.equal(single.recovery.params, undefined);
  assert.deepEqual(single.recovery.anchor, { threadId, turnId: 't', cursor: 'single', limit: 1 });
  assert.match(single.recovery.message, /cannot be retrieved in full remotely/i);
  const foreign = await query({ cursor: 'wrong-scope', limit: 1 });
  assert.equal(foreign.state, 'error');
  assert.equal(foreign.result, undefined);
});

test('bounded history retains validated oversized write receipts and same-key replay', async t => {
  const { bridge, a, connection, call, tempArtifactsDir } = await fixture(t, { artifactRootName: 'artifacts' });
  const request = connection.request.bind(connection);
  t.mock.method(connection, 'request', (method, params, guard) => {
    const sent = request(method, params, guard);
    const large = 'x'.repeat(140000);
    return { ...sent, promise: sent.promise.then(reply => {
      if (method === 'thread/start') reply.result.thread.preview = large;
      if (method === 'turn/start') {
        reply.result.turn.items = [{ type: 'agentMessage', id: 'i', text: large }];
        reply.result.thread = { id: 'unverified-unrelated-thread' };
      }
      return reply;
    }) };
  });
  const opened = await call('thread/start', { cwd: a }, 'open');
  const threadId = 'thread-1';
  assert.equal(opened.state, 'ok');
  assert.equal(opened.truncated, true);
  assert.deepEqual(opened.result.thread, { id: threadId, status: { type: 'idle' } });
  assert.equal(opened.artifactDirectory, join(tempArtifactsDir, `thread-${createHash('sha256').update(threadId).digest('hex').slice(0, 24)}`));
  assert.deepEqual(await call('thread/start', { cwd: a }, 'open'), opened);
  const params = { threadId, input: turnInput };
  const started = await call('turn/start', params, 'run');
  assert.equal(started.state, 'ok');
  assert.equal(started.truncated, true);
  assert.deepEqual(started.result.turn, { id: 'turn-2', status: 'inProgress' });
  assert.equal(started.threadId, threadId);
  assert.equal(started.artifactDirectory, opened.artifactDirectory);
  assert.doesNotMatch(JSON.stringify(started), /unverified-unrelated-thread/);
  assert.deepEqual(await call('turn/start', params, 'run'), started);
  assert.deepEqual(await bridge.receive({ epoch: 'e', rpcId: started.rpcId }), started);
  assert.equal(connection.history.filter(x => x.method === 'turn/start').length, 1);
});

test('large encoded handoffs cross MCP and the RPC ledger', async t => {
  const { bridge, connection, a, start } = await fixture(t);
  const threadId = await start(a), token = randomUUID();
  const http = await startMcp({ bridge, token, port: 0 });
  t.after(() => { http.close(); http.closeAllConnections(); });
  const url = `http://127.0.0.1:${http.address().port}/mcp`;
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-codex-bridge-token': token };
  let id = 0;
  const exchange = (input, requestKey) => ({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name: 'codex_turn_start',
    arguments: { expectedEpoch: 'e', requestKey, params: { threadId, input } } } });
  const wire = request => Buffer.from(JSON.stringify(request));
  const turnWrites = () => connection.history.filter(record => record.method === 'turn/start');
  const send = async (bytes, chunked) => {
    const split = bytes.indexOf(Buffer.from('核')) + 1;
    const parts = [bytes.subarray(0, split), bytes.subarray(split)];
    const options = chunked ? { duplex: 'half', body: (async function* () { yield* parts; })() } : { body: bytes };
    const res = await fetch(url, { method: 'POST', headers, ...options });
    assert.equal(res.status, 200);
    return (await res.json()).result.structuredContent;
  };
  for (const bytes of [262143, 262144, 262145, 267514, 620000]) {
    const documents = Array.from({ length: 4 }, (_, index) => ({ type: 'text', text: `核对第 ${index + 1} 份文档\n` }));
    const request = exchange(documents, 'boundary-' + bytes);
    const padding = bytes - wire(request).length;
    // JSON escaping can enlarge valid arguments without making the decoded text too large.
    for (let i = 0; i < documents.length; i++) {
      const units = Math.floor(padding / 6 / documents.length) + (i < Math.floor(padding / 6) % documents.length ? 1 : 0);
      documents[i].text += '\u0001'.repeat(units);
    }
    documents.at(-1).text += 'x'.repeat(padding % 6);
    const encoded = wire(request);
    assert.equal(encoded.length, bytes);
    if (bytes >= 267514) assert(Buffer.byteLength(JSON.stringify(request.params.arguments.params)) > 256 * 1024);
    const before = turnWrites().length;
    const result = await send(encoded, bytes % 2 === 0);
    assert.equal(result.state, 'ok', JSON.stringify(result.error));
    const nativeInput = turnWrites().at(-1).p.input;
    assert.equal(JSON.stringify(nativeInput) === JSON.stringify(documents), true);
    const repeat = await send(encoded, bytes % 2 === 1);
    assert.equal(repeat.rpcId, result.rpcId);
    assert.equal(turnWrites().length, before + 1);
    connection.complete(threadId, result.result.turn.id);
  }
});

test('complete decoded Turn text crosses MCP start and steer without weakening input validation', { timeout: 20000 }, async t => {
  const { bridge, connection, a, start } = await fixture(t);
  const threadId = await start(a), token = randomUUID();
  const http = await startMcp({ bridge, token, port: 0 });
  t.after(() => { http.close(); http.closeAllConnections(); });
  const url = `http://127.0.0.1:${http.address().port}/mcp`;
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-codex-bridge-token': token };
  const nativeLimit = 1 << 20;
  const methods = ['turn/start', 'turn/steer'];
  const writes = () => connection.history.filter(row => methods.includes(row.method));
  const original = connection.request.bind(connection);
  connection.request = (method, params, guard) => {
    if (methods.includes(method) && params.input[0].text.length === nativeLimit + 1) {
      assert.equal(guard(), true);
      connection.history.push({ method, p: params });
      return { promise: Promise.resolve({ error: { code: -32602, message: 'Upstream error text is private',
        data: { input_error_code: 'input_too_large', max_chars: nativeLimit, actual_chars: nativeLimit + 1 } } }) };
    }
    return original(method, params, guard);
  };
  let id = 0;
  async function send(method, input, requestKey, expectedTurnId, chunked = false) {
    const control = method === 'turn/steer';
    const args = { expectedEpoch: 'e', requestKey, params: { threadId, input } };
    if (control) {
      args.method = method;
      args.params.expectedTurnId = expectedTurnId;
    }
    const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call',
      params: { name: control ? 'codex_turn_control' : 'codex_turn_start', arguments: args } }));
    const split = bytes.indexOf(Buffer.from('核')) + 1 || Math.floor(bytes.length / 2);
    const options = chunked ? { duplex: 'half', body: (async function* () { yield bytes.subarray(0, split); yield bytes.subarray(split); })() }
      : { body: bytes };
    const response = await fetch(url, { method: 'POST', headers, ...options });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  }
  const item = text => [{ type: 'text', text }];
  const digest = text => createHash('sha256').update(text).digest('hex');
  const samples = [65535, 65536, 65537].map(length => 'x'.repeat(length));
  samples.push(...[131071, 131072, 131073, 267514, 530000].map(bytes => {
    const text = '核'.repeat(Math.floor(bytes / 3)) + 'x'.repeat(bytes % 3);
    assert.equal(Buffer.byteLength(text), bytes);
    return text;
  }), 'x'.repeat(nativeLimit));
  for (const [index, text] of samples.entries()) {
    let turnId;
    for (const method of methods) {
      const before = writes().length, key = `${method}-${index}`;
      const { structuredContent: accepted } = await send(method, item(text), key, turnId, index % 2 === 0);
      assert.equal(accepted?.state, 'ok', JSON.stringify(accepted?.error));
      if (method === 'turn/start') turnId = accepted.result.turn.id;
      const received = writes().at(-1).p.input;
      assert.equal(received.length, 1);
      assert.equal(Buffer.byteLength(received[0].text), Buffer.byteLength(text));
      assert.equal(digest(received[0].text), digest(text));
      const { structuredContent: repeat } = await send(method, item(text), key, turnId, index % 2 !== 0);
      assert.equal(repeat.rpcId, accepted.rpcId);
      assert.equal(writes().length, before + 1);
    }
    connection.complete(threadId, turnId);
  }
  for (const method of methods) {
    const { structuredContent: active } = method === 'turn/steer' ? await send('turn/start', item('control'), 'active') : {};
    const turnId = active?.result.turn.id;
    const before = writes().length;
    const invalid = [[], item(''), item(123), item('bad\0text'), item('\ud800'),
      [{ type: 'localImage', path: 'fixture' }], [{ type: 'text', text: 'fixture', extra: true }]];
    for (const [index, input] of invalid.entries()) {
      const rejected = await send(method, input, `bad-${method}-${index}`, turnId);
      assert.ok(rejected?.isError || rejected?.structuredContent?.state === 'error');
    }
    assert.equal(writes().length, before);
    const oversized = item('x'.repeat(nativeLimit + 1));
    const rejected = (await send(method, oversized, `over-${method}`, turnId)).structuredContent;
    assert.deepEqual(rejected.error, { category: 'nativeError', code: -32602, reason: 'inputTooLarge',
      message: 'Codex App Server rejected 1048577 input characters. It allows up to 1048576.' });
    assert.equal((await send(method, oversized, `over-${method}`, turnId)).structuredContent.rpcId, rejected.rpcId);
    assert.equal(writes().length, before + 1);
  }
});

test('bounded history measures the real MCP RPC envelope and both HTTP representations', async t => {
  const { bridge, connection, a, start } = await fixture(t);
  const threadId = await start(a);
  const token = 'local-fixture-token'.repeat(2);
  const http = await startMcp({ bridge, token, port: 0 });
  t.after(() => { http.close(); http.closeAllConnections(); });
  let rpcId = 0;
  const mcpQuery = async () => {
    const response = await fetch(`http://127.0.0.1:${http.address().port}/mcp`, { method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-codex-bridge-token': token },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'codex_thread_query',
        arguments: { method: 'thread/read', expectedEpoch: 'e', params: { threadId, includeTurns: true } } } }) });
    assert.equal(response.status, 200);
    const body = await response.text();
    const { content, structuredContent } = JSON.parse(body).result;
    assert.deepEqual(JSON.parse(content[0].text), structuredContent);
    return { envelope: structuredContent, envelopeBytes: Buffer.byteLength(content[0].text), httpBytes: Buffer.byteLength(body) };
  };
  const thread = connection.threads.get(threadId);
  thread.turns = [{ id: 't', items: [{ id: 'i', type: 'agentMessage', text: '' }] }];
  const overhead = (await mcpQuery()).envelopeBytes;
  const limit = 128 * 1024;
  const item = thread.turns[0].items[0];
  const pattern = '🙂"\\\n';
  const unit = Buffer.byteLength(JSON.stringify(pattern)) - 2;
  item.text = pattern.repeat(Math.floor((limit - overhead) / unit)) + 'x'.repeat((limit - overhead) % unit);
  const at = await mcpQuery();
  assert.equal(at.envelope.state, 'ok');
  assert.equal(at.envelopeBytes, limit);
  assert.ok(at.httpBytes > 2 * limit);
  item.text += 'x';
  const above = await mcpQuery();
  assert.equal(above.envelope.state, 'partial');
  assert.equal(above.envelope.originalBytes, limit + 1);
  assert.deepEqual(above.envelope.recovery.params, { threadId, includeTurns: false });
  t.diagnostic(`RPC envelope ${at.envelopeBytes} bytes, HTTP body ${at.httpBytes} bytes; oversized fallback HTTP body ${above.httpBytes} bytes`);
});

test('artifactDirectory is stable Bridge metadata across start, read, RPC lookup and resume', async t => {
  const { bridge, connection, a, call, tempArtifactsDir } = await fixture(t, { artifactRootName: 'temporary artifacts' });
  const expectedPath = id => join(tempArtifactsDir, `thread-${createHash('sha256').update(id).digest('hex').slice(0, 24)}`);
  assert.equal((await bridge.query({ method: 'bridge/status' })).result.tempArtifactsDir, tempArtifactsDir);

  const started = await call('thread/start', { cwd: a });
  const { id } = started.result.thread;
  const other = await call('thread/start', { cwd: a });
  assert.equal(started.artifactDirectory, expectedPath(id));
  assert.equal(other.artifactDirectory, expectedPath(other.result.thread.id));
  assert.notEqual(other.artifactDirectory, started.artifactDirectory);
  assert.equal(Object.hasOwn(started.result, 'artifactDirectory'), false);
  assert.equal(Object.hasOwn(started.result.thread, 'artifactDirectory'), false);
  assert.deepEqual(await bridge.receive({ epoch: 'e', rpcId: started.rpcId }), started);

  const afterStart = connection.history.length;
  const read = await bridge.query({ method: 'thread/read', expectedEpoch: 'e', params: { threadId: id, includeTurns: false } });
  assert.equal(read.state, 'ok');
  assert.deepEqual(read.result, { thread: started.result.thread });
  assert.equal(read.artifactDirectory, started.artifactDirectory);
  assert.ok(connection.history.slice(afterStart).every(({ method, p }) => method === 'thread/read' && p.includeTurns === false));

  const reopenedConnection = new FixtureConnection();
  t.after(() => reopenedConnection.close());
  reopenedConnection.threads.set(id, structuredClone(connection.threads.get(id)));
  const reopened = new Bridge({ connection: reopenedConnection, protocol, boundary: bridge.boundary, idKey });
  const resumed = await reopened.call({ method: 'thread/resume', params: { threadId: id }, expectedEpoch: 'e', requestKey: 'resume' });
  assert.equal(resumed.state, 'ok');
  assert.deepEqual(resumed.result.thread, started.result.thread);
  assert.equal(resumed.artifactDirectory, started.artifactDirectory);
  await assert.rejects(access(tempArtifactsDir), { code: 'ENOENT' });
});

test('artifactDirectory is absent outside successful scoped Thread responses', async t => {
  const unconfigured = await fixture(t);
  const started = await unconfigured.call('thread/start', { cwd: unconfigured.a });
  const read = (bridge, params) => bridge.query({ method: 'thread/read', expectedEpoch: 'e', params });
  const unconfiguredRead = await read(unconfigured.bridge, { threadId: started.result.thread.id, includeTurns: false });
  unconfigured.connection.threads.set('saved', { id: 'saved', cwd: unconfigured.a, status: { type: 'idle' } });
  const unconfiguredResume = await unconfigured.call('thread/resume', { threadId: 'saved' });
  for (const response of [started, unconfiguredRead, unconfiguredResume]) {
    assert.equal(response.state, 'ok');
    assert.equal(Object.hasOwn(response, 'artifactDirectory'), false);
  }
  const { bridge, connection, a, b, outside, call } = await fixture(t, { artifactRootName: 'private-test-secret' });
  const safe = await call('thread/start', { cwd: a });
  const { id } = safe.result.thread;
  assert.match(safe.artifactDirectory, /\[REDACTED\]/);
  assert.doesNotMatch(safe.artifactDirectory, /private-test-secret/);
  connection.threads.set('foreign', { id: 'foreign', cwd: a, otherAccount: true, status: { type: 'idle' } });
  connection.threads.set('outside', { id: 'outside', cwd: outside, status: { type: 'idle' } });
  for (const threadId of ['foreign', 'outside', 'missing']) {
    for (const response of [await read(bridge, { threadId }), await call('thread/resume', { threadId })]) {
      assert.equal(response.state, 'error');
      assert.equal(Object.hasOwn(response, 'artifactDirectory'), false);
    }
  }
  for (const response of [
    await call('thread/start', { cwd: a, artifactDirectory: outside }),
    await call('thread/resume', { threadId: id, artifactDirectory: outside }),
    await read(bridge, { threadId: id, artifactDirectory: outside })
  ]) {
    assert.equal(response.state, 'error');
    assert.equal(Object.hasOwn(response, 'artifactDirectory'), false);
  }
  connection.historyCwd = b;
  const wrongCwd = await read(bridge, { threadId: id, includeTurns: true });
  assert.equal(wrongCwd.state, 'error');
  assert.equal(Object.hasOwn(wrongCwd, 'artifactDirectory'), false);
  connection.historyError = { code: -32600, message: 'fixture native error' };
  const failed = await read(bridge, { threadId: id, includeTurns: true });
  assert.equal(failed.state, 'error');
  assert.equal(failed.error.code, -32600);
  assert.equal(Object.hasOwn(failed, 'artifactDirectory'), false);
  connection.sandboxOverride = 'workspaceWrite';
  const rejected = await call('thread/start', { cwd: a });
  assert.equal(rejected.state, 'unknown');
  assert.equal(Object.hasOwn(rejected, 'artifactDirectory'), false);
  const listed = await bridge.query({ method: 'thread/loaded/list', expectedEpoch: 'e' });
  assert.equal(listed.state, 'ok');
  assert.equal(Object.hasOwn(listed, 'artifactDirectory'), false);
});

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
  const controls = () => connection.history.filter(row => ['turn/steer', 'turn/interrupt'].includes(row.method)).length;
  const before = controls();
  assert.equal((await call('turn/steer', { threadId: x, expectedTurnId: r.result.turn.id, input: turnInput })).state, 'error');
  assert.equal((await call('turn/interrupt', { threadId: x, turnId: r.result.turn.id })).state, 'error');
  assert.equal(controls(), before);
});

test('R20 native account update revokes cached history, cursors and pending approval', async t => {
  const accountEvent = 'account/updated';
  const nativeProtocol = { ...protocol, events: [...protocol.events, accountEvent],
    knowsNotification: method => method === accountEvent,
    notification: (method, params) => method === accountEvent ? params.authMode === null : protocol.notification(method, params) };
  const { bridge, connection, a, call, start } = await fixture(t, { nativeProtocol, confirmLocal: async () => true });
  const threadId = await start(a);
  const turn = await call('turn/start', { threadId, input: turnInput });
  connection.emit('request', nativeRequest(97, threadId, turn.result.turn.id));
  const receive = args => bridge.receive({ epoch: bridge.epoch, waitMs: 0, ...args });
  const saved = await bridge.query({ method: 'thread/read', expectedEpoch: bridge.epoch, params: { threadId } });
  const events = await receive({ threadId });
  assert.equal(saved.state, 'ok');
  assert.ok(events.nextCursor && events.pendingRequests.length === 1);
  const dispatched = Promise.withResolvers();
  const request = connection.request.bind(connection);
  t.mock.method(connection, 'request', (method, params, guard) => {
    if (method !== 'turn/steer') return request(method, params, guard);
    assert.equal(guard(), true);
    dispatched.resolve();
    return { id: 'held', promise: new Promise(() => {}) };
  });
  const writing = call('turn/steer', { threadId, expectedTurnId: turn.result.turn.id, input: turnInput });
  await dispatched.promise;
  connection.threads.get(threadId).otherAccount = true;
  connection.emit('notification', { method: accountEvent, params: { authMode: null } });
  await assert.rejects(bridge.query({ method: 'bridge/collaboration_rules', expectedEpoch: bridge.epoch }), { code: 'scopeRejected' });
  await assert.rejects(receive({ rpcId: saved.rpcId }), { code: 'scopeRejected' });
  await assert.rejects(receive({ threadId, cursor: events.nextCursor }), { code: 'scopeRejected' });
  assert.deepEqual(await bridge.respond({ epoch: bridge.epoch, threadId,
    requestHandle: events.pendingRequests[0].requestHandle, result: { decision: 'accept' } }), { state: 'stale' });
  assert.equal(connection.sent.length, 0);
  const receipt = await writing;
  assert.equal(receipt.state, 'unknown');
  assert.ok(receipt.rpcId);
  assert.ok(!JSON.stringify(receipt).includes(threadId));
});

test('R21 public errors separate scope, pre-dispatch, native failure and private exceptions', async t => {
  const { bridge, connection, a, b, start } = await fixture(t);
  const first = await start(a), second = await start(b);
  const marker = 'synthetic private command and diagnostic';
  const server = buildMcp(bridge);
  const client = new Client({ name: 'diagnostic-fixture', version: '1.0.0' });
  t.after(async () => { await client.close(); await server.close(); });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st); await client.connect(ct);
  const tool = (name, args) => client.callTool({ name, arguments: args });
  const query = (method, params) => tool('codex_thread_query', { method, params, expectedEpoch: bridge.epoch });
  const scope = await query('thread/list', { cwd: join(a, 'not-an-authorized-root') });
  assert.equal(scope.structuredContent.error.code, 'scopeRejected');
  const disallowed = await query('command/exec', {});
  assert.equal(disallowed.isError, true);
  const before = await bridge.receive({ epoch: bridge.epoch, threadId: first, waitMs: 0 });
  const cross = await tool('codex_thread_events', { epoch: bridge.epoch, threadId: second, cursor: before.nextCursor, waitMs: 0 });
  assert.equal(cross.structuredContent.error.code, 'scopeRejected');
  connection.historyError = { code: -32602, message: marker, data: { command: marker } };
  const denied = await query('thread/read', { threadId: first, includeTurns: true });
  assert.deepEqual(denied.structuredContent.error, { category: 'nativeError', code: -32602, message: 'Native request failed' });
  assert.ok(!JSON.stringify(denied).includes(marker));
  t.mock.method(bridge, 'query', async () => { throw new Error(marker); });
  const internal = await tool('codex_runtime_query', { method: 'bridge/status', params: {}, expectedEpoch: bridge.epoch });
  assert.equal(internal.structuredContent.error.code, 'bridgeError');
  assert.ok(!JSON.stringify(internal).includes(marker));
});

test('B2-R2 keeps scoped native preflight errors and masks unverified Thread existence', async t => {
  const { bridge, connection, a, b, outside, start } = await fixture(t);
  const id = await start(a), marker = 'synthetic private error command and token';
  const before = connection.request.bind(connection);
  const nativeFailure = code => ({ error: { code, message: marker, data: { command: marker } } });
  let knownReply, held, listFailure, listPending;
  const sent = [];
  t.mock.method(connection, 'request', (method, params, guard) => {
    sent.push(method);
    if (method === 'thread/read' && params.threadId === id) {
      if (held) return { promise: held.promise };
      if (knownReply) return { promise: Promise.resolve(knownReply) };
    }
    if (method === 'thread/list' && listFailure) return { promise: Promise.resolve(listFailure) };
    if (method === 'thread/list' && listPending) {
      listPending.dispatched.resolve();
      return { promise: listPending.reply.promise };
    }
    return before(method, params, guard);
  });
  const server = buildMcp(bridge), client = new Client({ name: 'metadata-preflight-fixture', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st); await client.connect(ct);
  t.after(async () => { await client.close(); await server.close(); });
  const tool = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!JSON.stringify(result).includes(marker));
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent;
  };
  const read = threadId => tool('codex_thread_query', { method: 'thread/read', expectedEpoch: 'e', params: { threadId } });
  const list = cwd => tool('codex_thread_query', { method: 'thread/list', expectedEpoch: 'e', params: { cwd } });
  for (const code of [-32602, -32603]) {
    knownReply = nativeFailure(code);
    const result = await read(id);
    assert.equal(result.state, 'error');
    assert.deepEqual(result.error, { category: 'nativeError', stage: 'preflight', code, message: 'Native request failed' });
    assert.match(result.rpcId, /^[a-f0-9-]{36}$/);
    assert.deepEqual(sent.splice(0), ['thread/read']);
  }
  knownReply = { result: null };
  assert.equal((await read(id)).error.code, 'nativeResponseInvalid');
  knownReply = { result: { thread: { id, cwd: b, status: { type: 'idle' } } } };
  assert.equal((await read(id)).error.code, 'scopeRejected');
  knownReply = undefined;
  sent.length = 0;
  assert.equal((await list(outside)).error.code, 'scopeRejected');
  assert.deepEqual(sent, []);
  listFailure = nativeFailure(-32603);
  const scopedListFailure = await list(a);
  assert.equal(scopedListFailure.state, 'error');
  assert.deepEqual(scopedListFailure.error, { category: 'nativeError', code: -32603, message: 'Native request failed' });
  assert.match(scopedListFailure.rpcId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(sent.splice(0), ['thread/list']);
  listFailure = undefined;
  const empty = await list(b);
  assert.equal(empty.state, 'ok');
  assert.deepEqual(empty.result.data, []);
  assert.deepEqual(sent.splice(0), ['thread/list']);
  connection.threads.set('foreign', { id: 'foreign', cwd: a, otherAccount: true, status: { type: 'idle' } });
  const absent = (await read('absent')).error;
  assert.deepEqual(absent, { category: 'nativeError', stage: 'preflight', message: 'Native Thread scope could not be verified' });
  assert.deepEqual((await read('foreign')).error, absent);
  sent.length = 0;
  listFailure = nativeFailure(-32603);
  assert.deepEqual((await read('foreign')).error, absent);
  assert.deepEqual(sent.splice(0), ['thread/read', 'thread/list']);
  listFailure = undefined;
  bridge.waitMs = 20;
  const parked = Promise.withResolvers();
  held = parked;
  const pending = await read(id);
  assert.equal(pending.state, 'pending');
  parked.resolve(nativeFailure(-32603));
  const resolved = await tool('codex_rpc_receipt', { epoch: 'e', rpcId: pending.rpcId, waitMs: 1000 });
  assert.equal(resolved.state, 'error');
  assert.equal(resolved.rpcId, pending.rpcId);
  assert.equal(resolved.error.code, -32603);
  assert.equal(resolved.error.stage, 'preflight');

  held = Promise.withResolvers();
  const args = { expectedEpoch: 'e', requestKey: 'preflight', params: { threadId: id, input: turnInput } };
  const waiting = await tool('codex_turn_start', args);
  assert.equal(waiting.state, 'pending');
  listPending = { dispatched: Promise.withResolvers(), reply: Promise.withResolvers() };
  const resume = tool('codex_thread_lifecycle', { method: 'thread/resume', expectedEpoch: 'e', requestKey: 'list-preflight',
    params: { threadId: 'foreign' } });
  await listPending.dispatched.promise;
  const waitingList = await resume;
  assert.equal(waitingList.state, 'pending');
  connection.close();
  const unsent = await tool('codex_rpc_receipt', { epoch: 'e', rpcId: waiting.rpcId, waitMs: 0 });
  assert.equal(unsent.state, 'error');
  assert.equal(unsent.error.code, 'requestRejected');
  assert.equal(unsent.rpcId, waiting.rpcId);
  const unsentList = await tool('codex_rpc_receipt', { epoch: 'e', rpcId: waitingList.rpcId, waitMs: 0 });
  assert.equal(unsentList.state, 'error');
  assert.equal(unsentList.error.code, 'requestRejected');
  assert.equal(unsentList.rpcId, waitingList.rpcId);
  assert.equal((await read(id)).error.code, 'requestRejected');
  assert.ok(!sent.includes('turn/start'));
  assert.ok(!sent.includes('thread/resume'));

  const fresh = await fixture(t);
  const threadId = await fresh.start(fresh.a), request = fresh.connection.request.bind(fresh.connection);
  fresh.bridge.waitMs = 20;
  let writes = 0;
  t.mock.method(fresh.connection, 'request', (method, params, guard) => {
    if (method !== 'turn/start') return request(method, params, guard);
    assert.equal(guard(), true);
    writes++;
    return { promise: new Promise(() => {}) };
  });
  const first = await fresh.call('turn/start', { threadId, input: turnInput }, 'held-write');
  const replay = await fresh.call('turn/start', { threadId, input: turnInput }, 'held-write');
  assert.equal(first.state, 'pending');
  assert.deepEqual(replay, first);
  fresh.connection.close();
  const unknown = await fresh.bridge.receive({ epoch: 'e', rpcId: first.rpcId, waitMs: 0 });
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.rpcId, first.rpcId);
  assert.equal(writes, 1);
});

test('R21 known unsupported requests refuse safely without publishing approval details', async t => {
  const method = 'item/tool/requestUserInput';
  const marker = 'synthetic private request question';
  const { p, sent } = pendingFixture(t, { protocol: { ...protocol, knowsRequest: candidate => candidate === method } });
  assert.equal(await p.ingest({ id: 42, method, params: { threadId: 'a', turnId: 't', questions: [marker] } }), false);
  assert.deepEqual(p.list('a'), []);
  assert.deepEqual(sent, [{ id: 42, payload: { error: { code: -32000, message: 'Native request is unsupported by Bridge' } } }]);
  await assert.rejects(p.ingest({ id: 43, method: 'experimental/fixture', params: { threadId: 'a', value: marker } }), /Unknown native server request/);
  assert.equal(sent.length, 1);
});

const userInput = 'item/tool/requestUserInput';
const question = {
  id: 'path', header: 'Plan', question: 'Which work should be planned?',
  options: [{ label: 'Tests', description: 'Plan the tests' }, { label: 'Docs', description: 'Plan the documentation' }]
};
const inputNative = (id, threadId, turnId, questions = [question]) => ({
  id, method: userInput, params: { threadId, turnId, itemId: 'input-item', isBlocking: true, questions }
});
const inputProtocol = { ...protocol, supportsUserInput: true,
  knowsRequest: m => m === userInput || protocol.knowsRequest(m),
  request: (m, p) => m === userInput || protocol.request(m, p) };

test('F03-R1 native blocking questions outlive the approval deadline and concurrent replies send once', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const { p, sent } = pendingFixture(t, { protocol: inputProtocol });
  assert.equal(await p.ingest(inputNative(1, 'a', 't')), true);
  const [{ requestHandle }] = p.list('a');
  assert.equal(await p.ingest(nativeRequest(2, 'b')), true);
  t.mock.timers.tick(120001);
  assert.equal(p.list('a')[0]?.expiresAt, null);
  assert.deepEqual(p.list('b'), []);
  assert.deepEqual(sent.map(r => r.id), [2]);
  const scope = { epoch: 'e', threadId: 'a', requestHandle };
  const answer = label => p.respond({ ...scope, result: { answers: { path: { answers: [label] } } } });
  const [first, second] = await Promise.all([answer('Tests'), answer('Docs')]);
  assert.deepEqual(first, { state: 'forwarded', decision: 'answered' });
  assert.equal(second.state, 'pending');
  assert.deepEqual(await answer('Docs'), { state: 'alreadyResponded', decision: 'answered' });
  assert.deepEqual(sent[1], { id: 1, payload: { result: { answers: { path: { answers: ['Tests'] } } } } });
  assert.equal(sent.length, 2);
});

test('F03-R1 credential-management vocabulary is forwarded unchanged, credential requests are refused', async t => {
  const { p, sent } = pendingFixture(t, { protocol: inputProtocol, sanitize: createSanitizer(['private-test-secret']) });
  const architecture = { ...question, header: 'API keys',
    question: 'Should API keys be stored in a vault or injected via environment variables?',
    options: [{ label: 'Password manager', description: 'Rotate credentials centrally' }] };
  assert.equal(await p.ingest(inputNative(1, 'a', 't', [architecture])), true);
  const [record] = p.list('a');
  assert.deepEqual(record.params.questions, [architecture]);
  const scope = { epoch: 'e', threadId: 'a', requestHandle: record.requestHandle };
  const answer = note => ({ ...scope, result: { answers: { path: { answers: ['Password manager', `user_note: ${note}`] } } } });
  for (const value of ['password: private-test-secret', 'Bearer ' + 'x'.repeat(30), 'ghp_' + 'x'.repeat(30), 'x\u0000y']) {
    await assert.rejects(p.respond(answer(value)), { code: 'requestRejected' });
  }
  const reply = answer('Store API keys in a vault and rotate the tokens.');
  assert.deepEqual(await p.respond(reply), { state: 'forwarded', decision: 'answered' });
  assert.deepEqual(sent, [{ id: 1, payload: { result: reply.result } }]);
  assert.equal(await p.ingest(inputNative('policy', 'a', 't', [{ ...question, question: 'What is the password rotation policy?' }])), true);
  for (const [index, prompt] of ['Enter your password', 'What is the API key?', '请输入验证码', 'Send your access token.',
    'To continue. Please paste your OTP here.', '验证身份。请提供你的密码。'].entries()) {
    assert.equal(await p.ingest(inputNative(index + 2, 'a', 't', [{ ...question, question: prompt }])), false);
  }
});

test('F03-R2 security design questions and negative reminders are forwarded unchanged', async t => {
  const prompts = [
    ['API key delivery', 'Should we provide API keys via environment variables or Vault?'],
    ['Sign-in UI', 'Should we enter a password in a secure local dialog or use SSO?'],
    ['Sign-in safety reminder', 'Do not enter your password in Chat. Which login mechanism should we use?'],
    ['中文登录方案', '我们应该输入密码，还是使用单点登录？']
  ];
  for (const [header, prompt] of prompts) await t.test(header, async t => {
    const { p, sent } = pendingFixture(t, { protocol: inputProtocol, sanitize: createSanitizer() });
    const questions = [{ ...question, header, question: prompt }];
    assert.equal(await p.ingest(inputNative(1, 'a', 't', questions)), true, prompt);
    const [pending] = p.list('a');
    assert.deepEqual(pending.params.questions, questions);
    assert.deepEqual(sent, []);
  });
});

test('F03-R1 exact native question IDs can coincide with sanitizer field names', async t => {
  const { p, sent } = pendingFixture(t, { protocol: inputProtocol, sanitize: createSanitizer() });
  assert.equal(await p.ingest(inputNative(1, 'a', 't', [{ ...question, id: 'secret' }])), true);
  const [{ requestHandle }] = p.list('a');
  const scope = { epoch: 'e', threadId: 'a', requestHandle };
  const result = { answers: { secret: { answers: ['Tests'] } } };
  const injected = JSON.parse('{"secret":{"answers":["Tests"]},"__proto__":{"answers":["Tests"]}}');
  await assert.rejects(p.respond({ ...scope, result: { answers: injected } }), { code: 'requestRejected' });
  assert.deepEqual(await p.respond({ ...scope, result }), { state: 'forwarded', decision: 'answered' });
  assert.deepEqual(sent, [{ id: 1, payload: { result } }]);
});

test('F03-R1 blocking questions cannot use all approval slots across admitted Threads', async t => {
  const admitted = new Set(Array.from({ length: 18 }, (_, i) => `thread-${i}`));
  const { p, sent } = pendingFixture(t, { protocol: inputProtocol, admitted: threadId => admitted.has(threadId),
    canRespond: (threadId, turnId) => admitted.has(threadId) && turnId === `turn-${threadId}` });
  const open = i => p.ingest(inputNative(i, `thread-${i}`, `turn-thread-${i}`));
  const accepted = (await Promise.all(Array.from({ length: 16 }, (_, i) => open(i)))).filter(Boolean).length;
  assert.equal(await p.ingest(nativeRequest(16, 'thread-16', 'turn-thread-16')), true);
  assert.equal(accepted, 8);
  assert.equal(p.list('thread-16')[0].method, command);
  assert.equal(p.list('thread-8').length, 0);
  assert.deepEqual(sent.map(r => r.id), [8, 9, 10, 11, 12, 13, 14, 15]);
  p.completed('thread-0', 'turn-thread-0');
  assert.equal(await open(17), true);
  assert.deepEqual(p.list('thread-0'), []);
});

test('F03-R1 only the verified Thread receives a safe diagnostic for a refused question', async t => {
  const { bridge, connection, a, b, start, call } = await fixture(t, { nativeProtocol: inputProtocol });
  const threadId = await start(a), other = await start(b);
  const { result: { turn } } = await call('turn/start', { threadId, input: turnInput });
  const marker = 'Question tag only for the isolated fixture';
  const invalid = [{ ...question, question: marker, isSecret: true }];
  connection.emit('request', inputNative(0, threadId, turn.id, invalid));
  connection.emit('request', inputNative(1, other, turn.id, invalid));
  await new Promise(resolve => setImmediate(resolve));
  const read = id => bridge.receive({ epoch: 'e', threadId: id, waitMs: 0 });
  const inbox = await read(threadId);
  const notices = records => records.messages.filter(event => event.message.method === 'bridge/userInputUnavailable');
  assert.deepEqual(inbox.pendingRequests, []);
  assert.deepEqual(notices(inbox).map(event => event.message.params), [{ threadId, turnId: turn.id, reason: 'unsafeQuestion' }]);
  assert.deepEqual(notices(await read(other)), []);
  assert.ok(!JSON.stringify(inbox).includes(marker));
  assert.deepEqual(connection.sent.map(row => row.payload.error?.code), [-32000, -32000]);
});

test('F03-R1 a failed or unconfirmed Turn receipt releases staged questions without exposing them', async t => {
  for (const kind of ['nativeError', 'unknown', 'timeout']) await t.test(kind, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { bridge, connection, a, start, call } = await fixture(t, { nativeProtocol: inputProtocol,
      rpcLedgerOptions: { associationMs: 40 } });
    const threadId = await start(a);
    const scoped = { epoch: 'e', threadId };
    const dispatched = Promise.withResolvers();
    const request = connection.request.bind(connection);
    connection.request = (method, params, guard) => {
      const pending = request(method, params, guard);
      if (method !== 'turn/start') return pending;
      return { ...pending, promise: pending.promise.then(response => {
        connection.emit('request', inputNative(0, threadId, response.result.turn.id));
        dispatched.resolve();
        if (kind === 'timeout') return Promise.withResolvers().promise;
        return kind === 'nativeError' ? { error: { code: -32603 } } : { result: { turn: { status: 'inProgress' } } };
      }) };
    };
    const starting = call('turn/start', { threadId, input: turnInput });
    await dispatched.promise;
    assert.deepEqual(bridge.pending.list(threadId), []);
    if (kind === 'timeout') t.mock.timers.tick(40);
    const outcome = await starting;
    assert.equal(outcome.state, kind === 'nativeError' ? 'error' : 'unknown');
    assert.equal(outcome.result?.turn?.id, undefined);
    assert.equal(outcome.card, undefined);
    assert.equal(connection.history.filter(entry => entry.method === 'turn/start').length, 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(connection.sent.map(row => [row.id, row.payload.error?.code]), [[0, -32000]]);
    const inbox = await bridge.receive({ ...scoped, waitMs: 0 });
    assert.deepEqual(inbox.pendingRequests, []);
    assert.ok(!inbox.messages.some(row => row.message.method === 'bridge/userInputUnavailable'));
  });
});

test('pending Turn receipt keeps its original RPC identity until native acceptance is verified', async t => {
  const { bridge, connection, a, start, call } = await fixture(t);
  const threadId = await start(a);
  bridge.waitMs = 0;
  const resumed = Promise.withResolvers();
  const request = connection.request.bind(connection);
  t.mock.method(connection, 'request', (method, params, guard) => {
    const outgoing = request(method, params, guard);
    if (method !== 'turn/start') return outgoing;
    return { ...outgoing, promise: outgoing.promise.then(async response => {
      await resumed.promise;
      return response;
    }) };
  });
  const { receive } = await progressSdk(t, bridge);
  const started = await call('turn/start', { threadId, input: turnInput });
  assert.equal(started.state, 'pending');
  assert.equal(started.result, undefined);
  assert.equal(started.card, undefined);
  const receiptArgs = { epoch: started.epoch, rpcId: started.rpcId };
  assert.deepEqual((await receive({ ...receiptArgs, waitMs: 0 })).structuredContent, started);
  resumed.resolve();
  const accepted = (await receive({ ...receiptArgs, waitMs: 1000 })).structuredContent;
  assert.equal(accepted.state, 'ok');
  assert.equal(accepted.rpcId, started.rpcId);
  assert.deepEqual(accepted.card.scope, { epoch: started.epoch, threadId, turnId: accepted.result.turn.id });
  assert.equal(connection.history.filter(entry => entry.method === 'turn/start').length, 1);
});

test('F03 native question waits for a scoped human answer without opening the approval path', async t => {
  const { bridge, connection, a, b, call, start } = await fixture(t, { nativeProtocol: inputProtocol,
    browserApprovals: true, confirmLocal: () => assert.fail('question invoked approval confirmation') });
  const threadId = await start(a), other = await start(b);
  const { result: { turn }, card: progressCard } = await call('turn/start', { threadId, input: turnInput });
  assert.deepEqual(progressCard, { view: 'progress', tool: 'codex_progress_card', scope: { epoch: 'e', threadId, turnId: turn.id } });
  const scope = { epoch: 'e', threadId };
  const read = () => bridge.receive({ ...scope, waitMs: 0 });
  const status = (await bridge.query({ method: 'bridge/status' })).result;
  assert.deepEqual(status.approvals, protocol.approvals);
  connection.emit('request', inputNative(0, threadId, turn.id));
  await new Promise(resolve => setImmediate(resolve));
  const inbox = await read();
  assert.deepEqual(connection.sent, [], 'the native request must wait instead of receiving -32000');
  const [pending] = inbox.pendingRequests;
  assert.equal(status.userInput, true);
  assert.equal(pending.method, userInput);
  assert.deepEqual(pending.params, { threadId, turnId: turn.id, isBlocking: true, questions: [question] });
  assert.ok(!JSON.stringify(inbox.messages).includes(question.question));
  assert.deepEqual((await bridge.receive({ epoch: 'e', threadId: other, waitMs: 0 })).pendingRequests, []);
  assert.equal((await bridge.progress({ ...scope, turnId: turn.id })).pendingApprovals, 0);

  const reply = { ...scope, requestHandle: pending.requestHandle, result: { answers: { path: { answers: ['Tests'] } } } };
  const { result, ...cardScope } = reply;
  assert.deepEqual(await bridge.browserApprovalCard(cardScope), { state: 'stale', ...cardScope });
  const { detail, argsFor } = browserTools(bridge, cardScope);
  assert.deepEqual(await detail(), { state: 'stale', ...cardScope });
  assert.deepEqual(await bridge.browserRespond(await argsFor()), { state: 'stale' });
  assert.deepEqual(await bridge.respond({ ...reply, threadId: other }), { state: 'stale' });
  assert.deepEqual(await bridge.respond({ ...reply, epoch: 'old' }), { state: 'stale' });
  for (const invalid of [{ answers: {} }, { answers: { bad: { answers: ['Tests'] } } },
    { answers: { path: { answers: ['Guess'] } } }, { answers: { path: { answers: ['Tests', 'Tests'] } } },
    { answers: { path: { answers: ['Tests'], extra: true } } }, { ...result, approvedByUser: true },
    { decision: 'accept' }]) {
    await assert.rejects(bridge.respond({ ...reply, result: invalid }), { code: 'requestRejected' });
  }
  const inputScope = { ...cardScope, turnId: turn.id };
  assert.equal((await bridge.userInputCard({ ...inputScope, turnId: 'other' })).state, 'stale');
  assert.deepEqual((await bridge.userInputCard(inputScope)).questions, [question]);
  assert.deepEqual(await bridge.userInputAnswer({ ...inputScope, answers: result.answers }), { state: 'forwarded', decision: 'answered' });
  assert.equal((await bridge.userInputAnswer({ ...inputScope, answers: result.answers })).state, 'stale');
  assert.deepEqual(await bridge.respond(reply), { state: 'alreadyResponded', decision: 'answered' });
  assert.deepEqual(await bridge.browserApprovalCard(cardScope), { state: 'stale', ...cardScope });
  assert.deepEqual(connection.sent, [{ id: 0, payload: { result } }]);
  assert.deepEqual((await read()).pendingRequests, []);
});

test('CUI04 reads only the original native question receipt after the one reply leaves pending', async t => {
  for (const outcome of ['forwarded', 'unknown']) await t.test(outcome, async t => {
    const { bridge, connection, a, b, call, start } = await fixture(t, { nativeProtocol: inputProtocol,
      browserApprovals: true, confirmLocal: () => assert.fail('question called local confirmation') });
    const threadId = await start(a);
    const another = await start(b);
    const { result: { turn } } = await call('turn/start', { threadId, input: turnInput });
    connection.emit('request', inputNative(70, threadId, turn.id));
    await new Promise(resolve => setImmediate(resolve));
    const [{ requestHandle }] = (await bridge.receive({ epoch: 'e', threadId, waitMs: 0 })).pendingRequests;
    const scope = { epoch: 'e', threadId, turnId: turn.id, requestHandle };
    assert.deepEqual(await bridge.userInputRead(scope), { ...scope, state: 'ready', kind: 'userInput',
      questions: [question], expiresAt: null });

    const started = Promise.withResolvers(), completion = Promise.withResolvers();
    t.mock.method(connection, 'respond', async (id, payload, beforeWrite) => {
      if (beforeWrite && !beforeWrite()) return false;
      connection.sent.push({ id, payload });
      started.resolve();
      return completion.promise;
    });
    const answers = { path: { answers: ['Tests'] } };
    const answer = bridge.userInputAnswer({ ...scope, answers });
    await started.promise;
    assert.deepEqual(await bridge.userInputRead(scope), { state: 'pending' });
    assert.deepEqual(await bridge.userInputCard(scope), { state: 'stale' });
    if (outcome === 'unknown') connection.close();
    completion.resolve(true);
    assert.deepEqual(await answer, outcome === 'unknown' ? { state: 'unknown' } : { state: 'forwarded', decision: 'answered' });
    const receipt = outcome === 'unknown' ? { state: 'unknown' } : { state: 'alreadyResponded', decision: 'answered' };
    assert.deepEqual(await bridge.userInputRead(scope), receipt);
    assert.deepEqual(await bridge.userInputAnswer({ ...scope, answers }), { state: 'stale' });
    assert.deepEqual(await bridge.userInputRead({ ...scope, epoch: 'next' }), { state: 'stale' });
    assert.deepEqual(await bridge.userInputRead({ ...scope, threadId: another }), { state: 'stale' });
    assert.deepEqual(await bridge.userInputRead({ ...scope, turnId: 'another-turn' }), { state: 'stale' });
    if (outcome === 'forwarded') {
      connection.complete(threadId, turn.id);
      assert.deepEqual(await bridge.userInputRead(scope), receipt);
      bridge.pending.forgetThread(threadId);
      assert.deepEqual(await bridge.userInputRead(scope), { state: 'noRetainedReceipt' });
    }
    assert.deepEqual(connection.sent, [{ id: 70, payload: { result: { answers } } }]);
  });
});

test('unified R-01 keeps the forwarded question bound to the original Turn', async t => {
  const deviceId = 'a'.repeat(64);
  const { bridge, connection, a, call, start } = await fixture(t, { deviceId, nativeProtocol: inputProtocol });
  const threadId = await start(a);
  const { result: { turn } } = await call('turn/start', { threadId, input: turnInput });
  connection.emit('request', inputNative(70, threadId, turn.id));
  connection.emit('request', inputNative(71, threadId, turn.id));
  await new Promise(resolve => setImmediate(resolve));
  const epoch = 'e';
  const [{ requestHandle }, other] = (await bridge.receive({ epoch, threadId, waitMs: 0 })).pendingRequests;
  const scope = { epoch, threadId, turnId: turn.id, requestHandle };
  const progress = await bridge.progress({ epoch, threadId, turnId: turn.id });
  const original = { ...scope, deviceId, admissionGeneration: progress.admissionGeneration };
  assert.ok(original.admissionGeneration);
  assert.deepEqual((await bridge.userInputCard(scope)).continuationScope, original);
  assert.equal((await bridge.userInputCard({ ...scope, requestHandle: other.requestHandle })).continuationScope.requestHandle, other.requestHandle);
  const started = Promise.withResolvers(), write = Promise.withResolvers();
  t.mock.method(connection, 'respond', (id, payload, beforeWrite) => {
    if (id !== 70 || !beforeWrite()) return false;
    connection.sent.push({ id, payload });
    started.resolve();
    return write.promise;
  });
  const answers = { path: { answers: ['Tests'] } };
  const submission = bridge.userInputAnswer({ ...scope, answers });
  await started.promise;
  assert.deepEqual(await bridge.userInputRead(scope), { state: 'pending' });
  assert.deepEqual(await bridge.userInputAnswer({ ...scope, answers }), { state: 'stale' });
  connection.complete(threadId, turn.id);
  const { result: next } = await call('turn/start', { threadId, input: turnInput });
  assert.notEqual(next.turn.id, turn.id);
  write.resolve(true);
  assert.deepEqual(await submission, { state: 'forwarded', decision: 'answered', continuationScope: original });
  assert.deepEqual(await bridge.userInputRead(scope), { state: 'alreadyResponded', decision: 'answered' });
  assert.deepEqual(connection.sent, [{ id: 70, payload: { result: { answers } } }]);
});

test('CUI04 bounded native question history reports expiry and shares original cleanup', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const { p, sent, admitted } = pendingFixture(t, { protocol: inputProtocol });
  const request = inputNative(71, 'a', 't');
  request.params.isBlocking = false;
  assert.equal(await p.ingest(request), true);
  const [{ requestHandle, expiresAt }] = p.list('a');
  assert.equal(expiresAt, 121000);
  const scope = { epoch: 'e', threadId: 'a', turnId: 't', requestHandle };
  assert.equal(p.userInputReceipt(scope), undefined);
  t.mock.timers.tick(120001);
  assert.deepEqual(p.userInputReceipt(scope), { state: 'stale', reason: 'expired' });
  assert.equal(p.userInputReceipt({ ...scope, turnId: 'other' }), undefined);
  admitted.delete('a');
  assert.equal(p.userInputReceipt(scope), undefined);
  assert.deepEqual(sent.map(({ id }) => id), [71]);
});

test('F03 stages early questions until a matching native Turn receipt, then wakes receive', async t => {
  const { bridge, connection, a, start, call } = await fixture(t, { nativeProtocol: inputProtocol });
  const threadId = await start(a), scope = { threadId, epoch: 'e' };
  const read = cursor => bridge.receive({ ...scope, cursor, waitMs: 0 });
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  const request = connection.request.bind(connection);
  connection.request = (method, params, guard) => {
    const dispatched = request(method, params, guard);
    if (method !== 'turn/start') return dispatched;
    const expected = 'turn-' + (connection.next + 1);
    connection.emit('request', inputNative(1, threadId, expected));
    connection.emit('request', inputNative(2, threadId, 'another-turn'));
    return { ...dispatched, promise: dispatched.promise.then(async response => {
      connection.emit('request', inputNative(3, threadId, response.result.turn.id));
      connection.emit('request', inputNative(4, threadId));
      arrived.resolve();
      await release.promise;
      return response;
    }) };
  };
  const starting = call('turn/start', { threadId, input: turnInput });
  await arrived.promise;
  const before = await read();
  assert.deepEqual(before.pendingRequests, []);
  assert.equal(before.messages.some(item => item.message.method === 'bridge/pendingRequest'), false);
  const reading = bridge.receive({ ...scope, cursor: before.nextCursor, waitMs: 1000 });
  release.resolve();
  const receipt = await starting;
  assert.equal(receipt.state, 'ok');
  const inbox = await reading;
  assert.equal(inbox.pendingRequests.length, 2);
  assert.ok(inbox.pendingRequests.every(r => r.params.turnId === receipt.result.turn.id));
  assert.equal(inbox.messages.filter(item => item.message.method === 'bridge/pendingRequest').length, 1);
  assert.deepEqual(connection.sent.map(({ id, payload }) => [id, payload.error?.code]).sort(), [[2, -32000], [4, -32000]]);
  connection.complete(threadId, receipt.result.turn.id);
  assert.deepEqual((await read()).pendingRequests, []);
  for (const { requestHandle } of inbox.pendingRequests) {
    assert.deepEqual(await bridge.respond({ ...scope, requestHandle, result: { answers: { path: { answers: ['Tests'] } } } }),
      { state: 'stale' });
  }
  assert.equal(connection.sent.length, 2);
});

test('F03 rejects sensitive or ambiguous questions and validates native selections, Other, and free text', async t => {
  const { p, sent } = pendingFixture(t, { protocol: inputProtocol, sanitize: createSanitizer(['private-test-secret']) });
  const request = (id, questions) => p.ingest(inputNative(id, 'a', 't', questions));
  for (const [index, invalid] of [[{ ...question, isSecret: true }],
    [{ ...question, question: 'Enter your password' }], [{ ...question, question: 'Explain private-test-secret' }],
    [{ ...question, options: [question.options[0], question.options[0]] }], [question, question],
    [{ ...question, id: '__proto__' }], [{ ...question, options: [{ label: 'x'.repeat(161), description: '' }] }]].entries()) {
    assert.equal(await request(index, invalid), false);
    assert.deepEqual(p.list('a'), []);
    assert.deepEqual(sent[index].payload.error, { code: -32000, message: 'Native request is unsupported by Bridge' });
  }
  const free = { id: 'notes', header: 'Notes', question: 'What should be included?', options: null };
  assert.equal(await request('multiple', [{ ...question, isOther: true }, free]), true);
  const [{ requestHandle }] = p.list('a');
  const respond = answers => p.respond({ epoch: 'e', threadId: 'a', requestHandle, result: { answers } });
  const reply = (selection, note) => ({ path: { answers: selection }, notes: { answers: note } });
  for (const invalid of [reply(['Tests'], ['']), reply(['Tests'], ['user_note: ' + 'a'.repeat(513)]),
    reply(['Tests'], ['user_note: private-test-secret']), reply(['Tests'], ['user_note: api key: ' + 'x'.repeat(24)]),
    reply(['Tests'], ['user_note: ghp_' + 'x'.repeat(30)]),
    reply(['user_note: an invented choice'], ['user_note: Include integration']), { path: { answers: ['Tests'] } }]) {
    await assert.rejects(respond(invalid), { code: 'requestRejected' });
  }
  const answers = reply(['None of the above', 'user_note: Plan checks first'], ['user_note: Include integration']);
  assert.deepEqual(await respond(answers), { state: 'forwarded', decision: 'answered' });
  assert.deepEqual(sent.at(-1).payload, { result: { answers } });
});

test('F03 cancel, expiry, native resolution and disconnect never invent or replay an answer', async t => {
  let clock = 1000;
  let writeFails = false;
  const seen = [];
  const { p } = pendingFixture(t, { protocol: inputProtocol, now: () => clock, send: async (id, payload) => {
    seen.push({ id, payload });
    if (writeFails) throw new Error('fixture transport failed after dispatch');
    return true;
  } });
  async function open(id, isBlocking = true) {
    const native = inputNative(id, 'a', 't');
    native.params.isBlocking = isBlocking;
    assert.equal(await p.ingest(native), true);
    const { requestHandle, expiresAt } = p.list('a')[0];
    return { scope: { epoch: 'e', threadId: 'a', requestHandle }, expiresAt };
  }
  const error = { code: -32000, message: 'Cancelled by user' };
  const cancel = (r, override = error) => p.respond({ ...r.scope, error: override });
  const row = await open(1);
  await assert.rejects(cancel(row, { ...error, data: 'arbitrary' }), { code: 'requestRejected' });
  assert.deepEqual(await cancel(row), { state: 'forwarded', decision: 'cancel' });
  assert.deepEqual(await cancel(row), { state: 'alreadyResponded', decision: 'cancel' });
  assert.deepEqual(seen[0], { id: 1, payload: { error } });
  const expires = await open(2, false); clock = expires.expiresAt;
  assert.deepEqual(await cancel(expires), { state: 'stale', reason: 'expired' });
  const resolved = await open(3); p.resolved('b', 3);
  assert.equal(p.list('a').length, 1);
  p.resolved('a', 3);
  assert.deepEqual(await cancel(resolved), { state: 'stale' });
  const uncertain = await open(4); writeFails = true;
  const answer = { ...uncertain.scope, result: { answers: { path: { answers: ['Tests'] } } } };
  assert.deepEqual(await p.respond(answer), { state: 'unknown' });
  assert.deepEqual(await p.respond(answer), { state: 'unknown' });
  const disconnected = await open(5); p.disconnect();
  assert.deepEqual(await cancel(disconnected), { state: 'stale' });
  assert.deepEqual(seen.map(x => x.id), [1, 2, 4]);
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
  const saved = { id: 'saved', cwd: a, status: { type: 'notLoaded' }, turns: [
    { id: 'historical', status: 'completed', items: [{ id: 'earlier-reply', type: 'agentMessage', text: 'Original result' }] },
    { id: 'successor', status: 'completed', items: [] }
  ] };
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
  const historical = { method: 'thread/items/list', params: { threadId: saved.id, turnId: 'historical', limit: 1 } };
  await assert.rejects(bridge.query({ ...historical, expectedEpoch: 'retired' }), { code: 'scopeRejected' });
  const original = await bridge.query({ ...historical, expectedEpoch: 'e' });
  assert.equal(original.state, 'ok');
  assert.deepEqual(original.result.data.map(({ turnId, item }) => [turnId, item.id]), [['historical', 'earlier-reply']]);
  assert.equal(connection.history.some(({ method }) => method === 'thread/resume' || method === 'turn/start'), false);
  assert.equal((await read(saved.id)).result?.thread.id, saved.id);
  assert.equal((await call('thread/resume', { threadId: saved.id })).state, 'ok');
  assert.equal((await read('foreign')).state, 'error');
  const scope = { cwd: a, currentAccountOnly: true, limit: 100 };
  assert.deepEqual(listings, Array.from({ length: 4 }, () => [scope, { ...scope, cursor: 'second' }]).flat());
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

function browserTools(bridge, scope) {
  let lastDigest;
  const detail = async () => {
    const data = await bridge.browserApprovalCard(scope);
    if (data.state === 'ready') lastDigest = data.previewDigest;
    return data;
  };
  const argsFor = async ({ decision = 'accept', content = null, previewDigest } = {}) => ({
    ...scope, previewDigest: previewDigest ?? lastDigest ?? (await detail()).previewDigest ?? '0'.repeat(64),
    decision, content
  });
  return { detail, argsFor, submit: async args => bridge.browserRespond(await argsFor(args)) };
}

test('browser command approval requires the current preview and an active scoped request', async t => {
  const { bridge, connection, a, b, start, call } = await fixture(t, {
    browserApprovals: true, confirmLocal: async () => true
  });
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
  const { argsFor, submit, detail } = browserTools(bridge, scope);
  const preview = await detail();
  assert.equal(preview.state, 'ready');
  assert.equal(preview.kind, 'command');
  assert.equal(preview.command, undefined);
  assert.equal(preview.cwd, a);
  assert.deepEqual(preview.decisions, ['accept', 'decline', 'cancel']);
  for (const staleScope of [{ ...scope, epoch: 'old' }, { ...scope, threadId: otherThreadId },
    { ...scope, requestHandle: 'missing' }]) assert.equal((await bridge.browserApprovalCard(staleScope)).state, 'stale');
  assert.equal((await submit({ previewDigest: '0'.repeat(64) })).error.code, 'previewChanged');
  const approval = await argsFor();
  assert.equal((await bridge.browserRespond({ ...approval, threadId: otherThreadId })).state, 'stale');
  assert.equal((await bridge.browserRespond({ ...approval, epoch: 'old' })).state, 'stale');
  assert.equal((await submit({ content: {} })).error.code, 'invalidContent');
  assert.equal(connection.sent.length, 0);
  assert.equal((await bridge.browserRespond(approval)).state, 'forwarded');
  assert.equal((await bridge.browserRespond(approval)).state, 'alreadyResponded');
  assert.equal((await bridge.browserApprovalCard(scope)).state, 'alreadyResponded');
  assert.deepEqual(connection.sent, [{ id: nativeId, payload: { result: { decision: 'accept' } } }]);

  const restricted = [
    { command: 'echo private-test-secret' },
    { cwd: null },
    { cwd: 'relative-directory' },
    { cwd: a + '\u202e' },
    { networkApprovalContext: { host: 'example.invalid' } },
    { additionalPermissions: { network: { enabled: true } } },
    { availableDecisions: ['acceptForSession'] },
    { availableDecisions: [] },
    { kind: 'writeStdin' },
    { kind: 'humanCommand' },
    { kind: null },
    { command: 'echo deceptive \u202e text' }
  ];
  for (const [index, changes] of restricted.entries()) {
    connection.emit('request', commandRequest(index + 10, changes));
    await new Promise(resolve => setImmediate(resolve));
    const pending = (await bridge.receive({ epoch: 'e', threadId, waitMs: 0 })).pendingRequests;
    const next = { ...scope, requestHandle: pending.at(-1).requestHandle };
    const restrictedCard = browserTools(bridge, next);
    assert.equal((await bridge.browserApprovalCard(next)).state, 'ready');
    assert.ok((await restrictedCard.detail()).restriction);
    assert.equal((await restrictedCard.submit()).error.code, 'invalidDecision');
  }
  assert.equal(connection.sent.length, 1);

  connection.emit('request', commandRequest(98, { kind: 'command', availableDecisions: ['cancel', 'acceptForSession'] }));
  await new Promise(resolve => setImmediate(resolve));
  const refusal = (await bridge.receive({ epoch: 'e', threadId, waitMs: 0 })).pendingRequests.at(-1);
  const refusalScope = { ...scope, requestHandle: refusal.requestHandle };
  const refusalCard = browserTools(bridge, refusalScope);
  assert.deepEqual((await refusalCard.detail()).decisions, ['cancel']);
  assert.equal((await bridge.respond({ ...refusalScope, result: { decision: 'accept' } })).error.code, 'invalidDecision');
  assert.equal((await refusalCard.submit({ decision: 'decline' })).error.code, 'invalidDecision');
  const cancel = await refusalCard.argsFor({ decision: 'cancel' });
  assert.equal((await bridge.browserRespond({ ...cancel, decision: 'accept' })).error.code, 'invalidDecision');
  assert.deepEqual(await bridge.browserRespond(cancel), { state: 'forwarded', decision: 'cancel' });
  assert.deepEqual(await bridge.browserRespond(cancel), { state: 'alreadyResponded', decision: 'cancel' });
  assert.deepEqual(connection.sent[1], { id: 98, payload: { result: { decision: 'cancel' } } });

  connection.emit('request', commandRequest(99, { availableDecisions: ['decline', 'cancel', 'accept'] }));
  await new Promise(resolve => setImmediate(resolve));
  const pending = (await bridge.receive({ epoch: 'e', threadId, waitMs: 0 })).pendingRequests;
  const oldRequest = { ...scope, requestHandle: pending.at(-1).requestHandle };
  const oldCard = browserTools(bridge, oldRequest);
  assert.deepEqual((await oldCard.detail()).decisions, ['decline', 'cancel', 'accept']);
  assert.deepEqual(await oldCard.submit({ decision: 'decline' }), { state: 'forwarded', decision: 'decline' });
  assert.deepEqual(connection.sent[2], { id: 99, payload: { result: { decision: 'decline' } } });
  assert.equal(connection.sent.length, 3);
});

async function cardFixture(t, options) {
  const { bridge, connection, a, b, start, call } = await fixture(t, { confirmLocal: async () => true, ...options, browserApprovals: true });
  const cards = new Map();
  const toolsFor = ({ epoch, threadId, requestHandle }) => {
    const key = JSON.stringify([epoch, threadId, requestHandle]);
    if (!cards.has(key)) cards.set(key, browserTools(bridge, { epoch, threadId, requestHandle }));
    return cards.get(key);
  };
  const argsFor = args => toolsFor(args).argsFor(args);
  const threadId = await start(a), otherThreadId = await start(b);
  const { result: { turn } } = await call('turn/start', { threadId, input: turnInput });
  const receive = () => bridge.receive({ epoch: 'e', threadId, waitMs: 0 });
  const emit = (id, method, params) => connection.emit('request', { id, method, params: { threadId, turnId: turn.id, ...params } });
  const request = async (id, method, params) => {
    emit(id, method, params);
    await new Promise(resolve => setImmediate(resolve));
    return { epoch: 'e', threadId, requestHandle: (await receive()).pendingRequests.at(-1).requestHandle };
  };
  return { bridge, connection, a, b, call, threadId, otherThreadId, turn, receive, emit, request, argsFor,
    detail: scope => toolsFor(scope).detail(),
    submit: async args => bridge.browserRespond(await argsFor(args)) };
}

test('unified R-01 leaves turnless forms and changed device receipts forwarded without a continuation', async t => {
  const deviceId = 'a'.repeat(64);
  const f = await cardFixture(t, { deviceId });
  const method = 'mcpServer/elicitation/request';
  const form = { serverName: 'fixture', mode: 'form', message: 'Check scope',
    requestedSchema: { type: 'object', properties: { enabled: { type: 'boolean' } } } };
  const turnless = await f.request(70, method, { ...form, turnId: undefined });
  assert.equal((await f.detail(turnless)).continuationScope, undefined);
  assert.deepEqual(await f.submit({ ...turnless, decision: 'cancel' }), { state: 'forwarded', decision: 'cancel' });
  const scoped = await f.request(71, method, form);
  const { continuationScope } = await f.detail(scoped);
  assert.deepEqual(continuationScope, { ...scoped, deviceId, turnId: f.turn.id,
    admissionGeneration: (await f.bridge.progress({ epoch: scoped.epoch, threadId: scoped.threadId, turnId: f.turn.id })).admissionGeneration });
  const forwarded = await f.request(72, method, form);
  const original = (await f.detail(forwarded)).continuationScope;
  assert.deepEqual(await f.submit({ ...forwarded, decision: 'accept', content: { enabled: false } }),
    { state: 'forwarded', decision: 'accept', continuationScope: original });
  const started = Promise.withResolvers(), write = Promise.withResolvers();
  t.mock.method(f.connection, 'respond', (id, payload, beforeWrite) => {
    if (!beforeWrite()) return false;
    f.connection.sent.push({ id, payload });
    started.resolve();
    return write.promise;
  });
  const submission = f.submit({ ...scoped, decision: 'decline' });
  await started.promise;
  f.bridge.deviceId = 'b'.repeat(64);
  write.resolve(true);
  assert.deepEqual(await submission, { state: 'forwarded', decision: 'decline' });
  assert.deepEqual(await f.submit({ ...scoped, decision: 'decline' }), { state: 'alreadyResponded', decision: 'decline' });
  assert.deepEqual(f.connection.sent.map(({ id }) => id), [70, 72, 71]);
});

const localEnvironment = cwd => ({ environmentId: 'local', cwd, runtimeWorkspaceRoots: [cwd] });

test('R08 command approval verifies native local environment and forwards the original ID once', async t => {
  const f = await cardFixture(t, { sandbox: 'workspace-write' });
  f.connection.threads.get(f.threadId).environments = [localEnvironment(f.a)];
  const cwd = join(f.a, 'subdir');
  await mkdir(cwd);
  const nativeId = JSON.rawJSON('9223372036854775807');
  const scope = await f.request(nativeId, command, { itemId: 'shell', environmentId: 'local', kind: 'command', command: 'echo fixture',
    cwd, availableDecisions: ['accept', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['echo'] } }, 'cancel'] });
  const preview = await f.detail(scope);
  assert.equal(preview.restriction, null);
  assert.deepEqual(preview.decisions, ['accept', 'cancel']);
  assert.ok(f.connection.history.some(({ method, p }) => method === 'thread/read' && p.threadId === f.threadId && p.includeTurns === false));
  assert.equal((await f.submit({ ...scope, previewDigest: '0'.repeat(64) })).error.code, 'previewChanged');
  assert.deepEqual(await f.submit(scope), { state: 'forwarded', decision: 'accept' });
  assert.deepEqual(await f.submit(scope), { state: 'alreadyResponded', decision: 'accept' });
  assert.equal(JSON.stringify(f.connection.sent), '[{"id":9223372036854775807,"payload":{"result":{"decision":"accept"}}}]');

  delete f.connection.threads.get(f.threadId).environments;
  const legacy = await f.request('legacy', command, { command: 'echo legacy', cwd: f.a });
  assert.deepEqual((await f.detail(legacy)).decisions, ['accept', 'decline', 'cancel']);
  assert.equal((await f.submit(legacy)).state, 'forwarded');
});

test('R08 local-looking requests require consistent native evidence for this Thread and Turn', async t => {
  const f = await cardFixture(t, { sandbox: 'workspace-write', confirmLocal: () => assert.fail('Unverified approval was offered') });
  const thread = f.connection.threads.get(f.threadId);
  const other = f.connection.threads.get(f.otherThreadId);
  other.environments = [localEnvironment(other.cwd)];
  const local = localEnvironment(f.a);
  const request = { environmentId: 'local', kind: 'command', command: 'echo fixture', cwd: f.a, availableDecisions: ['accept', 'cancel'] };
  const cases = [
    [undefined, {}, 'unknownEnvironment'],
    [[local], { environmentId: 'unverified' }, 'unknownEnvironment'],
    [[{ ...local, environmentId: 'remote' }], { environmentId: 'remote' }, 'unknownEnvironment'],
    [[local, localEnvironment(other.cwd)], {}, 'unknownEnvironment'],
    [[{ ...local, cwd: other.cwd }], {}, 'unknownEnvironment'],
    [[{ ...local, runtimeWorkspaceRoots: [] }], {}, 'unknownEnvironment'],
    [[{ ...local, runtimeWorkspaceRoots: [f.a, other.cwd] }], {}, 'unknownEnvironment'],
    [[{ ...local, runtimeWorkspaceRoots: [other.cwd] }], {}, 'unknownEnvironment'],
    [[local], { cwd: other.cwd }, 'unknownEnvironment'],
    [[local], { cwd: join(f.a, 'missing') }, 'unknownEnvironment'],
    [[local], { turnId: null }, 'unknownEnvironment'],
    [[local], { additionalPermissions: { network: { enabled: true } } }, 'permissionPolicy'],
    [[local], { availableDecisions: ['cancel', 'acceptForSession'] }, 'nativeDecisions'],
    [[local], { networkApprovalContext: { host: 'example.invalid', protocol: 'https' } }, 'networkPolicy']
  ];
  for (const [i, [environments, overrides, restriction]] of cases.entries()) {
    thread.environments = environments;
    const scope = await f.request('restricted-' + i, command, { ...request, ...overrides });
    const card = await f.detail(scope);
    assert.equal(card.restriction, restriction);
    assert.deepEqual(card.decisions, ['cancel']);
    assert.equal((await f.submit(scope)).error.code, 'invalidDecision');
    assert.equal((await f.bridge.respond({ ...scope, result: { decision: 'accept' } })).error.code, 'invalidDecision');
  }
  assert.deepEqual(f.connection.sent, []);
  // A native read for this request must still identify the admitted Thread.
  thread.id = f.otherThreadId;
  const scope = await f.request('wrong-native-thread', command, request);
  assert.equal((await f.detail(scope)).restriction, 'unknownEnvironment');
  assert.equal((await f.submit(scope)).error.code, 'invalidDecision');
  assert.deepEqual(f.connection.sent, []);
});

test('R08 refreshes native evidence on submit and rechecks the canonical cwd at native write', async t => {
  const f = await cardFixture(t, { sandbox: 'workspace-write' });
  const thread = f.connection.threads.get(f.threadId);
  thread.environments = [localEnvironment(f.a)];
  const cwd = join(f.a, 'subdir');
  await mkdir(cwd);
  const scope = await f.request('changing', command, { environmentId: 'local', command: 'echo fixture', cwd });
  assert.ok((await f.detail(scope)).decisions.includes('accept'));
  thread.environments = [{ ...localEnvironment(f.a), runtimeWorkspaceRoots: [f.connection.threads.get(f.otherThreadId).cwd] }];
  assert.equal((await f.submit(scope)).error.code, 'previewChanged');
  assert.deepEqual(f.connection.sent, []);

  thread.environments = [localEnvironment(f.a)];
  const queued = Promise.withResolvers(), release = Promise.withResolvers();
  f.connection.waitForWrite = () => { queued.resolve(); return release.promise; };
  const submitting = f.submit(scope);
  await queued.promise;
  await rename(cwd, join(f.a, 'moved'));
  release.resolve();
  assert.equal((await submitting).error.code, 'previewChanged');
  assert.deepEqual(f.connection.sent, []);
  assert.equal((await f.detail(scope)).restriction, 'unknownEnvironment');
  f.connection.complete(f.threadId, f.turn.id);
  assert.equal((await f.submit(scope)).state, 'stale');
  assert.deepEqual(f.connection.sent, []);
});

test('R08 local confirmation must still match native evidence after the human decision', async t => {
  const entered = Promise.withResolvers(), approve = Promise.withResolvers();
  const f = await cardFixture(t, { sandbox: 'workspace-write', confirmLocal: () => { entered.resolve(); return approve.promise; } });
  const thread = f.connection.threads.get(f.threadId);
  thread.environments = [localEnvironment(f.a)];
  const scope = await f.request('local-confirmation', command, { environmentId: 'local', command: 'echo fixture', cwd: f.a });
  const response = { ...scope, result: { decision: 'accept' } };
  const responding = f.bridge.respond(response);
  await entered.promise;
  thread.environments = [];
  approve.resolve(true);
  assert.equal((await responding).error.code, 'previewChanged');
  assert.deepEqual(f.connection.sent, []);
  thread.environments = [localEnvironment(f.a)];
  assert.deepEqual(await f.bridge.respond(response), { state: 'forwarded', decision: 'accept' });
  assert.deepEqual(f.connection.sent, [{ id: 'local-confirmation', payload: { result: { decision: 'accept' } } }]);
});

async function elicitationFixture(t, options) {
  const f = await cardFixture(t, options);
  return { ...f, requestNative: f.request, emit: (id, params) => f.emit(id, elicitation, params),
    request: (id, params) => f.request(id, elicitation, params),
    send: (scope, decision, content) => f.submit({ ...scope, decision, content }) };
}

function fileEvents({ connection, threadId, turn }) {
  const emit = (method, params, scope) => connection.emit('notification', {
    method, params: { threadId, turnId: turn.id, ...scope, ...params }
  });
  return {
    started: (itemId, changes) => emit('item/started', { item: { id: itemId, type: 'fileChange', status: 'inProgress', changes } }),
    updated: (itemId, changes, scope) => emit('item/fileChange/patchUpdated', { itemId, changes }, scope),
    completed: (itemId, changes) => emit('item/completed', { item: { id: itemId, type: 'fileChange', status: 'completed', changes } }),
    turnDiff: diff => emit('turn/diff/updated', { diff })
  };
}

const patchChange = diff => ({ path: 'src/old.txt', kind: { type: 'update', move_path: 'src/new.txt' }, diff });
const emptyFileChanges = [
  { path: 'create-empty.txt', kind: { type: 'add' }, diff: '' },
  { path: 'remove-empty.txt', kind: { type: 'delete' }, diff: '' }
];

test('file card requires the exact native item and sends an accept only for the latest preview', async t => {
  const f = await cardFixture(t);
  const { started, updated, turnDiff } = fileEvents(f);
  const first = [patchChange('@@ -1 +1 @@\n-before\n+after\n')];
  const nativeId = JSON.rawJSON('9223372036854775807');
  const scope = await f.request(nativeId, file, { itemId: 'target' });
  updated('target', first, { threadId: f.otherThreadId, turnId: 'other-thread-turn' });
  updated('target', first, { turnId: 'old-turn' });
  updated('other-item', first);
  turnDiff(first[0].diff);
  assert.equal((await f.detail(scope)).restriction, 'missingPatch');
  assert.equal((await f.submit(scope)).error.code, 'invalidDecision');
  started('target', first);
  const preview = await f.detail(scope);
  assert.deepEqual(preview.changes, first.map(({ diff, ...change }) => change));
  const old = await f.argsFor(scope);
  updated('target', first);
  assert.equal((await f.bridge.browserRespond(old)).error.code, 'previewChanged');
  assert.equal(f.connection.sent.length, 0);
  const next = [patchChange('@@ -1 +1 @@\n-before\n+final\n'), { path: 'delete.txt', kind: { type: 'delete' }, diff: '-removed\n' }];
  updated('target', next);
  started('target', first);
  const current = await f.detail(scope);
  assert.deepEqual(current.changes, next.map(({ diff, ...change }) => change));
  assert.notEqual(current.previewDigest, preview.previewDigest);
  const accept = await f.argsFor(scope);
  assert.equal((await f.bridge.browserRespond(accept)).state, 'forwarded');
  assert.equal((await f.bridge.browserRespond(accept)).state, 'alreadyResponded');
  assert.equal(JSON.stringify(f.connection.sent), '[{"id":9223372036854775807,"payload":{"result":{"decision":"accept"}}}]');
});

test('a queued reply rechecks the file preview immediately before writing to the native stream', async t => {
  const f = await cardFixture(t);
  const { updated } = fileEvents(f);
  updated('queued', emptyFileChanges);
  const scope = await f.request('queued-id', file, { itemId: 'queued' });
  let release, signalQueued;
  const queued = new Promise(resolve => { signalQueued = resolve; });
  f.connection.waitForWrite = () => new Promise(resolve => { release = resolve; signalQueued(); });
  const response = f.submit(scope);
  await queued;
  assert.equal((await f.detail(scope)).state, 'pending');
  updated('queued', [patchChange('+while queued\n')]);
  f.connection.waitForWrite = undefined;
  release();
  assert.equal((await response).error.code, 'previewChanged');
  assert.deepEqual(f.connection.sent, []);
  assert.equal((await f.submit({ ...scope, decision: 'decline' })).state, 'forwarded');
  assert.deepEqual(f.connection.sent, [{ id: 'queued-id', payload: { result: { decision: 'decline' } } }]);
});

test('exact empty file add and delete are approvable while missing diffs stay blocked', async t => {
  const f = await cardFixture(t);
  const { updated } = fileEvents(f);
  const scope = await f.request('empty-file-id', file, { itemId: 'empty-files' });
  updated('other-item', emptyFileChanges);
  assert.equal((await f.detail(scope)).restriction, 'missingPatch');
  updated('empty-files', emptyFileChanges);
  const card = await f.detail(scope);
  assert.equal(card.restriction, null);
  assert.deepEqual(card.changes, emptyFileChanges.map(({ diff, ...change }) => change));
  assert.deepEqual(card.decisions, ['accept', 'decline', 'cancel']);
  const originalProof = await f.argsFor(scope);
  const { path, kind } = emptyFileChanges[0];
  updated('empty-files', [{ path, kind }]);
  assert.equal((await f.detail(scope)).restriction, 'missingPatch');
  assert.equal((await f.bridge.browserRespond(originalProof)).error.code, 'previewChanged');
  assert.equal((await f.submit(scope)).error.code, 'invalidDecision');
  assert.deepEqual(f.connection.sent, []);
  updated('empty-files', emptyFileChanges);
  assert.deepEqual((await f.detail(scope )).changes, emptyFileChanges.map(({ diff, ...change }) => change));
  assert.equal((await f.submit(scope)).state, 'forwarded');
  assert.deepEqual(f.connection.sent, [{ id: 'empty-file-id', payload: { result: { decision: 'accept' } } }]);
});

test('file card allows refusal after redaction, update, completion or an unavailable diff', async t => {
  const f = await cardFixture(t);
  const { started, updated, completed } = fileEvents(f);
  const visible = [patchChange('+visible\n')];
  started('updated', visible);
  const scope = await f.request('update-id', file, { itemId: 'updated' });
  const reject = await f.argsFor({ ...scope, decision: 'cancel' });
  updated('updated', [patchChange('+private-test-secret\n')]);
  const hidden = await f.detail(scope);
  assert.equal(hidden.restriction, 'redacted');
  assert.equal(hidden.changes, undefined);
  assert.equal((await f.submit(scope)).error.code, 'invalidDecision');
  assert.equal((await f.bridge.browserRespond(reject)).state, 'forwarded');
  assert.deepEqual(f.connection.sent[0], { id: 'update-id', payload: { result: { decision: 'cancel' } } });
  const cases = [
    ['empty', [patchChange('')], 'missingPatch'],
    ['unsafe', [patchChange('echo \u202e edited')], 'missingPatch'],
    ['large', [patchChange('x'.repeat(64 * 1024))], 'missingPatch'],
    ['grant', visible, 'fileGrantRoot'],
    ['closed', visible, 'closedPatch']
  ];
  for (const [itemId, changes, restriction] of cases) {
    updated(itemId, changes);
    if (itemId === 'closed') {
      completed(itemId, changes);
      updated(itemId, changes);
    }
    const native = await f.request(itemId, file, { itemId, ...(itemId === 'grant' && { grantRoot: f.a }) });
    const card = await f.detail(native);
    assert.equal(card.restriction, restriction);
    assert.deepEqual(card.decisions, ['decline', 'cancel']);
    assert.equal((await f.submit(native)).error.code, 'invalidDecision');
    assert.equal((await f.submit({ ...native, decision: 'decline' })).state, 'forwarded');
  }
});

test('local confirmation receives the exact patch and a concurrent update invalidates it', async t => {
  let complete, displayed;
  const entered = new Promise(resolve => { displayed = resolve; });
  const f = await cardFixture(t, { confirmLocal: ({ params }) => new Promise(resolve => {
    complete = resolve;
    displayed(params);
  }) });
  const { updated } = fileEvents(f);
  const scope = await f.request('file-terminal', file, { itemId: 'terminal' });
  const approve = { ...scope, result: { decision: 'accept' } };
  assert.equal((await f.bridge.respond(approve)).error.code, 'invalidDecision');
  const changes = [patchChange('+shown\n')];
  updated('terminal', changes);
  const response = f.bridge.respond(approve);
  assert.deepEqual((await entered).changes, changes);
  updated('terminal', [patchChange('+replaced\n')]);
  complete(true);
  assert.equal((await response).error.code, 'previewChanged');
  assert.deepEqual(f.connection.sent, []);
  assert.equal((await f.submit({ ...scope, decision: 'decline' })).state, 'forwarded');
});

test('permission card omits the native profile but V1 only permits the synthesized turn refusal', async t => {
  const f = await cardFixture(t, { sandbox: 'workspace-write', networkAccess: true });
  const permissions = { network: { enabled: true }, fileSystem: {
    read: [f.a], write: [f.a], globScanMaxDepth: 2,
    entries: [
      { access: 'read', path: { type: 'path', path: f.a } },
      { access: 'write', path: { type: 'glob_pattern', pattern: '**/draft.txt' } },
      { access: 'deny', path: { type: 'special', value: { kind: 'tmpdir' } } }
    ]
  } };
  const scope = await f.request('grant-attempt', permission, { cwd: f.a, permissions });
  const detail = await f.detail(scope);
  assert.equal(detail.scope, 'turn');
  assert.deepEqual(detail.permissionProfile, undefined);
  assert.equal(detail.restriction, 'permissionPolicy');
  assert.deepEqual(detail.decisions, ['decline']);
  assert.equal((await f.submit(scope)).error.code, 'invalidDecision');
  assert.equal((await f.submit({ ...scope, decision: 'decline', content: { permissions, scope: 'session' } })).error.code, 'invalidContent');
  await assert.rejects(f.bridge.respond({ ...scope, result: { permissions, scope: 'turn' } }));
  assert.deepEqual(f.connection.sent, []);
  assert.deepEqual(await f.submit({ ...scope, decision: 'decline' }), { state: 'forwarded', decision: 'decline' });
  assert.deepEqual(f.connection.sent, [{ id: 'grant-attempt', payload: { result: { permissions: {}, scope: 'turn' } } }]);
});

test('configured one-time network decisions use the exact target and unsupported command variants explain refusal', async t => {
  const f = await cardFixture(t, { sandbox: 'workspace-write', networkAccess: true });
  const networkApprovalContext = { host: 'service.example.invalid:443', protocol: 'https' };
  const scope = await f.request('network-approved', command, { networkApprovalContext });
  const preview = await f.detail(scope);
  assert.equal(preview.commandKind, 'command');
  assert.equal(preview.command, undefined);
  assert.deepEqual(preview.network, networkApprovalContext);
  assert.deepEqual(preview.decisions, ['accept', 'decline', 'cancel']);
  assert.equal((await f.submit(scope)).state, 'forwarded');
  assert.deepEqual(f.connection.sent[0].payload, { result: { decision: 'accept' } });
  for (const [params, code] of [
    [{ kind: 'writeStdin', approvalId: 'terminal-callback' }, 'stdinUnavailable'],
    [{ kind: 'humanCommand' }, 'humanApprovalCapability'],
    [{ additionalPermissions: { network: { enabled: true } } }, 'permissionPolicy'],
    [{ environmentId: 'unverified-environment' }, 'unknownEnvironment'],
    [{ networkApprovalContext: { ...networkApprovalContext, host: 'https://injected.invalid/' } }, 'unsafeCommand']
  ]) {
    const native = await f.request(code, command, { command: 'echo simulated', cwd: f.a, ...params });
    const card = await f.detail(native);
    assert.equal(card.commandKind, params.kind ?? 'command');
    assert.equal(card.restriction, code);
    assert.deepEqual(card.decisions, ['decline', 'cancel']);
    assert.equal((await f.submit({ ...native, decision: 'decline' })).state, 'forwarded');
  }
});

const elicitationForm = (properties = {}, required) => ({
  mode: 'form', serverName: 'computer-use', message: 'Allow Codex to use Grok Bot?',
  requestedSchema: { type: 'object', properties, ...(required && { required }) }
});

test('progress reports form waiting independently of open, restricted and responding native actions', async t => {
  await t.test('restricted form alone waits with only cancel available', async t => {
    const f = await cardFixture(t);
    const restricted = await f.request('restricted-form', elicitation, elicitationForm({ accessToken: { type: 'string' } }));
    const { pendingRequests } = await f.receive();
    assert.deepEqual(pendingRequests.map(request => [request.requestHandle, request.responding]),
      [[restricted.requestHandle, false]]);
    const preview = await f.detail(restricted);
    assert.equal(preview.state, 'ready');
    assert.equal(preview.restriction, 'credentialHandoff');
    assert.deepEqual(preview.decisions, ['cancel']);
    const snapshot = await f.bridge.progress({ epoch: 'e', threadId: f.threadId, turnId: f.turn.id });
    assert.equal(snapshot.waiting, 'form');
    assert.equal(snapshot.pendingApprovals, 1);
    assert.deepEqual(f.connection.sent, []);
  });

  const entered = Promise.withResolvers(), confirmation = Promise.withResolvers();
  const f = await cardFixture(t, { confirmLocal: async () => {
    entered.resolve();
    return confirmation.promise;
  } });
  const progress = () => f.bridge.progress({ epoch: 'e', threadId: f.threadId, turnId: f.turn.id });
  const ordinary = await f.request('ordinary-form', elicitation, elicitationForm());
  const open = await f.detail(ordinary);
  assert.equal(open.state, 'ready');
  assert.ok(open.decisions.includes('accept'));
  assert.equal((await progress()).waiting, 'form');

  const restricted = await f.request('restricted-form', elicitation, elicitationForm({ accessToken: { type: 'string' } }));
  const preview = await f.detail(restricted);
  assert.equal(preview.restriction, 'credentialHandoff');
  assert.deepEqual(preview.decisions, ['cancel']);
  assert.equal((await progress()).pendingApprovals, 2);
  assert.equal((await progress()).waiting, 'form');

  const args = await f.argsFor({ ...ordinary, content: {} });
  const submission = f.bridge.browserRespond(args);
  try {
    await entered.promise;
    assert.equal((await f.detail(ordinary)).state, 'pending');
    assert.equal((await f.receive()).pendingRequests.find(request => request.requestHandle === ordinary.requestHandle).responding, true);
    const snapshot = await progress();
    assert.equal(snapshot.waiting, 'form');
    assert.equal(snapshot.waitingResponding, undefined);
    assert.equal(snapshot.pendingApprovals, 2);
    assert.deepEqual(f.connection.sent, []);

    f.connection.emit('notification', { method: 'serverRequest/resolved', params: {
      threadId: f.threadId, requestId: 'restricted-form'
    } });
    const { pendingRequests } = await f.receive();
    assert.deepEqual(pendingRequests.map(request => [request.requestHandle, request.responding]),
      [[ordinary.requestHandle, true]]);
    const responding = await f.detail(ordinary);
    assert.equal(responding.state, 'pending');
    assert.equal(responding.decisions, undefined);
    const respondingOnly = await progress();
    assert.equal(respondingOnly.waiting, 'form');
    assert.equal(respondingOnly.waitingResponding, true);
    assert.equal(progressFacts(respondingOnly).waitingResponding, true);
    assert.equal(respondingOnly.pendingApprovals, 1);
    assert.deepEqual(f.connection.sent, []);
  } finally {
    confirmation.resolve(false);
  }
  assert.equal((await submission).error.code, 'localConfirmationRequired');
  assert.deepEqual(f.connection.sent, []);
});

const nullableForm = () => {
  const form = elicitationForm({
    name: { type: 'string', title: null, description: null, default: null, minLength: null, maxLength: 4, format: null },
    email: { type: 'string', maxLength: null, format: 'email' },
    count: { type: 'number', minimum: 2, maximum: null },
    score: { type: 'number', minimum: null, maximum: 3 },
    flags: { type: 'array', items: { type: 'string', enum: ['a', 'b'] }, minItems: null, maxItems: 1, default: null },
    labels: { type: 'array', items: { type: 'string', enum: ['a', 'b'] }, minItems: 1, maxItems: null },
    mode: { type: 'string', enum: ['a', 'b'], enumNames: null },
    enabled: { type: 'boolean', default: null }
  });
  return { ...form, requestedSchema: { ...form.requestedSchema, required: null, $schema: null } };
};

test('nullable optional native form constraints are treated as absent without changing the request', async t => {
  const { connection, request, send, detail } = await elicitationFixture(t);
  const form = nullableForm();
  const original = structuredClone(form);
  const scope = await request('nullable-form', form);
  const card = await detail(scope);
  const fields = Object.fromEntries(card.fields.map(field => [field.name, field]));
  assert.deepEqual(card.decisions, ['accept', 'decline', 'cancel']);
  assert.deepEqual(fields.name, { name: 'name', required: false, type: 'string', maxLength: 4 });
  assert.deepEqual(fields.mode.options.map(option => option.label), ['a', 'b']);
  for (const content of [{ name: 'large' }, { email: 'invalid' }, { count: 1 }, { score: 4 }, { flags: ['a', 'b'] }, { labels: [] }]) {
    assert.equal((await send(scope, 'accept', content)).error.code, 'invalidContent');
  }
  assert.equal((await detail(scope)).previewDigest, card.previewDigest);
  assert.deepEqual(form, original);
  const content = { name: '', email: 'a@example.invalid', count: 2, score: 3, flags: [], labels: ['a'], mode: 'a' };
  assert.equal((await send(scope, 'accept', { ...content, mode: fields.mode.options[0].value, labels: [fields.labels.options[0].value] })).state, 'forwarded');
  assert.deepEqual(connection.sent, [{ id: 'nullable-form', payload: { result: { action: 'accept', content } } }]);
});

test('browser MCP empty form returns an object on the exact native request ID', async t => {
  const { bridge, connection, request, send, otherThreadId, detail } = await elicitationFixture(t);
  const id = JSON.rawJSON('9223372036854775807');
  const scope = await request(id, { ...elicitationForm(), turnId: null });
  const card = await detail(scope);
  assert.equal(card.kind, 'elicitation');
  assert.equal(card.mode, 'form');
  assert.equal(card.serverName, 'computer-use');
  assert.equal(card.message, 'Allow Codex to use Grok Bot?');
  assert.deepEqual(card.fields, []);
  assert.deepEqual(card.decisions, ['accept', 'decline', 'cancel']);
  assert.equal((await send(scope, 'accept', { tampered: true })).error.code, 'invalidContent');
  assert.equal((await send(scope, 'decline', {})).error.code, 'invalidContent');
  assert.equal((await send({ ...scope, threadId: otherThreadId }, 'accept', {})).state, 'stale');
  assert.equal((await send({ ...scope, threadId: otherThreadId }, 'accept', {})).state, 'stale');
  assert.equal((await send({ ...scope, epoch: 'old' }, 'accept', {})).state, 'stale');
  assert.equal((await send(scope, 'accept', null)).error.code, 'invalidContent');
  assert.equal((await send(scope, 'decline', {})).error.code, 'invalidContent');
  assert.equal(connection.sent.length, 0);
  const results = await Promise.all([send(scope, 'accept', {}), send(scope, 'accept', {})]);
  assert.equal(results.filter(result => result.state === 'forwarded').length, 1);
  assert.ok(results.some(result => ['pending', 'alreadyResponded'].includes(result.state)));
  assert.deepEqual(await send(scope, 'accept', {}), { state: 'alreadyResponded', decision: 'accept' });
  assert.equal(JSON.stringify(connection.sent), '[{"id":9223372036854775807,"payload":{"result":{"action":"accept","content":{}}}}]');
  assert.equal((await bridge.browserApprovalCard(scope)).decision, 'accept');

  const alias = await request(2, { ...elicitationForm(), mode: 'openai/form' });
  assert.equal((await bridge.browserApprovalCard(alias)).mode, 'form');
  assert.equal((await send(alias, 'accept', {})).state, 'forwarded');
  assert.deepEqual(connection.sent.at(-1).payload.result, { action: 'accept', content: {} });
});

test('browser form validates native fields, defaults, formats and content limits on the server', async t => {
  const { bridge, connection, request, send, detail } = await elicitationFixture(t);
  const properties = {
    name: { type: 'string', title: 'Name', description: 'Shown to the server', minLength: 2, maxLength: 10, default: '忆' },
    amount: { type: 'number', minimum: 1.25, maximum: 3.5, default: 2.5 },
    units: { type: 'integer', minimum: 1, maximum: 4 },
    confirmed: { type: 'boolean', default: false },
    email: { type: 'string', format: 'email', default: 'invalid' },
    dated: { type: 'string', format: 'date' },
    time: { type: 'string', format: 'date-time' },
    uri: { type: 'string', format: 'uri' },
    one: { type: 'string', enum: ['a', 'b'], enumNames: ['Label A', 'Label B'], default: 'b' },
    two: { type: 'string', oneOf: [{ const: 'x', title: 'Label X' }, { const: 'y', title: 'Label Y' }] },
    many: { type: 'array', items: { type: 'string', enum: ['a', 'b', 'c'] }, minItems: 1, maxItems: 2, default: ['b', 'a'] },
    titled: { type: 'array', items: { anyOf: [{ const: 'm', title: 'Label M' }, { const: 'n', title: 'Label N' }] }, minItems: 0 },
    extraText: { type: 'string' }, safeInteger: { type: 'integer' }, '2': { type: 'boolean' }, '10': { type: 'boolean' }
  };
  const required = ['name', 'amount', 'units', 'confirmed', 'one', 'two', 'many', 'titled'];
  const scope = await request('form-id', { ...elicitationForm(properties, required), mode: 'openaiForm' });
  const card = await detail(scope);
  const fields = Object.fromEntries(card.fields.map(field => [field.name, field]));
  assert.equal(fields.name.description, 'Shown to the server');
  assert.equal(fields.name.required, true);
  assert.equal(Object.hasOwn(fields.name, 'default'), false);
  assert.equal(Object.hasOwn(fields.email, 'default'), false);
  assert.equal(fields.amount.default, undefined);
  assert.equal(fields.confirmed.default, undefined);
  assert.equal(fields.many.default, undefined);
  assert.equal(fields.one.options[0].label, 'Label A');
  assert.equal(fields.two.options[1].label, 'Label Y');
  assert.equal(fields.titled.options[0].label, 'Label M');
  const valid = { name: 'Grok 😺', amount: 1.75, units: 3, confirmed: false, one: 'b', two: 'x', many: ['b', 'a'],
    titled: [], '2': true, '10': false, email: 'a@example.invalid', dated: '2024-02-29', time: '2024-02-29T10:00:00Z', uri: 'urn:test:example' };
  const publicContent = { ...valid, one: fields.one.options[1].value, two: fields.two.options[0].value,
    many: [fields.many.options[1].value, fields.many.options[0].value] };
  const missing = { ...publicContent };
  delete missing.name;
  const invalid = [
    missing, { ...publicContent, other: true }, { ...publicContent, name: true }, { ...publicContent, name: '😺' },
    { ...publicContent, name: 'x'.repeat(11) }, { ...publicContent, amount: '2.5' }, { ...publicContent, amount: 4 }, { ...publicContent, amount: 1 },
    { ...publicContent, units: 2.5 }, { ...publicContent, confirmed: 'false' }, { ...publicContent, one: 'Label A' }, { ...publicContent, two: 'z' },
    { ...publicContent, many: [] }, { ...publicContent, many: fields.many.options.map(option => option.value) }, { ...publicContent, many: ['a', 'a'] }, { ...publicContent, many: ['bad'] },
    { ...publicContent, titled: ['bad'] }, { ...publicContent, email: 'invalid' }, { ...publicContent, dated: '2023-02-29' },
    { ...publicContent, time: '2024-02-29' }, { ...publicContent, uri: '/relative' }, { ...publicContent, safeInteger: Number.MAX_SAFE_INTEGER + 1 },
    { ...publicContent, extraText: '猫'.repeat(3000) }
  ];
  for (const content of invalid) assert.equal((await send(scope, 'accept', content)).error.code, 'invalidContent');
  assert.equal((await bridge.respond({ ...scope, result: { action: 'accept', content: missing } })).error.code, 'invalidContent');
  assert.equal(connection.sent.length, 0);
  const reordered = Object.fromEntries(Object.entries(publicContent).reverse());
  assert.equal((await send(scope, 'accept', reordered)).state, 'forwarded');
  assert.deepEqual(connection.sent, [{ id: 'form-id', payload: { result: { action: 'accept', content: valid } } }]);
});

test('unsupported schemas keep only explicit refusal paths and oversized requests are refused at intake', async t => {
  const { bridge, connection, request, send, emit, receive, detail } = await elicitationFixture(t);
  const schema = { type: 'object', properties: {} };
  const unsupported = [
    null, { ...schema, $ref: 'https://example.invalid/schema' },
    { ...schema, additionalProperties: null },
    { ...schema, properties: { invalid: { type: 'array', items: null } } },
    { ...schema, properties: { nested: { type: 'object' } } },
    { ...schema, properties: { complex: { type: 'string', pattern: '.*' } } },
    { ...schema, required: ['unknown'] },
    { ...schema, properties: { bound: { type: 'string', minLength: -1 } } },
    { ...schema, properties: { enum: { type: 'string', enum: ['x', 'x'] } } },
    { ...schema, properties: { items: { type: 'array', items: { anyOf: [{ $ref: 'https://example.invalid' }] } } } },
    { ...schema, properties: { sanitized: { type: 'string', default: 'private-test-secret' } } },
    JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}')
  ];
  for (const [id, requestedSchema] of unsupported.entries()) {
    const scope = await request(id, { ...elicitationForm(), mode: 'openaiForm', requestedSchema });
    const card = await detail(scope);
    assert.equal(card.fields, null);
    assert.deepEqual(card.decisions, ['decline', 'cancel']);
    assert.equal((await send(scope, 'accept', {})).error.code, 'invalidDecision');
    const expectedTerminalCode = requestedSchema?.properties?.sanitized ? 'invalidDecision' : 'invalidContent';
    assert.equal((await bridge.respond({ ...scope, result: { action: 'accept', content: {} } })).error.code, expectedTerminalCode);
    assert.equal(connection.sent.length, id);
    assert.equal((await send(scope, 'decline')).state, 'forwarded');
    assert.deepEqual(connection.sent.at(-1).payload.result, { action: 'decline', content: null });
  }
  emit('oversized', elicitationForm({ huge: { type: 'string', description: 'x'.repeat(7000) } }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual((await receive()).pendingRequests, []);
  assert.equal(connection.sent.at(-1).id, 'oversized');
  assert.equal(connection.sent.at(-1).payload.error.code, -32000);
});

async function approvalSdk(t, bridge) {
  const server = buildMcp(bridge, undefined, '<main>Fixture</main>');
  const client = new Client({ name: 'r08-regression', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverSide);
  await client.connect(clientSide);
  return async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
}

test('R08-R01 SDK card options are opaque and bound to the exact field and pending preview', async t => {
  const { bridge, connection, request, otherThreadId } = await elicitationFixture(t);
  const tool = await approvalSdk(t, bridge);
  const secretLike = 'ghp_' + 'X'.repeat(24);
  const source = elicitationForm({
    choice: { type: 'string', oneOf: [{ const: secretLike, title: 'Blue' }] },
    choices: { type: 'array', items: { enum: ['east', 'west'] }, minItems: 1 }
  }, ['choice', 'choices']);
  const first = await request('opaque-first', source);
  const second = await request('opaque-second', source);
  const preview = await tool('codex_approval_card', first);
  const refreshed = await tool('codex_approval_read', first);
  assert.equal(JSON.stringify(preview).includes(secretLike), false);
  assert.deepEqual(refreshed, preview);
  const other = await tool('codex_approval_card', second);
  const [choice, choices] = preview.fields;
  const scalar = choice.options[0].value, multi = choices.options[0].value;
  assert.notEqual(scalar, other.fields[0].options[0].value);
  const args = { ...first, decision: 'accept', previewDigest: preview.previewDigest, content: { choice: scalar, choices: [multi] } };
  const submit = value => tool('codex_approval_submit', value);
  for (const content of [{ choice: secretLike, choices: [multi] }, { choice: scalar, choices: [multi, multi] },
    { choice: multi, choices: [scalar] }, { choice: 'unknown', choices: [multi] }]) {
    assert.equal((await submit({ ...args, content })).error.code, 'invalidContent');
  }
  assert.equal((await submit({ ...args, ...second, previewDigest: other.previewDigest })).error.code, 'invalidContent');
  assert.equal((await submit({ ...args, ...second })).error.code, 'previewChanged');
  assert.equal((await submit({ ...args, threadId: otherThreadId })).state, 'stale');
  assert.equal((await submit({ ...args, decision: 'decline' })).error.code, 'invalidContent');
  assert.deepEqual(connection.sent, []);
  assert.equal((await submit(args)).state, 'forwarded');
  assert.deepEqual(connection.sent, [{ id: 'opaque-first', payload: { result: { action: 'accept',
    content: { choice: secretLike, choices: ['east'] } } } }]);
  assert.equal((await submit(args)).state, 'alreadyResponded');
  for (const [index, field] of [
    { type: 'string', title: secretLike },
    { type: 'string', description: 'Value: ' + secretLike },
    { type: 'string', enum: [secretLike] },
    { type: 'string', oneOf: [{ const: 'green', title: secretLike }] }
  ].entries()) {
    const scope = await request('blocked-caption-' + index, elicitationForm({ field }));
    const summary = await tool('codex_approval_card', scope);
    assert.equal(JSON.stringify(summary).includes(secretLike), false);
    assert.equal(summary.fields, null);
    assert.deepEqual(summary.decisions, ['decline', 'cancel']);
    assert.equal((await submit({ ...scope, decision: 'accept', previewDigest: summary.previewDigest, content: { field: 'green' } })).error.code, 'invalidDecision');
    assert.equal((await tool('codex_respond', { ...scope, result: { action: 'accept', content: { field: 'green' } } })).state, 'error');
  }
  assert.equal(connection.sent.length, 1);
});

test('R08-R02 SDK rejects canonical cwd drift before and after confirmation and at the native write boundary', async t => {
  for (const toolName of ['codex_respond', 'codex_approval_submit']) {
    for (const phase of ['before', 'confirm', 'write']) {
      await t.test(toolName + ' ' + phase, async t => {
        const entered = Promise.withResolvers(), release = Promise.withResolvers();
        let confirmations = 0;
        const f = await cardFixture(t, { confirmLocal: async () => {
          confirmations++;
          if (phase === 'confirm') { entered.resolve(); await release.promise; }
          return true;
        } });
        const tool = await approvalSdk(t, f.bridge);
        const scope = await f.request('cwd-drift', command, { command: 'echo fixture', cwd: f.a });
        const preview = await tool('codex_approval_card', scope);
        if (phase === 'write') f.connection.waitForWrite = () => { entered.resolve(); return release.promise; };
        const respond = () => tool(toolName, toolName === 'codex_respond' ? { ...scope, result: { decision: 'accept' } }
          : { ...scope, decision: 'accept', previewDigest: preview.previewDigest, content: null });
        let sent;
        if (phase !== 'before') {
          sent = respond();
          await entered.promise;
        }
        const moved = f.a + '-saved';
        await rename(f.a, moved);
        let linked = false;
        try {
          await symlink(f.b, f.a, process.platform === 'win32' ? 'junction' : 'dir');
          linked = true;
          assert.equal(await realpath(f.a), await realpath(f.b));
          sent ??= respond();
          release.resolve();
          assert.equal((await sent).state, 'stale');
          assert.equal(confirmations, phase === 'before' ? 0 : 1);
          assert.deepEqual(f.connection.sent, []);
        } finally {
          release.resolve();
          await sent;
          if (linked) await unlink(f.a);
          await rename(moved, f.a);
        }
      });
    }
  }
});

test('R08 production SDK exposes a bounded preview and demands independent confirmation for allow', async t => {
  const { bridgeOptions } = productionBrowserApproval(true, 'on-request');
  assert.equal(productionBrowserApproval(false, 'on-request').bridgeOptions.browserApprovals, false);
  assert.equal(productionBrowserApproval(true, 'never').bridgeOptions.browserApprovals, false);
  const seen = [], entered = Promise.withResolvers(), decision = Promise.withResolvers();
  const { bridge, connection, a, call, start } = await fixture(t, {
    ...bridgeOptions, confirmLocal: async details => {
      seen.push(details.params.command);
      if (seen.length === 1) return false;
      entered.resolve();
      return decision.promise;
    }
  });
  const threadId = await start(a);
  const { result: { turn } } = await call('turn/start', { threadId, input: turnInput });
  const native = nativeRequest('r08-fixture', threadId, turn.id);
  native.params.cwd = a;
  connection.emit('request', native);
  await new Promise(resolve => setImmediate(resolve));
  const [{ requestHandle }] = (await bridge.receive({ epoch: 'e', threadId, waitMs: 0 })).pendingRequests;
  const scope = { epoch: 'e', threadId, requestHandle };
  const server = buildMcp(bridge, undefined, '<main>Fixture</main>');
  const client = new Client({ name: 'production-approval-fixture', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  const tool = (name, args, _meta) => client.callTool({ name, arguments: args, _meta });
  assert.equal((await client.listTools()).tools.some(({name}) => /codex_approval_(pair|detail)$/.test(name)), false);
  assert.equal((await tool('codex_approval_pair', scope)).isError, true);
  const preview = (await tool('codex_approval_card', scope)).structuredContent;
  assert.equal(preview.command, undefined);
  assert.deepEqual((await tool('codex_approval_read', scope)).structuredContent, preview);
  assert.deepEqual(seen, []);
  const args = { ...scope, decision: 'accept', content: null, previewDigest: preview.previewDigest };
  assert.equal((await tool('codex_approval_submit', {...args, previewDigest: '0'.repeat(64)})).structuredContent.error.code, 'previewChanged');
  assert.equal((await tool('codex_approval_submit', args, { humanApproved: true })).structuredContent.error.code, 'localConfirmationRequired');
  assert.deepEqual(connection.sent, []);
  const pending = tool('codex_approval_submit', args);
  await entered.promise;
  assert.deepEqual(connection.sent, []);
  assert.equal((await tool('codex_approval_submit', args)).structuredContent.state, 'pending');
  decision.resolve(true);
  assert.equal((await pending).structuredContent.state, 'forwarded');
  assert.equal((await tool('codex_approval_submit', args)).structuredContent.state, 'alreadyResponded');
  assert.deepEqual(seen, [native.params.command, native.params.command]);
  assert.equal(connection.sent.length, 1);
});

test('R08 application access form cannot accept on a non-interactive production console', { skip: !!(process.stdin.isTTY && process.stderr.isTTY) }, async t => {
  const { connection, request, send, detail } = await elicitationFixture(t, {
    ...productionBrowserApproval(true, 'on-request').bridgeOptions,
    confirmLocal: localConfirmation(value => value)
  });
  const scope = await request('application-access', {
    ...elicitationForm({}), message: 'Allow Computer Use to access Synthetic Fixture?'
  });
  assert.equal((await detail(scope)).message, 'Allow Computer Use to access Synthetic Fixture?');
  assert.equal((await send(scope, 'accept', {})).error.code, 'localConfirmationRequired');
  assert.deepEqual(connection.sent, []);
  assert.equal((await send(scope, 'cancel')).decision, 'cancel');
});

test('R08 a locally confirmed card cannot accept after its own approval deadline', async t => {
  const entered = Promise.withResolvers(), allowed = Promise.withResolvers();
  const f = await cardFixture(t, { confirmLocal: async ({ signal }) => {
    entered.resolve(signal);
    return allowed.promise;
  } });
  const scope = await f.request('expired-card', command, { command: 'echo fixture', cwd: f.a });
  const deadline = (await f.detail(scope)).expiresAt;
  const accepting = f.submit(scope);
  const signal = await entered.promise;
  f.bridge.pending.now = () => deadline;
  assert.equal((await f.submit({ ...scope, decision: 'cancel' })).state, 'stale');
  assert.equal(signal.aborted, true);
  allowed.resolve(true);
  assert.equal((await accepting).state, 'stale');
  assert.ok(f.connection.sent.every(({ payload }) => payload.result?.decision !== 'accept'));
});

test('forms explicitly requesting credentials take the cancel-only path', async t => {
  const { bridge, connection, request, send, detail } = await elicitationFixture(t);
  for (const description of [
    'This is a test note, and to continue please enter your password in the field.',
    'For payment setup, provide your card number in the value field.',
    'Before continuing, submit your OTP.',
    'For this test, paste the API key here.'
  ]) {
    const scope = await request('credential-form-' + connection.sent.length, elicitationForm({ value: { type: 'string', description } }));
    const preview = await detail(scope);
    assert.equal(preview.restriction, 'credentialHandoff');
    assert.equal(preview.fields, null);
    assert.equal(preview.message, undefined);
    assert.deepEqual(preview.decisions, ['cancel']);
    const before = connection.sent.length;
    assert.equal((await send(scope, 'accept', { value: 'synthetic' })).error.code, 'invalidDecision');
    assert.equal((await bridge.respond({ ...scope, result: { action: 'accept', content: { value: 'synthetic' } } })).error.code, 'invalidDecision');
    assert.equal(connection.sent.length, before);
    assert.equal((await send(scope, 'cancel')).state, 'forwarded');
  }
  const safe = await request('ordinary-form', elicitationForm({ value: { type: 'string', description: 'Please do not enter your password. Enter your city.' } }));
  assert.equal((await detail(safe)).fields[0].name, 'value');
});

test('URL elicitation fails closed without a verified authorization handoff', async t => {
  const { connection, request, send, detail } = await elicitationFixture(t);
  const params = url => ({ serverName: 'mcp', mode: 'url', message: 'Authorize', url, elicitationId: 'auth-1' });
  const scope = await request('https', params('https://auth.example.invalid:8443/sign-in?request=1'));
  const card = await detail(scope);
  assert.equal(card.url, undefined);
  assert.equal((await send(scope, 'accept', {})).error.code, 'invalidDecision');
  assert.equal((await send(scope, 'cancel', null)).state, 'forwarded');
  assert.deepEqual(connection.sent[0], { id: 'https', payload: { result: { action: 'cancel', content: null } } });
  const unsafe = ['http://example.invalid', 'javascript:alert(1)', 'data:text/plain,Hi', 'file:///c:/test',
    'https://user:password@example.invalid', 'https://@example.invalid', '//example.invalid', 'https:///example.invalid',
    'https://', 'https://auth.example.invalid/private-test-secret', 'https://bad.invalid\\@auth.example.invalid'];
  for (const [id, url] of unsafe.entries()) {
    const next = await request(id, params(url));
    const card = await detail(next);
    assert.equal(card.url, undefined, url);
    assert.deepEqual(card.decisions, ['decline', 'cancel']);
    assert.equal((await send(next, 'accept')).error.code, 'invalidDecision');
    assert.equal((await send(next, 'cancel')).state, 'forwarded');
    assert.deepEqual(connection.sent.at(-1).payload.result, { action: 'cancel', content: null });
  }
});

test('CB-01 URL accept stays closed on both reply surfaces', async t => {
  let confirmations = 0;
  const { bridge, connection, request, send, detail } = await elicitationFixture(t, {
    confirmLocal: async () => { confirmations++; return true; }
  });
  const urlParams = url => ({ serverName: 'mcp', mode: 'url', message: 'Authorize', url, elicitationId: 'fixture' });
  const hidden = await request('hidden-url', urlParams('https://auth.example.invalid/private-test-secret'));
  const preview = await detail(hidden);
  assert.equal(preview.url, undefined);
  assert.deepEqual(preview.decisions, ['decline', 'cancel']);
  const terminal = (scope, action) => bridge.respond({ ...scope, result: { action, content: null } });
  assert.equal((await terminal(hidden, 'accept')).error?.code, 'invalidDecision');
  assert.equal((await send(hidden, 'accept', null)).error?.code, 'invalidDecision');
  const safe = await request('safe-url', urlParams('https://auth.example.invalid/sign-in'));
  assert.equal((await terminal(safe, 'accept')).error?.code, 'invalidDecision');
  assert.equal(confirmations, 0);
  assert.deepEqual(connection.sent, []);
  assert.equal((await terminal(hidden, 'cancel')).state, 'forwarded');
  assert.equal((await terminal(hidden, 'cancel')).state, 'alreadyResponded');
  assert.equal((await send(safe, 'accept', null)).error.code, 'invalidDecision');
  assert.equal((await send(safe, 'cancel', null)).state, 'forwarded');
  assert.deepEqual(connection.sent, [
    { id: 'hidden-url', payload: { result: { action: 'cancel', content: null } } },
    { id: 'safe-url', payload: { result: { action: 'cancel', content: null } } }
  ]);
});

test('CB-01 form accept uses the same safe preview gate on both confirmation surfaces', async t => {
  let confirmations = 0;
  const { bridge, connection, request, send, detail } = await elicitationFixture(t, {
    confirmLocal: async () => { confirmations++; return true; }
  });
  const hidden = await request('hidden-form', elicitationForm({ choice: { type: 'string', description: 'private-test-secret' } }));
  const card = await detail(hidden);
  assert.equal(card.fields, null);
  assert.deepEqual(card.decisions, ['decline', 'cancel']);
  const terminal = (scope, action, content) => bridge.respond({ ...scope, result: { action, content } });
  assert.equal((await terminal(hidden, 'accept', {})).error?.code, 'invalidDecision');
  assert.equal((await send(hidden, 'accept', {})).error?.code, 'invalidDecision');
  assert.equal(confirmations, 0);
  assert.deepEqual(connection.sent, []);
  assert.equal((await terminal(hidden, 'decline', null)).state, 'forwarded');
  const safe = await request('safe-form', elicitationForm());
  assert.equal((await terminal(safe, 'accept', {})).state, 'forwarded');
  assert.equal((await terminal(safe, 'accept', {})).state, 'alreadyResponded');
  assert.equal(confirmations, 1);
  assert.deepEqual(connection.sent, [
    { id: 'hidden-form', payload: { result: { action: 'decline', content: null } } },
    { id: 'safe-form', payload: { result: { action: 'accept', content: {} } } }
  ]);
});

test('CB-03 known cross-Thread Turn conflicts close before notification dispatch', async t => {
  const native = approvalSchemaExecutable ? (await installedApprovalProtocol(t)).native : protocol;
  for (const method of ['item/completed', 'turn/completed']) {
    const { bridge, connection, a, b, start, call } = await fixture(t);
    const threadA = await start(a), threadB = await start(b);
    await call('turn/start', { threadId: threadA, input: turnInput });
    const { result: { turn: previousB } } = await call('turn/start', { threadId: threadB, input: turnInput });
    connection.complete(threadB, previousB.id);
    const { result: { turn: activeB } } = await call('turn/start', { threadId: threadB, input: turnInput });
    const itemFor = (threadId, turnId, id) => ({ method: 'item/completed', params: {
      threadId, turnId, completedAtMs: 42, item: { type: 'agentMessage', id, text: 'fixture' }
    } });
    connection.emit('notification', itemFor(threadB, activeB.id, 'valid'));
    connection.emit('notification', itemFor(threadB, previousB.id, 'late'));
    const receive = threadId => bridge.receive({ epoch: 'e', threadId, waitMs: 0 });
    const eventsA = await receive(threadA), eventsB = await receive(threadB);
    assert.equal(eventsA.messages.some(entry => entry.message.method === 'item/completed'), false);
    assert.deepEqual(eventsB.messages.filter(entry => entry.message.method === 'item/completed')
      .map(entry => entry.message.params.item.id), ['valid', 'late']);
    assert.equal(eventsB.gap, false);
    assert.equal(eventsB.threadFault, null);
    const append = t.mock.method(bridge.events, 'append');
    const complete = t.mock.method(bridge.pending, 'completed');
    const conflict = method === 'item/completed' ? itemFor(threadA, activeB.id, 'wrong') :
      { method, params: { threadId: threadA, turn: { ...previousB, status: 'completed', items: [], error: null } } };
    assert.equal(native.notification(conflict.method, conflict.params), true);
    connection.emit('notification', conflict);
    assert.equal(connection.state, 'closed');
    assert.equal(append.mock.callCount(), 0);
    assert.equal(complete.mock.callCount(), 0);
  }
});

test('MCP previews expose only bounded fields even to authenticated direct callers', async t => {
  const confirmations = [];
  const { bridge, connection, otherThreadId, threadId, turn, request, requestNative, send, argsFor } = await elicitationFixture(t, {
    confirmLocal: async ({ params }) => { confirmations.push(params); return false; }
  });
  const html = await readFile(new URL('../src/approval.html', import.meta.url), 'utf8');
  const server = buildMcp(bridge, undefined, html);
  const client = new Client({ name: 'approval-privacy-fixture', version: '1.0.0' });
  t.after(async () => { await client.close(); await server.close(); });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const tool = (name, args) => client.callTool({ name, arguments: args });
  const secrets = ['subdomain-private', 'path-private', 'state-private', 'code-private', 'token-private',
    'signature-private', 'fragment-private', 'form-default-private'];
  const url = 'https://subdomain-private.example.invalid/path-private?state=state-private&code=code-private&token=token-private&signature=signature-private#fragment-private';
  const urlScope = await request('oauth-request', { serverName: 'mcp', mode: 'url', message: 'Continue at ' + url,
    url, elicitationId: 'url-id', _meta: { echo: url } });
  const formScope = await request('typed-request', elicitationForm({ field: { type: 'string', default: secrets.at(-1) } }));
  const urlForm = await request('form-with-link', { ...elicitationForm({}), message: 'Follow ' + url });
  const fileScope = await requestNative('file-request', file, { itemId: 'file-item', reason: 'native-file-reason' });
  const changes = [{ path: 'file-private', kind: { type: 'add' }, diff: '+file-diff-private' }];
  connection.emit('notification', { method: 'item/fileChange/patchUpdated', params: { threadId, turnId: turn.id, itemId: 'file-item', changes } });
  connection.emit('notification', { method: 'turn/diff/updated', params: { threadId, turnId: turn.id, diff: '+file-diff-private' } });
  const permissionProfile = { fileSystem: { write: ['permission-path-private'] } };
  const permissionScope = await requestNative('permission-request', permission, { permissions: permissionProfile });
  secrets.push('native-file-reason', 'file-diff-private', 'permission-path-private');
  const inbox = await tool('codex_thread_events', { epoch: urlScope.epoch, threadId: urlScope.threadId, waitMs: 0 });
  const urlSummary = await tool('codex_approval_card', urlScope);
  const formSummary = await tool('codex_approval_card', formScope);
  for (const result of [inbox, urlSummary, formSummary, await tool('codex_approval_card', urlForm), await tool('codex_approval_card', fileScope), await tool('codex_approval_card', permissionScope)]) {
    for (const secret of secrets) assert.ok(!JSON.stringify(result).includes(secret));
    assert.equal(result._meta, undefined);
  }
  assert.equal(urlSummary.structuredContent.mode, 'url');
  assert.equal(inbox.structuredContent.pendingRequests[0].params.mode, 'url');
  const readDetail = async scope => (await tool('codex_approval_read', scope)).structuredContent;
  assert.deepEqual((await readDetail(urlScope)).decisions, ['decline', 'cancel']);
  assert.deepEqual((await readDetail(urlForm)).decisions, ['decline', 'cancel']);
  assert.equal((await send(urlForm, 'accept', {})).error.code, 'invalidDecision');
  assert.equal((await readDetail(formScope)).fields[0].default, undefined);
  assert.deepEqual((await readDetail(fileScope)).changes, changes.map(({diff, ...change}) => change));
  assert.equal((await readDetail(permissionScope)).permissionProfile, undefined);
  for (const scope of [{ ...urlScope, epoch: 'old' }, { ...urlScope, threadId: otherThreadId }]) {
    assert.equal((await readDetail(scope)).state, 'stale');
  }
  assert.equal((await send(urlScope, 'accept', null)).error.code, 'invalidDecision');
  assert.deepEqual(confirmations, []);
  assert.equal((await send(urlScope, 'cancel', null)).state, 'forwarded');
  assert.equal((await readDetail(urlScope)).state, 'alreadyResponded');
});

test('URL elicitation echoes stay private in public events, RPC replay and scoped history', async t => {
  const { bridge, connection, a, threadId, otherThreadId, turn, request, argsFor } = await elicitationFixture(t);
  const html = await readFile(new URL('../src/approval.html', import.meta.url), 'utf8');
  const server = buildMcp(bridge, undefined, html);
  const client = new Client({ name: 'url-echo-fixture', version: '1.0.0' });
  t.after(async () => { await client.close(); await server.close(); });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const tool = (name, args) => client.callTool({ name, arguments: args });
  const detail = async scope => (await tool('codex_approval_read', scope)).structuredContent;

  const hostname = 'a03-private-subdomain.example.invalid';
  const path = '/a03-private-path';
  const query = 'a03-private-state';
  const fragment = 'a03-private-fragment';
  const credentials = 'a03-fake-user:a03-fake-password';
  const url = `https://${hostname}${path}?state=${query}#${fragment}`;
  const credentialUrl = `https://${credentials}@${hostname}${path}`;
  const nativeId = JSON.rawJSON('9223372036854775807');
  const params = { serverName: 'fixture', mode: 'url', message: 'Continue at ' + url, url, elicitationId: 'url' };
  const scope = { threadId, turnId: turn.id };
  const linked = await request(nativeId, params);
  const assertPrivate = (result, source) => {
    const serialized = JSON.stringify(result);
    for (const secret of [url, hostname, 'a03-private-subdomain', path, query, fragment,
      credentialUrl, 'a03-fake-user', 'a03-fake-password']) {
      assert.ok(!serialized.includes(secret), `${source} exposed ${secret}`);
    }
  };

  const item = { type: 'mcpToolCall', id: 'mcp-item', server: 'fixture', tool: 'authorize', status: 'completed',
    arguments: { nested: [{ [hostname]: path, auth: credentialUrl }] },
    result: { content: [{ type: 'text', text: url }], structuredContent: { nested: [query, { fragment }] }, _meta: { url } },
    error: { message: url }, startedAtMs: 40, completedAtMs: 42, durationMs: 2 };
  const turnError = { message: url, additionalDetails: credentialUrl };
  const savedTurn = { ...turn, items: [item], error: turnError };
  const thread = Object.assign(connection.threads.get(threadId), {
    cliVersion: 'fixture', createdAt: 1, updatedAt: 42, modelProvider: 'fixture', preview: '', source: 'cli',
    projectId: null, sessionId: 'fixture-session', status: { type: 'active', activeFlags: [] }, turns: [savedTurn]
  });
  const progress = { ...scope, itemId: item.id, message: [url, hostname, path, query, fragment, credentialUrl].join(' ') };
  const started = { ...scope, item: { ...item, status: 'inProgress' }, startedAtMs: 40 };
  const completed = { ...scope, item, completedAtMs: 42 };
  const failure = { ...scope, willRetry: true, error: turnError };
  if (approvalSchemaExecutable) {
    const { native } = await installedApprovalProtocol(t);
    assert.equal(native.request(elicitation, { ...params, ...scope }), true);
    for (const [method, payload] of [['item/mcpToolCall/progress', progress], ['item/started', started],
      ['item/completed', completed], ['error', failure]]) assert.equal(native.notification(method, payload), true, method);
    for (const [method, result] of [
      ['thread/read', { thread }],
      ['thread/list', { data: [thread] }],
      ['thread/items/list', { data: [{ turnId: turn.id, item, completedAtMs: 42 }] }],
      ['thread/turns/list', { data: [savedTurn] }]
    ]) assert.equal(native.result(method, result), true, method);
  }

  const readScope = { epoch: linked.epoch, threadId, waitMs: 0 };
  const oldCursor = (await tool('codex_thread_events', { ...readScope, limit: 1 })).structuredContent.nextCursor;
  connection.emit('notification', { method: 'item/mcpToolCall/progress', params: progress });
  connection.emit('notification', { method: 'item/started', params: started });
  connection.emit('notification', { method: 'item/completed', params: completed });
  connection.emit('notification', { method: 'error', params: failure });
  const inbox = await tool('codex_thread_events', { ...readScope, cursor: oldCursor, detail: 'all' });
  assertPrivate(inbox, 'live events and pending');
  const event = method => inbox.structuredContent.messages.find(entry => entry.message.method === method).message.params;
  assert.deepEqual(event('item/mcpToolCall/progress'), { ...scope, itemId: item.id });
  assert.equal(event('error').willRetry, true);
  for (const [method, status, timeKey] of [['item/started', 'inProgress', 'startedAtMs'], ['item/completed', 'completed', 'completedAtMs']]) {
    const p = event(method);
    assert.equal(p[timeKey], item[timeKey]);
    assert.deepEqual(p.item, { type: 'mcpToolCall', id: item.id, status, startedAtMs: 40, completedAtMs: 42, durationMs: 2 });
  }
  assert.equal(inbox.structuredContent.pendingRequests[0].params.mode, 'url');
  const summary = await tool('codex_approval_card', linked);
  assertPrivate(summary, 'card summary');
  assert.equal(summary.structuredContent.mode, 'url');
  assert.equal((await detail(linked)).url, undefined);
  assertPrivate(await detail({ ...linked, threadId: otherThreadId }), 'cross-thread detail');
  assert.equal((await detail({ ...linked, threadId: otherThreadId })).state, 'stale');

  const queries = [['thread/read', { threadId, includeTurns: true }], ['thread/list', { cwd: a }],
    ['thread/items/list', scope], ['thread/turns/list', { threadId }]];
  const queryHistory = (method, params) => tool('codex_thread_query', { method, params, expectedEpoch: linked.epoch });
  const assertHistory = async () => {
    for (const [method, params] of queries) {
      const result = await queryHistory(method, params);
      assert.equal(result.structuredContent.state, 'ok', method);
      assertPrivate(result, method);
      assert.match(JSON.stringify(result.structuredContent.result), /"id":"mcp-item"/);
      const replay = await tool('codex_rpc_receipt', { epoch: linked.epoch, rpcId: result.structuredContent.rpcId, waitMs: 0 });
      assertPrivate(replay, `${method} RPC replay`);
      assert.deepEqual(replay.structuredContent.result, result.structuredContent.result);
    }
  };
  await assertHistory();
  connection.historyError = { code: -32000, message: url, data: { credentialUrl, query, fragment } };
  const rpcError = await queryHistory('thread/read', queries[0][1]);
  assertPrivate(rpcError, 'native RPC error');
  assert.equal(rpcError.structuredContent.error.code, -32000);
  connection.historyError = undefined;

  const signed = await argsFor({ ...linked, decision: 'decline' });
  assert.equal((await tool('codex_approval_submit', signed)).structuredContent.state, 'forwarded');
  assert.equal(JSON.stringify(connection.sent), '[{"id":9223372036854775807,"payload":{"result":{"action":"decline","content":null}}}]');
  const closed = await request('resolved-url', params);
  connection.emit('notification', { method: 'serverRequest/resolved', params: { threadId, requestId: 'resolved-url' } });
  const expired = await request('expired-url', params);
  const deadline = (await detail(expired)).expiresAt;
  bridge.pending.now = () => deadline;
  for (const [target, state] of [[linked, 'alreadyResponded'], [closed, 'stale'], [expired, 'stale']]) {
    const replay = await detail(target);
    assert.equal(replay.state, state);
    assertPrivate(replay, 'inactive signed detail');
  }
  assert.equal((await detail(expired)).reason, 'expired');

  for (let i = 0; i < 257; i++) connection.emit('notification', { method: 'item/mcpToolCall/progress', params: progress });
  const gap = await tool('codex_thread_events', { ...readScope, cursor: oldCursor, detail: 'all' });
  assert.equal(gap.structuredContent.gap, true);
  assertPrivate(gap, 'event gap');
  assert.ok(gap.structuredContent.messages.some(entry => entry.message.method === 'item/mcpToolCall/progress'));
  assert.deepEqual((await tool('codex_thread_events', { ...readScope, cursor: oldCursor, detail: 'all' })).structuredContent, gap.structuredContent);
  await assertHistory();
});

test('device verification and unknown modes fail closed even if an installed schema recognizes them', async t => {
  const { bridge, connection, threadId, receive, emit, send } = await elicitationFixture(t);
  const params = { serverName: 'computer-use', title: 'Verify your device', description: 'Device approval',
    challenge: 'hidden-challenge', _meta: { proofContext: 'hidden-meta' }, turnId: null };
  for (const mode of ['openai/userVerification', 'future-mode']) emit(mode, { ...params, mode });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual((await receive()).pendingRequests, []);
  assert.deepEqual(connection.sent.map(({ id, payload }) => [id, payload.error.code]), [
    ['openai/userVerification', -32000], ['future-mode', -32000]
  ]);
  const scope = { epoch: 'e', threadId, requestHandle: 'openai/userVerification' };
  assert.equal((await bridge.browserApprovalCard(scope)).state, 'stale');
  assert.equal((await send(scope, 'accept', { credentialId: 'paired-browser', signature: 'fake' })).state, 'stale');
  assert.equal(connection.sent.length, 2);
});

test('browser elicitation respects expiry, native resolution, turn completion and disconnect', async t => {
  const { bridge, connection, threadId, turn, request, send } = await elicitationFixture(t);
  const resolved = await request('resolved-id', elicitationForm());
  connection.emit('notification', { method: 'serverRequest/resolved', params: { threadId, requestId: 'resolved-id' } });
  assert.equal((await send(resolved, 'accept', {})).state, 'stale');

  const expires = await request('old-id', elicitationForm());
  const deadline = (await bridge.browserApprovalCard(expires)).expiresAt;
  bridge.pending.now = () => deadline;
  assert.deepEqual(await send(expires, 'accept', {}), { state: 'stale', reason: 'expired' });
  assert.equal(connection.sent.length, 1);
  assert.equal(connection.sent[0].id, 'old-id');
  assert.equal(connection.sent[0].payload.error.code, -32000);
  bridge.pending.now = Date.now;

  const completed = await request('completed-id', elicitationForm());
  connection.complete(threadId, turn.id);
  assert.equal((await send(completed, 'accept', {})).state, 'stale');
  assert.equal((await bridge.browserApprovalCard(completed)).state, 'stale');
  connection.close();
  assert.equal((await send(completed, 'cancel')).state, 'stale');
  assert.equal(connection.sent.length, 1);
});

test('duplicate native elicitation ID cannot yield a second response', async t => {
  const { bridge, connection, request, emit, send } = await elicitationFixture(t);
  const scope = await request('duplicate', elicitationForm());
  assert.equal((await send(scope, 'accept', {})).state, 'forwarded');
  emit('duplicate', elicitationForm());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await bridge.query({ method: 'bridge/status' })).result.ready, false);
  assert.equal(connection.sent.length, 1);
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

test('empty collaboration params load with Ajv and Bridge projects only validated preset fields', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-plan-schema-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'v2'));
  const variant = (method, params) => ({ properties: { method: { const: method }, params } });
  const object = { type: 'object' };
  const responses = {
    ThreadReadResponse: object,
    TurnStartResponse: object,
    ThreadSettingsUpdateResponse: object,
    CollaborationModeListResponse: { ...object, required: ['data'], properties: {
      data: { type: 'array', items: { ...object, required: ['name'], properties: { name: { type: 'string' } } } }
    } }
  };
  const put = (file, value) => writeFile(join(root, file), JSON.stringify(value));
  await Promise.all([
    put('ClientRequest.json', { definitions: { Empty: object }, oneOf: [
      variant('thread/read', { ...object, properties: { threadId: { type: 'string' }, includeTurns: { type: 'boolean' } } }),
      variant('turn/start', { ...object, properties: Object.fromEntries(
        [...protocolFields.get('turn/start'), 'collaborationMode'].map(key => [key, {}])) }),
      variant('collaborationMode/list', { $ref: '#/definitions/Empty' }),
      variant('thread/settings/update', { ...object, properties: { threadId: { type: 'string' } } })
    ] }),
    put('ServerRequest.json', { oneOf: [] }), put('ServerNotification.json', { oneOf: [] }),
    ...Object.entries(responses).map(([name, schema]) => put('v2/' + name + '.json', schema))
  ]);
  const nativeProtocol = await loadProtocol(root);
  assert.equal(nativeProtocol.supportsCollaborationMode, true);
  assert.equal(nativeProtocol.params('collaborationMode/list', {}), true);
  assert.equal(nativeProtocol.params('collaborationMode/list', { cursor: 'unexpected' }), false);
  assert.equal(nativeProtocol.params('collaborationMode/list', []), false);
  assert.equal(nativeProtocol.methods.includes('thread/settings/update'), false);
  const { bridge, connection, call } = await fixture(t, { nativeProtocol });
  const query = method => bridge.query({ method, expectedEpoch: 'e' });
  const status = await query('bridge/status');
  assert.ok(status.result.methods.includes('collaborationMode/list'));
  assert.equal(status.result.methods.includes('thread/settings/update'), false);
  await assert.rejects(call('thread/settings/update', { threadId: 'a' }), /Method not allowed/);
  const presets = await query('collaborationMode/list');
  assert.equal(presets.state, 'ok');
  assert.deepEqual(presets.result, { data: [{ name: 'Plan', mode: 'plan', model: null, reasoning_effort: 'fixture-effort' }] });
  assert.deepEqual(connection.history, [{ method: 'collaborationMode/list', p: {} }]);
  connection.collaborationPresets = [{ name: 123 }];
  const invalid = await query('collaborationMode/list');
  assert.equal(invalid.error.code, 'nativeResponseInvalid');
});

test('N05 compiled schema and production MCP routes expose only scoped Goal reads', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-goal-schema-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'v2'));
  const put = (name, value) => writeFile(join(root, name), JSON.stringify(value));
  const readMethod = 'thread/goal/get';
  const withheld = ['thread/goal/set', 'thread/goal/clear', 'review/start'];
  const variant = (method, params) => ({ properties: { method: { const: method }, params } });
  const text = { type: 'string' }, number = { type: 'integer' };
  const record = { type: 'object' };
  const scoped = { ...record, required: ['threadId'], properties: { threadId: text } };
  const goal = { ...record, required: ['threadId', 'objective', 'status', 'tokensUsed', 'timeUsedSeconds', 'createdAt', 'updatedAt'],
    properties: { threadId: text, objective: text,
      status: { enum: ['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'] },
      tokenBudget: { type: ['integer', 'null'] }, tokensUsed: number, timeUsedSeconds: number, createdAt: number, updatedAt: number } };
  const requiredMethods = ['thread/start', 'thread/resume', 'thread/read', 'thread/list', 'thread/unsubscribe', 'turn/start'];
  const fixtureFields = releaseProtocol().fields;
  await Promise.all([
    put('ClientRequest.json', { oneOf: [
      ...requiredMethods.map(method => variant(method, { ...record, properties: Object.fromEntries(
        [...fixtureFields.get(method)].map(key => [key, {}])) })),
      variant(readMethod, scoped), ...withheld.map(method => variant(method, scoped))
    ] }),
    put('ServerRequest.json', { oneOf: [] }),
    put('ServerNotification.json', { oneOf: [
      ...['thread/started', 'turn/started', 'turn/completed'].map(method => variant(method, record)),
      variant('thread/goal/updated', { ...scoped, required: ['threadId', 'goal'],
        properties: { ...scoped.properties, turnId: { type: ['string', 'null'] }, goal } }),
      variant('thread/goal/cleared', scoped)
    ] }),
    ...['ThreadStart', 'ThreadResume', 'ThreadRead', 'ThreadList', 'ThreadUnsubscribe', 'TurnStart',
      'ReviewStart', 'ThreadGoalSet', 'ThreadGoalClear'].map(name => put('v2/' + name + 'Response.json', record))
  ]);
  const incomplete = await loadProtocol(root);
  assert.ok(!incomplete.methods.includes(readMethod));
  assert.ok(!incomplete.events.includes('thread/goal/updated'));
  const older = await fixture(t, { nativeProtocol: incomplete });
  await assert.rejects(older.bridge.query({ method: readMethod, expectedEpoch: 'e', params: { threadId: 'unknown' } }),
    /Method not allowed/);
  assert.equal(older.connection.history.length, 0);
  await put('v2/ThreadGoalGetResponse.json', { ...record, properties: { goal: { anyOf: [goal, { type: 'null' }] } } });
  const nativeProtocol = await loadProtocol(root);
  assert.ok(nativeProtocol.methods.includes(readMethod));
  assert.ok(nativeProtocol.events.includes('thread/goal/updated'));
  assert.ok(nativeProtocol.events.includes('thread/goal/cleared'));
  const { bridge, connection, a, b, start, call } = await fixture(t, { nativeProtocol });
  const threadId = await start(a), other = await start(b);
  const server = buildMcp(bridge);
  const client = new Client({ name: 'goal-fixture', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st); await client.connect(ct);
  t.after(async () => { await client.close(); await server.close(); });
  const rpc = (name, args) => client.callTool({ name, arguments: args });
  const read = (params, expectedEpoch = 'e') => rpc('codex_thread_query', { method: readMethod, expectedEpoch, params });
  const listed = await rpc('codex_runtime_query', { method: 'bridge/status' });
  assert.ok(listed.structuredContent.result.methods.includes(readMethod));
  for (const method of withheld) assert.ok(!listed.structuredContent.result.methods.includes(method));
  const request = connection.request.bind(connection);
  let nativeGoal = null;
  connection.request = (method, params, guard) => {
    if (method !== readMethod) return request(method, params, guard);
    assert.equal(guard(), true);
    connection.history.push({ method, p: params });
    return { promise: Promise.resolve({ result: { goal: nativeGoal } }) };
  };
  assert.deepEqual((await read({ threadId })).structuredContent.result, { goal: null });
  const sample = { threadId, objective: 'private-objective-' + 'x'.repeat(9000), status: 'paused',
    tokenBudget: 6000, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 2, unexpected: 'hidden' };
  const publicFacts = { threadId, status: 'paused', tokenBudget: 6000, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 2 };
  nativeGoal = sample;
  assert.deepEqual((await read({ threadId })).structuredContent.result, { goal: publicFacts });
  nativeGoal = { ...sample, threadId: other };
  assert.equal((await read({ threadId })).structuredContent.error.code, 'scopeRejected');
  nativeGoal = { ...sample, status: 'fabricated' };
  assert.equal((await read({ threadId })).structuredContent.error.code, 'nativeResponseInvalid');
  const afterValid = connection.history.length;
  for (const result of [await read({ threadId: 'unadmitted' }), await read({ threadId }, 'old'),
    await read({ threadId, origin: 'user' }), await read({ threadId: 97 })]) {
    assert.equal(result.structuredContent.state, 'error');
  }
  for (const [method, params] of [
    [withheld[0], { threadId, origin: 'user', status: 'paused' }],
    [withheld[0], { threadId, origin: 'user', status: 'active' }],
    [withheld[0], { threadId, origin: 'user' }],
    [withheld[1], { threadId, origin: 'user' }],
    [withheld[2], { threadId, target: { type: 'commit', sha: '1'.repeat(40) }, delivery: 'inline' }],
    [withheld[2], { threadId: 'unadmitted', target: { type: 'commit', sha: '1'.repeat(40) }, delivery: 'detached' }]
  ]) {
    for (const epoch of ['e', 'e', 'old']) {
      const reply = await rpc('codex_thread_lifecycle', { method, params, expectedEpoch: epoch, requestKey: 'duplicate-key' });
      assert.equal(reply.isError, true);
    }
    assert.equal((await rpc('codex_thread_query', { method, params, expectedEpoch: 'e' })).isError, true);
  }
  assert.equal(connection.history.length, afterValid);
  const updated = params => connection.emit('notification', { method: 'thread/goal/updated', params });
  updated({ threadId, turnId: null, goal: sample });
  updated({ threadId, turnId: 'unverified-turn', goal: sample });
  updated({ threadId, turnId: null, goal: { ...sample, threadId: other } });
  updated({ threadId, turnId: null, goal: { ...sample, status: 'fabricated' } });
  updated({ threadId: 'unadmitted', turnId: null, goal: { ...sample, threadId: 'unadmitted' } });
  connection.emit('notification', { method: 'thread/goal/cleared', params: { threadId, objective: 'hidden' } });
  const events = async id => (await rpc('codex_thread_events', { epoch: 'e', threadId: id, waitMs: 0 }))
    .structuredContent.messages.map(entry => entry.message).filter(event => event.method.startsWith('thread/goal/'));
  assert.deepEqual(await events(threadId), [
    { method: 'thread/goal/updated', params: { threadId, turnId: null, goal: publicFacts } },
    { method: 'thread/goal/cleared', params: { threadId } }
  ]);
  assert.deepEqual(await events(other), []);
  assert.equal((await call('thread/unsubscribe', { threadId })).state, 'ok');
  assert.equal((await read({ threadId })).structuredContent.error.code, 'scopeRejected');
  assert.equal((await call('thread/resume', { threadId })).state, 'ok');
  updated({ threadId, turnId: null, goal: sample });
  assert.deepEqual(await events(threadId), []);
  nativeGoal = sample;
  assert.deepEqual((await read({ threadId })).structuredContent.result, { goal: publicFacts });
  connection.emit('notification', { method: 'turn/started', params: {
    threadId: other, turn: { id: 'unexpected-native-turn', status: 'inProgress' }
  } });
  assert.equal((await call('turn/start', { threadId: other, input: turnInput })).state, 'error');
  assert.equal(connection.history.filter(entry => entry.method === 'turn/start').length, 0);
});

test('P0 scoped Goal control pauses before interrupt and never adopts a same-root successor', async t => {
  const deviceId = 'a'.repeat(64), instanceId = 'b'.repeat(64);
  const fields = new Map(protocolFields)
    .set('thread/goal/get', new Set(['threadId']))
    .set('thread/goal/set', new Set(['threadId', 'origin', 'status']));
  const nativeProtocol = { ...protocol, fields, events: [...protocol.events, 'thread/goal/updated', 'thread/goal/cleared'],
    params: (method, params) => Object.keys(params).every(k => fields.get(method)?.has(k)),
    notification: method => protocol.notification(method) || method.startsWith('thread/goal/') };
  const { bridge, connection, a, start, call } = await fixture(t, { deviceId, build: { instanceId }, nativeProtocol });
  const threadId = await start(a), other = await start(a);
  const turnId = (await call('turn/start', { threadId, input: turnInput })).result.turn.id;
  const otherTurn = (await call('turn/start', { threadId: other, input: turnInput })).result.turn.id;
  connection.threads.get(threadId).turns = [{ id: turnId, status: 'inProgress' }];
  const goal = { threadId, status: 'active', createdAt: 1, updatedAt: 1, objective: 'synthetic-goal', tokenBudget: 1000 };
  const notify = (turn = null) => connection.emit('notification', { method: 'thread/goal/updated',
    params: { threadId, turnId: turn, goal: { ...goal } } });
  notify(turnId);
  const outbound = [];
  const original = connection.request.bind(connection);
  let race = false, loseReceipt = false;
  connection.request = (method, params, guard) => {
    if (method === 'turn/interrupt') outbound.push([method, params.turnId]);
    if (!method.startsWith('thread/goal/')) return original(method, params, guard);
    if (!guard()) return { promise: Promise.reject(new NativeWriteSkipped()) };
    if (method === 'thread/goal/set') {
      outbound.push([method, params.status]);
      assert.deepEqual(params, { threadId, origin: 'user', status: params.status });
      if (race) {
        race = false;
        connection.complete(threadId, turnId);
        connection.threads.get(threadId).status = { type: 'active' };
        connection.emit('notification', { method: 'turn/started', params: { threadId,
          turn: { id: 'same-root-successor', rootTurnId: turnId, status: 'inProgress' } } });
      }
      goal.status = params.status;
      notify();
      if (loseReceipt) return { promise: Promise.reject(new Error('synthetic lost receipt')) };
    }
    return { promise: Promise.resolve({ result: { goal: { ...goal } } }) };
  };
  const epoch = 'e', expectedAdmissionGeneration = (await bridge.progress({ epoch, threadId, turnId })).admissionGeneration;
  const scope = { cwd: a, threadId, turnId, expectedEpoch: epoch, expectedAdmissionGeneration,
    expectedDeviceId: deviceId, expectedInstanceId: instanceId, projectId: 'fixture', taskKey: 'p0', bindingRevision: 2 };
  const control = (action, extra, binding = turnId) => bridge.controlTaskGoal({ ...scope, action, requestKey: randomUUID(), ...extra },
    async run => run({ lastTurnId: binding }));
  const goalView = extra => bridge.taskGoalObservation({ deviceId, threadId, lastTurnId: turnId, cwd: a, ...extra });
  assert.deepEqual((await goalView()).actions, ['pause', 'stop']);
  assert.equal(await goalView({ lastTurnId: otherTurn }), undefined);
  const limitWrites = outbound.length;
  for (const limited of ['blocked', 'usageLimited', 'budgetLimited']) {
    goal.status = limited;
    notify();
    for (const action of ['pause', 'stop', 'resume']) {
      assert.equal((await control(action)).error.code, 'goalTransitionRejected');
    }
    assert.equal(goal.status, limited);
  }
  assert.equal(outbound.length, limitWrites);
  goal.status = 'active';
  notify();
  const child = randomUUID(), unrelated = randomUUID();
  for (const id of [child, unrelated]) connection.threads.set(id, { id, cwd: a, status: { type: 'active' } });
  const spawnEvent = (receiverThreadIds, tool) => connection.emit('notification', { method: 'item/completed', params: {
    threadId, turnId, item: { id: randomUUID(), type: 'collabAgentToolCall', tool, status: 'completed', senderThreadId: threadId, receiverThreadIds }
  } });
  spawnEvent([unrelated], 'sendInput');
  spawnEvent([child], 'spawnAgent');
  const beforePause = await goalView();
  assert.equal(beforePause.relatedWork, 'runningObserved');
  assert.equal(connection.history.some(entry => entry.method === 'thread/read' && entry.p.threadId === unrelated), false);
  await assert.rejects(control('pause', { expectedEpoch: 'stale' }), /Stale epoch/);
  await assert.rejects(control('pause', { expectedInstanceId: deviceId }), /could not be verified/);
  assert.equal((await control('pause', {}, otherTurn)).state, 'error');
  assert.deepEqual(outbound, []);
  const key = randomUUID();
  const paused = await control('pause', { requestKey: key, expectedControlRevision: beforePause.revision });
  assert.deepEqual(paused.result, { goalStatus: 'paused', threadState: 'active', interruption: 'notDispatched', relatedWork: 'runningObserved' });
  assert.deepEqual(await control('pause', { requestKey: key, expectedControlRevision: beforePause.revision }), paused);
  connection.threads.get(child).status = { type: 'idle' };
  assert.equal((await goalView()).relatedWork, 'unverified');
  const interrupted = await control('stop', { expectedActiveTurnId: turnId });
  assert.equal(interrupted.result.interruption, 'accepted');
  assert.equal(interrupted.result.threadState, 'idle');
  assert.deepEqual(outbound, [['thread/goal/set', 'paused'], ['turn/interrupt', turnId]]);
  connection.threads.get(child).status = { type: 'active' };
  assert.equal((await control('resume')).state, 'error');
  assert.equal(goal.status, 'paused');
  connection.threads.get(child).status = { type: 'idle' };
  assert.equal((await control('resume')).result.goalStatus, 'active');
  await assert.rejects(control('stop', { expectedControlRevision: beforePause.revision }), /Goal and task admission changed/);
  race = true;
  const late = await control('pause', { expectedActiveTurnId: 'same-root-successor' });
  assert.equal(late.result.interruption, 'activeTurnUnverified');
  const observed = await goalView();
  assert.ok(observed.revision > beforePause.revision);
  assert.deepEqual(observed, { goalStatus: 'paused', threadState: 'active', relatedWork: 'unverified', actions: [], revision: observed.revision,
    originalActive: false, scope: { epoch, deviceId, instanceId, threadId, turnId, admissionGeneration: expectedAdmissionGeneration } });
  assert.equal((await call('turn/interrupt', { threadId, turnId: 'same-root-successor' })).state, 'error');
  assert.equal(connection.threads.get(other).status.type, 'active');
  assert.deepEqual(outbound.filter(([method]) => method === 'turn/interrupt'), [['turn/interrupt', turnId]]);
  assert.equal((await control('resume')).state, 'error');
  connection.complete(threadId, 'same-root-successor');
  loseReceipt = true;
  assert.equal((await control('resume')).state, 'unknown');
  const afterLoss = outbound.length;
  assert.equal((await control('pause')).state, 'error');
  assert.equal(outbound.length, afterLoss);
  connection.emit('notification', { method: 'thread/goal/cleared', params: { threadId } });
  await assert.rejects(control('pause'), /could not be verified/);

  connection.emit('notification', { method: 'thread/goal/updated', params: { threadId: other, turnId: otherTurn,
    goal: { ...goal, threadId: other, status: 'active' } } });
  const otherGeneration = (await bridge.progress({ epoch, threadId: other, turnId: otherTurn })).admissionGeneration;
  const goalRequest = connection.request;
  connection.request = (method, params, guard) => {
    if (method !== 'turn/steer') return goalRequest(method, params, guard);
    assert.equal(guard(), true);
    return { promise: Promise.resolve({ result: { turnId: 'wrong-native-turn' } }) };
  };
  const verdict = await call('turn/steer', { threadId: other, expectedTurnId: otherTurn, input: turnInput });
  assert.equal(verdict.state, 'unknown');
  await assert.rejects(bridge.controlTaskGoal({ ...scope, threadId: other, turnId: otherTurn,
    expectedAdmissionGeneration: otherGeneration, action: 'pause', requestKey: randomUUID() }, async run => run({ lastTurnId: otherTurn })),
  /could not be verified/);
});

const approvalSchemaExecutable = process.env.BRIDGE_APPROVAL_SCHEMA_EXECUTABLE;
async function installedApprovalProtocol(t) {
  const root = await mkdtemp(join(tmpdir(), 'bridge-installed-approval-schema-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = promisify(execFile);
  const { stdout } = await run(approvalSchemaExecutable, ['--version']);
  t.diagnostic(stdout.trim());
  await run(approvalSchemaExecutable, ['app-server', 'generate-json-schema', '--out', root]);
  return loadProtocol(root);
}

test('installed Codex non-experimental schema validates approvals and native user input', {
  skip: !approvalSchemaExecutable, timeout: 30000
}, async t => {
  const native = await installedApprovalProtocol(t);
  assert.deepEqual(native.approvals, [command, file, permission, elicitation]);
  assert.equal(native.supportsOpenaiFormElicitation, true);
  assert.equal(native.supportsUserInput, true);
  assert.equal(native.methods.includes(userInput), false);
  assert.equal(native.request(userInput, inputNative(0, 'thread', 'turn').params), true);
  assert.equal(native.request(userInput, inputNative(0, 'thread').params), false);
  assert.equal(native.reply(userInput, { answers: { path: { answers: ['Tests'] } } }), true);
  assert.equal(native.reply(userInput, { answers: { path: ['Tests'] } }), false);

  assert.equal(native.supportsWorkspaceRoutingReady, true);
  assert.equal(native.methods.includes('account/read'), false);
  assert.equal(native.params('account/read', { refreshToken: false }), true);
  assert.equal(native.params('account/read', { refreshToken: 'false' }), false);
  const accountUpdate = { authMode: 'chatgpt', planType: 'plus', reason: 'workspaceRoutingReady' };
  assert.equal(native.notification('account/updated', accountUpdate), true);
  assert.equal(native.notification('account/updated', { ...accountUpdate, reason: 'unrecognized' }), false);
  const accountRead = { account: { type: 'chatgpt', email: null, planType: 'plus' },
    requiresOpenaiAuth: true, userId: 'fixture-user' };
  assert.equal(native.result('account/read', accountRead), true);
  assert.equal(native.result('account/read', { ...accountRead, userId: 42 }), false);
  const scope = { threadId: 'thread', turnId: 'turn', itemId: 'item', startedAtMs: 1234 };
  const cwd = process.cwd();
  const permissions = { network: { enabled: true }, fileSystem: {
    read: [cwd], write: [cwd], globScanMaxDepth: 2,
    entries: [{ access: 'deny', path: { type: 'special', value: { kind: 'tmpdir' } } }]
  } };
  for (const [method, params, reply] of [
    [command, { ...scope, cwd, command: 'echo test' }, { decision: 'accept' }],
    [command, { ...scope, kind: 'writeStdin', approvalId: 'terminal-callback' }, { decision: 'decline' }],
    [command, { ...scope, networkApprovalContext: { host: 'example.invalid', protocol: 'https' } }, { decision: 'accept' }],
    [file, scope, { decision: 'cancel' }],
    [permission, { ...scope, cwd, permissions }, { permissions: {}, scope: 'turn' }],
    [elicitation, { serverName: 'mcp', threadId: scope.threadId, ...elicitationForm() }, { action: 'accept', content: {} }],
    [elicitation, { threadId: scope.threadId, ...nullableForm() }, { action: 'accept', content: {} }],
    [elicitation, { serverName: 'mcp', threadId: scope.threadId, mode: 'url', message: 'Authorize',
      elicitationId: 'approval', url: 'https://example.invalid' }, { action: 'decline', content: null }]
  ]) {
    assert.equal(native.request(method, params), true, method);
    assert.equal(native.reply(method, reply), true, method);
  }
  assert.equal(native.request(permission, { ...scope, cwd, permissions: { ...permissions, extra: true } }), false);
  assert.equal(native.reply(permission, { permissions, scope: 'session', strictAutoReview: true }), true);
  assert.equal(native.reply(permission, { permissions, scope: 'workspace' }), false);
  assert.throws(() => approvalReply(permission, { result: { permissions, scope: 'turn' } }));
  assert.equal(native.request(elicitation, { ...scope, serverName: 'mcp', mode: 'openai/userVerification' }), false);
  const changes = [patchChange('+draft\n')];
  const { itemId, ...notificationScope } = scope;
  assert.equal(native.notification('item/started', {
    ...notificationScope, item: { type: 'fileChange', id: itemId, status: 'inProgress', changes }
  }), true);
  assert.equal(native.notification('item/fileChange/patchUpdated', { ...scope, changes }), true);
  assert.equal(native.notification('item/fileChange/patchUpdated', { ...scope, changes: emptyFileChanges }), true);
  assert.equal(native.notification('item/fileChange/patchUpdated', { ...scope, changes: [{ path: 'missing.diff' }] }), false);
});

async function isolationWire(t, { browserApprovals, rpcLedgerOptions, nativeOptions, deviceId, pagedAccountScope = false } = {}) {
  const method = 'item/completed';
  const validateItem = new Ajv().compile({
    type: 'object', required: ['threadId', 'turnId', 'item', 'completedAtMs'],
    properties: {
      threadId: { type: 'string' }, turnId: { type: 'string' }, completedAtMs: { type: 'integer' },
      item: { type: 'object', required: ['type', 'id'], properties: { type: { const: 'contextCompaction' }, id: { type: 'string' } } }
    }
  });
  let native = approvalSchemaExecutable ? (await installedApprovalProtocol(t)).native : {
    ...protocol,
    knowsNotification: m => m === 'account/rateLimits/updated',
    notification: (m, p) => m === method ? validateItem(p) : protocol.notification(m, p),
    notificationError: m => m === method ? {
      schemaKeyword: validateItem.errors?.[0]?.keyword, schemaField: validateItem.errors?.[0]?.params?.missingProperty
    } : undefined
  };
  if (pagedAccountScope) {
    const fields = new Map(native.fields);
    fields.set('thread/list', new Set([...fields.get('thread/list')].filter(field => field !== 'includedThreadIds')));
    native = { ...native, fields };
  }
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'bridge-notification-isolation-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const boundary = await createBoundary({ allowedRoots: [cwd], nativeFields: native.fields });
  const child = new EventEmitter();
  child.stdout = Object.assign(new EventEmitter(), { destroy() {} });
  child.stdin = Object.assign(new EventEmitter(), { destroy() {} });
  child.exitCode = child.signalCode = null;
  let killed = 0;
  child.kill = () => { killed++; };
  const emit = value => child.stdout.emit('data', Buffer.from(JSON.stringify(value) + '\n'));
  const notify = (method, params) => emit({ method, params });
  const threads = new Map(), writes = [];
  let holdNext, holdNextResponse, resumeWrite, sequence = 0;
  const holdWrite = matches => new Promise(resolve => { holdNext = { matches, resolve }; });
  const holdResponse = matches => new Promise(resolve => { holdNextResponse = { matches, resolve }; });
  child.stdin.write = (frame, done) => {
    const rpc = JSON.parse(frame);
    writes.push(rpc);
    const p = rpc.params;
    let result;
    switch (rpc.method) {
      case 'initialize': result = { userAgent: 'fixture' }; break;
      case 'thread/start': {
        const thread = {
          id: 'thread-' + ++sequence, cwd, status: { type: 'idle' }, turns: [], createdAt: 1, updatedAt: 1,
          cliVersion: '0.169.1', ephemeral: false, modelProvider: 'fixture', preview: '', projectId: null,
          sessionId: 'fixture-session', source: 'appServer'
        };
        threads.set(thread.id, thread);
        notify('thread/started', { thread });
        result = { thread, cwd, sandbox: { type: 'readOnly' }, approvalPolicy: p.approvalPolicy,
          approvalsReviewer: 'user', model: 'fixture-model', modelProvider: 'fixture' };
        break;
      }
      case 'thread/resume': {
        const thread = threads.get(p.threadId);
        notify('thread/started', { thread });
        result = { thread, cwd, sandbox: { type: 'readOnly' }, approvalPolicy: p.approvalPolicy,
          approvalsReviewer: 'user', model: 'fixture-model', modelProvider: 'fixture' };
        break;
      }
      case 'thread/list':
        result = { data: [...threads.values()].filter(thread => !p.includedThreadIds || p.includedThreadIds.includes(thread.id)),
          nextCursor: null };
        break;
      case 'thread/read':
        result = { thread: { ...threads.get(p.threadId), turns: p.includeTurns ? threads.get(p.threadId).turns : [] } };
        break;
      case 'turn/start': {
        const turn = { id: 'turn-' + ++sequence, items: [], status: 'inProgress', error: null };
        const thread = threads.get(p.threadId);
        thread.status = { type: 'active', activeFlags: [] };
        thread.turns.push(turn);
        notify('turn/started', { threadId: p.threadId, turn });
        result = { turn };
        break;
      }
      case 'turn/steer': result = { turnId: p.expectedTurnId }; break;
    }
    if (result) {
      const reply = (value = result) => emit({ id: rpc.id, result: value });
      if (holdNextResponse?.matches(rpc)) {
        const { resolve } = holdNextResponse;
        holdNextResponse = undefined;
        resolve(reply);
      } else {
        queueMicrotask(reply);
      }
    }
    if (holdNext?.matches(rpc)) {
      const { resolve } = holdNext;
      holdNext = undefined;
      resumeWrite = () => { resumeWrite = undefined; done(); };
      resolve(resumeWrite);
    } else {
      done();
    }
    return true;
  };
  const connection = new NativeConnection(child, nativeOptions);
  t.after(() => { connection.close(); resumeWrite?.(); });
  const bridge = new Bridge({ connection, protocol: native, boundary, idKey: nativeIdKey,
    confirmLocal: async () => true, browserApprovals, deviceId, waitMs: 10000, rpcLedgerOptions });
  await connection.initialize();
  const epoch = connection.epoch;
  let requestKey = 0;
  const call = (method, params, key = String(++requestKey)) => bridge.call({ method, params, expectedEpoch: epoch, requestKey: key });
  const poll = (threadId, cursor) => bridge.receive({ epoch, threadId, cursor, waitMs: 0, detail: 'all' });
  const status = () => bridge.query({ method: 'bridge/status' });
  const read = threadId => bridge.query({ method: 'thread/read', expectedEpoch: epoch, params: { threadId, includeTurns: true } });
  const a = (await call('thread/start', { cwd })).result.thread.id;
  const b = (await call('thread/start', { cwd })).result.thread.id;
  const turnA = (await call('turn/start', { threadId: a, input: turnInput })).result.turn.id;
  const turnB = (await call('turn/start', { threadId: b, input: turnInput })).result.turn.id;
  const goodItem = (threadId, turnId) => ({
    threadId, turnId, completedAtMs: 41, item: { type: 'contextCompaction', id: 'fixture-item' }
  });
  const requestFile = (id, threadId, turnId) => emit({
    id, method: file, params: { threadId, turnId, itemId: 'file-fixture', startedAtMs: 40 }
  });
  const isolate = (threadId, turnId) => {
    const { completedAtMs, ...invalid } = goodItem(threadId, turnId);
    invalid.fixturePayload = 'synthetic-private-notification';
    assert.equal(native.notification(method, invalid), false);
    notify(method, invalid);
  };
  const seedSaved = id => threads.set(id, { ...threads.get(a), id, status: { type: 'idle' }, turns: [] });
  return { a, b, turnA, turnB, cwd, epoch, method, native, bridge, connection, holdWrite, holdResponse, emit, notify, requestFile, seedSaved,
    goodItem, isolate, call, read, poll, status, writes, kills: () => killed };
}

test('bound progress pages remain read-only when a verified task Thread becomes isolated', async t => {
  const deviceId = 'a'.repeat(64);
  const { a, turnA, cwd, epoch, bridge, method, goodItem, notify, isolate, poll, call, writes } =
    await isolationWire(t, { deviceId });
  const nativeScope = { epoch, threadId: a, turnId: turnA };
  const { admissionGeneration } = await bridge.progress(nativeScope);
  const task = { projectId: 'fixture', taskKey: 'isolated-progress', bindingRevision: 1 };
  const binding = { ...task, revision: 1, deviceId, cwd, threadId: a, lastTurnId: turnA, status: 'active' };
  const handoffs = { read: async () => ({ state: 'notFound' }), discover() {}, save() {}, progress() {} };
  const sdk = await progressSdk(t, bridge, undefined, async () => ({ state: 'found', binding }), handoffs, true);
  const scope = { ...nativeScope, expectedDeviceId: deviceId, expectedAdmissionGeneration: admissionGeneration, task };
  const read = args => sdk.read({ ...scope, verifyTaskBinding: true, ...args });
  const first = (await read()).structuredContent;
  assert.equal(first.activeTurnVerified, true);
  for (let i = 0; i < 80; i++) {
    const event = goodItem(a, turnA);
    notify(method, { ...event, item: { ...event.item, id: 'fixture-' + i } });
  }
  isolate(a, turnA);
  assert.ok((await poll(a)).threadFault);
  const page = await read(progressPosition(first));
  assert.equal(page.isError, undefined);
  assert.deepEqual(page.structuredContent.task, task);
  assert.ok(page.structuredContent.notices.includes('threadFault'));
  assert.ok(page.structuredContent.notices.includes('eventMore'));
  assert.equal(page.structuredContent.activeTurnVerified, undefined);
  assert.equal(page.structuredContent.resultRequest, undefined);
  assert.notEqual(page.structuredContent.cursor, first.cursor);
  const follow = await read(progressPosition(page.structuredContent));
  assert.equal(follow.isError, undefined);
  assert.ok(follow.structuredContent.notices.includes('threadFault'));
  const opened = await sdk.open({ ...scope, autoReport: { version: 1 } });
  assert.equal(opened.structuredContent.report, undefined);
  assert.match((await read({ expectedAdmissionGeneration: 'wrong-generation' })).structuredContent.error.message, /admission changed/i);
  binding.revision++;
  assert.match((await read(progressPosition(page.structuredContent))).structuredContent.error.message, /binding changed/i);
  const before = writes.length;
  assert.equal((await call('turn/steer', { threadId: a, expectedTurnId: turnA, input: turnInput })).error.code, 'threadUncertain');
  assert.ok(writes.slice(before).every(rpc => rpc.method !== 'turn/steer'));
});

test('A1.2 expires an unanswered native read and dispatched write without changing epoch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { a, b, turnA, epoch, bridge, connection, call, read, holdResponse, writes } =
    await isolationWire(t, { rpcLedgerOptions: { associationMs: 40 } });
  const waitingRead = holdResponse(rpc => rpc.method === 'thread/read' && rpc.params.includeTurns);
  const readResult = read(b);
  const replyRead = await waitingRead;
  const waitingWrite = holdResponse(rpc => rpc.method === 'turn/steer');
  const params = { threadId: a, expectedTurnId: turnA, input: turnInput };
  const writeResult = call('turn/steer', params, 'unanswered');
  const replyWrite = await waitingWrite;
  t.mock.timers.tick(40);
  await new Promise(resolve => setImmediate(resolve));
  const outcome = await Promise.race([writeResult, Promise.resolve('still waiting')]);
  assert.equal(outcome.state, 'unknown');
  assert.equal((await readResult).state, 'error');
  assert.equal(outcome.threadId, a);
  assert.equal(outcome.turnId, turnA);
  assert.equal(connection.pendingCount, 0);
  assert.equal(connection.state, 'ready');
  assert.equal(connection.epoch, epoch);
  replyRead(); replyWrite();
  assert.deepEqual(await call('turn/steer', params, 'unanswered'), outcome);
  await assert.rejects(call('turn/steer', { ...params, input: [{ type: 'text', text: 'different' }] }, 'unanswered'), /conflict/);
  assert.equal((await read(b)).state, 'ok');
  assert.equal(writes.filter(rpc => rpc.method === 'turn/steer').length, 1);
  assert.deepEqual(await bridge.receive({ epoch, rpcId: outcome.rpcId, waitMs: 0 }), outcome);
});

test('A1.2 concurrent authorized reads leave a control lane and full write receipts leave reads available', async t => {
  const { a, b, turnA, call, read, holdResponse, writes } = await isolationWire(t, {
    nativeOptions: { maxPending: 4 }, rpcLedgerOptions: { capacity: 5 }
  });
  const reads = [];
  for (let i = 0; i < 3; i++) {
    const held = holdResponse(rpc => rpc.method === 'thread/read' && rpc.params.includeTurns);
    const result = read(b);
    reads.push({ result, reply: await held });
  }
  const busy = await read(b);
  assert.equal(busy.error.code, 'nativeBusy');
  const params = { threadId: a, expectedTurnId: turnA, input: turnInput };
  const written = await call('turn/steer', params, 'reserved-control');
  assert.equal(written.state, 'ok');
  const full = await call('turn/steer', params, 'new-key-after-full');
  assert.equal(full.error.code, 'rpcBusy');
  assert.equal(full.rpcId, undefined);
  assert.deepEqual(await call('turn/steer', params, 'reserved-control'), written);
  assert.equal(writes.filter(rpc => rpc.method === 'turn/steer').length, 1);
  for (const { reply } of reads) reply();
  assert.ok((await Promise.all(reads.map(read => read.result))).every(outcome => outcome.state === 'ok'));
  assert.equal((await read(b)).state, 'ok');
});

test('A1.2 saturated query waiters cannot hide the RPC ID of an accepted write', async t => {
  const { a, turnA, epoch, bridge, call, holdResponse, writes } = await isolationWire(t);
  const source = Promise.withResolvers();
  const readId = bridge.ledger.submit({ epoch, method: 'model/list', params: {} }, () => source.promise);
  const waits = Array.from({ length: 64 }, () => bridge.receive({ epoch, rpcId: readId, waitMs: 10000 }));
  const sent = holdResponse(rpc => rpc.method === 'turn/steer');
  const params = { threadId: a, expectedTurnId: turnA, input: turnInput };
  const outcome = await call('turn/steer', params, 'write-with-full-waiters');
  assert.equal(outcome.state, 'pending');
  assert.equal(typeof outcome.rpcId, 'string');
  const reply = await sent;
  reply();
  source.resolve({ state: 'ok', result: [] });
  await Promise.all(waits);
  const receipt = await bridge.receive({ epoch, rpcId: outcome.rpcId, waitMs: 100 });
  assert.equal(receipt.state, 'ok');
  assert.deepEqual(await call('turn/steer', params, 'write-with-full-waiters'), receipt);
  assert.equal(writes.filter(rpc => rpc.method === 'turn/steer').length, 1);
});

test('A1.2 timeout before a queued write removes the frame and keeps the Thread writable', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { a, turnA, call, connection, holdWrite, writes } =
    await isolationWire(t, { rpcLedgerOptions: { associationMs: 40 } });
  const blocked = holdWrite(rpc => rpc.method === 'thread/read' && rpc.params.threadId === a);
  const request = connection.request.bind(connection);
  const queued = Promise.withResolvers();
  t.mock.method(connection, 'request', (method, ...args) => {
    const pending = request(method, ...args);
    if (method === 'turn/steer') queued.resolve();
    return pending;
  });
  const params = { threadId: a, expectedTurnId: turnA, input: turnInput };
  const steer = call('turn/steer', params, 'queued');
  const unblock = await blocked;
  await queued.promise;
  const heldBytes = connection.rpcCapacity.queuedBytes;
  t.mock.timers.tick(40);
  const failure = await steer;
  assert.equal(failure.state, 'error');
  assert.equal(failure.error.code, 'rpcAssociationExpired');
  assert.match(failure.error.message, /before the write was dispatched/);
  assert.ok(connection.rpcCapacity.queuedBytes < heldBytes);
  assert.ok(connection.rpcCapacity.queuedBytes > 0);
  assert.equal(connection.rpcCapacity.abandoned, 0);
  assert.equal(connection.pendingCount, 0);
  unblock();
  assert.deepEqual(await call('turn/steer', params, 'queued'), failure);
  assert.equal(writes.filter(rpc => rpc.method === 'turn/steer').length, 0);
  assert.equal((await call('turn/steer', params, 'fresh-after-confirmed-no-dispatch')).state, 'ok');
});

test('A1.2 expired resume preflight ignores late account pages and retains no opening reservation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { call, holdResponse, seedSaved, status, writes } =
    await isolationWire(t, { rpcLedgerOptions: { associationMs: 40 }, pagedAccountScope: true });
  const threadId = 'saved-before-expired-preflight';
  seedSaved(threadId);
  const sent = holdResponse(rpc => rpc.method === 'thread/list');
  const result = call('thread/resume', { threadId }, 'preflight-only');
  const late = await sent;
  t.mock.timers.tick(40);
  assert.equal((await result).state, 'error');
  late({ data: [], nextCursor: 'fixture-next-page' });
  await new Promise(resolve => setImmediate(resolve));
  const { threads } = (await status()).result.rpcCapacity;
  assert.deepEqual(threads, { admitted: 2, opening: 0, unconfirmedStarts: 0, unconfirmedResumes: 0, limit: null,
    releaseThreshold: 32, releaseSuggested: false, admissionRiskLimit: 32 });
  assert.equal(writes.filter(rpc => rpc.method === 'thread/list').length, 1);
  assert.equal(writes.filter(rpc => rpc.method === 'thread/resume').length, 0);
  assert.equal((await call('thread/resume', { threadId }, 'verified-new-attempt')).state, 'ok');
});

test('A1.2 unknown native start and resume charge admission until epoch retirement, with no late admission', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { b, turnB, cwd, call, holdResponse, seedSaved, status, writes, poll, connection } =
    await isolationWire(t, { rpcLedgerOptions: { associationMs: 40 } });
  const saved = 'unconfirmed-resume';
  seedSaved(saved);
  const lost = async (method, params, key) => {
    const dispatched = holdResponse(rpc => rpc.method === method);
    const operation = call(method, params, key);
    const late = await dispatched;
    t.mock.timers.tick(40);
    const response = await operation;
    assert.equal(response.state, 'unknown');
    late();
    assert.deepEqual(await call(method, params, key), response);
    return response;
  };
  const resume = await lost('thread/resume', { threadId: saved }, 'lost-resume');
  assert.equal(resume.threadId, saved);
  assert.equal((await call('thread/resume', { threadId: saved }, 'no-unsafe-resume')).error.code, 'threadUncertain');
  await assert.rejects(poll(saved), /not admitted/);
  assert.equal(writes.filter(rpc => rpc.method === 'thread/resume').length, 1);
  for (let n = 0; n < 31; n++) {
    const response = await lost('thread/start', { cwd }, `lost-start-${n}`);
    assert.equal(response.threadId, undefined);
  }
  const { threads } = (await status()).result.rpcCapacity;
  assert.deepEqual(threads, { admitted: 2, opening: 0, unconfirmedStarts: 31, unconfirmedResumes: 1, limit: null,
    releaseThreshold: 32, releaseSuggested: false, admissionRiskLimit: 32 });
  assert.equal(connection.rpcCapacity.abandoned, 0);
  assert.equal((await call('thread/start', { cwd }, 'beyond-admission')).error.code, 'admissionRiskBusy');
  assert.equal(writes.filter(rpc => rpc.method === 'thread/start').length, 33);
  await assert.rejects(poll('thread-5'), /not admitted/);
  assert.equal((await call('turn/steer', { threadId: b, expectedTurnId: turnB, input: turnInput })).state, 'ok');
});

test('A1.2 an unidentified start fences a concurrent resume before admission', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { cwd, call, holdResponse, seedSaved, status, poll } =
    await isolationWire(t, { rpcLedgerOptions: { associationMs: 40 } });
  const saved = 'overlapping-resume';
  seedSaved(saved);
  const sentStart = holdResponse(rpc => rpc.method === 'thread/start');
  const start = call('thread/start', { cwd }, 'still-unidentified');
  const startReply = await sentStart;
  t.mock.timers.tick(10);
  const sentResume = holdResponse(rpc => rpc.method === 'thread/resume');
  const resume = call('thread/resume', { threadId: saved }, 'resume-before-fence');
  const resumeReply = await sentResume;
  t.mock.timers.tick(30);
  assert.equal((await start).state, 'unknown');
  resumeReply();
  assert.equal((await resume).state, 'unknown');
  startReply();
  await assert.rejects(poll(saved), /not admitted/);
  assert.deepEqual((await status()).result.rpcCapacity.threads,
    { admitted: 2, opening: 0, unconfirmedStarts: 1, unconfirmedResumes: 1, limit: null,
      releaseThreshold: 32, releaseSuggested: false, admissionRiskLimit: 32 });
});

test('bounded history reports a large event gap in its own Thread and preserves dispatch facts on an unverified frame', async t => {
  const { a, b, turnA, turnB, epoch, bridge, connection, call, poll, goodItem, notify, method, holdWrite, holdResponse, emit, writes, kills } =
    await isolationWire(t);
  const [beforeA, beforeB] = await Promise.all([poll(a), poll(b)]);
  notify(method, { ...goodItem(a, turnA), item: { ...goodItem(a, turnA).item, text: 'x'.repeat(200000) } });
  notify(method, goodItem(b, turnB));
  const [afterA, afterB] = await Promise.all([poll(a, beforeA.nextCursor), poll(b, beforeB.nextCursor)]);
  assert.equal(afterA.gap, true);
  assert.equal(afterA.messages[0].truncated, true);
  assert.equal(afterB.gap, false);
  assert.equal(afterB.messages[0].message.params.threadId, b);
  await assert.rejects(poll(b, afterA.nextCursor), /Cursor scope mismatch/);
  assert.equal(connection.state, 'ready');

  const aParams = { threadId: a, expectedTurnId: turnA, input: turnInput };
  const bParams = { threadId: b, expectedTurnId: turnB, input: turnInput };
  const sentA = holdResponse(rpc => rpc.method === 'turn/steer' && rpc.params.threadId === a);
  const pendingA = call('turn/steer', aParams, 'in-flight');
  const replyA = await sentA;
  const held = holdWrite(rpc => rpc.method === 'thread/read' && rpc.params.threadId === b);
  const request = connection.request.bind(connection);
  const queued = Promise.withResolvers();
  t.mock.method(connection, 'request', (m, params, guard) => {
    const pending = request(m, params, guard);
    if (m === 'turn/steer' && params.threadId === b) queued.resolve();
    return pending;
  });
  const pendingB = call('turn/steer', bParams, 'queued');
  await held;
  await queued.promise;
  emit({ method: 'unverified/oversized', params: { text: 'x'.repeat(4 * 1024 * 1024) } });
  const [outcomeA, outcomeB] = await Promise.all([pendingA, pendingB]);
  assert.equal(outcomeA.state, 'unknown');
  assert.match(outcomeA.error.message, /Reconcile.*Do not replay/);
  assert.equal(outcomeB.state, 'error');
  assert.match(outcomeB.error.message, /before the write was dispatched/);
  assert.equal(connection.diagnostic.reason, 'native-frame-too-large');
  assert.equal(connection.diagnostic.method, undefined);
  assert.equal(kills(), 1);
  replyA();
  assert.deepEqual(await bridge.receive({ epoch, rpcId: outcomeA.rpcId }), outcomeA);
  assert.deepEqual(await bridge.receive({ epoch, rpcId: outcomeB.rpcId }), outcomeB);
  assert.deepEqual(writes.filter(rpc => rpc.method === 'turn/steer').map(rpc => rpc.params.threadId), [a]);
});

test('a bad item completion isolates its admitted Thread and closes safe approval requests once over JSONL', {
  timeout: 30000
}, async t => {
  const wire = await isolationWire(t);
  const { a, b, turnA, turnB, cwd, epoch, method, native, bridge, connection, holdWrite, notify, requestFile,
    goodItem, isolate, call, read, poll, status, writes, holdResponse } = wire;
  assert.equal(native.notification(method, goodItem(a, turnA)), true);
  notify(method, goodItem(a, turnA));
  notify('account/rateLimits/updated', { rateLimits: {} });
  const fileItem = 'file-fixture';
  notify('item/started', { threadId: a, turnId: turnA, startedAtMs: 40,
    item: { type: 'fileChange', id: fileItem, status: 'inProgress', changes: [{ path: join(cwd, 'fixture.txt'), kind: { type: 'add' }, diff: '+fixture\n' }] }
  });
  requestFile(19, a, turnA);
  const before = await poll(a);
  const [pending] = before.pendingRequests;
  assert.equal(before.threadFault, null);
  assert.ok(before.messages.some(x => x.message?.method === method));
  assert.equal((await bridge.pending.browserPreview(a, pending.requestHandle)).decisions.includes('accept'), true);

  const steerParams = { threadId: a, expectedTurnId: turnA, input: turnInput };
  const steerSent = holdResponse(rpc => rpc.method === 'turn/steer');
  const inFlight = call('turn/steer', steerParams, 'isolated-in-flight');
  const releaseSteer = await steerSent;
  const queuedSteer = Promise.withResolvers(), queuedApproval = Promise.withResolvers(), queuedExpiry = Promise.withResolvers();
  const request = connection.request.bind(connection), respond = connection.respond.bind(connection);
  connection.request = (method, ...args) => {
    const rpc = request(method, ...args);
    if (method === 'turn/steer') queuedSteer.resolve();
    return rpc;
  };
  connection.respond = (...args) => {
    const write = respond(...args);
    if (args[0] === 19) queuedApproval.resolve();
    if (args[0] === 20) queuedExpiry.resolve();
    return write;
  };
  const blockedRead = holdWrite(rpc => rpc.method === 'thread/read' && rpc.params.threadId === a);
  const steer = call('turn/steer', steerParams);
  const releaseWrite = await blockedRead;
  await queuedSteer.promise;
  const approvalArgs = { epoch, threadId: a, requestHandle: pending.requestHandle, result: { decision: 'accept' } };
  const approval = bridge.respond(approvalArgs);
  await queuedApproval.promise;

  bridge.pending.ttlMs = 80;
  requestFile(20, a, turnA);
  await queuedExpiry.promise;
  bridge.pending.ttlMs = 120000;
  isolate(a, turnA);
  assert.equal(connection.pendingCount, 0);
  const inFlightResult = await inFlight;
  assert.equal(inFlightResult.state, 'unknown');
  assert.equal(inFlightResult.error.code, 'threadUncertain');
  const skipped = await steer;
  assert.equal(skipped.state, 'error');
  assert.equal(skipped.error.code, 'threadUncertain');
  requestFile(11, a, turnA);
  requestFile(12, a, turnA);
  notify('serverRequest/resolved', { threadId: a, requestId: 12 });
  const after = await poll(a, before.nextCursor);
  assert.equal(after.epoch, epoch);
  assert.equal(after.gap, true);
  assert.deepEqual(after.pendingRequests, []);
  assert.equal(after.threadFault.reason, 'native-notification-schema-mismatch');
  assert.equal(after.threadFault.schemaField, 'completedAtMs');
  const marker = after.messages.find(x => x.message?.method === 'bridge/threadUncertain');
  assert.equal(marker?.message.params.fault, after.threadFault);
  assert.doesNotMatch(JSON.stringify(after), /synthetic-private-notification|fixturePayload/);
  assert.equal((await status()).result.ready, true);
  assert.equal(wire.kills(), 0);
  const unmatched = Promise.withResolvers();
  connection.once('unmatchedResponse', unmatched.resolve);
  releaseSteer();
  assert.equal(await unmatched.promise, nativeIdKey(writes.find(x => x.method === 'turn/steer').id));
  releaseWrite();
  assert.deepEqual(await bridge.receive({ epoch, rpcId: inFlightResult.rpcId, waitMs: 0 }), inFlightResult);
  assert.deepEqual(await call('turn/steer', steerParams, 'isolated-in-flight'), inFlightResult);
  assert.deepEqual(await approval, { state: 'stale' });
  assert.equal(writes.filter(x => x.method === 'turn/steer').length, 1);
  assert.equal((await read(a)).state, 'ok');
  for (const id of [19, 20, 11]) assert.deepEqual(writes.filter(x => x.id === id), [{
    id, error: { code: -32000, message: 'Request unavailable or not authorized by Bridge' }
  }]);
  assert.ok(writes.every(x => x.id !== 12));
  assert.equal((await bridge.pending.browserPreview(a, pending.requestHandle)).state, 'stale');
  assert.deepEqual(await bridge.respond(approvalArgs), { state: 'stale' });
  assert.equal((await call('turn/interrupt', { threadId: a, turnId: turnA })).error.code, 'threadUncertain');
  assert.equal((await call('turn/start', { threadId: a, input: turnInput })).error.code, 'threadUncertain');
  assert.equal((await call('thread/resume', { threadId: a })).error.code, 'threadUncertain');
  assert.equal((await read(a)).result.thread.turns[0].status, 'inProgress');
  const blockedCompletion = holdWrite(rpc => rpc.method === 'thread/read' && rpc.params.threadId === b);
  const otherRead = read(b);
  const releaseCompletion = await blockedCompletion;
  requestFile(13, a, turnA);
  notify('turn/completed', { threadId: a, turn: { id: turnA, items: [], status: 'completed', error: null } });
  requestFile(14, a, turnA);
  releaseCompletion();
  assert.equal((await otherRead).state, 'ok');
  assert.equal((await read(b)).state, 'ok');
  assert.ok(writes.every(x => x.id !== 13 && x.id !== 14));
  assert.deepEqual((await poll(a, after.nextCursor)).messages, []);
  assert.equal((await poll(a, after.nextCursor)).threadFault.reason, after.threadFault.reason);

  const beforeB = await poll(b);
  notify(method, goodItem(b, turnB));
  assert.equal((await call('turn/steer', { threadId: b, expectedTurnId: turnB, input: turnInput })).state, 'ok');
  assert.equal((await read(b)).result.thread.turns[0].id, turnB);
  const afterB = await poll(b, beforeB.nextCursor);
  assert.equal(afterB.gap, false);
  assert.equal(afterB.threadFault, null);
  assert.ok(afterB.messages.some(x => x.message?.method === method));
  requestFile(15, b, turnB);
  const [approvalB] = (await poll(b)).pendingRequests;
  assert.equal((await bridge.respond({ epoch, threadId: b, requestHandle: approvalB.requestHandle,
    result: { decision: 'decline' } })).state, 'forwarded');
  assert.deepEqual(writes.filter(x => x.id === 15), [{ id: 15, result: { decision: 'decline' } }]);

  requestFile(11, b, turnB);
  await new Promise(resolve => setImmediate(resolve));
  const closed = await status();
  assert.equal(closed.result.ready, false);
  assert.equal(closed.result.disconnect.reason, 'native-request-ingest-failed');
  assert.equal(writes.filter(x => x.id === 11).length, 1);
  assert.equal(wire.kills(), 1);
});

test('an approval already sent stays unknown after isolation or disconnect and a late write callback', {
  timeout: 30000
}, async t => {
  for (const isolateFirst of [true, false]) {
    const { a, b, turnA, cwd, epoch, bridge, connection, holdWrite, emit, notify, isolate, poll, writes } =
      await isolationWire(t, { browserApprovals: true });
    emit({ id: 31, method: command, params: {
      threadId: a, turnId: turnA, itemId: 'command-fixture', startedAtMs: 40, cwd, command: 'echo fixture'
    } });
    const [handle] = (await poll(a)).pendingRequests;
    const scope = { epoch, threadId: a, requestHandle: handle.requestHandle };
    const { argsFor, detail } = browserTools(bridge, scope);
    assert.equal((await detail()).state, 'ready');
    const args = await argsFor();
    let nativeWrite;
    const respond = connection.respond.bind(connection);
    connection.respond = (...params) => (nativeWrite = respond(...params));
    const callbackHeld = holdWrite(rpc => rpc.id === 31);
    const approval = bridge.browserRespond(args);
    const releaseCallback = await callbackHeld;
    if (isolateFirst) {
      isolate(a, turnA);
      assert.deepEqual(await approval, { state: 'unknown' });
      assert.equal((await detail()).state, 'unknown');
      assert.equal((await bridge.browserRespond(args)).state, 'unknown');
      notify('serverRequest/resolved', { threadId: a, requestId: 31 });
    }
    if (isolateFirst) {
      connection.child.stdout.emit('end');
    } else {
      notify('fixture/private-unknown-method', { threadId: b });
      assert.equal(connection.reason, 'native-notification-unknown');
      assert.equal(connection.diagnostic.method, 'unknown');
    }
    assert.deepEqual(await approval, { state: 'unknown' });
    await assert.rejects(nativeWrite, /Native connection closed/);
    releaseCallback();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await detail()).state, 'unknown');
    assert.equal((await browserTools(bridge, { ...scope, threadId: b }).detail()).state, 'stale');
    assert.equal((await browserTools(bridge, { ...scope, epoch: 'retired-epoch' }).detail()).state, 'stale');
    assert.equal((await bridge.browserRespond({ ...args, previewDigest: '0'.repeat(64) })).state, 'unknown');
    assert.equal((await bridge.browserRespond(args)).state, 'unknown');
    assert.deepEqual(writes.filter(x => x.id === 31), [{ id: 31, result: { decision: 'accept' } }]);
  }
});

test('isolating a Thread releases RPC preflight and preserves a native reply received before isolation', {
  timeout: 30000
}, async t => {
  const { a, b, turnA, turnB, connection, holdResponse, isolate, call, read, writes } = await isolationWire(t);
  const steer = (threadId, turnId) => call('turn/steer', { threadId, expectedTurnId: turnId, input: turnInput });
  const responseHeld = holdResponse(rpc => rpc.method === 'turn/steer');
  const acknowledged = steer(a, turnA);
  const releaseResponse = await responseHeld;
  const preflightHeld = holdResponse(rpc => rpc.method === 'thread/read' && rpc.params.threadId === a);
  const preflight = steer(a, turnA);
  const releasePreflight = await preflightHeld;
  assert.equal(connection.pendingCount, 2);
  releaseResponse();
  isolate(a, turnA);
  assert.equal(connection.pendingCount, 0);
  assert.equal((await acknowledged).result.turnId, turnA);
  assert.equal((await preflight).error.code, 'threadUncertain');
  assert.equal(writes.filter(rpc => rpc.method === 'turn/steer' && rpc.params.threadId === a).length, 1);
  assert.equal((await steer(b, turnB)).state, 'ok');
  releasePreflight();
  assert.equal((await read(a)).state, 'ok');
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

test('tracked reporting needs the accepted Turn link and a current, reconciled binding', async t => {
  const deviceId = 'a'.repeat(64), epoch = randomUUID();
  const { bridge, connection, call, start, a, b } = await fixture(t, { deviceId, epoch });
  connection.makeId = randomUUID;
  const dataRoot = await realpath(await mkdtemp(join(process.platform === 'win32' ? b : homedir(), 'bridge-progress-')));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const options = { dataRoot, deviceId, sanitize: bridge.sanitize, ...bridge.boundary };
  const registry = createTaskRegistry(options), handoffs = createTaskHandoffs(options);
  const sdk = await progressSdk(t, bridge, undefined, registry, handoffs);
  const identity = { projectId: 'fixture', taskKey: 'notice' };
  const inputCwd = process.platform === 'win32' ? a.replaceAll('\\', '/') : a + '/.';
  const target = { ...identity, cwd: inputCwd, expectedDeviceId: deviceId };
  const lookup = async (cwd = inputCwd) => (await sdk.registry({ ...target, cwd, action: 'lookup' })).structuredContent;
  assert.equal((await lookup()).state, 'notFound');
  const threadId = await start(a);
  const bound = (await sdk.registry({ ...target, action: 'bind', threadId, expectedEpoch: epoch })).structuredContent;
  assert.equal(bound.state, 'bound');
  assert.equal(bound.binding.lastTurnId, null);
  assert.equal(bound.binding.status, 'idle');
  const receipt = await call('turn/start', { threadId, input: turnInput });
  assert.equal(receipt.state, 'ok');
  const { scope } = receipt.card, turnId = receipt.result.turn.id;
  assert.ok(scope.expectedAdmissionGeneration);
  assert.deepEqual(scope, { epoch, threadId, turnId, expectedDeviceId: deviceId,
    expectedAdmissionGeneration: scope.expectedAdmissionGeneration });
  const original = (await lookup()).binding;
  assert.deepEqual(original, bound.binding);
  assert.equal(original.cwd, await realpath(inputCwd));
  assert.notEqual(original.cwd, inputCwd);
  const taskFor = binding => ({ ...identity, bindingRevision: binding.revision });
  const handoff = binding => ({ deviceId, cwd: binding.cwd, threadId, ...taskFor(binding) });
  const exactRead = (binding, cwd = binding.cwd) => sdk.handoffRead({
    expectedDeviceId: deviceId, projectId: binding.projectId, cwd,
    request: { action: 'read', taskKey: binding.taskKey, threadId: binding.threadId, bindingRevision: binding.revision }
  });
  const open = binding => sdk.open({ ...scope, task: taskFor(binding), autoReport: { version: 1 } });
  const manualOnly = async binding => {
    const card = await open(binding);
    assert.equal(card.structuredContent.activeTurnVerified, true);
    assert.deepEqual(card.structuredContent.task, taskFor(binding));
    assert.equal(card.structuredContent.report, undefined);
    assert.equal(card._meta?.['codexBridge/reportOffer'], undefined);
    assert.equal((await sdk.read({ ...scope, task: taskFor(binding) })).structuredContent.status, 'inProgress');
  };
  const nativeCount = connection.history.length;
  const rejected = await exactRead(original, inputCwd);
  assert.equal(rejected.isError, true);
  assert.equal(rejected.structuredContent.state, 'blocked');
  assert.deepEqual((await lookup()).binding, original);
  assert.equal(connection.history.length, nativeCount);
  assert.equal((await exactRead(original)).structuredContent.state, 'notFound');
  assert.equal((await handoffs.read(handoff(original))).state, 'notFound');
  await manualOnly(original);
  assert.deepEqual((await lookup()).binding, original);
  const update = { ...target, cwd: original.cwd, action: 'update', threadId, expectedRevision: original.revision, lastTurnId: turnId };
  assert.equal((await sdk.registry({ ...update, expectedEpoch: epoch })).structuredContent.error.code, 'registryInvalid');
  const updated = (await sdk.registry(update)).structuredContent;
  assert.equal(updated.state, 'updated');
  const current = (await lookup(original.cwd)).binding;
  assert.deepEqual(current, updated.binding);
  assert.equal(current.lastTurnId, turnId);
  assert.equal((await exactRead(current)).structuredContent.state, 'notFound');
  assert.equal((await handoffs.read(handoff(current))).state, 'notFound');
  await manualOnly(original);
  const card = await open(current);
  assert.deepEqual(card.structuredContent.task, taskFor(current));
  assert.equal(card.structuredContent.report.version, 1);
  assert.equal(card._meta['codexBridge/reportOffer'].ref, card.structuredContent.report.ref);
  assert.ok(card._meta['codexBridge/reportOffer'].offer);

  const record = { ...handoff(current), hostReport: null,
    candidate: { revision: 1, commit: 'b'.repeat(40), tree: 'c'.repeat(40), diffDigest: 'd'.repeat(64), untrackedDigest: 'e'.repeat(64) },
    requirements: { revision: 1, goal: 'Review', digest: '1'.repeat(64), limits: 'Read only', stop: 'Report' } };
  let expectedRevision = 0;
  for (const outcome of ['pending', 'unknown', 'ok']) {
    const saved = await handoffs.save({ ...record, expectedRevision, lastOperation: { referenceDigest: '2'.repeat(64), outcome } });
    assert.equal(saved.state, 'saved');
    expectedRevision = saved.revision;
    const found = (await exactRead(current)).structuredContent;
    assert.equal(found.state, 'found');
    assert.equal(found.record.bindingRevision, current.revision);
    assert.equal(found.needsReconciliation, outcome !== 'ok');
    if (outcome === 'ok') assert.equal((await open(current)).structuredContent.report.version, 1);
    else {
      assert.equal((await handoffs.read(handoff(current))).needsReconciliation, true);
      await manualOnly(current);
    }
  }
  // Simulate independent Registry drift while the old handoff still exists.
  const drift = await registry({ ...identity, cwd: a, threadId, action: 'update', expectedRevision: current.revision, status: 'active' });
  assert.equal(drift.state, 'updated');
  assert.equal(drift.binding.lastTurnId, turnId);
  assert.equal((await handoffs.read(handoff(drift.binding))).state, 'stale');
  const empty = await sdk.handoffRead({ expectedDeviceId: deviceId, projectId: identity.projectId,
    cwd: drift.binding.cwd, request: { action: 'discover' } });
  assert.deepEqual(empty.structuredContent, { state: 'ok', items: [], truncated: false });
  const stale = await exactRead(drift.binding);
  assert.notEqual(stale.isError, true);
  assert.equal(stale.structuredContent.state, 'stale');
  await manualOnly(drift.binding);
  assert.deepEqual(connection.history.filter(r => r.method.endsWith('/start')).map(r => r.method), ['thread/start', 'turn/start']);
});

test('a tracked single progress read attests the binding without an overall report or automatic offer', async t => {
  const deviceId = 'a'.repeat(64);
  const { bridge, connection, call, start, a } = await fixture(t, { deviceId });
  connection.makeId = randomUUID;
  const threadId = await start(a);
  const { card: { scope } } = await call('turn/start', { threadId, input: turnInput });
  const task = { projectId: 'fixture', taskKey: 'tracked-read', bindingRevision: 1 };
  const original = { ...task, revision: task.bindingRevision, deviceId, cwd: a, threadId, lastTurnId: scope.turnId, status: 'active' };
  let binding = original;
  const registry = t.mock.fn(async () => binding ? { state: 'found', binding } : { state: 'notFound' });
  const handoffs = { discover() {}, save() {}, read: async () => ({ state: 'notFound' }), async progress() {} };
  const sdk = await progressSdk(t, bridge, undefined, registry, handoffs, true);
  const opening = (await sdk.open({ ...scope, task })).structuredContent;
  assert.equal(opening.report, undefined);
  assert.equal(opening.overall, undefined);
  const args = { ...scope, task, ...progressPosition(opening) };
  const good = (await sdk.read(args)).structuredContent;
  assert.deepEqual(good.task, task);
  assert.equal(good.activeTurnVerified, true);
  assert.equal(good.overall, undefined);
  assert.ok(registry.mock.calls.every(({ arguments: [request] }) =>
    request.action === 'lookup' && request.cwd === a && request.taskKey === task.taskKey));

  for (const invalid of [null, { ...original, revision: 2 }, { ...original, lastTurnId: randomUUID() }, { ...original, status: 'archived' }]) {
    binding = invalid;
    const facts = (await sdk.read({ ...args, ...progressPosition(good) })).structuredContent;
    assert.equal(facts.activeTurnVerified, true);
    assert.equal(facts.task, undefined);
    assert.equal(facts.overall, undefined);
    assert.equal((await sdk.read({ ...args, verifyTaskBinding: true })).isError, true);
  }
  binding = original;
  const nativeOnly = (await sdk.read(scope)).structuredContent;
  assert.equal(nativeOnly.task, undefined);
  const mismatch = (await sdk.read({ ...scope, task, ...progressPosition(nativeOnly) })).structuredContent;
  assert.equal(mismatch.activeTurnVerified, true);
  assert.equal(mismatch.task, undefined);
  assert.equal(connection.history.filter(entry => entry.method === 'turn/start').length, 1);
});

test('overall progress pins one explicit task to the admission, Turn and signed position', async t => {
  const deviceId = 'a'.repeat(64);
  const { bridge, connection, call, start, a, b } = await fixture(t, { deviceId });
  connection.makeId = randomUUID;
  const threadId = await start(a);
  const { card: { scope } } = await call('turn/start', { threadId, input: turnInput });
  const { turnId } = scope;
  // POSIX registry storage rejects writable ancestors, including a shared tmpdir.
  const dataRoot = await realpath(await mkdtemp(join(process.platform === 'win32' ? b : homedir(), 'bridge-progress-')));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const options = { dataRoot, deviceId, sanitize: bridge.sanitize, ...bridge.boundary };
  const registry = createTaskRegistry(options), handoffs = createTaskHandoffs(options);
  const read = t.mock.method(handoffs, 'progress');
  const sdk = await progressSdk(t, bridge, undefined, registry, handoffs);
  const projectId = 'fixture', task = { projectId, taskKey: 'first', bindingRevision: 1 };
  const second = { ...task, taskKey: 'second' };
  const base = { deviceId, threadId, cwd: a, expectedRevision: 0,
    candidate: { revision: 1, commit: 'b'.repeat(40), tree: 'c'.repeat(40), diffDigest: 'd'.repeat(64), untrackedDigest: 'e'.repeat(64) },
    requirements: { revision: 1, goal: 'Layout', digest: '1'.repeat(64), limits: 'Private limits', stop: 'Private stop' } };
  const operation = { referenceDigest: '2'.repeat(64), outcome: 'unknown' };
  const stages = [{ name: '(authorized-wait) Build', status: 'pending' },
    { name: '(needs-approval) Ship', status: 'pending' }, { name: 'Review', status: 'blocked' }];
  const peer = randomUUID();
  async function create(key, cwd, lastTurnId, reportedTurn) {
    const identity = { projectId, taskKey: key.taskKey, threadId, cwd };
    await registry({ action: 'bind', ...identity, expectedEpoch: randomUUID(), lastTurnId }, () => {});
    const data = { ...base, ...key, cwd, lastOperation: operation };
    const basis = handoffBasis(data);
    const proof = { basis, role: 'reviewer', scope: 'Layout', threadId, turnId: reportedTurn,
      kind: 'received', referenceDigest: '3'.repeat(64) };
    data.hostReport = { basis, status: 'completed', steps: [{ name: key.taskKey, status: 'done' }, ...stages], todo: ['Check'],
      evidence: [proof, { ...proof, threadId: peer }, { ...proof, threadId: peer, kind: 'accepted' }, proof] };
    assert.equal((await handoffs.save(data)).state, 'saved');
    return data;
  }
  const first = await create(task, a, turnId, randomUUID());
  const evidenceOnly = await create(second, a, undefined, turnId);
  const wrong = { ...task, taskKey: 'other' }, elsewhere = { ...task, taskKey: 'elsewhere' };
  await create(wrong, a, randomUUID(), randomUUID());
  await create(elsewhere, b, turnId, turnId);
  const get = async args => (await sdk.read(args)).structuredContent;
  const legacy = await get(scope);
  const linked = { ...scope, task };
  for (const args of [scope, { ...linked, expectedAdmissionGeneration: undefined }, { ...linked, ...progressPosition(legacy) }]) {
    assert.equal((await get(args)).overall, undefined);
  }
  assert.equal(read.mock.callCount(), 0);
  const absent = await progressSdk(t, bridge);
  assert.equal((await absent.open(linked)).structuredContent.status, 'inProgress');
  const open = (await sdk.open(linked)).structuredContent;
  assert.deepEqual(open.task, task);
  assert.equal(open.overall.status, 'pending');
  assert.equal(open.overall.needsReconciliation, true);
  assert.deepEqual(open.overall.steps.slice(1), stages);
  assert.deepEqual(open.overall.groups, [
    { role: 'reviewer', scope: 'Layout', session: 1, kinds: ['received'] },
    { role: 'reviewer', scope: 'Layout', session: 2, kinds: ['received', 'accepted'] }
  ]);
  for (const key of [peer, a, first.hostReport.basis, operation.referenceDigest, 'Private limits', 'Private stop']) {
    assert.ok(!JSON.stringify(open).includes(key));
  }
  const follow = { ...linked, ...progressPosition(open) };
  const swapped = await get({ ...follow, task: second });
  assert.equal(swapped.overall, undefined);
  assert.equal(swapped.status, 'inProgress');
  assert.equal((await get({ ...scope, task: second, ...progressPosition(swapped) })).overall, undefined);
  const otherCard = await get({ ...scope, task: second });
  assert.equal(otherCard.overall.steps[0].name, 'second');
  for (const other of [wrong, elsewhere, { ...task, bindingRevision: 2 }, { ...task, projectId: 'other' }]) {
    assert.equal((await get({ ...scope, task: other })).overall, undefined);
  }
  assert.equal((await get(follow)).overall.revision, 1);
  const file = join(dataRoot, 'task-registry', 'handoffs.json');
  const original = await readFile(file);
  await handoffs.save({ ...evidenceOnly, expectedRevision: 1, hostReport: null });
  const fresh = await get({ ...scope, task: second });
  assert.equal(fresh.status, 'inProgress');
  assert.equal(fresh.overall, undefined);
  assert.equal(fresh.task, undefined);
  const withdrawn = await get({ ...scope, task: second, ...progressPosition(otherCard) });
  assert.equal(withdrawn.overall?.goal, undefined);
  await writeFile(file, original);
  assert.equal((await get({ ...scope, task: second, ...progressPosition(withdrawn) })).overall?.goal, undefined);
  await handoffs.save({ ...first, expectedRevision: 1, hostReport: null });
  const cleared = await get(follow);
  assert.deepEqual(cleared.overall, { revision: 2 });
  await writeFile(file, original);
  assert.equal((await get({ ...linked, ...progressPosition(cleared) })).overall, undefined);
  // The second task has no lastTurnId. Its matching evidence suffices only after reconciliation.
  const openSecond = async () => (await sdk.open({ ...scope, task: second, autoReport: { version: 1 } })).structuredContent;
  assert.equal((await openSecond()).report, undefined);
  const resolved = await handoffs.save({ ...evidenceOnly, expectedRevision: 1, lastOperation: { ...operation, outcome: 'ok' } });
  assert.equal(resolved.state, 'saved');
  assert.equal((await openSecond()).report.version, 1);
  const unchanged = await registry({ action: 'lookup', projectId, taskKey: second.taskKey, cwd: a });
  assert.equal(unchanged.binding.lastTurnId, null);
  assert.equal(unchanged.binding.revision, second.bindingRevision);
  connection.complete(threadId, turnId);
  connection.threads.get(threadId).turns = [{ id: turnId, status: 'completed', items: [] }];
  const end = await get(follow);
  assert.equal(end.status, 'completed');
  assert.equal(end.overall.goal, 'Layout');
  const newer = await call('turn/start', { threadId, input: turnInput });
  assert.equal((await get({ ...newer.card.scope, task })).overall, undefined);
  assert.equal((await get({ ...newer.card.scope, task, ...progressPosition(end) })).state, 'error');
  const update = { threadId, taskKey: task.taskKey, projectId, cwd: a, expectedRevision: 1 };
  await registry({ ...update, action: 'update', status: 'active' });
  assert.equal((await get(follow)).overall, undefined);
  assert.equal((await get({ ...scope, task: { ...task, bindingRevision: 2 } })).overall, undefined);
  await registry({ ...update, action: 'archive', expectedRevision: 2 });
  assert.equal((await get({ ...scope, task: { ...task, bindingRevision: 3 } })).overall, undefined);
  await writeFile(file, '{');
  const broken = await get({ ...scope, task: second });
  assert.equal(broken.overall, undefined);
  assert.equal(broken.status, 'completed');
  assert.deepEqual(connection.history.filter(h => h.method.endsWith('/start')).map(h => h.method),
    ['thread/start', 'turn/start', 'turn/start']);
});

test('overall progress discards a delayed projection if the admission changes during the read', async t => {
  const deviceId = 'a'.repeat(64);
  const { bridge, connection, start, call, a } = await fixture(t, { nativeProtocol: releaseProtocol(), deviceId });
  const threadId = await start(a);
  const { card: { scope } } = await call('turn/start', { threadId, input: turnInput });
  connection.complete(threadId, scope.turnId);
  connection.threads.get(threadId).turns = [{ id: scope.turnId, status: 'completed', items: [] }];
  const entered = Promise.withResolvers(), answer = Promise.withResolvers();
  const sdk = await progressSdk(t, bridge, undefined, () => {}, {
    read() {}, save() {}, discover() {}, progress() { entered.resolve(); return answer.promise; }
  });
  const task = { projectId: 'fixture', taskKey: 'first', bindingRevision: 1 };
  const reading = sdk.open({ ...scope, task });
  await entered.promise;
  assert.equal((await call(unsubscribeMethod, { threadId })).state, 'ok');
  assert.equal((await call('thread/resume', { threadId })).state, 'ok');
  answer.resolve({ revision: 1, goal: 'Old report' });
  const reply = await reading;
  assert.equal(reply.isError, true);
  assert.equal(reply.structuredContent.error.code, 'scopeRejected');
  assert.ok(!JSON.stringify(reply).includes('Old report'));
});

test('overall progress times out independently and a late result cannot change native progress or the next report', async t => {
  const deviceId = 'a'.repeat(64);
  const { bridge, connection, start, call, a } = await fixture(t, { deviceId });
  const threadId = await start(a);
  const { card: { scope } } = await call('turn/start', { threadId, input: turnInput });
  const linked = { ...scope, task: { projectId: 'fixture', taskKey: 'one', bindingRevision: 1 } };
  const delayed = Promise.withResolvers();
  const progress = t.mock.fn(() => ({ revision: 2, goal: 'New' }));
  progress.mock.mockImplementationOnce(() => delayed.promise);
  const sdk = await progressSdk(t, bridge, undefined, () => {}, { read() {}, save() {}, discover() {}, progress });
  const before = connection.history.length;
  const begin = performance.now();
  const timed = (await sdk.open(linked)).structuredContent;
  const elapsed = Math.round(performance.now() - begin);
  t.diagnostic('Optional handoff timed out after ' + elapsed + ' ms. Native status ' + timed.status);
  assert.ok(elapsed >= 1450);
  assert.equal(timed.status, 'inProgress');
  assert.equal(timed.activeTurnVerified, true);
  assert.equal(timed.overall, undefined);
  assert.ok(timed.continuation);
  const next = (await sdk.read({ ...linked, ...progressPosition(timed) })).structuredContent;
  assert.equal(next.overall.goal, 'New');
  delayed.resolve({ revision: 99, goal: 'Late' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timed.overall, undefined);
  assert.equal(next.overall.goal, 'New');
  const again = (await sdk.read({ ...linked, ...progressPosition(next) })).structuredContent;
  assert.equal(again.overall.revision, 2);
  assert.equal(again.status, 'inProgress');
  assert.equal(progress.mock.callCount(), 3);
  assert.ok(connection.history.slice(before).every(h => ['thread/turns/list', 'thread/items/list'].includes(h.method)));
});
