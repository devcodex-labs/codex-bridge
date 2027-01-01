import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { fork, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs, { access, mkdir, mkdtemp, readFile, realpath, rename, writeFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createServer } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { spawnAppServer } from '../src/app-server.mjs';
import { executableDigest, resolveCodexExecutable, verifyNativeExecutable } from '../src/codex-executable.mjs';
import { inspectChrome, inspectOptionalMcp } from '../scripts/chrome-doctor.mjs';
import { digest, selectInstance, startupSnapshot } from '../src/launcher/config.mjs';
import { callMethods, queryMethods } from '../src/boundary.mjs';
import { loadStartupConfig, windowConfirmation } from '../src/index.mjs';
import { createPackageManifest, packageFiles, packageManifestName, readDeployment, requireDeployment } from '../src/deployment.mjs';

const entry = fileURLToPath(new URL('../src/index.mjs', import.meta.url));
const token = randomBytes(32).toString('base64url');

test('Windows example opts into full access with explicit project and artifact placeholders', {
  skip: process.platform !== 'win32'
}, async () => {
  const exampleURL = new URL('../config.example.json', import.meta.url);
  assert.deepEqual(JSON.parse(await readFile(exampleURL, 'utf8')), {
    host: '127.0.0.1',
    port: 8765,
    allowedRoots: ['C:/path/to/your/workspace'],
    threadReleaseThreshold: 32,
    includeSkillDescriptions: true,
    sandbox: 'danger-full-access',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'auto_review',
    defaultModel: 'gpt-6.2-sol',
    defaultReasoningEffort: 'high',
    tempArtifactsDir: 'C:/CodexBridge/temp-artifacts'
  });
  const { config } = await loadStartupConfig(fileURLToPath(exampleURL));
  assert.equal(config.sandbox, 'danger-full-access');
  assert.equal(config.includeSkillDescriptions, true);
  assert.equal(config.codexExecutable, undefined);
});

test('N02 Windows config uses only the user default or an explicit caller-relative path', {
  skip: process.platform !== 'win32'
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-n02-')));
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
    await rm(root, { recursive: true, force: true });
  });
  const caller = join(root, 'caller A');
  const other = join(root, 'caller B');
  const userRoot = join(root, 'CodexBridge');
  await Promise.all([caller, other, userRoot].map(directory => mkdir(directory)));
  const legacy = join(caller, 'config.local.json');
  const defaultFile = join(userRoot, 'config.json');
  const artifacts = join(root, 'my artifacts');
  await writeFile(legacy, JSON.stringify({ port: 18766, allowedRoots: [caller, other], tempArtifactsDir: artifacts }));
  const initial = await loadStartupConfig(undefined, caller);
  assert.equal(initial.config.port, 8765);
  assert.equal(initial.config.sandbox, 'read-only');
  assert.equal(initial.config.defaultReasoningEffort, 'high');
  assert.deepEqual(await loadStartupConfig(undefined, other), initial);
  await writeFile(defaultFile, '{}');
  assert.equal((await loadStartupConfig(undefined, other)).instanceId, initial.instanceId);
  assert.equal((await loadStartupConfig(defaultFile, other)).instanceId, initial.instanceId);
  await writeFile(defaultFile, '{"port":18766,"defaultReasoningEffort":"xhigh"}');
  const relative = await loadStartupConfig('config.local.json', caller);
  const absolute = await loadStartupConfig(legacy, other);
  assert.deepEqual(relative, absolute);
  const configuredDefault = await loadStartupConfig(undefined, other);
  assert.equal(configuredDefault.config.port, relative.config.port);
  assert.equal(configuredDefault.config.defaultReasoningEffort, 'xhigh');
  assert.equal(relative.config.defaultReasoningEffort, 'high');
  assert.notEqual(configuredDefault.instanceId, relative.instanceId);
  assert.deepEqual(absolute.config.allowedRoots, [caller, other]);
  assert.equal(absolute.config.tempArtifactsDir, artifacts);
  await assert.rejects(access(artifacts), { code: 'ENOENT' });
  await assert.rejects(loadStartupConfig('missing.json', caller), /Cannot read/);
  await assert.rejects(loadStartupConfig('C:relative.json', caller), /configuration-invalid/);
  await writeFile(defaultFile, '{');
  await assert.rejects(loadStartupConfig(undefined, caller), /Cannot read/);
  await writeFile(defaultFile, '{"tempArtifactsDir":"relative"}');
  await assert.rejects(loadStartupConfig(undefined, caller), /tempArtifactsDir/);
  await writeFile(legacy, '{"port":18767}');
  assert.equal((await loadStartupConfig(legacy, other)).instanceId, relative.instanceId);
});

test('N02 deployment without Git does not claim a verified identity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex-bridge-n02-build-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const deployment = await readDeployment(root);
  assert.equal(deployment.build.state, 'unknown');
  assert.equal(deployment.build.commit, null);
});

test('source deployment snapshot releases only approval helper bytes matching the Git blob', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-approval-source-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.git/no-hooks',
      '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: root, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '-q');
  await mkdir(join(root, 'scripts'));
  const file = join(root, 'scripts', 'local-approval.ps1');
  const source = 'exit 1\n';
  await writeFile(file, source);
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/index.mjs'), '');
  await writeFile(join(root, 'scripts/cli.mjs'), '');
  await fs.copyFile(new URL('../package.json', import.meta.url), join(root, 'package.json'));
  git('add', 'scripts', 'src', 'package.json');
  git('commit', '-qm', 'Isolated approval fixture');
  await writeFile(file, 'exit 1\r\n');
  assert.equal((await readDeployment(root)).approvalHelper, Buffer.from(source).toString('base64'));
  await writeFile(file, 'exit 0\n');
  assert.equal((await readDeployment(root)).approvalHelper, undefined);
});

test('source identity requires managed Chrome scripts and fingerprints optional Test prototypes when present', async t => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-managed-source-')));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=.git/no-hooks', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: fixture, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
  };
  const testPageFiles = ['browser.mjs', 'docs-browser.mjs', 'card.html', 'sample.mjs'].map(name => 'poc/ubuntu-test-page/' + name);
  testPageFiles.push('poc/ubuntu-test-live/mcp-page.mjs');
  assert.ok(packageFiles.includes('src/browser-takeover.mjs'));
  assert.ok(packageFiles.every(file => !file.startsWith('poc/ubuntu-test-')));
  for (const file of packageFiles) {
    if (file === 'npm-shrinkwrap.json') continue;
    const dest = join(fixture, file);
    await mkdir(join(dest, '..'), { recursive: true });
    await fs.copyFile(new URL('../' + file, import.meta.url), dest);
  }
  const lock = await readFile(new URL('../package-lock.json', import.meta.url));
  await writeFile(join(fixture, 'package-lock.json'), lock);
  const packages = JSON.parse(lock).packages;
  for (const [name, version] of Object.entries(packages[''].dependencies)) {
    const folder = join(fixture, 'node_modules', name);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'package.json'), JSON.stringify({ name, version }));
  }
  git('init', '-q');
  git('add', '--', 'scripts', 'src', 'package.json', 'package-lock.json', 'config.example.json');
  git('commit', '-qm', 'Isolated managed source fixture');
  const clean = await readDeployment(fixture, { testPageMode: '' });
  assert.equal(clean.build.state, 'clean');
  assert.equal(clean.ubuntuTestPageHtml, undefined);
  assert.equal(clean.ubuntuLiveTestPageAvailable, false);
  for (const name of ['scripts/managed-chrome.mjs', 'scripts/managed-chrome.ps1', 'scripts/managed-tabs.mjs',
    'src/browser-takeover.mjs']) {
    const file = join(fixture, name);
    const bytes = await readFile(file);
    await writeFile(file, Buffer.concat([bytes, Buffer.from('\n# isolated alteration\n')]));
    const changed = (await readDeployment(fixture)).build;
    assert.equal(changed.state, 'dirty');
    assert.notEqual(changed.sha256, clean.build.sha256);
    await rename(file, file + '.absent');
    const absent = (await readDeployment(fixture)).build;
    assert.equal(absent.state, 'unknown');
    assert.notEqual(absent.sha256, clean.build.sha256);
    await writeFile(file, bytes);
  }
  for (const name of testPageFiles) {
    const file = join(fixture, name);
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, 'isolated optional prototype\n');
  }
  assert.deepEqual((await readDeployment(fixture, { testPageMode: '' })).build, clean.build);
  const local = await readDeployment(fixture, { testPageMode: 'docs' });
  const live = await readDeployment(fixture, { testPageMode: 'live-docs' });
  assert.equal(local.build.state, 'dirty');
  assert.notEqual(local.build.sha256, clean.build.sha256);
  assert.equal(local.ubuntuTestPageHtml, 'isolated optional prototype\n');
  assert.equal(local.ubuntuLiveTestPageAvailable, false);
  assert.equal(live.build.state, 'dirty');
  assert.notEqual(live.build.sha256, clean.build.sha256);
  assert.equal(live.ubuntuTestPageHtml, undefined);
  assert.equal(live.ubuntuLiveTestPageAvailable, true);
  for (const name of testPageFiles) {
    const file = join(fixture, name);
    await rename(file, file + '.absent');
    const liveMode = name.endsWith('/mcp-page.mjs');
    const incomplete = await readDeployment(fixture, { testPageMode: liveMode ? 'live-docs' : 'docs' });
    assert.notEqual(incomplete.build.sha256, (liveMode ? live : local).build.sha256);
    assert.equal(incomplete.ubuntuLiveTestPageAvailable, false);
    assert.equal(incomplete.ubuntuTestPageHtml, undefined);
    assert.deepEqual((await readDeployment(fixture, { testPageMode: '' })).build, clean.build);
    await rename(file + '.absent', file);
  }
  if (process.platform === 'linux') {
    const nativeFiles = ['owner-native-tools.mjs','owner-native-channel.mjs'].map(name=>join(fixture,'poc/ubuntu-test-live',name));
    for (const file of nativeFiles) await writeFile(file,'isolated native prototype\n');
    const optIn = await readDeployment(fixture,{testPageMode:'live-docs',ownerNative:true});
    assert.equal(optIn.ubuntuOwnerNativeAvailable,true);
    assert.equal(optIn.ubuntuLiveTestPageAvailable,true);
    assert.notEqual(optIn.build.sha256,live.build.sha256);
    await rename(nativeFiles[0],nativeFiles[0]+'.absent');
    const incomplete = await readDeployment(fixture,{testPageMode:'live-docs',ownerNative:true});
    assert.equal(incomplete.ubuntuOwnerNativeAvailable,false);
    assert.notEqual(incomplete.build.sha256,optIn.build.sha256);
    assert.deepEqual((await readDeployment(fixture,{testPageMode:'live-docs',ownerNative:false})).build,live.build);
  }
});


test('managed confirmation only accepts a fresh reply from the current helper invocation', async () => {
  const replies = [];
  const helper = Buffer.from('# fixed helper').toString('base64');
  const confirm = windowConfirmation(() => ({ safe: true }), 'fixture', helper, (_file, args, options, complete) => ({
    stdin: {
      on() {},
      end(payload) {
        assert.equal(args.at(-2), '-EncodedCommand');
        assert.ok(!args.join(' ').includes(helper));
        assert.ok(payload.startsWith(helper + '\n'));
        replies.push({ request: JSON.parse(payload.slice(helper.length + 1)), complete, options });
      }
    }
  }));
  const request = (controller = new AbortController(), expiresAt = Date.now() + 10000) => ({
    expiresAt, signal: controller.signal, params: { private: 'not-for-helper' }
  });
  const first = confirm(request());
  assert.equal(await confirm(request()), false);
  assert.deepEqual(JSON.parse(replies[0].request.details), { safe: true });
  replies[0].complete(null, replies[0].request.nonce);
  assert.equal(await first, true);
  const replay = confirm(request());
  replies[1].complete(null, replies[0].request.nonce);
  assert.equal(await replay, false);
  const cancelled = new AbortController();
  const pending = confirm(request(cancelled));
  cancelled.abort();
  replies[2].complete(null, replies[2].request.nonce);
  assert.equal(await pending, false);
  const inaccessible = confirm(request());
  replies[3].complete(new Error('window closed'), replies[3].request.nonce);
  assert.equal(await inaccessible, false);
  assert.equal(await confirm(request(undefined, Date.now() - 1)), false);
  assert.equal(replies.length, 4);
});

test('N01 staged package identity checks files and resolved dependency versions without Git', async t => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-n01-')));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const prefix = join(fixture, 'node_modules');
  await mkdir(prefix);
  const stage = join(prefix, 'codex-bridge');
  const generator = fileURLToPath(new URL('../scripts/prepare-package.mjs', import.meta.url));
  const generated = spawnSync(process.execPath, [generator, stage], { encoding: 'utf8', cwd: fixture, windowsHide: true });
  assert.equal(generated.status, 0, generated.stderr);
  const approval = join(stage, 'src/approval.html');
  const original = await readFile(approval);
  const identity = join(stage, packageManifestName);
  const manifestBytes = await readFile(identity);
  const lock = await readFile(new URL('../package-lock.json', import.meta.url));
  assert.deepEqual(await readFile(join(stage, 'npm-shrinkwrap.json')), lock);
  assert.deepEqual(Object.keys(JSON.parse(manifestBytes).files), [...packageFiles]);
  const inspect = async () => (await readDeployment(stage, { installed: true })).build;
  const packages = JSON.parse(lock).packages;
  assert.deepEqual(packages[''].bundleDependencies, Object.keys(packages[''].dependencies));
  const makePackage = async (directory, name, version) => {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'index.cjs'), 'throw new Error("dependency must not execute");');
    const exports = name === '@modelcontextprotocol/sdk' ? { './server/mcp.js': './index.cjs' } : undefined;
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version, main: 'index.cjs', exports }));
  };
  for (const [file, { version }] of Object.entries(packages)) {
    if (file) await makePackage(join(stage, file), file.split('node_modules/').at(-1), version);
  }
  await mkdir(join(stage, 'node_modules/.bin'));
  await writeFile(join(stage, 'node_modules/.bin/fixture.cmd'), 'echo fixture');
  await writeFile(join(stage, 'node_modules/.package-lock.json'), '{}');
  const valid = await inspect();
  assert.equal(valid.state, 'package-match', JSON.stringify(valid));
  assert.equal(valid.mode, 'package');
  assert.equal(valid.source, 'unverified');
  assert.equal(valid.commit, null);
  assert.match(valid.sourceBase, /^[a-f0-9]{40}$/);
  assert.equal((await readDeployment(stage)).build.state, 'unknown');
  await t.test('executes only the Windows approval helper snapshot verified at startup', {
    skip: process.platform !== 'win32'
  }, async () => {
    const shell = spawnSync('pwsh.exe', ['-NoProfile', '-Command', '(Get-Process -Id $PID).Path'], { encoding: 'utf8', windowsHide: true });
    assert.equal(shell.status, 0, shell.stderr);
    const helper = join(stage, 'scripts', 'local-approval.ps1');
    const originalHelper = await readFile(helper);
    const marker = (name, value) => "[IO.File]::WriteAllText('" + join(fixture, name).replaceAll("'", "''") + "', '" + value + "'); exit 1";
    const approvedFixture = Buffer.from(marker('fixed-marker', 'verified fixture'));
    try {
      await writeFile(helper, approvedFixture);
      // This manifest describes only the isolated fixture. Its script never approves.
      await writeFile(identity, JSON.stringify(await createPackageManifest(stage, valid.sourceBase)));
      const startup = await readDeployment(stage, { installed: true });
      assert.equal(startup.build.state, 'package-match');
      assert.deepEqual(Buffer.from(startup.approvalHelper, 'base64'), approvedFixture);
      const confirm = windowConfirmation(x => x, shell.stdout.trim(), startup.approvalHelper);
      await writeFile(helper, marker('replacement-marker', 'must not execute'));
      const tampered = await readDeployment(stage, { installed: true });
      assert.equal(tampered.build.state, 'mismatch');
      assert.equal(tampered.approvalHelper, undefined);
      const config = join(fixture, 'config.json');
      await writeFile(config, '{}');
      const refused = spawnSync(process.execPath, [join(stage, 'scripts', 'cli.mjs'), 'start', '--config', config], {
        encoding: 'utf8', windowsHide: true, timeout: 10000, cwd: fixture,
        env: { ...process.env, LOCALAPPDATA: fixture, CODEX_BRIDGE_TOKEN: token, CODEX_BRIDGE_EXPECT_INSTANCE: '' }
      });
      assert.equal(refused.status, 1, refused.stderr);
      assert.match(refused.stderr, /deployment-integrity-unverified/);
      assert.equal(await confirm({
        method: 'isolated synthetic request', params: marker('request-marker', 'must stay data'),
        expiresAt: Date.now() + 10000, signal: new AbortController().signal
      }), false);
      assert.equal(await readFile(join(fixture, 'fixed-marker'), 'utf8'), 'verified fixture');
      for (const name of ['replacement-marker', 'request-marker']) {
        await assert.rejects(access(join(fixture, name)), { code: 'ENOENT' });
      }
    } finally {
      await writeFile(helper, originalHelper);
      await writeFile(identity, manifestBytes);
    }
  });
  for (const name of ['managed-chrome.mjs', 'managed-chrome.ps1', 'managed-tabs.mjs']) {
    const script = join(stage, 'scripts', name);
    assert.ok(JSON.parse(manifestBytes).files['scripts/' + name]);
    await rename(script, script + '.absent');
    assert.equal((await inspect()).state, 'mismatch');
    await rename(script + '.absent', script);
  }
  await writeFile(approval, 'tampered');
  assert.equal((await inspect()).state, 'mismatch');
  await writeFile(approval, original);
  await rename(approval, approval + '.absent');
  assert.equal((await inspect()).state, 'mismatch');
  await rename(approval + '.absent', approval);
  await rename(identity, identity + '.absent');
  assert.equal((await inspect()).state, 'unknown');
  await writeFile(identity, '{');
  assert.equal((await inspect()).state, 'unknown');
  await writeFile(identity, JSON.stringify({ ...JSON.parse(manifestBytes), version: '0.0.0' }));
  assert.equal((await inspect()).state, 'mismatch');
  await writeFile(identity, JSON.stringify({ ...JSON.parse(manifestBytes), name: 'codex-bridge' }));
  assert.equal((await inspect()).packageFiles, 'mismatch');
  await writeFile(identity, manifestBytes);
  const jose = join(stage, 'node_modules/jose');
  const metadata = join(jose, 'package.json');
  const originalMetadata = await readFile(metadata);
  await writeFile(metadata, JSON.stringify({ ...JSON.parse(originalMetadata), version: '0.0.0' }));
  assert.equal((await inspect()).dependencies, 'mismatch');
  assert.equal((await inspect()).state, 'mismatch');
  await writeFile(metadata, originalMetadata);
  await rename(jose, jose + '.absent');
  await makePackage(join(prefix, 'jose'), 'jose', packages['node_modules/jose'].version);
  assert.equal((await inspect()).dependencies, 'mismatch');
  await rename(jose + '.absent', jose);

  const shadow = join(stage, 'node_modules/@modelcontextprotocol/sdk/node_modules/jose');
  await makePackage(shadow, 'jose', packages['node_modules/jose'].version);
  assert.equal((await inspect()).dependencies, 'mismatch');
  await rm(shadow, { recursive: true });
  assert.equal((await inspect()).state, 'package-match');

  const esm = join(stage, 'node_modules/@modelcontextprotocol/sdk/dist/esm/server');
  const nested = join(esm, 'node_modules');
  const resolveZod = () => {
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', 'console.log(import.meta.resolve("zod"))'], {
      cwd: esm, encoding: 'utf8', windowsHide: true
    });
    assert.equal(result.status, 0, result.stderr);
    return fileURLToPath(result.stdout.trim());
  };
  await mkdir(esm, { recursive: true });
  assert.equal(resolveZod(), join(stage, 'node_modules/zod/index.cjs'));
  await makePackage(join(nested, 'zod'), 'zod', packages['node_modules/zod'].version);
  assert.equal(resolveZod(), join(nested, 'zod/index.cjs'));
  const nestedMismatch = await inspect();
  assert.equal(nestedMismatch.packageFiles, 'match');
  assert.equal(nestedMismatch.dependencies, 'mismatch');
  assert.equal(nestedMismatch.state, 'mismatch');
  await rename(nested, join(fixture, 'inert-nested-modules'));
  assert.equal(resolveZod(), join(stage, 'node_modules/zod/index.cjs'));
  assert.equal((await inspect()).state, 'package-match');
  await fs.symlink(join(fixture, 'inert-nested-modules'), nested, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await inspect()).dependencies, 'unknown');
  await fs.unlink(nested);

  const shrinkwrap = join(stage, 'npm-shrinkwrap.json');
  const conditional = JSON.parse(lock);
  conditional.packages['node_modules/jose'].os = ['linux'];
  await writeFile(shrinkwrap, JSON.stringify(conditional));
  assert.equal((await inspect()).packageFiles, 'mismatch');
  const updatedManifest = await createPackageManifest(stage, valid.sourceBase);
  await writeFile(identity, JSON.stringify(updatedManifest));
  const unknown = await inspect();
  assert.equal(unknown.packageFiles, 'match');
  assert.equal(unknown.dependencies, 'unknown');
  assert.equal(unknown.state, 'unknown');
});

test('N01 installed start refuses missing dependencies before writing program or user state', {
  skip: process.platform !== 'win32'
}, async t => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-n01-start-')));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const stage = join(fixture, 'installed package');
  const generator = fileURLToPath(new URL('../scripts/prepare-package.mjs', import.meta.url));
  const generated = spawnSync(process.execPath, [generator, stage], { encoding: 'utf8', cwd: fixture, windowsHide: true });
  assert.equal(generated.status, 0, generated.stderr);
  const trap = join(fixture, 'npm.cmd');
  const marker = join(fixture, 'npm-called.txt');
  const local = join(fixture, 'isolated-state');
  await writeFile(trap, '@echo called > "%N01_TRAP%"\r\n@exit /b 121\r\n');
  const result = spawnSync(process.execPath, [join(stage, 'scripts/cli.mjs'), 'start'], {
    encoding: 'utf8', cwd: fixture, windowsHide: true, timeout: 15000,
    env: { ...process.env, PATH: fixture + delimiter + process.env.PATH, N01_TRAP: marker, LOCALAPPDATA: local }
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /deployment-integrity-unverified/);
  for (const file of [marker, join(stage, 'node_modules'), join(local, 'CodexBridge')]) {
    await assert.rejects(access(file), { code: 'ENOENT' });
  }
});

test('N07 Windows MCP inventory is read-only and does not turn PATH or metadata into runtime health', async t => {
  const f = await chromeDoctorFixture(t);
  const root = f.root;
  const install = join(root, 'uv', 'tools', 'windows-mcp');
  const scripts = join(install, 'Scripts');
  const dist = join(install, 'Lib', 'site-packages', 'windows_mcp-0.9.0.dist-info');
  const bin = join(root, '.local', 'bin');
  const entry = join(scripts, 'windows-mcp.exe');
  const exported = join(bin, 'windows-mcp.exe');
  const data = join(dist, 'METADATA');
  const secret = 'fixture-never-output';
  await Promise.all([scripts, dist, bin].map(dir => mkdir(dir, { recursive: true })));
  await Promise.all([writeFile(entry, 'invalid fixture executable'), writeFile(exported, 'invalid fixture executable'),
    writeFile(data, `Name: windows-mcp\nVersion: 0.9.0\n\n${secret}`)]);
  const row = (command, overrides = {}) => ({ name: 'windows-mcp', enabled: true,
    transport: { type: 'stdio', command, args: [secret], env: { SECRET: secret } }, ...overrides });
  let inventoryCalls = 0;
  const inspect = async (rows, params = {}) => {
    const result = await inspectOptionalMcp('verified-codex-fixture', {
      diagnosticEnv: { PATH: bin, PATHEXT: '.exe;.cmd', APPDATA: root, USERPROFILE: root },
      run: async (file, args, options) => {
        inventoryCalls++;
        assert.equal(file, 'verified-codex-fixture');
        assert.deepEqual(args, ['mcp', 'list', '--json']);
        assert.equal(options.timeout, 5000);
        return { stdout: JSON.stringify(rows) };
      }, ...params
    });
    assert.doesNotMatch(JSON.stringify(result), new RegExp(secret));
    return result;
  };
  assert.equal((await inspect([])).windowsMcp.configuration, 'missing');
  assert.equal((await inspect([row(exported, { enabled: false })])).windowsMcp.configuration, 'disabled');
  assert.equal((await inspect([row(exported), row(entry)])).windowsMcp.configuration, 'conflict');
  assert.equal((await inspect([row(join(root, 'absent', 'windows-mcp.exe'))])).windowsMcp.entry, 'missing-or-unreadable');
  assert.equal((await inspect([row('unchecked-' + secret)])).windowsMcp.entry, 'unverified');
  const before = inventoryCalls;
  const resolved = await inspect([row('windows-mcp'), ...f.rows]);
  assert.equal(inventoryCalls - before, 1);
  assert.equal(resolved.browser.inventory, 'ok');
  assert.equal(resolved.browser.entries.length, 2);
  assert.deepEqual(resolved.windowsMcp, { inventory: 'ok', configuration: 'enabled', entry: 'present',
    resolution: 'diagnostic-path', source: 'uv-package-metadata', version: '0.9.0',
    nativeDiscovery: 'not-checked', startup: 'not-checked', operation: 'not-checked' });
  assert.equal((await inspect([row(entry)])).windowsMcp.resolution, 'configured-path');
  await writeFile(exported, 'different fixture executable');
  assert.equal((await inspect([row('windows-mcp')])).windowsMcp.version, undefined);
  await writeFile(data, `Name: windows-mcp\nVersion: ${secret}`);
  assert.equal((await inspect([row(entry)])).windowsMcp.source, 'unknown');
  await rm(exported);
  assert.equal((await inspect([row('windows-mcp')])).windowsMcp.entry, 'unresolved');
  await writeFile(exported, 'invalid fixture executable');
  await writeFile(join(bin, 'windows-mcp.cmd'), 'never executed');
  assert.equal((await inspect([row('windows-mcp')], { diagnosticEnv: { PATH: bin, PATHEXT: '.cmd;.exe' } })).windowsMcp.entry, 'unresolved');
});

test('N07 optional inventory errors retain safe classifications for both MCP families', async () => {
  const secret = 'private-fixture-inventory';
  for (const [run, state] of [
    [async () => ({ stdout: secret }), 'invalid-output'],
    [async () => ({ stdout: JSON.stringify([{ transport: secret }]) }), 'invalid-output'],
    [async () => { throw Object.assign(new Error(secret), { killed: true }); }, 'timeout'],
    [async () => { throw new Error(secret); }, 'failed']
  ]) {
    const result = await inspectOptionalMcp('verified-codex-fixture', { run });
    assert.equal(result.browser.inventory, state);
    assert.equal(result.windowsMcp.inventory, state);
    assert.equal(result.windowsMcp.configuration, 'unknown');
    assert.equal(result.windowsMcp.operation, 'not-checked');
    assert.ok(!JSON.stringify(result).includes(secret));
  }
});

test('N07-R02 ambiguous uv METADATA headers retain entry evidence with an unknown version', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-uv-metadata-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const install = join(root, 'uv', 'tools', 'windows-mcp');
  const dist = join(install, 'Lib', 'site-packages', 'windows_mcp-0.9.0.dist-info');
  const entry = join(install, 'Scripts', 'windows-mcp.exe');
  await mkdir(dist, { recursive: true });
  await mkdir(join(install, 'Scripts'), { recursive: true });
  await writeFile(entry, 'never executed');
  const inspect = async headers => {
    await writeFile(join(dist, 'METADATA'), headers);
    return (await inspectOptionalMcp('fixture', { diagnosticEnv: { APPDATA: root }, run: async () => ({
      stdout: JSON.stringify([{ name: 'windows-mcp', enabled: true, transport: { type: 'stdio', command: entry } }])
    }) })).windowsMcp;
  };
  assert.equal((await inspect('Name: windows-mcp\nVersion: 0.9.0\n\nVersion: prose')).version, '0.9.0');
  for (const headers of [
    'Name: windows-mcp\nName: other\nVersion: 0.9.0',
    'Name: windows-mcp\nName: windows-mcp\nVersion: 0.9.0',
    'Name: windows-mcp\nVersion: 0.9.0\nVersion: 9.9.9',
    'Name: windows-mcp\nVersion: 0.9.0\nversion: 0.9.0',
    'Name: windows-mcp\nVersion: 0.9.1',
    'Name: windows-mcp\nVersion: invalid',
    'Name: windows-mcp',
    'Version: 0.9.0',
    'Name: windows-mcp\nVersion: 0.9.0\n continuation',
    'Name: windows-mcp\nVersion: 0.9.0\n \n'
  ]) {
    const result = await inspect(headers);
    assert.equal(result.entry, 'present');
    assert.equal(result.version, undefined, 'ambiguous metadata supplied a version');
    assert.equal(result.source, 'unknown');
  }
});

async function chromeDoctorFixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-chrome-doctor-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const install = join(root, '_npx', 'fixture');
  const name = 'chrome-devtools-mcp';
  const pkg = join(install, 'node_modules', name);
  const bin = join(pkg, 'out', 'chrome-devtools-mcp.js');
  const chrome = join(root, 'chrome.exe');
  const node = join(root, 'node.exe');
  const lock = join(install, 'package-lock.json');
  await mkdir(join(pkg, 'out'), { recursive: true });
  await Promise.all([
    writeFile(bin, 'throw new Error("diagnostic must never execute the configured program");'),
    writeFile(chrome, 'fixture'), writeFile(node, 'fixture'),
    writeFile(join(pkg, 'package.json'), JSON.stringify({ name, version: '1.14.0', bin: { [name]: 'out/chrome-devtools-mcp.js' } })),
    writeFile(lock, JSON.stringify({ packages: { ['node_modules/' + name]: { version: '1.14.0',
      resolved: 'https://registry.npmjs.org/chrome-devtools-mcp/-/chrome-devtools-mcp-1.14.0.tgz',
      integrity: 'sha512-' + Buffer.alloc(64).toString('base64') } } }))
  ]);
  const entry = (name, args, overrides = {}) => ({ name, enabled: true,
    transport: { type: 'stdio', command: node, args: [bin, '--no-usage-statistics', '--no-performance-crux', ...args], ...overrides } });
  const rows = [
    entry('chrome_dedicated', ['--browserUrl=http://127.0.0.1:9222']),
    entry('chrome_headless', ['--headless', '--isolated', '--executable-path', chrome],
      { env: { CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1' } })
  ];
  const inspect = (rows, overrides = {}) => inspectChrome('verified-codex-fixture', {
    chrome: [{ path: chrome, version: '158.0.8127.91' }], node, nodeVersion: '24.22.2', localAppData: root,
    run: async (file, args, options) => {
      assert.equal(file, 'verified-codex-fixture');
      assert.deepEqual(args, ['mcp', 'list', '--json']);
      assert.equal(options.timeout, 5000);
      return { stdout: JSON.stringify(rows) };
    }, ...overrides
  });
  return { rows, inspect, entry, root, bin, chrome, lock };
}

test('N03 doctor reuses matching configs, reports version evidence and leaves runtime untested', async t => {
  const { rows, inspect, entry, root, chrome } = await chromeDoctorFixture(t);
  const first = await inspect(rows);
  assert.deepEqual(await inspect(rows), first);
  assert.equal(first.inventory, 'ok');
  assert.equal(first.runtime, 'not-checked');
  assert.deepEqual(first.entries.map(x => [x.configuration, x.action, x.mode, x.entry, x.version, x.source, x.location, x.compatibility]), [
    ['configured-unverified', 'reuse', 'dedicated-attachment', 'present', '1.14.0', 'npm-lock-metadata', 'temporary-npm-cache', 'unknown-chrome'],
    ['configured-unverified', 'reuse', 'headless-isolated', 'present', '1.14.0', 'npm-lock-metadata', 'temporary-npm-cache', 'poc-version-combination']
  ]);
  await mkdir(join(root, 'dedicated-profile'));
  const explicit = entry('chrome_dedicated', ['--userDataDir=' + join(root, 'dedicated-profile'), '--executablePath=' + chrome]);
  assert.equal((await inspect([explicit])).entries[0].mode, 'dedicated-profile');
  assert.deepEqual((await inspect([])).entries.map(x => [x.configured, x.configuration, x.action]),
    [[false, 'missing', 'manual-preview'], [false, 'missing', 'manual-preview']]);
  assert.equal((await inspect(rows, { nodeVersion: '22.11.0' })).entries[1].compatibility, 'incompatible-node');
  assert.equal((await inspect(rows, { chrome: [{ path: chrome, version: '159.0.0.1' }] })).entries[1].compatibility, 'not-verified');
  for (const name of ['mcpServerStatus/list', 'mcpServer/tool/call', 'config/mcpServer/reload']) {
    assert.ok(!queryMethods.includes(name) && !callMethods.includes(name));
  }
});

test('N03 attachment diagnostics preserve inventory environment and skip disabled or unrequested checks', async t => {
  const { rows, inspect, entry, root } = await chromeDoctorFixture(t);
  const customPort = entry('chrome_dedicated', ['--browser-url=http://127.0.0.1:16321/']);
  assert.equal((await inspect([customPort])).entries[0].mode, 'dedicated-attachment');
  const env = { CODEX_HOME: root };
  for (const [row, checkAttachment, expected] of [[customPort, false, 'configured-unverified'],
    [{ ...rows[0], enabled: false }, true, 'disabled'],
    [entry('chrome_dedicated', ['--browser-url=http://127.0.0.1:16321/other']), true, 'conflict']]) {
    const result = await inspectOptionalMcp('verified-fixture', { checkAttachment, node: rows[0].transport.command, cwd: root, env,
      run: async (file, args, options) => {
        assert.equal(file, 'verified-fixture');
        assert.deepEqual(args, ['mcp', 'list', '--json']);
        assert.equal(options.cwd, root);
        assert.equal(options.env, env);
        return { stdout: JSON.stringify([row]) };
      } });
    assert.equal(result.browser.entries[0].configuration, expected);
    assert.deepEqual(result.browser.cdp, { state: 'not-checked' });
    assert.equal(result.browser.runtime, 'not-checked');
  }
  let hits = 0;
  const server = httpServer((req, res) => {
    hits++;
    assert.equal(req.url, '/json/version');
    res.end(JSON.stringify({ Browser: 'Chrome/158.0.8127.91', 'Protocol-Version': '1.3',
      webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/browser/fixture` }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const configured = entry('chrome_dedicated', [`--browser-url=http://127.0.0.1:${server.address().port}`]);
  const result = await inspectOptionalMcp('verified-fixture', { checkAttachment: true, node: rows[0].transport.command, cwd: root, env,
    run: async () => ({ stdout: JSON.stringify([configured]) }) });
  assert.deepEqual(result.browser.cdp, { state: process.platform === 'win32' ? 'responsive' : 'not-checked' });
  assert.equal(result.browser.runtime, 'not-checked');
  assert.equal(result.browser.entries[0].profile, 'unknown');
  assert.equal(hits, Number(process.platform === 'win32'));
});

test('N03 doctor preserves disabled and conflicting entries and omits private CLI fields', async t => {
  const { rows, inspect, entry, root, chrome } = await chromeDoctorFixture(t);
  const unrelated = { name: 'chrome_personal', transport: { command: 'private-personal-entry', env: { SECRET: 'private' } } };
  const disabled = { ...rows[0], enabled: false };
  const custom = entry('chrome_headless', ['--headless', '--isolated', '--executablePath', chrome, '--wsHeaders=private-argument'],
    { env: { SECRET: 'private-secret' }, command: join(root, 'private-executable.exe') });
  const result = await inspect([unrelated, disabled, custom]);
  assert.deepEqual(result.entries.map(x => [x.configuration, x.action]), [['disabled', 'preserve'], ['conflict', 'preserve']]);
  assert.doesNotMatch(JSON.stringify(result), /chrome_personal|private|SECRET/);
  const personal = join(root, 'Google', 'Chrome Beta', 'User Data');
  await mkdir(personal, { recursive: true });
  for (const items of [
    [rows[0], rows[0]], [{ ...rows[0], name: 'Chrome_Dedicated' }],
    [entry('chrome_dedicated', ['--autoConnect'])],
    [entry('chrome_dedicated', ['--browserUrl=https://outside.invalid'])],
    [entry('chrome_dedicated', ['--userDataDir=' + personal, '--executablePath=' + chrome])],
    [entry('chrome_dedicated', ['--browserUrl=http://127.0.0.1:9222'], { command: 'cmd.exe' })]
  ]) assert.equal((await inspect(items)).entries[0].configuration, 'conflict');
});

test('N03 R05 rejects Personal NTFS aliases and preserves profiles whose identity is unknown', {
  skip: process.platform !== 'win32'
}, async t => {
  const { inspect, entry, root, chrome } = await chromeDoctorFixture(t);
  const personal = join(root, 'Google', 'Chrome', 'User Data');
  const child = join(personal, 'Profile 1');
  const sibling = join(root, 'Google', 'Chrome', 'User Data - Dedicated');
  const redirected = join(root, 'redirected-personal-storage');
  const beta = join(root, 'Google', 'Chrome Beta');
  for (const directory of [child, sibling, redirected, beta]) await mkdir(directory, { recursive: true });
  const junctions = [];
  async function junction(alias, target) {
    await fs.symlink(target, alias, 'junction');
    junctions.push(alias);
  }
  const dedicated = async (profile, options) => (await inspect([
    entry('chrome_dedicated', ['--userDataDir=' + profile, '--executablePath=' + chrome])
  ], options)).entries[0];
  const profileAlias = join(root, 'profile-alias');
  const parentAlias = join(root, 'parent-alias');
  const missing = join(root, 'not-created');
  const dangling = join(root, 'dangling-profile');
  try {
    await junction(profileAlias, personal);
    await junction(parentAlias, join(root, 'Google', 'Chrome'));
    await junction(join(beta, 'User Data'), redirected);
    await junction(dangling, missing);
    assert.equal(await realpath(profileAlias), await realpath(personal));
    for (const profile of [personal, child, profileAlias, join(profileAlias, 'Profile 1'),
      join(parentAlias, 'user data'), redirected]) {
      const facts = await dedicated(profile);
      assert.deepEqual([facts.configuration, facts.action], ['conflict', 'preserve']);
    }
    assert.equal((await dedicated(sibling)).action, 'reuse');
    for (const facts of [await dedicated(missing), await dedicated(dangling),
      await dedicated(sibling, { localAppData: missing })]) {
      assert.deepEqual([facts.configuration, facts.profile, facts.action], ['unverified', 'unknown', 'preserve']);
    }
    // An unresolved conventional root makes disjointness unprovable.
    await junction(join(root, 'Chromium'), missing);
    const ambiguous = await dedicated(sibling);
    assert.deepEqual([ambiguous.profile, ambiguous.action], ['unknown', 'preserve']);
  } finally {
    // Unlink only the junctions owned by this test before fixture cleanup.
    for (const alias of junctions.reverse()) await fs.unlink(alias);
  }
  await access(child);
  await access(redirected);
});

test('N03 doctor classifies unavailable entry, unknown source and bounded inventory failures', async t => {
  const { rows, inspect, lock, bin, chrome } = await chromeDoctorFixture(t);
  await writeFile(lock, '{}');
  const unverifiable = await inspect(rows);
  assert.equal(unverifiable.entries[0].source, 'unknown');
  assert.equal(unverifiable.entries[0].compatibility, 'unknown-package-source');
  assert.equal(unverifiable.entries[0].action, 'preserve');
  await rm(chrome);
  assert.equal((await inspect(rows)).entries[1].compatibility, 'chrome-missing');
  await rm(bin);
  assert.equal((await inspect(rows)).entries[0].entry, 'missing');
  for (const [run, inventory] of [
    [async () => ({ stdout: '{not-json secret' }), 'invalid-output'],
    [async () => ({ stdout: 'null' }), 'invalid-output'],
    [async () => { throw new Error('private stderr'); }, 'failed'],
    [async () => { throw Object.assign(new Error('private output'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }); }, 'invalid-output'],
    [async () => { throw Object.assign(new Error('private timeout'), { killed: true }); }, 'timeout']
  ]) assert.deepEqual(await inspect(rows, { run }), { inventory, runtime: 'not-checked' });
});

async function launch(config, root) {
  const deployment = await requireDeployment();
  const data = process.platform === 'win32' ? root : join(root, '.local', 'share');
  const instance = await selectInstance(config, root, join(data, 'CodexBridge'));
  await mkdir(instance.dataRoot, { recursive: true, mode: 0o700 });
  const runId = 'd4304f34-cfd1-4998-aa62-3e4167717359';
  const run = join(instance.directory, 'runs', runId);
  await mkdir(run, { recursive: true, mode: 0o700 });
  const snapshot = { ...await startupSnapshot(instance, deployment, { prepareWorkspace: true }), runId };
  const file = join(run, 'snapshot.json');
  await writeFile(file, JSON.stringify(snapshot), { mode: 0o600 });
  const child = fork(entry, [], {
    env: { ...process.env, HOME: root, USERPROFILE: root, LOCALAPPDATA: root },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', bytes => { stdout += bytes; });
  child.stderr.on('data', bytes => { stderr += bytes; });
  const closed = once(child, 'close').then(([code]) => ({ code, stdout, stderr }));
  child.send({ file, root: instance.dataRoot, token, instanceId: instance.instanceId, runId, snapshotHash: digest(snapshot) });
  const stop = () => {
    if (child.connected) child.send('stop', () => {});
    return closed;
  };
  return { child, closed, stop, output: () => ({ stdout, stderr }) };
}

async function freePort() {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  return port;
}

function waitUntilReady({ child, closed, output }) {
  return new Promise((resolve, reject) => {
    child.stdout.on('data', () => { if (output().stdout.includes('ready at')) resolve(); });
    void closed.then(result => reject(new Error(result.stderr || 'Bridge exited before readiness')));
  });
}

test('native executable identity ignores incompatible pathname device metadata', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-native-identity-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'codex.exe');
  const contents = 'native identity fixture';
  await writeFile(file, contents);
  const stat = fs.stat;
  // Reproduce the older Windows API discrepancy even on a host whose path stat is correct.
  const pathnameStat = t.mock.method(fs, 'stat', async (...args) => {
    const info = await stat(...args);
    if (args[0] === file && args[1]?.bigint) info.dev = 0n;
    return info;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await executableDigest(file), createHash('sha256').update(contents).digest('hex'));
    assert.equal(pathnameStat.mock.callCount(), 0);
  } finally {
    pathnameStat.mock.restore();
    syncBuiltinESMExports();
  }
});

test('native executable identity rejects a different reopened file and closes both handles', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-native-identity-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'codex.exe'), replacement = join(root, 'replacement.exe');
  await writeFile(file, 'identical contents');
  await writeFile(replacement, 'identical contents');
  const open = fs.open, handles = [];
  const reopen = t.mock.method(fs, 'open', async (pathname, ...options) => {
    // Windows can refuse an actual rename while the first handle is open.
    const handle = await open(handles.length === 1 ? replacement : pathname, ...options);
    handles.push(handle);
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(executableDigest(file), { reason: 'native-identity-mismatch' });
    assert.deepEqual(handles.map(handle => handle.fd), [-1, -1]);
  } finally {
    reopen.mock.restore();
    syncBuiltinESMExports();
  }
});

test('native executable identity rejects changed bytes and a missing executable', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-native-identity-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'codex.exe'), replacement = join(root, 'replacement.exe');
  await writeFile(file, 'codex-cli 1.2.3 synthetic payload A');
  const pinned = { version: 'codex-cli 1.2.3', sha256: await executableDigest(file) };
  await writeFile(replacement, 'codex-cli 1.2.3 synthetic payload B');
  await rename(replacement, file);
  await assert.rejects(verifyNativeExecutable(file, pinned, { cwd: root }, true), { reason: 'native-identity-mismatch' });
  await rm(file);
  await assert.rejects(verifyNativeExecutable(file, pinned, { cwd: root }, true), { reason: 'native-identity-unavailable' });
});

const nativeExecutable = process.env.BRIDGE_TEST_CODEX_EXECUTABLE;
const nativeCases = [
  { sandbox: 'read-only' },
  { sandbox: 'danger-full-access', approvalsReviewer: 'auto_review', threadReleaseThreshold: 7 },
  { sandbox: 'workspace-write', networkAccess: false, approvalPolicy: 'never' },
  { sandbox: 'workspace-write', networkAccess: true, approvalPolicy: 'on-request', defaultModel: 'gpt-6.2-astra', defaultReasoningEffort: 'high' }
];
for (const { sandbox, networkAccess, approvalPolicy, approvalsReviewer, defaultModel, defaultReasoningEffort, threadReleaseThreshold } of nativeCases) {
  const description = networkAccess === undefined ? sandbox : `${sandbox} with network ${networkAccess ? 'on' : 'off'}`;
  test(`installed native executable checks ${description} without starting a model Turn`, { skip: !nativeExecutable, timeout: 90000 }, async t => {
    const root = await realpath(await mkdtemp(join(process.platform === 'win32' ? tmpdir() : homedir(), 'bridge-native-smoke-')));
    assert.equal((await resolveCodexExecutable()).toLowerCase(), (await resolveCodexExecutable(nativeExecutable)).toLowerCase());
    let bridge, client, ready = false;
    t.after(async () => {
      try {
        await client?.close();
        if (ready) {
          const stopped = await bridge.stop();
          assert.equal(stopped.code, 0);
          assert.match(stopped.stdout, /Codex Bridge stopped \(native shutdown confirmed\)/);
        } else if (bridge) {
          bridge.child.kill('SIGTERM');
          await bridge.closed;
        }
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 7, retryDelay: 100 });
      }
    });
    const native = await spawnAppServer({ executable: nativeExecutable, cwd: root });
    const nativeStopped = once(native.child, 'close');
    t.after(() => native.close());
    try {
      const initialized = await native.initialize(30000);
      assert.equal(typeof initialized.userAgent, 'string');
      const malformed = await native.request('thread/read', {}).promise;
      assert.equal(typeof malformed.error?.code, 'number');
      t.diagnostic(`Real ${process.platform} native initialization and RPC error code ${malformed.error.code}`);
    } finally {
      native.close();
      await nativeStopped;
    }

    const config = join(root, 'config.json');
    const port = await freePort();
    const data = process.platform === 'win32' ? root : join(root, '.local', 'share');
    const cwd = join(data, 'CodexBridge', 'workspace');
    if (sandbox !== 'read-only') await mkdir(cwd, { recursive: true, mode: 0o700 });
    const workspaceWrite = networkAccess === undefined ? undefined : { networkAccess };
    const tempArtifactsDir = sandbox === 'danger-full-access' ? join(root, 'temporary artifacts') : undefined;
    await writeFile(config, JSON.stringify({
      port, codexExecutable: nativeExecutable, ...(sandbox === 'read-only' ? {} : { sandbox, allowedRoots: [cwd] }),
      approvalPolicy, approvalsReviewer, workspaceWrite, defaultModel, defaultReasoningEffort, tempArtifactsDir, threadReleaseThreshold
    }));
    bridge = await launch(config, root);
    await waitUntilReady(bridge);
    ready = true;
    client = new Client({ name: 'bridge-native-smoke', version: '1.0.0' });
    const url = new URL(`http://127.0.0.1:${port}/mcp`);
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { 'x-codex-bridge-token': token } } }));
    const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
    const status = await call('codex_runtime_query', { method: 'bridge/status' });
    assert.equal(status.result.ready, true);
    assert.equal(status.result.userInput, true);
    assert.equal(status.result.rpcCapacity.threads.releaseThreshold, threadReleaseThreshold ?? 32);
    assert.equal(status.result.sandbox, sandbox);
    assert.equal(status.result.approvalPolicy, approvalPolicy ?? 'on-request');
    assert.equal(status.result.approvalsReviewer, approvalsReviewer ?? 'user');
    assert.equal(status.result.defaultModel, defaultModel ?? null);
    assert.equal(status.result.defaultReasoningEffort, defaultReasoningEffort ?? 'high');
    assert.equal(status.result.tempArtifactsDir, tempArtifactsDir ?? null);
    assert.deepEqual(status.result.workspaceWrite, workspaceWrite);
    t.diagnostic(status.result.version);
    const expectedEpoch = status.epoch;
    if (sandbox === 'read-only') {
      assert.ok(status.result.methods.includes('collaborationMode/list'));
      assert.equal(status.result.methods.includes('thread/settings/update'), false);
      const presets = await call('codex_runtime_query', { method: 'collaborationMode/list', expectedEpoch });
      assert.equal(presets.state, 'ok', JSON.stringify(presets.error ?? {}));
      for (const mode of ['plan', 'default']) assert.ok(presets.result.data.some(preset => preset.mode === mode));
      assert.ok(presets.result.data.every(preset =>
        Object.keys(preset).every(key => ['name', 'mode', 'model', 'reasoning_effort'].includes(key))));
      t.diagnostic('Real native collaboration presets returned through the installed Bridge protocol');
    }
    const loaded = await call('codex_thread_query', { method: 'thread/loaded/list', expectedEpoch });
    assert.equal(loaded.state, 'ok', JSON.stringify(loaded));
    assert.deepEqual(loaded.result.data, []);
    const rejected = await client.callTool({ name: 'codex_runtime_query', arguments: { method: 'fs/readFile', expectedEpoch } });
    assert.equal(rejected.isError, true);
    assert.equal(rejected.structuredContent, undefined);
    const forbidden = await call('codex_thread_lifecycle', { method: 'thread/start', expectedEpoch, requestKey: 'outside-workspace', params: { cwd: root } });
    assert.equal(forbidden.state, 'error');
    assert.equal(Object.hasOwn(forbidden, 'artifactDirectory'), false);
    const started = await call('codex_thread_lifecycle', { method: 'thread/start', expectedEpoch, requestKey: 'native-smoke', params: { cwd } });
    if (started.state !== 'ok') {
      const probe = await spawnAppServer({ executable: nativeExecutable, cwd });
      const stopped = once(probe.child, 'close');
      try {
        await probe.initialize(15000);
        const nativeStart = await probe.request('thread/start', {
          cwd, ephemeral: false, sandbox, approvalPolicy: approvalPolicy ?? 'on-request', approvalsReviewer: approvalsReviewer ?? 'user',
          model: defaultModel, config: workspaceWrite ? { 'sandbox_workspace_write.network_access': networkAccess,
            model_reasoning_effort: defaultReasoningEffort } : undefined
        }).promise;
        const { result, error } = nativeStart;
        t.diagnostic(JSON.stringify({ error, threadCwd: result?.thread?.cwd, status: result?.thread?.status,
          cwd: result?.cwd, sandbox: result?.sandbox, approvalPolicy: result?.approvalPolicy,
          approvalsReviewer: result?.approvalsReviewer, model: result?.model, reasoningEffort: result?.reasoningEffort }));
      } finally {
        probe.close();
        await stopped;
      }
    }
    assert.equal(started.state, 'ok', JSON.stringify(started));
    const sandboxType = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' }[sandbox];
    assert.equal(started.result.sandbox.type, sandboxType);
    assert.equal(started.result.approvalPolicy, approvalPolicy ?? 'on-request');
    assert.equal(started.result.approvalsReviewer, approvalsReviewer ?? 'user');
    if (workspaceWrite) assert.equal(started.result.sandbox.networkAccess, networkAccess);
    if (defaultModel) assert.equal(started.result.model, defaultModel);
    if (defaultReasoningEffort) assert.equal(started.result.reasoningEffort, defaultReasoningEffort);
    const threadId = started.result.thread.id;
    assert.equal(typeof threadId, 'string');
    if (sandbox === 'read-only') {
      const progress = await call('codex_progress_card', { epoch: expectedEpoch, threadId, turnId: 'fixture-nonexistent-turn' });
      assert.ok(['unavailable', 'unverified'].includes(progress.state));
      if (progress.state === 'unavailable') assert.equal(Object.hasOwn(progress, 'scope'), false);
      else assert.equal(progress.status, 'unknown');
      t.diagnostic('Real native Thread with no matching Turn did not verify the progress card');
    }
    const read = await call('codex_thread_query', { method: 'thread/read', expectedEpoch, params: { threadId, includeTurns: false } });
    assert.equal(read.state, 'ok', JSON.stringify(read));
    assert.equal(read.result.thread.id, threadId);
    if (tempArtifactsDir) {
      const hash = createHash('sha256').update(threadId).digest('hex').slice(0, 24);
      assert.equal(started.artifactDirectory, join(tempArtifactsDir, `thread-${hash}`));
      assert.equal(read.artifactDirectory, started.artifactDirectory);
      await assert.rejects(access(tempArtifactsDir), { code: 'ENOENT' });
    } else {
      assert.equal(Object.hasOwn(started, 'artifactDirectory'), false);
      assert.equal(Object.hasOwn(read, 'artifactDirectory'), false);
    }
    assert.equal(Object.hasOwn(started.result, 'artifactDirectory'), false);
    assert.equal(Object.hasOwn(read.result, 'artifactDirectory'), false);
    const after = await call('codex_thread_query', { method: 'thread/loaded/list', expectedEpoch });
    assert.equal(after.state, 'ok', JSON.stringify(after));
    assert.ok(after.result.data.includes(threadId));
  });
}
