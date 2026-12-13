import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { isMachExecutable } from '../src/codex-executable.mjs';
import { userDataRoot } from '../src/launcher/config.mjs';
import { createDarwin, darwin } from '../src/launcher/platform/darwin.mjs';
import { portFree, run as execFile } from '../src/launcher/platform/common.mjs';
import { runtimeSpec } from '../src/launcher/runtime.mjs';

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
  assert.equal(await adapter.inspectAutostart(instance), 'enabled');
  gui = false;
  assert.equal(await adapter.inspectAutostart(instance), 'enabled');
  await adapter.setAutostart(instance, false);
  assert.equal(await adapter.inspectAutostart(instance), 'disabled');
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

async function temporaryUserJob(home, existingEntry) {
  const dataRoot = path.join(home, 'Application Support', 'CodexBridge');
  const instanceId = randomBytes(32).toString('hex');
  const instance = { dataRoot, instanceId, directory: path.join(dataRoot, 'instances', instanceId) };
  await mkdir(instance.directory, { recursive: true, mode: 0o700 });
  const entry = existingEntry ?? path.join(home, 'test supervisor.mjs');
  if (!existingEntry) await writeFile(entry, 'setTimeout(() => process.exit(0), 20000);\n', { mode: 0o600, flag: 'wx' });
  const input = { node: await realpath(process.execPath), entry, configPath: path.join(home, 'config.json'),
    instanceId, root: dataRoot, build: 'native-launchd-fixture' };
  const label = 'com.devcodex.codex-bridge.' + instanceId + '.manual';
  return { instance, input, label, file: path.join(instance.directory, label + '.plist') };
}

// A separate short-lived job, never a fallback for the failed registration.
// Keep the manual plist generator, inspection and stop checks on the same target.
async function guiControl(home, original, uid, invoke, deadline) {
  const source = 'user/' + uid, target = 'gui/' + uid;
  const [prior] = await createDarwin({ home, uid, invoke }).inspectManaged(original.instance);
  if (!prior.exists || !prior.saved || prior.loaded || prior.input?.entry !== original.input.entry) return 'original-unconfirmed';
  const { instance, input, label, file } = await temporaryUserJob(home, original.input.entry);
  let bootstrap, stopping = false;
  const adapter = createDarwin({ home, uid, invoke: async (tool, args) => {
    if (tool !== 'launchctl') return invoke(tool, args);
    const [verb, name, plist] = args;
    const mapped = name === source ? target : name === source + '/' + label ? target + '/' + label : name;
    if (verb === 'print') return invoke(tool, [verb, mapped]);
    if (verb === 'bootstrap' && name === source && plist === file && !bootstrap && Date.now() < deadline - 12000) {
      await invoke(tool, ['print', target]);
      bootstrap = 'unknown';
      try {
        await invoke(tool, [verb, target, file]);
        bootstrap = 'ok';
      } catch (error) {
        if (Number.isInteger(error.code)) bootstrap = 'exit-' + error.code;
        throw error;
      }
      return;
    }
    if (verb === 'bootout' && stopping && name === source + '/' + label) {
      return invoke(tool, [verb, mapped]);
    }
    throw new Error('Unexpected control command');
  } });
  try {
    await adapter.startManaged(instance, input);
  } catch {
    if (!bootstrap) return 'preflight-failed';
    // Reconcile even if the registration receipt was lost. Never bootstrap twice.
  }
  try {
    for (let i = 0; i < 10; i++) {
      const [job] = await adapter.inspectManaged(instance);
      if (!job.exists) break;
      if (!job.loaded && (i >= 2 || bootstrap.startsWith('exit-'))) return bootstrap + '/absent';
      const owner = job.pid ? await adapter.identity(job.pid) : null;
      if (job.loaded && (job.idle || adapter.matchesManaged(job, owner))) {
        stopping = true;
        await adapter.stopManaged(instance, { mode: 'manual', owner });
        const [after] = await adapter.inspectManaged(instance);
        if (!after.exists || after.loaded || (owner && await adapter.identity(owner.pid))) break;
        return bootstrap + (owner ? '/owned-unloaded' : '/idle-unloaded');
      }
      if (Date.now() >= deadline - 8000) break;
      await delay(100);
    }
  } catch { /* Do not expose process or command errors. */ }
  return bootstrap + (stopping ? '/stop-unconfirmed' : '/ownership-unconfirmed');
}

// Never log command text, paths, raw launchctl output or session identifiers.
async function launchFailure(error, uid, file, run = spawnSync, compare) {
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
  let control = '';
  if (compare && uid > 0 && uid === process.getuid() && exit === 5 && reason === 'io' && session === 'Aqua' && lint.status === 0 &&
      owned && canonical === file && process.geteuid() === uid && mode(parent) === '700' && mode(plist) === '600') {
    try { control = ', guiControl=' + await compare(); } catch { control = ', guiControl=unknown'; }
  }
  return new Error(`launchd ${process.arch} user domain readable, bootstrap exit=${exit}, plist lint exit=${lint.status ?? 'unknown'}` +
    `, stderr=${reason}, manager=${session}, euidMatches=${process.geteuid() === uid}, canonical=${canonical === file}` +
    `, owned=${!!owned}, parentMode=${mode(parent)}, plistMode=${mode(plist)}` + control);
}

test('Darwin simulated readable user domain does not imply bootstrap success', {
  skip: process.platform === 'win32'
}, async t => {
  const home = await workspace(t);
  const original = await temporaryUserJob(home);
  const { instance, input, label, file } = original;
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
  await t.test('GUI comparison isolates the job and preserves the manual failure', () => checkComparison(home, original));
});

async function checkComparison(home, original) {
  const uid = process.getuid() || 501, gui = 'gui/' + uid, user = 'user/' + uid;
  const failure = Object.assign(new Error(), { code: 5, stderr: 'Input/output error',
    cmd: '/bin/launchctl bootstrap ' + user + ' ' + original.file });
  const missing = () => { throw Object.assign(new Error(), { code: 113 }); };
  const saved = await readFile(original.file, 'utf8');
  const probe = () => ({ status: 0, stdout: 'Aqua' });
  const diagnostic = await launchFailure(failure, uid, original.file, probe, () => { throw new Error('private'); });
  assert.match(diagnostic.message, /bootstrap exit=5,/);
  assert.doesNotMatch(diagnostic.message, /private/);
  if (process.getuid()) assert.match(diagnostic.message, /guiControl=unknown$/);
  let attempts = 0;
  await launchFailure(failure, uid, original.file, () => ({ status: 0, stdout: 'Background' }), () => ++attempts);
  assert.equal(attempts, 0);
  for (const [scenario, expected] of [
    ['headless', 'preflight-failed'], ['occupied', 'preflight-failed'], ['expired', 'preflight-failed'],
    ['denied', 'exit-5/absent'], ['disappeared', 'ok/stop-unconfirmed'],
    ['wrong path', 'ok/ownership-unconfirmed'], ['reused pid', 'ok/stop-unconfirmed'],
    ['lost reply', 'unknown/owned-unloaded'], ['success', 'ok/owned-unloaded']
  ]) {
    const calls = [];
    let file, service, loaded = false, identities = 0;
    const result = await guiControl(home, original, uid, async (tool, args) => {
      const [verb, target, plist] = args;
      if (tool === 'ruby') {
        if (!loaded) throw Object.assign(new Error(), { code: 3 });
        identities++;
        return { stdout: JSON.stringify({ pid: 1234, user: uid, parent: 1, image: original.input.node,
          birth: scenario === 'reused pid' && identities > 1 ? '2/1' : '1/1' }) };
      }
      calls.push(args);
      if (verb === 'bootstrap') {
        file = plist;
        service = gui + '/' + path.basename(file, '.plist');
        if (scenario === 'denied') throw failure;
        loaded = true;
        if (scenario === 'lost reply') throw new Error('private');
        return {};
      }
      if (verb === 'bootout') { loaded = false; return {}; }
      if (target === gui && scenario === 'headless') return missing();
      if (target === user || target === gui) return {};
      if (scenario === 'occupied' && target.endsWith('.manual') && target.startsWith(gui + '/')) return { stdout: '' };
      if (scenario === 'disappeared' && identities && target === service) return missing();
      if (!loaded || target !== service) return missing();
      const argv = ['/usr/bin/env', '-i', original.input.node, original.input.entry, '--managed-darwin',
        path.join(path.dirname(file), 'service-input.json'), 'manual'];
      return { stdout: '\tpath = ' + (scenario === 'wrong path' ? original.file : file) +
        '\n\tprogram = /usr/bin/env\n\tstate = running\n\tpid = 1234\n\targuments = {\n' +
        argv.map(arg => '\t\t' + arg + '\n').join('') + '\t}\n' };
    }, Date.now() + (scenario === 'expired' ? 0 : 60000));
    assert.equal(result, expected, scenario);
    if (scenario === 'success' && process.getuid()) {
      const message = (await launchFailure(failure, uid, original.file, probe, () => result)).message;
      assert.match(message, /bootstrap exit=5, .*guiControl=ok\/owned-unloaded$/);
    }
    const writes = calls.filter(([verb]) => verb !== 'print');
    if (expected === 'preflight-failed') assert.deepEqual(writes, []);
    else {
      assert.ok(file !== original.file && service !== gui + '/' + original.label);
      assert.deepEqual(calls[calls.indexOf(writes[0]) - 1], ['print', gui]);
      const expectedWrites = [['bootstrap', gui, file]];
      if (expected.endsWith('/owned-unloaded')) expectedWrites.push(['bootout', service]);
      assert.deepEqual(writes, expectedWrites);
      assert.ok((await readFile(file, 'utf8')).replaceAll(path.basename(path.dirname(file)), original.instance.instanceId) === saved);
    }
  }
  assert.ok(await readFile(original.file, 'utf8') === saved);
}

test('native macOS launchd registers, owns and stops a temporary user job', {
  skip: process.platform !== 'darwin', timeout: 75000
}, async t => {
  const deadlineForControl = Date.now() + 60000;
  const home = await workspace(t);
  const adapter = createDarwin({ home });
  await adapter.prerequisites();
  const original = await temporaryUserJob(home);
  const { instance, input, file } = original;
  let owner;
  t.after(async () => {
    if (owner) await adapter.stopManaged(instance, { mode: 'manual', owner });
  });
  try {
    await adapter.startManaged(instance, input);
  } catch (error) {
    const uid = process.getuid();
    const compare = async () => {
      await darwin.dependencies();
      return guiControl(home, original, uid, (tool, args) => {
        if (tool !== 'launchctl' && tool !== 'ruby') throw new Error('Unexpected control tool');
        const timeout = Math.min(3000, deadlineForControl - Date.now());
        if (timeout <= 0) throw new Error('Control timed out');
        return execFile(tool === 'launchctl' ? '/bin/launchctl' : '/usr/bin/ruby', args, {
          timeout, maxBuffer: 262144, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' }
        });
      }, deadlineForControl);
    };
    throw await launchFailure(error, uid, file, spawnSync, process.env.GITHUB_ACTIONS === 'true' ? compare : undefined);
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
