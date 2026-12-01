import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, webcrypto } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runInNewContext } from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startMcp } from '../src/mcp.mjs';
import { loadProtocol } from '../src/protocol.mjs';
import { canonicalJson, createBrowserApproval } from '../src/browser-approval.mjs';
import Ajv from 'ajv';
import pkg from '../package.json' with { type: 'json' };

// Real SDK, fixture Bridge: verifies transport/tool metadata, not native Codex execution.
test('official MCP HTTP discovery, auth, four tools and reconnect', async t => {
  const history = [];
  const bridge = { sanitize: v => v };
  for (const method of ['query', 'call', 'receive', 'respond']) bridge[method] = async args => {
    history.push({ method, args }); return { epoch: 'fixture', state: 'ok' };
  };
  const token = randomBytes(32).toString('base64url');
  const http = await startMcp({ bridge, token, port: 0 });
  const endpoint = new URL('http://127.0.0.1:' + http.address().port + '/mcp');
  const clients = [];
  t.after(async () => { await Promise.all(clients.map(c => c.close())); await new Promise(resolve => http.close(resolve)); });
  const unauthorized = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(unauthorized.status, 401);
  const headers = { 'x-codex-bridge-token': token };
  assert.equal((await fetch(endpoint, { headers: { ...headers, origin: 'https://example.invalid' } })).status, 403);
  assert.equal((await fetch(endpoint, { headers })).status, 405);
  assert.equal((await fetch(endpoint, { method: 'POST', headers })).status, 415);
  async function connect() {
    const client = new Client({ name: 'bridge-integration', version: '0.0.0' }); clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers } })); return client;
  }
  const a = await connect(); const b = await connect();
  assert.equal(a.getServerVersion().version, pkg.version);
  const { tools } = await a.listTools();
  assert.deepEqual(tools.map(x => x.name).sort(), ['codex_call', 'codex_query', 'codex_receive', 'codex_respond']);
  for (const tool of tools) assert.equal(tool.annotations.readOnlyHint, ['codex_query', 'codex_receive'].includes(tool.name));
  assert.equal(history.length, 0);
  const q = await a.callTool({ name: 'codex_query', arguments: { method: 'bridge/status' } });
  assert.equal(q.isError ?? false, false); assert.equal(q.structuredContent.epoch, 'fixture');
  await a.close();
  const r = await b.callTool({ name: 'codex_receive', arguments: { epoch: 'fixture', threadId: 't', waitMs: 0 } });
  assert.equal(r.isError ?? false, false); assert.deepEqual(history.map(x => x.method), ['query', 'receive']);
  const c = await connect();
  await c.callTool({ name: 'codex_call', arguments: { expectedEpoch: 'fixture', requestKey: 'k', method: 'thread/start', params: { cwd: 'fixture' } } });
  await c.callTool({ name: 'codex_respond', arguments: { epoch: 'fixture', threadId: 't', requestHandle: 'h', result: { decision: 'decline' } } });
  assert.deepEqual(history.map(x => x.method), ['query', 'receive', 'call', 'respond']);
});

test('MCP Apps card resource and UI-only submit tool are available in browser mode', async t => {
  const seen = [];
  const scope = { epoch: 'fixture', threadId: 'test-thread', requestHandle: 'test-handle' };
  const bridge = {
    sanitize: value => value,
    verifyBrowserApproval: () => false,
    browserApprovalCard: async args => ({ ...args, state: 'ready', kind: 'elicitation', mode: 'form' }),
    browserApprovalDetail: async args => ({ ...args, state: 'ready', kind: 'elicitation', mode: 'form', fields: [] }),
    browserRespond: async args => { seen.push(args); return { state: 'error' }; }
  };
  const token = randomBytes(32).toString('base64url');
  const approvalHtml = await readFile(new URL('../src/approval.html', import.meta.url), 'utf8');
  const http = await startMcp({ bridge, token, port: 0, approvalHtml });
  const client = new Client({ name: 'browser-approval-integration', version: '1.0.0' });
  t.after(async () => { await client.close(); await new Promise(resolve => http.close(resolve)); });
  const endpoint = new URL('http://127.0.0.1:' + http.address().port + '/mcp');
  await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { 'x-codex-bridge-token': token } } }));
  const { tools } = await client.listTools();
  const card = tools.find(tool => tool.name === 'codex_approval_card');
  const detail = tools.find(tool => tool.name === 'codex_approval_detail');
  const submit = tools.find(tool => tool.name === 'codex_approval_submit');
  assert.equal(card.annotations.readOnlyHint, true);
  assert.equal(submit.annotations.readOnlyHint, false);
  assert.equal(card._meta.ui.resourceUri, 'ui://codex-bridge/approval.html');
  assert.deepEqual(detail._meta.ui, { visibility: ['app'] });
  assert.equal(detail.annotations.readOnlyHint, true);
  assert.deepEqual(submit._meta.ui.visibility, ['app']);
  assert.equal(submit.annotations.idempotentHint, false);
  assert.ok((await client.listResources()).resources.some(item => item.uri === card._meta.ui.resourceUri));
  const resource = await client.readResource({ uri: card._meta.ui.resourceUri });
  assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app');
  const html = resource.contents[0].text;
  for (const pattern of [/codex_approval_submit/, /codex_approval_detail/, /event\.isTrusted/, /formContent/, /open-url/, /target="_blank" rel="noopener noreferrer"/,
    /id="decline"/, /id="cancel"/, /browser-approval\/v3/, /previewDigest/, /完整补丁/, /请求的权限/]) assert.match(html, pattern);
  assert.doesNotMatch(html, /innerHTML|window\.open|openai\/userVerification/);
  assert.equal((await client.callTool({ name: card.name, arguments: scope })).structuredContent.fields, undefined);
  assert.equal((await client.callTool({ name: detail.name, arguments: scope })).isError, true);
  const privatePreview = await client.callTool({ name: detail.name, arguments: { ...scope, proof: '0'.repeat(64) } });
  assert.deepEqual(privatePreview.content, []);
  assert.equal(privatePreview.structuredContent, undefined);
  assert.deepEqual(privatePreview._meta.approvalCard.fields, []);
  // Compile the advertised input schema, then exercise the SDK server's input validator too.
  const schema = { ...submit.inputSchema };
  delete schema.$schema; // These keywords are also compatible with Ajv's default draft.
  const validate = new Ajv({ strict: false }).compile(schema);
  const args = { ...scope, decision: 'accept', previewDigest: '1'.repeat(64), proof: '0'.repeat(64) };
  for (const rejected of [scope, { ...args, decision: undefined }, { ...args, decision: 'acceptForSession' },
    { ...args, previewDigest: undefined }, { ...args, content: [] }, { ...args, content: true },
    { ...args, pairingCode: 'unexpected' }, { ...args, permissions: {} }]) {
    assert.equal(validate(rejected), false);
    assert.equal((await client.callTool({ name: submit.name, arguments: rejected })).isError, true);
  }
  assert.deepEqual(seen, []);
  const accepted = [args, { ...args, content: {} }, { ...args, decision: 'cancel', content: null }];
  for (const input of accepted) {
    assert.equal(validate(input), true);
    await client.callTool({ name: submit.name, arguments: input });
  }
  assert.deepEqual(seen, accepted);
});

async function approvalHost(t, origin) {
  const html = await readFile(new URL('../src/approval.html', import.meta.url), 'utf8');
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  const sent = [];
  const outgoing = new EventEmitter();
  const parent = { postMessage(message, target) {
    sent.push({ message, target });
    outgoing.emit('message', sent.at(-1));
  } };
  const node = (markup = '') => ({
    hidden: markup.includes(' hidden'), disabled: markup.includes(' disabled'),
    append() {}, replaceChildren() {}, removeAttribute() {}, focus() {}, handlers: new Map(),
    addEventListener(type, handler) { this.handlers.set(type, handler); }
  });
  const nodes = new Map([...html.matchAll(/<[a-z][^>]*\bid="([^"]+)"[^>]*>/g)].map(([markup, id]) => [id, node(markup)]));
  let receive;
  const window = { parent, crypto: webcrypto, addEventListener(type, handler) {
    assert.equal(type, 'message');
    receive = handler;
  } };
  const timers = new Map();
  t.after(() => { for (const timer of timers.keys()) clearTimeout(timer); });
  runInNewContext(script, {
    window, crypto: webcrypto, TextEncoder, document: { getElementById: id => nodes.get(id), createElement: () => node() },
    setTimeout(handler, ms) {
      const timer = setTimeout(() => { timers.delete(timer); handler(); }, ms);
      timers.set(timer, { handler, ms });
      return timer;
    },
    clearTimeout(timer) { clearTimeout(timer); timers.delete(timer); }
  });
  return {
    sent, nodes, next: async () => (await once(outgoing, 'message'))[0],
    expireTimer(ms) {
      const matching = [...timers].filter(([, pending]) => pending.ms === ms);
      assert.equal(matching.length, 1, 'expected one timer for ' + ms + ' ms');
      const [[timer, { handler }]] = matching;
      clearTimeout(timer);
      timers.delete(timer);
      handler();
    },
    receive(data, { source = parent, from = origin } = {}) {
      receive({ source, origin: from, data: { jsonrpc: '2.0', ...data } });
    },
    click(id, isTrusted = true) {
      const element = nodes.get(id);
      return element.handlers.get('click')({ isTrusted, currentTarget: element });
    }
  };
}

const uiScope = { epoch: 'fixture', threadId: 'thread', requestHandle: 'request' };
const uiInit = { protocolVersion: '2026-01-26', hostInfo: { name: 'fixture-host', version: '1' }, hostCapabilities: {}, hostContext: {} };
const uiSummary = { method: 'ui/notifications/tool-result', params: { structuredContent: { ...uiScope, state: 'ready' } } };
const uiTick = () => new Promise(resolve => setImmediate(resolve));

function uiDetailResult(approvalCard) {
  return { content: [], _meta: { approvalCard } };
}

function uiReadyDetail() {
  const view = { state: 'ready', kind: 'elicitation', mode: 'form', serverName: 'fixture', fields: [],
    decisions: ['accept', 'decline'], expiresAt: Date.now() + 60000 };
  const previewVersion = '1'.repeat(64);
  const previewDigest = createHash('sha256').update(canonicalJson([previewVersion, view])).digest('hex');
  return uiDetailResult({ ...uiScope, ...view, previewVersion, previewDigest });
}

async function startUiDetail(t) {
  const host = await approvalHost(t, 'https://fixture.invalid');
  host.receive({ id: host.sent[0].message.id, result: uiInit });
  await uiTick();
  host.receive(uiSummary);
  await uiTick();
  const { nodes } = host;
  assert.match(nodes.get('status').textContent, /请输入当前 Bridge 窗口显示的配对码/);
  assert.equal(nodes.get('pair').hidden, false);
  assert.equal(nodes.get('refresh').hidden, true);
  nodes.get('code').value = '1'.repeat(48);
  const next = host.next();
  const done = host.click('unlock');
  const { message } = await next;
  assert.equal(message.params.name, 'codex_approval_detail');
  return { host, id: message.id, done };
}

const uiToolNames = host => host.sent.filter(({ message }) => message.method === 'tools/call').map(({ message }) => message.params.name);

function assertUiActionsDisabled(host) {
  for (const id of ['accept', 'decline', 'cancel']) {
    assert.equal(host.nodes.get(id).disabled, true);
    host.click(id);
  }
}

async function refreshUiDetail(host, result) {
  const next = host.next();
  const done = host.click('refresh');
  const { message } = await next;
  assert.equal(message.params.name, 'codex_approval_detail');
  assert.equal(host.nodes.get('refresh').disabled, true);
  host.receive({ id: message.id, result });
  await done;
}

test('approval UI ignores premature tool results and rejects invalid host initialization', async t => {
  for (const result of [{ ...uiInit, protocolVersion: '2025-01-01' }, { ...uiInit, hostCapabilities: [] }]) {
    const host = await approvalHost(t, 'https://fixture.invalid');
    assert.equal(host.sent[0].message.method, 'ui/initialize');
    host.receive(uiSummary);
    await uiTick();
    assert.equal(host.nodes.get('pair').hidden, true);
    host.receive({ id: host.sent[0].message.id, result });
    host.receive(uiSummary);
    await uiTick();
    assert.equal(host.sent.length, 1);
    assert.equal(host.nodes.get('pair').hidden, true);
    assert.match(host.nodes.get('status').textContent, /未建立审批界面连接/);
  }
});

test('approval UI pins the parent and origin and signs a fixture form on named and opaque origins', { timeout: 5000 }, async t => {
  for (const origin of ['https://fixture.invalid', 'null']) {
    const host = await approvalHost(t, origin);
    const targetOrigin = origin === 'null' ? '*' : origin;
    const id = host.sent[0].message.id;
    const auth = createBrowserApproval();
    host.receive({ id, result: uiInit }, { source: {} });
    await uiTick();
    assert.equal(host.sent.length, 1);
    host.receive({ id, result: uiInit });
    await uiTick();
    assert.equal(host.sent[1].message.method, 'ui/notifications/initialized');
    assert.equal(host.sent[1].target, targetOrigin);
    host.receive(uiSummary, { from: 'https://different.invalid' });
    host.receive(uiSummary, { source: {} });
    await uiTick();
    assert.equal(host.nodes.get('pair').hidden, true);
    host.receive(uiSummary);
    await uiTick();
    assert.equal(host.nodes.get('pair').hidden, false);
    host.nodes.get('code').value = auth.pairingCode;
    const detailNext = host.next();
    const unlocked = host.click('unlock');
    const detail = await detailNext;
    assert.equal(detail.target, targetOrigin);
    const { proof, ...scope } = detail.message.params.arguments;
    assert.equal(detail.message.params.name, 'codex_approval_detail');
    assert.equal(auth.verify({ action: 'detail', ...scope }, proof), true);
    const result = uiReadyDetail();
    host.receive({ id: detail.message.id, result }, { from: 'https://different.invalid' });
    await uiTick();
    assert.equal(host.nodes.get('request').hidden, true);
    host.receive({ id: detail.message.id, result });
    await unlocked;
    assert.equal(host.nodes.get('request').hidden, false);
    assert.equal(host.nodes.get('accept').disabled, false);
    assert.equal(host.nodes.get('decline').disabled, false);
    host.click('accept', false);
    assert.equal(host.sent.length, 3);
    const submitNext = host.next();
    host.click('accept');
    const submit = await submitNext;
    assert.equal(submit.target, targetOrigin);
    assert.equal(submit.message.params.name, 'codex_approval_submit');
    const { proof: submitProof, ...decision } = submit.message.params.arguments;
    assert.equal(decision.decision, 'accept');
    assert.equal(JSON.stringify(decision.content), '{}');
    assert.equal(auth.verify({ action: 'submit', ...decision }, submitProof), true);
    host.receive({ id: submit.message.id, result: { structuredContent: { state: 'forwarded', decision: 'accept' } } });
    await uiTick();
    assert.match(host.nodes.get('status').textContent, /回复已转发给 Codex/);
    host.receive({ id: 'teardown', method: 'ui/resource-teardown' });
    assert.equal(host.sent.at(-1).target, targetOrigin);
  }
});

for (const [name, result] of [
  ['tool isError', { ...uiDetailResult({ state: 'unknown' }), isError: true }],
  ['missing private metadata', { content: [], structuredContent: { state: 'ready' } }],
  ['empty response', undefined],
  ['malformed metadata', { content: [], _meta: { approvalCard: [] } }],
  ['incomplete ready preview', uiDetailResult({ state: 'ready' })]
]) {
  test('approval UI reports detail unavailable for ' + name, { timeout: 5000 }, async t => {
    const { host, id, done } = await startUiDetail(t);
    host.receive({ id, result });
    await done;
    const { nodes } = host;
    assert.match(nodes.get('status').textContent, /未加载审批详情，本次尚未提交批准或拒绝。检查 ChatGPT 连接后重新查询/);
    assert.doesNotMatch(nodes.get('status').textContent, /提交结果未知/);
    assert.equal(nodes.get('request').hidden, true);
    assert.equal(nodes.get('refresh').hidden, false);
    assertUiActionsDisabled(host);
    assert.deepEqual(uiToolNames(host), ['codex_approval_detail']);
  });
}

test('approval UI times out the detail host call at 25 seconds and a read-only refresh can load it', { timeout: 5000 }, async t => {
  const { host, id, done } = await startUiDetail(t);
  host.expireTimer(25000);
  await done;
  const { nodes } = host;
  assert.match(nodes.get('status').textContent, /未加载审批详情，本次尚未提交批准或拒绝/);
  assert.doesNotMatch(nodes.get('status').textContent, /提交结果未知/);
  assert.equal(nodes.get('request').hidden, true);
  assertUiActionsDisabled(host);
  host.receive({ id, result: uiReadyDetail() });
  await uiTick();
  assert.equal(nodes.get('request').hidden, true);
  await refreshUiDetail(host, uiReadyDetail());
  assert.match(nodes.get('status').textContent, /等待确认/);
  assert.equal(nodes.get('request').hidden, false);
  assert.equal(nodes.get('accept').disabled, false);
  assert.equal(nodes.get('decline').disabled, false);
  assert.equal(nodes.get('refresh').disabled, false);
  assert.deepEqual(uiToolNames(host), ['codex_approval_detail', 'codex_approval_detail']);
});

test('approval UI keeps pairing open when the detail proof is invalid', { timeout: 5000 }, async t => {
  const { host, id, done } = await startUiDetail(t);
  host.receive({ id, result: uiDetailResult({ state: 'error', error: { code: 'invalidProof' } }) });
  await done;
  const { nodes } = host;
  assert.match(nodes.get('status').textContent, /配对码无效/);
  assert.equal(nodes.get('pair').hidden, false);
  assert.equal(nodes.get('unlock').disabled, false);
  assert.equal(nodes.get('code').value, '');
  assert.equal(nodes.get('refresh').hidden, true);
  assert.equal(nodes.get('request').hidden, true);
  assertUiActionsDisabled(host);
  assert.deepEqual(uiToolNames(host), ['codex_approval_detail']);
});

for (const [response, status] of [
  [{ state: 'stale', reason: 'expired' }, /已过期/],
  [{ state: 'stale' }, /已失效/],
  [{ state: 'alreadyResponded', decision: 'decline' }, /已处理（已拒绝）/],
  [{ state: 'forwarded' }, /已处理/]
]) {
  test('approval UI displays terminal detail ' + (response.reason ?? response.state), { timeout: 5000 }, async t => {
    const { host, id, done } = await startUiDetail(t);
    host.receive({ id, result: uiDetailResult(response) });
    await done;
    const { nodes } = host;
    assert.match(nodes.get('status').textContent, status);
    assert.equal(nodes.get('pair').hidden, true);
    assert.equal(nodes.get('refresh').hidden, true);
    assert.equal(nodes.get('request').hidden, true);
    assertUiActionsDisabled(host);
    assert.deepEqual(uiToolNames(host), ['codex_approval_detail']);
  });
}

test('approval UI keeps explicit Bridge unknown read-only even if a refresh returns active detail', { timeout: 5000 }, async t => {
  const { host, id, done } = await startUiDetail(t);
  host.receive({ id, result: uiDetailResult({ state: 'unknown' }) });
  await done;
  assert.match(host.nodes.get('status').textContent, /提交结果未知/);
  await refreshUiDetail(host, uiReadyDetail());
  assert.match(host.nodes.get('status').textContent, /禁止重复提交/);
  assert.equal(host.nodes.get('request').hidden, false);
  assertUiActionsDisabled(host);
  assert.deepEqual(uiToolNames(host), ['codex_approval_detail', 'codex_approval_detail']);
});

test('approval UI never repeats a timed-out submit and refresh can confirm its history', { timeout: 5000 }, async t => {
  const { host, id, done } = await startUiDetail(t);
  host.receive({ id, result: uiReadyDetail() });
  await done;
  const next = host.next();
  host.click('decline');
  const { message } = await next;
  assert.equal(message.params.name, 'codex_approval_submit');
  assert.equal(message.params.arguments.decision, 'decline');
  assert.equal(host.nodes.get('refresh').hidden, true);
  host.expireTimer(25000);
  await uiTick();
  const { nodes } = host;
  assert.match(nodes.get('status').textContent, /提交结果未知。未确认是否写入，禁止重复提交/);
  assert.equal(nodes.get('refresh').hidden, false);
  assertUiActionsDisabled(host);
  await refreshUiDetail(host, uiReadyDetail());
  assert.equal(nodes.get('request').hidden, false);
  assert.match(nodes.get('status').textContent, /禁止重复提交/);
  assertUiActionsDisabled(host);
  await refreshUiDetail(host, { isError: true, content: [] });
  assert.match(nodes.get('status').textContent, /未能查询提交状态。未确认是否写入，禁止重复提交/);
  assertUiActionsDisabled(host);
  await refreshUiDetail(host, uiDetailResult({ state: 'alreadyResponded', decision: 'decline' }));
  assert.match(nodes.get('status').textContent, /已处理（已拒绝）/);
  assert.equal(nodes.get('refresh').hidden, true);
  assertUiActionsDisabled(host);
  assert.deepEqual(uiToolNames(host), ['codex_approval_detail', 'codex_approval_submit',
    'codex_approval_detail', 'codex_approval_detail', 'codex_approval_detail']);
});

test('actual Ajv compiles generated-style schemas and checks native request and response', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-ajv-')); t.after(() => rm(root, { recursive: true, force: true })); await mkdir(join(root, 'v2'));
  const put = (name, data) => writeFile(join(root, name), JSON.stringify(data));
  const p = { type: 'object', additionalProperties: false, required: ['threadId'], properties: { threadId: { type: 'string' }, includeTurns: { type: 'boolean' } } };
  const variant = (method, params) => ({ type: 'object', properties: { method: { enum: [method] }, params } });
  const reviewerParams = enumValues => ({ type: 'object', properties: {
    approvalsReviewer: { anyOf: [{ enum: enumValues }, { type: 'null' }] }
  } });
  await put('ClientRequest.json', { definitions: { Read: p, Reviewer: { enum: ['user', 'auto_review'] } }, oneOf: [
    variant('thread/read', { $ref: '#/definitions/Read' }),
    variant('thread/start', { type: 'object', properties: { approvalsReviewer: { $ref: '#/definitions/Reviewer' } } }),
    variant('turn/start', reviewerParams(['user', 'guardian_subagent']))
  ] });
  await put('ServerRequest.json', { oneOf: [] }); await put('ServerNotification.json', { oneOf: [] });
  await put('v2/ThreadReadResponse.json', { type: 'object', required: ['thread'], properties: { thread: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } } });
  await put('v2/ThreadStartResponse.json', { type: 'object' });
  await put('v2/TurnStartResponse.json', { type: 'object' });
  const schema = await loadProtocol(root);
  assert.equal(schema.supportsOpenaiFormElicitation, false);
  assert.equal(schema.params('thread/read', { threadId: 'x', includeTurns: false }), true);
  assert.equal(schema.params('thread/read', { threadId: 1 }), false);
  assert.equal(schema.params('thread/read', { threadId: 'x', injected: true }), false);
  assert.equal(schema.result('thread/read', { thread: { id: 'x' } }), true);
  assert.equal(schema.result('thread/read', { thread: { id: 1 } }), false);
  assert.equal(schema.supportsApprovalsReviewer('thread/start', 'auto_review'), true);
  assert.equal(schema.supportsApprovalsReviewer('turn/start', 'auto_review'), false);
  assert.equal(schema.supportsApprovalsReviewer('thread/read', 'auto_review'), false);
});
