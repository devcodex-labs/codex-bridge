import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { bridgeVersion, readDeployment } from './deployment.mjs';
export function productionBrowserApproval(interactive, approvalPolicy) {
  return { bridgeOptions: { browserApprovals: Boolean(interactive) && approvalPolicy !== 'never' } };
}

const exec = promisify(execFile);
const configFields = new Set(['host', 'port', 'allowedRoots', 'codexExecutable', 'sandbox', 'approvalPolicy', 'approvalsReviewer', 'workspaceWrite', 'defaultModel', 'defaultReasoningEffort', 'tempArtifactsDir']);
const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/;

export function userDataRoot() {
  const parent = process.platform === 'win32'
    ? process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local')
    : path.join(homedir(), '.local', 'share');
  return path.join(parent, 'CodexBridge');
}

async function canonicalDataRoot(directory) {
  try {
    return await realpath(directory);
  } catch (error) {
    const parent = path.dirname(directory);
    if (error.code !== 'ENOENT' || parent === directory) throw new Error('Invalid local Bridge data directory');
    return path.join(await canonicalDataRoot(parent), path.basename(directory));
  }
}

async function readConfig(file, optional) {
  let config, resolved;
  try {
    resolved = await realpath(file);
    config = JSON.parse(await readFile(resolved, 'utf8'));
  } catch (error) {
    if (!optional || resolved || error.code !== 'ENOENT') throw new Error('Cannot read the local Bridge JSON configuration');
    // An existing dangling link is an invalid configuration, not an absent default.
    const entry = await lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw new Error('Cannot read the local Bridge JSON configuration');
    });
    if (entry) throw new Error('Cannot read the local Bridge JSON configuration');
    config = {};
  }
  const { isSandboxMode, localPath } = await import('./boundary.mjs');
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Invalid local Bridge configuration fields');
  }
  const unknownField = Object.keys(config).find(key => !configFields.has(key));
  if (unknownField !== undefined) throw new Error(`Invalid local Bridge configuration field: ${JSON.stringify(unknownField)}`);
  const { host = '127.0.0.1', port = 8765, allowedRoots, codexExecutable, sandbox = 'read-only',
    approvalPolicy, approvalsReviewer, workspaceWrite, defaultModel, defaultReasoningEffort = 'high', tempArtifactsDir } = config;
  if (host !== '127.0.0.1' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Bridge requires the IPv4 loopback address and a valid port');
  }
  if (codexExecutable !== undefined && (typeof codexExecutable !== 'string' || !path.isAbsolute(codexExecutable))) {
    throw new Error('Configure an absolute path to the local native Codex executable');
  }
  if (allowedRoots !== undefined && (!Array.isArray(allowedRoots) || allowedRoots.length < 1 || allowedRoots.length > 32 ||
      !allowedRoots.every(root => typeof root === 'string' && path.isAbsolute(root)))) {
    throw new Error('Configure 1–32 absolute authorized project directories');
  }
  if (!isSandboxMode(sandbox)) throw new Error('Invalid local sandbox policy');
  if (allowedRoots === undefined && sandbox !== 'read-only') {
    throw new Error(`Configure explicit authorized project directories for ${sandbox}`);
  }
  if (approvalPolicy !== undefined && !['on-request', 'never'].includes(approvalPolicy)) {
    throw new Error('Invalid local approvalPolicy; expected on-request or never');
  }
  if (approvalsReviewer !== undefined && !['user', 'auto_review'].includes(approvalsReviewer)) {
    throw new Error('Invalid local approvalsReviewer; expected user or auto_review');
  }
  if (approvalsReviewer === 'auto_review' && approvalPolicy === 'never') {
    throw new Error('Invalid local approvalsReviewer; auto_review requires approvalPolicy on-request');
  }
  if (workspaceWrite !== undefined) {
    if (sandbox !== 'workspace-write') throw new Error('Invalid local workspaceWrite; requires the workspace-write sandbox');
    if (!workspaceWrite || typeof workspaceWrite !== 'object' || Array.isArray(workspaceWrite) ||
        Object.keys(workspaceWrite).some(key => key !== 'networkAccess')) throw new Error('Invalid local workspaceWrite fields');
    if (Object.hasOwn(workspaceWrite, 'networkAccess') && typeof workspaceWrite.networkAccess !== 'boolean') {
      throw new Error('Invalid local workspaceWrite.networkAccess; expected a boolean');
    }
  }
  if (defaultModel !== undefined && (typeof defaultModel !== 'string' || !defaultModel.length ||
      defaultModel.length > 256 || /[\s\u0000-\u001f\u007f]/u.test(defaultModel))) {
    throw new Error('Invalid local defaultModel; expected a model identifier');
  }
  if (typeof defaultReasoningEffort !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(defaultReasoningEffort)) {
    throw new Error('Invalid local defaultReasoningEffort; use a reasoning effort advertised by model/list');
  }
  let artifactsDirectory;
  if (tempArtifactsDir !== undefined) {
    try {
      if (typeof tempArtifactsDir !== 'string' || /[\u0000-\u001f\u007f]/u.test(tempArtifactsDir)) throw new Error();
      artifactsDirectory = path.normalize(localPath(tempArtifactsDir));
    } catch {
      throw new Error('Invalid local tempArtifactsDir; expected an absolute local directory path');
    }
  }
  return { resolved, port, allowedRoots, codexExecutable, sandbox, approvalPolicy, approvalsReviewer,
    networkAccess: workspaceWrite?.networkAccess ?? false, defaultModel, defaultReasoningEffort, tempArtifactsDir: artifactsDirectory };
}

export async function loadStartupConfig(configArgument, cwd = process.cwd()) {
  let dataRoot = userDataRoot();
  const windows = process.platform === 'win32';
  if (windows) {
    const { localPath } = await import('./boundary.mjs');
    try {
      localPath(dataRoot);
      dataRoot = localPath(await canonicalDataRoot(dataRoot));
    } catch {
      throw new Error('Invalid local Bridge data directory');
    }
  }
  if (configArgument !== undefined && !configArgument) throw new Error('Invalid local Bridge configuration path');
  if (windows && configArgument && /^(?:[A-Za-z]:(?![\\/])|[\\/](?![\\/]))/.test(configArgument)) {
    throw new Error('Invalid local Bridge configuration path; use an absolute or caller-relative path');
  }
  const configPath = path.resolve(cwd, configArgument ?? (windows ? path.join(dataRoot, 'config.json') : 'config.local.json'));
  const { resolved, ...config } = await readConfig(configPath, configArgument === undefined);
  const defaultPath = windows ? path.join(dataRoot, 'config.json') : null;
  // Keep the default instance stable when its optional file is created or removed.
  const resolvedDefault = windows && resolved && await realpath(defaultPath).catch(() => null);
  const instancePath = configArgument === undefined || configPath === defaultPath || (resolved && resolved === resolvedDefault)
    ? null : resolved;
  const instanceId = windows ? createHash('sha256').update(JSON.stringify([dataRoot, instancePath, config.port])).digest('hex') : undefined;
  return { config, configPath: configArgument === undefined ? undefined : configPath, dataRoot, instanceId };
}

async function defaultWorkspace() {
  const data = path.dirname(userDataRoot());
  const subdirectory = path.join('CodexBridge', 'workspace');
  const directory = path.join(data, subdirectory);
  try {
    if (!path.isAbsolute(directory)) throw new Error();
    await mkdir(directory, { recursive: true });
    const resolved = await realpath(directory);
    const relative = path.relative(await realpath(data), resolved);
    if (relative !== subdirectory && !(process.platform === 'win32' && relative.toLowerCase() === subdirectory.toLowerCase())) throw new Error();
    return resolved;
  } catch {
    throw new Error('Could not prepare the default read-only Bridge workspace');
  }
}

async function nativeProtocol(executable, cwd, { filteredEnvironment, pinNativeExecutable, verifyNativeExecutable, loadProtocol }) {
  const directory = await mkdtemp(path.join(tmpdir(), 'codex-bridge-schema-'));
  const options = { cwd, env: filteredEnvironment(), timeout: 30000, maxBuffer: 65536, windowsHide: true };
  try {
    const pinned = await pinNativeExecutable(executable, options);
    const command = ['app-server', 'generate-json-schema'];
    const help = await exec(executable, [...command, '--help'], options).catch(() => null);
    if (/^\s*(?:-\w,\s*)?--experimental(?:\s|$)/m.test(help?.stdout ?? '')) command.push('--experimental');
    try {
      await exec(executable, [...command, '--out', directory], options);
    } catch {
      throw new Error('Could not generate the installed Codex protocol schema');
    }
    const protocol = await loadProtocol(directory);
    await verifyNativeExecutable(executable, pinned, options);
    return { pinned, protocol };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function confirmationDetails(sanitize, { method, params, result }, indent) {
  return JSON.stringify(sanitize({ method, params, result }), null, indent).replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, c =>
    '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

// The command line contains only this fixed loader. The first pipe line is the
// verified startup snapshot. The script reads the remaining JSON as data.
const approvalLoader = Buffer.from([
  "$ErrorActionPreference = 'Stop'",
  '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)',
  '$source = [Text.UTF8Encoding]::new($false, $true).GetString([Convert]::FromBase64String([Console]::In.ReadLine()))',
  '& ([ScriptBlock]::Create($source))'
].join('\n'), 'utf16le').toString('base64');

export function windowConfirmation(sanitize, shell, helper, execute = execFile) {
  let busy = false;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:SystemRoot|windir|TEMP|TMP|USERPROFILE)$/i.test(key)));
  return async request => {
    const { expiresAt, signal } = request;
    const deadline = Math.min(Date.now() + 20000, expiresAt);
    if (busy || Date.now() >= deadline || signal.aborted) return false;
    busy = true;
    try {
      const details = confirmationDetails(sanitize, request, 2);
      if (Buffer.byteLength(details) > 65536 || Date.now() >= deadline || signal.aborted) return false;
      // A private pipe and fresh nonce belong to this invocation only. PendingRequests
      // owns the native scope and rechecks the same request and preview before replying.
      const nonce = randomBytes(16).toString('hex');
      const input = JSON.stringify({ details, nonce, expiresAt: deadline });
      return await new Promise(resolve => {
        const child = execute(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', approvalLoader], {
          env, windowsHide: true, timeout: Math.max(1, deadline - Date.now()), maxBuffer: 1024, signal
        }, (error, stdout) => {
          resolve(!error && !signal.aborted && Date.now() < deadline && stdout === nonce);
        });
        child.stdin.on('error', () => {});
        child.stdin.end(helper + '\n' + input, 'utf8');
      });
    } catch { return false; }
    finally { busy = false; }
  };
}

export function localConfirmation(sanitize) {
  let busy = false;
  return async ({ requestHandle, method, params, result, expiresAt, signal }) => {
    const waitMs = Math.min(20000, expiresAt - Date.now());
    if (busy || waitMs <= 0 || signal.aborted || !process.stdin.isTTY || !process.stderr.isTTY) return false;
    busy = true;
    const expected = 'approve ' + requestHandle.slice(-8);
    try {
      return await new Promise(resolve => {
        const reader = createInterface({ input: process.stdin, terminal: false });
        const finish = allowed => {
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
          reader.removeListener('close', cancel);
          reader.close();
          resolve(allowed);
        };
        const cancel = () => finish(false);
        const timer = setTimeout(cancel, waitMs);
        reader.once('line', line => finish(line === expected));
        reader.once('close', cancel);
        reader.once('error', cancel);
        signal.addEventListener('abort', cancel, { once: true });
        const details = confirmationDetails(sanitize, { method, params, result });
        process.stderr.write(`\nCodex native approval (${Math.ceil(waitMs / 1000)}s)\n${details}\nType ${expected} to confirm this request.\n`);
      });
    } finally {
      busy = false;
    }
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--package-check') {
    const { build } = await readDeployment(undefined, { installed: true });
    process.stdout.write(JSON.stringify(build) + '\n');
    return;
  }
  const installed = args[0] === '--installed';
  if (installed) args.shift();
  const launcherConfig = args[0] === '--launcher-config';
  if (launcherConfig) args.shift();
  if (args[0] === '--web-approvals') {
    throw new Error('Usage: --web-approvals is no longer supported. Set approvalPolicy and approvalsReviewer in the Bridge configuration.');
  }
  // The launcher probe already places its optional filename in a dedicated value slot.
  const explicitPath = !launcherConfig && args[0] === '--';
  if (explicitPath) args.shift();
  if (args.length > 1 || args[0] === '--' || (explicitPath && !args.length) ||
      (!launcherConfig && !explicitPath && args[0]?.startsWith('--'))) {
    throw new Error('Usage: node src/index.mjs [[--] local-configuration.json]');
  }
  if (launcherConfig) {
    const { config, configPath, dataRoot, instanceId } = await loadStartupConfig(args[0]);
    const canonicalConfigPath = configPath ? await realpath(configPath) : undefined;
    process.stdout.write(JSON.stringify({ port: config.port, codexExecutable: config.codexExecutable, configPath,
      canonicalConfigPath, localAppData: path.dirname(userDataRoot()), dataRoot, instanceId }) + '\n');
    return;
  }
  const token = process.env.CODEX_BRIDGE_TOKEN;
  if (!tokenPattern.test(token ?? '')) throw new Error('Set CODEX_BRIDGE_TOKEN to an independent random base64url token');
  const { config, instanceId } = await loadStartupConfig(args[0]);
  if (process.env.CODEX_BRIDGE_EXPECT_INSTANCE && process.env.CODEX_BRIDGE_EXPECT_INSTANCE !== instanceId) {
    throw new Error('Invalid local Bridge instance; configuration changed before startup');
  }
  const interactive = process.stdin.isTTY && process.stderr.isTTY;
  const approvalShell = process.env.CODEX_BRIDGE_LOCAL_APPROVAL_PWSH;
  if (approvalShell && (process.platform !== 'win32' || !process.env.CODEX_BRIDGE_EXPECT_INSTANCE ||
      !path.isAbsolute(approvalShell) || path.basename(approvalShell).toLowerCase() !== 'pwsh.exe')) {
    throw new Error('Invalid local Windows approval helper.');
  }
  const { build, approvalHtml, progressHtml, approvalHelper } = await readDeployment(undefined, { installed });
  if (installed && build.state !== 'package-match') {
    throw new Error('Could not verify the installed Bridge package and dependencies. Reinstall the approved package with npm.');
  }
  if (approvalShell && !approvalHelper) throw new Error('Could not verify the local Windows approval helper at startup.');
  const [appServer, boundaryModule, bridgeModule, native, mcp, schema, controllerModule] =
    await Promise.all([
      import('./app-server.mjs'), import('./boundary.mjs'), import('./bridge.mjs'),
      import('./codex-executable.mjs'), import('./mcp.mjs'), import('./protocol.mjs'), import('./native-controller.mjs')
    ]).catch(error => {
      if (installed && ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(error.code)) {
        throw new Error('Could not load installed Bridge dependencies. Reinstall the approved package with npm.');
      }
      throw error;
    });
  const { filteredEnvironment, idKey, spawnAppServer } = appServer;
  const { createBoundary } = boundaryModule;
  const { Bridge, createSanitizer } = bridgeModule;
  const { NativeIdentityError, resolveCodexExecutable, verifyNativeExecutable } = native;
  const { startMcp } = mcp;
  const { NativeController } = controllerModule;
  const browserApproval = productionBrowserApproval(interactive || approvalShell, config.approvalPolicy);
  if (browserApproval.bridgeOptions.browserApprovals && !approvalHtml?.trim()) throw new Error('Cannot read the browser approval resource at startup');
  if (!progressHtml?.trim()) throw new Error('Cannot read the browser progress resource at startup');
  const executable = await resolveCodexExecutable(config.codexExecutable);
  const allowedRoots = config.allowedRoots ?? [await defaultWorkspace()];
  const cwd = await realpath(allowedRoots[0]);
  const { pinned, protocol } = await nativeProtocol(executable, cwd, { ...native, ...schema, filteredEnvironment });
  const nativeIdentity = Object.freeze({ sha256: pinned.sha256, schemaSha256: protocol.schemaSha256 });
  const { sandbox, approvalPolicy, approvalsReviewer, networkAccess, defaultModel, defaultReasoningEffort, tempArtifactsDir } = config;
  if (approvalsReviewer === 'auto_review' && !['thread/start', 'thread/resume', 'turn/start']
    .every(method => protocol.supportsApprovalsReviewer(method, approvalsReviewer))) {
    throw new Error('Installed protocol does not support approvalsReviewer auto_review');
  }
  const boundary = await createBoundary({
    allowedRoots, nativeFields: protocol.fields, sandbox, approvalPolicy, approvalsReviewer, networkAccess, defaultModel, defaultReasoningEffort, tempArtifactsDir
  });
  const sanitize = createSanitizer([token, process.env.CONTROL_PLANE_API_KEY, process.env.OPENAI_API_KEY, process.env.OPENAI_ADMIN_KEY]);
  const confirmLocal = approvalShell ? windowConfirmation(sanitize, approvalShell, approvalHelper) : localConfirmation(sanitize);
  const controller = new NativeController({
    spawnConnection: async signal => {
      const selected = await resolveCodexExecutable(config.codexExecutable).catch(() => {
        throw new NativeIdentityError('native-identity-unavailable');
      });
      if (path.relative(selected, executable)) throw new NativeIdentityError('native-identity-mismatch');
      await verifyNativeExecutable(executable, pinned, { cwd, env: filteredEnvironment(), signal }, true);
      return spawnAppServer({
        executable, cwd: boundary.roots[0], experimentalApi: protocol.supportsCollaborationMode || protocol.supportsStartupWorkspaceRouting,
        openaiFormElicitation: protocol.supportsOpenaiFormElicitation, signal
      });
    },
    verifyIdentity: signal => verifyNativeExecutable(executable, pinned, { signal }),
    makeBridge: connection => new Bridge({ connection, protocol, boundary, idKey, confirmLocal,
      ...browserApproval.bridgeOptions, sanitize, codexVersion: pinned.version, build: { ...build, instanceId }, nativeIdentity }),
    validateInitialization: protocol.initialization,
    reportDisconnect: diagnostic => process.stderr.write(`Native App Server disconnected (${diagnostic.reason}) ${JSON.stringify(diagnostic)}\n`)
  });
  let http;
  let shutdown;
  const shutdownFailed = reason => {
    process.stderr.write(`Codex Bridge shutdown failed (${reason})\n`);
    process.exitCode = 1;
  };
  const stop = () => {
    if (shutdown) return shutdown;
    shutdown = controller.stop().then(result => {
      if (result.state === 'stopped') process.stdout.write('Codex Bridge stopped (native shutdown confirmed)\n');
      else shutdownFailed(result.reason);
    }, () => shutdownFailed('shutdown-close-unconfirmed')).finally(() => {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    });
    http?.close();
    http?.closeAllConnections();
    return shutdown;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    await controller.start();
    if (shutdown) { await shutdown; return; }
    const verified = await readDeployment(undefined, { installed });
    if (JSON.stringify(verified.build) !== JSON.stringify(build) || verified.approvalHtml !== approvalHtml ||
        verified.progressHtml !== progressHtml) {
      throw new Error('Could not verify a stable Bridge deployment during startup. Retry after the checkout or install finishes.');
    }
    http = await startMcp({ capture: () => controller.capture(), token, port: config.port,
      approvalHtml, progressHtml });
    if (shutdown) { http.close(); http.closeAllConnections(); await shutdown; return; }
    http.on('error', () => {
      process.stderr.write('Bridge loopback listener failed\n');
      process.exitCode = 1;
      stop();
    });
    process.stdout.write(`Codex Bridge ready at http://127.0.0.1:${config.port}/mcp (Bridge ${bridgeVersion}, ${pinned.version})\n`);
    process.stdout.write(`Authorized directories (${boundary.sandbox}): ${JSON.stringify(boundary.roots)}\n`);
  } catch (error) {
    await stop();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    // Errors from exec, filesystem paths, or HTTP internals can contain local configuration.
    const safe = /^(?:Usage:|Cannot read|Invalid local|Bridge requires|Configure |Set CODEX_BRIDGE_TOKEN|The configured|Could not|Cannot load generated|Installed protocol|Invalid native initialization|Native )/;
    const detail = error.code === 'EADDRINUSE' ? 'Loopback port is already in use'
      : safe.test(error.message) ? error.message : 'Check the local configuration, native executable and listener';
    process.stderr.write(`Codex Bridge startup failed. ${detail}\n`);
    process.exitCode = 1;
  });
}
