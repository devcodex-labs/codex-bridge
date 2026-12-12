import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { parseCommand } from '../scripts/cli.mjs';
import { digest } from '../src/launcher/config.mjs';
import { assertInstallationIdle, installationGate, installationLayout, privatePrefix,
  readInstallation, verifyShims } from '../src/launcher/installation.mjs';
import { platform } from '../src/launcher/platform/index.mjs';
import { writeExclusive } from '../src/launcher/state.mjs';
import { compareVersions, downloadPackage, officialVersion, runUpdate, swapPackage } from '../src/launcher/update.mjs';

const win = process.platform === 'win32';
const bytes = Buffer.from('verified fixture');
const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
const pkg = '@devcodex/codex-bridge';
const metadata = (version, options = {}) => ({ name: pkg, version, bin: { 'codex-bridge': 'scripts/cli.mjs' },
  dist: { integrity, unpackedSize: 200, tarball: 'https://registry.npmjs.org/' + pkg + '/-/codex-bridge-' + version + '.tgz' },
  ...options });

async function fixture(t) {
  const parent = await realpath(new URL('..', import.meta.url));
  const root = await realpath(await mkdtemp(path.join(parent, '.bridge-update-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function terminal(tty = false) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdin.isTTY = stderr.isTTY = tty;
  return { stdin, stdout, stderr };
}

async function createInstall(prefix, version) {
  const install = installationLayout(prefix);
  await mkdir(path.dirname(install.entry), { recursive: true, mode: 0o700 });
  await mkdir(install.bin, { recursive: true, mode: 0o700 });
  await writeFile(install.entry, version);
  if (win) {
    for (const name of ['codex-bridge', 'codex-bridge.cmd', 'codex-bridge.ps1']) {
      await writeFile(path.join(install.bin, name), 'node_modules/@devcodex/codex-bridge/scripts/cli.mjs');
    }
  } else await symlink(path.relative(install.bin, install.entry), path.join(install.bin, 'codex-bridge'));
  return install;
}

test('update and alias accept only the declared stable version or check grammar', () => {
  assert.deepEqual(parseCommand(['--update']), { name: 'update' });
  assert.deepEqual(parseCommand(['--update', '--check']), { name: 'update', check: true });
  assert.deepEqual(parseCommand(['update', '--version', '1.1.0']), { name: 'update', version: '1.1.0' });
  for (const invalid of [['--force'], ['--registry', 'https://example.invalid'], ['--version', 'v1.0.0'],
    ['--version', '1.0.0-rc.1'], ['--version', '1.0.0+build'], ['--version', '01.0.0'], ['--version', '1.0.0\n'],
    ['--version'], ['--check', '--version', '1.0.0'], ['--check', '--check']]) {
    assert.throws(() => parseCommand(['update', ...invalid]), /invalid-arguments/);
  }
  assert.equal(compareVersions('1.9.999', '1.10.0'), -1);
  assert.equal(compareVersions('9007199254740993.0.0', '9007199254740992.0.0'), 1);
});

test('read-only check, equal version and network failures never stage or write', async () => {
  const seen = [];
  const request = async (url, options) => {
    seen.push(url);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    return Response.json(metadata('1.1.2'));
  };
  const io = terminal();
  let out = '';
  io.stdout.on('data', chunk => { out += chunk; });
  await runUpdate({ check: true }, { current: '1.1.1', io, request, locate: () => assert.fail('check examined npm prefix') });
  await runUpdate({}, { current: '1.1.2', io, request, locate: async () => ({}) });
  assert.deepEqual(out.trim().split('\n').map(JSON.parse).map(result => result.state), ['available', 'current']);
  assert.deepEqual(seen, Array(2).fill('https://registry.npmjs.org/@devcodex%2fcodex-bridge/latest'));
  await assert.rejects(runUpdate({}, { deployment: { installed: false }, io, request }), /update-not-global/);
  await assert.rejects(officialVersion('1.1.0', { request: async () => new Response(null, { status: 404 }) }), /update-version-not-found/);
  await assert.rejects(officialVersion(undefined, { request: async () => new Response(null, { status: 429 }) }), /rate-limited/);
  await assert.rejects(officialVersion(undefined, { request: async () => { throw new Error('synthetic network failure'); } }), /unavailable/);
  await assert.rejects(officialVersion(undefined, { env: { NPM_CONFIG_REGISTRY: 'https://example.invalid' }, request }),
    /update-registry-unsupported/);
  await assert.rejects(officialVersion(undefined, { env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, request }),
    /update-registry-tls-unverified/);
});

test('registry metadata or archive mismatch is rejected before npm', async () => {
  const release = await officialVersion('1.1.0', { request: async () => Response.json(metadata('1.1.0')) });
  for (const invalid of [metadata('1.1.0', { name: 'another' }), metadata('1.1.0-rc'),
    { ...metadata('1.1.0'), dist: { ...metadata('1.1.0').dist, tarball: 'https://example.invalid/file.tgz' } }]) {
    await assert.rejects(officialVersion(undefined, { request: async () => Response.json(invalid) }), /metadata-invalid/);
  }
  const response = data => new Response(data, { headers: { 'content-length': String(data.length) } });
  assert.deepEqual(await downloadPackage(release, { request: async () => response(bytes) }), bytes);
  await assert.rejects(downloadPackage(release, { request: async () => response(Buffer.from('different')) }), /integrity-mismatch/);
  await assert.rejects(downloadPackage(release, { request: async () => new Response(bytes) }), /size-invalid/);
});

test('downgrade requires local TTY confirmation and respects a declined prompt', async () => {
  const request = async url => url.endsWith('/1.1.0') ? Response.json(metadata('1.1.0'))
    : new Response(null, { status: 502 });
  const command = { version: '1.1.0' };
  const options = { current: '1.1.2', request, locate: async () => ({}) };
  await assert.rejects(runUpdate(command, { ...options, io: terminal() }), /confirmation-required/);
  for (const [choice, expected] of [['n', /update-cancelled/], ['yes', /update-registry-unavailable/]]) {
    const io = terminal(true);
    const answer = runUpdate(command, { ...options, io });
    const checked = assert.rejects(answer, expected);
    let display = '';
    const respond = chunk => {
      display += chunk;
      if (display.includes('[y/N]')) {
        io.stderr.off('data', respond);
        assert.match(display, /Downgrade Codex Bridge from 1.1.2 to 1.1.0/);
        setImmediate(() => io.stdin.write(choice + '\n'));
      }
    };
    io.stderr.on('data', respond);
    await checked;
  }
});

test('npm layout verifies this prefix and shim, independent of cwd and other Node installations', async t => {
  const root = await fixture(t);
  const selected = await createInstall(path.join(root, 'first'), '1.1.2');
  const other = await createInstall(path.join(root, 'second'), '1.1.1');
  assert.deepEqual(await readInstallation(selected.packageRoot), selected);
  assert.equal(await readInstallation(path.join(root, 'source')), null);
  await verifyShims(selected);
  const name = path.join(selected.bin, win ? 'codex-bridge.cmd' : 'codex-bridge');
  await unlink(name);
  if (win) await writeFile(name, other.entry);
  else await symlink(other.entry, name);
  await assert.rejects(verifyShims(selected), /update-prefix-unverified/);
  if (!win) {
    assert.equal(await privatePrefix(other), true);
    await chmod(other.packageRoot, 0o777);
    assert.equal(await privatePrefix(other), false);
    await chmod(other.packageRoot, 0o700);
  }
});

test('prefix gate excludes concurrent attempts and requires reconciliation of a pending transaction', async t => {
  const root = await fixture(t);
  const install = installationLayout(root);
  const release = await installationGate(install);
  try { await assert.rejects(installationGate(install), /update-installation-busy/); }
  finally { await release(); }
  const journal = path.join(install.control, 'transaction.json');
  await writeExclusive(journal, { pending: true });
  await assert.rejects(installationGate(install), /update-recovery-required/);
  await unlink(journal);
  await (await installationGate(install))();
});

test('inventory checks alternate data roots, active foreground, autostart and in-flight launch', async t => {
  const root = await fixture(t);
  const install = installationLayout(root);
  const first = path.join(root, 'default');
  const alternate = path.join(root, 'alternate');
  const id = 'a'.repeat(64);
  const instance = path.join(alternate, 'instances', id);
  await mkdir(install.control, { mode: 0o700 });
  await mkdir(instance, { recursive: true, mode: 0o700 });
  await writeExclusive(path.join(install.control, 'root-' + digest(alternate) + '.json'), { dataRoot: alternate });
  const owner = { pid: 123, image: 'node', user: 'fixture', birth: '1' };
  let registered = 'disabled', service = false;
  const adapter = { identity: async pid => pid === owner.pid ? owner : null,
    inspectAutostart: async () => registered, inspectManaged: async () => [{ idle: !service }] };
  const inspect = () => assertInstallationIdle(install, adapter, [first]);
  await inspect();
  const lease = path.join(install.control, 'use-123.json');
  await writeExclusive(lease, owner);
  await assert.rejects(inspect(), /update-installation-busy/);
  await unlink(lease);
  const lifecycle = path.join(instance, 'lifecycle.json');
  await writeExclusive(lifecycle, { instanceId: id, runId: 'a'.repeat(8) + '-aaaa-aaaa-aaaa-' + 'a'.repeat(12),
    mode: 'foreground', phase: 'active', owner });
  await assert.rejects(inspect(), /update-installation-busy/);
  await unlink(lifecycle);
  const launch = path.join(instance, 'launch.json');
  await writeExclusive(launch, { pending: true });
  await assert.rejects(inspect(), /update-installation-busy/);
  await unlink(launch);
  registered = 'enabled';
  await assert.rejects(inspect(), /update-installation-busy/);
  registered = 'unknown';
  await assert.rejects(inspect(), /update-installation-busy/);
  registered = 'disabled';
  service = true;
  await assert.rejects(inspect(), /update-installation-busy/);
  service = false;
  await inspect();
});

test('package swap succeeds or restores old CLI after bad version and file locks', async t => {
  for (const outcome of ['success', 'bad-version', 'locked', 'restore-locked', 'shim-locked']) {
    const root = await fixture(t);
    const current = '1.1.2', target = '1.2.0';
    const install = await createInstall(path.join(root, 'prefix'), current);
    await (await installationGate(install))();
    const workspace = path.join(install.control, 'stage-fixture');
    const staged = await createInstall(path.join(workspace, 'prefix'), target);
    const shims = await verifyShims(install, staged);
    const probe = async (observed, version) => {
      assert.equal(await readFile(observed.entry, 'utf8'), version);
      if (version === target) await assert.rejects(lstat(path.join(install.bin, 'codex-bridge')), { code: 'ENOENT' });
      if (version === target && ['bad-version', 'restore-locked'].includes(outcome)) throw new Error('wrong version');
    };
    const move = (from, to) => {
      if (outcome === 'locked' && from === install.packageRoot ||
          outcome === 'restore-locked' && from.endsWith('previous-package') ||
          outcome === 'shim-locked' && from.includes('previous-shims')) throw new Error('sharing violation');
      return rename(from, to);
    };
    const swap = swapPackage(install, staged, workspace, { current, target, shims, probe, move });
    if (outcome === 'success') {
      await swap;
      assert.equal(await readFile(install.entry, 'utf8'), target);
    } else if (outcome === 'restore-locked' || outcome === 'shim-locked') {
      await assert.rejects(swap, /update-recovery-required/);
      const journal = JSON.parse(await readFile(path.join(install.control, 'transaction.json'), 'utf8'));
      const previous = outcome === 'restore-locked' ? path.join(journal.backup, 'scripts', 'cli.mjs') : install.entry;
      assert.equal(await readFile(previous, 'utf8'), current);
      assert.equal((await lstat(journal.shims[0].saved)).isSymbolicLink(), !win);
      continue;
    } else {
      await assert.rejects(swap, /update-rolled-back/);
      await probe(install, current);
    }
    await assert.rejects(lstat(path.join(install.control, 'transaction.json')), { code: 'ENOENT' });
    await verifyShims(install);
  }
});
