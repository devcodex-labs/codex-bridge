import path from 'node:path';
import { executableVersion, resolveCodexExecutable, pinNativeExecutable } from '../codex-executable.mjs';
import { filteredEnvironment } from '../app-server.mjs';
import { digest, LauncherError, editConfig, loadInstanceConfig, selectInstance, startupSnapshot } from './config.mjs';
import { savedCredentials, savedToken } from './credentials.mjs';
import { platform } from './platform/index.mjs';
import { portFree } from './platform/common.mjs';
import { prepareRuntime, runtimeSpec, verifyRuntime } from './runtime.mjs';
import { readState, stateDirectory } from './state.mjs';
import { configure, ensureState, inspectInstance, recentEvents, serviceInput, startManaged, statusReady, stopManaged, supervise } from './supervisor.mjs';
import { randomUUID } from 'node:crypto';
import { bridgeVersion } from '../deployment.mjs';

const print = value => process.stdout.write(JSON.stringify(value) + '\n');
const inactive = status => ['stopped', 'failed'].includes(status.state);
async function autostartState(instance, deployment) {
  const state = await platform.inspectAutostart(instance);
  if (state !== 'enabled') return state;
  if (!await stateDirectory(instance.directory, instance.dataRoot)) return 'mismatch';
  const input = await readState(path.join(instance.directory, 'autostart-input.json'), { optional: true });
  const expected = await serviceInput(instance, deployment);
  if (!input || ['build', 'node', 'entry', 'instanceId', 'configPath'].some(key => input[key] !== expected[key])) return 'mismatch';
  await platform.prerequisites();
  return 'enabled';
}

const statusOutput = async (instance, status, deployment) => {
  const { intent, record, ...output } = status;
  const autostart = await autostartState(instance, deployment).catch(() => 'unavailable');
  print({ instanceId: instance.instanceId, approval: 'unavailable', ...output, autostart });
};

async function doctor(instance, deployment) {
  const checks = {};
  const check = async (name, evaluate, optional = false) => {
    try { checks[name] = { ok: true, detail: await evaluate() }; } catch (error) {
      checks[name] = { ok: false, ...(optional && { optional }), detail:
        error?.name === 'LauncherError' ? error.message : 'unverified' };
    }
  };
  const status = await inspectInstance(instance, deployment).catch(() => ({ state: 'unknown' }));
  let config;
  await check('configuration', async () => {
    config = await loadInstanceConfig(instance);
    // A fresh default workspace is created by start. Explicit configuration must already resolve.
    if (config.allowedRoots) await startupSnapshot(instance, deployment);
    return { policy: config.sandbox, port: config.port };
  });
  let executable;
  await check('native', async () => {
    executable = await resolveCodexExecutable(config?.codexExecutable);
    const pinned = await pinNativeExecutable(executable, { cwd: process.cwd(), env: filteredEnvironment() });
    return pinned.version;
  });
  await check('platformDependencies', () => platform.dependencies());
  await check('background', () => platform.prerequisites(), status.mode === 'foreground');
  await check('localConfirmation', async () => ({
    foreground: await platform.approvalCapability('foreground'),
    background: await platform.approvalCapability('manual')
  }));
  await check('directory', () => stateDirectory(instance.directory, instance.dataRoot).then(present => present ? 'verified' : 'not-created'));
  await check('runtime', async () => {
    const spec = runtimeSpec(instance.dataRoot);
    if (await stateDirectory(spec.directory, instance.dataRoot)) return await verifyRuntime(spec) ? 'verified' : 'not-cached';
    return 'not-cached';
  });
  await check('credentials', async () => {
    await savedCredentials(instance, platform);
    await savedToken(instance, platform);
    return 'present';
  });
  await check('autostart', async () => {
    const value = await autostartState(instance, deployment);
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
  checks.network = { local: status.tunnel ?? 'unknown', controlPlane: status.controlPlane ?? 'unknown', chatgpt: 'unverified' };
  if (process.platform === 'win32' && executable) {
    const { inspectOptionalMcp } = await import('../../scripts/chrome-doctor.mjs');
    checks.optionalMcp = await inspectOptionalMcp(executable).catch(() => ({ inventory: 'unavailable', runtime: 'not-checked' }));
  } else checks.optionalMcp = { windowsInventory: 'not-applicable' };
  print({ instanceId: instance.instanceId, platform: process.platform, architecture: process.arch,
    node: process.version, bridge: bridgeVersion, deployment: deployment.build.state, checks });
  return Object.values(checks).some(result => result.ok === false && !result.optional) ? 1 : 0;
}

export async function runCommand(command, { deployment, cwd }) {
  const { name, action, configPath, foreground } = command;
  const instance = await selectInstance(configPath, cwd);
  if (name === 'config') {
    await editConfig(instance, platform);
    return 0;
  }
  if (name === 'status') {
    const status = await inspectInstance(instance, deployment).catch(() => ({
      state: 'unknown', bridge: 'unknown', tunnel: 'unknown', controlPlane: 'unknown', config: 'unreadable', chatgpt: 'unverified'
    }));
    await statusOutput(instance, status, deployment);
    return statusReady(status) ? 0 : 1;
  }
  if (name === 'logs') {
    const present = await stateDirectory(instance.directory, instance.dataRoot);
    const events = present ? await recentEvents(instance) : [];
    print(events.length ? { events } : { events, message: 'No lifecycle events recorded' });
    return 0;
  }
  if (name === 'doctor') return doctor(instance, deployment);
  if (name === 'autostart' && action === 'status') {
    await stateDirectory(instance.directory, instance.dataRoot);
    const autostart = await autostartState(instance, deployment).catch(() => 'unavailable');
    print({ autostart });
    return ['enabled', 'disabled'].includes(autostart) ? 0 : 1;
  }
  const exists = await stateDirectory(instance.directory, instance.dataRoot);
  if (!exists && (name === 'stop' || name === 'autostart' && action === 'disable')) {
    if (name === 'stop') {
      print({ state: 'stopped' });
      return 0;
    }
    const registration = await platform.inspectAutostart(instance);
    if (registration !== 'disabled') throw new LauncherError('owner-unknown');
    print({ autostart: registration });
    return 0;
  }
  await ensureState(instance);
  let release = await platform.lock(path.join(instance.directory, 'commands.lock'), name === 'stop' ? 15000 : 1000);
  const unlock = async () => {
    const close = release;
    release = null;
    await close?.();
  };
  try {
    if (name === 'stop') {
      await stopManaged(instance);
      print({ state: 'stopped' });
      return 0;
    }
    if (name === 'autostart') {
      const enabled = action === 'enable';
      if (enabled) {
        await savedCredentials(instance, platform);
        await savedToken(instance, platform);
        await startupSnapshot(instance, deployment, { prepareWorkspace: true });
      }
      await platform.setAutostart(instance, enabled, enabled ? await serviceInput(instance, deployment) : undefined);
      print({ autostart: enabled ? 'enabled' : 'disabled' });
      return 0;
    }
    const status = await inspectInstance(instance, deployment);
    if (name === 'configure') {
      if (!inactive(status)) throw new LauncherError('instance-busy');
      await configure(instance);
      print({ credentials: 'verified-and-saved', state: 'stopped' });
      return 0;
    }
    if (Object.keys(process.env).some(key => /^(?:CONTROL_PLANE_(?:TUNNEL_ID|API_KEY)|CODEX_BRIDGE_TOKEN)$/i.test(key))) {
      process.stderr.write('Ignoring Tunnel and loopback-token overrides. Start and restart use saved credentials.\n');
    }
    if (name === 'start' && !inactive(status)) {
      await statusOutput(instance, status, deployment);
      if (!foreground && ['manual', 'autostart'].includes(status.mode) && statusReady(status)) return 0;
      if (['mismatch', 'unreadable'].includes(status.config)) throw new LauncherError('configuration-changed', 'Correct the config and run restart');
      return 1;
    }
    if (name === 'restart' && !inactive(status) && !['manual', 'autostart'].includes(status.mode)) {
      throw new LauncherError('instance-busy');
    }
    await savedCredentials(instance, platform);
    await savedToken(instance, platform);
    const snapshot = await startupSnapshot(instance, deployment, { prepareWorkspace: true });
    if (name === 'restart' && !inactive(status)) {
      const [{ checkNativeConfiguration }, native, schema, { createBoundary }] = await Promise.all([
        import('../index.mjs'), import('../codex-executable.mjs'), import('../protocol.mjs'), import('../boundary.mjs')
      ]);
      await checkNativeConfiguration(snapshot, { ...native, ...schema, createBoundary, filteredEnvironment },
        AbortSignal.timeout(45000)).catch(() => { throw new LauncherError('native-configuration-unverified'); });
    } else {
      await executableVersion(snapshot.config.codexExecutable, { cwd: snapshot.config.allowedRoots[0], env: filteredEnvironment() });
    }
    if (!foreground) await platform.prerequisites();
    await prepareRuntime(instance.dataRoot, platform);
    if (name === 'restart' && !inactive(status)) {
      if (status.record?.port !== snapshot.config.port) await portFree(snapshot.config.port);
      if (digest(await startupSnapshot(instance, deployment)) !== digest(snapshot)) throw new LauncherError('configuration-changed');
      await stopManaged(instance);
    }
    if (foreground) return await supervise(instance, deployment, 'foreground', randomUUID(), { releaseCommands: unlock, planned: snapshot });
    await statusOutput(instance, await startManaged(instance, deployment, 'manual', snapshot), deployment);
    return 0;
  } catch (error) {
    if (name === 'restart') {
      const final = await inspectInstance(instance, deployment).catch(() => ({ state: 'unknown' }));
      await statusOutput(instance, final, deployment);
    }
    throw error;
  } finally {
    await unlock();
  }
}
