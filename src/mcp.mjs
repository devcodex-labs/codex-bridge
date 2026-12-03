import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { bridgeVersion } from './deployment.mjs';
import { BridgeRequestError } from './boundary.mjs';
import { nativeCardKind } from './elicitation.mjs';
import { progressComponents, progressContinuationLimit, progressFacts } from './progress.mjs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const id = z.string().min(1).max(512);
const params = z.record(z.string(), z.unknown());
const approvalScope = { epoch: id, threadId: id, requestHandle: id };
const questionScope = { ...approvalScope, turnId: id };
const progressScope = { epoch: id, threadId: id, turnId: id };
const progressLayout = z.array(z.enum(progressComponents)).min(1).max(progressComponents.length)
  .refine(components => new Set(components).size === components.length, 'Use each component at most once');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const approvalUi = 'ui://codex-bridge/approval.html';
const progressUi = 'ui://codex-bridge/progress.html';
const appMimeType = 'text/html;profile=mcp-app';
const instructions = [
  'The host independently analyzes requirements and architecture, questions necessity and scope, reviews sources and judges acceptance from evidence.',
  'Codex performs native local execution, tests and verification, and can assist analysis. Bridge discovers capabilities and relays scoped native facts and interactions.',
  'Choose by user intent. Simple tasks can run directly in Default. Plan is native planning, Goal is a persistent Thread-level objective, and Review is native code review.',
  'Use only methods advertised by bridge/status. Goal metadata may be read when available. Bridge does not expose Goal mutations or native Review dispatch.',
  'For browser tasks, ask native Codex to use chrome_dedicated by default, or chrome_headless for explicitly requested isolated work without human interaction. Respect the user’s explicit browser choice. If unavailable, report the limitation and ask before switching profiles. Do not select a personal profile by default or assume shared login or per-Thread isolation. Native Codex selects the actual MCP tools. Leave desktop interaction and credential entry to the appropriate user-authorized surface.',
  'Prefer continuing an existing Thread or Turn. Reconcile unknown writes before taking further action, respect native user confirmation, and report only verified outcomes.',
  'A native Review can supply evidence for independent source review and acceptance decisions.'
].join(' ');
const tools = [
  ['codex_query', 'query', true,
    'Read native scoped state. First call bridge/status for the current epoch and configured tempArtifactsDir root. ' +
    'Before choosing task settings, use model/list (includeHidden defaults to false) and check supportedReasoningEfforts for the chosen model. ' +
    'If bridge/status lists collaborationMode/list, query it with empty params for the native Plan and Default presets. ' +
    'If thread/goal/get is listed, read Goal metadata using an admitted threadId and current epoch. ' +
    'thread/read defaults to metadata only and can include the read-only artifactDirectory. ' +
    'Page native history with thread/turns/list or thread/items/list. For a partial result, follow recovery using the original native page position.',
    z.object({ method: id, params: params.optional(), expectedEpoch: id.optional() }).strict()],
  ['codex_call', 'call', false,
    'Execute an allowed native request. Use an explicit epoch and unique requestKey. Accepted write receipts are retained for 30 minutes after completion. Reconcile an expired or unknown write before taking another action. ' +
    'Browser MCP tools run inside native Codex when available. Bridge does not invoke them directly. ' +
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
  const mcp = new McpServer({ name: 'codex-bridge', version: bridgeVersion }, { instructions });
  const exposedTools = [...tools];
  if (progressHtml) {
    mcp.registerResource('codex-progress-card', progressUi, { mimeType: appMimeType }, async () => ({
      contents: [{ uri: progressUi, mimeType: appMimeType, text: progressHtml }]
    }));
    exposedTools.push(
      ['codex_progress_card', 'progress', true,
        'Optionally open a Chat progress card after a successful turn/start or for a known native Turn in an admitted Thread. ' +
        'Pass the exact epoch, threadId and turnId. Choose and order component IDs for the user’s intent: status (Turn state and metrics), ' +
        'stage (current native plan step), plan (native plan), completed and next (completed and pending plan steps), ' +
        'waiting (verified native request), verification (native execution evidence), updated (last successful check). ' +
        'Omit components for the default layout. Read codex_progress_read first when facts are needed. Prefer text if a card is unnecessary or unsupported. ' +
        'Refresh in an existing card; do not assume that another call can update an earlier host iframe.',
        z.object({ ...progressScope, components: progressLayout.optional() }).strict(), { ui: { resourceUri: progressUi } }],
      ['codex_progress_read', 'progress', true,
        'Read scoped progress facts without opening a card. Use the exact native Turn scope. ' +
        'A provisional terminal state, stale plan, or missing evidence does not establish a current fact. ' +
        'When planPartial is true, treat plan lists as partial and do not infer a unique current stage or complete lists. ' +
        'A native command exit code describes execution only, without test counts or acceptance. Use text when cards are unsupported. ' +
        'For a follow-up read, pass the cursor and signed continuation from the same progress response and Turn. ' +
        'Event cursors from codex_receive are not accepted. Start a fresh read with only the Turn scope when the pair is unavailable.',
        z.object({ ...progressScope, cursor: id.optional(),
          continuation: z.string().min(1).max(progressContinuationLimit).optional() }).strict(), { ui: { visibility: ['model', 'app'] } }]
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
        const { components, ...progressArgs } = args;
        let result = await (queryStatus && method === 'query' && args.method === 'bridge/status'
          ? queryStatus(args) : bridge[method](method === 'progress' ? progressArgs : args));
        if (method === 'progress') result = { ...progressFacts(result), ...(components && { components }) };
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
