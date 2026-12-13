import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { packageFiles } from '../src/deployment.mjs';
import { checkPackBytes, checkPackFiles } from '../scripts/release-package.mjs';

const productionTree = process.env.BRIDGE_TEST_BUNDLED_NODE_MODULES;
const skip = process.platform !== 'win32' ? 'Requires Windows npm shims'
  : !productionTree ? 'Set BRIDGE_TEST_BUNDLED_NODE_MODULES to an existing lock-matched production tree' : false;
const repo = fileURLToPath(new URL('..', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function systemTools(env) {
  const roots = Object.entries(env).filter(([name]) => /^systemroot$/i.test(name)).map(([, value]) => value);
  assert(roots.length && roots.every(value => typeof value === 'string' && value.trim()),
    'Windows npm package test requires a non-empty SystemRoot');
  assert(new Set(roots).size === 1, 'Windows npm package test found conflicting SystemRoot values');
  const system32 = path.win32.join(roots[0], 'System32');
  return { tar: path.win32.join(system32, 'tar.exe'), cmd: path.win32.join(system32, 'cmd.exe') };
}

test('Windows npm package resolves both system tools from a case-insensitive SystemRoot', () => {
  const root = 'D:\\Windows';
  const expected = { tar: 'D:\\Windows\\System32\\tar.exe', cmd: 'D:\\Windows\\System32\\cmd.exe' };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'systemroot']) {
    assert.deepEqual(systemTools({ [key]: root }), expected);
  }
  assert.deepEqual(systemTools({ SystemRoot: root, SYSTEMROOT: root }), expected);
});

test('Windows npm package diagnoses missing, empty or conflicting SystemRoot before invoking tools', () => {
  for (const env of [{}, { SYSTEMROOT: '' }, { systemroot: '  ' }]) {
    assert.throws(() => systemTools(env), /requires a non-empty SystemRoot/);
  }
  assert.throws(() => systemTools({ SystemRoot: 'C:\\Windows', systemroot: 'D:\\Windows' }),
    /conflicting SystemRoot values/);
});

test('Windows npm installs a CRLF checkout bundle with intact package identity', { skip, timeout: 240000 }, t => {
  assert(path.isAbsolute(productionTree));
  const temp = fs.realpathSync(tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'bridge-npm-package-'));
  t.after(() => {
    const actual = fs.realpathSync(root);
    assert.equal(path.dirname(actual), temp);
    assert.match(path.basename(actual), /^bridge-npm-package-[a-z0-9]+$/i);
    fs.rmSync(actual, { recursive: true });
  });
  const node = process.execPath;
  const npm = path.join(path.dirname(node), 'node_modules/npm/bin/npm-cli.js');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(path|pathext|systemroot|windir|systemdrive|comspec|programfiles(?:\(x86\))?)$/i.test(name)));
  const tools = systemTools(env);
  for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'CODEX_HOME', 'CODEX_SQLITE_HOME']) {
    env[name] = path.join(root, name);
    fs.mkdirSync(env[name], { recursive: true });
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(root, 'empty.gitconfig');
  const run = (file, args, cwd = root) => execFileSync(file, args, {
    cwd, env, encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 2 * 1024 * 1024
  }).trim();
  const json = (directory, file) => JSON.parse(fs.readFileSync(path.join(directory, file)));
  const base = run('git', ['rev-parse', 'HEAD'], repo);
  const checkout = path.join(root, 'checkout');
  run('git', ['-c', 'core.autocrlf=false', 'clone', '--shared', '--no-checkout', '--', repo, checkout]);
  run('git', ['-c', 'core.autocrlf=false', 'switch', '--detach', base], checkout);
  // Test the current package inputs even before they are committed.
  for (const file of [...packageFiles.filter(file => file !== 'npm-shrinkwrap.json'),
    'package-lock.json', 'scripts/prepare-package.mjs']) {
    fs.copyFileSync(path.join(repo, file), path.join(checkout, file));
  }
  const bins = Object.values(json(checkout, 'package.json').bin).map(file => path.posix.normalize(file));
  const stage = path.join(root, 'stage');
  const lfStage = path.join(root, 'stage-lf');
  const prepare = path.join(checkout, 'scripts/prepare-package.mjs');
  const expected = new Map();
  for (const file of bins) {
    const source = fs.readFileSync(path.join(checkout, file), 'utf8').replace(/\r?\n/g, '\r\n');
    assert.match(source, /^#![^\n]+\r\n/);
    const staged = source.replace(/^(#![^\n]+)\r\n/, '$1\n');
    fs.writeFileSync(path.join(checkout, file), source);
    expected.set(file, staged);
  }
  run(node, [prepare, stage], checkout);
  const manifest = json(stage, 'package-integrity.json');
  assert.equal(manifest.sourceBase, base);
  for (const [file, bytes] of expected) {
    assert.equal(fs.readFileSync(path.join(stage, file), 'utf8'), bytes, file);
    assert.equal(manifest.files[file], sha256(bytes), file);
    assert.match(fs.readFileSync(path.join(checkout, file), 'utf8'), /^#![^\n]+\r\n/);
    fs.writeFileSync(path.join(checkout, file), bytes);
  }
  run(node, [prepare, lfStage], checkout);
  assert.deepEqual(json(lfStage, 'package-integrity.json'), manifest);

  const npmrc = path.join(root, 'empty-user.npmrc');
  const globalNpmrc = path.join(root, 'empty-global.npmrc');
  for (const file of [npmrc, globalNpmrc]) fs.writeFileSync(file, '');
  const npmFlags = ['--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--update-notifier=false',
    '--userconfig', npmrc, '--globalconfig', globalNpmrc];
  const shrinkwrap = fs.readFileSync(path.join(stage, 'npm-shrinkwrap.json'));
  assert.deepEqual(shrinkwrap, fs.readFileSync(path.join(checkout, 'package-lock.json')));
  const locked = Object.entries(JSON.parse(shrinkwrap).packages).filter(([file]) => file);
  assert.equal(locked.length, 95);
  const stagedModules = path.join(stage, 'node_modules');
  fs.cpSync(productionTree, stagedModules, { recursive: true, dereference: false });
  const hiddenLock = path.join(stagedModules, '.package-lock.json');
  const now = new Date();
  fs.utimesSync(hiddenLock, now, now);
  const [pack] = JSON.parse(run(node, [npm, 'pack', '--json', '--cache', path.join(root, 'pack-cache'),
    '--pack-destination', root, ...npmFlags], stage));
  const name = '@devcodex/codex-bridge';
  const version = json(checkout, 'package.json').version;
  assert.equal(pack.name, name);
  assert.equal(pack.filename, `devcodex-codex-bridge-${version}.tgz`);
  assert.equal(manifest.name, name);
  checkPackFiles(pack, version);
  const included = new Set(pack.files.map(file => file.path));
  for (const file of ['config.example.json', 'scripts/cli.mjs', 'src/launcher/supervisor.mjs',
    'src/launcher/platform/windows-job.ps1', 'src/launcher/platform/linux.mjs', 'src/index.mjs']) {
    assert(included.has(file), file);
  }
  assert(![...included].some(file => /(^|\/)(config\.json|tunnel\.local\.json|bridge-token)$/i.test(file)));
  const archive = path.join(root, pack.filename);
  checkPackBytes(pack, fs.readFileSync(archive));
  for (const [file, bytes] of expected) {
    const packed = execFileSync(tools.tar, ['-xOf', archive, 'package/' + file],
      { cwd: root, env, windowsHide: true, timeout: 15000 });
    assert.deepEqual(packed, Buffer.from(bytes), file);
  }
  const prefix = path.join(root, 'prefix');
  const cache = path.join(root, 'install-cache');
  fs.mkdirSync(prefix, { recursive: true });
  fs.mkdirSync(cache, { recursive: true });
  for (const directory of [prefix, cache]) {
    assert(path.isAbsolute(directory));
    const resolved = fs.realpathSync(directory);
    assert.equal(path.dirname(resolved), root);
    assert.notEqual(resolved.toLowerCase(), path.dirname(node).toLowerCase());
  }
  const npmDefault = run(node, [npm, 'prefix', '--global', '--cache', path.join(root, 'probe-cache'), ...npmFlags]);
  assert(path.isAbsolute(npmDefault));
  for (const directory of [prefix, cache]) assert.notEqual(path.relative(npmDefault, directory), '');
  const isolated = ['--global', '--prefix', prefix, '--cache', cache, ...npmFlags];
  assert.equal(isolated[isolated.indexOf('--prefix') + 1], prefix);
  const effectivePrefix = run(node, [npm, 'prefix', '--global', '--prefix', prefix, '--cache',
    path.join(root, 'probe-cache'), ...npmFlags]);
  assert.equal(path.relative(effectivePrefix, prefix), '');
  assert.deepEqual(fs.readdirSync(cache), []);
  run(node, [npm, 'install', ...isolated, archive]);
  const installed = path.join(prefix, 'node_modules', name);
  const inventory = JSON.parse(run(node, [npm, 'ls', '--depth=0', '--json', ...isolated]));
  assert.equal(inventory.dependencies?.[name]?.version, version);
  assert(!fs.existsSync(path.join(prefix, 'node_modules', 'codex-bridge')));
  assert.deepEqual(fs.readFileSync(path.join(installed, 'npm-shrinkwrap.json')), shrinkwrap);
  for (const [file, entry] of locked) assert.equal(json(installed, file + '/package.json').version, entry.version, file);
  assert.deepEqual(json(installed, 'package-integrity.json'), manifest);
  const check = () => JSON.parse(run(node, [path.join(installed, 'src/index.mjs'), '--package-check']));
  const build = check();
  assert.equal(build.state, 'package-match');
  assert.equal(build.packageFiles, 'match');
  assert.equal(build.dependencies, 'match');
  assert.equal(build.sourceBase, base);
  assert.equal(build.source, 'unverified');
  assert.equal(build.commit, null);
  for (const [file, bytes] of expected) assert.equal(fs.readFileSync(path.join(installed, file), 'utf8'), bytes, file);

  const cmdShim = path.join(prefix, 'codex-bridge.cmd');
  const psShim = path.join(prefix, 'codex-bridge.ps1');
  assert(fs.statSync(cmdShim).isFile() && fs.statSync(psShim).isFile());
  const cmd = arg => run(tools.cmd, ['/d', '/c', cmdShim, arg]);
  const ps = arg => run('pwsh.exe', ['-NoProfile', '-File', psShim, arg]);
  assert.equal(cmd('--version'), version);
  assert.equal(ps('--version'), version);
  assert.equal(cmd('--help').replaceAll('\r\n', '\n'), ps('--help').replaceAll('\r\n', '\n'));
  assert.match(cmd('--help'), /codex-bridge config edit/);

  const file = path.join(installed, bins[0]);
  const original = fs.readFileSync(file);
  const changed = Buffer.from(original);
  changed[changed.length - 1] ^= 1;
  fs.writeFileSync(file, changed);
  assert.equal(check().packageFiles, 'mismatch');
  assert.equal(check().state, 'mismatch');
  fs.writeFileSync(file, original);
  assert.deepEqual(check(), build);
  run(node, [npm, 'uninstall', ...isolated, name]);
  for (const removed of [installed, cmdShim, psShim, path.join(prefix, 'codex-bridge')]) assert(!fs.existsSync(removed), removed);
  t.diagnostic(JSON.stringify({ base, archiveSHA256: sha256(fs.readFileSync(archive)), bytes: pack.size,
    lockedPaths: locked.length, shrinkwrapSHA256: sha256(shrinkwrap), build, name, shims: ['cmd', 'ps1'], tamper: 'rejected', uninstall: 'pass' }));
});
