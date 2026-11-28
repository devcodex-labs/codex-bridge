import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { createMarkerStore, challengePattern, markerIdPattern } from './markers.mjs';

function authorized(value, token) {
  if (typeof value !== 'string') return false;
  const a = Buffer.from(value), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
function result(record) {
  return { content: [{ type: 'text', text: JSON.stringify(record) }], structuredContent: record };
}
function buildMcp(store) {
  const mcp = new McpServer({ name: 'codex-bridge-g01', version: '0.0.0' });
  mcp.registerTool('g01_write_marker', {
    description: 'Creates a new temporary test file on the local computer. Use only after explicit user authorization for G01.',
    inputSchema: { challenge: z.string().regex(challengePattern) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, async ({ challenge }) => result(await store.create(challenge)));
  mcp.registerTool('g01_read_marker', {
    description: 'Reads an existing G01 test marker created by this server process. Does not write files.',
    inputSchema: { id: z.string().regex(markerIdPattern) },
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async ({ id }) => result(await store.read(id)));
  return mcp;
}

export async function startPoc({ token, port = 8765 } = {}) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
    throw new Error('Set G01_POC_TOKEN to an independent random base64url token (32–128 characters).');
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port.');
  const store = await createMarkerStore();
  const http = createServer(async (req, res) => {
    if (req.url !== '/mcp') return void res.writeHead(404).end();
    if (!authorized(req.headers['x-g01-token'], token)) return void res.writeHead(401).end();
    if (req.method !== 'POST') return void res.writeHead(405, { Allow: 'POST' }).end();
    const mcp = buildMcp(store);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    // Each MCP HTTP exchange owns only its transport, not the marker store.
    res.once('close', () => { void mcp.close().catch(() => {}); });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
      else res.end();
    }
  });
  await new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, '127.0.0.1', resolve);
  });
  return { http, directory: store.directory, url: `http://127.0.0.1:${http.address().port}/mcp` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { http, url, directory } = await startPoc({ token: process.env.G01_POC_TOKEN, port: Number(process.env.G01_POC_PORT ?? '8765') });
  console.log(`G01 endpoint: ${url}\nLocal evidence directory: ${directory}`);
  console.log('Temporary markers are retained for manual verification and cleanup.');
  process.once('SIGINT', () => http.close());
  process.once('SIGTERM', () => http.close());
}
