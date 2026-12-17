import { constants } from 'node:fs';
import { access, lstat, open, readFile, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { LauncherError } from '../config.mjs';
import { readState, replaceState, stateDirectory, writeExclusive } from '../state.mjs';
import { extractWith } from '../runtime.mjs';
import { checkedPid, checkLockFile, sameProcess, run } from './common.mjs';

import { findEditor, openEditor, approvalCapability } from './posix.mjs';

async function systemTool(name) {
  const file = '/usr/bin/' + name;
  try {
    await access(file, constants.X_OK);
    const info = await stat(file);
    if (info.uid !== 0 || (info.mode & 0o022) || !info.isFile()) throw new Error();
    return file;
  } catch {
    throw new LauncherError('platform-dependency-missing', 'Install ' + name);
  }
}

async function system(name, args, timeout = 5000, env) {
  return run(await systemTool(name), args, { timeout, maxBuffer: 65536, env });
}

async function identity(pid) {
  if (!checkedPid(pid)) return null;
  const proc = '/proc/' + pid;
  let content;
  try {
    content = await readFile(proc + '/stat', 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const fields = content.slice(content.lastIndexOf(')') + 2).trim().split(/\s+/);
  if (['Z', 'X'].includes(fields[0])) return null;
  const [{ uid }, image, boot, cgroup] = await Promise.all([stat(proc), realpath(proc + '/exe'),
    readFile('/proc/sys/kernel/random/boot_id', 'utf8'), readFile(proc + '/cgroup', 'utf8')]).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  if (!image) {
    // A still-live process whose executable was deleted has unknown ownership.
    if (await lstat(proc).then(() => true, error => error.code !== 'ENOENT')) throw new LauncherError('owner-unknown');
    return null;
  }
  if (uid !== process.getuid() || !/^\d+$/.test(fields[19])) throw new LauncherError('owner-unknown');
  return { pid, image, birth: boot.trim() + '/' + fields[19], user: uid, parent: Number(fields[1]),
    cgroup: cgroup.split('\n').find(line => line.startsWith('0::'))?.slice(3) ?? null };
}

async function listener(owner, port, executable) {
  const current = await identity(owner.pid);
  if (!sameProcess(current, owner) || current.image !== executable) return false;
  const files = await readdir('/proc/' + owner.pid + '/fd');
  const socketIds = new Set((await Promise.all(files.map(file => readlink('/proc/' + owner.pid + '/fd/' + file)
    .catch(error => { if (error.code === 'ENOENT') return ''; throw error; }))))
    .map(link => /^socket:\[(\d+)\]$/.exec(link)?.[1]).filter(Boolean));
  const table = await readFile('/proc/' + owner.pid + '/net/tcp', 'utf8');
  const address = '0100007F:' + port.toString(16).toUpperCase().padStart(4, '0');
  const entries = table.split('\n').slice(1).map(line => line.trim().split(/\s+/))
    .filter(fields => fields[1] === address && fields[3] === '0A');
  return entries.length === 1 && socketIds.has(entries[0][9]) && sameProcess(owner, await identity(owner.pid));
}

async function lock(file, timeout = 0) {
  await checkLockFile(file);
  const handle = await open(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o077)) throw new LauncherError('unsafe-state-file');
    const flock = await systemTool('flock');
    const { spawn } = await import('node:child_process');
    const end = Date.now() + timeout;
    do {
      const granted = await new Promise((resolve, reject) => {
        const child = spawn(flock, ['-n', '-E', '75', '3'], { stdio: ['ignore', 'ignore', 'ignore', handle.fd] });
        child.once('error', reject);
        child.once('close', code => {
          if (code === 0 || code === 75) resolve(code === 0);
          else reject(new LauncherError('instance-lock-failed'));
        });
      });
      // The flock process locks the same open file description still held here.
      if (granted) return () => handle.close();
      if (Date.now() < end) await delay(100);
    } while (Date.now() < end);
    throw new LauncherError('instance-busy');
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function prerequisites({ allowForeground = false } = {}) {
  try { await userSystemctl(['show-environment']); } catch {
    const error = new LauncherError('service-manager-unavailable', 'Use a working systemd user session or run start --foreground in a terminal');
    if (allowForeground) return error;
    throw error;
  }
  const args = ['show-user', String(process.getuid()), '--property=Linger', '--value'];
  const { stdout } = await system('loginctl', args).catch(() => ({ stdout: '' }));
  if (stdout.trim() !== 'yes') {
    const error = new LauncherError('linger-required', 'Run loginctl enable-linger when authorized or run start --foreground in a terminal');
    if (allowForeground) return error;
    throw error;
  }
}

function quoteUnit(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value)) throw new LauncherError('configuration-invalid');
  return '"' + value.replace(/[\\"]/g, '\\$&').replaceAll('%', '%%').replaceAll('$', '$$') + '"';
}

const unitName = (instance, mode) =>
  'codex-bridge-' + instance.instanceId + (mode === 'autostart' ? '-login' : '') + '.service';

function unit(instance, mode, input) {
  const configHome = input?.environment?.XDG_CONFIG_HOME ?? process.env.XDG_CONFIG_HOME;
  if (configHome && !path.isAbsolute(configHome)) throw new LauncherError('configuration-invalid');
  const directory = path.join(configHome || path.join(homedir(), '.config'), 'systemd', 'user');
  const name = unitName(instance, mode);
  const file = path.join(directory, name);
  const descriptor = path.join(instance.directory, mode === 'autostart' ? 'autostart-input.json' : 'service-input.json');
  const lines = input && ['[Unit]', 'Description=Codex Bridge managed instance ' + instance.instanceId,
    '[Service]', 'Type=simple', 'ExecStart=:' + [input.node, input.entry, '--managed-linux', descriptor, mode].map(quoteUnit).join(' '),
    'KillMode=mixed', 'TimeoutStopSec=30s', 'Restart=no', 'UMask=0077',
    'UnsetEnvironment=NODE_OPTIONS NODE_PATH LD_PRELOAD LD_LIBRARY_PATH CONTROL_PLANE_TUNNEL_ID CONTROL_PLANE_API_KEY CODEX_BRIDGE_TOKEN OPENAI_API_KEY OPENAI_ADMIN_KEY'];
  // The ":" prefix disables systemd environment substitution, but not specifier expansion.
  if (lines) lines[4] = lines[4].replaceAll('$$', '$');
  if (lines && mode === 'autostart') lines.push('[Install]', 'WantedBy=default.target');
  return { directory, name, file, descriptor, contents: lines && lines.join('\n') + '\n' };
}

const localPath = file => typeof file === 'string' && path.posix.isAbsolute(file) &&
  path.posix.normalize(file) === file && !/[\u0000-\u001f\u007f]/u.test(file);

function queryBusPath(env) {
  if (env.DBUS_SESSION_BUS_ADDRESS !== undefined) {
    // Only a single, literal unix:path address is evidence of a local file.
    const address = env.DBUS_SESSION_BUS_ADDRESS;
    const match = /^unix:path=(\/[A-Za-z0-9_./-]+)$/.exec(address);
    return match?.[0] === address && localPath(match[1]) && !match[1].endsWith('/') ? match[1] : null;
  }
  if (env.XDG_RUNTIME_DIR !== undefined) return localPath(env.XDG_RUNTIME_DIR) ? path.posix.join(env.XDG_RUNTIME_DIR, 'bus') : null;
}

const pathInfo = file => lstat(file).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

export async function userSystemctl(args, { timeout = 5000, env = process.env, uid = process.getuid(),
  inspect = lstat, execute = system } = {}) {
  const childEnv = { ...env, LC_ALL: 'C' };
  if (env.XDG_RUNTIME_DIR === undefined && env.DBUS_SESSION_BUS_ADDRESS === undefined) {
    const runtime = '/run/user/' + uid;
    const bus = runtime + '/bus';
    const trusted = async () => {
      for (const directory of ['/', '/run', '/run/user']) {
        const info = await inspect(directory);
        if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022)) return false;
      }
      const directory = await inspect(runtime);
      if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o7777) !== 0o700) return false;
      const socket = await inspect(bus);
      return socket.isSocket() && socket.uid === uid && socket.nlink === 1;
    };
    // Supplying only the bus keeps systemctl on this socket. XDG_RUNTIME_DIR
    // also enables systemd's separate private socket transport.
    if (await trusted().catch(() => false)) childEnv.DBUS_SESSION_BUS_ADDRESS = 'unix:path=' + bus;
  }
  const query = args[0] === 'show';
  return execute('systemctl', ['--user', ...args], timeout, childEnv).catch(error => {
    if (query && error.code === 1 && /^LoadState=not-found$/m.test(error.stdout ?? '')) return { stdout: error.stdout };
    const busUnavailable = error.code === 1 &&
      /^Failed to connect to (?:user scope )?bus(?: via local transport)?: (?:No such file or directory|No medium found|Connection refused)\s*$/m
        .test(error.stderr ?? '');
    if (!query && !busUnavailable) throw error;
    const unavailable = new LauncherError('service-manager-unavailable', 'Retry from the same user’s working systemd user session');
    const queriedBus = queryBusPath(env);
    if (query && busUnavailable && queriedBus) unavailable.missingBusPath = queriedBus;
    throw unavailable;
  });
}

async function absentBusPath(file) {
  if (await pathInfo(file)) return false;
  let protectedChild = false;
  for (let directory = path.dirname(file); ; directory = path.dirname(directory)) {
    const info = await pathInfo(directory);
    if (info) {
      if (!info.isDirectory() || ![0, process.getuid()].includes(info.uid) ||
          ((info.mode & 0o022) && !(protectedChild && info.uid === 0 && (info.mode & 0o1000)))) return false;
      protectedChild = true;
    }
    if (directory === path.dirname(directory)) return true;
  }
}

// Bridge creates its persistent units in XDG_CONFIG_HOME and always writes
// their descriptor first. Check the exact labels in the standard user search
// paths as well, so on-disk overrides or leftover links keep the gate closed.
export async function noRegistrationFiles(instance, { env = process.env, home = homedir(), systemHome = userInfo().homedir,
  userRuntime = '/run/user/' + process.getuid(), missingBusPath } = {}) {
  const configuredBus = queryBusPath(env);
  if (env.SYSTEMD_UNIT_PATH || configuredBus === null ||
      (missingBusPath !== undefined && missingBusPath !== configuredBus) ||
      (env.DBUS_SESSION_BUS_ADDRESS && !missingBusPath)) return false;
  const configs = [path.join(home, '.config'), path.join(systemHome, '.config'), env.XDG_CONFIG_HOME,
    ...(env.XDG_CONFIG_DIRS || '/etc/xdg').split(':')];
  const data = [path.join(home, '.local', 'share'), path.join(systemHome, '.local', 'share'), env.XDG_DATA_HOME,
    ...(env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':')];
  const runtime = [env.XDG_RUNTIME_DIR, userRuntime].filter(Boolean);
  if (runtime.some(dir => !localPath(dir))) return false;
  const endpoints = new Set(runtime.flatMap(dir => [path.join(dir, 'bus'), path.join(dir, 'systemd', 'private')]));
  if (configuredBus) endpoints.add(configuredBus);
  for (const endpoint of endpoints) if (!await absentBusPath(endpoint)) return false;
  const directories = new Set([...configs.filter(Boolean).map(dir => path.join(dir, 'systemd', 'user')),
    ...data.filter(Boolean).map(dir => path.join(dir, 'systemd', 'user')),
    ...configs.slice(0, 3).filter(Boolean).map(dir => path.join(dir, 'systemd', 'user.control')),
    ...runtime.flatMap(dir => ['user', 'user.control', 'transient', 'generator.early', 'generator', 'generator.late']
      .map(kind => path.join(dir, 'systemd', kind))),
    '/etc/systemd/user', '/run/systemd/user', '/usr/local/lib/systemd/user', '/usr/lib/systemd/user']);
  if ([...configs, ...data, env.XDG_RUNTIME_DIR].filter(Boolean).some(dir => !path.isAbsolute(dir))) return false;
  for (const directory of directories) {
    for (const mode of ['manual', 'autostart']) {
      const name = unitName(instance, mode);
      for (const file of [name, name + '.d', 'default.target.wants/' + name, 'default.target.requires/' + name]) {
        if (await pathInfo(path.join(directory, file))) return false;
      }
    }
  }
  return true;
}

async function unitState(name) {
  const properties = ['LoadState', 'FragmentPath', 'DropInPaths', 'MainPID', 'ControlGroup', 'ActiveState',
    'Job', 'UnitFileState', 'NeedDaemonReload', 'ExecStart'];
  const { stdout } = await userSystemctl(['show', '--property=' + properties.join(','), '--', name]);
  const result = Object.fromEntries(stdout.trimEnd().split('\n').map(line => {
    const equals = line.indexOf('=');
    return [line.slice(0, equals), line.slice(equals + 1)];
  }));
  if (!result.LoadState) throw new LauncherError('owner-unknown');
  return result;
}

async function ownedUnit(instance, mode, input, { create = false } = {}) {
  const target = unit(instance, mode, input);
  const state = await unitState(target.name);
  let contents;
  try {
    const file = await lstat(target.file);
    if (!file.isFile() || file.nlink !== 1 || (file.mode & 0o022) || file.uid !== process.getuid() ||
        path.relative(target.file, await realpath(target.file)) || file.size > 8192) throw new LauncherError('owner-unknown');
    contents = await readFile(target.file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!contents && state.LoadState === 'not-found' && !state.FragmentPath && !state.DropInPaths) {
    if (!create) return { ...target, state, exists: false };
    await stateDirectory(target.directory, instance.dataRoot, true);
    const file = await open(target.file, 'wx', 0o600);
    try { await file.writeFile(target.contents); } finally { await file.close(); }
    await userSystemctl(['daemon-reload']);
    return ownedUnit(instance, mode, input);
  }
  if (!input || contents !== target.contents || state.LoadState !== 'loaded' || state.FragmentPath !== target.file ||
      state.DropInPaths || state.NeedDaemonReload !== 'no' || !state.ExecStart) {
    throw new LauncherError('owner-unknown', 'The loaded systemd unit could not be verified');
  }
  return { ...target, state, exists: true };
}

const pending = state => !!state.Job && state.Job !== '0' && state.Job !== '0 /';
const idle = state => (state.LoadState === 'not-found' || ['inactive', 'failed'].includes(state.ActiveState) &&
  state.MainPID === '0' && !state.ControlGroup) && !pending(state);
async function serviceInput(instance, mode) {
  return readState(unit(instance, mode).descriptor, { optional: true });
}

async function inspectManaged(instance) {
  return Promise.all(['manual', 'autostart'].map(async mode => {
    const input = await serviceInput(instance, mode);
    const target = await ownedUnit(instance, mode, input);
    const { state } = target;
    return { mode, input, saved: target.exists, idle: idle(state), pending: pending(state), pid: Number(state.MainPID), cgroup: state.ControlGroup };
  }));
}

const sameUnitPath = (instance, mode, prior, input) => unit(instance, mode, prior).file === unit(instance, mode, input).file;

async function prepareManaged(instance, mode, input) {
  await prerequisites();
  const prior = await serviceInput(instance, mode);
  if (prior && (prior.node !== input.node || prior.entry !== input.entry || prior.instanceId !== input.instanceId ||
    prior.configPath !== input.configPath || !sameUnitPath(instance, mode, prior, input))) {
    throw new LauncherError('owner-unknown', 'Verify the existing service registration');
  }
  await ownedUnit(instance, mode, prior);
  const descriptor = unit(instance, mode, input).descriptor;
  if (!prior) await writeExclusive(descriptor, input);
  else await replaceState(descriptor, input);
  return ownedUnit(instance, mode, input, { create: true });
}

async function stopManaged(instance, record) {
  const input = await serviceInput(instance, record.mode);
  const target = await ownedUnit(instance, record.mode, input);
  if (target.state.MainPID !== '0') {
    const owner = await identity(Number(target.state.MainPID));
    if (!owner || !owner.cgroup || owner.cgroup !== target.state.ControlGroup) throw new LauncherError('owner-unknown');
    if (!sameProcess(owner, record.owner)) {
      if (!record.pending || owner.image !== input?.node) throw new LauncherError('owner-unknown');
      const args = (await readFile('/proc/' + owner.pid + '/cmdline', 'utf8')).split('\0');
      const expected = [input.node, input.entry, '--managed-linux', target.descriptor, record.mode, ''];
      if (JSON.stringify(args) !== JSON.stringify(expected) || !sameProcess(owner, await identity(owner.pid))) {
        throw new LauncherError('owner-unknown');
      }
    }
  } else if (idle(target.state)) return;
  else if (!record.pending) throw new LauncherError('owner-unknown');
  await userSystemctl(['stop', '--', target.name], { timeout: 36000 });
  const verified = await ownedUnit(instance, record.mode, input);
  if (!idle(verified.state)) throw new LauncherError('stop-unconfirmed');
}

async function inspectAutostart(instance, { forUpdate = false } = {}) {
  if (forUpdate && (queryBusPath(process.env) === null || process.env.SYSTEMD_UNIT_PATH)) {
    throw new LauncherError('service-manager-unavailable');
  }
  const input = await serviceInput(instance, 'autostart');
  const target = await ownedUnit(instance, 'autostart', input);
  if (!target.exists) return 'disabled';
  const link = path.join(target.directory, 'default.target.wants', target.name);
  const linked = await lstat(link).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!linked && target.state.UnitFileState === 'disabled') return 'disabled';
  if (!linked?.isSymbolicLink() || path.relative(target.file, await realpath(link)) || target.state.UnitFileState !== 'enabled') {
    return 'mismatch';
  }
  return 'enabled';
}

export const linux = {
  sameUnitPath,
  identity, listener, lock, prerequisites, sameProcess, inspectManaged, prepareManaged, stopManaged, inspectAutostart, noRegistrationFiles,
  matchesManaged: (service, owner) => !!owner?.cgroup && service.pid === owner.pid && service.cgroup === owner.cgroup,
  matchesChild: (owner, parent) => owner.cgroup === parent.cgroup,
  validateManagedLaunch: true, platformServiceStop: true,
  async startManaged(instance, input) {
    const target = await prepareManaged(instance, 'manual', input);
    await userSystemctl(['start', '--no-block', '--', target.name]);
  },
  async setAutostart(instance, enabled, input) {
    const status = await inspectAutostart(instance);
    if (status === 'mismatch') throw new LauncherError('owner-unknown');
    if (enabled) await prepareManaged(instance, 'autostart', input);
    if (status !== (enabled ? 'enabled' : 'disabled')) {
      const { name } = unit(instance, 'autostart', input);
      await userSystemctl([enabled ? 'enable' : 'disable', '--', name]);
    }
    if (await inspectAutostart(instance) !== (enabled ? 'enabled' : 'disabled')) throw new LauncherError('autostart-unconfirmed');
  },
  findEditor, openEditor, approvalCapability,
  extractMember: async (archive, member, destination, limit) =>
    extractWith(await systemTool('unzip'), ['-p', archive, member], destination, limit),
  extractCodex: async (archive, member, destination, limit, signal) =>
    extractWith(await systemTool('tar'), ['-xOzf', archive, '--', member], destination, limit, signal),
  async dependencies() { await Promise.all(['flock', 'unzip', 'tar'].map(systemTool)); },
  async protect(value) { return value; },
  async unprotect(value) { return value; }
};
