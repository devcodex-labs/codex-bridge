import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const id = z.string().min(1).max(512);
const params = z.record(z.string(), z.unknown());
const tools = [
  ['codex_query', 'query', true, 'Read native scoped state. First call bridge/status to get the current epoch.', z.object({ method: id, params: params.optional(), expectedEpoch: id.optional() }).strict()],
  ['codex_call', 'call', false, 'Execute an allowed native request. Use an explicit epoch and unique requestKey. Never replay an expired or unknown write.', z.object({ method: id, params, expectedEpoch: id, requestKey: z.string().min(1).max(128) }).strict()],
  ['codex_receive', 'receive', true, 'Read one Thread event window or one pending RPC. Polling never starts or cancels a Turn.', z.object({ epoch: id, threadId: id.optional(), rpcId: id.optional(), cursor: id.optional(), waitMs: z.number().int().min(0).max(30000).optional(), limit: z.number().int().min(1).max(100).optional(), detail: z.enum(['key', 'all']).optional() }).strict()],
  ['codex_respond', 'respond', false, 'Reply to one pending native approval. Accept requires independent local human confirmation. No persistent or elevated permission grants.', z.object({ epoch: id, threadId: id, requestHandle: id, result: params.optional(), error: params.optional() }).strict()]
];
export function buildMcp(bridge) {
  const mcp = new McpServer({ name: 'codex-bridge', version: '0.1.0' });
  for (const [name, method, readOnlyHint, description, inputSchema] of tools) {
    mcp.registerTool(name, { description, inputSchema, annotations: { readOnlyHint, destructiveHint: !readOnlyHint, idempotentHint: readOnlyHint, openWorldHint: !readOnlyHint } }, async args => {
      try {
        const result = await bridge[method](args);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      } catch (e) {
        const result = { state: 'error', error: { message: bridge.sanitize(e.message ?? 'Bridge request rejected') } };
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      }
    });
  }
  return mcp;
}
function authorized(value, token) {
  if (typeof value !== 'string') return false;
  const a = Buffer.from(value), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
async function body(req) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 256 * 1024) throw new Error('MCP body too large');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
}
// MCP exchanges own only their SDK transport, never the native connection or Thread.
export async function startMcp({ bridge, token, port = 8765 }) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw new Error('Independent random loopback token required');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
  let active = 0;
  const http = createServer(async (req, res) => {
    if (req.url !== '/mcp') return void res.writeHead(404).end();
    const localPort = req.socket.localPort;
    const host = localPort === 80 ? '127.0.0.1' : `127.0.0.1:${localPort}`;
    if (req.headers.host !== host || (req.headers.origin !== undefined && req.headers.origin !== `http://${host}`)) {
      return void res.writeHead(403).end();
    }
    if (!authorized(req.headers['x-codex-bridge-token'], token)) return void res.writeHead(401).end();
    if (req.method !== 'POST') return void res.writeHead(405, { Allow: 'POST' }).end();
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return void res.writeHead(415).end();
    if (Number(req.headers['content-length']) > 256 * 1024) return void res.writeHead(413).end();
    if (active >= 32) return void res.writeHead(503).end();
    active++;
    let mcp;
    res.once('close', () => { active--; if (mcp) void mcp.close().catch(() => {}); });
    try {
      const parsed = await body(req);
      if (res.destroyed) return;
      mcp = buildMcp(bridge);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await mcp.connect(transport);
      if (res.destroyed) { await mcp.close(); return; }
      await transport.handleRequest(req, res, parsed);
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(400).end();
      else if (!res.destroyed) res.end();
    }
  });
  http.requestTimeout = 35000;
  http.headersTimeout = 10000;
  await new Promise((resolve, reject) => { http.once('error', reject); http.listen(port, '127.0.0.1', resolve); });
  return http;
}
