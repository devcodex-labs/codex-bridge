import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { executableVersion, pinNativeExecutable } from '../codex-executable.mjs';
import { filteredEnvironment } from '../app-server.mjs';
import { defaultWorkspace, digest, LauncherError, editConfig, loadInstanceConfig, resolveAllowedRoots, selectInstance, startupSnapshot } from './config.mjs';
import { savedCredentials, savedToken } from './credentials.mjs';
import { beginInstallationUse } from './installation.mjs';
import { installLauncherCodex, linuxCodexVersion, resolveLauncherCodex } from './native.mjs';
import { platform } from './platform/index.mjs';
import { portFree, run } from './platform/common.mjs';
import { prepareRuntime, runtimeSpec, verifyRuntime } from './runtime.mjs';
import { readState, runPattern, stateDirectory } from './state.mjs';
import { configure, ensureState, inspectInstance, preflightRestart, recentEvents, serviceInput, startManaged, statusReady, stopManaged, supervise } from './supervisor.mjs';
import { verifiedShutdownReasons } from '../native-controller.mjs';
import { randomUUID } from 'node:crypto';
import { bridgeVersion } from '../deployment.mjs';

const inactive = status => ['stopped', 'failed'].includes(status.state);
const foregroundNotice = 'Keep this terminal open. Press Ctrl+C here to stop Codex Bridge.';

async function autostartState(instance, deployment, adapter = platform) {
  const state = await adapter.inspectAutostart(instance);
  if (state !== 'enabled') return state;
  if (!await stateDirectory(instance.directory, instance.dataRoot)) return 'mismatch';
  const input = await readState(path.join(instance.directory, 'autostart-input.json'), { optional: true });
  const expected = await serviceInput(instance, deployment);
  if (!input || ['build', 'node', 'entry', 'instanceId', 'configPath'].some(key => input[key] !== expected[key])) return 'mismatch';
  await adapter.prerequisites();
  return 'enabled';
}

// A ready Bridge probe ties the listener to this instance, run and startup snapshot.
function runningBuild(instance, { state, bridge, record, runId }) {
  return state === 'active' && bridge === 'ready' && record?.instanceId === instance.instanceId &&
    runPattern.test(runId) && runId === record.runId && /^[a-f0-9]{64}$/.test(record.snapshotHash) &&
    /^[a-f0-9]{64}$/.test(record.build) ? record.build : null;
}

// Use the running worker's observation, never the Job of a later status caller.
function windowsJobStatus({ state, mode, record }) {
  if (state !== 'active' || !record?.worker || !['manual', 'autostart'].includes(mode)) return {};
  if (record.windowsOuterJob === 'none') return { windowsOuterJob: 'none' };
  const present = record.windowsOuterJob === 'present';
  return { windowsOuterJob: present ? 'present' : 'unknown',
    backgroundWarning: (present ? 'Worker is in an outer Windows Job.' : 'Outer Windows Job membership is unknown.') +
      ' Closing the original host may stop Bridge. Keep it open. Check tasks, approvals and pending writes before stopping.' +
      ' Once stopped, use the same configuration in an independent local terminal with start or start --foreground.' };
}

const statusOutput = async (instance, status, deployment, print, adapter, previousRunId) => {
  const { intent, record, ...output } = status;
  const autostart = await autostartState(instance, deployment, adapter).catch(() => 'unavailable');
  const runningBuildSha256 = runningBuild(instance, status);
  const shutdown = record?.shutdown;
  const childExit = value => value && {
    request: ['none', 'alreadyExited', 'ipc', 'terminate'].includes(value.request) ? value.request : 'unknown',
    outcome: ['notStarted', 'clean', 'abnormalExit', 'forcedExit', 'exitUnconfirmed'].includes(value.outcome) ? value.outcome : 'unknown',
    code: Number.isSafeInteger(value.code) ? value.code : null,
    signal: /^SIG[A-Z0-9]{1,20}$/.test(value.signal) ? value.signal : null,
    ...(verifiedShutdownReasons(value.reasons) && { reasons: value.reasons })
  };
  const observations = (values, allowed) => Object.fromEntries(['bridge', 'runtime'].map(key =>
    [key, allowed.includes(values?.[key]) ? values[key] : 'unknown']));
  print({ instanceId: instance.instanceId, approval: 'unavailable', ...output, ...windowsJobStatus(status), autostart, runningBuildSha256,
    ...(shutdown && ['stopped', 'failed'].includes(record.phase) && { shutdown: {
      core: childExit(shutdown.core), runtime: childExit(shutdown.runtime),
      processes: observations(shutdown.processes, ['notStarted', 'gone', 'present', 'reusedPid', 'identityUnverified']),
      ports: observations(shutdown.ports, ['notRecorded', 'released', 'unavailable', 'unverified']),
      abnormal: shutdown.abnormal === true, unconfirmed: shutdown.unconfirmed === true
    } }),
    ...(previousRunId !== undefined && { runChanged: runningBuildSha256 && runPattern.test(previousRunId) ? status.runId !== previousRunId : null }) });
};

async function doctor(instance, deployment, print, adapter,
  { inspectInstance: inspect = inspectInstance, pinCodex = pinNativeExecutable, runCodex = run }) {
  const checks = {};
  const check = async (name, evaluate, optional = false) => {
    try { checks[name] = { ok: true, detail: await evaluate() }; } catch (error) {
      const known = error instanceof LauncherError;
      checks[name] = { ok: false, ...(optional && { optional }),
        ...(known && ['configuration', 'native', 'platformDependencies'].includes(name) && { code: error.code }),
        detail: known ? error.message : 'unverified' };
    }
  };
  const status = await inspect(instance, deployment).catch(() => ({ state: 'unknown' }));
  let config;
  await check('configuration', async () => {
    config = await loadInstanceConfig(instance);
    // A fresh default workspace is created by start. Explicit configuration must already resolve.
    if (config.allowedRoots) await resolveAllowedRoots(config.allowedRoots, defaultWorkspace(instance.dataRoot));
    return { policy: config.sandbox, port: config.port };
  });
  let executable;
  const nativeOptions = { cwd: process.cwd(), env: filteredEnvironment() };
  await check('native', async () => {
    executable = await resolveLauncherCodex(instance, config?.codexExecutable);
    const pinned = await pinCodex(executable, nativeOptions).catch(() => {
      throw new LauncherError('native-codex-unverified', 'Check that the selected native executable runs with --version');
    });
    return pinned.version;
  });
  let authState = 'unknown';
  if (config && checks.native.ok) {
    try {
      const { stdout, stderr } = await runCodex(executable, ['login', 'status'], {
        ...nativeOptions, timeout: 5000, maxBuffer: 65536, encoding: 'utf8', windowsHide: true
      });
      const output = [stdout, stderr].join('\n').trim();
      if (output === 'Not logged in') authState = 'unauthenticated';
      else if (['Logged in using ChatGPT', 'Logged in using an API key', 'API key configured'].includes(output)) {
        authState = 'authenticated';
      }
    } catch (error) {
      // Process failures can contain credentials. Only a recognized status is reported.
      if (error?.code === 1 && !error.killed && !error.signal &&
          [error.stdout, error.stderr].join('\n').trim() === 'Not logged in') authState = 'unauthenticated';
    }
  }
  checks.codexAuth = { state: authState, ok: authState !== 'unauthenticated',
    ...(authState === 'unauthenticated' && { detail: 'Run codex login on this device.' }),
    ...(authState === 'unknown' && { detail: 'Check the selected local Codex CLI and its configuration.' }) };
  await check('platformDependencies', () => adapter.dependencies());
  await check('background', () => adapter.prerequisites(), status.mode === 'foreground');
  Object.assign(checks.background, windowsJobStatus(status));
  await check('localConfirmation', async () => ({
    foreground: await adapter.approvalCapability('foreground'),
    background: await adapter.approvalCapability('manual')
  }));
  await check('directory', () => stateDirectory(instance.directory, instance.dataRoot).then(present => present ? 'verified' : 'not-created'));
  await check('runtime', async () => {
    const spec = runtimeSpec(instance.dataRoot);
    if (await stateDirectory(spec.directory, instance.dataRoot)) return await verifyRuntime(spec) ? 'verified' : 'not-cached';
    return 'not-cached';
  });
  await check('credentials', async () => {
    await savedCredentials(instance, adapter);
    await savedToken(instance, adapter);
    return 'present';
  });
  await check('autostart', async () => {
    const value = await autostartState(instance, deployment, adapter);
    if (!['enabled', 'disabled'].includes(value)) throw new LauncherError('autostart-unverified');
    return value;
  }, status.mode === 'foreground');
  await check('port', async () => {
    if (!config) throw new LauncherError('configuration-invalid');
    if (inactive(status)) await portFree(config.port);
    else if (status.bridge !== 'ready') throw new LauncherError('owner-unknown');
    return inactive(status) ? 'available' : 'owned';
  });
  await check('service', async () => {
    if (status.state === 'stopped' || statusReady(status)) return status.state;
    throw new LauncherError('service-unready');
  });
  checks.network = { local: status.tunnel ?? 'unknown', controlPlane: status.controlPlane ?? 'unknown' };
  if (process.platform === 'win32' && checks.native.ok) {
    const { inspectOptionalMcp } = await import('../../scripts/chrome-doctor.mjs');
    checks.optionalMcp = await inspectOptionalMcp(executable, { ...nativeOptions, checkAttachment: true })
      .catch(() => ({ inventory: 'unavailable', runtime: 'not-checked' }));
  } else checks.optionalMcp = { windowsInventory: 'not-applicable' };
  print({ instanceId: instance.instanceId, platform: process.platform, architecture: process.arch,
    node: process.version, bridge: bridgeVersion, deployment: deployment.build.state, checks });
  return Object.values(checks).some(result => result.ok === false && !result.optional) ? 1 : 0;
}

async function confirmStartup({ stdin, stderr }, question, defaultYes = false) {
  const prompt = createInterface({ input: stdin, output: stderr });
  const cancel = new AbortController();
  prompt.once('close', () => cancel.abort());
  try {
    const answer = (await prompt.question(question, { signal: cancel.signal })).trim().toLowerCase();
    return answer === 'y' || answer === 'yes' || (defaultYes && answer === '');
  } catch (error) {
    if (cancel.signal.aborted) return false;
    throw error;
  } finally { prompt.close(); }
}

async function confirmForeground(issue, io) {
  if (!io.stdin.isTTY || !io.stderr.isTTY) throw issue;
  io.stderr.write('Background startup unavailable (' + issue.message + ').\n' + foregroundNotice + '\n');
  if (!await confirmStartup(io, 'Start in the foreground? [Y/n] ', true)) throw new LauncherError('startup-cancelled');
}

async function checkStartupCodex(instance, config, { offerInstall, io, adapter }) {
  try {
    await resolveLauncherCodex(instance, config.codexExecutable);
  } catch (error) {
    if (error.code !== 'native-codex-not-found' || !offerInstall || process.platform !== 'linux' ||
        !['x64', 'arm64'].includes(process.arch) || !io.stdin.isTTY || !io.stderr.isTTY) throw error;
    io.stderr.write('No native Linux Codex CLI was found. Bridge can download the verified OpenAI release to its own user directory.\n');
    if (!await confirmStartup(io, 'Install Codex CLI ' + linuxCodexVersion + ' for Linux? [y/N] ')) throw error;
    io.stderr.write('Downloading and verifying Codex CLI ' + linuxCodexVersion + '.\n');
    const executable = await installLauncherCodex(instance, adapter);
    io.stderr.write('Codex CLI installed at ' + executable + '. Run this executable with login if sign-in is needed.\n');
  }
}

const restartWarning = 'Check active tasks and pending approvals first. Stopping or restarting can interrupt them.\n';

function launcherHint(installed, configPath, action, subcommand) {
  const args = [subcommand, ...(configPath === undefined ? [] : ['--config', 'PATH'])].filter(Boolean);
  return [installed ? 'codex-bridge' : 'npm run', action, ...(!installed && args.length ? ['--'] : []), ...args].join(' ');
}

async function prepareStartup(instance, deployment, restarting, adapter) {
  const snapshot = await startupSnapshot(instance, deployment, { prepareWorkspace: true });
  if (restarting) {
    const [{ checkNativeConfiguration }, native, schema, { createBoundary }] = await Promise.all([
      import('../index.mjs'), import('../codex-executable.mjs'), import('../protocol.mjs'), import('../boundary.mjs')
    ]);
    await checkNativeConfiguration(snapshot, { ...native, ...schema, createBoundary, filteredEnvironment },
      AbortSignal.timeout(45000)).catch(() => { throw new LauncherError('native-configuration-unverified'); });
  } else {
    await executableVersion(snapshot.config.codexExecutable, { cwd: snapshot.config.allowedRoots[0], env: filteredEnvironment() })
      .catch(() => { throw new LauncherError('native-codex-unverified', 'Check that the selected native executable runs with --version'); });
  }
  await prepareRuntime(instance.dataRoot, adapter);
  return snapshot;
}

const launcher = { checkStartupCodex, configure, inspectInstance, prepareStartup, startupSnapshot, startManaged, stopManaged, supervise };

export async function runCommand(command, { deployment, cwd, dataRoot, adapter = platform, io = process, operations = launcher }) {
  const instance = await selectInstance(command.configPath, cwd, dataRoot);
  const reads = ['status', 'logs', 'doctor'].includes(command.name) ||
    (command.name === 'autostart' && command.action === 'status');
  const release = reads ? undefined : await beginInstallationUse(deployment, instance.dataRoot, adapter);
  try {
    return await dispatch(command, instance, { deployment, adapter, io, operations });
  } finally { await release?.(); }
}

async function dispatch(command, instance, { deployment, adapter, io, operations }) {
  const { name, action, configPath } = command;
  let { foreground } = command;
  const print = value => io.stdout.write(JSON.stringify(value) + '\n');
  const hint = (action, subcommand) => launcherHint(deployment.installed, configPath, action, subcommand);
  const diagnostics = (configPath === undefined ? '' : 'Replace PATH with the same configuration path.\n') +
    'Status\t' + hint('status') + '\nLogs\t' + hint('logs') + '\n';
  const showCommands = () => io.stderr.write(diagnostics + restartWarning +
    'Use the original launcher only if you intend to stop or restart the background instance.\n' +
    'Stop\t' + hint('stop') + '\nRestart\t' + hint('restart') + '\n');
  const showBackground = status => {
    const { backgroundWarning } = windowsJobStatus(status);
    io.stderr.write(backgroundWarning ? 'Local Bridge and Tunnel ready. Warning: ' + backgroundWarning + '\n'
      : 'Codex Bridge is running in the background. You can close this terminal.\n');
    showCommands();
  };
  let previousRunId = name === 'restart' ? null : undefined;
  let restartPhase = 'checking';
  const observe = () => operations.inspectInstance(instance, deployment).catch(error => ({
    state: 'unknown', bridge: 'unknown', tunnel: 'unknown', controlPlane: 'unknown', config: 'unchecked',
    ...(error instanceof LauncherError && error.code === 'service-manager-unavailable' && {
      reason: error.code,
      guidance: 'Check this instance from the same user’s working service-manager session.'
    }),
    ...(error instanceof LauncherError && ['worker-identity-unavailable', 'identity-unavailable'].includes(error.code) && {
      reason: error.code,
      guidance: 'Could not verify process identity. Check status with the original launcher and original configuration.'
    })
  }));
  const showStatus = status => statusOutput(instance, status, deployment, print, adapter, previousRunId);
  if (name === 'config') {
    await editConfig(instance, adapter);
    io.stderr.write('Editor returned. Verify your changes. There is no automatic restart.\n' +
      'For a foreground instance, use Ctrl+C in the original terminal.\n');
    showCommands();
    return 0;
  }
  if (name === 'status') {
    const status = await observe();
    await showStatus(status);
    return statusReady(status) ? 0 : 1;
  }
  if (name === 'logs') {
    const present = await stateDirectory(instance.directory, instance.dataRoot);
    const events = present ? await recentEvents(instance) : [];
    print(events.length ? { events } : { events, message: 'No lifecycle events recorded' });
    return 0;
  }
  if (name === 'doctor') return doctor(instance, deployment, print, adapter, operations);
  if (name === 'autostart' && action === 'status') {
    await stateDirectory(instance.directory, instance.dataRoot);
    const autostart = await autostartState(instance, deployment, adapter).catch(() => 'unavailable');
    print({ autostart });
    return ['enabled', 'disabled'].includes(autostart) ? 0 : 1;
  }
  const exists = await stateDirectory(instance.directory, instance.dataRoot);
  if (!exists && (name === 'stop' || name === 'autostart' && action === 'disable')) {
    if (name === 'stop') {
      print({ state: 'stopped' });
      return 0;
    }
    const registration = await adapter.inspectAutostart(instance);
    if (registration !== 'disabled') throw new LauncherError('owner-unknown');
    print({ autostart: registration });
    return 0;
  }
  await ensureState(instance);
  let release = await adapter.lock(path.join(instance.directory, 'commands.lock'), name === 'stop' ? 15000 : 1000);
  const unlock = async () => {
    const close = release;
    release = null;
    await close?.();
  };
  try {
    if (name === 'stop') {
      try { await operations.stopManaged(instance); }
      catch (error) {
        if (['stop-abnormal-exit', 'stop-unconfirmed'].includes(error.code)) await showStatus(await observe());
        throw error;
      }
      print({ state: 'stopped' });
      return 0;
    }
    if (name === 'autostart') {
      const enabled = action === 'enable';
      if (enabled) {
        await savedCredentials(instance, adapter);
        await savedToken(instance, adapter);
        await startupSnapshot(instance, deployment, { prepareWorkspace: true });
      }
      await adapter.setAutostart(instance, enabled, enabled ? await serviceInput(instance, deployment) : undefined);
      print({ autostart: enabled ? 'enabled' : 'disabled' });
      return 0;
    }
    const status = await operations.inspectInstance(instance, deployment);
    if (name === 'configure' && !inactive(status)) {
      throw new LauncherError('instance-busy',
        'Check running tasks and approvals. Use stop for a background instance or Ctrl+C in its foreground terminal, then run configure again');
    }
    if (name !== 'configure' && Object.keys(process.env).some(key => /^(?:CONTROL_PLANE_(?:TUNNEL_ID|API_KEY)|CODEX_BRIDGE_TOKEN)$/i.test(key))) {
      io.stderr.write('Ignoring Tunnel and loopback-token overrides. Use configure to supply credentials through the environment.\n');
    }
    if (name === 'restart') {
      previousRunId = status.runId ?? status.record?.runId ?? null;
      if (inactive(status)) {
        restartPhase = 'inactive';
        io.stderr.write('Instance already stopped or failed. Using the normal start procedure.\n');
      }
    }
    if (['start', 'restart'].includes(name) && !inactive(status) && status.mode === 'foreground') {
      io.stderr.write('Use Ctrl+C in the original terminal to stop the foreground instance.\n');
    }
    if (name === 'start' && !inactive(status)) {
      await showStatus(status);
      if (['manual', 'autostart'].includes(status.mode)) {
        if (!foreground && statusReady(status)) {
          showBackground(status);
          return 0;
        }
        if (status.state === 'active') showCommands();
      }
      if (['mismatch', 'unreadable'].includes(status.config)) throw new LauncherError('configuration-changed', 'Check the configuration and launcher');
      return 1;
    }
    if (name === 'restart' && !inactive(status) && !['manual', 'autostart'].includes(status.mode)) {
      throw new LauncherError('instance-busy');
    }
    if (process.platform !== 'win32' || name !== 'configure') {
      const config = await loadInstanceConfig(instance);
      if (config.allowedRoots) await resolveAllowedRoots(config.allowedRoots, defaultWorkspace(instance.dataRoot));
      if (process.platform !== 'win32') {
        await operations.checkStartupCodex(instance, config, { offerInstall: name === 'start' || name === 'configure', io, adapter });
      }
    }
    if (name === 'configure') {
      await operations.configure(instance, { input: io.stdin, output: io.stderr });
      io.stderr.write('Tunnel credentials verified and saved.\n');
    }
    if (!foreground) {
      const issue = await adapter.prerequisites({ allowForeground: name !== 'restart' });
      if (issue) {
        await confirmForeground(issue, io);
        foreground = true;
      }
    }
    if (!await savedCredentials(instance, adapter, name === 'start')) {
      if (!io.stdin.isTTY || !io.stderr.isTTY) throw new LauncherError('credentials-required',
        'Run start in a local terminal or run configure with both Tunnel environment variables');
      await operations.configure(instance, { firstRun: true, input: io.stdin, output: io.stderr });
      io.stderr.write('Tunnel credentials verified and saved. Starting Codex Bridge.\n');
    }
    await savedToken(instance, adapter);
    const snapshot = await operations.prepareStartup(instance, deployment, name === 'restart' && !inactive(status), adapter);
    if (name === 'restart' && !inactive(status)) {
      io.stderr.write(restartWarning);
      if (status.record?.port !== snapshot.config.port) await portFree(snapshot.config.port);
      await preflightRestart(instance, deployment, status, adapter);
      if (digest(await operations.startupSnapshot(instance, deployment)) !== digest(snapshot)) throw new LauncherError('configuration-changed');
      restartPhase = 'stopping';
      await operations.stopManaged(instance);
      restartPhase = 'stopped';
    }
    if (foreground) {
      io.stderr.write('Starting Codex Bridge in the foreground. ' + foregroundNotice + '\n');
      return await operations.supervise(instance, deployment, 'foreground', randomUUID(), {
        releaseCommands: unlock, planned: snapshot,
        onReady: state => io.stdout.write('Local Bridge and Tunnel ready. Control plane: ' + state + '. ' + foregroundNotice + '\n')
      });
    }
    const started = await operations.startManaged(instance, deployment, 'manual', snapshot);
    if (name === 'restart') {
      const build = runningBuild(instance, started);
      if (!statusReady(started) || started.mode !== 'manual' || started.runId === previousRunId || !build || build !== snapshot.build ||
          started.record.snapshotHash !== digest({ ...snapshot, runId: started.runId })) throw new LauncherError('restart-unverified');
      if (status.mode === 'autostart') {
        io.stderr.write('Restarted in manual mode. Check login registration separately: ' + hint('autostart', 'status') + '\n');
      }
    }
    await showStatus(started);
    showBackground(started);
    return 0;
  } catch (error) {
    if (name === 'restart') {
      await showStatus(await observe());
      const reason = { checking: 'Restart failed before stop.', stopping: error.code === 'stop-abnormal-exit' ?
        'The original Bridge exited with an abnormal shutdown.' : 'Stop outcome unconfirmed.',
        stopped: 'Restart failed after stop.', inactive: 'Startup failed for an inactive instance.' };
      io.stderr.write(reason[restartPhase] + '\n' + diagnostics +
        'Verify the instance and pending work. Resolve the cause before starting a confirmed stopped instance. Do not replay tasks.\n');
    }
    throw error;
  } finally {
    await unlock();
  }
}
