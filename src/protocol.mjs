import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { queryMethods, callMethods, supportsCollaborationMode } from './boundary.mjs';
import { userInputRequest } from './user-input.mjs';

export const approvalFiles = Object.freeze({
  'item/commandExecution/requestApproval': 'CommandExecutionRequestApprovalResponse.json',
  'item/fileChange/requestApproval': 'FileChangeRequestApprovalResponse.json',
  'item/permissions/requestApproval': 'PermissionsRequestApprovalResponse.json',
  'mcpServer/elicitation/request': 'McpServerElicitationRequestResponse.json'
});
export const notificationMethods = new Set(['thread/started', 'thread/closed', 'thread/status/changed', 'thread/name/updated', 'thread/tokenUsage/updated', 'turn/started', 'turn/completed', 'turn/diff/updated', 'turn/plan/updated', 'item/started', 'item/completed', 'item/agentMessage/delta', 'item/plan/delta', 'item/commandExecution/outputDelta', 'item/commandExecution/terminalInteraction', 'item/fileChange/outputDelta', 'item/fileChange/patchUpdated', 'item/mcpToolCall/progress', 'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded', 'serverRequest/resolved', 'error']);
export const goalNotifications = new Set(['thread/goal/updated', 'thread/goal/cleared']);
export const ownerBrowserRequest = 'item/tool/call';
const responseFiles = Object.freeze({
  'config/read': 'ConfigReadResponse.json',
  'thread/start': 'ThreadStartResponse.json', 'thread/resume': 'ThreadResumeResponse.json',
  'thread/unsubscribe': 'ThreadUnsubscribeResponse.json',
  'thread/read': 'ThreadReadResponse.json', 'thread/list': 'ThreadListResponse.json',
  'thread/goal/get': 'ThreadGoalGetResponse.json',
  'thread/goal/set': 'ThreadGoalSetResponse.json',
  'thread/loaded/list': 'ThreadLoadedListResponse.json', 'model/list': 'ModelListResponse.json',
  'collaborationMode/list': 'CollaborationModeListResponse.json',
  'thread/turns/list': 'ThreadTurnsListResponse.json', 'thread/items/list': 'ThreadItemsListResponse.json',
  'turn/start': 'TurnStartResponse.json', 'turn/steer': 'TurnSteerResponse.json', 'turn/interrupt': 'TurnInterruptResponse.json'
});
async function load(dir, file, optional, fingerprint) {
  const name = join(dir, file);
  try {
    const s = await stat(name);
    if (!s.isFile() || s.size > 32 * 1024 * 1024) throw new Error('Invalid schema file');
    const text = await readFile(name, 'utf8');
    fingerprint.update(file).update('\0').update(String(Buffer.byteLength(text))).update('\0').update(text);
    return JSON.parse(text);
  } catch (e) {
    if (optional && e.code === 'ENOENT') return null;
    throw new Error('Cannot load generated protocol schema: ' + file);
  }
}
function methodOf(variant) {
  const method = variant?.properties?.method;
  return method?.const ?? (method?.enum?.length === 1 ? method.enum[0] : undefined);
}
function resolve(schema, value) {
  if (!value?.$ref) return value;
  const match = /^#\/definitions\/([A-Za-z0-9_]+)$/.exec(value.$ref);
  if (!match || !schema.definitions?.[match[1]]) throw new Error('Unsupported protocol schema reference');
  return schema.definitions[match[1]];
}
function compilePart(compile, root, part) {
  return compile({ $schema: root.$schema ?? 'http://json-schema.org/draft-07/schema#', definitions: root.definitions ?? {}, ...part });
}
function validate(fn, data) {
  // Raw integer tokens remain unchanged in transport. Validation sees numeric values;
  // request ID range/precision is checked independently by idKey.
  const plain = JSON.parse(JSON.stringify(data));
  return !!fn(plain);
}
export async function loadProtocol(dir, { compile, ownerBrowser = false } = {}) {
  // Production always uses Ajv; injected compiler is only for internal test fixtures.
  if (!compile) {
    const { default: Ajv } = await import('ajv');
    const ajv = new Ajv({ strict: false, validateFormats: false, allErrors: false, ownProperties: true });
    compile = s => ajv.compile(s);
  }
  const fingerprint = createHash('sha256');
  const read = (file, optional = false) => load(dir, file, optional, fingerprint);
  const client = await read('ClientRequest.json');
  const server = await read('ServerRequest.json');
  const notifications = await read('ServerNotification.json');
  const initialization = await read('v1/InitializeResponse.json', true) ?? await read('InitializeResponse.json', true);
  const initialized = initialization && compile(initialization);
  const fields = new Map(), params = new Map(), results = new Map(), requests = new Map(), replies = new Map(), events = new Map();
  const nativeEvents = new Set();
  let supportsWorkspaceRoutingReady = false;
  let accountUpdateHasNoReason = false;
  const serverVariants = new Map((server.oneOf ?? server.anyOf ?? []).map(variant => [methodOf(variant), variant]));
  const reviewerSchemas = new Map();
  const clientVariants = client.oneOf ?? client.anyOf ?? [];
  for (const m of [...queryMethods, ...callMethods, 'config/read', 'thread/goal/set']) {
    const variant = clientVariants.find(v => methodOf(v) === m);
    const part = variant?.properties?.params;
    const resolved = resolve(client, part);
    if (!resolved?.properties && resolved?.type !== 'object') continue;
    const result = await read('v2/' + responseFiles[m], true);
    if (!result) continue;
    const emptyParams = m === 'collaborationMode/list';
    const requestSchema = emptyParams ? { ...resolved, properties: {}, additionalProperties: false } : part;
    const validateParams = compilePart(compile, client, requestSchema);
    if (emptyParams && !validateParams({})) continue;
    const validateResult = compile(result);
    if (m === 'thread/goal/get' && (!resolved.properties?.threadId ||
        !validateParams({ threadId: 'schema-probe' }) || !validateResult({ goal: null }))) continue;
    if (m === 'thread/goal/set' && (!resolved.properties?.origin || !['paused', 'active'].every(status =>
      validateParams({ threadId: 'schema-probe', status, origin: 'user' })))) continue;
    fields.set(m, new Set(emptyParams ? [] : Object.keys(resolved.properties ?? {})));
    if (resolved.properties?.approvalsReviewer) reviewerSchemas.set(m, resolved.properties.approvalsReviewer);
    params.set(m, validateParams);
    results.set(m, validateResult);
  }
  const inputResponseFile = 'ToolRequestUserInputResponse.json';
  const nativeRequests = [...Object.entries(approvalFiles), [userInputRequest, inputResponseFile]];
  if (ownerBrowser && fields.get('thread/start')?.has('dynamicTools')) {
    nativeRequests.push([ownerBrowserRequest, 'DynamicToolCallResponse.json']);
  }
  for (const [m, file] of nativeRequests) {
    const variant = serverVariants.get(m);
    if (!variant?.properties?.params) continue;
    const response = await read(file, true);
    if (!response) continue;
    requests.set(m, compilePart(compile, server, variant.properties.params));
    replies.set(m, compile(response));
  }
  for (const variant of notifications.oneOf ?? notifications.anyOf ?? []) {
    const m = methodOf(variant);
    if (m) nativeEvents.add(m);
    if ((notificationMethods.has(m) || m === 'account/updated' ||
        (goalNotifications.has(m) && fields.get('thread/goal/get')?.has('threadId'))) && variant.properties?.params) {
      events.set(m, compilePart(compile, notifications, variant.properties.params));
    }
    if (m === 'account/updated') {
      const properties = resolve(notifications, variant.properties?.params)?.properties;
      accountUpdateHasNoReason = !!properties && !Object.hasOwn(properties, 'reason');
      const reason = properties?.reason;
      supportsWorkspaceRoutingReady = (reason?.anyOf ?? reason?.oneOf ?? [reason]).some(part => {
        const schema = resolve(notifications, part);
        return schema?.const === 'workspaceRoutingReady' || schema?.enum?.includes('workspaceRoutingReady');
      });
    }
  }
  let supportsStartupWorkspaceRouting = false;
  if (supportsWorkspaceRoutingReady || accountUpdateHasNoReason) {
    const part = clientVariants.find(v => methodOf(v) === 'account/read')?.properties?.params;
    const response = part && await read('v2/GetAccountResponse.json', true);
    const hasUserId = !!response?.properties?.userId;
    supportsWorkspaceRoutingReady &&= hasUserId;
    supportsStartupWorkspaceRouting = accountUpdateHasNoReason && hasUserId && !!response?.properties?.workspaceRouting;
    if (supportsWorkspaceRoutingReady || supportsStartupWorkspaceRouting) {
      // Internal corroboration only. Keep account/read out of public fields and methods.
      params.set('account/read', compilePart(compile, client, part));
      results.set('account/read', compile(response));
    }
  }
  if (!fields.has('thread/read')) throw new Error('Installed protocol lacks thread/read');
  const initialize = resolve(client, clientVariants.find(v => methodOf(v) === 'initialize')?.properties?.params);
  const capabilities = resolve(client, initialize?.properties?.capabilities);
  const supportsOpenaiFormElicitation = requests.has('mcpServer/elicitation/request') &&
    (capabilities?.anyOf ?? capabilities?.oneOf ?? [capabilities]).some(part =>
      resolve(client, part)?.properties?.mcpServerOpenaiFormElicitation?.type === 'boolean');
  return {
    schemaSha256: fingerprint.digest('hex'), fields, methods: [...fields.keys()],
    approvals: Object.keys(approvalFiles).filter(method => requests.has(method)), events: [...events.keys()],
    supportsUserInput: requests.has(userInputRequest),
    ...(ownerBrowser && { supportsOwnerBrowser: requests.has(ownerBrowserRequest) }),
    supportsOpenaiFormElicitation, supportsWorkspaceRoutingReady, supportsStartupWorkspaceRouting,
    supportsCollaborationMode: supportsCollaborationMode(fields),
    supportsApprovalsReviewer: (method, reviewer) => {
      const schema = reviewerSchemas.get(method);
      return !!schema && validate(compilePart(compile, client, schema), reviewer);
    },
    initialization: result => !!initialized && validate(initialized, result),
    params: (m, p) => params.has(m) && validate(params.get(m), p),
    result: (m, r) => results.has(m) && validate(results.get(m), r),
    knowsNotification: m => nativeEvents.has(m),
    notification: (m, p) => events.has(m) && validate(events.get(m), p),
    notificationError: m => {
      const error = events.get(m)?.errors?.[0];
      return error && {
        schemaKeyword: error.keyword,
        schemaField: error.keyword === 'required' ? error.params?.missingProperty : error.instancePath?.split('/').at(-1)
      };
    },
    knowsRequest: m => serverVariants.has(m),
    request: (m, p) => requests.has(m) && validate(requests.get(m), p),
    reply: (m, r) => replies.has(m) && validate(replies.get(m), r)
  };
}
