import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { parseCommand } from '../scripts/cli.mjs';
import { createPackageManifest, packageFiles, readDeployment } from '../src/deployment.mjs';
import { digest } from '../src/launcher/config.mjs';
import { assertInstallationIdle, installationGate, installationLayout, privatePrefix,
  matchInstallation, readInstallation, throughGlobalShim, verifyShims } from '../src/launcher/installation.mjs';
import { noRegistrationFiles } from '../src/launcher/platform/linux.mjs';
import { platform } from '../src/launcher/platform/index.mjs';
import { replaceState, writeExclusive } from '../src/launcher/state.mjs';
import { compareVersions, downloadPackage, manualInstallCommand, officialVersion, runUpdate, swapPackage, verifyTargetCompatibility } from '../src/launcher/update.mjs';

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

// npm cmd-shim 8 output for the package's Node shebang. Read as data only.
const windowsShims = {
  '.cmd': `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@devcodex\\codex-bridge\\scripts\\cli.mjs" %*
`,
  '.ps1': `#!/usr/bin/env pwsh
$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent

$exe=""
if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {
  # Fix case when both the Windows and Linux builds of Node
  # are installed in the same directory
  $exe=".exe"
}
$ret=0
if (Test-Path "$basedir/node$exe") {
  # Support pipeline input
  if ($MyInvocation.ExpectingInput) {
    $input | & "$basedir/node$exe"  "$basedir/node_modules/@devcodex/codex-bridge/scripts/cli.mjs" $args
  } else {
    & "$basedir/node$exe"  "$basedir/node_modules/@devcodex/codex-bridge/scripts/cli.mjs" $args
  }
  $ret=$LASTEXITCODE
} else {
  # Support pipeline input
  if ($MyInvocation.ExpectingInput) {
    $input | & "node$exe"  "$basedir/node_modules/@devcodex/codex-bridge/scripts/cli.mjs" $args
  } else {
    & "node$exe"  "$basedir/node_modules/@devcodex/codex-bridge/scripts/cli.mjs" $args
  }
  $ret=$LASTEXITCODE
}
exit $ret
`,
  '': `#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")

case \`uname\` in
    *CYGWIN*|*MINGW*|*MSYS*)
        if command -v cygpath > /dev/null 2>&1; then
            basedir=\`cygpath -w "$basedir"\`
        fi
    ;;
esac

if [ -x "$basedir/node" ]; then
  exec "$basedir/node"  "$basedir/node_modules/@devcodex/codex-bridge/scripts/cli.mjs" "$@"
else\x20
  exec node  "$basedir/node_modules/@devcodex/codex-bridge/scripts/cli.mjs" "$@"
fi
`
};

async function createInstall(prefix, version, os = process.platform) {
  const install = installationLayout(prefix, os);
  await mkdir(path.dirname(install.entry), { recursive: true, mode: 0o700 });
  await mkdir(install.bin, { recursive: true, mode: 0o700 });
  await writeFile(install.entry, version);
  if (os === 'win32') {
    for (const [suffix, text] of Object.entries(windowsShims)) {
      await writeFile(path.join(install.bin, 'codex-bridge' + suffix), suffix === '.cmd' ? text.replaceAll('\n', '\r\n') : text);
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

test('manual maintenance renders fixed argv for POSIX and PowerShell', async t => {
  const windows = manualInstallCommand({
    node: "C:\\Program Files\\Node's\\node.exe",
    entry: "C:\\Program Files\\Node's\\node_modules\\npm\\bin\\npm-cli.js"
  }, "D:\\A & B's npm", '1.2.0', 'win32');
  assert.equal(windows,
    "& 'C:\\Program Files\\Node''s\\node.exe' 'C:\\Program Files\\Node''s\\node_modules\\npm\\bin\\npm-cli.js'" +
    " 'install' '--global' '--prefix' 'D:\\A & B''s npm' '--ignore-scripts' '--no-audit' '--no-fund'" +
    " '--registry=https://registry.npmjs.org/' '--@devcodex:registry=https://registry.npmjs.org/' '@devcodex/codex-bridge@1.2.0'");
  const root = await fixture(t);
  const script = path.join(root, "npm 'cli $x;.mjs");
  const prefix = path.join(root, "prefix 'with spaces & $HOME");
  const tooling = { node: await realpath(process.execPath), entry: script };
  assert.equal(manualInstallCommand(tooling, 'unverified-prefix', '1.1.0', 'linux'), null);
  assert.equal(manualInstallCommand(tooling, prefix, '1.1.0; echo BAD', 'linux'), null);
  if (!win) {
    // The fixture only prints argv. No npm install command is executed.
    await writeFile(script, 'console.log(JSON.stringify(process.argv.slice(2)));');
    const command = manualInstallCommand(tooling, prefix, '1.1.0', 'linux');
    const result = spawnSync('/bin/sh', ['-c', command], { cwd: root, encoding: 'utf8', env: {} });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), ['install', '--global', '--prefix', prefix, '--ignore-scripts', '--no-audit',
      '--no-fund', '--registry=https://registry.npmjs.org/', '--@devcodex:registry=https://registry.npmjs.org/',
      '@devcodex/codex-bridge@1.1.0']);
  }
});

test('manual maintenance produces no command on same-version, unidentified or unverified targets', async () => {
  const io = terminal();
  let written = '';
  io.stderr.on('data', bytes => { written += bytes; });
  const shared = async () => {
    throw Object.assign(new Error('update-prefix-shared'), { code: 'update-prefix-shared', installation: {} });
  };
  const request = async url => url.endsWith('.tgz') ? new Response(null, { status: 502 })
    : Response.json(metadata(url.split('/').at(-1)));
  await runUpdate({ version: '1.1.2' }, { io, current: '1.1.2', request, locate: shared });
  await assert.rejects(runUpdate({ version: '1.1.0' }, { io, current: '1.1.2', request, locate: shared,
    confirm: () => assert.fail('manual advice should not request permission to change files') }), /update-registry-unavailable/);
  await assert.rejects(runUpdate({ version: '1.2.0' }, { io, current: '1.1.2', request,
    locate: async () => { throw new Error('update-prefix-unverified'); } }), /update-prefix-unverified/);
  assert.equal(written, '');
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

test('Windows npm shims must target this scoped package in every branch and match staging', async t => {
  const root = await fixture(t);
  const live = await createInstall(path.join(root, 'First Node'), '1.1.2', 'win32');
  const other = await createInstall(path.join(root, 'Other Node'), '1.1.1', 'win32');
  const verify = staged => verifyShims(live, staged, 'win32');
  const target = 'node_modules/@devcodex/codex-bridge/scripts/cli.mjs';
  await verify(other);
  for (const [suffix, text] of Object.entries(windowsShims)) {
    const file = path.join(live.bin, 'codex-bridge' + suffix);
    const relative = suffix === '.cmd' ? '%dp0%\\' + target.replaceAll('/', '\\') : '$basedir/' + target;
    assert.ok(text.includes(relative));
    const redirected = text.replace(suffix === '.cmd' ? 'SET dp0=%~dp0' :
      suffix === '.ps1' ? '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent' : /^basedir=.*$/m, 'basedir=other');
    for (const invalid of [target, other.entry, redirected, text.replace(relative, other.entry),
      text.replace('@devcodex', '@another'), text.replace('cli.mjs', 'cli.mjs.old'),
      text.replace(relative, '../' + target), text.replace(relative, 'C:\\Other Node\\' + target) + '\n# ' + relative]) {
      await writeFile(file, invalid);
      await assert.rejects(verify(), { code: 'update-prefix-unverified' });
    }
    await writeFile(file, text.replaceAll('\n', '\r\n'));
    await verify(other);
    await writeFile(file, text + '\n');
    await verify();
    await assert.rejects(verify(other), { code: 'update-prefix-unverified' });
    await writeFile(file, text);
  }
  const cmd = path.join(live.bin, 'codex-bridge.cmd');
  await writeFile(cmd, windowsShims['.cmd'].replace('  "%dp0%\\node_modules', ' "%~dp0\\node_modules'));
  await verify();
  await assert.rejects(verify(other), { code: 'update-prefix-unverified' });
  await writeFile(cmd, windowsShims['.cmd']);
  await verify(other);
  await assert.rejects(verifyShims({ ...live, entry: other.entry }, undefined, 'win32'),
    { code: 'update-prefix-unverified' });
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
  await assert.rejects(inspect(), /update-registration-unverified/);
  for (const unexpected of ['unknown', null]) {
    registered = unexpected;
    await assert.rejects(inspect(), /update-registration-unverified/);
  }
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

const legacy110 = { version: '1.1.0',
  integrity: 'sha512-CkXxlO+jUEPjPmdeRbHn+d6Inkga0tD4kt4QCYZcXcjCcV6TW28Wcu7toqEr2KgKMFpD74UVhnsU58GdIpwOrg==' };
const host = (platform, arch = 'x64', node = '24.24.0') => ({ platform, arch, versions: { node } });

test('a valid legacy version is not proof of Darwin support and its archive must match', () => {
  const legacy = { engines: { node: '>=22.13.0' } };
  for (const platform of ['linux', 'win32']) {
    for (const arch of ['x64', 'arm64']) verifyTargetCompatibility(legacy, legacy110, host(platform, arch));
  }
  for (const arch of ['x64', 'arm64']) {
    assert.throws(() => verifyTargetCompatibility(legacy, legacy110, host('darwin', arch)), /target-incompatible/);
  }
  assert.throws(() => verifyTargetCompatibility(legacy, { ...legacy110, integrity }, host('linux')), /compatibility-unverified/);
  const early = { version: '1.0.2',
    integrity: 'sha512-EK3so5CQd1Bc7g5T7KIv8v20UDO29/+7uCCiZJkCE8RIAHOt32ajsXSK5llRHiqUhmi7NIBvhuUJc5I2iFWhMQ==' };
  verifyTargetCompatibility(legacy, early, host('win32', 'arm64'));
  assert.throws(() => verifyTargetCompatibility(legacy, early, host('linux')), /target-incompatible/);
});

test('forward targets must explicitly support the OS, architecture and Node engine', () => {
  const release = { version: '1.2.0', integrity };
  const contract = { os: ['linux', 'darwin', 'win32'], cpu: ['x64', 'arm64'], engines: { node: '>=22.13.0' } };
  verifyTargetCompatibility(contract, release, host('darwin', 'arm64', '22.13.0'));
  for (const runtime of [host('freebsd'), host('linux', 'ia32'), host('linux', 'x64', '22.12.0')]) {
    assert.throws(() => verifyTargetCompatibility(contract, release, runtime), /target-incompatible/);
  }
  for (const invalid of [{}, { ...contract, cpu: undefined }, { ...contract, os: ['!darwin'] },
    { ...contract, engines: {} }, { ...contract, engines: { node: '>=22.13.0 <25' } }]) {
    assert.throws(() => verifyTargetCompatibility(invalid, release, host('darwin')), /compatibility-unverified/);
  }
});

test('POSIX npm global eligibility accepts an alias through its own shim and checks write access', { skip: win }, async t => {
  const root = await fixture(t);
  const selected = await createInstall(path.join(root, 'prefix with spaces'), '1.1.2');
  await chmod(selected.prefix, 0o755);
  await chmod(selected.bin, 0o755);
  const alias = path.join(root, 'local-codex-bridge');
  await symlink(path.join(selected.bin, 'codex-bridge'), alias);
  const direct = path.join(root, 'direct-link');
  await symlink(selected.entry, direct);
  assert.equal(await throughGlobalShim(selected, alias), true);
  assert.equal(await throughGlobalShim(selected, direct), false);
  assert.deepEqual(await matchInstallation({ installed: true }, alias, { packageRoot: selected.packageRoot }), selected);
  await assert.rejects(matchInstallation({ installed: true }, direct, { packageRoot: selected.packageRoot }), /prefix-unverified/);
  const npx = path.join(root, '_npx', 'cache', 'node_modules', '@devcodex', 'codex-bridge');
  assert.equal(await readInstallation(npx), null);
  const redirect = path.join(root, 'redirect');
  await symlink(selected.prefix, redirect);
  await assert.rejects(readInstallation(installationLayout(redirect).packageRoot), /prefix-unverified/);
  const checked = [];
  await assert.rejects(matchInstallation({ installed: true }, alias, { packageRoot: selected.packageRoot,
    canWrite: async file => {
      checked.push(file);
      if (file === selected.bin) throw Object.assign(new Error(), { code: 'EACCES' });
    } }), /update-permission-denied/);
  assert(checked.includes(selected.prefix));
  assert(checked.includes(selected.bin));
  assert(checked.includes(path.dirname(selected.packageRoot)));
});

async function updateInventory(t) {
  const root = await fixture(t);
  const install = await createInstall(path.join(root, 'prefix'), '1.1.2');
  const dataRoot = path.join(root, 'data');
  const instanceId = 'c'.repeat(64);
  const directory = path.join(dataRoot, 'instances', instanceId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(install.control, { mode: 0o700 });
  const instance = { dataRoot, instanceId, directory };
  const record = { instanceId, mode: 'foreground', phase: 'stopped',
    runId: 'a'.repeat(8) + '-aaaa-aaaa-aaaa-' + 'a'.repeat(12),
    owner: { pid: 123, birth: '1', user: 'fixture', image: 'node' } };
  return { root, install, instance, record };
}

test('Windows verifies the short-name login task before disabling it and unblocking the updater', {
  skip: !win, timeout: 30000
}, async t => {
  const fixtureScript = await realpath(new URL('./windows-autostart-fixture.ps1', import.meta.url));
  const helper = await realpath(new URL('../src/launcher/platform/windows.ps1', import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|systemdrive|localappdata|userprofile|temp|tmp)$/i.test(key)));
  const quote = value => "'" + value.replaceAll("'", "''") + "'";
  const script = '& ' + quote(fixtureScript) + ' -Helper ' + quote(helper);
  const { stdout } = await promisify(execFile)(await platform.approvalShell(), ['-NoLogo', '-NoProfile', '-NonInteractive',
    '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { env, timeout: 20000, windowsHide: true });
  const observed = JSON.parse(stdout);
  assert.deepEqual(observed, { enabled: 'enabled', disabled: 'disabled', mismatch: 'mismatch' });

  const { root, install, instance } = await updateInventory(t);
  await writeExclusive(path.join(instance.directory, 'autostart-input.json'), {
    entry: path.join(install.packageRoot, 'src', 'launcher', 'supervisor.mjs'), node: await realpath(process.execPath),
    configPath: path.join(root, 'windows-fixture.json'), instanceId: instance.instanceId,
    root: instance.dataRoot, build: 'a'.repeat(64)
  });
  let registration = observed.mismatch;
  const adapter = { identity: async () => null, inspectAutostart: async () => registration, inspectManaged: async () => [] };
  const inspect = () => assertInstallationIdle(install, adapter, [instance.dataRoot]);
  await assert.rejects(inspect(), { code: 'update-registration-unverified' });
  registration = observed.enabled;
  await assert.rejects(inspect(), { code: 'update-autostart-enabled' });
  registration = observed.disabled;
  await inspect();
});

test('Linux headless inventory permits unregistered empty and stopped foreground instances', {
  skip: process.platform !== 'linux'
}, async t => {
  const { root, install, instance, record } = await updateInventory(t);
  const home = path.join(root, 'home');
  const xdg = path.join(root, 'xdg');
  const runtime = path.join(root, 'runtime');
  let nativeReads = 0, missingBusPath;
  const adapter = { identity: async () => null,
    noRegistrationFiles: (target, options) => noRegistrationFiles(target, {
      env: { XDG_CONFIG_HOME: xdg, XDG_RUNTIME_DIR: runtime }, home, systemHome: home,
      userRuntime: path.join(root, 'user-runtime'), ...options
    }),
    inspectAutostart: async () => {
      nativeReads++;
      throw Object.assign(new Error(), { code: 'service-manager-unavailable', missingBusPath });
    } };
  const inspect = () => assertInstallationIdle(install, adapter, [instance.dataRoot]);
  await inspect();
  const runs = path.join(instance.directory, 'runs', record.runId);
  await mkdir(runs, { recursive: true, mode: 0o700 });
  await writeExclusive(path.join(instance.directory, 'lifecycle.json'), record);
  await inspect();
  assert.equal(nativeReads, 0);
  const custom = path.join(xdg, 'systemd', 'user');
  await mkdir(custom, { recursive: true, mode: 0o700 });
  const unit = path.join(custom, 'codex-bridge-' + instance.instanceId + '-login.service');
  await writeFile(unit, 'unattributed service');
  await assert.rejects(inspect(), /update-registration-unverified/);
  await unlink(unit);
  const descriptor = path.join(instance.directory, 'service-input.json');
  await writeExclusive(descriptor, { unexpected: true });
  await assert.rejects(inspect(), /update-registration-unverified/);
  await unlink(descriptor);
  await writeExclusive(path.join(runs, 'worker.json'), { unexpected: true });
  await assert.rejects(inspect(), /update-registration-unverified/);
  await unlink(path.join(runs, 'worker.json'));
  await mkdir(runtime, { mode: 0o700 });
  await writeFile(path.join(runtime, 'bus'), 'ambiguous manager endpoint');
  await assert.rejects(inspect(), /update-registration-unverified/);
  assert.equal(nativeReads, 3);
  missingBusPath = path.join(runtime, 'bus');
  await assert.rejects(inspect(), /update-registration-unverified/);
  assert.equal(nativeReads, 4);
});

test('Linux ties real missing-bus diagnostics to each isolated socket path', {
  skip: process.platform !== 'linux', timeout: 25000
}, async t => {
  const { root, install, instance } = await updateInventory(t);
  await mkdir(path.join(root, 'r'), { mode: 0o700 });
  await mkdir(path.join(root, 'b'), { mode: 0o700 });
  const runtime = path.join(root, 'r');
  const fallback = path.join(root, 'b');
  const missing = path.join(runtime, 'absent');
  const script = `
    import assert from 'node:assert/strict';
    import { linux } from ${JSON.stringify(new URL('../src/launcher/platform/linux.mjs', import.meta.url).href)};
    import { assertInstallationIdle } from ${JSON.stringify(new URL('../src/launcher/installation.mjs', import.meta.url).href)};
    const { install, instance, fallback, expected, allow } = JSON.parse(process.argv[1]);
    await assert.rejects(linux.inspectAutostart(instance, { forUpdate: true }),
      error => error.code === 'service-manager-unavailable' && error.missingBusPath === expected);
    const adapter = { ...linux, noRegistrationFiles: (item, options) => linux.noRegistrationFiles(item, {
      home: process.env.HOME, systemHome: process.env.HOME, userRuntime: fallback, ...options
    }) };
    const idle = assertInstallationIdle(install, adapter, [instance.dataRoot]);
    if (allow) await idle;
    else await assert.rejects(idle, /update-registration-unverified/);
  `;
  const runChild = (address, expected, allow) => promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', script, JSON.stringify({ install, instance, fallback, expected, allow })], {
      env: { PATH: '/usr/bin:/bin', HOME: root, XDG_RUNTIME_DIR: runtime, ...(address && { DBUS_SESSION_BUS_ADDRESS: address }) },
      timeout: 10000, cwd: root
    });
  await runChild('unix:path=' + missing, missing, true);
  await runChild('unix:path=' + missing + ';unix:path=' + missing + '2', undefined, false);

  let accepted = 0;
  const server = createServer(socket => { accepted++; socket.destroy(); });
  await new Promise((resolve, reject) => server.once('error', reject).listen(path.join(fallback, 'bus'), resolve));
  try {
    await runChild(undefined, path.join(runtime, 'bus'), false);
    assert.equal(accepted, 0, 'the configured query must not contact the alternate fixture');
  } finally { await new Promise(resolve => server.close(resolve)); }

  for (const value of ['', 'autolaunch:', 'tcp:host=127.0.0.1', 'unix:abstract=x', 'unix:path=' + missing + '\n']) {
    assert.equal(await noRegistrationFiles(instance, { env: { DBUS_SESSION_BUS_ADDRESS: value },
      home: root, systemHome: root, userRuntime: fallback, missingBusPath: missing }), false);
  }
  await symlink(path.join(root, 'unknown'), path.join(fallback, 'bus'));
  assert.equal(await noRegistrationFiles(instance, { env: { XDG_RUNTIME_DIR: runtime },
    home: root, systemHome: root, userRuntime: fallback, missingBusPath: path.join(runtime, 'bus') }), false);
});

test('only an idle, native-verified login registration in another prefix is excluded', async t => {
  const { root, install, instance } = await updateInventory(t);
  const other = await createInstall(path.join(root, 'other prefix'), '1.1.2');
  const node = await realpath(process.execPath);
  const entry = path.join(other.packageRoot, 'src', 'launcher', 'supervisor.mjs');
  const source = await realpath(new URL('..', import.meta.url));
  for (const file of packageFiles) {
    const dest = path.join(other.packageRoot, file);
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(path.join(source, file === 'npm-shrinkwrap.json' ? 'package-lock.json' : file), dest);
  }
  await cp(path.join(source, 'node_modules'), path.join(other.packageRoot, 'node_modules'),
    { recursive: true, verbatimSymlinks: true });
  await writeFile(path.join(other.packageRoot, 'package-integrity.json'),
    JSON.stringify(await createPackageManifest(other.packageRoot, 'b'.repeat(40))));
  const { build } = await readDeployment(other.packageRoot, { installed: true });
  assert.equal(build.state, 'package-match');
  const descriptor = path.join(instance.directory, 'autostart-input.json');
  const definition = { entry, node, configPath: path.join(root, 'instance.json'), build: build.sha256,
    instanceId: instance.instanceId, root: instance.dataRoot };
  await writeExclusive(descriptor, definition);
  let registration = 'enabled', idle = true;
  const adapter = { identity: async () => null, inspectAutostart: async () => registration,
    inspectManaged: async () => [{ idle }] };
  const inspect = () => assertInstallationIdle(install, adapter, [instance.dataRoot]);
  await inspect();
  idle = false;
  await assert.rejects(inspect(), /update-installation-busy/);
  idle = true;
  registration = 'mismatch';
  await assert.rejects(inspect(), /update-registration-unverified/);
  registration = 'enabled';
  await replaceState(descriptor, { ...definition, build: '0'.repeat(64) });
  await assert.rejects(inspect(), /update-registration-unverified/);
  await replaceState(descriptor, { ...definition, entry: path.join(install.packageRoot, 'src', 'launcher', 'supervisor.mjs') });
  await assert.rejects(inspect(), /update-autostart-enabled/);
  await replaceState(descriptor, { ...definition, entry: path.join(root, 'unknown', 'supervisor.mjs') });
  await assert.rejects(inspect(), /update-registration-unverified/);
  assert.equal(JSON.parse(await readFile(descriptor, 'utf8')).entry, path.join(root, 'unknown', 'supervisor.mjs'));
});

async function transactionFixture(t) {
  const root = await fixture(t);
  const current = '1.1.2', target = '1.2.0';
  const install = await createInstall(path.join(root, 'live'), current);
  await (await installationGate(install))();
  const workspace = path.join(install.control, 'stage-fixture');
  const staged = await createInstall(path.join(workspace, 'prefix'), target);
  const shims = await verifyShims(install, staged);
  const userFile = path.join(root, 'user-data.json');
  await writeFile(userFile, '{"unchanged":true}');
  const journal = path.join(install.control, 'transaction.json');
  const probe = async (observed, version) => assert.equal(await readFile(observed.entry, 'utf8'), version);
  return { install, staged, workspace, journal, userFile, options: { current, target, shims, probe } };
}

async function checkRecovered(f) {
  await f.options.probe(f.install, f.options.current);
  await verifyShims(f.install);
  await assert.rejects(lstat(f.journal), { code: 'ENOENT' });
  assert.equal(await readFile(f.userFile, 'utf8'), '{"unchanged":true}');
  await (await installationGate(f.install))();
}

test('journal create, write, file sync and post-publish sync errors leave a reusable old installation', async t => {
  for (const phase of ['create', 'write', 'sync', ...(win ? [] : ['directory-sync'])]) {
    const f = await transactionFixture(t);
    const unlock = await installationGate(f.install);
    const open = fs.open;
    let injected = false;
    const failure = () => {
      injected = true;
      throw Object.assign(new Error('synthetic journal ' + phase + ' error'), { code: 'EIO' });
    };
    fs.open = async (file, ...args) => {
      const temporary = typeof file === 'string' && path.dirname(file) === f.install.control && path.basename(file).startsWith('.new-');
      if (temporary && phase === 'create') failure();
      const handle = await open(file, ...args);
      if (temporary && phase === 'write') {
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async () => { await write('{'); failure(); };
      }
      if ((temporary && phase === 'sync') || (file === f.install.control && phase === 'directory-sync')) {
        handle.sync = async () => failure();
      }
      return handle;
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(swapPackage(f.install, f.staged, f.workspace, f.options), /update-rolled-back/);
      assert.equal(injected, true);
    } finally {
      fs.open = open;
      syncBuiltinESMExports();
      await unlock();
    }
    await checkRecovered(f);
    assert(!(await readdir(f.install.control)).some(name => name.startsWith('.new-')));
  }
});

test('rename errors are reconciled by file identity before any recovery action', async t => {
  for (const phase of ['first-before', 'first-after', 'package-after', 'target-after', 'exposure-after']) {
    const f = await transactionFixture(t);
    const unlock = await installationGate(f.install);
    const move = async (from, to) => {
      const hidingShim = to.includes('previous-shims');
      const restoringShim = from.includes('previous-shims');
      const failure = ['first-before', 'first-after'].includes(phase) && hidingShim ||
        phase === 'package-after' && from === f.install.packageRoot ||
        phase === 'target-after' && from === f.staged.packageRoot || phase === 'exposure-after' && restoringShim;
      if (failure && phase === 'first-before') throw new Error('synthetic pre-rename fault');
      await rename(from, to);
      if (failure) throw new Error('synthetic post-rename fault');
    };
    try {
      await assert.rejects(swapPackage(f.install, f.staged, f.workspace, { ...f.options, move }),
        phase === 'exposure-after' ? { code: 'update-recovery-required', recovery: { journal: f.journal, workspace: f.workspace } }
          : { code: 'update-rolled-back' });
    } finally { await unlock(); }
    if (phase !== 'exposure-after') await checkRecovered(f);
    else {
      const journal = JSON.parse(await readFile(f.journal, 'utf8'));
      assert.equal(await readFile(path.join(journal.backup, 'scripts', 'cli.mjs'), 'utf8'), f.options.current);
      assert.equal(await readFile(f.install.entry, 'utf8'), f.options.target);
      assert.equal(await readFile(f.userFile, 'utf8'), '{"unchanged":true}');
      await assert.rejects(installationGate(f.install), /update-recovery-required/);
    }
  }
});

test('an interrupted updater leaves a real journal and blocks the next process at the gate', async t => {
  for (const phase of ['journal', 'first-rename']) {
    const f = await transactionFixture(t);
    const update = new URL('../src/launcher/update.mjs', import.meta.url).href;
    const state = new URL('../src/launcher/state.mjs', import.meta.url).href;
    const use = new URL('../src/launcher/installation.mjs', import.meta.url).href;
    const script = `
      import { rename } from 'node:fs/promises';
      import { swapPackage } from ${JSON.stringify(update)};
      import { replaceState } from ${JSON.stringify(state)};
      import { installationGate } from ${JSON.stringify(use)};
      const { install, staged, workspace, phase, options } = JSON.parse(process.argv[1]);
      await installationGate(install);
      await swapPackage(install, staged, workspace, { ...options,
        async saveJournal(file, receipt) { await replaceState(file, receipt); if (phase === 'journal') process.exit(73); },
        async move(from, to) { await rename(from, to); process.exit(73); }
      });
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify({
      install: f.install, staged: f.staged, workspace: f.workspace, options: f.options, phase
    })], { cwd: f.workspace, timeout: 30000, encoding: 'utf8', windowsHide: true });
    assert.equal(child.status, 73, child.stderr);
    assert.equal(JSON.parse(await readFile(f.journal, 'utf8')).workspace, f.workspace);
    assert.equal(await readFile(f.install.entry, 'utf8'), f.options.current);
    assert.equal(await readFile(f.userFile, 'utf8'), '{"unchanged":true}');
    if (phase === 'journal') await verifyShims(f.install);
    else await assert.rejects(verifyShims(f.install), /update-prefix-unverified/);
    await assert.rejects(installationGate(f.install), /update-recovery-required/);
  }
});
