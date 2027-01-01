import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { bridgeVersion, readDeployment, requireDeployment } from './deployment.mjs';
import { digest } from './launcher/config.mjs';
import { readState, runPattern, instancePattern, stateDirectory } from './launcher/state.mjs';
import { nativeProxySettings } from './launcher/runtime.mjs';
export { loadStartupConfig, userDataRoot } from './launcher/config.mjs';

export function productionBrowserApproval(interactive, approvalPolicy) {
  return { bridgeOptions: { browserApprovals: Boolean(interactive) && approvalPolicy !== 'never' } };
}

const exec = promisify(execFile);
const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/;

async function nativeProtocol(executable, cwd, { filteredEnvironment, pinNativeExecutable, verifyNativeExecutable, loadProtocol, ownerBrowser }, signal) {
  const directory = await mkdtemp(path.join(tmpdir(), 'codex-bridge-schema-'));
  const options = { cwd, env: filteredEnvironment(), timeout: 30000, maxBuffer: 65536, windowsHide: true, signal };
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
    const protocol = await loadProtocol(directory,{ownerBrowser});
    await verifyNativeExecutable(executable, pinned, options);
    return { pinned, protocol };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function checkNativeConfiguration(snapshot, modules, signal, proxySource = process.env) {
  const { config } = snapshot;
  const { codexExecutable: executable, allowedRoots, sandbox, approvalPolicy, approvalsReviewer,
    networkAccess, defaultModel, defaultReasoningEffort, tempArtifactsDir } = config;
  const cwd = await realpath(allowedRoots[0]);
  const { pinned, protocol } = await nativeProtocol(executable, cwd, modules, signal);
  if (pinned.sha256 !== snapshot.nativeHash) throw new Error('Native executable changed before startup');
  if (approvalsReviewer === 'auto_review' && !['thread/start', 'thread/resume', 'turn/start']
    .every(method => protocol.supportsApprovalsReviewer(method, approvalsReviewer))) {
    throw new Error('Installed protocol does not support approvalsReviewer auto_review');
  }
  const proxy = nativeProxySettings(config, proxySource);
  if (proxy.shellExclusions.length && (!protocol.fields.get('config/read')?.has('cwd') ||
      !['thread/start', 'thread/resume'].every(method => protocol.fields.get(method)?.has('config')))) {
    throw new Error('Installed protocol does not support nativeAppServerProxy shell isolation');
  }
  const boundary = await modules.createBoundary({
    allowedRoots, nativeFields: protocol.fields, sandbox, approvalPolicy, approvalsReviewer, networkAccess,
    defaultModel, defaultReasoningEffort, tempArtifactsDir
  });
  return { cwd, executable, pinned, protocol, boundary, proxy };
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
  if (args.length || !process.send) throw new Error('Usage: codex-bridge start or codex-bridge start --foreground');
  const { build, approvalHtml, progressHtml, pageHtml, admissionsHtml, approvalHelper, ubuntuTestPageHtml,
    ubuntuLiveTestPageAvailable, ubuntuOwnerNativeAvailable, installed } = await requireDeployment();
  const signal = AbortSignal.timeout(10000);
  const input = await new Promise((resolve, reject) => {
    process.once('message', resolve);
    process.once('disconnect', reject);
    signal.addEventListener('abort', reject, { once: true });
  });
  const { file, root, token, instanceId, runId, snapshotHash, approvalShell, deviceId } = input ?? {};
  if (!tokenPattern.test(token ?? '') || !instancePattern.test(instanceId ?? '') || !runPattern.test(runId ?? '') ||
      (deviceId !== undefined && !instancePattern.test(deviceId)) || typeof root !== 'string' || typeof file !== 'string' ||
      path.relative(file, path.join(root, 'instances', instanceId, 'runs', runId, 'snapshot.json')) ||
      !await stateDirectory(path.dirname(file), root)) throw new Error('Invalid local Bridge startup request');
  const snapshot = await readState(file);
  if (digest(snapshot) !== snapshotHash || snapshot.build !== build.sha256 ||
      snapshot.instanceId !== instanceId || snapshot.runId !== runId) throw new Error('Invalid local Bridge startup snapshot');
  const { config } = snapshot;
  const interactive = process.stdin.isTTY && process.stderr.isTTY;
  if (approvalShell && (process.platform !== 'win32' || !path.isAbsolute(approvalShell) ||
      path.basename(approvalShell).toLowerCase() !== 'pwsh.exe')) throw new Error('Invalid local Windows approval helper.');
  if (approvalShell && !approvalHelper) throw new Error('Could not verify the local Windows approval helper at startup.');
  const [appServer, boundaryModule, bridgeModule, native, mcp, schema, controllerModule, registryModule, handoffModule] =
    await Promise.all([
      import('./app-server.mjs'), import('./boundary.mjs'), import('./bridge.mjs'),
      import('./codex-executable.mjs'), import('./mcp.mjs'), import('./protocol.mjs'), import('./native-controller.mjs'),
      import('./task-registry.mjs'), import('./task-handoff.mjs')
    ]).catch(error => {
      if (installed && ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(error.code)) {
        throw new Error('Could not load installed Bridge dependencies. Reinstall the approved package with npm.');
      }
      throw error;
    });
  const { filteredEnvironment, idKey, shouldIncludeSkillDescriptions, spawnAppServer } = appServer;
  const { createBoundary } = boundaryModule;
  const { Bridge, createSanitizer } = bridgeModule;
  const { NativeIdentityError, resolveCodexExecutable, verifyNativeExecutable } = native;
  const { startMcp } = mcp;
  const { NativeController } = controllerModule;
  const { createTaskRegistry } = registryModule;
  const ownerNativeMode = !installed && process.platform === 'linux' && !!deviceId &&
    process.env.CODEX_BRIDGE_UBUNTU_TEST_OWNER_NATIVE === '1';
  if (ownerNativeMode && !ubuntuOwnerNativeAvailable) throw new Error('Ubuntu-Test owner native prototype is unavailable');
  const browserApproval = productionBrowserApproval(interactive || approvalShell, config.approvalPolicy);
  if (browserApproval.bridgeOptions.browserApprovals && !approvalHtml?.trim()) throw new Error('Cannot read the browser approval resource at startup');
  if (!progressHtml?.trim()) throw new Error('Cannot read the browser progress resource at startup');
  const abortStartup = new AbortController();
  const cancelStartup = () => abortStartup.abort();
  const earlyMessage = message => { if (message === 'stop') cancelStartup(); };
  process.on('disconnect', cancelStartup);
  process.on('SIGINT', cancelStartup);
  process.on('SIGTERM', cancelStartup);
  process.on('message', earlyMessage);
  let checked, includeSkillDescriptions;
  try {
    if (!process.connected) return;
    checked = await checkNativeConfiguration(snapshot, { ...native, ...schema, createBoundary, filteredEnvironment,
      ownerBrowser:ownerNativeMode },
      abortStartup.signal, input.nativeProxy ?? {});
    includeSkillDescriptions = await shouldIncludeSkillDescriptions({
      includeSkillDescriptions: config.includeSkillDescriptions, version: checked.pinned.version,
      executable: checked.executable, cwd: checked.boundary.roots[0],
      env: { ...filteredEnvironment(), ...checked.proxy.environment }, signal: abortStartup.signal
    });
    if (abortStartup.signal.aborted) return;
  } catch (error) {
    if (abortStartup.signal.aborted) return;
    throw error;
  } finally {
    process.removeListener('disconnect', cancelStartup);
    process.removeListener('SIGINT', cancelStartup);
    process.removeListener('SIGTERM', cancelStartup);
    process.removeListener('message', earlyMessage);
    if (abortStartup.signal.aborted && process.connected) process.disconnect();
  }
  const { cwd, executable, pinned, protocol, boundary, proxy } = checked;
  const { environment: nativeProxy, shellExclusions: nativeProxyVariables } = proxy;
  const nativeIdentity = Object.freeze({ sha256: pinned.sha256, schemaSha256: protocol.schemaSha256 });
  const sanitize = createSanitizer([token, process.env.CONTROL_PLANE_API_KEY, process.env.OPENAI_API_KEY,
    process.env.OPENAI_ADMIN_KEY, ...Object.values(nativeProxy)]);
  const taskRegistry = createTaskRegistry({ dataRoot:root,directory:boundary.directory,sanitize,deviceId });
  let ownerBrowser;
  if (ownerNativeMode) {
    if (!protocol.supportsOwnerBrowser) throw new Error('Installed native protocol lacks Test owner browser tools');
    const [{ownerNativeToolAdapter},{ownerNativeSocket},{takeoverPath}] = await Promise.all([
      import('../poc/ubuntu-test-live/owner-native-tools.mjs'),
      import('../poc/ubuntu-test-live/owner-native-channel.mjs'),
      import('./browser-takeover.mjs')
    ]);
    ownerBrowser = ownerNativeToolAdapter({registry:taskRegistry,
      ...ownerNativeSocket({socketPath:takeoverPath,deviceId,instanceId})});
  }
  const confirmLocal = approvalShell ? windowConfirmation(sanitize, approvalShell, approvalHelper) : localConfirmation(sanitize);
  const controller = new NativeController({
    spawnConnection: async signal => {
      const selected = await resolveCodexExecutable(config.codexExecutable).catch(() => {
        throw new NativeIdentityError('native-identity-unavailable');
      });
      if (path.relative(selected, executable)) throw new NativeIdentityError('native-identity-mismatch');
      await verifyNativeExecutable(executable, pinned, { cwd, env: filteredEnvironment(), signal }, true);
      return spawnAppServer({
        executable, cwd: boundary.roots[0], experimentalApi: protocol.supportsCollaborationMode || protocol.supportsStartupWorkspaceRouting ||
          protocol.supportsOwnerBrowser,
        openaiFormElicitation: protocol.supportsOpenaiFormElicitation, nativeProxy, includeSkillDescriptions, signal
      });
    },
    verifyIdentity: signal => verifyNativeExecutable(executable, pinned, { signal }),
    makeBridge: connection => new Bridge({ connection, protocol, boundary, idKey, confirmLocal,
      ...browserApproval.bridgeOptions, sanitize, nativeProxyVariables, codexVersion: pinned.version,
      threadReleaseThreshold: config.threadReleaseThreshold, deviceId, ownerBrowser,
      build: { ...build, instanceId, runId, snapshotHash }, nativeIdentity }),
    validateInitialization: protocol.initialization,
    reportDisconnect: diagnostic => process.stderr.write(`Native App Server disconnected (${diagnostic.reason}) ${JSON.stringify(diagnostic)}\n`)
  });
  // The owner belongs to the Bridge generation, outside NativeController's
  // replaceable App Server. No registration means no watcher or Chrome process.
  const dedicated = process.platform === 'win32'
    ? (await import('../scripts/managed-chrome.mjs')).watchDedicated(root) : undefined;
  let http;
  let testPage;
  let shutdown;
  const shutdownReasons = new Set();
  const shutdownFailed = reason => {
    const code = controllerModule.verifiedShutdownReasons([reason])?.[0] ?? 'shutdown-close-unconfirmed';
    shutdownReasons.add(code);
    process.stderr.write(`Codex Bridge shutdown failed (${code})\n`);
    process.exitCode = 1;
  };
  const stop = () => {
    if (shutdown) return shutdown;
    shutdown = controller.stop().then(result => {
      if (result.state === 'stopped') process.stdout.write('Codex Bridge stopped (native shutdown confirmed)\n');
      else shutdownFailed(result.reason);
    }, () => shutdownFailed('shutdown-close-unconfirmed')).finally(async () => {
      await dedicated?.close().catch(() => shutdownFailed('dedicated-close-unconfirmed'));
      await testPage?.close?.().catch(() => shutdownFailed('test-page-close-unconfirmed'));
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
      process.removeListener('disconnect', stop);
      if (process.connected && shutdownReasons.size) await new Promise(resolve => {
        const timer = setTimeout(resolve, 250);
        const done = () => { clearTimeout(timer); resolve(); };
        try { process.send({ type: 'bridge-shutdown-failure', reasons: [...shutdownReasons] }, done); } catch { done(); }
      });
      if (process.connected) process.disconnect();
    });
    http?.close();
    http?.closeAllConnections();
    return shutdown;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('disconnect', stop);
  process.on('message', message => { if (message === 'stop') void stop(); });
  try {
    await controller.start();
    if (shutdown) { await shutdown; return; }
    const verified = await readDeployment(undefined, { installed });
    if (JSON.stringify(verified.build) !== JSON.stringify(build) || verified.approvalHtml !== approvalHtml ||
        verified.pageHtml !== pageHtml || verified.progressHtml !== progressHtml || verified.admissionsHtml !== admissionsHtml ||
        verified.ubuntuTestPageHtml !== ubuntuTestPageHtml || verified.ubuntuLiveTestPageAvailable !== ubuntuLiveTestPageAvailable ||
        verified.ubuntuOwnerNativeAvailable !== ubuntuOwnerNativeAvailable) {
      throw new Error('Could not verify a stable Bridge deployment during startup. Retry after the checkout or install finishes.');
    }
    const testPageMode = process.env.CODEX_BRIDGE_UBUNTU_TEST_PAGE;
    if (!installed && process.platform === 'linux' && deviceId && ['1', 'docs'].includes(testPageMode)) {
      if (ubuntuTestPageHtml === undefined) throw new Error('Ubuntu-Test prototype is incomplete or missing');
      const { createTestPage } = await import('../poc/ubuntu-test-page/sample.mjs');
      if (shutdown) { await shutdown; return; }
      testPage = createTestPage(ubuntuTestPageHtml, { mode: testPageMode });
    } else if (!installed && process.platform === 'linux' && deviceId && testPageMode === 'live-docs') {
      if (!ubuntuLiveTestPageAvailable) throw new Error('Ubuntu-Test live prototype is unavailable');
      const { createLiveTestPage } = await import('../poc/ubuntu-test-live/mcp-page.mjs');
      if (shutdown) { await shutdown; return; }
      testPage = createLiveTestPage();
    }
    let registerBrowserTakeover;
    const takeoverOrigin = process.env.CODEX_BRIDGE_BROWSER_TAKEOVER_ORIGIN;
    if (process.platform === 'linux' && deviceId && takeoverOrigin) {
      const { createBrowserTakeover } = await import('./browser-takeover.mjs');
      if (shutdown) { await shutdown; return; }
      registerBrowserTakeover = createBrowserTakeover({deviceId,instanceId,origin:takeoverOrigin});
    }
    http = await startMcp({ capture: () => controller.capture(), token, port: config.port,
      approvalHtml, progressHtml, registerTestPage: testPage?.register, registerBrowserTakeover,
      admissionsHtml, taskRegistry,
      taskHandoffs: deviceId && handoffModule.createTaskHandoffs({ dataRoot: root, isCurrentDirectory: boundary.isCurrentDirectory, sanitize, deviceId }),
      deviceRouting: deviceId && { deviceId, directory: boundary.directory, defaultCwd: boundary.roots[0], sanitize } });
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
    if (process.connected) process.disconnect();
  });
}
