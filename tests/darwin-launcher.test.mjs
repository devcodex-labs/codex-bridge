import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import fs, { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { isMachExecutable } from '../src/codex-executable.mjs';
import { runCommand } from '../src/launcher/commands.mjs';
import { selectInstance, userDataRoot } from '../src/launcher/config.mjs';
import { commitCredentials, savedToken } from '../src/launcher/credentials.mjs';
import { platform } from '../src/launcher/platform/index.mjs';
import { readLifecycle, runDirectory, stateDirectory, writeExclusive } from '../src/launcher/state.mjs';
import { launchFile, startManaged, stopManaged, supervisorEntry } from '../src/launcher/supervisor.mjs';
import { createDarwin, darwin } from '../src/launcher/platform/darwin.mjs';
import { portFree } from '../src/launcher/platform/common.mjs';
import { runtimeSpec } from '../src/launcher/runtime.mjs';

const background = '<key>LimitLoadToSessionType</key><string>Background</string>\n';

async function workspace(t) {
  const base = await realpath(new URL('..', import.meta.url));
  const folder = await realpath(await mkdtemp(path.join(base, 'bridge-darwin-')));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

test('Darwin runtime and Mach-O validation distinguish Intel and Apple Silicon', async t => {
  const root = await workspace(t);
  assert.equal(userDataRoot('darwin', root), path.join(root, 'Library', 'Application Support', 'CodexBridge'));
  const x64 = runtimeSpec(root, 'darwin', 'x64');
  const arm64 = runtimeSpec(root, 'darwin', 'arm64');
  assert.match(x64.asset, /darwin-amd64\.zip$/);
  assert.match(arm64.asset, /darwin-arm64\.zip$/);
  assert.notEqual(x64.hashes[0], x64.hashes[1]);
  assert.notEqual(x64.hashes[1], arm64.hashes[1]);
  assert.throws(() => runtimeSpec(root, 'darwin', 'ia32'), /runtime-platform-unsupported/);
  const file = path.join(root, 'macho');
  const slice = Buffer.alloc(32);
  slice.writeUInt32LE(0xfeedfacf);
  slice.writeUInt32LE(0x0100000c, 4);
  slice.writeUInt32LE(2, 12);
  await writeFile(file, slice);
  assert.equal(await isMachExecutable(file, 'arm64'), true);
  assert.equal(await isMachExecutable(file, 'x64'), false);
  const fat = Buffer.alloc(128);
  fat.writeUInt32BE(0xcafebabe);
  fat.writeUInt32BE(1, 4);
  fat.writeUInt32BE(0x0100000c, 8);
  fat.writeUInt32BE(64, 16);
  fat.writeUInt32BE(32, 20);
  slice.copy(fat, 64);
  await writeFile(file, fat);
  assert.equal(await isMachExecutable(file, 'arm64'), true);
  fat.writeUInt32BE(120, 16);
  await writeFile(file, fat);
  assert.equal(await isMachExecutable(file, 'arm64'), false);
});

test('Darwin simulated launchctl separates manual registration, login intent and unknown ownership', {
  skip: process.platform === 'win32'
}, async t => {
  const home = await workspace(t);
  const dataRoot = path.join(home, 'Library', 'Application Support', 'CodexBridge');
  const instance = { instanceId: 'a'.repeat(64), dataRoot, directory: path.join(dataRoot, 'instances', 'a'.repeat(64)) };
  await mkdir(instance.directory, { recursive: true, mode: 0o700 });
  const uid = process.getuid();
  const node = await realpath(process.execPath);
  const input = { node, entry: path.join(home, 'A & B', 'supervisor.mjs'), configPath: path.join(home, 'config.json'),
    instanceId: instance.instanceId, root: dataRoot, build: 'verified' };
  const owner = { pid: 1234, user: uid, parent: 1, birth: '123/456', image: node };
  const serviceName = 'com.devcodex.codex-bridge.' + instance.instanceId + '.manual';
  const args = ['/usr/bin/env', '-i', node, input.entry, '--managed-darwin',
    path.join(instance.directory, 'service-input.json'), 'manual'];
  let service, live, gui = true, malformed = false, startFailure = false, competing = false;
  const missing = () => { throw Object.assign(new Error('service missing'), { code: 113 }); };
  const adapter = createDarwin({ uid: uid || 501, home, invoke: async (tool, call) => {
    if (tool === 'ruby') {
      if (!live) throw Object.assign(new Error(), { code: 3 });
      return { stdout: JSON.stringify({ ...owner, user: uid || 501 }) };
    }
    if (tool === 'lsof') return { stdout: 'p1234\nf19\nn127.0.0.1:4444\n' +
      (competing ? 'p4444\nf21\nn127.0.0.1:4444\n' : '') };
    const [verb, name, file] = call;
    if (verb === 'print-disabled') return { stdout: 'disabled services = {\n}\n' };
    if (verb === 'bootstrap') {
      assert.equal(name, 'user/' + (uid || 501));
      if (startFailure) throw new Error('bootstrap failed');
      service = file;
      return {};
    }
    if (verb === 'bootout') {
      assert.equal(name, 'user/' + (uid || 501) + '/' + serviceName);
      service = null;
      live = false;
      return {};
    }
    if (name.startsWith('gui/')) {
      if (!gui) throw Object.assign(new Error('headless'), { code: 125,
        stderr: 'Could not print domain: 125: Domain does not support specified action.' });
      if (name.includes('.login')) missing();
    }
    if (name.endsWith('.manual')) {
      if (!service) missing();
      return { stdout: '\tpath = ' + (malformed ? '/unknown' : service) + '\n\tprogram = /usr/bin/env\n' +
        '\tstate = ' + (live ? 'running\n\tpid = 1234' : 'not running') +
        '\n\targuments = {\n' + args.map(arg => '\t\t' + arg + '\n').join('') + '\t}\n' };
    }
    return { stdout: '' };
  } });

  assert.equal(await adapter.inspectAutostart(instance), 'disabled');
  await adapter.startManaged(instance, input);
  assert.match(await readFile(service, 'utf8'), /A &amp; B/);
  assert.equal(await adapter.inspectAutostart(instance), 'disabled');
  live = true;
  const verified = await adapter.identity(1234);
  assert.equal(await adapter.listener(verified, 4444, node), true);
  competing = true;
  assert.equal(await adapter.listener(verified, 4444, node), false);
  await assert.rejects(adapter.stopManaged(instance, { mode: 'manual', owner: { ...verified, birth: '123/457' } }), /owner-unknown/);
  malformed = true;
  await assert.rejects(adapter.inspectManaged(instance), /owner-unknown/);
  malformed = false;
  await adapter.stopManaged(instance, { mode: 'manual', owner: verified });
  assert.equal(await adapter.identity(1234), null);
  await assert.rejects(adapter.startManaged(instance, { ...input, entry: input.entry + '.other' }), /owner-unknown/);
  assert.equal(service, null);
  startFailure = true;
  await assert.rejects(adapter.startManaged(instance, input), /bootstrap failed/);
  assert.equal((await adapter.inspectManaged(instance))[0].loaded, false);
  await adapter.setAutostart(instance, true, input);
  const loginFile = path.join(home, 'Library', 'LaunchAgents', serviceName.replace(/manual$/, 'login.plist'));
  assert.doesNotMatch(await readFile(loginFile, 'utf8'), /LimitLoadToSessionType/);
  assert.equal(await adapter.inspectAutostart(instance), 'enabled');
  gui = false;
  assert.equal(await adapter.inspectAutostart(instance), 'enabled');
  await adapter.setAutostart(instance, false);
  assert.equal(await adapter.inspectAutostart(instance), 'disabled');
  startFailure = false;
  await adapter.startManaged(instance, input);
  assert.equal((await readFile(service, 'utf8')).split(background).length, 2);
});

test('Darwin missing user domain explicitly offers foreground only', async () => {
  const adapter = createDarwin({ uid: 501, invoke: async () => { throw Object.assign(new Error(), { code: 113 }); } });
  assert.match((await adapter.prerequisites({ allowForeground: true })).message, /start --foreground/);
  await assert.rejects(adapter.prerequisites(), /service-manager-unavailable/);
  assert.equal(await adapter.approvalCapability('manual'), false);
});

test('native macOS kernel identity, listener and lock smoke', { skip: process.platform !== 'darwin' }, async t => {
  const root = await workspace(t);
  await darwin.dependencies();
  const own = await darwin.identity(process.pid);
  assert.equal(own.image, await realpath(process.execPath));
  assert.equal(own.parent, process.ppid);
  const file = path.join(root, 'test.lock');
  const release = await darwin.lock(file);
  try { await assert.rejects(darwin.lock(file), /instance-busy/); }
  finally { await release(); }
  await (await darwin.lock(file))();
  const { createServer } = await import('node:net');
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try { assert.equal(await darwin.listener(own, port, own.image), true); }
  finally { await new Promise(resolve => server.close(resolve)); }
  await portFree(port);
});

async function temporaryUserJob(home, selected) {
  const dataRoot = path.join(home, 'Application Support', 'CodexBridge');
  const instanceId = selected?.instanceId ?? randomBytes(32).toString('hex');
  const instance = selected ?? { dataRoot, instanceId, directory: path.join(dataRoot, 'instances', instanceId) };
  await mkdir(instance.directory, { recursive: true, mode: 0o700 });
  const entry = path.join(home, 'test supervisor.mjs');
  await writeFile(entry, 'setTimeout(() => process.exit(0), 20000);\n', { mode: 0o600, flag: 'wx' });
  const input = { node: await realpath(process.execPath), entry, configPath: path.join(home, 'config.json'),
    instanceId, root: dataRoot, build: 'native-launchd-fixture' };
  const label = 'com.devcodex.codex-bridge.' + instanceId + '.manual';
  return { instance, input, label, file: path.join(instance.directory, label + '.plist') };
}

async function legacyManual(t, bytes) {
  const home = await workspace(t);
  const selected = bytes && await selectInstance(undefined, home, path.join(home, 'Application Support', 'CodexBridge'));
  const { instance, input, label, file } = await temporaryUserJob(home, selected);
  if (selected) input.configPath = selected.configPath;
  instance.configPath = input.configPath;
  const descriptor = path.join(instance.directory, 'service-input.json');
  const args = ['/usr/bin/env', '-i', input.node, input.entry, '--managed-darwin', descriptor, 'manual'];
  const xml = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const template = () => '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0"><dict>\n<key>Label</key><string>' + label + '</string>\n' +
    '<key>ProgramArguments</key><array>' + args.map(arg => '<string>' + xml(arg) + '</string>').join('') + '</array>\n' +
    '<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><false/>\n<key>Umask</key><integer>63</integer>\n' +
    '<key>ExitTimeOut</key><integer>30</integer>\n</dict></plist>\n';
  if (bytes) {
    // Two real paths with XML expansion, each below macOS PATH_MAX.
    args[2] = path.join(home, 'node');
    args[3] = path.join(home, '启动.mjs');
    const extra = bytes - Buffer.byteLength(template());
    // Five components in both paths, each '/' costs one byte and each '&amp;' five.
    const dir = path.join(home, ...Array(5).fill('&'.repeat(Math.floor((extra - 10) / 50))));
    await mkdir(dir, { recursive: true });
    input.node = args[2] = path.join(dir, 'node');
    args[3] = path.join(dir, '启动.mjs');
    args[3] += 'x'.repeat(bytes - Buffer.byteLength(template()));
    input.entry = args[3];
    await writeFile(input.node, '', { mode: 0o700 });
    await writeFile(input.entry, '');
    const resolve = fs.realpath;
    const paths = t.mock.method(fs, 'realpath', file => resolve(
      file === process.execPath ? input.node : file === supervisorEntry ? input.entry : file));
    syncBuiltinESMExports();
    t.after(() => { paths.mock.restore(); syncBuiltinESMExports(); });
    assert.equal(Buffer.byteLength(template()), bytes);
  }
  const legacy = template();
  await writeFile(file, legacy, { mode: 0o600 });
  await writeFile(descriptor, JSON.stringify(input) + '\n', { mode: 0o600 });
  const owner = { pid: process.pid === 1234 ? 1235 : 1234, parent: 1, user: 501, birth: '123/456', image: input.node };
  const state = { loaded: false, live: false, writes: [] };
  const missing = code => { throw Object.assign(new Error('missing'), { code }); };
  const adapter = createDarwin({ home, uid: 501, invoke: async (tool, [verb, name, plist]) => {
    if (tool === 'ruby') return state.live ? { stdout: JSON.stringify(owner) } : missing(3);
    assert.equal(tool, 'launchctl');
    if (verb === 'print') {
      if (name.startsWith('gui/')) return missing(112);
      if (name === 'user/501') return state.domainLost ? missing(112) : {};
      assert.equal(name, 'user/501/' + label);
      await state.onInspect?.();
      if (!state.loaded) return missing(113);
      return { stdout: '\tpath = ' + file + '\n\tprogram = /usr/bin/env\n\tstate = ' +
        (state.live ? 'running\n\tpid = ' + owner.pid : 'not running') +
        '\n\targuments = {\n' + args.map(arg => '\t\t' + arg + '\n').join('') + '\t}\n' };
    }
    state.writes.push(verb);
    if (verb === 'bootout') {
      assert.equal(name, 'user/501/' + label);
      await state.beforeStop?.();
      state.loaded = state.live = false;
      if (state.loseAfterStop) state.domainLost = true;
      if (state.removeAfterStop) await rm(file);
      return {};
    }
    assert.deepEqual([verb, name, plist], ['bootstrap', 'user/501', file]);
    if (state.reject) throw new Error('bootstrap rejected');
    state.loaded = true;
    await state.onBootstrap?.();
    return {};
  } });
  return { instance, input, file, descriptor, legacy, owner, state, adapter,
    start: () => adapter.startManaged(instance, { ...input, build: 'new-build' }) };
}

async function supervisedManual(t, bytes, active = false) {
  const f = await legacyManual(t, bytes);
  const { instance, input, adapter, state, owner } = f;
  state.loaded = true;
  state.live = active;
  const identity = adapter.identity;
  adapter.identity = async pid => pid === process.pid ? { ...owner, pid } : identity(pid);
  for (const method of ['identity', 'startManaged', 'stopManaged']) t.mock.method(platform, method, adapter[method]);
  const deployment = { build: { sha256: 'b'.repeat(64) } };
  const runId = randomUUID();
  const record = { instanceId: instance.instanceId, mode: 'manual', runId, owner, node: input.node,
    phase: active ? 'active' : 'stopped', port: 8765 };
  const lifecycle = path.join(instance.directory, 'lifecycle.json');
  await stateDirectory(runDirectory(instance, runId), instance.dataRoot, true);
  await writeExclusive(lifecycle, record);
  const snapshot = { config: { port: record.port }, build: deployment.build.sha256 };
  const launch = () => startManaged(instance, deployment, 'manual', snapshot);
  const restart = async () => {
    await savedToken(instance, adapter, true);
    await commitCredentials(instance, adapter, { id: 'tunnel_' + 'a'.repeat(32), key: randomBytes(12).toString('hex') }, null);
    const sink = { write() {} };
    return runCommand({ name: 'restart' }, { deployment, dataRoot: instance.dataRoot, cwd: instance.dataRoot,
      adapter: { ...adapter, lock: async () => () => {} }, io: { stdout: sink, stderr: sink },
      operations: { startManaged, stopManaged, checkStartupCodex: async () => {},
        inspectInstance: async () => ({ state: 'active', mode: 'manual', runId, record }),
        prepareStartup: async () => snapshot, startupSnapshot: async () => snapshot } });
  };
  const unchanged = async () => {
    assert.deepEqual(state.writes, []);
    assert.equal(platform.stopManaged.mock.callCount(), 0);
    assert.equal(platform.startManaged.mock.callCount(), active ? 0 : 1);
    assert.equal(state.loaded, true);
    assert.equal(state.live, active);
    assert.equal(await readFile(f.file, 'utf8'), f.legacy);
    assert.equal(await readFile(f.descriptor, 'utf8'), JSON.stringify(input) + '\n');
    assert.deepEqual(await readLifecycle(instance), record);
    await assert.rejects(lstat(launchFile(instance)), { code: 'ENOENT' });
    await assert.rejects(lstat(path.join(runDirectory(instance, runId), 'stop.json')), { code: 'ENOENT' });
  };
  return { ...f, lifecycle, record, launch, restart, unchanged };
}

// Never log command text, paths, raw launchctl output or session identifiers.
async function launchFailure(error, uid, file, run = spawnSync) {
  if (!error.cmd) return error;
  const exit = Number.isInteger(error.code) ? error.code : 'unknown';
  if (error.cmd !== '/bin/launchctl bootstrap user/' + uid + ' ' + file) {
    return new Error(`launchd ${process.arch} unexpected command failure, exit=${exit}`);
  }
  function probe(...args) {
    try { return run(...args); } catch { return {}; }
  }
  const lint = probe('/usr/bin/plutil', ['-lint', '--', file], { stdio: 'ignore', timeout: 5000 });
  const stderr = String(error.stderr ?? '');
  const reason = /permission denied|operation not permitted/i.test(stderr) ? 'denied'
    : /no such file or directory/i.test(stderr) ? 'missing'
    : /input\/output error/i.test(stderr) ? 'io' : stderr ? 'other' : 'empty';
  const manager = probe('/bin/launchctl', ['managername'], {
    encoding: 'utf8', timeout: 5000, maxBuffer: 1024, stdio: ['ignore', 'pipe', 'ignore']
  });
  const name = manager.status === 0 && manager.stdout?.trim();
  const session = ['Aqua', 'Background', 'StandardIO', 'LoginWindow', 'System'].includes(name) ? name : 'unknown';
  const parent = await lstat(path.dirname(file)).catch(() => null);
  const plist = await lstat(file).catch(() => null);
  const canonical = await realpath(file).catch(() => null);
  const mode = info => info ? (info.mode & 0o7777).toString(8) : 'unknown';
  const owned = parent?.isDirectory() && plist?.isFile() && parent.uid === uid && plist.uid === uid;
  return new Error(`launchd ${process.arch} user domain readable, bootstrap exit=${exit}, plist lint exit=${lint.status ?? 'unknown'}` +
    `, stderr=${reason}, manager=${session}, euidMatches=${process.geteuid() === uid}, canonical=${canonical === file}` +
    `, owned=${!!owned}, parentMode=${mode(parent)}, plistMode=${mode(plist)}`);
}

test('Darwin simulated readable user domain does not imply bootstrap success', {
  skip: process.platform === 'win32'
}, async t => {
  const home = await workspace(t);
  const { instance, input, label, file } = await temporaryUserJob(home);
  const calls = [];
  const failure = Object.assign(new Error('Bootstrap failed: 5: Input/output error'), {
    code: 5, cmd: '/bin/launchctl bootstrap user/501 ' + file, stderr: 'private fixture output'
  });
  const adapter = createDarwin({ home, uid: 501, invoke: async (tool, args) => {
    assert.equal(tool, 'launchctl');
    calls.push(args);
    if (args[0] === 'print' && args[1] === 'user/501') return { stdout: '' };
    if (args[0] === 'print') throw Object.assign(new Error('missing job'), { code: 113 });
    throw failure;
  } });
  await adapter.prerequisites();
  await assert.rejects(adapter.startManaged(instance, input), error => error === failure);
  assert.deepEqual(calls[0], ['print', 'user/501']);
  assert.deepEqual(calls.filter(([verb]) => verb !== 'print'), [['bootstrap', 'user/501', file]]);
  const descriptor = path.join(instance.directory, 'service-input.json');
  assert.deepEqual(JSON.parse(await readFile(descriptor, 'utf8')), input);
  const plist = await readFile(file, 'utf8');
  assert.ok(plist.includes('<key>Label</key><string>' + label + '</string>'));
  const escaped = descriptor.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  assert.ok(plist.includes('<string>--managed-darwin</string><string>' + escaped + '</string><string>manual</string>'));
  const diagnostic = await launchFailure(failure, 501, file, () => ({ status: 0, stdout: 'private fixture output' }));
  const prefix = `launchd ${process.arch} user domain readable, bootstrap exit=5, plist lint exit=0`;
  assert.equal(diagnostic.message, prefix + `, stderr=other, manager=unknown, euidMatches=${process.geteuid() === 501}` +
    `, canonical=true, owned=${process.getuid() === 501}, parentMode=700, plistMode=600`);
  const io = await launchFailure({ ...failure, stderr: 'Bootstrap failed: 5: Input/output error' }, 501, file,
    (tool, args) => {
      if (tool === '/usr/bin/plutil') return { status: 0 };
      assert.equal(tool, '/bin/launchctl');
      assert.deepEqual(args, ['managername']);
      return { status: 0, stdout: 'Aqua\n' };
    });
  assert.ok(io.message.startsWith(prefix + ', stderr=io, manager=Aqua,'));
  for (const failing of ['/usr/bin/plutil', '/bin/launchctl']) {
    const result = await launchFailure(failure, 501, file, tool => {
      if (tool === failing) throw new Error('private probe output');
      return { status: 0, stdout: 'Aqua' };
    });
    assert.ok(result.message.startsWith(`launchd ${process.arch} user domain readable, bootstrap exit=5,`));
    assert.ok(result.message.includes(failing === '/usr/bin/plutil' ? 'lint exit=unknown' : 'manager=unknown'));
    assert.doesNotMatch(result.message, /private/);
  }
  await t.test('supervisor leaves an idle registration intact on entry mismatch', async t => {
    const f = await supervisedManual(t);
    await assert.rejects(f.launch(), /owner-unknown/);
    await f.unchanged();
  });
  await t.test('supervisor does not repeat an unconfirmed idle bootout', async t => {
    const f = await supervisedManual(t, 8100);
    f.state.beforeStop = () => { throw new Error('bootout unknown'); };
    await assert.rejects(f.launch(), /bootout unknown/);
    assert.deepEqual(f.state.writes, ['bootout']);
    assert.equal(await readFile(f.file, 'utf8'), f.legacy);
    await assert.rejects(lstat(launchFile(f.instance)), { code: 'ENOENT' });
  });
  await t.test('supervisor refuses to recreate a current plist lost during bootout', async t => {
    const f = await supervisedManual(t, 8100);
    await writeFile(f.file, f.legacy.replace('<key>ProgramArguments', background + '<key>ProgramArguments'));
    f.state.removeAfterStop = f.state.reject = true;
    await assert.rejects(f.launch(), /owner-unknown/);
    assert.deepEqual(f.state.writes, ['bootout']);
    await assert.rejects(lstat(f.file), { code: 'ENOENT' });
    assert.deepEqual(JSON.parse(await readFile(f.descriptor)), f.input);
  });
  await t.test('descriptor publication failure before bootstrap only cancels the intent', async t => {
    const f = await supervisedManual(t, 8100);
    f.state.loaded = false;
    const rename = fs.rename;
    const fault = t.mock.method(fs, 'rename', async (from, to) => {
      await rename(from, to);
      if (to === f.descriptor) throw new Error('descriptor receipt lost');
    });
    syncBuiltinESMExports();
    try { await assert.rejects(f.launch(), /descriptor receipt lost/); }
    finally { fault.mock.restore(); syncBuiltinESMExports(); }
    assert.deepEqual(f.state.writes, []);
    assert.equal(platform.stopManaged.mock.callCount(), 0);
    assert.equal(JSON.parse(await readFile(f.descriptor)).build, 'b'.repeat(64));
    assert.equal((await f.adapter.inspectManaged(f.instance))[0].saved, true);
    await assert.rejects(lstat(launchFile(f.instance)), { code: 'ENOENT' });
  });
  for (const owned of [true, false]) await t.test('supervisor reconciles lost bootstrap receipt with ownership=' + owned, async t => {
    const f = await supervisedManual(t, 8100);
    f.state.loaded = false;
    f.state.onBootstrap = async () => {
      f.state.live = true;
      const { runId } = JSON.parse(await readFile(launchFile(f.instance)));
      if (owned) await writeFile(f.lifecycle, JSON.stringify({ ...f.record, runId, phase: 'active' }));
      throw new Error('bootstrap unknown');
    };
    await assert.rejects(f.launch(), owned ? /bootstrap unknown/ : /owner-unknown/);
    assert.deepEqual(f.state.writes, owned ? ['bootstrap', 'bootout'] : ['bootstrap']);
    assert.equal(f.state.live, !owned);
    await assert.rejects(lstat(launchFile(f.instance)), { code: 'ENOENT' });
  });
  for (const active of [false, true]) for (const bytes of [8131, 8132]) {
    await t.test('manual plist boundary ' + bytes + (active ? ' restart' : ' idle start'), async t => {
      const f = await supervisedManual(t, bytes, active);
      const [job] = await f.adapter.inspectManaged(f.instance);
      assert.equal(Buffer.byteLength(job.contents), bytes + 61);
      assert.equal(job.contents.replace(background, ''), f.legacy);
      f.state.reject = true; // Stop at the simulated bootstrap, before readiness probes.
      const result = active ? f.restart() : f.launch();
      if (bytes === 8132) {
        await assert.rejects(result, /unsafe-state-file/);
        await f.unchanged();
      } else {
        await assert.rejects(result, /bootstrap rejected/);
        assert.deepEqual(f.state.writes, ['bootout', 'bootstrap']);
        const saved = await readFile(f.file, 'utf8');
        assert.equal(Buffer.byteLength(saved), 8192);
        assert.equal(saved.replace(background, ''), f.legacy);
      }
    });
  }
  await t.test('legacy manual registration stays readable and upgrades only after verified stop', async t => {
    const f = await legacyManual(t);
    f.state.loaded = f.state.live = true;
    const [job] = await f.adapter.inspectManaged(f.instance);
    assert.equal(job.saved && f.adapter.matchesManaged(job, f.owner), true);
    await assert.rejects(f.start(), /instance-busy/);
    await assert.rejects(f.adapter.stopManaged(f.instance, { mode: 'manual', owner: { ...f.owner, birth: '1/1' } }), /owner-unknown/);
    assert.deepEqual(f.state.writes, []);
    await f.adapter.stopManaged(f.instance, { mode: 'manual', owner: f.owner });
    assert.equal(await readFile(f.file, 'utf8'), f.legacy);
    await assert.rejects(f.adapter.startManaged(f.instance, { ...f.input, entry: f.file }), /owner-unknown/);
    f.state.reject = true;
    await assert.rejects(f.start(), /bootstrap rejected/);
    assert.deepEqual(f.state.writes, ['bootout', 'bootstrap']);
    const upgraded = await readFile(f.file, 'utf8');
    assert.ok(upgraded.includes(background));
    assert.equal(upgraded.replace(background, ''), f.legacy);
    assert.equal((await lstat(f.file)).mode & 0o777, 0o600);
    const [after] = await f.adapter.inspectManaged(f.instance);
    assert.equal(after.loaded, false);
    assert.equal(after.input.build, 'new-build');
    f.state.reject = false;
    await f.start();
    assert.equal(await readFile(f.file, 'utf8'), upgraded);
  });
  await t.test('legacy manual registration is not upgraded if the domain disappears after bootout', async t => {
    const f = await legacyManual(t);
    f.state.loaded = f.state.loseAfterStop = true;
    await assert.rejects(f.start(), /service-manager-unavailable/);
    assert.deepEqual(f.state.writes, ['bootout']);
    assert.equal(await readFile(f.file, 'utf8'), f.legacy);
    assert.deepEqual(JSON.parse(await readFile(f.descriptor)), f.input);
  });
  await t.test('manual upgrade rechecks whether the job loaded during preparation', async t => {
    const f = await legacyManual(t);
    let reads = 0;
    f.state.onInspect = () => { if (++reads === 2) f.state.loaded = f.state.live = true; };
    await assert.rejects(f.start(), /instance-busy/);
    assert.deepEqual(f.state.writes, []);
    assert.equal(await readFile(f.file, 'utf8'), f.legacy);
  });
  await t.test('manual start does not recreate a legacy registration lost during bootout', async t => {
    const f = await legacyManual(t);
    f.state.loaded = f.state.removeAfterStop = true;
    await assert.rejects(f.start(), /owner-unknown/);
    assert.deepEqual(f.state.writes, ['bootout']);
    await assert.rejects(lstat(f.file), { code: 'ENOENT' });
  });
  await t.test('legacy manual registration rejects modified contents and links before bootstrap', async t => {
    const f = await legacyManual(t);
    await writeFile(f.descriptor, JSON.stringify({ ...f.input, configPath: f.file }));
    await assert.rejects(f.adapter.inspectManaged(f.instance), /owner-unknown/);
    await writeFile(f.descriptor, JSON.stringify(f.input));
    const other = f.file + '.copy';
    await writeFile(other, f.legacy, { mode: 0o600 });
    for (const makeLink of [link, symlink]) {
      await rm(f.file);
      await makeLink(other, f.file);
      await assert.rejects(f.start(), /unsafe-state-file/);
    }
    await rm(f.file);
    for (const altered of [f.legacy + ' ', f.legacy.replace('<dict>', '<dict>' + background.repeat(2))]) {
      await writeFile(f.file, altered, { mode: 0o600 });
      await assert.rejects(f.start(), /owner-unknown/);
    }
    await writeFile(f.file, f.legacy);
    f.state.onInspect = () => writeFile(f.file, f.legacy + ' ');
    await assert.rejects(f.start(), /owner-unknown/);
    assert.equal(await readFile(f.file, 'utf8'), f.legacy + ' ');
    assert.deepEqual(f.state.writes, []);
  });
  for (const published of [false, true]) await t.test('manual upgrade failure with published=' + published, async t => {
    const f = await legacyManual(t);
    const before = await readdir(f.instance.directory);
    const rename = fs.rename;
    const fault = t.mock.method(fs, 'rename', async (from, to) => {
      if (to !== f.file) return rename(from, to);
      if (published) await rename(from, to);
      throw new Error('rename failed');
    });
    syncBuiltinESMExports();
    try { await assert.rejects(f.start(), published ? /registration-unconfirmed/ : /rename failed/); }
    finally { fault.mock.restore(); syncBuiltinESMExports(); }
    assert.deepEqual(f.state.writes, []);
    const actual = await readFile(f.file, 'utf8');
    assert.equal(actual.includes(background), published);
    assert.equal(actual.replace(background, ''), f.legacy);
    assert.deepEqual(JSON.parse(await readFile(f.descriptor)), f.input);
    assert.deepEqual((await readdir(f.instance.directory)).sort(), before.sort());
    await f.start();
    assert.deepEqual(f.state.writes, ['bootstrap']);
  });
});

test('native macOS launchd registers, owns and stops a temporary user job', {
  skip: process.platform !== 'darwin', timeout: 75000
}, async t => {
  const home = await workspace(t);
  const adapter = createDarwin({ home });
  await adapter.prerequisites();
  const { instance, input, file } = await temporaryUserJob(home);
  let owner;
  t.after(async () => {
    if (owner) await adapter.stopManaged(instance, { mode: 'manual', owner });
  });
  try {
    await adapter.startManaged(instance, input);
  } catch (error) {
    throw await launchFailure(error, process.getuid(), file);
  }
  const deadline = Date.now() + 10000;
  do {
    const [job] = await adapter.inspectManaged(instance);
    owner = job.pid ? await adapter.identity(job.pid) : null;
    if (owner) {
      assert.equal(adapter.matchesManaged(job, owner), true);
      break;
    }
    await delay(100);
  } while (Date.now() < deadline);
  assert.ok(owner, 'launchd confirmed the temporary process');
  assert.equal(await adapter.inspectAutostart(instance), 'disabled');
  await adapter.stopManaged(instance, { mode: 'manual', owner });
  assert.equal(await adapter.identity(owner.pid), null);
  assert.equal((await adapter.inspectManaged(instance))[0].loaded, false);
  owner = undefined;
});
