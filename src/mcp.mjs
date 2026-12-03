import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { bridgeVersion } from './deployment.mjs';
import { BridgeRequestError } from './boundary.mjs';
import { nativeCardKind } from './elicitation.mjs';
import { progressContinuationLimit } from './progress.mjs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const id = z.string().min(1).max(512);
const params = z.record(z.string(), z.unknown());
const approvalScope = { epoch: id, threadId: id, requestHandle: id };
const questionScope = { ...approvalScope, turnId: id };
const progressScope = { epoch: id, threadId: id, turnId: id };
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const approvalUi = 'ui://codex-bridge/approval.html';
const progressUi = 'ui://codex-bridge/progress.html';
const appMimeType = 'text/html;profile=mcp-app';
const tools = [
  ['codex_query', 'query', true,
    'Read native scoped state. First call bridge/status for the current epoch and configured tempArtifactsDir root. ' +
    'Before choosing task settings, use model/list (includeHidden defaults to false) and check supportedReasoningEfforts for the chosen model. ' +
    'If bridge/status lists collaborationMode/list, query it with empty params for the native Plan and Default presets. ' +
    'thread/read defaults to metadata only and can include the read-only artifactDirectory. ' +
    'Page native history with thread/turns/list or thread/items/list. For a partial result, follow recovery using the original native page position.',
    z.object({ method: id, params: params.optional(), expectedEpoch: id.optional() }).strict()],
  ['codex_call', 'call', false,
    'Execute an allowed native request. Use an explicit epoch and unique requestKey. Accepted write receipts are retained for 30 minutes after completion. Reconcile an expired or unknown write before taking another action. ' +
    'Use thread/unsubscribe with threadId only when the person explicitly asks to release the idle Thread for all Chats on this Bridge connection. ' +
    'Successful thread/start and thread/resume RPC envelopes can include the read-only artifactDirectory when configured. ' +
    'Set model and effort on turn/start using model/list. Omit them to inherit the Thread settings. Changes also become defaults for later Turns in the same Thread. turn/steer cannot change them. ' +
    'Plan is a collaboration mode. If collaborationMode/list is available, set turn/start collaborationMode to {mode: "plan", settings: {model, reasoning_effort}}. ' +
    'Top-level model and effort fill missing settings. Values supplied in both places must match. Explicit mode "default" resets Plan. Codex supplies the built-in developer instructions. ' +
    'Turn input is forwarded as supplied. For tasks that need temporary files, specify the user’s destination or use artifactDirectory in the task itself. Existing write permissions apply.',
    z.object({ method: id, params, expectedEpoch: id, requestKey: z.string().min(1).max(128) }).strict()],
  ['codex_receive', 'receive', true,
    'Read one Thread event window or an RPC receipt. A pending RPC can be polled with the same ID. If a query receipt expired, retry the scoped read. Polling never starts or cancels a Turn. ' +
    'For item/tool/requestUserInput in pendingRequests, show the questions and available options to the person and wait for explicit answers. Never guess an answer or ask for credentials. ' +
    'A verified blocking question has expiresAt: null. If bridge/userInputUnavailable appears, explain the reason and check the native Turn state.',
    z.object({ epoch: id, threadId: id.optional(), rpcId: id.optional(), cursor: id.optional(), waitMs: z.number().int().min(0).max(30000).optional(), limit: z.number().int().min(1).max(100).optional(), detail: z.enum(['key', 'all']).optional() }).strict()],
  ['codex_respond', 'respond', false, 'Reply to one pending native request. For item/tool/requestUserInput, send result.answers keyed by the exact question IDs with {answers: ["exact option label"]}, only after the person explicitly answers. Never infer a choice or pass secrets. ' +
    'For an approval, acceptance requires independent local human confirmation. No persistent or elevated permission grants.',
    z.object({ epoch: id, threadId: id, requestHandle: id, result: params.optional(), error: params.optional() }).strict()]
];
export function buildMcp(bridge, queryStatus, approvalHtml, progressHtml) {
  const mcp = new McpServer({ name: 'codex-bridge', version: bridgeVersion });
  const exposedTools = [...tools];
  if (progressHtml) {
    mcp.registerResource('codex-progress-card', progressUi, { mimeType: appMimeType }, async () => ({
      contents: [{ uri: progressUi, mimeType: appMimeType, text: progressHtml }]
    }));
    exposedTools.push(
      ['codex_progress_card', 'progress', true,
        'Optionally open a Chat progress card after a successful turn/start or for a known native Turn in an admitted Thread. ' +
        'Pass the exact epoch, threadId and turnId from native evidence. This read-only card follows that Turn and refreshes on demand.',
        z.object(progressScope).strict(), { ui: { resourceUri: progressUi } }],
      ['codex_progress_read', 'progress', true,
        'Refresh one scoped read-only progress snapshot from native events and bounded history.',
        z.object({ ...progressScope, cursor: id.optional(),
          continuation: z.string().min(1).max(progressContinuationLimit).optional() }).strict(), { ui: { visibility: ['app'] } }]
    );
  }
  const questionUi = approvalHtml && bridge.protocol?.supportsUserInput === true && bridge.userInputCard;
  if (bridge.verifyBrowserApproval || questionUi) {
    if (!approvalHtml?.trim()) throw new Error('Cannot read the browser approval resource at startup');
    mcp.registerResource('codex-approval-card', approvalUi, { mimeType: appMimeType }, async () => ({
      contents: [{ uri: approvalUi, mimeType: appMimeType, text: approvalHtml }]
    }));
  }
  if (questionUi) {
    exposedTools.push(
      ['codex_interaction_card', 'userInputCard', true, 'Open a pending native question using its exact request and Turn scope.',
        z.object(questionScope).strict(), { ui: { resourceUri: approvalUi } }],
      ['codex_interaction_read', 'userInputCard', true, 'Read current status for an existing native question card.',
        z.object(questionScope).strict(), { ui: { visibility: ['app'] } }],
      ['codex_interaction_answer', 'userInputAnswer', false, 'Submit the answers selected by the user for this native question.',
        z.object({ ...questionScope, answers: z.record(id, z.object({ answers: z.array(z.string()).min(1).max(2) }).strict()) }).strict(),
        { ui: { visibility: ['app'] } }]
    );
  }
  if (bridge.verifyBrowserApproval) {
    exposedTools.push(
      ['codex_approval_card', 'browserApprovalCard', true,
        'Open the approval card for a pending native request. Get its scope from codex_receive.',
        z.object(approvalScope).strict(), { ui: { resourceUri: approvalUi } }],
      ...(!bridge.manualBrowserApproval && bridge.issueBrowserApprovalKey ? [['codex_approval_pair', 'browserApprovalPair', true,
        'Initialize a proof key for one active approval card.',
        z.object(approvalScope).strict(), { ui: { visibility: ['app'] } }]] : []),
      ['codex_approval_detail', 'browserApprovalDetail', true,
        'Read the pending request preview in the approval app.',
        z.object({ ...approvalScope, proof: digest }).strict(), { ui: { visibility: ['app'] } }],
      ['codex_approval_submit', 'browserRespond', false, 'Respond to one pending native approval or MCP elicitation with a paired card proof for the selected decision and content.',
        z.object({ ...approvalScope, decision: z.enum(['accept', 'decline', 'cancel']),
          previewDigest: digest, content: params.nullable().optional(), proof: digest }).strict(), { ui: { visibility: ['app'] } }]
    );
  }
  for (const [name, method, readOnlyHint, description, inputSchema, meta] of exposedTools) {
    mcp.registerTool(name, { description, inputSchema, ...(meta && { _meta: meta }),
      annotations: { readOnlyHint, destructiveHint: !readOnlyHint, idempotentHint: readOnlyHint, openWorldHint: !readOnlyHint } }, async args => {
      try {
        let result = await (queryStatus && method === 'query' && args.method === 'bridge/status'
          ? queryStatus(args) : bridge[method](args));
        if (method === 'receive' && Array.isArray(result.pendingRequests)) {
          const cards = result.pendingRequests.flatMap(request => {
            const kind = nativeCardKind(request);
            const { threadId, turnId } = request.params ?? {};
            if (!kind || !threadId || !turnId || (kind !== 'question' && !bridge.verifyBrowserApproval) ||
                (kind === 'question' && !questionUi)) return [];
            const { requestHandle } = request;
            return [{ kind, view: kind === 'approval' ? 'approval' : 'interaction',
              tool: kind === 'question' ? 'codex_interaction_card' : 'codex_approval_card',
              turnId, scope: { epoch: args.epoch, threadId, requestHandle, ...(kind === 'question' && { turnId }) } }];
          });
          if (cards.length) result = { ...result, cards };
        }
        if (method === 'browserApprovalPair') {
          return typeof result?.key === 'string'
            ? { content: [], _meta: { browserApproval: { key: result.key } } }
            : { isError: true, content: [] };
        }
        if (method === 'browserApprovalDetail') return { content: [], _meta: { approvalCard: result } };
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      } catch (e) {
        if (method === 'browserApprovalPair' || method === 'browserApprovalDetail') return { isError: true, content: [] };
        const result = { state: 'error', error: e instanceof BridgeRequestError
          ? { code: e.code, message: e.message }
          : { code: 'bridgeError', message: 'Bridge request failed' } };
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
export async function startMcp({ bridge, capture = () => ({ bridge }), token, port = 8765, approvalHtml, progressHtml }) {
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
      const generation = capture();
      const parsed = await body(req);
      if (res.destroyed) return;
      mcp = buildMcp(generation.bridge, generation.queryStatus, approvalHtml, progressHtml);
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
