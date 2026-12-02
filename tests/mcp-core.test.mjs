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
import { readDeployment } from '../src/deployment.mjs';
import { progressContinuations, readProgress } from '../src/progress.mjs';
import { loadProtocol } from '../src/protocol.mjs';
import { canonicalJson, createBrowserApproval } from '../src/browser-approval.mjs';
import Ajv from 'ajv';
import pkg from '../package.json' with { type: 'json' };

test('progress and approval cards fill their iframe and wrap long content at narrow widths', async () => {
  for (const name of ['progress', 'approval']) {
    const html = await readFile(new URL('../src/' + name + '.html', import.meta.url), 'utf8');
    const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
    assert.match(css, /\*\s*\{\s*box-sizing:\s*border-box/);
    assert.match(css, /html, body, main\s*\{\s*width:\s*100%;\s*max-width:\s*100%/);
    assert.match(css, /body\s*\{[^}]*margin:\s*0;[^}]*padding:\s*0;[^}]*overflow-wrap:\s*anywhere/);
    assert.doesNotMatch(css, /main\s*\{[^}]*(?:max-width:\s*\d+px|margin-inline:\s*auto)/);
    assert.match(css, /@media\s*\(max-width:\s*420px\)\s*\{\s*main\s*\{\s*padding:\s*14px;[^}]*\}\s*\.card-header\s*\{\s*flex-wrap:\s*wrap/);
    assert.match(css, name === 'approval' ? /\.codebox pre\s*\{[^}]*white-space:\s*pre-wrap;[^}]*overflow-wrap:\s*anywhere/
      : /#result\s*\{[^}]*white-space:\s*pre-wrap/);
  }
});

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
  const progressHtml = await readFile(new URL('../src/progress.html', import.meta.url), 'utf8');
  const http = await startMcp({ bridge, token, port: 0, approvalHtml, progressHtml });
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
  assert.equal((await client.readResource({ uri: 'ui://codex-bridge/progress.html' })).contents[0].text, progressHtml);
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

test('MCP progress resource opens and refreshes only through read-only tools', async t => {
  const token = randomBytes(32).toString('base64url');
  const seen = [];
  const bridge = { progress: args => { seen.push(args); return { state: 'ready', scope: args, status: 'inProgress' }; } };
  const progressHtml = await readFile(new URL('../src/progress.html', import.meta.url), 'utf8');
  const http = await startMcp({ bridge, token, port: 0, progressHtml });
  const client = new Client({ name: 'progress-integration', version: '1.0.0' });
  t.after(async () => { await client.close(); await new Promise(resolve => http.close(resolve)); });
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + http.address().port + '/mcp'), {
    requestInit: { headers: { 'x-codex-bridge-token': token } }
  }));
  const { tools } = await client.listTools();
  const card = tools.find(tool => tool.name === 'codex_progress_card');
  const refresh = tools.find(tool => tool.name === 'codex_progress_read');
  assert.equal(card?._meta.ui.resourceUri, 'ui://codex-bridge/progress.html');
  assert.deepEqual(refresh._meta.ui, { visibility: ['app'] });
  for (const tool of [card, refresh]) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
  }
  const resource = await client.readResource({ uri: card._meta.ui.resourceUri });
  assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.equal(resource.contents[0].text, progressHtml);
  assert.doesNotMatch(resource.contents[0].text, /\bfetch\s*\(|\b(?:WebSocket|XMLHttpRequest|innerHTML|localStorage|indexedDB|codex_approval_submit)\b/);
  const scope = { epoch: 'fixture', threadId: 'thread', turnId: 'turn' };
  for (const args of [{ epoch: scope.epoch, threadId: scope.threadId }, { ...scope, cursor: 'unexpected' }, { ...scope, method: 'turn/start' }]) {
    assert.equal((await client.callTool({ name: card.name, arguments: args })).isError, true);
  }
  assert.deepEqual((await client.callTool({ name: card.name, arguments: scope })).structuredContent.scope, scope);
  await client.callTool({ name: refresh.name, arguments: { ...scope, cursor: 'fixture-cursor' } });
  for (const args of [{ ...scope, rpcId: 'unsolicited' }, { ...scope, continuation: 'x'.repeat(16385) }]) {
    assert.equal((await client.callTool({ name: refresh.name, arguments: args })).isError, true);
  }
  assert.deepEqual(seen, [scope, { ...scope, cursor: 'fixture-cursor' }]);
  assert.equal(tools.some(t => t.name === 'codex_approval_card'), false);
});

test('deployment fingerprint includes the progress resource and its runtime code', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-progress-deployment-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'src'));
  const resource = join(dir, 'src', 'progress.html'), runtime = join(dir, 'src', 'progress.mjs');
  await writeFile(resource, '<title>First snapshot</title>');
  await writeFile(runtime, 'export const fixture = 1;');
  const first = await readDeployment(dir);
  await writeFile(resource, '<title>Next snapshot</title>');
  const second = await readDeployment(dir);
  assert.notEqual(first.build.sha256, second.build.sha256);
  assert.equal(first.progressHtml, '<title>First snapshot</title>');
  assert.equal(second.progressHtml, '<title>Next snapshot</title>');
  await writeFile(runtime, 'export const fixture = 2;');
  assert.notEqual((await readDeployment(dir)).build.sha256, second.build.sha256);
});

async function approvalHost(t, origin, { language = 'zh-CN', resource = 'approval' } = {}) {
  const html = await readFile(new URL('../src/' + resource + '.html', import.meta.url), 'utf8');
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  const sent = [];
  const outgoing = new EventEmitter();
  const parent = { postMessage(message, target) {
    sent.push({ message, target });
    outgoing.emit('message', sent.at(-1));
  } };
  const node = (tag, markup = '') => ({
    tag, children: [], attributes: new Map(), handlers: new Map(),
    hidden: markup.includes(' hidden'), disabled: markup.includes(' disabled'),
    dataset: { i18n: markup.match(/\bdata-i18n="([^"]+)"/)?.[1], i18nAria: markup.match(/\bdata-i18n-aria="([^"]+)"/)?.[1] },
    get textContent() { return this.children.length ? this.children.map(child => child.textContent).join('') : this.text ?? ''; },
    set textContent(text) { this.text = text; this.children = []; },
    append(...children) {
      for (const child of children) {
        if (child.parentNode) child.parentNode.children = child.parentNode.children.filter(node => node !== child);
        this.children.push(child);
        child.parentNode = this;
      }
    },
    replaceChildren(...children) { this.text = ''; this.children = [...children]; },
    setAttribute(name, value) { this.attributes.set(name, value); },
    removeAttribute(name) { this.attributes.delete(name); if (name === 'href') delete this.href; },
    focus() {},
    addEventListener(type, handler) { this.handlers.set(type, handler); }
  });
  const markupNodes = [...html.matchAll(/<([a-z][a-z0-9]*)\b[^>]*>/g)].map(([markup, tag]) => [markup, node(tag, markup)]);
  const nodes = new Map(markupNodes.flatMap(([markup, item]) => {
    const id = markup.match(/\bid="([^"]+)"/)?.[1];
    return id ? [[id, item]] : [];
  }));
  const document = { documentElement: node('html'), getElementById: id => nodes.get(id), createElement: tag => node(tag),
    createElementNS: (_, tag) => node(tag),
    querySelectorAll: selector => markupNodes.map(([, item]) => item).filter(item =>
      selector === '[data-i18n]' ? item.dataset.i18n : item.dataset.i18nAria) };
  const listeners = new Map();
  const window = { parent, crypto: webcrypto, addEventListener(type, handler) {
    listeners.set(type, handler);
  }, removeEventListener(type, handler) {
    if (listeners.get(type) === handler) listeners.delete(type);
  } };
  const timers = new Map();
  t.after(() => { for (const timer of timers.keys()) clearTimeout(timer); });
  runInNewContext(script, {
    window, crypto: webcrypto, TextEncoder, URL, document, navigator: { language },
    setTimeout(handler, ms) {
      const timer = setTimeout(() => { timers.delete(timer); handler(); }, ms);
      timers.set(timer, { handler, ms });
      return timer;
    },
    clearTimeout(timer) { clearTimeout(timer); timers.delete(timer); }
  });
  return {
    sent, nodes, document, next: async () => (await once(outgoing, 'message'))[0],
    get waiterCount() { return timers.size; },
    hide() { listeners.get('pagehide')?.(); },
    expireTimer(ms) {
      const matching = [...timers].filter(([, pending]) => pending.ms === ms);
      assert.equal(matching.length, 1, 'expected one timer for ' + ms + ' ms');
      const [[timer, { handler }]] = matching;
      clearTimeout(timer);
      timers.delete(timer);
      handler();
    },
    receive(data, { source = parent, from = origin } = {}) {
      listeners.get('message')?.({ source, origin: from, data: { jsonrpc: '2.0', ...data } });
    },
    selectLanguage(locale) {
      const picker = nodes.get('language');
      picker.value = locale;
      picker.handlers.get('change')();
    },
    click(id, isTrusted = true) {
      const element = nodes.get(id);
      return element.handlers.get('click')({ isTrusted, currentTarget: element, preventDefault() {} });
    }
  };
}

const uiScope = { epoch: 'fixture', threadId: 'thread', requestHandle: 'request' };
const uiInit = { protocolVersion: '2026-01-26', hostInfo: { name: 'fixture-host', version: '1' }, hostCapabilities: {}, hostContext: {} };
const uiSummary = { method: 'ui/notifications/tool-result', params: { structuredContent: { ...uiScope, state: 'ready' } } };
const uiTick = () => new Promise(resolve => setImmediate(resolve));

const progressScope = { epoch: 'fixture', threadId: 'thread', turnId: 'turn' };
const progressResult = (overrides = {}) => ({ structuredContent: { state: 'ready', scope: progressScope, status: 'inProgress',
  pendingApprovals: 1, cursor: 'first-cursor', events: [], notices: [], ...overrides } });
const progressNotification = result => ({ method: 'ui/notifications/tool-result', params: result });

async function openProgress(t, origin = 'https://fixture.invalid', initial = progressResult()) {
  const host = await approvalHost(t, origin, { language: 'en', resource: 'progress' });
  const init = host.sent[0].message;
  assert.equal(init.method, 'ui/initialize');
  host.receive(progressNotification(progressResult()));
  assert.equal(host.nodes.get('view').hidden, true);
  host.receive({ id: init.id, result: uiInit }, { source: {} });
  assert.equal(host.sent.length, 1);
  host.receive({ id: init.id, result: { ...uiInit, hostContext: { locale: 'zh-CN' } } });
  await uiTick();
  assert.equal(host.sent[1].message.method, 'ui/notifications/initialized');
  assert.equal(host.document.documentElement.lang, 'zh-CN');
  host.receive({ method: 'ui/notifications/tool-input', params: { arguments: progressScope } });
  host.receive(progressNotification(progressResult()), { from: 'https://other.invalid' });
  assert.equal(host.nodes.get('refresh').disabled, true);
  host.receive(progressNotification(initial));
  assert.equal(host.nodes.get('refresh').disabled, false);
  return host;
}

test('F01-R01 progress UI follows the actual unverified cursor from open or an existing binding', async t => {
  for (const alreadyBound of [false, true]) {
    const codec = progressContinuations();
    let dispatched = 0;
    const reads = {
      receive: ({ cursor }) => cursor === 'C1' ? {
        nextCursor: 'C2', pendingRequests: [], messages: [{ sequence: 17, message: {
          method: 'turn/completed', params: { threadId: progressScope.threadId, turn: { id: progressScope.turnId, status: 'completed' } }
        } }]
      } : { nextCursor: 'C1', pendingRequests: [], hasMore: true, messages: Array.from({ length: 16 }, (_, i) => ({
        sequence: i + 1, message: { method: 'item/completed', params: { threadId: progressScope.threadId, turnId: 'other',
          item: { type: 'commandExecution', status: 'completed' } } }
      })) },
      active: () => false,
      supports: () => true,
      query(method) {
        if (method === 'thread/turns/list') { dispatched++; return { state: 'pending', rpcId: 'history-A' }; }
        return { state: 'ok', result: { data: [] } };
      },
      resume(history) {
        assert.equal(history.rpcId, 'history-A');
        return { state: 'ok', result: { data: [] } };
      },
      seal: (cursor, history) => codec.seal(progressScope, cursor, history)
    };
    const read = ({ cursor, continuation }) => readProgress(progressScope, cursor, reads,
      continuation && codec.open(continuation, progressScope, cursor));
    const initial = await read({});
    assert.equal(initial.state, 'unverified');
    const host = await openProgress(t, undefined, alreadyBound ? progressResult({ cursor: 'C0' }) : { structuredContent: initial });
    const refresh = async () => {
      const done = host.click('refresh');
      const { message } = host.sent.at(-1);
      assert.equal(message.params.name, 'codex_progress_read');
      const data = await read(message.params.arguments);
      host.receive({ id: message.id, result: { structuredContent: data } });
      await done;
      return message.params.arguments.cursor;
    };
    if (alreadyBound) assert.equal(await refresh(), 'C0');
    assert.equal(host.nodes.get('status').textContent, '状态未知');
    assert.equal(host.nodes.get('events').children.length, 0);
    assert.equal(await refresh(), 'C1');
    assert.equal(host.nodes.get('status').textContent, '已完成');
    assert.equal(dispatched, alreadyBound ? 2 : 1);
    host.hide();
  }
});

test('progress UI binds once, refreshes with its own cursor, and renders safe bilingual native results', async t => {
  for (const origin of ['https://fixture.invalid', 'null']) {
    const host = await openProgress(t, origin);
    assert.equal(host.nodes.get('status').textContent, '执行中');
    assert.equal(host.nodes.get('elapsed').textContent, '不可用');
    assert.equal(host.nodes.get('elapsedRow').hidden, true);
    assert.equal(host.nodes.get('planSection').hidden, true);
    host.receive(progressNotification(progressResult({ scope: { ...progressScope, turnId: 'other' }, status: 'failed' })));
    await host.click('refresh', false);
    assert.equal(host.sent.length, 2);
    const refreshing = host.click('refresh');
    await host.click('refresh');
    assert.equal(host.sent.length, 3);
    const { message, target } = host.sent.at(-1);
    assert.equal(target, origin === 'null' ? '*' : origin);
    assert.deepEqual(JSON.parse(JSON.stringify(message.params)), {
      name: 'codex_progress_read', arguments: { ...progressScope, cursor: 'first-cursor' }
    });
    host.receive({ id: message.id + 1, result: progressResult({ status: 'failed' }) });
    host.receive({ id: message.id, result: progressResult({ status: 'failed' }) }, { from: 'https://other.invalid' });
    const literal = '<img src=x onerror=alert(1)>';
    host.receive({ id: message.id, result: progressResult({ status: 'completed', durationMs: 4300, pendingApprovals: 0,
      plan: [{ step: '<b>Plan</b>', status: 'completed' }], result: { text: literal, truncated: true },
      events: [{ sequence: 8, kind: 'commandExecution', phase: 'finished', command: 'private command' }],
      notices: ['gap', 'threadFault', 'historyMore'], cursor: 'next-cursor' }) });
    await refreshing;
    host.receive({ id: message.id, result: progressResult({ status: 'failed' }) });
    assert.equal(host.nodes.get('status').textContent, '已完成');
    assert.equal(host.nodes.get('result').textContent, literal);
    assert.equal(host.nodes.get('result').children.length, 0);
    assert.equal(host.nodes.get('plan').children[0].textContent, '<b>Plan</b> · 已完成');
    assert.equal(host.nodes.get('planSection').parentNode, host.nodes.get('terminalPlan'));
    assert.equal(host.nodes.get('activitySection').hidden, true);
    assert.doesNotMatch(host.nodes.get('events').children[0].textContent, /private command/);
    assert.match(host.nodes.get('notices').children.map(n => n.textContent).join(' '), /缺口.*不确定.*截取/);
    assert.match(host.nodes.get('alerts').textContent, /缺口.*不确定/);
    assert.match(host.nodes.get('noReplay').textContent, /不要重复派发/);
    host.selectLanguage('en');
    assert.equal(host.document.documentElement.lang, 'en');
    assert.equal(host.nodes.get('status').textContent, 'Completed');
    assert.equal(host.nodes.get('elapsed').textContent, '4.3 s');
    assert.equal(host.nodes.get('turnId').textContent, progressScope.turnId);
    const next = host.click('refresh');
    assert.equal(host.sent.at(-1).message.params.arguments.cursor, 'next-cursor');
    host.receive({ id: host.sent.at(-1).message.id, result: progressResult({ cursor: 'later-cursor' }) });
    await next;
    assert.equal(host.nodes.get('status').textContent, 'Completed');
    assert.match(host.nodes.get('notices').children[0].textContent, /gap/);
    host.hide();
  }
});

test('progress UI clears waiters on timeout and teardown, and rejects cross-scope or stale replies', async t => {
  const host = await openProgress(t);
  const expired = host.click('refresh');
  const first = host.sent.at(-1).message.id;
  host.expireTimer(25000);
  await expired;
  assert.equal(host.nodes.get('refresh').disabled, false);
  assert.match(host.nodes.get('notices').children[0].textContent, /超时/);
  const cross = host.click('refresh');
  const second = host.sent.at(-1).message.id;
  host.receive({ id: first, result: progressResult({ status: 'completed' }) });
  host.receive({ id: second, result: progressResult({ scope: { ...progressScope, threadId: 'different' }, cursor: 'bad' }) });
  await cross;
  assert.equal(host.nodes.get('threadId').textContent, progressScope.threadId);
  assert.equal(host.nodes.get('resultSection').hidden, true);
  const stale = host.click('refresh');
  assert.equal(host.sent.at(-1).message.params.arguments.cursor, 'first-cursor');
  host.receive({ id: host.sent.at(-1).message.id, result: { isError: true, structuredContent: {
    state: 'error', error: { code: 'scopeRejected', message: 'Stale epoch' }
  } } });
  await stale;
  assert.match(host.nodes.get('notices').children[0].textContent, /epoch 已失效/);
  assert.equal(host.nodes.get('refresh').disabled, true);
  assert.equal(host.waiterCount, 0);

  const open = await openProgress(t);
  const pending = open.click('refresh');
  const id = open.sent.at(-1).message.id;
  open.receive({ id: 'teardown', method: 'ui/resource-teardown' });
  await pending;
  assert.equal(open.sent.at(-1).message.id, 'teardown');
  assert.equal(open.waiterCount, 0);
  open.receive({ id, result: progressResult({ status: 'completed' }) });
  await open.click('refresh');
  assert.equal(open.sent.at(-1).message.id, 'teardown');
  assert.equal(open.nodes.get('status').textContent, '卡片已关闭');
});

test('V2 progress separates questions and approvals and does not infer a wait from unverified facts', async t => {
  for (const [facts, expected] of [
    [{ waiting: 'userInput', pendingApprovals: 0 }, '等待用户回答'],
    [{ waiting: 'approval', pendingApprovals: 1 }, '等待审批'],
    [{ waiting: 'approval', pendingApprovals: 0 }, '执行中'],
    [{ waiting: 'userInput', notices: ['gap'] }, '执行中'],
    [{ status: 'unknown' }, '状态未知'],
    [{ state: 'unverified', status: 'unknown', waiting: 'userInput' }, '状态未知'],
    [{ status: 'failed', waiting: 'approval', nativeError: true }, '失败']
  ]) {
    const host = await openProgress(t, undefined, progressResult(facts));
    assert.equal(host.nodes.get('status').textContent, expected);
    assert.equal(host.nodes.get('waitHint').hidden, !expected.startsWith('等待'));
    if (facts.notices?.includes('gap') || facts.nativeError) assert.equal(host.nodes.get('warning').hidden, false);
    if (expected === '状态未知') assert.equal(host.nodes.get('noReplay').hidden, false);
    host.hide();
  }
});

test('V2 activity summarizes verified status and keeps the original phases in evidence', async t => {
  const host = await openProgress(t, undefined, progressResult({ events: [
    { sequence: 1, kind: 'agentMessage', phase: 'finished', status: 'completed' },
    { sequence: 2, kind: 'commandExecution', phase: 'started', status: 'inProgress' },
    { sequence: 3, kind: 'commandExecution', phase: 'finished' },
    { sequence: 4, kind: 'fileChange', phase: 'finished', status: 'inProgress' }
  ] }));
  const rows = id => host.nodes.get(id).children.map(child => child.textContent);
  assert.deepEqual(rows('activity'), ['消息已完成', '命令执行中', '命令已结束', '文件变更 · 已结束 · 执行中']);
  assert.equal(rows('events')[0], 'Agent 消息 · 已结束 · 已完成');
  host.selectLanguage('en');
  assert.deepEqual(rows('activity'), ['Message completed', 'Command in progress', 'Command ended', 'File change · Finished · In progress']);
  host.hide();
});

function uiDetailResult(approvalCard) {
  return { content: [], _meta: { approvalCard } };
}

function uiReadyDetail({ kind = 'elicitation', mode = kind === 'elicitation' ? 'form' : undefined, ...data } = {}) {
  const view = { state: 'ready', kind, ...(mode && { mode, serverName: 'fixture' }),
    ...(mode === 'form' && { fields: [] }), decisions: ['accept', 'decline'], expiresAt: Date.now() + 60000, ...data };
  const previewVersion = '1'.repeat(64);
  const previewDigest = createHash('sha256').update(canonicalJson([previewVersion, view])).digest('hex');
  return uiDetailResult({ ...uiScope, ...view, previewVersion, previewDigest });
}

async function startUiDetail(t, { auth, language = 'zh-CN' } = {}) {
  const host = await approvalHost(t, 'https://fixture.invalid', { language });
  host.receive({ id: host.sent[0].message.id, result: uiInit });
  await uiTick();
  host.receive(uiSummary);
  await uiTick();
  const { nodes } = host;
  assert.match(nodes.get('status').textContent, language === 'zh-CN'
    ? /请输入当前 Bridge 窗口显示的配对码/ : /Enter the pairing code/);
  assert.equal(nodes.get('pair').hidden, false);
  assert.equal(nodes.get('refresh').hidden, true);
  nodes.get('code').value = auth?.pairingCode ?? '1'.repeat(48);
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

test('approval UI clears detail waiters on teardown and ignores a late preview', async t => {
  const { host, id, done } = await startUiDetail(t);
  assert.equal(host.waiterCount, 1);
  host.receive({ id: 'teardown', method: 'ui/resource-teardown' });
  host.receive({ id, result: uiReadyDetail() });
  await done;
  assert.equal(host.waiterCount, 0);
  assert.equal(host.sent.at(-1).message.id, 'teardown');
  assert.equal(host.nodes.get('request').hidden, true);
  assert.equal(host.nodes.get('refresh').disabled, true);
  assert.equal(host.nodes.get('unlock').disabled, true);
  assertUiActionsDisabled(host);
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
  host.selectLanguage('en');
  assert.match(nodes.get('status').textContent, /Do not submit again/);
  assertUiActionsDisabled(host);
  host.selectLanguage('zh-CN');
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


test('approval UI selects an available host locale, falls back, and honors a manual choice', async t => {
  for (const { language, locale, expected, manual } of [
    { language: 'zh-CN', locale: 'en-US', expected: 'en' },
    { language: 'en-US', locale: 'zh-Hans-CN', expected: 'zh-CN' },
    { language: 'zh-CN', locale: 'fr-FR', expected: 'en' },
    { language: 'zh-CN', locale: 'invalid_locale', expected: 'zh-CN' },
    { language: 'fr-FR', expected: 'en' },
    { language: '', expected: 'en' },
    { language: 'en-US', locale: 'en-US', expected: 'zh-CN', manual: 'zh-CN' }
  ]) {
    const host = await approvalHost(t, 'https://fixture.invalid', { language });
    if (manual) host.selectLanguage(manual);
    host.receive({ id: host.sent[0].message.id, result: { ...uiInit, hostContext: { locale } } });
    await uiTick();
    assert.equal(host.document.documentElement.lang, expected);
    assert.equal(host.document.title, expected === 'en' ? 'Codex Bridge approval request' : 'Codex Bridge 授权请求');
    assert.equal(host.nodes.get('command').attributes.get('aria-label'), expected === 'en' ? 'Full command' : '完整命令');
    const sends = host.sent.length;
    host.selectLanguage(expected === 'en' ? 'zh-CN' : 'en');
    assert.notEqual(host.document.documentElement.lang, expected);
    assert.equal(host.sent.length, sends);
  }
});

test('approval UI preserves native form values and proof while switching before and during submission', { timeout: 5000 }, async t => {
  const auth = createBrowserApproval();
  const { host, id, done } = await startUiDetail(t, { auth, language: 'en-US' });
  const title = '原生 title';
  const result = uiReadyDetail({
    serverName: '原生-server',
    message: '原生 message',
    fields: [
      { name: 'nativeText', type: 'string', title, description: '原生 description', required: true, minLength: 2, maxLength: 16 },
      { name: 'nativeChoice', type: 'string', options: [{ value: 'unchanged', label: '原生 option' }], required: true },
      { name: 'nativeBool', type: 'boolean', required: false, default: true }
    ]
  });
  assert.equal(auth.verify({ action: 'detail', ...uiScope }, host.sent.at(-1).message.params.arguments.proof), true);
  host.selectLanguage('zh-CN');
  assert.equal(host.sent.length, 3);
  host.receive({ id, result });
  await done;
  const { nodes } = host;
  const fields = nodes.get('fields');
  const [textGroup, choiceGroup, boolGroup] = fields.children;
  const textBox = textGroup.children.at(-1).children[0];
  const choice = choiceGroup.children.at(-1).children[0];
  const optional = boolGroup.children[1];
  const boolSelect = boolGroup.children.at(-1).children[0];
  assert.equal(textGroup.children[0].textContent, title + '（必填）');
  assert.equal(textGroup.children[1].textContent, '原生 description');
  assert.equal(choice.children[1].textContent, '原生 option');
  assert.equal(nodes.get('server').textContent, '原生-server');
  assert.equal(nodes.get('message').textContent, '原生 message');
  textBox.value = 'x';
  host.click('accept');
  assert.match(nodes.get('status').textContent, /长度超出/);
  host.selectLanguage('en');
  assert.match(nodes.get('status').textContent, /length of 原生 title/);
  assert.equal(textGroup.children[0].textContent, title + ' (required)');
  assert.equal(optional.children[1].textContent, 'Fill in this field');
  assert.equal(boolSelect.children[0].textContent, 'Select an option');
  assert.equal(boolSelect.children[1].textContent, 'Yes');
  textBox.value = '原生 value';
  choice.selectedIndex = 1;
  boolSelect.selectedIndex = 2;
  host.selectLanguage('zh-CN');
  assert.equal(fields.children[0], textGroup);
  assert.equal(textBox.value, '原生 value');
  assert.equal(choice.selectedIndex, 1);
  assert.equal(choice.children[1].textContent, '原生 option');
  assert.equal(optional.children[0].checked, true);
  assert.equal(boolSelect.selectedIndex, 2);
  assert.equal(boolSelect.children[2].textContent, '否');

  const next = host.next();
  host.click('accept');
  const { message } = await next;
  const { proof, ...payload } = message.params.arguments;
  const expected = {
    ...uiScope, previewDigest: result._meta.approvalCard.previewDigest, decision: 'accept',
    content: { nativeText: '原生 value', nativeChoice: 'unchanged', nativeBool: false }
  };
  assert.equal(canonicalJson(payload), canonicalJson(expected));
  assert.equal(auth.verify({ action: 'submit', ...expected }, proof), true);
  host.selectLanguage('en');
  assert.match(nodes.get('status').textContent, /Submitting the reply/);
  assertUiActionsDisabled(host);
  host.receive({ id: message.id, result: { structuredContent: { state: 'forwarded', decision: 'accept' } } });
  await uiTick();
  assert.match(nodes.get('status').textContent, /handled \(Approved\)/);
  host.selectLanguage('zh-CN');
  assert.match(nodes.get('status').textContent, /已处理（已批准）/);
  assert.deepEqual(uiToolNames(host), ['codex_approval_detail', 'codex_approval_submit']);
});

test('approval UI keeps the native URL and click gate across language changes', { timeout: 5000 }, async t => {
  const auth = createBrowserApproval();
  const { host, id, done } = await startUiDetail(t, { auth });
  const url = 'https://authorization.invalid/native?value=%2B#fragment';
  const result = uiReadyDetail({ mode: 'url', url: { href: url } });
  host.receive({ id, result });
  await done;
  const { nodes } = host;
  assert.equal(nodes.get('open-url').href, url);
  host.selectLanguage('en');
  assert.equal(nodes.get('url-host').textContent, 'authorization.invalid');
  assert.equal(nodes.get('open-url').href, url);
  assert.equal(nodes.get('accept').disabled, true);
  host.click('open-url', false);
  assert.equal(nodes.get('accept').disabled, true);
  host.click('open-url');
  assert.equal(nodes.get('accept').disabled, false);
  host.selectLanguage('zh-CN');
  assert.equal(nodes.get('accept').disabled, false);
  assert.equal(nodes.get('open-url').href, url);
  const next = host.next();
  host.click('accept');
  const { message } = await next;
  const { proof, ...payload } = message.params.arguments;
  assert.equal(payload.previewDigest, result._meta.approvalCard.previewDigest);
  assert.equal(payload.content, null);
  assert.equal(auth.verify({ action: 'submit', ...payload }, proof), true);
  host.receive({ id: message.id, result: { structuredContent: { state: 'forwarded', decision: 'accept' } } });
  await uiTick();
  assertUiActionsDisabled(host);
  assert.deepEqual(uiToolNames(host), ['codex_approval_detail', 'codex_approval_submit']);
});

test('approval UI keeps the exact patch and stale-preview gate across language changes', { timeout: 5000 }, async t => {
  const { host, id, done } = await startUiDetail(t);
  const diff = '@@ fixture @@\n+原生 patch';
  const path = '原生/example.txt';
  host.receive({ id, result: uiReadyDetail({ kind: 'fileChange', changes: [{ path, kind: 'update', diff }] }) });
  await done;
  const section = host.nodes.get('changes').children[0];
  assert.equal(section.children[0].textContent, path);
  assert.equal(section.children[2].textContent, diff);
  host.selectLanguage('en');
  assert.equal(section.children[2].attributes.get('aria-label'), 'Full patch');
  assert.equal(section.children[2].textContent, diff);
  const next = host.next();
  host.click('accept');
  const { message } = await next;
  host.receive({ id: message.id, result: { structuredContent: { state: 'error', error: { code: 'previewChanged' } } } });
  await uiTick();
  assert.match(host.nodes.get('status').textContent, /latest patch/);
  host.selectLanguage('zh-CN');
  assert.match(host.nodes.get('status').textContent, /最新补丁/);
  assert.equal(host.nodes.get('accept').disabled, true);
  host.click('accept');
  assert.deepEqual(uiToolNames(host), ['codex_approval_detail', 'codex_approval_submit']);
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
  const userInput = 'item/tool/requestUserInput';
  await put('ServerRequest.json', { oneOf: [variant(userInput, { type: 'object' })] });
  await put('ServerNotification.json', { oneOf: [] });
  await put('v2/ThreadReadResponse.json', { type: 'object', required: ['thread'], properties: { thread: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } } });
  await put('v2/ThreadStartResponse.json', { type: 'object' });
  await put('v2/TurnStartResponse.json', { type: 'object' });
  const schema = await loadProtocol(root);
  assert.equal(schema.supportsOpenaiFormElicitation, false);
  assert.equal(schema.supportsUserInput, false);
  assert.equal(schema.knowsRequest(userInput), true);
  assert.equal(schema.request(userInput, {}), false);
  assert.equal(schema.params('thread/read', { threadId: 'x', includeTurns: false }), true);
  assert.equal(schema.params('thread/read', { threadId: 1 }), false);
  assert.equal(schema.params('thread/read', { threadId: 'x', injected: true }), false);
  assert.equal(schema.result('thread/read', { thread: { id: 'x' } }), true);
  assert.equal(schema.result('thread/read', { thread: { id: 1 } }), false);
  assert.equal(schema.supportsApprovalsReviewer('thread/start', 'auto_review'), true);
  assert.equal(schema.supportsApprovalsReviewer('turn/start', 'auto_review'), false);
  assert.equal(schema.supportsApprovalsReviewer('thread/read', 'auto_review'), false);
});
