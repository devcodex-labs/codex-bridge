import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { isMachExecutable } from '../src/codex-executable.mjs';
import { userDataRoot } from '../src/launcher/config.mjs';
import { createDarwin, darwin } from '../src/launcher/platform/darwin.mjs';
import { portFree } from '../src/launcher/platform/common.mjs';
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

test('native macOS launchd registers, owns and stops a temporary user job', {
  skip: process.platform !== 'darwin', timeout: 75000
}, async t => {
  const home = await workspace(t);
  const adapter = createDarwin({ home });
  await adapter.prerequisites();
  const dataRoot = path.join(home, 'Application Support', 'CodexBridge');
  const instanceId = randomBytes(32).toString('hex');
  const instance = { dataRoot, instanceId, directory: path.join(dataRoot, 'instances', instanceId) };
  await mkdir(instance.directory, { recursive: true, mode: 0o700 });
  const entry = path.join(home, 'test supervisor.mjs');
  await writeFile(entry, 'setTimeout(() => process.exit(0), 20000);\n', { mode: 0o600 });
  const input = { node: await realpath(process.execPath), entry, configPath: path.join(home, 'config.json'),
    instanceId, root: dataRoot, build: 'native-launchd-fixture' };
  let owner;
  t.after(async () => {
    if (owner) await adapter.stopManaged(instance, { mode: 'manual', owner });
  });
  await adapter.startManaged(instance, input);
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
