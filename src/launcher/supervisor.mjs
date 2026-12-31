import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { requireDeployment } from '../deployment.mjs';
import { verifiedShutdownReasons } from '../native-controller.mjs';
import { digest, LauncherError, loadInstanceConfig, selectInstance, startupSnapshot } from './config.mjs';
import { collectCredentials, commitCredentials, savedCredentials, savedToken } from './credentials.mjs';
import { beginInstallationUse } from './installation.mjs';
import { platform } from './platform/index.mjs';
import { portFree, waitChild } from './platform/common.mjs';
import { getHealthPort, launchRuntime, loopback, observeRuntime, prepareRuntime, proxyEnvironment, runtimeSpec, verifyRuntime } from './runtime.mjs';
import { readLifecycle, readState, replaceState, runDirectory, stateDirectory, writeExclusive } from './state.mjs';

export const supervisorEntry = fileURLToPath(import.meta.url);
const coreEntry = fileURLToPath(new URL('../index.mjs', import.meta.url));
export const launchFile = instance => path.join(instance.directory, 'launch.json');
const lifecycleFile = instance => path.join(instance.directory, 'lifecycle.json');
const logFile = instance => path.join(instance.directory, 'events.json');
const stopFile = run => path.join(run, 'stop.json');
export const fatalControlPlane = state => ['authorization-failed', 'stopped'].includes(state);
const commandLock = instance => path.join(instance.directory, 'commands.lock');
const runLock = instance => path.join(instance.directory, 'launcher.lock');
const stopping = new Set(['stopped', 'failed']);
const explicitEnv = /^(path|pathext|systemroot|windir|systemdrive|comspec|localappdata|appdata|userprofile|programfiles(?:\(x86\))?|programw6432|home|homedrive|homepath|user|username|logname|term|shell|xdg_data_home|xdg_config_home|xdg_state_home|codex_home|codex_sqlite_home|node_extra_ca_certs|lang|lc_[a-z_]+|temp|tmp|tmpdir|CODEX_BRIDGE_UBUNTU_TEST_PAGE|CODEX_BRIDGE_UBUNTU_TEST_OWNER_NATIVE|CODEX_BRIDGE_BROWSER_TAKEOVER_ORIGIN)$/i;

export async function serviceInput(instance, deployment) {
  return { instanceId: instance.instanceId, configPath: instance.configPath, root: instance.dataRoot,
    node: await realpath(process.execPath), entry: await realpath(supervisorEntry), build: deployment.build.sha256,
    environment: Object.fromEntries(Object.entries(process.env).filter(([key]) => explicitEnv.test(key))) };
}

async function update(instance, record, phase, event) {
  record.phase = phase;
  record.changed = Date.now();
  await replaceState(lifecycleFile(instance), record);
  if (event) {
    const current = await readState(logFile(instance), { optional: true });
    if (current !== null && (!Array.isArray(current) || current.length > 120 ||
        current.some(item => item.instanceId !== instance.instanceId))) throw new LauncherError('logs-unverified');
    await replaceState(logFile(instance), [...(current ?? []).slice(-119),
      { instanceId: instance.instanceId, runId: record.runId, at: record.changed, phase, event }]);
  }
}

export async function recentEvents(instance) {
  const log = await readState(logFile(instance), { optional: true });
  if (log === null) return [];
  if (!Array.isArray(log) || log.length > 120 || log.some(item => item?.instanceId !== instance.instanceId ||
      typeof item.runId !== 'string' || !/^[0-9a-f-]{36}$/.test(item.runId) || !Number.isSafeInteger(item.at) ||
      !/^(?:active|configuring|starting|stopping|failed|stopped)$/.test(item.phase) ||
      !/^[a-z-]{1,80}$/.test(item.event))) throw new LauncherError('logs-unverified');
  return log;
}

export async function ensureState(instance) {
  await stateDirectory(instance.directory, instance.dataRoot, true);
}

async function processGone(owner) {
  if (!owner) return true;
  // A reused PID is deliberately not treated as a safe termination target.
  return !await platform.identity(owner.pid);
}

async function terminalRecord(record) {
  if (!record) return true;
  if (!await processGone(record.bridge) || !await processGone(record.tunnel) ||
      !await processGone(record.worker)) return false;
  return stopping.has(record.phase) || await processGone(record.owner);
}

async function bridgeProbe(record, token, node) {
  try {
    if (!record.bridge || !await platform.listener(record.bridge, record.port, node)) return 'unknown';
    const response = await loopback(record.port, '/mcp', { token,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'codex_runtime_query', arguments: { method: 'bridge/status' } } } });
    if (response.status !== 200 || !await platform.listener(record.bridge, record.port, node)) return 'unknown';
    const reply = JSON.parse(response.text);
    const status = reply.result?.structuredContent?.result;
    if (reply.id !== 1 || !status || status.build?.sha256 !== record.build || status.build.instanceId !== record.instanceId ||
        status.build.runId !== record.runId || status.build.snapshotHash !== record.snapshotHash ||
        status.nativeIdentity?.sha256 !== record.nativeHash) return 'unknown';
    return status.ready === true && status.nativeState === 'ready' ? 'ready' : 'not-ready';
  } catch { return 'unknown'; }
}

async function inspectGeneration(instance, record, token) {
  const run = runDirectory(instance, record.runId);
  if (!await stateDirectory(run, instance.dataRoot)) throw new LauncherError('owner-unknown');
  const spec = runtimeSpec(instance.dataRoot);
  const [bridge, tunnel] = await Promise.all([
    bridgeProbe(record, token, record.node),
    verifyRuntime(spec).then(ok => ok ? observeRuntime(platform, spec, run, record.tunnel, record.tunnelStarted)
      : { local: 'unknown', state: 'unknown' })
  ]);
  return { bridge, tunnel: tunnel.local, controlPlane: tunnel.state };
}

export async function inspectInstance(instance, deployment, { checkManaged = true } = {}) {
  const output = { state: 'stopped', bridge: 'not-ready', tunnel: 'not-ready', controlPlane: 'unknown',
    config: 'unchecked' };
  if (!await stateDirectory(instance.directory, instance.dataRoot)) return output;
  const record = await readLifecycle(instance);
  const intent = await readState(launchFile(instance), { optional: true });
  let services = [];
  if (checkManaged && (platform.inspectWorkerWithoutDescriptor || ['manual', 'autostart'].includes(record?.mode) || intent ||
      await readState(path.join(instance.directory, 'service-input.json'), { optional: true }) ||
      await readState(path.join(instance.directory, 'autostart-input.json'), { optional: true }))) {
    services = await platform.inspectManaged(instance, record);
  }
  const liveServices = services.filter(item => !item.idle);
  if (intent) {
    if (record?.runId !== intent.runId) return { ...output, state: 'starting', mode: intent.mode, intent };
  }
  if (await terminalRecord(record) && !liveServices.length) {
    return { ...output, state: record?.phase === 'failed' ? 'failed' : 'stopped', record };
  }
  const owner = record && await platform.identity(record.owner?.pid);
  const managed = ['manual', 'autostart'].includes(record?.mode);
  if (!record || !platform.sameProcess(owner, record.owner) ||
      (managed && !liveServices.some(service => service.mode === record.mode &&
      platform.matchesManaged(service, owner)))) {
    return { ...output, state: 'unknown', record };
  }
  const current = { ...output, state: record.phase, mode: record.mode, runId: record.runId, record,
    approval: record.approval ? 'available' : 'unavailable' };
  if (record.phase !== 'active') return current;
  try {
    const snap = await startupSnapshot(instance, deployment);
    current.config = digest({ ...snap, runId: record.runId }) === record.snapshotHash ? 'match' : 'mismatch';
  } catch { current.config = 'unreadable'; }
  Object.assign(current, await inspectGeneration(instance, record, await savedToken(instance, platform)));
  const latest = await readLifecycle(instance);
  if (latest?.runId !== record.runId || latest?.phase !== 'active' ||
      !platform.sameProcess(owner, await platform.identity(owner.pid))) return { ...output, state: 'unknown' };
  return current;
}

export function statusReady(status) {
  return status.state === 'active' && status.config === 'match' && status.bridge === 'ready' &&
    status.tunnel === 'ready' && !fatalControlPlane(status.controlPlane);
}

async function newRecord(instance, runId, mode) {
  const run = runDirectory(instance, runId);
  await stateDirectory(run, instance.dataRoot, true);
  const record = { instanceId: instance.instanceId, runId, mode, owner: await platform.identity(process.pid),
    node: await realpath(process.execPath), approval: mode !== 'configure' && await platform.approvalCapability(mode) };
  if (!record.owner) throw new LauncherError('owner-unknown');
  if (process.platform === 'win32' && ['manual', 'autostart'].includes(mode)) {
    record.worker = await platform.workerIdentity(process.ppid, path.join(run, 'worker.json'));
    if (!record.worker || path.basename(record.worker.image).toLowerCase() !== 'pwsh.exe' ||
        record.worker.user !== record.owner.user) throw new LauncherError('owner-unknown');
    const outerJob = process.env.CODEX_BRIDGE_WINDOWS_OUTER_JOB;
    record.windowsOuterJob = ['none', 'present'].includes(outerJob) ? outerJob : 'unknown';
    delete process.env.CODEX_BRIDGE_WINDOWS_OUTER_JOB;
  }
  return { run, record };
}

function stopSignals(watchParent = false) {
  const controller = new AbortController();
  let signal;
  const interrupt = () => { signal = 'SIGINT'; controller.abort(); };
  const terminate = () => { signal = 'SIGTERM'; controller.abort(); };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  if (watchParent) {
    process.once('disconnect', terminate);
    if (!process.connected) terminate();
  }
  return { controller, get signal() { return signal; }, dispose() {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', terminate);
    if (watchParent) process.removeListener('disconnect', terminate);
  } };
}

export function observeCoreShutdown(child) {
  let reasons;
  child.on('message', message => {
    if (!reasons && message?.type === 'bridge-shutdown-failure' && Object.keys(message).length === 2) {
      reasons = verifiedShutdownReasons(message.reasons);
    }
  });
  return () => reasons;
}

async function childProcess(child, parent, done = waitChild(child), core = false) {
  const tracked = { child, done, exited: false, ...(core && { shutdownReasons: observeCoreShutdown(child) }) };
  void done.then(() => { tracked.exited = true; });
  if (!child.pid) {
    await done;
    throw new LauncherError('child-spawn-failed');
  }
  const owner = await platform.identity(child.pid).catch(() => null);
  if (!owner || owner.parent !== parent.pid || owner.user !== parent.user ||
      (platform.matchesChild && !platform.matchesChild(owner, parent))) {
    if (!tracked.exited && child.pid) child.kill();
    await waitUntilExit(tracked, 5000);
    throw new LauncherError('owner-unknown');
  }
  tracked.owner = owner;
  return tracked;
}

async function waitUntilExit(process, timeout) {
  let timer;
  try {
    return await Promise.race([process.done, new Promise(resolve => { timer = setTimeout(() => resolve(null), timeout); })]);
  } finally { clearTimeout(timer); }
}

export async function stopChildOutcome(tracked, core = false, foregroundInterrupt = false) {
  if (!tracked) return { request: 'none', outcome: 'notStarted', code: null, signal: null };
  let request = 'alreadyExited';
  if (!tracked.exited) {
    if (core && tracked.child.connected) {
      request = 'ipc';
      tracked.child.send('stop', () => {});
    } else {
      request = 'terminate';
      tracked.child.kill('SIGTERM');
    }
  }
  let result = await waitUntilExit(tracked, core ? 14000 : 7000);
  const timedOut = !result;
  if (timedOut) {
    tracked.child.kill('SIGKILL');
    result = await waitUntilExit(tracked, 4000);
  }
  const reasons = tracked.shutdownReasons?.();
  // A terminal interrupt also reaches the foreground Tunnel Runtime in the
  // same process group. The Core still needs to confirm its own cleanup.
  const expectedSignal = !core && ((request === 'terminate' && result?.signal === 'SIGTERM') ||
    (foregroundInterrupt && result?.signal === 'SIGINT'));
  return { request, code: result?.code ?? null, signal: result?.signal ?? null,
    ...(reasons && { reasons }),
    outcome: timedOut ? (result ? 'forcedExit' : 'exitUnconfirmed') :
      !reasons && (result.code === 0 || expectedSignal) ? 'clean' :
        result.code === null && result.signal === null ? 'exitUnconfirmed' : 'abnormalExit' };
}

async function stopChild(tracked) {
  const result = await stopChildOutcome(tracked);
  return ['notStarted', 'clean'].includes(result.outcome);
}

async function checkPortReleased(port) {
  if (!port) return true;
  return portFree(port).then(() => true, () => false);
}

export async function confirmShutdown({ record, healthPort, core, runtime, identity = platform.identity,
  released = checkPortReleased, settleMs = 1000, expectHealthPort = false }) {
  const processState = async owner => {
    if (!owner) return 'notStarted';
    try {
      const live = await identity(owner.pid);
      return !live ? 'gone' : platform.sameProcess(owner, live) ? 'present' : 'reusedPid';
    } catch { return 'identityUnverified'; }
  };
  const portState = async port => !port ? 'notRecorded' : await released(port) ? 'released' : 'unavailable';
  const deadline = performance.now() + settleMs;
  let processes, ports;
  do {
    const [bridgeProcess, runtimeProcess, bridgePort, runtimePort] = await Promise.all([
      processState(record.bridge), processState(record.tunnel), portState(record.bridge && record.port), portState(healthPort)
    ]);
    processes = { bridge: bridgeProcess, runtime: runtimeProcess };
    ports = { bridge: bridgePort, runtime: expectHealthPort && !healthPort ? 'unverified' : runtimePort };
    if (!Object.values(processes).some(state => state === 'present') && !Object.values(ports).includes('unavailable')) break;
    if (performance.now() >= deadline) break;
    await delay(75);
  } while (true);
  const abnormal = [core, runtime].some(child => !['notStarted', 'clean'].includes(child.outcome));
  const unconfirmed = Object.values(processes).some(state => !['gone', 'notStarted'].includes(state)) ||
    Object.values(ports).some(state => state === 'unavailable' || state === 'unverified');
  return { core, runtime, processes, ports, abnormal, unconfirmed };
}

async function waitFor(callback, deadline, signals, stopped = () => false) {
  do {
    if (signals.controller.signal.aborted || await stopped()) throw new LauncherError('startup-cancelled');
    const result = await callback();
    if (result) return result;
    await delay(200);
  } while (Date.now() < deadline);
  throw new LauncherError('readiness-timeout');
}

export async function configure(instance, { firstRun = false, input, output = process.stderr } = {}) {
  const readCandidate = async () => {
    const candidate = await collectCredentials({ input, output, env: firstRun ? {} : process.env });
    output.write('Verifying Tunnel credentials with a temporary Runtime.\n');
    return candidate;
  };
  if (process.platform !== 'win32') {
    return validateCredentials(instance, readCandidate);
  }

  // Validation joins a kill-on-close Job on Windows. Keep the launcher out
  // of that Job so its later managed worker can survive the caller's exit.
  const candidate = await readCandidate();
  const signals = stopSignals();
  try {
    const child = fork(supervisorEntry, ['--validate-credentials', instance.configPath, instance.dataRoot], {
      execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        explicitEnv.test(key) || /^(?:https?_proxy|no_proxy)$/i.test(key)))
    });
    const finished = waitChild(child);
    const disconnect = () => { if (child.connected) child.disconnect(); };
    signals.controller.signal.addEventListener('abort', disconnect, { once: true });
    let failure;
    child.once('message', code => { failure = code; });
    child.send(candidate, error => { if (error) disconnect(); });
    const result = await finished;
    if (signals.signal) throw new LauncherError('configuration-cancelled');
    if (result.code !== 0) throw new LauncherError(typeof failure === 'string' && /^[a-z-]+$/.test(failure)
      ? failure : 'credential-validation-failed');
  } finally { signals.dispose(); }
}

async function validateCredentials(instance, readCandidate, signals = stopSignals()) {
  let release, run, record, runtime, http, healthPort;
  let cleaned = true;
  try {
    release = await platform.lock(runLock(instance));
    if (signals.controller.signal.aborted) throw new LauncherError('configuration-cancelled');
    const config = await loadInstanceConfig(instance);
    await portFree(config.port);
    const previous = await savedCredentials(instance, platform, true);
    const candidate = await readCandidate();
    if (signals.controller.signal.aborted) throw new LauncherError('configuration-cancelled');
    await platform.containForeground?.();
    const token = await savedToken(instance, platform, true);
    ({ run, record } = await newRecord(instance, randomUUID(), 'configure'));
    record.port = config.port;
    await update(instance, record, 'configuring', 'validation-started');
    const spec = await prepareRuntime(instance.dataRoot, platform);
    const { validationEndpoint } = await import('./validation.mjs');
    try {
      http = await validationEndpoint(config.port, token);
      const endpoint = async (method, params) => {
        const response = await loopback(config.port, '/mcp', { token, body: { jsonrpc: '2.0', id: 1, method, params } });
        if (response.status !== 200 || !await platform.listener(record.owner, config.port, record.node)) {
          throw new LauncherError('validation-endpoint-unverified');
        }
        return JSON.parse(response.text);
      };
      const hello = await endpoint('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-bridge', version: '1' } });
      const tools = await endpoint('tools/list', {});
      const call = await endpoint('tools/call', { name: 'codex_turn_start', arguments: {} });
      if (hello.result?.serverInfo?.name !== 'codex-bridge-connection-validation' ||
          tools.result?.tools?.length !== 0 || !call.error) throw new LauncherError('validation-endpoint-unverified');
      const launched = await launchRuntime(spec, run, config.port, candidate, token);
      runtime = await childProcess(launched.child, record.owner, launched.done);
      record.tunnel = runtime.owner;
      record.tunnelStarted = launched.started;
      await update(instance, record, 'configuring');
      const success = await waitFor(async () => {
        if (runtime.exited) throw new LauncherError('runtime-exited');
        const result = await observeRuntime(platform, spec, run, runtime.owner, launched.started);
        healthPort = result.port ?? healthPort;
        if (fatalControlPlane(result.state)) throw new LauncherError('tunnel-' + result.state);
        return result.local === 'ready' && result.state === 'connected' ? result.success : null;
      }, Date.now() + 90000, signals);
      healthPort ??= await getHealthPort(run);
      cleaned = await stopChild(runtime);
      await new Promise(resolve => { http.close(resolve); http.closeAllConnections(); });
      http = null;
      cleaned = cleaned && await processGone(runtime.owner) && await checkPortReleased(healthPort) && await checkPortReleased(config.port);
      if (!cleaned) throw new LauncherError('validation-cleanup-unconfirmed');
      if (signals.controller.signal.aborted || Date.now() - success > 75000) throw new LauncherError('validation-evidence-expired');
      await update(instance, record, 'stopped', 'validation-complete');
      await commitCredentials(instance, platform, candidate, previous);
    } finally {
      if (http) {
        healthPort ??= await getHealthPort(run).catch(() => null);
        cleaned = await stopChild(runtime);
        await new Promise(resolve => { http.close(resolve); http.closeAllConnections(); });
        cleaned = cleaned && await processGone(runtime?.owner) && await checkPortReleased(healthPort) && await checkPortReleased(config.port);
      }
    }
  } catch (error) {
    if (record && record.phase !== 'stopped') await update(instance, record, 'failed',
      cleaned ? 'validation-failed' : 'validation-cleanup-unconfirmed');
    if (!cleaned) throw new LauncherError('validation-cleanup-unconfirmed');
    throw error;
  } finally {
    signals.dispose();
    await release?.();
  }
}

export async function supervise(instance, deployment, mode, runId, { releaseCommands, input, planned, onReady } = {}) {
  const releaseRun = await platform.lock(runLock(instance));
  const signals = stopSignals();
  let record, run, core, runtime, failed;
  const managed = ['manual', 'autostart'].includes(mode);
  const requestedStop = async () => !!record && managed &&
    (await readState(stopFile(run), { optional: true }))?.runId === record.runId;
  try {
    if (!await terminalRecord(await readLifecycle(instance))) throw new LauncherError('instance-busy');
    if (!managed) await platform.containForeground?.();
    ({ run, record } = await newRecord(instance, runId, mode));
    if (managed && platform.validateManagedLaunch) {
      const services = await platform.inspectManaged(instance);
      if (!services.some(item => item.mode === mode && platform.matchesManaged(item, record.owner))) {
        throw new LauncherError('owner-unknown');
      }
    }
    let snapshot;
    if (managed && (mode === 'manual' || process.platform === 'win32')) {
      const intent = await readState(launchFile(instance));
      if (intent.runId !== runId || intent.mode !== mode || intent.instanceId !== instance.instanceId ||
          intent.expires < Date.now() || !platform.sameProcess(intent.caller, await platform.identity(intent.caller?.pid))) {
        throw new LauncherError('startup-cancelled');
      }
      snapshot = await readState(path.join(run, 'planned.json'));
      if (snapshot.instanceId !== instance.instanceId || snapshot.runId !== runId ||
          snapshot.build !== deployment.build.sha256 || digest(snapshot) !== intent.snapshotHash) {
        throw new LauncherError('startup-snapshot-unverified');
      }
      await update(instance, record, 'starting', 'startup-begun');
      await rename(launchFile(instance), path.join(run, 'consumed.json'));
    } else await update(instance, record, 'starting', 'startup-begun');
    await releaseCommands?.();
    const credentials = await savedCredentials(instance, platform);
    const token = await savedToken(instance, platform);
    snapshot ??= { ...(planned ?? await startupSnapshot(instance, deployment, { prepareWorkspace: true })), runId };
    await portFree(snapshot.config.port);
    const snapshotFile = path.join(run, 'snapshot.json');
    await writeExclusive(snapshotFile, snapshot);
    Object.assign(record, { port: snapshot.config.port, build: snapshot.build, snapshotHash: digest(snapshot), nativeHash: snapshot.nativeHash });
    if (await requestedStop()) throw new LauncherError('startup-cancelled');
    const spec = await prepareRuntime(instance.dataRoot, platform);
    const child = fork(coreEntry, [], { execPath: record.node, execArgv: [], cwd: instance.directory,
      env: input?.environment ?? (await serviceInput(instance, deployment)).environment,
      stdio: mode === 'foreground' ? ['inherit', 'inherit', 'inherit', 'ipc'] : ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true });
    core = await childProcess(child, record.owner, undefined, true);
    record.bridge = core.owner;
    await update(instance, record, 'starting');
    // Read proxy values from the live supervisor environment, never from a saved descriptor or snapshot.
    const nativeProxy = snapshot.config.nativeAppServerProxy === false ? undefined : proxyEnvironment();
    const deviceId = digest(['codex-bridge-device-v1', credentials.id]);
    child.send({ file: snapshotFile, root: instance.dataRoot, token, instanceId: instance.instanceId, runId, nativeProxy, deviceId,
      snapshotHash: record.snapshotHash, approvalShell: managed ? await platform.approvalShell?.() : undefined }, () => {});
    await waitFor(async () => {
      if (core.exited) throw new LauncherError('bridge-exited');
      return await bridgeProbe(record, token, record.node) === 'ready';
    }, Date.now() + 45000, signals, requestedStop);
    const launched = await launchRuntime(spec, run, record.port, credentials, token);
    runtime = await childProcess(launched.child, record.owner, launched.done);
    record.tunnel = runtime.owner;
    record.tunnelStarted = launched.started;
    await update(instance, record, 'starting');
    const observed = await waitFor(async () => {
      if (core.exited || runtime.exited) throw new LauncherError(core.exited ? 'bridge-exited' : 'runtime-exited');
      const result = await observeRuntime(platform, spec, run, runtime.owner, launched.started);
      if (fatalControlPlane(result.state)) throw new LauncherError('tunnel-' + result.state);
      return result.local === 'ready' ? result : null;
    }, Date.now() + 90000, signals, requestedStop);
    await update(instance, record, 'active', 'local-ready');
    onReady?.(observed.state);
    let nextNotice = Date.now();
    const noticeSent = new Set();
    while (!signals.controller.signal.aborted && !await requestedStop()) {
      if (core.exited || runtime.exited) throw new LauncherError(core.exited ? 'bridge-exited' : 'runtime-exited');
      if (mode === 'autostart' && platform.notify && Date.now() >= nextNotice) {
        nextNotice = Date.now() + 12000;
        const health = noticeSent.size === 0 && observed.state === 'connected' ? observed
          : await observeRuntime(platform, spec, run, runtime.owner, launched.started);
        const state = health.state === 'connected' ? (noticeSent.has('waiting') ? 'recovered' : 'connected')
          : health.state === 'authorization-failed' ? 'authorization-failed'
            : Date.now() - launched.started >= 30000 && !noticeSent.has('connected') ? 'waiting' : null;
        if (state && !noticeSent.has(state)) {
          noticeSent.add(state);
          void platform.notify(instance, state).catch(() => {});
        }
      }
      await delay(250);
    }
  } catch (error) {
    failed = !signals.controller.signal.aborted && !await requestedStop().catch(() => false) ? error : undefined;
  } finally {
    try {
      if (record) {
        const expectHealthPort = record.phase === 'active' && !!record.tunnel;
        await update(instance, record, 'stopping', 'shutdown-begun').catch(() => {});
        const healthPort = run && await getHealthPort(run).catch(() => null);
        const foregroundInterrupt = process.platform !== 'win32' && mode === 'foreground' && signals.signal === 'SIGINT';
        const [runtimeExit, coreExit] = await Promise.all([stopChildOutcome(runtime, false, foregroundInterrupt), stopChildOutcome(core, true)]);
        record.shutdown = await confirmShutdown({ record, healthPort, core: coreExit, runtime: runtimeExit, expectHealthPort });
        const shutdownFailure = record.shutdown.unconfirmed ? 'stop-unconfirmed' : record.shutdown.abnormal ? 'stop-abnormal-exit' : undefined;
        failed ??= shutdownFailure && new LauncherError(shutdownFailure);
        await update(instance, record, failed ? 'failed' : 'stopped', failed?.code ?? (failed ? 'operation-failed' : 'shutdown-complete'));
      }
    } finally {
      signals.dispose();
      await releaseRun();
    }
  }
  if (failed) throw failed;
  return signals.signal === 'SIGTERM' && !managed ? 143 : 0;
}

// Called under commands.lock. Do not install or refresh a registration to prove ownership.
export async function preflightRestart(instance, deployment, status, adapter) {
  const unknown = () => new LauncherError('owner-unknown',
    'Restart cancelled before stopping. Verify the original launcher, Node, configuration and service registration');
  const record = await readLifecycle(instance);
  if (record?.phase !== 'active' || record.mode !== status.mode || record.runId !== status.runId ||
      !adapter.sameProcess(record.owner, status.record?.owner) ||
      await readState(launchFile(instance), { optional: true })) throw unknown();
  const run = runDirectory(instance, record.runId);
  if (!await stateDirectory(run, instance.dataRoot)) throw unknown();
  const input = await serviceInput(instance, deployment);
  const owner = await adapter.identity(record.owner.pid);
  const caller = await adapter.identity(process.pid);
  if (!adapter.sameProcess(owner, record.owner) || caller?.user == null || caller.user !== owner.user ||
      caller.image !== input.node || owner.image !== input.node || record.node !== input.node) throw unknown();

  const services = await adapter.inspectManaged(instance, record);
  const live = services.filter(service => !service.idle);
  if (live.length !== 1 || live[0].mode !== record.mode || live[0].pending ||
      !adapter.matchesManaged(live[0], owner)) throw unknown();
  // The next launch may use an edited source build at the same entry.
  const matches = prior => prior && ['instanceId', 'root', 'configPath', 'node', 'entry'].every(key => prior[key] === input[key]);
  if (adapter.validateManagedLaunch) {
    // POSIX restarts always target manual, even when the current service started at login.
    const verified = service => service?.saved && matches(service.input) &&
      (!adapter.sameUnitPath || adapter.sameUnitPath(instance, service.mode, service.input, input));
    if (!verified(live[0])) throw unknown();
    if (record.mode === 'autostart' && !verified(services.find(service => service.mode === 'manual'))) {
      throw new LauncherError('owner-unknown',
        'Restart cancelled before stopping the login service. Check the manual registration with the original launcher');
    }
    adapter.validateManualStart?.(instance, input);
  } else if (adapter.inspectWorkerWithoutDescriptor) {
    // Windows launches a fresh per-run worker for manual starts.
    const worker = await readState(path.join(run, 'worker.json'), { optional: true });
    if (!matches(worker) || worker.mode !== record.mode || worker.runId !== record.runId ||
        live[0].worker?.user !== owner.user) throw unknown();
    if (record.mode === 'autostart' &&
        !matches(await readState(path.join(instance.directory, 'autostart-input.json'), { optional: true }))) throw unknown();
  } else throw unknown();
  if (record.mode === 'autostart' && await adapter.inspectAutostart(instance) !== 'enabled') throw unknown();
}

export async function startManaged(instance, deployment, mode = 'manual', planned) {
  const runId = randomUUID();
  const run = runDirectory(instance, runId);
  await stateDirectory(run, instance.dataRoot, true);
  const input = await serviceInput(instance, deployment);
  const workerFile = path.join(run, 'worker.json');
  await writeExclusive(workerFile, { ...input, mode, runId });
  const snapshot = { ...(planned ?? await startupSnapshot(instance, deployment, { prepareWorkspace: true })), runId };
  await writeExclusive(path.join(run, 'planned.json'), snapshot);
  const caller = await platform.identity(process.pid);
  if (!caller) throw new LauncherError('owner-unknown');
  await writeExclusive(launchFile(instance), { instanceId: instance.instanceId, mode, runId, caller,
    snapshotHash: digest(snapshot), expires: Date.now() + 180000 });
  const dispatch = { attempted: true };
  try {
    const worker = await platform.startManaged(instance, input, workerFile, dispatch);
    if (worker && process.platform === 'win32') await writeExclusive(path.join(run, 'dispatch.json'), worker);
    const end = Date.now() + 170000;
    do {
      const status = await inspectInstance(instance, deployment);
      if (status.record?.runId === runId && status.record.phase === 'failed') {
        const events = await recentEvents(instance);
        const event = events.filter(item => item.runId === runId).at(-1)?.event;
        throw new LauncherError(event === 'tunnel-authorization-failed' ? event : 'managed-start-failed');
      }
      if (status.runId === runId && statusReady(status)) return status;
      if (status.runId === runId && fatalControlPlane(status.controlPlane)) throw new LauncherError('tunnel-' + status.controlPlane);
      await delay(250);
    } while (Date.now() < end);
    throw new LauncherError('readiness-timeout');
  } catch (error) {
    // Only an explicit pre-dispatch failure can rule out a new service.
    if (dispatch.attempted === false) await clearLaunchIntent(instance, { runId });
    else await stopManaged(instance, { runId, mode, launched: true });
    throw error;
  }
}

async function clearLaunchIntent(instance, specific) {
  const intent = await readState(launchFile(instance), { optional: true });
  if (intent && (!specific || specific.runId === intent.runId)) {
    await unlink(launchFile(instance)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  return intent;
}

export async function stopManaged(instance, specific) {
  const intent = await clearLaunchIntent(instance, specific);
  const record = await readLifecycle(instance);
  const wanted = specific ?? intent ?? record;
  if (!wanted) {
    if ((await platform.inspectManaged(instance, record)).some(service => !service.idle)) throw new LauncherError('owner-unknown');
    return;
  }
  if (!['manual', 'autostart'].includes(wanted.mode)) {
    if (await terminalRecord(record)) return;
    throw new LauncherError('instance-busy', 'Stop the foreground or configure process from its original terminal');
  }
  const run = runDirectory(instance, wanted.runId);
  let target = record?.runId === wanted.runId ? record : null;
  if (!await stateDirectory(run, instance.dataRoot)) throw new LauncherError('owner-unknown');
  if (target && !await terminalRecord(target)) {
    if (!platform.sameProcess(target.owner, await platform.identity(target.owner?.pid))) throw new LauncherError('owner-unknown');
    await replaceState(stopFile(run), { runId: wanted.runId });
  }
  if (process.platform === 'win32' && !target) {
    const dispatch = await readState(path.join(run, 'dispatch.json'), { optional: true });
    const owner = dispatch && await platform.workerIdentity(dispatch.pid, path.join(run, 'worker.json'));
    if (owner && owner.birth !== dispatch.birth) throw new LauncherError('owner-unknown');
    if (owner) target = { ...wanted, worker: owner };
    else if (specific?.launched && !dispatch) throw new LauncherError('stop-unconfirmed');
  }
  if (platform.platformServiceStop) {
    await platform.stopManaged(instance, target ?? { ...wanted, pending: !!intent || !!specific?.launched });
  } else if (target) {
    const until = Date.now() + 28000;
    while (!await terminalRecord(target) && Date.now() < until) await delay(300);
    if (!await terminalRecord(target)) {
      await platform.stopManaged(instance, target);
      if (!await terminalRecord(target)) throw new LauncherError('stop-unconfirmed');
      throw new LauncherError('stop-forced', 'The worker Job recovered the process tree after the shutdown deadline');
    }
  }
  const final = await readLifecycle(instance);
  if (final?.runId === wanted.runId && !await terminalRecord(final)) throw new LauncherError('stop-unconfirmed');
  if (final?.runId === wanted.runId && final.phase === 'failed' && record?.phase !== 'failed') {
    throw new LauncherError(final.shutdown?.abnormal && !final.shutdown.unconfirmed ? 'stop-abnormal-exit' : 'stop-unconfirmed');
  }
}

async function managedMain(args) {
  const posixService = platform.validateManagedLaunch;
  const [first, second, third] = args;
  const autoWindows = !posixService && first === '--autostart-windows' && args.length === 2;
  if (!(posixService ? first === '--managed-' + process.platform && args.length === 3 && ['manual', 'autostart'].includes(third)
    : autoWindows || args.length === 1)) throw new LauncherError('invalid-internal-entry');
  const file = posixService || autoWindows ? second : first;
  const input = await readState(file);
  // The service manager may not inherit the caller's explicit Test source mode.
  const deployment = await requireDeployment(input.environment?.CODEX_BRIDGE_UBUNTU_TEST_PAGE ?? '',
    input.environment?.CODEX_BRIDGE_UBUNTU_TEST_OWNER_NATIVE === '1');
  for (const [key, value] of Object.entries(input.environment ?? {})) {
    if (!explicitEnv.test(key) || typeof value !== 'string') throw new LauncherError('invalid-service-environment');
    process.env[key] = value;
  }
  const instance = await selectInstance(input.configPath);
  const mode = posixService ? third : autoWindows ? 'autostart' : input.mode;
  let runId = input.runId;
  const expectedFile = posixService ? path.join(instance.directory, mode === 'autostart' ? 'autostart-input.json' : 'service-input.json') : autoWindows
    ? path.join(instance.directory, 'autostart-input.json') : path.join(runDirectory(instance, runId), 'worker.json');
  if (!['manual', 'autostart'].includes(mode) || path.relative(input.entry, supervisorEntry) ||
      path.relative(input.node, await realpath(process.execPath)) || path.relative(expectedFile, file) ||
      input.instanceId !== instance.instanceId || input.root !== instance.dataRoot ||
      !await stateDirectory(instance.directory, instance.dataRoot) || deployment.build.sha256 !== input.build) {
    throw new LauncherError('invalid-internal-entry');
  }
  let unlock, releaseInstallation;
  try {
    if (autoWindows || posixService && mode === 'autostart') {
      releaseInstallation = await beginInstallationUse(deployment, instance.dataRoot);
      unlock = await platform.lock(commandLock(instance));
      if (await platform.inspectAutostart(instance) !== 'enabled') throw new LauncherError('autostart-unverified');
      if (autoWindows) {
        const status = await inspectInstance(instance, deployment);
        if (statusReady(status)) return 0;
        if (!['stopped', 'failed'].includes(status.state)) throw new LauncherError('instance-busy');
        try { await startManaged(instance, deployment, mode); } catch (error) {
          if (error.code === 'tunnel-authorization-failed') await platform.notify(instance, 'authorization-failed').catch(() => {});
          throw error;
        }
        return 0;
      }
      if (await readState(launchFile(instance), { optional: true })) throw new LauncherError('instance-busy');
      runId = randomUUID();
    } else if (posixService) {
      runId = (await readState(launchFile(instance))).runId;
    }
    return await supervise(instance, deployment, mode, runId, { input, releaseCommands: async () => {
      await unlock?.();
      unlock = undefined;
    } });
  } finally {
    try { await unlock?.(); } finally { await releaseInstallation?.(); }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (process.platform === 'win32' && process.connected && args.length === 3 && args[0] === '--validate-credentials') {
    const signals = stopSignals(true);
    try {
      const [candidate] = await once(process, 'message', { signal: signals.controller.signal });
      await validateCredentials(await selectInstance(args[1], process.cwd(), args[2]), () => candidate, signals);
      process.exitCode = 0;
    } catch (error) {
      if (process.connected) await new Promise(resolve => process.send(error instanceof LauncherError ? error.code : 'credential-validation-failed', resolve));
      process.exitCode = 1;
    } finally {
      signals.dispose();
      if (process.connected) process.disconnect();
    }
  } else try { process.exitCode = await managedMain(args); } catch {
    process.stderr.write('Managed Bridge startup failed. Check codex-bridge status and logs.\n');
    process.exitCode = 1;
  }
}
