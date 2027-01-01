import path from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';

const queryFields = {
  'thread/list': ['cwd', 'cursor', 'limit'],
  'thread/read': ['threadId', 'includeTurns'],
  'thread/goal/get': ['threadId'],
  'thread/loaded/list': ['cursor', 'limit'],
  'model/list': ['cursor', 'limit', 'includeHidden'],
  'collaborationMode/list': [],
  'thread/turns/list': ['threadId', 'cursor', 'limit', 'sortDirection', 'itemsView'],
  'thread/items/list': ['threadId', 'turnId', 'cursor', 'limit', 'sortDirection']
};
const callFields = {
  'thread/start': ['cwd', 'ephemeral'],
  'thread/resume': ['threadId'],
  'thread/unsubscribe': ['threadId'],
  'turn/start': ['threadId', 'input', 'model', 'effort', 'collaborationMode'],
  'turn/steer': ['threadId', 'expectedTurnId', 'input'],
  'turn/interrupt': ['threadId', 'turnId']
};
export const queryMethods = Object.freeze(Object.keys(queryFields));
export const callMethods = Object.freeze(Object.keys(callFields));
export const supportsCollaborationMode = fields => fields.has('collaborationMode/list') &&
  fields.get('turn/start')?.has('collaborationMode') === true;
const nativeSandboxTypes = new Map([
  ['read-only', 'readOnly'],
  ['workspace-write', 'workspaceWrite'],
  ['danger-full-access', 'dangerFullAccess']
]);
export const isSandboxMode = mode => nativeSandboxTypes.has(mode);
// Only throw this with Bridge-owned text suitable for public tool errors.
export class BridgeRequestError extends Error {
  constructor(message, code = 'requestRejected') {
    super(message);
    this.code = code;
  }
}
const fail = (message, code) => { throw new BridgeRequestError(message, code); };
function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
function only(value, fields) {
  if (!object(value) || Object.keys(value).some(key => !fields.includes(key))) fail('Unsupported parameter');
}
function text(value, maximum = 512) {
  if (typeof value !== 'string' || !value.length || value.length > maximum || value.includes('\0')) fail('Invalid string parameter');
  return value;
}
function input(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) fail('Invalid turn input');
  return value.map(item => {
    only(item, ['type', 'text']);
    if (item.type !== 'text') fail('Only native text input is enabled');
    const content = item.text;
    // The installed App Server enforces its own aggregate character limit.
    if (typeof content !== 'string' || !content.length || content.includes('\0') || !content.isWellFormed()) {
      fail('Invalid string parameter');
    }
    return { type: 'text', text: content };
  });
}

function selection(value, name, maximum, nullable = true) {
  if (nullable && value === null) return null;
  if (value === 'hight' && (name === 'effort' || name === 'reasoning_effort')) {
    fail('Invalid effort "hight". Did you mean "high"? Check model/list for supported efforts');
  }
  if (/[\s\u0000-\u001f\u007f]/u.test(text(value, maximum))) fail('Invalid ' + name);
  return value;
}

function turnSettings(params, supportsMode) {
  const overrides = {};
  if (Object.hasOwn(params, 'model')) overrides.model = selection(params.model, 'model', 256);
  if (Object.hasOwn(params, 'effort')) overrides.effort = selection(params.effort, 'effort', 64);
  if (!Object.hasOwn(params, 'collaborationMode')) return overrides;
  if (!supportsMode) fail('Collaboration modes are unsupported by the installed protocol');
  only(params.collaborationMode, ['mode', 'settings']);
  const { mode, settings } = params.collaborationMode;
  if (mode !== 'plan' && mode !== 'default') fail('Invalid collaboration mode');
  only(settings, ['model', 'reasoning_effort', 'developer_instructions']);
  if (Object.hasOwn(settings, 'developer_instructions') && settings.developer_instructions !== null) {
    fail('Collaboration mode requires built-in developer instructions');
  }
  const hasModel = Object.hasOwn(settings, 'model'), hasEffort = Object.hasOwn(settings, 'reasoning_effort');
  if (hasModel && Object.hasOwn(overrides, 'model') && settings.model !== overrides.model) fail('Conflicting model');
  if (hasEffort && Object.hasOwn(overrides, 'effort') && settings.reasoning_effort !== overrides.effort) fail('Conflicting effort');
  const model = selection(hasModel ? settings.model : overrides.model, 'collaboration model', 256, false);
  const effort = hasEffort ? selection(settings.reasoning_effort, 'reasoning_effort', 64) : overrides.effort;
  return { collaborationMode: { mode, settings: {
    model, ...(effort !== undefined && { reasoning_effort: effort }), developer_instructions: null
  } } };
}
// Windows device/UNC/drive-relative/ADS paths are not accepted in V1.
export function localPath(value, platform = process.platform) {
  text(value, 4096);
  if (platform === 'win32') {
    if (!/^[A-Za-z]:[\\/](?![\\/])/.test(value) || /[:<>"|?*]/.test(value.slice(2))) fail('Expected a local absolute Windows directory');
    if (value.slice(3).split(/[\\/]/).some(s => s !== '.' && s !== '..' && /[. ]$/.test(s))) fail('Ambiguous Windows path');
  } else if (!path.posix.isAbsolute(value)) fail('Expected an absolute directory');
  return value;
}
async function canonicalDirectory(value) {
  const resolved = await realpath(localPath(value));
  localPath(resolved);
  if (!(await stat(resolved)).isDirectory()) fail('Expected an existing directory');
  return resolved;
}

// The approval proof must also be checkable immediately before the native reply is written.
export function localCommandCwd(environments, admittedCwd, commandCwd) {
  if (!Array.isArray(environments) || environments.length !== 1) return;
  const [env] = environments;
  if (env?.environmentId !== 'local' || !Array.isArray(env.runtimeWorkspaceRoots) ||
      env.runtimeWorkspaceRoots.length !== 1) return;
  const canonical = value => localPath(realpathSync.native(localPath(value)));
  try {
    if (canonical(env.cwd) !== admittedCwd || canonical(env.runtimeWorkspaceRoots[0]) !== admittedCwd) return;
    const cwd = canonical(commandCwd);
    const relative = path.relative(admittedCwd, cwd);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return;
    if (statSync(cwd).isDirectory()) return cwd;
  } catch { /* Missing, ambiguous or inaccessible local paths cannot authorize the command. */ }
}

// nativeFields is derived from the installed version's generated schema by the caller.
// The boundary never grants capabilities merely because an upstream method exists.
export async function createBoundary({ allowedRoots, nativeFields, sandbox = 'read-only', approvalPolicy = 'on-request',
  approvalsReviewer = 'user', networkAccess = false, defaultModel, defaultReasoningEffort, tempArtifactsDir }) {
  const sandboxType = nativeSandboxTypes.get(sandbox);
  if (!sandboxType) fail('Invalid local sandbox policy');
  if (!Array.isArray(allowedRoots) || !allowedRoots.length || allowedRoots.length > 32) fail('Configure 1–32 explicit project directories');
  if (!(nativeFields instanceof Map)) fail('Installed protocol capabilities required');
  if (networkAccess && !['thread/start', 'thread/resume'].every(method => nativeFields.get(method)?.has('config'))) {
    fail('Installed protocol does not support workspaceWrite.networkAccess');
  }
  if (defaultModel !== undefined && !nativeFields.get('thread/start')?.has('model')) {
    fail('Installed protocol does not support defaultModel');
  }
  if (defaultReasoningEffort !== undefined && !nativeFields.get('thread/start')?.has('config')) {
    fail('Installed protocol does not support defaultReasoningEffort');
  }
  const roots = Object.freeze([...new Set(await Promise.all(allowedRoots.map(canonicalDirectory)))]);
  function isAllowedDirectory(canonical) {
    // Both paths are canonical. Include the separator so a sibling with the same prefix cannot match.
    return roots.some(root => canonical === root || canonical.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
  }
  async function directory(value) {
    let canonical;
    try { canonical = await canonicalDirectory(value); } catch { fail('Directory not authorized', 'scopeRejected'); }
    if (!isAllowedDirectory(canonical)) fail('Directory not authorized', 'scopeRejected');
    return canonical;
  }
  function isCurrentDirectory(cwd) {
    try {
      const canonical = localPath(realpathSync.native(localPath(cwd)));
      return canonical === cwd && isAllowedDirectory(canonical) && statSync(cwd).isDirectory();
    } catch { return false; }
  }
  async function scope(thread, expectedId) {
    if (!object(thread) || thread.id !== expectedId || thread.ephemeral === true) fail('Thread not authorized', 'scopeRejected');
    return directory(thread.cwd);
  }
  const native = (method, params) => {
    const fields = nativeFields.get(method);
    if (!(fields instanceof Set) || Object.keys(params).some(key => !fields.has(key))) fail('Method or field unsupported by installed protocol');
    return params;
  };
  const collaborationSupported = supportsCollaborationMode(nativeFields);
  const methodFields = {
    'thread/list': ['cwd', 'currentAccountOnly'],
    'thread/read': ['threadId', 'includeTurns'],
    'thread/goal/get': ['threadId'],
    'thread/loaded/list': [],
    'model/list': [],
    ...(collaborationSupported && { 'collaborationMode/list': [] }),
    'thread/turns/list': ['threadId'],
    'thread/items/list': ['threadId', 'turnId'],
    'thread/start': ['cwd', 'ephemeral', 'sandbox', 'approvalPolicy'],
    'thread/resume': ['threadId', 'cwd', 'sandbox', 'approvalPolicy'],
    'thread/unsubscribe': ['threadId'],
    'turn/start': ['threadId', 'input', 'cwd', 'sandboxPolicy', 'approvalPolicy'],
    'turn/steer': ['threadId', 'expectedTurnId', 'input'],
    'turn/interrupt': ['threadId', 'turnId']
  };
  const methods = Object.freeze(Object.entries(methodFields).filter(([method, required]) => {
    const fields = nativeFields.get(method);
    return fields instanceof Set && required.every(key => fields.has(key));
  }).map(([method]) => method));
  const reviewer = method => nativeFields.get(method)?.has('approvalsReviewer') ? { approvalsReviewer } : {};
  function policy(method) {
    const settings = { sandbox, approvalPolicy, ...reviewer(method) };
    if (sandbox === 'workspace-write' && nativeFields.get(method)?.has('config')) {
      settings.config = { 'sandbox_workspace_write.network_access': networkAccess };
    }
    return settings;
  }
  function turnPolicy() {
    if (sandbox === 'danger-full-access') return { type: sandboxType };
    if (sandbox === 'read-only') return { type: sandboxType, networkAccess: false };
    return { type: sandboxType, writableRoots: [], networkAccess, excludeTmpdirEnvVar: true, excludeSlashTmp: true };
  }
  async function prepare(kind, method, params = {}, resolveThread, { readOnlyTurn = false } = {}) {
    const fields = kind === 'query' ? queryFields : kind === 'call' ? callFields : null;
    if (!fields || !Object.hasOwn(fields, method) || !nativeFields.has(method)) fail('Method not allowed');
    if (method === 'thread/start' && object(params) && Object.hasOwn(params, 'sandbox')) {
      fail('Unsupported parameter for thread/start. The local Bridge policy controls sandbox. Only cwd and optional ephemeral: false are accepted. Check bridge/status and stop unless the effective local sandbox meets the requested permissions.');
    }
    only(params, fields[method]);
    const p = { ...params };
    if (Object.hasOwn(p, 'cursor')) text(p.cursor, 4096);
    if (Object.hasOwn(p, 'limit') && (!Number.isInteger(p.limit) || p.limit < 1 || p.limit > 100)) fail('Invalid limit');
    if (Object.hasOwn(p, 'includeTurns') && typeof p.includeTurns !== 'boolean') fail('Invalid includeTurns');
    if (Object.hasOwn(p, 'turnId')) text(p.turnId);
    if (method === 'thread/start') {
      if (Object.hasOwn(p, 'ephemeral') && p.ephemeral !== false) fail('Persistent threads only');
      const settings = policy(method);
      if (defaultModel !== undefined) settings.model = defaultModel;
      if (defaultReasoningEffort !== undefined) {
        settings.config = { ...settings.config, model_reasoning_effort: defaultReasoningEffort };
      }
      return native(method, { cwd: await directory(p.cwd), ephemeral: false, ...settings });
    }
    if (method === 'thread/list') {
      // Refuse versions which cannot constrain history to the current account and cwd.
      return native(method, { ...p, cwd: await directory(p.cwd), currentAccountOnly: true });
    }
    if (method === 'model/list') {
      if (Object.hasOwn(p, 'includeHidden') && typeof p.includeHidden !== 'boolean') fail('Invalid includeHidden');
      if (nativeFields.get(method).has('includeHidden')) p.includeHidden ??= false;
      return native(method, p);
    }
    if (method === 'collaborationMode/list') {
      if (!collaborationSupported) fail('Method not allowed');
      return native(method, p);
    }
    if (method === 'thread/loaded/list') return native(method, p);
    const settings = method === 'turn/start' ? turnSettings(p, collaborationSupported) : undefined;
    text(p.threadId);
    if (typeof resolveThread !== 'function') fail('Scoped thread metadata required');
    const cwd = await scope(await resolveThread(p.threadId), p.threadId);
    if (method === 'thread/read') return native(method, { ...p, includeTurns: p.includeTurns ?? false });
    if (method === 'thread/resume') return native(method, { threadId: p.threadId, cwd, ...policy(method),
      ...(nativeFields.get(method).has('excludeTurns') && { excludeTurns: true }) });
    if (method === 'thread/turns/list' && nativeFields.get(method).has('itemsView') && !Object.hasOwn(p, 'itemsView')) {
      p.itemsView = 'summary';
    }
    if (method === 'turn/start') {
      return native(method, {
        threadId: p.threadId, input: input(p.input), ...settings, cwd,
        sandboxPolicy: readOnlyTurn ? { type: 'readOnly', networkAccess: false } : turnPolicy(),
        approvalPolicy: readOnlyTurn ? 'never' : approvalPolicy, ...reviewer(method)
      });
    }
    if (method === 'turn/steer') return native(method, { threadId: p.threadId, expectedTurnId: text(p.expectedTurnId), input: input(p.input) });
    if (method === 'turn/interrupt') text(p.turnId);
    return native(method, p);
  }
  // Only call on native responses, never use remote-supplied metadata to admit a Thread.
  async function filterResult(method, params, result, { isAdmitted = () => false, expectedCwd = params.cwd } = {}) {
    if (method === 'thread/list' || method === 'thread/loaded/list') {
      if (!object(result) || !Array.isArray(result.data)) fail('Invalid native list result');
      const data = [];
      for (const entry of result.data) {
        if (method === 'thread/loaded/list') {
          if (typeof entry === 'string' && isAdmitted(entry)) data.push(entry);
        } else {
          try {
            if (await scope(entry, text(entry.id)) === params.cwd) data.push(entry);
          } catch { /* out-of-scope metadata must not leave Bridge */ }
        }
      }
      // Do not copy arbitrary ancillary maps that could include excluded Thread IDs.
      return { data, ...Object.fromEntries(['nextCursor', 'backwardsCursor']
        .filter(key => Object.hasOwn(result, key)).map(key => [key, result[key]])) };
    }
    if (['thread/start', 'thread/resume', 'thread/read'].includes(method)) {
      const expected = method === 'thread/start' ? text(result?.thread?.id) : params.threadId;
      const cwd = await scope(result?.thread, expected);
      if (expectedCwd !== undefined && cwd !== expectedCwd) fail('Native Thread scope mismatch');
    }
    if (method === 'thread/items/list' && params.turnId !== undefined && result.data.some(entry => entry.turnId !== params.turnId)) {
      fail('Native Turn scope mismatch');
    }
    if (method === 'thread/goal/get' && result.goal != null && result.goal.threadId !== params.threadId) {
      fail('Native Goal scope mismatch', 'scopeRejected');
    }
    return result;
  }
  return { directory, isCurrentDirectory, scope, prepare, filterResult, roots, sandbox, sandboxType,
    approvalPolicy, approvalsReviewer, networkAccess, defaultModel, defaultReasoningEffort, tempArtifactsDir, methods };
}
