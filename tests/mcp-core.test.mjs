import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startMcp } from '../src/mcp.mjs';
import { loadProtocol } from '../src/protocol.mjs';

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
    browserApprovalCard: async args => ({ ...args, state: 'ready', params: { command: 'echo test' } }),
    browserApprove: async args => { seen.push(args); return { state: 'error' }; }
  };
  const token = randomBytes(32).toString('base64url');
  const http = await startMcp({ bridge, token, port: 0 });
  const client = new Client({ name: 'browser-approval-integration', version: '1.0.0' });
  t.after(async () => { await client.close(); await new Promise(resolve => http.close(resolve)); });
  const endpoint = new URL('http://127.0.0.1:' + http.address().port + '/mcp');
  await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { 'x-codex-bridge-token': token } } }));
  const { tools } = await client.listTools();
  const card = tools.find(tool => tool.name === 'codex_approval_card');
  const submit = tools.find(tool => tool.name === 'codex_approval_submit');
  assert.equal(card.annotations.readOnlyHint, true);
  assert.equal(submit.annotations.readOnlyHint, false);
  assert.deepEqual(submit._meta.ui.visibility, ['app']);
  const resource = await client.readResource({ uri: card._meta.ui.resourceUri });
  assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(resource.contents[0].text, /codex_approval_submit/);
  assert.match(resource.contents[0].text, /event\.isTrusted/);
  assert.equal((await client.callTool({ name: card.name, arguments: scope })).structuredContent.params.command, 'echo test');
  assert.equal((await client.callTool({ name: submit.name, arguments: scope })).isError, true);
  assert.deepEqual(seen, []);
  const args = { ...scope, proof: '0'.repeat(64) };
  await client.callTool({ name: submit.name, arguments: args });
  assert.deepEqual(seen, [args]);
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
  assert.equal(schema.params('thread/read', { threadId: 'x', includeTurns: false }), true);
  assert.equal(schema.params('thread/read', { threadId: 1 }), false);
  assert.equal(schema.params('thread/read', { threadId: 'x', injected: true }), false);
  assert.equal(schema.result('thread/read', { thread: { id: 'x' } }), true);
  assert.equal(schema.result('thread/read', { thread: { id: 1 } }), false);
  assert.equal(schema.supportsApprovalsReviewer('thread/start', 'auto_review'), true);
  assert.equal(schema.supportsApprovalsReviewer('turn/start', 'auto_review'), false);
  assert.equal(schema.supportsApprovalsReviewer('thread/read', 'auto_review'), false);
});
