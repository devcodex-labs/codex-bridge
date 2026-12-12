import { execFile, spawn } from 'node:child_process';
import { writeSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findOnPath, LauncherError } from '../config.mjs';
import { extractWith } from '../runtime.mjs';
import { readState, replaceState, runDirectory, writeExclusive } from '../state.mjs';
import { checkedPid, checkLockFile, runEditor, sameProcess, waitChild } from './common.mjs';

const helperFile = fileURLToPath(new URL('./windows.ps1', import.meta.url));
const listenerDiagnosticFlag = 'CODEX_BRIDGE_TEST_WINDOWS_LISTENER_DIAGNOSTICS';
const powerShellDiagnosticPrefix = 'codex-bridge-listener-ps ';
const systemEnvironment = (listenerDiagnostics = false) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|systemdrive|comspec|localappdata|appdata|userprofile|programfiles|temp|tmp)$/i.test(key))),
  ...(listenerDiagnostics && { [listenerDiagnosticFlag]: '1' })
});

const listenerDiagnosticFields = {
  start: [], 'module-start': [], module: ['found', 'source', 'moduleName', 'version', 'elapsedMs'],
  'query-start': [], 'query-end': ['elapsedMs', 'count', 'match'],
  'query-error': ['elapsedMs', 'exceptionType', 'fullyQualifiedErrorId', 'categoryInfo', 'commandName', 'message']
};
const diagnosticValues = {
  source: ['NetTCPIP', 'other'],
  moduleName: ['NetTCPIP', 'other'],
  match: ['match', 'no-match', 'multiple', 'address-mismatch', 'owner-mismatch'],
  exceptionType: ['Microsoft.Management.Infrastructure.CimException', 'System.Management.Automation.CommandNotFoundException',
    'System.Management.Automation.CmdletInvocationException', 'System.Management.Automation.ParameterBindingException',
    'System.Management.Automation.RuntimeException', 'System.UnauthorizedAccessException', 'other'],
  categoryInfo: ['NotSpecified', 'ObjectNotFound', 'InvalidArgument', 'InvalidOperation', 'PermissionDenied',
    'SecurityError', 'ResourceUnavailable', 'OperationTimeout', 'ConnectionError', 'MetadataError', 'Other'],
  commandName: ['Get-NetTCPConnection', 'other'],
  message: ['No listener matched the query.', 'Access denied.', 'Listener query command unavailable.',
    'Listener query timed out.', 'Listener query service unavailable.', 'PowerShell listener query failed.']
};

function validDiagnosticValue(key, value) {
  if (value === null) return ['source', 'moduleName', 'version', 'commandName'].includes(key);
  if (key === 'found') return typeof value === 'boolean';
  if (key === 'count' || key === 'elapsedMs') return Number.isInteger(value) && value >= 0 && value <= 300000;
  if (typeof value !== 'string' || value.length > 240 || /[^\x20-\x7e]/.test(value)) return false;
  if (key === 'version') return /^\d{1,5}(?:\.\d{1,5}){1,3}$/.test(value);
  if (key === 'fullyQualifiedErrorId') {
    return /^(?:CmdletizationQuery_NotFound(?:_(?:LocalPort|LocalAddress|State|OwningProcess))?,Get-NetTCPConnection|HRESULT 0x[0-9A-F]{8},Get-NetTCPConnection|CommandNotFoundException|other)$/i.test(value);
  }
  return diagnosticValues[key]?.includes(value) ?? false;
}

export function parseListenerDiagnostics(stderr) {
  const events = [];
  for (const line of String(stderr).split(/\r?\n/)) {
    if (events.length === 8) break;
    if (!line.startsWith(powerShellDiagnosticPrefix) || line.length > 1024) continue;
    let event;
    try { event = JSON.parse(line.slice(powerShellDiagnosticPrefix.length)); } catch { continue; }
    if (typeof event?.stage !== 'string' || !Object.hasOwn(listenerDiagnosticFields, event.stage)) continue;
    const fields = listenerDiagnosticFields[event.stage].filter(key => validDiagnosticValue(key, event[key]));
    events.push({ stage: event.stage, ...Object.fromEntries(fields.map(key => [key, event[key]])) });
  }
  return events;
}

function writeListenerDiagnostic(started, outcome, child, error, stdout = '', stderr = '') {
  try {
    const knownErrors = ['ENOENT', 'EACCES', 'EPERM', 'EINVAL', 'ENOMEM', 'EAGAIN', 'EBUSY', 'EIO', 'UNKNOWN',
      'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', 'ETIMEDOUT', 'platform-dependency-missing'];
    const code = error?.code;
    const signal = error?.signal ?? child?.signalCode;
    writeSync(2, 'codex-bridge-listener ' + JSON.stringify({
      operation: 'listener', outcome, elapsedMs: Math.round(performance.now() - started),
      error: error ? { code: Number.isSafeInteger(code) || knownErrors.includes(code) ? code : code == null ? null : 'other' } : null,
      killed: (error?.killed ?? child?.killed) === true,
      signal: ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGBREAK', 'SIGHUP', 'SIGABRT', 'SIGQUIT'].includes(signal) ? signal : null,
      exitCode: child?.exitCode ?? (Number.isSafeInteger(code) ? code : null),
      stdoutBytes: Buffer.isBuffer(stdout) ? stdout.length : Buffer.byteLength(stdout),
      stderrBytes: Buffer.isBuffer(stderr) ? stderr.length : Buffer.byteLength(stderr),
      powershell: parseListenerDiagnostics(stderr)
    }) + '\n');
  } catch { /* Diagnostics must not change the listener result. */ }
}

async function systemExe(name) {
  const root = process.env.SystemRoot;
  if (!root || !path.isAbsolute(root)) throw new LauncherError('system-directory-unavailable');
  const expected = path.join(root, 'System32', name);
  const actual = await realpath(expected).catch(() => '');
  if (!actual || path.relative(expected, actual) || !(await stat(actual)).isFile()) throw new LauncherError('platform-dependency-missing', name);
  return actual;
}

async function pwsh() {
  const fallback = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
  const executable = await findOnPath('pwsh.exe') ?? await realpath(fallback).catch(() => '');
  if (!executable || path.basename(executable).toLowerCase() !== 'pwsh.exe') {
    throw new LauncherError('platform-dependency-missing', 'Install PowerShell 7');
  }
  return executable;
}

const argumentsFor = operation => ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', helperFile, operation];
async function helper(operation, input, timeout = 8000) {
  const diagnostic = operation === 'listener' && process.env[listenerDiagnosticFlag] === '1';
  const started = diagnostic ? performance.now() : undefined;
  const executable = await pwsh().catch(error => {
    if (diagnostic) writeListenerDiagnostic(started, 'child-start-error', null, error);
    throw error;
  });
  return new Promise((resolve, reject) => {
    let child;
    const finish = (error, stdout, stderr) => {
      if (error) {
        if (diagnostic) {
          // execFile can report its own timeout as killed with no numeric exit code.
          const timedOut = error.code === 'ETIMEDOUT' || (error.killed === true && error.code == null);
          const outcome = timedOut ? 'timeout' : !child?.pid ? 'child-start-error' :
            Number.isInteger(error.code) ? 'nonzero-exit' : 'child-execution-error';
          writeListenerDiagnostic(started, outcome, child, error, stdout, stderr);
        }
        reject(new LauncherError(operation + '-unavailable'));
        return;
      }
      let result;
      try { result = JSON.parse(stdout); } catch {
        if (diagnostic) writeListenerDiagnostic(started, 'json-parse-error', child, null, stdout, stderr);
        reject(new LauncherError(operation + '-unavailable'));
        return;
      }
      if (diagnostic) writeListenerDiagnostic(started, result === true ? 'json-true' : result === false ? 'json-false' : 'json-other',
        child, null, stdout, stderr);
      resolve(result);
    };
    try {
      child = execFile(executable, argumentsFor(operation), { env: systemEnvironment(diagnostic), windowsHide: true,
        timeout, maxBuffer: 65536, ...(diagnostic && { encoding: 'buffer' }) }, finish);
    } catch (error) {
      if (diagnostic) writeListenerDiagnostic(started, 'child-start-error', null, error);
      throw error;
    }
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input) + '\n');
  });
}

async function identity(pid) {
  if (!checkedPid(pid)) return null;
  const owner = await helper('identity', { pid });
  if (owner) owner.image = await realpath(owner.image);
  return owner;
}

async function workerIdentity(pid, descriptor) {
  const owner = await helper('worker-identity', { pid, path: descriptor });
  if (owner) owner.image = await realpath(owner.image);
  return owner;
}

async function listener(owner, port, executable) {
  if (!sameProcess(owner, await identity(owner.pid)) || path.relative(executable, owner.image)) return false;
  return await helper('listener', { pid: owner.pid, port }, 15000) && sameProcess(owner, await identity(owner.pid));
}

async function lock(file, timeout = 0) {
  await checkLockFile(file);
  const child = spawn(await pwsh(), argumentsFor('lock'), { env: systemEnvironment(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const closed = waitChild(child);
  child.stdin.on('error', () => {});
  child.stdin.write(JSON.stringify({ path: file, timeout }) + '\n');
  const response = new Promise(resolve => child.stdout.once('data', chunk => resolve(chunk.toString().trim() === 'locked')));
  let timer;
  try {
    const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(false), timeout + 8000); });
    const acquired = await Promise.race([response, deadline, closed.then(() => false)]);
    if (!acquired) throw new LauncherError('instance-busy');
    return async () => {
      child.stdin.end();
      await closed;
    };
  } catch (error) {
    child.stdin.destroy();
    child.kill();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function schedule(instance, action, input) {
  const descriptor = path.join(instance.directory, 'autostart-input.json');
  const saved = await readState(descriptor, { optional: true });
  const selected = input ?? saved;
  const definition = selected && { node: selected.node, cwd: path.dirname(selected.entry),
    arguments: [selected.entry, '--autostart-windows', descriptor].map(value => '"' + value + '"').join(' ') };
  if (action === 'enable') {
    if (saved && ['node', 'entry', 'instanceId', 'configPath'].some(key => saved[key] !== input[key])) {
      throw new LauncherError('owner-unknown');
    }
    if (saved && await helper('autostart', { action: 'status', definition, name: 'CodexBridge-' + instance.instanceId }) === 'mismatch') {
      throw new LauncherError('owner-unknown');
    }
    if (!saved) await writeExclusive(descriptor, input);
    else await replaceState(descriptor, input);
  }
  return helper('autostart', { action, definition, name: 'CodexBridge-' + instance.instanceId }, 15000);
}

export const windows = {
  identity, listener, sameProcess, lock, workerIdentity,
  matchesManaged: (service, owner) => service.pid === owner?.pid,
  inspectWorkerWithoutDescriptor: true,
  privatePrefix: (prefix, packageRoot) => helper('private-prefix', { prefix, packageRoot }),
  prerequisites: async () => { await pwsh(); },
  async containForeground() {
    const owner = await identity(process.pid);
    if (!owner || !await helper('attach-job', owner, 15000)) throw new LauncherError('job-unavailable');
  },
  prepareManaged: async () => { await pwsh(); },
  async startManaged(instance, input, file) { return helper('worker', { path: file }, 15000); },
  async inspectManaged(instance, record) {
    if (!record?.worker) return [];
    const live = await workerIdentity(record.worker.pid, path.join(runDirectory(instance, record.runId), 'worker.json'));
    if (live && !sameProcess(live, record.worker)) throw new LauncherError('owner-unknown');
    return [{ mode: record.mode, idle: !live, pid: record.owner?.pid, worker: live }];
  },
  async stopManaged(instance, record) {
    if (!record.worker || !await helper('kill-worker', { ...record.worker,
      path: path.join(runDirectory(instance, record.runId), 'worker.json') }, 20000)) throw new LauncherError('stop-unconfirmed');
  },
  inspectAutostart: instance => schedule(instance, 'status'),
  async notify(instance, state) {
    if (await schedule(instance, 'status') === 'enabled') await helper('notice', { state }, 15000);
  },
  async setAutostart(instance, enabled, input) {
    if (await schedule(instance, enabled ? 'enable' : 'disable', input) !== (enabled ? 'enabled' : 'disabled')) {
      throw new LauncherError('owner-unknown');
    }
  },
  findEditor: () => systemExe('notepad.exe'),
  openEditor: (editor, file) => runEditor(editor, [file], { detached: true }),
  async approvalCapability(mode) { return mode === 'foreground' ? !!process.stdin.isTTY && !!process.stderr.isTTY : !!await pwsh(); },
  approvalShell: pwsh,
  async dependencies() { await Promise.all([pwsh(), systemExe('tar.exe')]); },
  extractMember: async (archive, member, destination, limit) =>
    extractWith(await systemExe('tar.exe'), ['-xOf', archive, member], destination, limit),
  protect: value => helper('protect', { value: JSON.stringify(value) }),
  async unprotect(value) { return JSON.parse(await helper('unprotect', { value })); }
};
