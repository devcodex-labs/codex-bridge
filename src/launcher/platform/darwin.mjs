import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, open, realpath, rename, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { LauncherError } from '../config.mjs';
import { extractWith } from '../runtime.mjs';
import { readState, replaceState, stateDirectory, writeExclusive } from '../state.mjs';
import { checkedPid, checkLockFile, run, sameProcess, waitChild } from './common.mjs';
import { findEditor, openEditor, approvalCapability } from './posix.mjs';

const systemPaths = {
  launchctl: '/bin/launchctl', lsof: '/usr/sbin/lsof', ruby: '/usr/bin/ruby', unzip: '/usr/bin/unzip'
};
const environment = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' };
const background = '<key>LimitLoadToSessionType</key><string>Background</string>\n';
const plistLimit = 8192;
const readPlist = file => readState(file, { bytes: true, optional: true, limit: plistLimit });
const legacyPlist = job => Buffer.from(job.contents.replace(background, ''));

async function tool(name) {
  const file = systemPaths[name];
  try {
    const info = await stat(file);
    await access(file, constants.X_OK);
    if (info.uid === 0 && !(info.mode & 0o022) && info.isFile()) return file;
  } catch { /* Report only the fixed tool name. */ }
  throw new LauncherError('platform-dependency-missing', 'The macOS system tool ' + name + ' is required');
}

async function system(name, args, timeout = 5000) {
  return run(await tool(name), args, { env: environment, timeout, maxBuffer: 262144 });
}

// libproc supplies the executable and a microsecond birth time. Re-read the
// kernel record around proc_pidpath to detect an exit, reuse or credential change.
const processQuery = `
require 'fiddle/import'
require 'json'
module LibProc
  extend Fiddle::Importer
  dlload '/usr/lib/libproc.dylib'
  extern 'int proc_pidinfo(int, int, unsigned long long, void*, int)'
  extern 'int proc_pidpath(int, void*, unsigned int)'
end
pid = Integer(ARGV.fetch(0))
def record(pid)
  bytes = "\\0" * 136
  if LibProc.proc_pidinfo(pid, 3, 0, bytes, bytes.bytesize) != bytes.bytesize
    Process.kill(0, pid)
    abort 'process identity unavailable'
  end
  fields = bytes.unpack('L<12x72Q<2')
  fields.values_at(1, 3, 4, 5, 7, 12, 13)
end
begin
  before = record(pid)
  exit 3 if before[0] == 5
  image = "\\0" * 4096
  abort 'executable unavailable' if LibProc.proc_pidpath(pid, image, image.bytesize) <= 0
  abort 'process identity changed' unless record(pid) == before && before[1] == pid && before[3] == before[4]
  puts JSON.generate(pid: pid, parent: before[2], user: before[3],
    birth: before[5..6].join('/'), image: image.split("\\0", 2).first.force_encoding('UTF-8'))
rescue Errno::ESRCH
  exit 3
end
`;

const holdLock = `
file = File.for_fd(3, 'r+')
exit 4 unless file.flock(File::LOCK_EX | File::LOCK_NB)
STDOUT.sync = true
puts 'locked'
STDIN.read
`;

function fields(output, key) {
  const values = [...output.matchAll(new RegExp('^\\t' + key + ' = (.*)$', 'gm'))];
  if (values.length > 1) throw new LauncherError('owner-unknown');
  return values[0]?.[1];
}

function argumentsOf(output) {
  const blocks = [...output.matchAll(/^\targuments = \{\n((?:\t\t[^\n]*\n)*)\t\}$/gm)];
  return blocks.length === 1 ? blocks[0][1].slice(0, -1).split('\n').map(line => line.slice(2)) : [];
}

const xml = value => {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value)) throw new LauncherError('configuration-invalid');
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
};

export function createDarwin({ invoke = system, uid = process.getuid?.(), home, ruby = () => tool('ruby') } = {}) {
  async function identity(pid) {
    if (!checkedPid(pid)) return null;
    try {
      const { stdout } = await invoke('ruby', ['--disable-gems', '-e', processQuery, String(pid)]);
      const result = JSON.parse(stdout);
      if (result.pid !== pid || result.user !== uid || !checkedPid(result.parent) ||
          !/^\d+\/\d+$/.test(result.birth) || !path.isAbsolute(result.image)) throw new Error();
      result.image = await realpath(result.image);
      return result;
    } catch (error) {
      if (error.code === 3) return null;
      throw new LauncherError('owner-unknown');
    }
  }

  async function listener(owner, port, executable) {
    if (owner.image !== executable || !sameProcess(owner, await identity(owner.pid))) return false;
    const output = await invoke('lsof', ['-nP', '-a', '-i4TCP:' + port, '-sTCP:LISTEN', '-Fpfn'])
      .then(result => result.stdout, () => '');
    const listener = /^p(\d+)\nf\d+\nn127\.0\.0\.1:(\d+)\n?$/.exec(output);
    return Number(listener?.[1]) === owner.pid && Number(listener?.[2]) === port &&
      sameProcess(owner, await identity(owner.pid));
  }

  async function lock(file, timeout = 0) {
    await checkLockFile(file);
    const handle = await open(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || (info.mode & 0o077)) {
        throw new LauncherError('unsafe-state-file');
      }
      const executable = await ruby();
      const end = Date.now() + timeout;
      do {
        const child = spawn(executable, ['--disable-gems', '-e', holdLock], {
          env: environment, stdio: ['pipe', 'pipe', 'ignore', handle.fd]
        });
        child.stdin.on('error', () => {});
        const done = waitChild(child);
        const grant = new Promise(resolve => child.stdout.once('data', bytes => resolve(bytes.toString() === 'locked\n')));
        let timer;
        const timedOut = new Promise(resolve => { timer = setTimeout(() => resolve(false), 5000); });
        const locked = await Promise.race([grant, done.then(() => false), timedOut]);
        clearTimeout(timer);
        if (locked) return async () => {
          child.stdin.end();
          await done;
        };
        child.stdin.destroy();
        child.kill();
        if ((await done).code !== 4) throw new LauncherError('instance-lock-failed');
        if (Date.now() < end) await delay(75);
      } while (Date.now() < end);
      throw new LauncherError('instance-busy');
    } finally { await handle.close(); }
  }

  const domain = mode => (mode === 'autostart' ? 'gui/' : 'user/') + uid;
  const ctl = (...args) => invoke('launchctl', args, args[0] === 'bootout' ? 35000 : 5000);
  const unavailable = () => new LauncherError('service-manager-unavailable',
    'Use a macOS user launchd session or run start --foreground in a terminal');
  const missingDomain = (error, mode) => error.code === 112 || (mode === 'autostart' && error.code === 125 &&
    /Could not print domain: 125: Domain does not support specified action\./.test(error.stderr ?? ''));

  async function prerequisites({ allowForeground = false, login = false } = {}) {
    try {
      if (uid === 0) throw unavailable();
      await ctl('print', domain(login ? 'autostart' : 'manual'));
    } catch {
      if (allowForeground) return unavailable();
      throw unavailable();
    }
  }

  function target(instance, mode, input) {
    const login = mode === 'autostart';
    const label = 'com.devcodex.codex-bridge.' + instance.instanceId + (login ? '.login' : '.manual');
    const directory = login ? path.join(home ?? homedir(), 'Library', 'LaunchAgents') : instance.directory;
    const file = path.join(directory, label + '.plist');
    const descriptor = path.join(instance.directory, login ? 'autostart-input.json' : 'service-input.json');
    const args = input && ['/usr/bin/env', '-i', input.node, input.entry, '--managed-darwin', descriptor, mode];
    const contents = args && '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
      '<plist version="1.0"><dict>\n<key>Label</key><string>' + xml(label) + '</string>\n' +
      (login ? '' : background) +
      '<key>ProgramArguments</key><array>' + args.map(arg => '<string>' + xml(arg) + '</string>').join('') + '</array>\n' +
      '<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><false/>\n<key>Umask</key><integer>63</integer>\n' +
      '<key>ExitTimeOut</key><integer>30</integer>\n</dict></plist>\n';
    return { directory, file, descriptor, args, contents, label, service: domain(mode) + '/' + label, mode };
  }

  async function inspect(instance, mode, input) {
    const base = target(instance, mode);
    input ??= await readState(base.descriptor, { optional: true });
    if (input && (input.instanceId !== instance.instanceId || input.root !== instance.dataRoot ||
        (instance.configPath !== undefined && input.configPath !== instance.configPath) ||
        !path.isAbsolute(input.node) || !path.isAbsolute(input.entry))) throw new LauncherError('owner-unknown');
    const job = target(instance, mode, input);
    const saved = await stateDirectory(job.directory, instance.dataRoot) ? await readPlist(job.file) : null;
    if (saved && (!input || !saved.equals(Buffer.from(job.contents)))) {
      // Compare full templates. Never normalize or strip fields from the file on disk.
      if (!input || mode !== 'manual' || !saved.equals(legacyPlist(job))) {
        throw new LauncherError('owner-unknown');
      }
      job.legacy = true;
    }
    let output;
    try {
      output = (await ctl('print', job.service)).stdout;
    } catch (error) {
      if (error.code !== 113 && !missingDomain(error, mode)) throw unavailable();
      // Confirm a missing job against its domain, including headless sessions.
      const exists = await ctl('print', domain(mode)).then(() => {
        if (error.code !== 113) throw unavailable();
        return true;
      }, cause => {
        if (cause.code === 113 || missingDomain(cause, mode)) return false;
        throw unavailable();
      });
      return { ...job, input, exists, saved: saved !== null, loaded: false, idle: true, pid: 0 };
    }
    const pidValue = fields(output, 'pid');
    const state = fields(output, 'state');
    if (!input || fields(output, 'path') !== job.file || fields(output, 'program') !== job.args[0] ||
        JSON.stringify(argumentsOf(output)) !== JSON.stringify(job.args) || !state ||
        (pidValue !== undefined && !checkedPid(Number(pidValue)))) throw new LauncherError('owner-unknown');
    const pid = Number(pidValue ?? 0);
    return { ...job, input, exists: true, saved: saved !== null, loaded: true, idle: !pid && state === 'not running', pid };
  }

  // Under the command lock, upgrade only an unloaded job. Both templates use
  // the same descriptor, so the previous descriptor remains valid across rename.
  async function upgradeManual(instance, job) {
    const temp = path.join(job.directory, '.new-' + randomUUID());
    const handle = await open(temp, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(job.contents);
        await handle.sync();
      } finally { await handle.close(); }
      const current = await inspect(instance, 'manual');
      if (!current.exists) throw unavailable();
      if (current.loaded) throw new LauncherError('instance-busy');
      if (!current.legacy || !await stateDirectory(job.directory, instance.dataRoot) ||
          JSON.stringify(await readState(job.descriptor)) !== JSON.stringify(job.input) ||
          !(await readPlist(temp))?.equals(Buffer.from(job.contents)) ||
          !(await readPlist(job.file))?.equals(legacyPlist(job))) {
        throw new LauncherError('owner-unknown');
      }
      await rename(temp, job.file);
    } catch (error) {
      // A missing temporary file may mean rename already published the new bytes.
      await unlink(temp).catch(() => { throw new LauncherError('registration-unconfirmed'); });
      throw error;
    }
    try {
      const directory = await open(job.directory, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } catch { throw new LauncherError('registration-unconfirmed'); }
  }

  function checkRegistration(job, input) {
    if (job.input && ['node', 'entry', 'instanceId', 'root', 'configPath'].some(key => job.input[key] !== input[key])) {
      throw new LauncherError('owner-unknown');
    }
  }

  function plannedTarget(instance, mode, input) {
    const planned = target(instance, mode, input);
    if (Buffer.byteLength(planned.contents) > plistLimit) throw new LauncherError('unsafe-state-file');
    return planned;
  }

  async function install(instance, job, input) {
    checkRegistration(job, input);
    if (job.loaded && !job.idle && job.input?.build !== input.build) throw new LauncherError('instance-busy');
    const planned = plannedTarget(instance, job.mode, input);
    const previous = job.input;
    await stateDirectory(job.directory, instance.dataRoot, true);
    if ((await lstat(job.directory)).uid !== process.getuid()) throw new LauncherError('unsafe-state-directory');
    if (job.legacy) await upgradeManual(instance, job);
    if (previous) await replaceState(job.descriptor, input);
    else await writeExclusive(job.descriptor, input);
    if (!job.saved) {
      let handle;
      try {
        handle = await open(job.file, 'wx', 0o600);
        await handle.writeFile(planned.contents);
        await handle.sync();
      } catch (error) {
        if (handle) await unlink(job.file);
        if (previous) await replaceState(job.descriptor, previous);
        else await unlink(job.descriptor);
        throw error;
      } finally { await handle?.close(); }
    }
    return planned;
  }

  const matchesManaged = (job, owner) => !!owner && job.pid === owner.pid && job.input?.node === owner.image;

  async function inspectAutostart(instance) {
    const job = await inspect(instance, 'autostart');
    if (!job.saved) return 'disabled';
    if (job.exists) {
      const { stdout } = await ctl('print-disabled', domain('autostart')).catch(() => { throw unavailable(); });
      if (!/^disabled services = \{/m.test(stdout)) throw new LauncherError('autostart-unverified');
      const override = stdout.split('\n').find(line => line.includes('"' + job.label + '"'));
      if (override && !/=>\s*(?:enabled|false)\s*$/.test(override)) return 'mismatch';
    }
    return 'enabled';
  }

  return {
    identity, listener, lock, prerequisites, sameProcess, matchesManaged, inspectAutostart,
    validateManagedLaunch: true, platformServiceStop: true,
    inspectManaged: instance => Promise.all(['manual', 'autostart'].map(mode => inspect(instance, mode))),
    validateManualStart(instance, input) { plannedTarget(instance, 'manual', input); },
    async startManaged(instance, input, _workerFile, dispatch = {}) {
      // A bootout here belongs to the previous registration, never to the new run.
      dispatch.attempted = false;
      await prerequisites();
      let prior = await inspect(instance, 'manual');
      if (!prior.idle) throw new LauncherError('instance-busy');
      if (prior.loaded) {
        checkRegistration(prior, input);
        plannedTarget(instance, 'manual', input);
        await ctl('bootout', prior.service);
        const after = await inspect(instance, 'manual');
        if (after.loaded) throw new LauncherError('stop-unconfirmed');
        if ((prior.saved && !after.saved) || (prior.legacy && !after.legacy)) throw new LauncherError('owner-unknown');
        prior = after;
      }
      if (!prior.exists) throw unavailable();
      const job = await install(instance, prior, input);
      dispatch.attempted = true;
      await ctl('bootstrap', domain('manual'), job.file);
    },
    async stopManaged(instance, record) {
      const job = await inspect(instance, record.mode);
      if (!job.loaded) return;
      const owner = job.pid ? await identity(job.pid) : null;
      if ((job.pid && (!sameProcess(record.owner, owner) || !matchesManaged(job, owner))) || (!job.pid && !job.idle)) {
        throw new LauncherError('owner-unknown');
      }
      await ctl('bootout', job.service);
      const deadline = Date.now() + 30000;
      do {
        const next = await inspect(instance, record.mode);
        const current = job.pid ? await identity(job.pid) : null;
        if ((next.pid && next.pid !== job.pid) || (current && !sameProcess(current, owner))) {
          throw new LauncherError('owner-unknown');
        }
        if (!next.loaded && !current) return;
        await delay(150);
      } while (Date.now() < deadline);
      throw new LauncherError('stop-unconfirmed');
    },
    async setAutostart(instance, enabled, input) {
      const current = await inspectAutostart(instance);
      if (current === 'mismatch') throw new LauncherError('owner-unknown');
      const job = await inspect(instance, 'autostart');
      if (enabled) {
        await prerequisites({ login: true });
        await install(instance, job, input);
      } else if (job.saved) await unlink(job.file);
      if (await inspectAutostart(instance) !== (enabled ? 'enabled' : 'disabled')) {
        throw new LauncherError('autostart-unconfirmed');
      }
    },
    findEditor, openEditor, approvalCapability,
    extractMember: async (archive, member, destination, limit) =>
      extractWith(await tool('unzip'), ['-p', archive, member], destination, limit),
    async dependencies() { await Promise.all(Object.keys(systemPaths).map(tool)); },
    async protect(value) { return value; },
    async unprotect(value) { return value; }
  };
}

export const darwin = createDarwin();
