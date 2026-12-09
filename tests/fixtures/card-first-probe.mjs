import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

export const version = '2026-01-26';
const marker = 'R3 probe only; no task requested';
const block = text => ({ type: 'text', text });
const call = (name, args = {}) => ['tools/call', { name, arguments: args }];
export const actions = {
  message: ['ui/message', { role: 'user', content: [block(marker)] }],
  echo: call('r3_probe_echo', { mode: 'echo' }),
  context: ['ui/update-model-context', { structuredContent: { option: 'R3 synthetic option only' } }],
  second: call('r3_probe_second'),
  deny: call('r3_probe_echo', { mode: 'deny' }),
  timeout: call('r3_probe_echo', { mode: 'slow' })
};

// Serialized into the fixture resource. All host traffic goes through the parent.
export function mount(actions, version) {
  const status = document.querySelector('#status');
  const buttons = [...document.querySelectorAll('button')];
  let origin, pending, sequence = 0, closed = false;
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  const send = message => parent.postMessage({ jsonrpc: '2.0', ...message }, origin && origin !== 'null' ? origin : '*');
  function finish(label) {
    clearTimeout(pending?.timer);
    pending = undefined;
    status.textContent = label;
    for (const button of buttons) button.disabled = closed || origin === undefined;
  }
  function request(method, params, action) {
    const id = ++sequence;
    pending = { id, action, timer: setTimeout(() => finish('Unknown outcome. No retry sent.'), 25_000) };
    status.textContent = 'Waiting for host';
    for (const button of buttons) button.disabled = true;
    send({ id, method, params });
  }
  for (const button of buttons) button.addEventListener('click', event => {
    if (!event.isTrusted || closed || pending || origin === undefined) return;
    request(...actions[button.id], button.id);
  });
  if (parent === window) return finish('An MCP Apps host is required');
  window.addEventListener('message', ({ source, origin: sender, data }) => {
    if (closed || source !== parent || data?.jsonrpc !== '2.0' || (origin !== undefined && sender !== origin)) return;
    if (origin !== undefined && data.method === 'ui/resource-teardown' &&
        (typeof data.id === 'string' || typeof data.id === 'number')) {
      closed = true;
      finish('Closed');
      send({ id: data.id, result: {} });
      return;
    }
    if (data.method || !pending || data.id !== pending.id) return;
    const { action } = pending;
    if (data.error || data.result?.isError === true) return finish('Rejected by host or tool');
    if (!record(data.result)) return finish('Unknown outcome. No retry sent.');
    if (action === 'initialize') {
      if (data.result.protocolVersion !== version || !record(data.result.hostInfo) || !record(data.result.hostCapabilities)) {
        return finish('Unsupported handshake');
      }
      origin = sender;
      send({ method: 'ui/notifications/initialized' });
      return finish('Ready');
    }
    const labels = { echo: 'ECHO', second: 'SECOND' };
    if (labels[action]) {
      return finish(data.result.content?.some?.(item => item.type === 'text' && item.text === labels[action])
        ? (action === 'second' ? 'SECOND reply received. Look for a separate iframe.' : 'ECHO reply received in this card.')
        : 'Unknown outcome. No retry sent.');
    }
    finish('Host acknowledged. Verify the effect separately.');
  });
  request('ui/initialize', { appInfo: { name: 'card-first-probe', version: '0.1.0' }, appCapabilities: {}, protocolVersion: version }, 'initialize');
}

export function buildProbe() {
  const mcp = new McpServer({ name: 'card-first-probe', version: '0.1.0' });
  const mimeType = 'text/html;profile=mcp-app';
  const buttons = Object.entries({ message: 'Send test message', echo: 'Echo here', context: 'Set test context',
    second: 'Call second renderer', deny: 'Reject test call', timeout: 'Wait for timeout' });
  const readOnly = { readOnlyHint: true, openWorldHint: false };
  for (const [name, title] of [['open', 'R3 primary iframe'], ['second', 'R3 second iframe']]) {
    const uri = `ui://card-first-probe/${name}.html`;
    const controls = name === 'open' ? buttons.map(([id, label]) => `<button id="${id}" disabled>${label}</button>`).join(' ') : '';
    const html = `<!doctype html><meta charset="utf-8"><h1>${title}</h1><p id="status" role="status">Connecting</p>${controls}
      <script>(${mount.toString()})(${JSON.stringify(actions)}, ${JSON.stringify(version)});</script>`;
    mcp.registerResource(title, uri, { mimeType }, async () => ({ contents: [{ uri, mimeType, text: html }] }));
    mcp.registerTool(`r3_probe_${name}`, { title, inputSchema: {}, annotations: readOnly, _meta: { ui: { resourceUri: uri } } },
      async () => ({ content: [block(name === 'open' ? 'PRIMARY' : 'SECOND')] }));
  }
  mcp.registerTool('r3_probe_echo', { inputSchema: { mode: z.enum(['echo', 'deny', 'slow']) }, annotations: readOnly },
    async ({ mode }, { signal }) => {
      if (mode === 'slow') await delay(26_000, undefined, { signal });
      if (mode === 'deny') return { isError: true, content: [block('FIXTURE REJECTION')] };
      return { content: [block('ECHO')] };
    });
  return mcp;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === '--serve') {
  const authority = '127.0.0.1:18737';
  createServer(async (req, res) => {
    if (req.headers.host !== authority || (req.headers.origin && req.headers.origin !== `http://${authority}`)) {
      res.writeHead(403).end();
      return;
    }
    if (req.url !== '/mcp') { res.writeHead(404).end(); return; }
    const mcp = buildProbe();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once('close', () => void mcp.close());
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  }).listen(18737, '127.0.0.1');
}
