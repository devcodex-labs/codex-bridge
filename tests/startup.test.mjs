import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs, { access, mkdir, mkdtemp, readFile, realpath, rename, writeFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createServer } from 'node:net';
import { spawnAppServer } from '../src/app-server.mjs';
import { executableDigest, resolveCodexExecutable, verifyNativeExecutable } from '../src/codex-executable.mjs';
import { inspectChrome, inspectOptionalMcp } from '../scripts/chrome-doctor.mjs';
import { editConfig } from '../scripts/start.mjs';
import { callMethods, queryMethods } from '../src/boundary.mjs';
import { loadStartupConfig, windowConfirmation } from '../src/index.mjs';
import { createPackageManifest, packageFiles, packageManifestName, readDeployment } from '../src/deployment.mjs';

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
    sandbox: 'danger-full-access',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'auto_review',
    defaultModel: 'gpt-6.2-sol',
    defaultReasoningEffort: 'high',
    tempArtifactsDir: 'C:/CodexBridge/temp-artifacts'
  });
  const { config } = await loadStartupConfig(fileURLToPath(exampleURL));
  assert.equal(config.sandbox, 'danger-full-access');
  assert.equal(config.codexExecutable, undefined);
});

test('N02 Windows config uses only the user default or an explicit caller-relative path', {
  skip: process.platform !== 'win32'
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex-bridge-n02-'));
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
  await assert.rejects(loadStartupConfig('C:relative.json', caller), /caller-relative/);
  await writeFile(defaultFile, '{');
  await assert.rejects(loadStartupConfig(undefined, caller), /Cannot read/);
  await writeFile(defaultFile, '{"tempArtifactsDir":"relative"}');
  await assert.rejects(loadStartupConfig(undefined, caller), /tempArtifactsDir/);
  await writeFile(legacy, '{"port":18767}');
  assert.notEqual((await loadStartupConfig(legacy, other)).instanceId, relative.instanceId);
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
  git('add', 'scripts/local-approval.ps1');
  git('commit', '-qm', 'Isolated approval fixture');
  await writeFile(file, 'exit 1\r\n');
  assert.equal((await readDeployment(root)).approvalHelper, Buffer.from(source).toString('base64'));
  await writeFile(file, 'exit 0\n');
  assert.equal((await readDeployment(root)).approvalHelper, undefined);
});

test('N02-R01 explicit CLI config values can start with dashes', {
  skip: process.platform !== 'win32'
}, async t => {
  // The runner may expose TEMP through a Windows 8.3 alias.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-n02-cli-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const caller = join(root, 'caller');
  const install = join(root, 'install');
  await Promise.all([caller, join(install, 'scripts'), join(install, 'src')].map(directory =>
    mkdir(directory, { recursive: true })));
  for (const file of ['package.json', 'scripts/cli.mjs', 'scripts/start.mjs', 'src/index.mjs', 'src/deployment.mjs', 'src/boundary.mjs']) {
    await fs.copyFile(new URL('../' + file, import.meta.url), join(install, file));
  }
  // Exercise the real wrapper, PowerShell binding and Node projection. Exit after
  // configuration selection, before doctor contacts even a synthetic endpoint.
  const launcher = await readFile(new URL('../scripts/start-windows.ps1', import.meta.url), 'utf8');
  const anchor = '$config = Get-LauncherConfig $node $project $configArguments';
  assert.ok(launcher.includes(anchor));
  await writeFile(join(install, 'scripts', 'start-windows.ps1'),
    launcher.replace(anchor, anchor + '\nif ($Configure -and $config.port -eq 18985) { exit 37 }\n' +
      '[pscustomobject]@{ port = $config.port; installed = [bool]$Installed; configure = [bool]$Configure; ' +
      'doctor = [bool]$Doctor; lifecycle = $Lifecycle; autostart = $Autostart; node = $NodeExecutable; path = $config.configPath; instanceId = $config.instanceId } | ConvertTo-Json -Compress\nexit 0'));
  const unusual = join(caller, '--workspace.json');
  await writeFile(unusual, '{"port":18983}');
  await writeFile(join(caller, 'regular.json'), '{"port":18984}');
  await writeFile(join(caller, 'with spaces.json'), '{"port":18986}');
  await writeFile(join(caller, 'forward-exit.json'), '{"port":18985}');
  const options = {
    cwd: caller, encoding: 'utf8', timeout: 15000, windowsHide: true,
    env: { ...process.env, LOCALAPPDATA: join(root, 'data'), CODEX_BRIDGE_TOKEN: token,
      CODEX_BRIDGE_EXPECT_INSTANCE: 'fixture-stop-before-startup' }
  };
  const node = (...args) => spawnSync(process.execPath, [entry, ...args], options);
  const windows = (...args) => spawnSync(process.execPath, [
    join(install, 'scripts', 'start.mjs'), '--doctor', ...args
  ], options);
  const installed = (...args) => spawnSync(process.execPath, [join(install, 'scripts', 'cli.mjs'), ...args], options);
  const cases = [
    ['--workspace.json', 18983], ['.\\--workspace.json', 18983],
    ['regular.json', 18984], [unusual, 18983]
  ];
  for (const [file, port] of cases) {
    const probe = node('--launcher-config', file);
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(JSON.parse(probe.stdout).port, port);
    const wrapper = windows('--config', file);
    assert.equal(wrapper.status, 0, wrapper.stderr);
    assert.equal(JSON.parse(wrapper.stdout).port, port, wrapper.stdout);
    const packaged = installed('doctor', '--config', file);
    assert.equal(packaged.status, 0, packaged.stderr);
    const projection = JSON.parse(packaged.stdout);
    assert.equal(projection.port, port);
    assert.equal(projection.installed, true);
    assert.equal(projection.doctor, true);
  }
  const direct = node('--', '--workspace.json');
  assert.equal(direct.status, 1);
  assert.match(direct.stderr, /configuration changed before startup/);
  for (const args of [['--workspace.json'], ['--'], ['--web-approvals'], ['regular.json', 'extra']]) {
    const result = node(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
  }
  for (const args of [['--unknown'], ['--config'], ['--config', '--doctor'],
    ['--config', 'regular.json', '--config', 'regular.json'], ['--config', 'regular.json', 'extra']]) {
    const result = windows(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Usage: npm run start, npm run start:configure, or npm run doctor/);
  }
  for (const result of [node('--launcher-config', '--missing.json'), windows('--config', '--missing.json')]) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Cannot read the local Bridge JSON configuration/);
  }
  const plainStart = installed('start', '--config', '--workspace.json');
  assert.equal(plainStart.status, 0, plainStart.stderr);
  const started = JSON.parse(plainStart.stdout);
  assert.equal(started.port, 18983);
  assert.equal(started.path, unusual);
  assert.equal(started.installed, true);
  assert.equal(started.configure, false);
  assert.equal(started.doctor, false);
  assert.equal(started.lifecycle, 'start');
  const foreground = installed('start', '--foreground', '--config', 'with spaces.json');
  assert.equal(foreground.status, 0, foreground.stderr);
  assert.equal(JSON.parse(foreground.stdout).lifecycle, '');
  for (const command of ['stop', 'restart', 'status', 'logs']) {
    const result = installed(command, '--config', '--workspace.json');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).lifecycle, command);
    assert.equal(installed(command, '--foreground').status, 1);
  }
  for (const action of ['enable', 'disable', 'status']) {
    const packaged = installed('autostart', action, '--config', 'with spaces.json');
    const source = spawnSync(process.execPath, [join(install, 'scripts', 'start.mjs'), '--autostart', action, '--config', 'with spaces.json'], options);
    assert.equal(packaged.status, 0, packaged.stderr);
    assert.equal(source.status, 0, source.stderr);
    const result = JSON.parse(packaged.stdout);
    assert.equal(result.autostart, action);
    assert.equal(result.lifecycle, '');
    assert.equal(result.path, join(caller, 'with spaces.json'));
    assert.equal(result.node, process.execPath);
    assert.deepEqual(JSON.parse(source.stdout), { ...result, installed: false });
  }
  for (const options of [[], ['unknown'], ['status', 'extra'], ['enable', '--config']]) {
    assert.equal(installed('autostart', ...options).status, 1);
  }
  for (const [file, port] of [...cases, ['with spaces.json', 18986]]) {
    const original = installed('start', '--configure', '--config', file);
    const alias = installed('configure', '--config', file);
    assert.equal(original.status, 0, original.stderr);
    assert.equal(alias.status, 0, alias.stderr);
    const projection = JSON.parse(alias.stdout);
    assert.deepEqual(projection, JSON.parse(original.stdout));
    assert.equal(projection.port, port);
    assert.equal(projection.path, resolve(caller, file));
    assert.equal(projection.installed, true);
    assert.equal(projection.configure, true);
    assert.equal(projection.doctor, false);
    assert.match(projection.instanceId, /^[a-f0-9]{64}$/);
  }
  const help = installed('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^Usage: codex-bridge .*\| configure \| doctor\]/);
  assert.doesNotMatch(help.stdout, /npm run/);
  for (const command of [['start'], ['doctor'], ['configure'], ['start', '--configure']]) {
    for (const args of [['--config'], ['--unknown'], ['--config', 'regular.json', '--config', 'regular.json'],
      ['--config', 'regular.json', 'extra']]) {
      const result = installed(...command, ...args);
      assert.equal(result.status, 1);
      assert.equal(result.stderr, help.stdout, [...command, ...args].join(' '));
    }
  }
  for (const args of [['start', '--doctor'], ['doctor', '--configure'], ['configure', '--configure'],
    ['configure', '--config', '--configure'], ['start', '--configure', '--configure']]) {
    const result = installed(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, help.stdout, args.join(' '));
  }
  assert.equal(installed('start', '--configure', '--config', 'forward-exit.json').status, 37);
  assert.equal(installed('configure', '--config', 'forward-exit.json').status, 37);
});

test('managed Bridge rejects an unbound local approval helper before starting', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-bridge-no-tty-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config.json');
  await writeFile(config, '{}');
  const result = spawnSync(process.execPath, [entry, config], {
    cwd: root, encoding: 'utf8', timeout: 10000, windowsHide: true,
    env: { ...process.env, LOCALAPPDATA: root, XDG_DATA_HOME: root, HOME: root, USERPROFILE: root,
      CODEX_BRIDGE_EXPECT_INSTANCE: '', CODEX_BRIDGE_TOKEN: token, CODEX_BRIDGE_LOCAL_APPROVAL_PWSH: 'pwsh.exe' }
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Invalid local Windows approval helper/);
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

test('N01 package CLI help, version and unknown command work without user configuration', async () => {
  const cli = fileURLToPath(new URL('../scripts/cli.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', cwd: tmpdir(), windowsHide: true });
  const help = run('--help');
  assert.equal(help.status, 0, help.stderr);
  const noArgs = run();
  assert.equal(noArgs.status, 0, noArgs.stderr);
  assert.match(help.stdout, /^Usage: codex-bridge/);
  assert.match(help.stdout, /codex-bridge config edit \[--config <path>\]/);
  assert.match(help.stdout, /configure is equivalent to start --configure and may start Bridge and Tunnel/);
  assert.equal(noArgs.stdout, help.stdout);
  const version = run('--version');
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), JSON.parse(await readFile(new URL('../package.json', import.meta.url))).version);
  for (const args of [['--version', 'extra'], ['--help', 'extra'], ['invalid']]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, help.stdout);
    assert.doesNotMatch(result.stderr, /npm run/);
  }
  const badEdit = run('config', 'edit', '--config');
  assert.equal(badEdit.status, 1);
  assert.match(badEdit.stderr, process.platform === 'win32' ? /Usage: codex-bridge config edit/ : /only available on Windows/);
});

test('config edit creates a Windows template once and opens existing files without replacing them', {
  skip: process.platform !== 'win32'
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-config-edit-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const warnings = [];
  const launches = [];
  const spawnEditor = (...args) => {
    launches.push(args);
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  const systemRoot = join(root, 'Windows');
  const notepad = join(systemRoot, 'System32', 'notepad.exe');
  await mkdir(join(systemRoot, 'System32'), { recursive: true });
  await writeFile(notepad, 'synthetic system executable');
  await writeFile(join(root, 'notepad.exe'), 'synthetic caller executable');
  const options = { dataRoot: join(root, 'user data', 'CodexBridge'), systemRoot, cwd: root, spawnEditor, warn: text => warnings.push(text) };
  for (const invalidRoot of ['', 'relative-windows', join(root, 'missing Notepad')]) {
    await assert.rejects(editConfig([], { ...options, systemRoot: invalidRoot }), /Could not locate Notepad.*SystemRoot/);
    assert.equal(launches.length, 0);
  }
  const file = join(options.dataRoot, 'config.json');
  let busyStats = 0;
  const concurrent = { ...options, statConfig: async file => {
    if (busyStats < 2) {
      busyStats++;
      throw Object.assign(new Error('synthetic Windows sharing violation'), { code: 'EBUSY' });
    }
    return fs.stat(file);
  } };
  await Promise.all([editConfig([], concurrent), editConfig([], concurrent)]);
  assert.equal(busyStats, 2);
  assert.deepEqual(await readFile(file), await readFile(new URL('../config.example.json', import.meta.url)));
  assert.equal(warnings.filter(warning => warning.includes('Created an advanced configuration template')).length, 1);
  assert.match(warnings.join('\n'), /allowedRoots.*existing absolute.*danger-full-access.*file and network/);
  const notepadOptions = { shell: false, detached: true, stdio: 'ignore' };
  const expectedLaunch = [notepad, [await realpath(file)], notepadOptions];
  assert.deepEqual(launches, [expectedLaunch, expectedLaunch]);

  const personal = '{"defaultReasoningEffort":"xhigh"}\n';
  await writeFile(file, personal);
  warnings.length = 0;
  await editConfig([], options);
  assert.equal(await readFile(file, 'utf8'), personal);
  assert.deepEqual(warnings, []);
  assert.deepEqual(launches.at(-1), expectedLaunch);

  const custom = join('custom dir', 'with spaces & punctuation.json');
  const customFile = join(root, custom);
  await editConfig(['--config', custom], options);
  assert.deepEqual(await readFile(customFile), await readFile(new URL('../config.example.json', import.meta.url)));
  assert.deepEqual(launches.at(-1), [notepad, [await realpath(customFile)], notepadOptions]);

  await writeFile(customFile, '{bad json');
  warnings.length = 0;
  await editConfig(['--config', customFile], options);
  assert.deepEqual(warnings, ['The Bridge configuration contains invalid JSON. You can fix it in Notepad.']);
  assert.equal(await readFile(customFile, 'utf8'), '{bad json');
  assert.deepEqual(launches.at(-1), [notepad, [await realpath(customFile)], notepadOptions]);

  for (const args of [['--config'], ['--config', ''], ['--config', ' '], ['--config', '--help'], ['--unknown', file],
    ['--config', file, 'extra']]) {
    await assert.rejects(editConfig(args, options), /Usage: codex-bridge config edit/);
  }
  for (const argument of ['C:relative.json', '/rooted.json', '//./pipe/editor', 'config.json:stream', 'NUL.json', 'invalid\0.json']) {
    await assert.rejects(editConfig(['--config', argument], options), /Invalid configuration path/);
  }
  await assert.rejects(editConfig(['--config', 'tunnel.local.json'], options), /Credential files cannot be opened/);
  assert.equal(launches.length, 5);

  const failedEditor = () => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('error', new Error('fixture spawn failure')));
    return child;
  };
  await assert.rejects(editConfig([], { ...options, spawnEditor: failedEditor }), /Could not start Notepad/);
  assert.equal(await readFile(file, 'utf8'), personal);
});

test('config edit rejects NTFS credential hard links and unverifiable link counts', {
  skip: process.platform !== 'win32'
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-config-links-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = join(root, 'Windows');
  await mkdir(join(systemRoot, 'System32'), { recursive: true });
  await writeFile(join(systemRoot, 'System32', 'notepad.exe'), 'synthetic executable');
  let launches = 0;
  const options = { systemRoot, cwd: root, spawnEditor: () => { launches++; assert.fail('opened protected file'); },
    warn: () => assert.fail('read protected fixture contents') };
  for (const [name, alias] of [['tunnel.local.json', 'tunnel-alias.json'], ['bridge-token', 'token-alias.json']]) {
    await writeFile(join(root, name), 'synthetic non-JSON credential');
    await fs.link(join(root, name), join(root, alias));
    assert.equal((await fs.stat(join(root, alias))).nlink, 2);
    await assert.rejects(editConfig(['--config', name], options), /Credential files cannot be opened/);
    await assert.rejects(editConfig(['--config', alias], options), /exactly one hard link/);
  }
  await writeFile(join(root, 'ordinary.json'), '{}');
  await assert.rejects(editConfig(['--config', 'ordinary.json'], {
    ...options, statConfig: async () => ({ isFile: () => true })
  }), /exactly one hard link/);
  let checks = 0;
  await assert.rejects(editConfig(['--config', 'ordinary.json'], {
    ...options, statConfig: async () => ({ isFile: () => true, nlink: ++checks === 1 ? 1 : undefined })
  }), /exactly one hard link/);
  assert.equal(checks, 2);
  assert.equal(launches, 0);
});

test('config edit rejects a relative LOCALAPPDATA for the default and preserves explicit local paths', {
  skip: process.platform !== 'win32'
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-config-root-')));
  const previous = process.env.LOCALAPPDATA;
  t.after(async () => {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
    await rm(root, { recursive: true, force: true });
  });
  const systemRoot = join(root, 'Windows');
  const notepad = join(systemRoot, 'System32', 'notepad.exe');
  await mkdir(join(systemRoot, 'System32'), { recursive: true });
  await writeFile(notepad, 'synthetic executable');
  const launches = [];
  const options = { systemRoot, cwd: root, warn: () => {}, spawnEditor: (command, args) => {
    launches.push([command, args]);
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit('spawn'));
    return child;
  } };
  process.env.LOCALAPPDATA = 'relative-local';
  await assert.rejects(editConfig([], options), /Invalid local Bridge data directory/);
  await assert.rejects(access(join(root, 'relative-local')), { code: 'ENOENT' });
  await assert.rejects(access(join(root, 'CodexBridge')), { code: 'ENOENT' });
  assert.deepEqual(launches, []);
  await editConfig(['--config', 'explicit.json'], options);
  process.env.LOCALAPPDATA = join(root, 'absolute-local');
  await editConfig([], options);
  assert.deepEqual(launches, [
    [notepad, [await realpath(join(root, 'explicit.json'))]],
    [notepad, [await realpath(join(process.env.LOCALAPPDATA, 'CodexBridge/config.json'))]]
  ]);
});

test('config edit declines on non-Windows before spawning an editor', async () => {
  await assert.rejects(editConfig([], {
    platform: 'linux',
    spawnEditor: () => assert.fail('config edit started an editor on a non-Windows system')
  }), /only available on Windows/);
});

test('N01 staged package identity checks files and resolved dependency versions without Git', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'codex-bridge-n01-'));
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
      const refused = spawnSync(process.execPath, [join(stage, 'src', 'index.mjs'), '--installed', config], {
        encoding: 'utf8', windowsHide: true, timeout: 10000, cwd: fixture,
        env: { ...process.env, LOCALAPPDATA: fixture, CODEX_BRIDGE_TOKEN: token, CODEX_BRIDGE_EXPECT_INSTANCE: '' }
      });
      assert.equal(refused.status, 1, refused.stderr);
      assert.match(refused.stderr, /Could not verify the installed Bridge package/);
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
  const fixture = await mkdtemp(join(tmpdir(), 'codex-bridge-n01-start-'));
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
  assert.match(result.stderr, /Reinstall the approved package with npm/);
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

function launch(config, overrides = {}, options = [], controlledStop = false) {
  // Windows ChildProcess.kill cannot deliver a catchable SIGTERM to this fixture CLI.
  const signalFixture = controlledStop ? ['--import', 'data:text/javascript,' + encodeURIComponent(
    "process.once('message', message => { if (message === 'fixture-stop') { process.disconnect(); process.emit('SIGTERM'); } });"
  )] : [];
  const child = spawn(process.execPath, [...signalFixture, entry, ...options, config], {
    env: { ...process.env, CODEX_BRIDGE_TOKEN: token, ...overrides },
    stdio: ['ignore', 'pipe', 'pipe', ...(controlledStop ? ['ipc'] : [])], windowsHide: true
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', bytes => { stdout += bytes; });
  child.stderr.on('data', bytes => { stderr += bytes; });
  const closed = once(child, 'close').then(([code]) => ({ code, stdout, stderr }));
  const stop = () => {
    if (child.connected) child.send('fixture-stop', () => {});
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

test('legacy web approval flag is rejected before loading explicit local policies', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-startup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config.json');
  for (const policy of [
    { approvalPolicy: 'never', approvalsReviewer: 'user' },
    { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' }
  ]) {
    const bytes = JSON.stringify(policy);
    await writeFile(config, bytes);
    const rejected = await launch(config, {}, ['--web-approvals']).closed;
    assert.equal(rejected.code, 1);
    assert.match(rejected.stderr, /--web-approvals is no longer supported/);
    assert.equal(rejected.stdout, '');
    assert.equal(await readFile(config, 'utf8'), bytes);
  }
});

test('CLI rejects invalid host, missing token and non-native executable before listening', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-startup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config.json');
  const base = { allowedRoots: [root], codexExecutable: join(root, 'absent.exe') };
  await writeFile(config, JSON.stringify({ ...base, host: '0.0.0.0' }));
  const host = await launch(config).closed;
  assert.equal(host.code, 1);
  assert.match(host.stderr, /IPv4 loopback/);
  const missingToken = await launch(config, { CODEX_BRIDGE_TOKEN: '' }).closed;
  assert.equal(missingToken.code, 1);
  assert.match(missingToken.stderr, /Set CODEX_BRIDGE_TOKEN/);
  await writeFile(config, JSON.stringify(base));
  const executable = await launch(config).closed;
  assert.equal(executable.code, 1);
  assert.match(executable.stderr, /must resolve to the native executable/);
  assert.equal(executable.stdout, '');
  assert.doesNotMatch(executable.stderr, new RegExp(token));
  await writeFile(config, JSON.stringify({ sandbox: 'workspace-write' }));
  const writeScope = await launch(config).closed;
  assert.equal(writeScope.code, 1);
  assert.match(writeScope.stderr, /explicit authorized project directories for workspace-write/);
  await writeFile(config, JSON.stringify({ sandbox: 'danger-full-access' }));
  const fullAccessScope = await launch(config).closed;
  assert.equal(fullAccessScope.code, 1);
  assert.match(fullAccessScope.stderr, /explicit authorized project directories for danger-full-access/);

  const invalidOptions = [
    [{ approvalPolicy: 'always' }, /Invalid local approvalPolicy/],
    [{ approvalsReviewer: 'autoReview' }, /Invalid local approvalsReviewer/],
    [{ approvalsReviewer: 'auto_review', approvalPolicy: 'never' }, /auto_review requires approvalPolicy on-request/],
    [{ defaultModel: 'contains whitespace' }, /Invalid local defaultModel/],
    [{ defaultReasoningEffort: 'very high' }, /Invalid local defaultReasoningEffort/],
    [{ tempArtifactsDir: 'relative/path' }, /Invalid local tempArtifactsDir/],
    [{ tempArtifactsDir: null }, /Invalid local tempArtifactsDir/],
    [{ tempArtifactsDir: join(root, 'line\nbreak') }, /Invalid local tempArtifactsDir/],
    [{ sandbox: 'danger-full-access', workspaceWrite: { networkAccess: true } }, /workspaceWrite; requires/],
    [{ sandbox: 'workspace-write', workspaceWrite: { networkAccess: 'true' } }, /workspaceWrite\.networkAccess/],
    [{ sandbox: 'workspace-write', workspaceWrite: { writableRoots: [] } }, /Invalid local workspaceWrite fields/]
  ];
  for (const [options, message] of invalidOptions) {
    await writeFile(config, JSON.stringify({ ...base, ...options }));
    const result = await launch(config).closed;
    assert.equal(result.code, 1);
    assert.match(result.stderr, message);
  }
});

// Real CLI/SDK HTTP and OS pipes, with an App Server fixture executable.
test('CLI owns one child across multiple MCP exchanges and shuts down only that child', { skip: process.platform === 'win32', timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-startup-'));
  const config = join(root, 'config.json');
  const executable = join(root, 'codex');
  const port = await freePort();
  const tempArtifactsDir = join(root, 'temporary artifacts');
  await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 1.2.3'); process.exit(0); }
if (args[1] === 'generate-json-schema') {
  if (args.includes('--help')) { console.log('  --out <DIR>'); process.exit(0); }
  if (args.includes('--experimental')) process.exit(2);
  const root = args[3];
  const object = { type: 'object' };
  fs.mkdirSync(path.join(root, 'v2'));
  fs.mkdirSync(path.join(root, 'v1'));
  function put(name, data) { fs.writeFileSync(path.join(root, name), JSON.stringify(data)); }
  put('ClientRequest.json', { oneOf: [
    { properties: { method: { const: 'thread/read' }, params: { type: 'object', properties: {
      threadId: { type: 'string' }, includeTurns: { type: 'boolean' }
    } } } },
    { properties: { method: { const: 'thread/start' }, params: { type: 'object', properties: {
      config: { type: 'object', properties: { model_reasoning_effort: { type: 'string' } } }
    } } } }
  ] });
  put('ServerRequest.json', { oneOf: [] });
  put('ServerNotification.json', { oneOf: [] });
  put('v1/InitializeResponse.json', { type: 'object', required: ['userAgent'], properties: { userAgent: { type: 'string' } } });
  put('v2/ThreadReadResponse.json', object);
  put('v2/ThreadStartResponse.json', object);
  process.exit(0);
}
fs.appendFileSync(path.join(process.cwd(), 'fixture-starts'), process.pid + '\\n');
if (process.env.CODEX_BRIDGE_TOKEN) process.exit(3);
const reader = require('node:readline').createInterface({ input: process.stdin });
reader.on('line', line => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    if (message.params.capabilities.experimentalApi !== false) process.exit(4);
    console.log(JSON.stringify({ id: message.id, result: { userAgent: 'fixture' } }));
  }
});
`, { mode: 0o700 });
  await writeFile(config, JSON.stringify({ port, tempArtifactsDir }));
  const { child, closed, output } = launch(config, { HOME: root, PATH: root + delimiter + process.env.PATH });
  t.after(async () => {
    child.kill('SIGTERM');
    await closed;
    await rm(root, { recursive: true, force: true });
  });
  await waitUntilReady({ child, closed, output });
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const probe = await fetch(url, {
    method: 'POST',
    headers: { 'x-codex-bridge-token': token, 'mcp-protocol-version': '2025-06-18',
      accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'codex_query', arguments: { method: 'bridge/status' } } })
  });
  assert.equal((await probe.json()).result.structuredContent.result.ready, true);
  const clients = [];
  t.after(() => Promise.all(clients.map(client => client.close())));
  const epochs = [];
  for (let i = 0; i < 2; i++) {
    const client = new Client({ name: 'startup-test', version: '1.0.0' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { 'x-codex-bridge-token': token } } }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(),
      ['codex_call', 'codex_progress_card', 'codex_progress_read', 'codex_query', 'codex_receive', 'codex_respond']);
    const r = await client.callTool({ name: 'codex_query', arguments: { method: 'bridge/status' } });
    assert.equal(r.structuredContent.result.ready, true);
    assert.equal(r.structuredContent.result.version, 'codex-cli 1.2.3');
    assert.equal(r.structuredContent.result.approvalPolicy, 'on-request');
    assert.equal(r.structuredContent.result.approvalsReviewer, 'user');
    assert.equal(r.structuredContent.result.tempArtifactsDir, tempArtifactsDir);
    assert.equal(r.structuredContent.result.defaultReasoningEffort, 'high');
    assert.equal(r.structuredContent.result.methods.includes('collaborationMode/list'), false);
    epochs.push(r.structuredContent.epoch);
    await client.close();
  }
  assert.equal(epochs[0], epochs[1]);
  const starts = (await readFile(join(root, '.local', 'share', 'CodexBridge', 'workspace', 'fixture-starts'), 'utf8')).trim().split('\n');
  assert.equal(starts.length, 1);
  assert.doesNotThrow(() => process.kill(Number(starts[0]), 0));
  child.kill('SIGTERM');
  const stopped = await closed;
  assert.equal(stopped.code, 0);
  assert.match(stopped.stdout, /Codex Bridge stopped \(native shutdown confirmed\)/);
  assert.throws(() => process.kill(Number(starts[0]), 0), { code: 'ESRCH' });

  await writeFile(config, JSON.stringify({ port, approvalsReviewer: 'auto_review' }));
  const unsupported = await launch(config, { HOME: root, PATH: root + delimiter + process.env.PATH }).closed;
  assert.equal(unsupported.code, 1);
  assert.match(unsupported.stderr, /Installed protocol does not support approvalsReviewer auto_review/);
});

const nativeExecutable = process.env.BRIDGE_TEST_CODEX_EXECUTABLE;
const nativeCases = [
  { sandbox: 'read-only' },
  { sandbox: 'danger-full-access', approvalsReviewer: 'auto_review' },
  { sandbox: 'workspace-write', networkAccess: false, approvalPolicy: 'never' },
  { sandbox: 'workspace-write', networkAccess: true, approvalPolicy: 'on-request', defaultModel: 'gpt-6.2-astra', defaultReasoningEffort: 'high' }
];
for (const { sandbox, networkAccess, approvalPolicy, approvalsReviewer, defaultModel, defaultReasoningEffort } of nativeCases) {
  const description = networkAccess === undefined ? sandbox : `${sandbox} with network ${networkAccess ? 'on' : 'off'}`;
  test(`installed native executable checks ${description} without starting a model Turn`, { skip: !nativeExecutable, timeout: 90000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'bridge-native-smoke-'));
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
    if (sandbox !== 'read-only') await mkdir(cwd, { recursive: true });
    const workspaceWrite = networkAccess === undefined ? undefined : { networkAccess };
    const tempArtifactsDir = sandbox === 'danger-full-access' ? join(root, 'temporary artifacts') : undefined;
    await writeFile(config, JSON.stringify({
      port, ...(sandbox === 'read-only' ? {} : { sandbox, allowedRoots: [cwd] }),
      approvalPolicy, approvalsReviewer, workspaceWrite, defaultModel, defaultReasoningEffort, tempArtifactsDir
    }));
    bridge = launch(config, process.platform === 'win32' ? { LOCALAPPDATA: root } : { HOME: root }, [], true);
    await waitUntilReady(bridge);
    ready = true;
    client = new Client({ name: 'bridge-native-smoke', version: '1.0.0' });
    const url = new URL(`http://127.0.0.1:${port}/mcp`);
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { 'x-codex-bridge-token': token } } }));
    const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
    const status = await call('codex_query', { method: 'bridge/status' });
    assert.equal(status.result.ready, true);
    assert.equal(status.result.userInput, true);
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
      const presets = await call('codex_query', { method: 'collaborationMode/list', expectedEpoch });
      assert.equal(presets.state, 'ok', JSON.stringify(presets.error ?? {}));
      for (const mode of ['plan', 'default']) assert.ok(presets.result.data.some(preset => preset.mode === mode));
      assert.ok(presets.result.data.every(preset =>
        Object.keys(preset).every(key => ['name', 'mode', 'model', 'reasoning_effort'].includes(key))));
      t.diagnostic('Real native collaboration presets returned through the installed Bridge protocol');
    }
    const loaded = await call('codex_query', { method: 'thread/loaded/list', expectedEpoch });
    assert.equal(loaded.state, 'ok', JSON.stringify(loaded));
    assert.deepEqual(loaded.result.data, []);
    const rejected = await call('codex_query', { method: 'fs/readFile', expectedEpoch });
    assert.equal(rejected.state, 'error');
    assert.match(rejected.error.message, /Method not allowed/);
    const forbidden = await call('codex_call', { method: 'thread/start', expectedEpoch, requestKey: 'outside-workspace', params: { cwd: root } });
    assert.equal(forbidden.state, 'error');
    assert.equal(Object.hasOwn(forbidden, 'artifactDirectory'), false);
    const started = await call('codex_call', { method: 'thread/start', expectedEpoch, requestKey: 'native-smoke', params: { cwd } });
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
    const read = await call('codex_query', { method: 'thread/read', expectedEpoch, params: { threadId, includeTurns: false } });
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
    const after = await call('codex_query', { method: 'thread/loaded/list', expectedEpoch });
    assert.equal(after.state, 'ok', JSON.stringify(after));
    assert.ok(after.result.data.includes(threadId));
  });
}
