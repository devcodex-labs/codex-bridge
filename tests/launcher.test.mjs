import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createServer as httpServer } from 'node:http';
import { createServer } from 'node:net';
import fs, { access, chmod, copyFile, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { parseCommand } from '../scripts/cli.mjs';
import { probeChromeAttachment } from '../scripts/chrome-doctor.mjs';
import { filteredEnvironment } from '../src/app-server.mjs';
import { runCommand } from '../src/launcher/commands.mjs';
import { defaultWorkspace, digest, editConfig, LauncherError, loadInstanceConfig, selectInstance, userDataRoot } from '../src/launcher/config.mjs';
import { collectCredentials, commitCredentials, savedCredentials, savedToken } from '../src/launcher/credentials.mjs';
import { installLauncherCodex, linuxCodexVersion } from '../src/launcher/native.mjs';
import { platform, platforms } from '../src/launcher/platform/index.mjs';
import { userSystemctl } from '../src/launcher/platform/linux.mjs';
import { parseListenerDiagnostics } from '../src/launcher/platform/windows.mjs';
import { downloadReleaseAsset, launchRuntime, loopback, nativeProxySettings, pollState, runtimeEnvironment, runtimeSpec } from '../src/launcher/runtime.mjs';
import { readState, runDirectory, stateDirectory, writeExclusive } from '../src/launcher/state.mjs';
import { configure, confirmShutdown, ensureState, inspectInstance, observeCoreShutdown, serviceInput, stopChildOutcome } from '../src/launcher/supervisor.mjs';
import { waitChild } from '../src/launcher/platform/common.mjs';

test('P0 shutdown evidence distinguishes late release, abnormal exit and unresolved ownership', async () => {
  const owner = { pid: 1, birth: 'original', user: 0, image: '/test/node' };
  const core = { request: 'ipc', outcome: 'clean', code: 0, signal: null };
  const runtime = { request: 'terminate', outcome: 'clean', code: null, signal: 'SIGTERM' };
  const record = { bridge: owner, port: 5000 };
  let attempts = 0;
  const settled = await confirmShutdown({ record, core, runtime, healthPort: 6000,
    identity: async () => ++attempts === 1 ? owner : null,
    released: async () => attempts > 1, settleMs: 500 });
  assert.equal(settled.unconfirmed, false);
  assert.equal(settled.abnormal, false);
  assert.deepEqual(settled.processes, { bridge: 'gone', runtime: 'notStarted' });
  const forced = await confirmShutdown({ record, runtime, core: { ...core, outcome: 'forcedExit', code: null, signal: 'SIGKILL' },
    identity: async () => null, released: async () => true });
  assert.equal(forced.abnormal, true);
  assert.equal(forced.unconfirmed, false);
  assert.equal(forced.core.signal, 'SIGKILL');
  const unknown = await confirmShutdown({ record, core, runtime, expectHealthPort: true, settleMs: 0,
    identity: async () => ({ ...owner, birth: 'reused' }), released: async () => false });
  assert.equal(unknown.abnormal, false);
  assert.equal(unknown.unconfirmed, true);
  assert.equal(unknown.processes.bridge, 'reusedPid');
  assert.deepEqual(unknown.ports, { bridge: 'unavailable', runtime: 'unverified' });
});

test('P0 supervised child exit records the real IPC exit code and preserves failures', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bridge-stop-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'child.cjs');
  await writeFile(file, `process.once('message', message => {
    if (message !== 'stop') return process.exit(99);
    const code = Number(process.argv[2]);
    process.send({type:'bridge-shutdown-failure', reasons:['unexpected-detail']});
    if (code) process.send({type:'bridge-shutdown-failure', reasons:['shutdown-close-unconfirmed']}, () => process.exit(code));
    else process.disconnect();
  }); process.send('ready');`);
  for (const code of [0, 9]) {
    const child = fork(file, [String(code)], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const done = waitChild(child), shutdownReasons = observeCoreShutdown(child);
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    assert.equal((await once(child, 'message'))[0], 'ready');
    assert.deepEqual(await stopChildOutcome({ child, done, exited: false, shutdownReasons }, true), {
      request: 'ipc', outcome: code === 0 ? 'clean' : 'abnormalExit', code, signal: null,
      ...(code && { reasons: ['shutdown-close-unconfirmed'] })
    });
  }
});

test('P0 foreground Runtime interrupt is clean only for a requested foreground stop', { skip: process.platform === 'win32' }, async () => {
  const child = spawn(process.execPath, ['-e', 'process.kill(process.pid, "SIGINT");'], { stdio: 'ignore' });
  const done = waitChild(child);
  assert.deepEqual(await done, { code: null, signal: 'SIGINT' });
  const exited = { child, done, exited: true };
  assert.equal((await stopChildOutcome(exited, false, true)).outcome, 'clean');
  assert.equal((await stopChildOutcome(exited)).outcome, 'abnormalExit');
  assert.equal((await stopChildOutcome(exited, true, true)).outcome, 'abnormalExit');
});
import { validationEndpoint } from '../src/launcher/validation.mjs';

const bin = fileURLToPath(new URL('../scripts/cli.mjs', import.meta.url));
const windows = process.platform === 'win32';
const linuxNativeTests = process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch);

test('Windows doctor CDP probe uses one bounded loopback request and returns safe classifications', async t => {
  let scenario = 'responsive', hits = 0;
  const server = httpServer((req, res) => {
    hits++;
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/json/version');
    assert.equal(req.headers.authorization, undefined);
    if (scenario === 'timeout') return;
    if (scenario === '404') { res.writeHead(404).end('private'); return; }
    if (scenario === 'redirect') { res.writeHead(302, { Location: '/private' }).end(); return; }
    if (scenario === 'oversized') { res.write('x'.repeat(65536)); res.end('more'); return; }
    if (scenario === 'invalid') { res.end('{'); return; }
    res.end(JSON.stringify({ Browser: 'Chrome/158.0.8127.91', 'Protocol-Version': '1.3',
      webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/browser/private-id` }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); if (server.listening) server.close(); });
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  for (const [caseName, expected] of [['responsive', { state: 'responsive' }], ['404', { state: 'http-error', statusCode: 404 }],
    ['redirect', { state: 'http-error', statusCode: 302 }], ['oversized', { state: 'invalid-response' }],
    ['invalid', { state: 'invalid-response' }], ['timeout', { state: 'timeout' }]]) {
    scenario = caseName;
    const before = hits;
    assert.deepEqual(await probeChromeAttachment(endpoint + '/', { timeoutMs: caseName === 'timeout' ? 80 : 3000 }), expected);
    assert.equal(hits, before + 1);
  }
  for (const invalid of [endpoint + '/json/version', endpoint + '?x', endpoint + '#x', endpoint + '\n',
    endpoint.replace('127.0.0.1', 'user@127.0.0.1'), endpoint.replace('127.0.0.1', '192.0.2.1'),
    endpoint.replace('http:', 'https:'), 'http://127.0.0.1:65536', 'http://127.0.0.1:0']) {
    assert.deepEqual(await probeChromeAttachment(invalid), { state: 'not-checked' });
  }
  assert.equal(hits, 6);
  await new Promise(resolve => server.close(resolve));
  assert.deepEqual(await probeChromeAttachment(endpoint), { state: 'unreachable' });
});

async function fixture(t) {
  const location = process.env.BRIDGE_TEST_FIXTURE_ROOT ?? (windows ? tmpdir() : homedir());
  const root = await realpath(await mkdtemp(path.join(location, 'bridge-launcher-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('public command grammar rejects historical, duplicated and incomplete options before platform work', () => {
  for (const args of [
    ['start', '--configure'], ['start', 'file.json'], ['--doctor'], ['--managed'], ['--version', '--help'],
    ['start', '--foreground', '--foreground'], ['doctor', '--foreground'], ['status', '--config'],
    ['config', 'edit', '--config', '--foreground'], ['stop', '--config', './one', '--config', './two'],
    ['autostart'], ['autostart', 'status', 'extra'], ['--config', './anything']
  ]) {
    const result = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /^invalid-arguments/);
  }
  const help = spawnSync(process.execPath, [bin], { encoding: 'utf8', windowsHide: true });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /dedicated Tunnel/);
  assert.match(help.stdout, /config edit/);
  assert.match(help.stdout, /creates \{\} only for a missing file.*read-only/);
  const version = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8', windowsHide: true });
  assert.equal(version.status, 0);
  assert.match(version.stdout, /^\d+\.\d+\.\d+\r?\n$/);
  assert.deepEqual(parseCommand(['start', '--config', 'with spaces.json', '--foreground']),
    parseCommand(['start', '--foreground', '--config', 'with spaces.json']));
  for (const name of ['configure', 'start', 'stop', 'restart', 'status', 'logs', 'doctor']) {
    assert.equal(parseCommand([name, '--config', './-config.json']).configPath, './-config.json');
  }
  for (const action of ['enable', 'disable', 'status']) {
    assert.equal(parseCommand(['autostart', action, '--config', './config.json']).action, action);
  }
  const internal = fileURLToPath(new URL('../src/index.mjs', import.meta.url));
  const historical = spawnSync(process.execPath, [internal, 'config.json'], { encoding: 'utf8', windowsHide: true });
  assert.equal(historical.status, 1);
  assert.match(historical.stderr, /Usage: codex-bridge start/);
});

test('Linux npm-style relative bin symlink executes only the loaded CLI entry', { skip: windows }, async t => {
  const root = await fixture(t);
  const shim = path.join(root, 'codex-bridge');
  const alternate = path.join(root, 'Codex-Bridge.mjs');
  await symlink(path.relative(root, bin), shim);
  await writeFile(alternate, 'console.log("alternate entry");\n');
  const run = (args) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
  for (const option of ['--help', '--version', '--invalid']) {
    const linked = run([shim, option]);
    const direct = run([bin, option]);
    assert.equal(linked.status, option === '--invalid' ? 2 : 0);
    assert.equal(linked.stdout, direct.stdout);
    assert.equal(linked.stderr, direct.stderr);
  }
  const imported = run(['--import', pathToFileURL(shim).href, alternate, '--help']);
  assert.equal(imported.status, 0);
  assert.equal(imported.stdout, 'alternate entry\n');
  const dangling = path.join(root, 'dangling');
  await symlink('missing.mjs', dangling);
  const missing = run(['--import', pathToFileURL(shim).href, dangling, '--help']);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
});

test('Windows CLI accepts its loaded file through a directory junction', { skip: !windows }, async t => {
  const root = await fixture(t);
  const junction = path.join(root, 'scripts');
  await symlink(path.dirname(bin), junction, 'junction');
  const result = spawnSync(process.execPath, [path.join(junction, path.basename(bin)), '--help'], {
    encoding: 'utf8', windowsHide: true
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^Usage:/);
  const alternate = path.join(root, 'alternate.mjs');
  await writeFile(alternate, 'console.log("alternate entry");\n');
  const imported = spawnSync(process.execPath, ['--import', pathToFileURL(path.join(junction, path.basename(bin))).href,
    alternate, '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(imported.status, 0);
  assert.equal(imported.stdout.trim(), 'alternate entry');
});

test('Runtime gets only supported proxy variables, with uppercase taking precedence over lowercase', () => {
  const http = 'http://fixture:synthetic@proxy.invalid:8080';
  const https = 'https://proxy.invalid:8443';
  const socks = 'socks5h://proxy.invalid:1080';
  const source = { HTTP_PROXY: http, http_proxy: socks, HTTPS_PROXY: '', https_proxy: https,
    NO_PROXY: 'localhost,127.0.0.1', no_proxy: '*', ALL_PROXY: socks, all_proxy: socks,
    Https_Proxy: socks, TUNNEL_CLIENT_HTTP_PROXY: socks, NODE_OPTIONS: '--invalid', OPENAI_API_KEY: 'fixture' };
  const env = source => runtimeEnvironment('/fixture', { id: 'test-id', key: 'test-key' }, 'test-token', source);
  const base = env({});
  assert.deepEqual(env(source), { ...base, HTTP_PROXY: http, HTTPS_PROXY: https, NO_PROXY: 'localhost,127.0.0.1' });
  assert.deepEqual(env({ http_proxy: socks, NO_PROXY: '', no_proxy: '*.invalid' }),
    { ...base, HTTP_PROXY: socks, NO_PROXY: '*.invalid' });
  assert.deepEqual(env({ Https_Proxy: socks, ALL_PROXY: socks, NO_PROXY: '' }), base);
  const certificateBundle = path.resolve('fixture-ca.pem');
  assert.deepEqual(filteredEnvironment({ ...source, ...env(source), PATH: 'fixture', NODE_EXTRA_CA_CERTS: certificateBundle }), {
    PATH: 'fixture', NODE_EXTRA_CA_CERTS: certificateBundle,
    HOME: '/fixture', USERPROFILE: '/fixture', LOCALAPPDATA: '/fixture', APPDATA: '/fixture',
    TMP: '/fixture', TEMP: '/fixture', TMPDIR: '/fixture' });
});

test('Runtime proxy lookup follows the host process case rules', () => {
  const runtime = new URL('../src/launcher/runtime.mjs', import.meta.url).href;
  const script = `import { runtimeEnvironment } from ${JSON.stringify(runtime)};
    process.env.HtTpS_PrOxY = 'http://proxy.invalid';
    const env = runtimeEnvironment('/fixture', { id: 'test-id', key: 'test-key' }, 'test-token');
    process.exitCode = (env.HTTPS_PROXY === 'http://proxy.invalid') === (process.platform === 'win32') ? 0 : 1;`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(systemroot|windir)$/i.test(key)));
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    env, encoding: 'utf8', windowsHide: true
  });
  assert.equal(result.status, 0, result.stderr);
});

test('Native task shells get a credential-free proxy when their sandbox permits networking', () => {
  const proxy = { HTTP_PROXY: 'http://proxy.invalid:8080', HTTPS_PROXY: 'https://proxy.invalid:8443', NO_PROXY: 'localhost' };
  const shellEnvironment = windows ? proxy : { ...proxy, http_proxy: proxy.HTTP_PROXY,
    https_proxy: proxy.HTTPS_PROXY, no_proxy: proxy.NO_PROXY };
  const enabled = { sandbox: 'danger-full-access' };
  const shared = { environment: shellEnvironment, shellExclusions: [] };
  const disabled = { environment: {}, shellExclusions: [] };
  assert.deepEqual(nativeProxySettings(enabled, proxy), shared);
  assert.deepEqual(nativeProxySettings({ ...enabled, nativeAppServerProxy: true }, proxy), shared);
  assert.deepEqual(nativeProxySettings({ sandbox: 'workspace-write', networkAccess: true }, proxy), shared);
  assert.deepEqual(nativeProxySettings({ ...enabled, nativeAppServerProxy: false }, proxy), disabled);
  assert.deepEqual(nativeProxySettings({ sandbox: 'workspace-write', networkAccess: false }, proxy), disabled);
  const modelOnly = environment => ({ environment, shellExclusions: ['HTTP_PROXY', 'http_proxy',
    'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy'] });
  assert.deepEqual(nativeProxySettings({ sandbox: 'read-only', nativeAppServerProxy: true }, proxy), modelOnly(proxy));
  for (const https of ['https://test:synthetic@proxy.invalid', 'https://proxy.invalid/?test=synthetic', 'opaque-proxy.invalid']) {
    const privateProxy = { ...proxy, HTTPS_PROXY: https };
    assert.deepEqual(nativeProxySettings(enabled, privateProxy), disabled);
    assert.deepEqual(nativeProxySettings({ ...enabled, nativeAppServerProxy: true }, privateProxy), modelOnly(privateProxy));
  }
});

const releaseUrl = 'https://github.com/openai/tunnel-client/releases/download/test/archive.zip';

test('Runtime release download follows bounded allowlisted redirects and verifies the archive', async t => {
  const root = await fixture(t);
  const destination = path.join(root, 'archive');
  const bytes = Buffer.from('fixture archive');
  const options = { component: 'runtime', maxBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const urls = [];
  const fetch = t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(request.redirect, 'manual');
    assert.ok(request.signal instanceof AbortSignal);
    urls.push(url.origin);
    if (urls.length === 1) return Response.redirect('https://release-assets.githubusercontent.com/fixture', 302);
    if (urls.length === 2) return Response.redirect('https://objects.githubusercontent.com/fixture', 307);
    return new Response(bytes);
  });
  await downloadReleaseAsset(releaseUrl, destination, options);
  assert.deepEqual(await readFile(destination), bytes);
  assert.deepEqual(urls, ['https://github.com', 'https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com']);
  fetch.mock.mockImplementation(async () => Response.redirect('https://github.com/fixture'));
  await assert.rejects(downloadReleaseAsset(releaseUrl, path.join(root, 'redirect-loop'), options), { code: 'runtime-download-failed' });
  assert.equal(fetch.mock.callCount(), 7);
});

test('Runtime release download rejects unsafe redirect URLs, oversize responses and SHA mismatch', async t => {
  const root = await fixture(t);
  const options = { component: 'runtime', maxBytes: 8, sha256: '0'.repeat(64) };
  const fake = t.mock.method(globalThis, 'fetch');
  for (const url of [
    'http://github.com/fixture', 'https://github.com.invalid/fixture', 'https://github.com:8443/fixture',
    'https://user@github.com/fixture'
  ]) {
    fake.mock.resetCalls();
    fake.mock.mockImplementation(async () => new Response(null, { status: 302, headers: { location: url } }));
    await assert.rejects(downloadReleaseAsset(releaseUrl, path.join(root, 'blocked'), options), { code: 'runtime-download-failed' });
    assert.equal(fake.mock.callCount(), 1);
  }
  for (const [name, response, code] of [
    ['length', new Response('short', { headers: { 'content-length': '9' } }), 'runtime-download-failed'],
    ['stream', new Response('oversized-body'), 'runtime-download-failed'],
    ['sha', new Response('bad hash'), 'runtime-integrity-mismatch']
  ]) {
    fake.mock.mockImplementation(async () => response);
    await assert.rejects(downloadReleaseAsset(releaseUrl, path.join(root, name), options), { code });
  }
  fake.mock.mockImplementation(async () => new Response('bytes'));
  const existing = path.join(root, 'existing');
  await writeFile(existing, 'preserve');
  await assert.rejects(downloadReleaseAsset(releaseUrl, existing, options), { code: 'runtime-cache-unavailable' });
  assert.equal(await readFile(existing, 'utf8'), 'preserve');
});

test('Runtime release download uses one deadline and reports a sanitized timeout', async t => {
  const root = await fixture(t);
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', milliseconds => {
    assert.equal(milliseconds, 180000);
    return controller.signal;
  });
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    assert.equal(signal, controller.signal);
    controller.abort(new Error('private fixture detail'));
    signal.throwIfAborted();
  });
  await assert.rejects(downloadReleaseAsset(releaseUrl, path.join(root, 'unused'), {
    component: 'runtime', sha256: '0'.repeat(64), maxBytes: 8
  }), { code: 'runtime-download-timeout', message: 'runtime-download-timeout: Check network or proxy access to GitHub Releases and retry' });
});

test('Runtime release download honors Node fetch proxy configuration', {
  skip: !process.allowedNodeEnvironmentFlags.has('--use-env-proxy'), timeout: 10000
}, async t => {
  const root = await fixture(t);
  const proxy = createServer();
  let received = '';
  proxy.on('connection', socket => {
    socket.once('data', bytes => {
      received = bytes.toString('ascii').split('\r\n')[0];
      socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  const script = 'import { downloadReleaseAsset } from ' + JSON.stringify(new URL('../src/launcher/runtime.mjs', import.meta.url).href) +
    '; try { await downloadReleaseAsset(' + JSON.stringify(releaseUrl) + ', "unused", {' +
    'component:"runtime", sha256:"0".repeat(64), maxBytes:8, signal:AbortSignal.timeout(3000)}); }' +
    'catch (error) { console.log(error.message); }';
  const child = spawn(process.execPath, ['--use-env-proxy', '--input-type=module', '-e', script], {
    cwd: root, env: { ...filteredEnvironment(), HTTPS_PROXY: 'http://127.0.0.1:' + proxy.address().port },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  });
  let output = '', error = '';
  child.stdout.on('data', bytes => { output += bytes; });
  child.stderr.on('data', bytes => { error += bytes; });
  assert.deepEqual(await once(child, 'close'), [0, null]);
  assert.equal(received, 'CONNECT github.com:443 HTTP/1.1');
  assert.equal(output.trim(), 'runtime-download-failed: Check network access to GitHub Releases and retry');
  assert.equal(error, '');
});

test('Runtime proxy failure keeps credentials out of CLI output and the Runtime profile', { skip: windows }, async t => {
  const root = await fixture(t);
  const file = path.join(root, 'runtime-fixture');
  const body = `#!/bin/sh
test "$HTTPS_PROXY" = 'http://fixture:synthetic@proxy.invalid:8080' || exit 90
case "$*" in *synthetic*) exit 91;; esac
printf '%s\\n' "$HTTPS_PROXY" >&2
exit 17
`;
  await writeFile(file, body, { mode: 0o700 });
  const hash = createHash('sha256').update(body).digest('hex');
  const runtime = new URL('../src/launcher/runtime.mjs', import.meta.url).href;
  const script = `import { launchRuntime } from ${JSON.stringify(runtime)};
    const [dir, executable, hash] = process.argv.slice(1);
    const launched = await launchRuntime({ directory: dir, executable, hashes: [null, hash] }, dir, 8765,
      { id: 'test-id', key: 'test-key' }, 'test-token');
    process.exitCode = (await launched.done).code;`;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script, root, file, hash], {
    env: { https_proxy: 'http://fixture:synthetic@proxy.invalid:8080' }, encoding: 'utf8'
  });
  assert.equal(result.status, 17);
  assert.equal(result.stdout.length + result.stderr.length, 0);
  assert.equal(await readFile(path.join(root, 'runtime.yaml'), 'utf8'), '{}\n');
});

test('configuration paths preserve the platform data root and workspace', async t => {
  const home = await fixture(t);
  const local = path.join(home, 'Local');
  assert.equal(userDataRoot('win32', home, { LOCALAPPDATA: local }), path.join(local, 'CodexBridge'));
  assert.equal(userDataRoot('linux', home), path.join(home, '.local', 'share', 'CodexBridge'));
  assert.equal(userDataRoot('darwin', home), path.join(home, 'Library', 'Application Support', 'CodexBridge'));
  assert.equal(defaultWorkspace(userDataRoot()), path.join(process.platform === 'darwin' ? homedir() : userDataRoot(), 'workspace'));
});

test('configuration selection survives default creation, broken JSON and port changes', async t => {
  const root = await fixture(t);
  const data = path.join(root, 'CodexBridge');
  const orig = await selectInstance(undefined, root, data);
  const defaults = await loadInstanceConfig(orig);
  assert.equal(defaults.sandbox, 'read-only');
  assert.equal(defaults.defaultReasoningEffort, 'high');
  for (const key of ['allowedRoots', 'tempArtifactsDir', 'defaultModel', 'approvalPolicy', 'approvalsReviewer']) {
    assert.equal(defaults[key], undefined);
  }
  await writeFile(path.join(root, 'config.local.json'), '{"port":7654}');
  assert.equal((await loadInstanceConfig(orig)).port, 8765);
  const editor = { findEditor: () => 'fixture', openEditor: (_, file) => assert.equal(file, orig.configPath) };
  await editConfig(orig, editor);
  const content = await readFile(orig.configPath, 'utf8');
  assert.equal(content, '{}\n');
  assert.deepEqual(await loadInstanceConfig(orig), defaults);
  await editConfig(orig, editor);
  assert.equal(await readFile(orig.configPath, 'utf8'), content);
  const explicit = await selectInstance(orig.configPath, root, data);
  assert.equal(explicit.instanceId, orig.instanceId);
  const custom = await selectInstance('./custom.json', root, data);
  const customEditor = { ...editor, openEditor: (_, file) => assert.equal(file, custom.configPath) };
  await editConfig(custom, customEditor);
  assert.deepEqual(await loadInstanceConfig(custom), defaults);
  await writeFile(custom.configPath, '{"port":9345}');
  assert.equal((await selectInstance(custom.configPath, root, data)).instanceId, custom.instanceId);
  await writeFile(custom.configPath, '{"port":9123}');
  await editConfig(custom, customEditor);
  assert.equal((await loadInstanceConfig(custom)).port, 9123);
  await writeFile(custom.configPath, '{');
  await editConfig(custom, customEditor);
  assert.equal(await readFile(custom.configPath, 'utf8'), '{');
  await assert.rejects(loadInstanceConfig(custom), /Cannot read/);
  assert.equal((await selectInstance(custom.configPath, root, data)).instanceId, custom.instanceId);
  await link(custom.configPath, path.join(root, 'alias.json'));
  await assert.rejects(selectInstance(custom.configPath, root, data), /one hard link/);
  await assert.rejects(selectInstance('tunnel.local.json', root, data), /Bridge configuration file/);
});

test('configuration suggests high for hight without rewriting or enumerating efforts', async t => {
  const root = await fixture(t);
  const instance = await selectInstance('local.json', root, root);
  const typo = '{"defaultReasoningEffort":"hight"}';
  await writeFile(instance.configPath, typo, { mode: 0o600 });
  await assert.rejects(loadInstanceConfig(instance), /defaultReasoningEffort.*hight.*"high".*model\/list/);
  assert.equal(await readFile(instance.configPath, 'utf8'), typo);
  await writeFile(instance.configPath, '{"defaultReasoningEffort":"future-effort"}');
  assert.equal((await loadInstanceConfig(instance)).defaultReasoningEffort, 'future-effort');
});

test('skill description preference is an optional local boolean', async t => {
  const root = await fixture(t);
  const instance = await selectInstance('local.json', root, root);
  await writeFile(instance.configPath, '{}', { mode: 0o600 });
  assert.equal(Object.hasOwn(await loadInstanceConfig(instance), 'includeSkillDescriptions'), false);
  for (const includeSkillDescriptions of [true, false]) {
    await writeFile(instance.configPath, JSON.stringify({ includeSkillDescriptions }));
    assert.equal((await loadInstanceConfig(instance)).includeSkillDescriptions, includeSkillDescriptions);
  }
  for (const includeSkillDescriptions of ['true', 1, null, [], {}]) {
    await writeFile(instance.configPath, JSON.stringify({ includeSkillDescriptions }));
    await assert.rejects(loadInstanceConfig(instance), /includeSkillDescriptions.*boolean/);
  }
});

const credentialId = 'tunnel_' + 'a'.repeat(32);
const keyPrompt = 'Runtime Key: ';

function credentialTerminal(inputTTY = true, outputTTY = true) {
  const rawModes = [];
  const input = Object.assign(new PassThrough(), {
    isTTY: inputTTY,
    isRaw: false,
    setRawMode(mode) {
      this.isRaw = mode;
      rawModes.push(mode);
    }
  });
  let screen = '';
  const output = new Writable({
    write(chunk, encoding, callback) {
      screen += chunk.toString();
      callback();
    }
  });
  output.isTTY = outputTTY;
  return { input, output, env: {}, rawModes, screen: () => screen };
}

async function enterTunnelId(terminal, enter) {
  terminal.input.write('yes' + enter);
  await setImmediate();
  terminal.input.write(credentialId + enter);
  await setImmediate();
  assert.equal(terminal.screen().includes('yes\r\n'), true, 'Confirmation should echo normally');
  assert.equal(terminal.screen().includes(credentialId), true, 'Tunnel ID should echo normally');
  assert.equal(terminal.screen().endsWith(keyPrompt), true);
  assert.equal(terminal.input.isRaw, true);
  return terminal.screen().length;
}

for (const { host, enter, backspace, pasteStart, pasteEnd } of [
  { host: 'Windows', enter: '\r', backspace: '\b', pasteStart: '', pasteEnd: '' },
  { host: 'POSIX', enter: '\n', backspace: '\x7f', pasteStart: '\x1b[200~', pasteEnd: '\x1b[201~' }
]) {
  test(`Runtime Key masks typing and paste and erases the last mask on ${host} TTY input`, { timeout: 5000 }, async () => {
    const terminal = credentialTerminal();
    const result = collectCredentials(terminal);
    const start = await enterTunnelId(terminal, enter);
    const mask = () => terminal.screen().slice(start);
    const typed = randomBytes(1).toString('hex');
    const pasted = Buffer.from(String.fromCodePoint(0x1f511) + randomBytes(1).toString('hex'));
    terminal.input.write(backspace + typed);
    await setImmediate();
    assert.equal(mask() === '**', true, 'Typing should only write two masks');
    terminal.input.write(pasteStart);
    terminal.input.write(pasted.subarray(0, 2));
    terminal.input.write(pasted.subarray(2));
    terminal.input.write(pasteEnd);
    await setImmediate();
    assert.equal(mask() === '*****', true, 'Paste should add one mask per character, including split UTF-8');
    terminal.input.write(backspace);
    await setImmediate();
    assert.equal(mask() === '*****\b \b', true, 'Backspace should erase one mask');
    terminal.input.write(host === 'Windows' ? '\r\n' : enter);
    const credentials = await result;
    assert.equal(credentials.id, credentialId);
    assert.equal(credentials.key === typed + pasted.toString().slice(0, -1), true, 'Returned key should match input');
    assert.equal(mask() === '*****\b \b\n', true, 'Runtime Key prompt output should contain only masks and edit controls');
    assert.equal(terminal.screen().includes(credentials.key), false, 'Output should never contain the key');
    assert.deepEqual(terminal.rawModes, [true, false, true, false]);
    assert.equal(terminal.input.listenerCount('keypress'), 0);
  });
}

test('Runtime Key Ctrl+C aborts and restores the terminal', { timeout: 5000 }, async () => {
  const terminal = credentialTerminal();
  const interrupts = process.listenerCount('SIGINT');
  const result = collectCredentials(terminal);
  const start = await enterTunnelId(terminal, '\r');
  const rejection = assert.rejects(result, { code: 'configuration-cancelled' });
  terminal.input.write(randomBytes(2).toString('hex') + '\x03');
  await rejection;
  assert.equal(terminal.screen().slice(start) === '****\n', true, 'Cancelled input should remain masked');
  assert.deepEqual(terminal.rawModes, [true, false, true, false]);
  assert.equal(terminal.input.isPaused(), true);
  assert.equal(terminal.input.listenerCount('keypress'), 0);
  assert.equal(process.listenerCount('SIGINT'), interrupts);
});

test('Runtime Key bracketed paste waits for Enter and rejects a multiline value', { timeout: 5000 }, async () => {
  const terminal = credentialTerminal();
  const result = collectCredentials(terminal);
  const start = await enterTunnelId(terminal, '\n');
  const rejection = assert.rejects(result, { code: 'credentials-invalid' });
  const first = randomBytes(1).toString('hex');
  const second = randomBytes(1).toString('hex');
  terminal.input.write('\x1b[200~' + first + '\n' + second + '\x1b[201~');
  await setImmediate();
  assert.equal(terminal.screen().slice(start) === '*****', true, 'Paste should stay masked until Enter');
  assert.equal(terminal.input.isRaw, true);
  terminal.input.write('\n');
  await rejection;
  assert.equal(terminal.input.isRaw, false);
});

test('Runtime Key terminal EOF cancels safely', { timeout: 5000 }, async () => {
  const terminal = credentialTerminal();
  const result = collectCredentials(terminal);
  const start = await enterTunnelId(terminal, '\r');
  const rejection = assert.rejects(result, { code: 'configuration-cancelled' });
  terminal.input.end(randomBytes(1).toString('hex'));
  await rejection;
  assert.equal(terminal.screen().slice(start) === '**\n', true, 'Incomplete input should remain masked');
  assert.deepEqual(terminal.rawModes, [true, false, true, false]);
});

test('Runtime Key rejects non-TTY prompts and accepts a complete environment pair silently', async () => {
  const key = randomBytes(12).toString('hex');
  for (const terminal of [credentialTerminal(false, true), credentialTerminal(true, false)]) {
    terminal.input.write(key);
    await assert.rejects(collectCredentials(terminal), { code: 'credentials-required' });
    terminal.env.CONTROL_PLANE_API_KEY = key;
    await assert.rejects(collectCredentials(terminal), { code: 'credentials-invalid' });
    terminal.env.CONTROL_PLANE_TUNNEL_ID = credentialId;
    const credentials = await collectCredentials(terminal);
    assert.equal(credentials.id, credentialId);
    assert.equal(credentials.key === key, true, 'Environment credentials should be preserved');
    assert.equal(terminal.screen().length, 0, 'Non-TTY credentials must produce no output');
    assert.deepEqual(terminal.rawModes, []);
    assert.equal(terminal.input.listenerCount('data'), 0);
  }
});

async function commandFixture(t, { tty = true, backgroundIssue, existing, withCredentials = false,
  validationError, configureEnv = {}, doctorNative = {} } = {}) {
  const cwd = await fixture(t);
  const dataRoot = path.join(cwd, 'data');
  const terminal = credentialTerminal(tty, tty);
  const events = [];
  const secrets = new Map();
  const adapter = {
    async lock() { return () => events.push('unlock'); },
    async inspectAutostart() { return 'disabled'; },
    async dependencies() { return 'available'; },
    async approvalCapability() { return 'available'; },
    async setAutostart(instance, enabled, input) {
      assert.equal(enabled, true);
      assert.equal(input.root, dataRoot);
      assert.equal(input.configPath, instance.configPath);
      events.push('autostart-register');
    },
    async prerequisites({ allowForeground } = {}) {
      events.push('background-check');
      if (backgroundIssue && !allowForeground) throw backgroundIssue;
      return backgroundIssue;
    },
    async protect(value) {
      const handle = secrets.size;
      secrets.set(handle, value);
      return { handle };
    },
    async unprotect({ handle }) { return secrets.get(handle); }
  };
  let standardOutput = '';
  const io = { stdin: terminal.input, stderr: terminal.output, stdout: new Writable({
    write(chunk, encoding, callback) { standardOutput += chunk.toString(); callback(); }
  }) };
  const active = { state: 'active', mode: 'manual', config: 'match', bridge: 'ready', tunnel: 'ready', controlPlane: 'connected' };
  const operations = {
    inspectInstance: existing ? async () => existing : inspectInstance,
    async checkStartupCodex() {},
    async configure(instance, { firstRun, input, output }) {
      events.push(firstRun ? 'first-run' : 'configure');
      const candidate = await collectCredentials({ input, output, env: firstRun ? {} : configureEnv });
      if (validationError) throw validationError;
      await savedToken(instance, adapter, true);
      await commitCredentials(instance, adapter, candidate, await savedCredentials(instance, adapter, true));
      events.push('saved');
    },
    async prepareStartup() { events.push('prepared'); return {}; },
    async startManaged(instance) {
      assert.ok(await savedCredentials(instance, adapter));
      events.push('background-start');
      return active;
    },
    async supervise(instance, deployment, mode, runId, { releaseCommands, onReady }) {
      assert.ok(await savedCredentials(instance, adapter));
      assert.equal(mode, 'foreground');
      assert.match(terminal.screen(), /Keep this terminal open.*Ctrl\+C/);
      await releaseCommands();
      events.push('foreground-start');
      onReady('connected');
      return 0;
    },
    ...doctorNative
  };
  const instance = await selectInstance(undefined, cwd, dataRoot);
  if (withCredentials) {
    await ensureState(instance);
    await savedToken(instance, adapter, true);
    await commitCredentials(instance, adapter, { id: credentialId, key: randomBytes(12).toString('hex') }, null);
  }
  const context = { deployment: { installed: false, build: { state: 'clean' } }, cwd, dataRoot, adapter, io, operations };
  return { cwd, dataRoot, terminal, events, instance, context, stdout: () => standardOutput,
    credentialBytes: () => readFile(path.join(instance.directory, 'tunnel.local.json')),
    command: (name = 'start', options = {}) => runCommand({ name, ...options }, context) };
}

async function restartFixture(t, { mode = 'manual', state = 'active', os = 'linux', manual = {}, login = {},
  worker = {}, enabled = true, registration = true, user = 501 } = {}) {
  const runId = '00000000-0000-4000-8000-000000000001';
  const status = { state, mode, runId, config: 'mismatch' };
  const local = await commandFixture(t, { existing: status, withCredentials: true });
  const { instance, context: { adapter, operations, deployment } } = local;
  deployment.build = { state: 'dirty', sha256: 'b'.repeat(64) };
  const input = { ...await serviceInput(instance, deployment), build: 'a'.repeat(64), environment: {} };
  const owner = { pid: process.pid + 1, image: input.node, user: 501, birth: '1', cgroup: '/fixture' };
  status.record = { instanceId: instance.instanceId, mode, phase: state, runId, owner, node: input.node, port: 8765 };
  const run = runDirectory(instance, runId);
  await stateDirectory(run, instance.dataRoot, true);
  const files = { manual: path.join(instance.directory, 'service-input.json'),
    autostart: path.join(instance.directory, 'autostart-input.json'), worker: path.join(run, 'worker.json') };
  if (os === 'win32') {
    status.record.worker = { pid: owner.pid + 1, user: owner.user };
    if (worker) await writeExclusive(files.worker, { ...input, mode, runId, ...worker });
  } else if (manual) await writeExclusive(files.manual, { ...input, ...manual });
  if (mode === 'autostart' && login) await writeExclusive(files.autostart, { ...input, ...login });
  await writeExclusive(path.join(instance.directory, 'lifecycle.json'), status.record);
  const { validateManagedLaunch, inspectWorkerWithoutDescriptor, matchesManaged, sameProcess, sameUnitPath } = platforms[os];
  Object.assign(adapter, {
    validateManagedLaunch, inspectWorkerWithoutDescriptor, matchesManaged, sameProcess, sameUnitPath,
    identity: async pid => pid === owner.pid ? owner : { ...owner, pid, user },
    inspectAutostart: async () => mode === 'autostart' && enabled ? 'enabled' : 'disabled',
    async inspectManaged() {
      if (os === 'win32') return [{ mode, pid: owner.pid, worker: status.record.worker, idle: false }];
      return Promise.all(['manual', 'autostart'].map(async kind => ({
        mode: kind, pid: kind === mode ? owner.pid : 0, idle: kind !== mode, cgroup: owner.cgroup,
        saved: registration && !!(kind === 'manual' ? manual : mode === 'autostart' && login),
        input: await readState(files[kind], { optional: true })
      })));
    }
  });
  const calls = [];
  const snapshot = { config: { port: status.record.port }, build: deployment.build.sha256, instanceId: instance.instanceId };
  operations.prepareStartup = operations.startupSnapshot = async () => snapshot;
  operations.stopManaged = async () => { calls.push('stop'); };
  operations.startManaged = async (target, deployment, next) => {
    assert.equal(target.instanceId, instance.instanceId);
    calls.push('start-' + next);
    const runId = '00000000-0000-4000-8000-000000000002';
    return { state: 'active', mode: next, runId, config: 'match', bridge: 'ready', tunnel: 'ready', controlPlane: 'retrying',
      record: { instanceId: instance.instanceId, runId, build: deployment.build.sha256, snapshotHash: digest({ ...snapshot, runId }) } };
  };
  const registrationBytes = () => Promise.all(Object.values(files).map(file =>
    readState(file, { optional: true, json: false })));
  return { ...local, calls, registrationBytes, restart: () => local.command('restart') };
}

test('P0 stop reports the sanitized failed exit instead of printing stopped', async t => {
  const local = await restartFixture(t);
  const { operations } = local.context;
  operations.stopManaged = async () => { throw new LauncherError('stop-abnormal-exit'); };
  operations.inspectInstance = async () => ({ state: 'failed', record: { phase: 'failed', shutdown: {
    core: { request: 'ipc', outcome: 'abnormalExit', code: 1, signal: null, reasons: ['shutdown-close-unconfirmed'] },
    runtime: { request: 'terminate', outcome: 'clean', code: 0, signal: null, reasons: ['synthetic-private-text'] },
    processes: { bridge: 'gone', runtime: 'gone' }, ports: { bridge: 'released', runtime: 'released' },
    abnormal: true, unconfirmed: false
  } } });
  await assert.rejects(local.command('stop'), { code: 'stop-abnormal-exit' });
  const output = JSON.parse(local.stdout());
  assert.equal(output.state, 'failed');
  assert.deepEqual(output.shutdown.core.reasons, ['shutdown-close-unconfirmed']);
  assert.equal(output.shutdown.runtime.reasons, undefined);
  assert.doesNotMatch(local.stdout(), /synthetic-private-text/);
});

test('Linux user systemctl shares a trusted non-root bus across reads and controls', async () => {
  const uid = 2345;
  const runtime = `/run/user/${uid}`;
  const bus = `${runtime}/bus`;
  const directory = (owner, mode) => ({ uid: owner, mode, isDirectory: () => true });
  const socket = { uid, nlink: 1, isSocket: () => true };
  const paths = new Map(['/', '/run', '/run/user'].map(file => [file, directory(0, 0o755)]));
  paths.set(runtime, directory(uid, 0o700));
  paths.set(bus, socket);
  const env = Object.freeze({ LC_ALL: 'other' });
  const calls = [];
  const execute = async (...args) => { calls.push(args); };
  const inspect = async file => paths.get(file);
  for (const args of [['show', '--', 'fixture.service'], ['show-environment'], ['daemon-reload'],
    ['start', '--no-block', '--', 'fixture.service'], ['stop', '--', 'fixture.service'],
    ['enable', '--', 'fixture.service'], ['disable', '--', 'fixture.service']]) {
    const timeout = args[0] === 'stop' ? 36000 : 5000;
    await userSystemctl(args, { env, uid, inspect, execute, timeout });
    assert.deepEqual(calls.pop(), ['systemctl', ['--user', ...args], timeout,
      { LC_ALL: 'C', DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus}` }]);
  }
  assert.deepEqual(env, { LC_ALL: 'other' });

  let explicitChecks = 0;
  for (const explicit of [{ XDG_RUNTIME_DIR: '/explicit' }, { XDG_RUNTIME_DIR: runtime },
    { DBUS_SESSION_BUS_ADDRESS: '' }, { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/explicit/bus' }]) {
    await userSystemctl(['show'], { uid, env: explicit, execute,
      inspect: async file => { explicitChecks++; return inspect(file); } });
    assert.deepEqual(calls.pop().at(-1), { ...explicit, LC_ALL: 'C' });
  }
  assert.equal(explicitChecks, 0, 'explicit environment must bypass inference');

  for (const [file, info] of [['/run', { isDirectory: () => false }], ['/run/user', directory(uid, 0o755)],
    ['/run/user', directory(0, 0o777)], [runtime, { isDirectory: () => false }], [runtime, directory(0, 0o700)],
    [runtime, directory(uid, 0o770)], [bus, undefined], [bus, { ...socket, isSocket: () => false }],
    [bus, { ...socket, uid: 0 }], [bus, { ...socket, nlink: 2 }]]) {
    await userSystemctl(['show'], { env, uid, execute, inspect: async candidate => {
      if (candidate !== file) return inspect(candidate);
      if (!info) throw Object.assign(new Error(), { code: 'ENOENT' });
      return info;
    } });
    assert.deepEqual(calls.pop().at(-1), { LC_ALL: 'C' }, file);
  }
});

test('an unavailable Linux user manager gives status and restart safe evidence before stop', async t => {
  const local = await commandFixture(t, { tty: false });
  const noMedium = Object.assign(new Error('private diagnostic'), { code: 1,
    stderr: 'Failed to connect to bus: No medium found\nprivate diagnostic' });
  const execute = async () => { throw noMedium; };
  const options = { env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/explicit/bus' }, uid: 2345, execute };
  local.context.operations.inspectInstance = () => userSystemctl(['show'], options);
  await assert.rejects(userSystemctl(['stop'], options), error => error.code === 'service-manager-unavailable' &&
    !error.message.includes('private diagnostic') && error.missingBusPath === undefined);
  await assert.rejects(local.context.operations.inspectInstance(), error => error.code === 'service-manager-unavailable' &&
    error.missingBusPath === '/explicit/bus');
  await assert.rejects(userSystemctl(['show'], { uid: options.uid, execute, env: { XDG_RUNTIME_DIR: '/explicit' } }),
    error => error.code === 'service-manager-unavailable' && error.missingBusPath === '/explicit/bus');
  for (const env of [
    { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/explicit//bus' },
    { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/explicit/../bus' },
    { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/explicit/bus/' },
    { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/explicit/bus;unix:path=/other/bus' },
    { XDG_RUNTIME_DIR: '/explicit/./runtime' },
    { XDG_RUNTIME_DIR: '/explicit\nruntime' },
    { XDG_RUNTIME_DIR: 'C:\\explicit' }
  ]) {
    await assert.rejects(userSystemctl(['show'], { ...options, env }), error =>
      error.code === 'service-manager-unavailable' && error.missingBusPath === undefined &&
      !error.message.includes('private diagnostic'));
  }
  assert.equal(await local.command('status'), 1);
  await assert.rejects(local.command('restart'), { code: 'service-manager-unavailable' });
  for (const line of local.stdout().trim().split('\n')) {
    const status = JSON.parse(line);
    assert.equal(status.state, 'unknown');
    assert.equal(status.config, 'unchecked');
    assert.equal(status.reason, 'service-manager-unavailable');
    assert.match(status.guidance, /working service-manager session/);
  }
  assert.deepEqual(local.events, ['unlock']);
  assert.match(local.terminal.screen(), /Restart failed before stop/);
  assert.doesNotMatch(local.stdout() + local.terminal.screen(), /private diagnostic|explicit\/bus/);
});

test('restart rejects unverified running and target registrations before stop without changing files', async t => {
  for (const options of [
    { manual: { entry: '/other/supervisor.mjs' } }, { manual: { node: '/other/node' } },
    { manual: { root: '/other' } }, { manual: { instanceId: 'other' } }, { manual: { configPath: '/other.json' } },
    { manual: null }, { registration: false }, { user: 502 },
    { mode: 'autostart', login: { entry: '/other/supervisor.mjs' } },
    { mode: 'autostart', manual: { entry: '/other/supervisor.mjs' } },
    { mode: 'autostart', login: null }, { mode: 'autostart', enabled: false },
    { os: 'darwin', mode: 'autostart', manual: { configPath: '/other.json' } },
    { os: 'win32', worker: null }, { os: 'win32', worker: { entry: '/other/supervisor.mjs' } },
    { os: 'win32', mode: 'autostart', login: { entry: '/other/supervisor.mjs' } },
    { os: 'win32', mode: 'autostart', enabled: false },
    { manual: { environment: { XDG_CONFIG_HOME: path.resolve('other-config') } } }
  ]) {
    const local = await restartFixture(t, options);
    const before = await local.registrationBytes();
    await assert.rejects(local.restart(), { code: 'owner-unknown' }, JSON.stringify(options));
    assert.deepEqual(local.calls, []);
    assert.deepEqual(await local.registrationBytes(), before);
    assert.equal(local.events.at(-1), 'unlock');
  }
});

test('restart accepts an edited build at the same entry and targets manual after a login start', async t => {
  for (const os of ['linux', 'darwin', 'win32']) {
    for (const mode of ['manual', 'autostart']) {
      const local = await restartFixture(t, { os, mode });
      assert.equal(await local.restart(), 0);
      assert.deepEqual(local.calls, ['stop', 'start-manual']);
      const output = JSON.parse(local.stdout());
      assert.equal(output.runChanged, true);
      assert.equal(output.runningBuildSha256, 'b'.repeat(64));
      assert.equal(output.config, 'match');
      assert.equal(output.controlPlane, 'retrying');
      assert.match(local.terminal.screen(), /tasks.*approvals.*interrupt/);
      if (mode === 'autostart') assert.match(local.terminal.screen(), /manual.*npm run autostart -- status/);
      assert.equal(local.events.at(-1), 'unlock');
    }
  }
});

test('restart preserves a login service when manual registration cannot be verified', async t => {
  const local = await restartFixture(t, { mode: 'autostart', manual: null });
  const before = await local.registrationBytes();
  await assert.rejects(local.restart(), { code: 'owner-unknown', message: /manual registration/ });
  assert.match(local.terminal.screen(), /before stop/);
  assert.deepEqual(local.calls, []);
  assert.deepEqual(await local.registrationBytes(), before);
});

test('restart refuses ambiguous live services or a pending manager job', async t => {
  for (const [mode, conflict] of [['autostart', { idle: false }], ['manual', { pending: true }]]) {
    const local = await restartFixture(t);
    const { adapter } = local.context;
    const services = await adapter.inspectManaged();
    Object.assign(services.find(service => service.mode === mode), conflict);
    adapter.inspectManaged = async () => services;
    const before = await local.registrationBytes();
    await assert.rejects(local.restart(), { code: 'owner-unknown' });
    assert.deepEqual(local.calls, []);
    assert.deepEqual(await local.registrationBytes(), before);
  }
});

test('restart rechecks configuration immediately after inspecting managed services', async t => {
  const local = await restartFixture(t);
  const { adapter, operations } = local.context;
  const inspect = adapter.inspectManaged;
  const before = await local.registrationBytes();
  adapter.inspectManaged = async (...args) => {
    const services = await inspect(...args);
    operations.startupSnapshot = async () => ({ config: { port: 8766 } });
    return services;
  };
  await assert.rejects(local.restart(), { code: 'configuration-changed' });
  assert.deepEqual(local.calls, []);
  assert.deepEqual(await local.registrationBytes(), before);
});

test('restart leaves foreground alone and skips stop for an inactive instance', async t => {
  const foreground = await restartFixture(t, { mode: 'foreground' });
  const before = await foreground.registrationBytes();
  await assert.rejects(foreground.restart(), { code: 'instance-busy' });
  assert.match(foreground.terminal.screen(), /Ctrl\+C.*original terminal/);
  assert.deepEqual(foreground.calls, []);
  assert.deepEqual(await foreground.registrationBytes(), before);
  const stopped = await restartFixture(t, { state: 'stopped', manual: null });
  assert.equal(await stopped.restart(), 0);
  assert.deepEqual(stopped.calls, ['start-manual']);
  assert.match(stopped.terminal.screen(), /already stopped.*start/i);
});

function assertLauncherHints(screen, { installed = false, explicit = false, diagnosticsOnly = false } = {}) {
  const prefix = installed ? 'codex-bridge ' : 'npm run ';
  const suffix = !explicit ? '' : installed ? ' --config PATH' : ' -- --config PATH';
  const labels = diagnosticsOnly ? ['Status', 'Logs'] : ['Status', 'Logs', 'Stop', 'Restart'];
  const lines = screen.split('\n').filter(line => /npm run |codex-bridge /.test(line));
  assert.deepEqual(lines, labels.map(label => label + '\t' + prefix + label.toLowerCase() + suffix));
}

test('launcher hints keep the original entry and config argument private even when the editor makes no change', async t => {
  for (const installed of [false, true]) {
    for (const name of ['config', 'start']) {
      const existing = { state: 'active', mode: 'manual', config: 'match', bridge: 'ready', tunnel: 'ready', controlPlane: 'unknown' };
      const local = await commandFixture(t, { existing });
      local.context.deployment.installed = installed;
      const configPath = 'private project.json';
      const file = path.join(local.cwd, configPath);
      await writeFile(file, '{}', { mode: 0o600 });
      local.context.adapter.findEditor = () => 'fixture';
      local.context.adapter.openEditor = (_, target) => assert.equal(target, file);
      assert.equal(await local.command(name, { configPath }), 0);
      const hint = local.terminal.screen();
      assertLauncherHints(hint, { installed, explicit: true });
      assert.match(hint, /tasks.*approvals.*interrupt/);
      assert.doesNotMatch(hint + local.stdout(), /private project|credentials|\.json/);
      assert.equal(await readFile(file, 'utf8'), '{}');
      if (name === 'config') {
        assert.match(hint, /editor.*no automatic restart/i);
        assert.doesNotMatch(hint, /saved/i);
        assert.equal(local.stdout(), '');
        assert.deepEqual(local.events, []);
      } else {
        assert.equal(JSON.parse(local.stdout()).runningBuildSha256, null);
        assert.deepEqual(local.events, ['unlock']);
      }
    }
  }
});

test('launcher hints on restart failure show only separate status and logs commands', async t => {
  for (const installed of [false, true]) {
    for (const explicit of [false, true]) {
      const local = await restartFixture(t, { manual: null });
      local.context.deployment.installed = installed;
      const options = explicit ? { configPath: local.instance.configPath } : {};
      await assert.rejects(local.command('restart', options), { code: 'owner-unknown' });
      assert.deepEqual(local.calls, []);
      assertLauncherHints(local.terminal.screen(), { installed, explicit, diagnosticsOnly: true });
    }
  }
});

test('restart keeps the explicit config for the separate login check and never retries an uncertain stop', async t => {
  for (const installed of [false, true]) {
    const local = await restartFixture(t, { mode: 'autostart' });
    local.context.deployment.installed = installed;
    assert.equal(await local.command('restart', { configPath: local.instance.configPath }), 0);
    assert.ok(local.terminal.screen().includes(installed ? 'codex-bridge autostart status --config PATH'
      : 'npm run autostart -- status --config PATH'));
    assert.equal(local.terminal.screen().includes(local.instance.configPath), false);
    const result = JSON.parse(local.stdout());
    assert.equal(result.mode, 'manual');
    assert.equal(result.autostart, 'mismatch');
  }
  const local = await restartFixture(t);
  local.context.operations.stopManaged = async () => {
    local.calls.push('stop');
    throw new LauncherError('stop-unconfirmed');
  };
  await assert.rejects(local.restart(), { code: 'stop-unconfirmed' });
  assert.deepEqual(local.calls, ['stop']);
  assert.match(local.terminal.screen(), /Stop outcome unconfirmed/);
  assert.equal(JSON.parse(local.stdout()).state, 'active');
});

test('status distinguishes launcher identity failures from the selected instance and configuration', async t => {
  const active = { state: 'active', mode: 'manual', config: 'match', bridge: 'ready', tunnel: 'ready', controlPlane: 'connected' };
  const local = await commandFixture(t);
  const { context, instance } = local;
  const options = { configPath: instance.configPath };
  const latest = () => JSON.parse(local.stdout().trim().split('\n').at(-1));
  // Model the Windows helper result at the inspection boundary, without controlling any worker.
  context.operations.inspectInstance = async (selected, deployment) => {
    if (selected.instanceId !== instance.instanceId) return inspectInstance(selected, deployment);
    if (deployment.installed) throw new LauncherError('worker-identity-unavailable', 'private helper detail');
    return active;
  };
  assert.equal(await local.command('status', options), 0);
  assert.equal(latest().config, 'match');
  context.deployment.installed = true;
  assert.equal(await local.command('status', options), 1);
  const cross = latest();
  assert.equal(cross.instanceId, instance.instanceId);
  assert.equal(cross.state, 'unknown');
  assert.equal(cross.config, 'unchecked');
  assert.equal(cross.reason, 'worker-identity-unavailable');
  assert.match(cross.guidance, /original launcher.*original configuration/);
  assert.equal(cross.runningBuildSha256, null);
  assert.equal(await local.command('status', { configPath: path.join(local.cwd, 'other.json') }), 1);
  assert.notEqual(latest().instanceId, instance.instanceId);
  assert.equal(latest().state, 'stopped');
  assert.equal(latest().reason, undefined);
  assert.doesNotMatch(local.stdout() + local.terminal.screen(), /private helper detail/);
  assert.deepEqual(local.events, []);
});

test('status only identifies trusted identity helper errors and never prints exception details', async t => {
  for (const error of [new LauncherError('identity-unavailable', 'private detail'),
    new LauncherError('unsafe-state-file', 'private detail'), new Error('private detail'),
    Object.assign(new Error('private detail'), { code: 'worker-identity-unavailable' })]) {
    const local = await commandFixture(t);
    local.context.operations.inspectInstance = async () => { throw error; };
    assert.equal(await local.command('status'), 1);
    const status = JSON.parse(local.stdout());
    assert.equal(status.state, 'unknown');
    assert.equal(status.config, 'unchecked');
    assert.equal(status.reason, error.code === 'identity-unavailable' ? error.code : undefined);
    if (!status.reason) assert.equal(status.guidance, undefined);
    assert.doesNotMatch(local.stdout() + local.terminal.screen(), /private detail|unsafe-state-file/);
  }
});

test('status retains unreadable for a failed startup snapshot after ownership checks', async t => {
  const local = await restartFixture(t, { os: 'win32' });
  const { operations, adapter } = local.context;
  for (const method of ['inspectManaged', 'matchesManaged', 'identity', 'unprotect']) {
    t.mock.method(platform, method, adapter[method]);
  }
  operations.inspectInstance = inspectInstance;
  await writeFile(local.instance.configPath, JSON.stringify({
    allowedRoots: [local.cwd], codexExecutable: path.join(local.cwd, 'missing-codex')
  }), { mode: 0o600 });
  assert.equal(await local.command('status'), 1);
  const status = JSON.parse(local.stdout());
  assert.equal(status.state, 'active');
  assert.equal(status.config, 'unreadable');
  assert.equal(status.reason, undefined);
  assert.doesNotMatch(local.stdout(), /missing-codex/);
});

test('restart reports an unverified worker without stopping or starting the instance', async t => {
  const local = await restartFixture(t, { os: 'win32' });
  local.context.operations.inspectInstance = async () => { throw new LauncherError('worker-identity-unavailable'); };
  await assert.rejects(local.restart(), { code: 'worker-identity-unavailable' });
  const status = JSON.parse(local.stdout());
  assert.equal(status.state, 'unknown');
  assert.equal(status.config, 'unchecked');
  assert.equal(status.reason, 'worker-identity-unavailable');
  assert.equal(status.runChanged, null);
  assert.match(local.terminal.screen(), /Restart failed before stop/);
  assert.deepEqual(local.calls, []);
});

test('launcher status only shows the verified live build and keeps connection evidence separate', async t => {
  const runId = '00000000-0000-4000-8000-000000000001';
  const existing = { state: 'active', mode: 'manual', runId, config: 'mismatch', tunnel: 'ready', controlPlane: 'unknown' };
  for (const bridge of ['ready', 'unknown']) {
    const local = await commandFixture(t, { existing });
    local.context.deployment.build.sha256 = 'b'.repeat(64);
    Object.assign(existing, { bridge, record: { instanceId: local.instance.instanceId, runId, build: 'a'.repeat(64),
      snapshotHash: 'c'.repeat(64), owner: 'private' } });
    await assert.rejects(local.command('start'), { code: 'configuration-changed' });
    const result = JSON.parse(local.stdout());
    assert.equal(result.runningBuildSha256, bridge === 'ready' ? 'a'.repeat(64) : null);
    assert.equal(result.controlPlane, 'unknown');
    assert.equal(result.config, 'mismatch');
    assert.equal(await local.command('status'), 1);
    assert.equal(JSON.parse(local.stdout().trim().split('\n').at(-1)).config, 'mismatch');
    assert.doesNotMatch(local.stdout(), /private|bbbbbbbb/);
    assert.match(local.terminal.screen(), /npm run restart/);
  }
});

test('restart reports the observed state after shutdown and rejects stale or unverified starts without retry', async t => {
  for (const fault of ['failed', 'unknown', 'old', 'build', 'snapshot']) {
    const local = await restartFixture(t);
    const ops = local.context.operations;
    const start = ops.startManaged;
    const previous = await ops.inspectInstance();
    ops.startManaged = async (...args) => {
      const result = await start(...args);
      if (fault === 'failed' || fault === 'unknown') {
        ops.inspectInstance = async () => {
          if (fault === 'unknown') throw new Error('private');
          return { state: 'failed' };
        };
        throw new LauncherError('managed-start-failed');
      }
      if (fault === 'old') {
        result.runId = result.record.runId = previous.runId;
        result.record.snapshotHash = digest({ ...args[3], runId: previous.runId });
      }
      if (fault === 'build') result.record.build = 'a'.repeat(64);
      if (fault === 'snapshot') result.record.snapshotHash = 'c'.repeat(64);
      ops.inspectInstance = async () => result;
      return result;
    };
    const failed = ['failed', 'unknown'].includes(fault);
    await assert.rejects(local.restart(), { code: failed ? 'managed-start-failed' : 'restart-unverified' });
    assert.deepEqual(local.calls, ['stop', 'start-manual']);
    const result = JSON.parse(local.stdout());
    assert.equal(result.state, failed ? fault : 'active');
    if (fault === 'unknown') {
      assert.equal(result.config, 'unchecked');
      assert.equal(result.reason, undefined);
    }
    if (fault === 'old') assert.equal(result.runChanged, false);
    assert.match(local.terminal.screen(), /after stop/);
    assertLauncherHints(local.terminal.screen(), { diagnosticsOnly: true });
    assert.doesNotMatch(local.terminal.screen() + local.stdout(), /private|You can close|rolled back/);
  }
});

async function waitForPrompt(terminal, prompt) {
  for (let ticks = 0; ticks < 250; ticks++) {
    if (terminal.screen().includes(prompt)) return;
    await delay(20);
  }
  assert.fail('Expected the launcher prompt');
}

async function submitStartupCredentials(terminal) {
  await waitForPrompt(terminal, 'Type yes to continue: ');
  const start = await enterTunnelId(terminal, '\r');
  terminal.input.write(randomBytes(4).toString('hex') + '\r');
  await setImmediate();
  assert.equal(terminal.screen().slice(start).startsWith('********\n'), true, 'Runtime Key must be masked');
}

test('normal first start verifies and saves credentials before Windows managed background startup', { timeout: 12000 }, async t => {
  const local = await commandFixture(t);
  const result = local.command();
  await submitStartupCredentials(local.terminal);
  assert.equal(await result, 0);
  assert.deepEqual(local.events, ['background-check', 'first-run', 'saved', 'prepared', 'background-start', 'unlock']);
  assert.match(local.terminal.screen(), /running in the background\. You can close this terminal/);
  assertLauncherHints(local.terminal.screen());
  assert.equal(JSON.parse(local.stdout()).controlPlane, 'connected');
  assert.doesNotMatch(local.stdout() + local.terminal.screen(), /chatgpt|connector/i);
});

test('Windows outer Job evidence follows the same run on start, repeated start and status', async t => {
  for (const value of ['none', 'present', 'unknown', undefined, 'private-data']) {
    const active = { state: 'active', mode: 'manual', config: 'match', bridge: 'ready', tunnel: 'ready',
      controlPlane: 'connected', record: { worker: {}, windowsOuterJob: value } };
    const local = await commandFixture(t, { withCredentials: true, tty: false });
    const { operations } = local.context;
    let launches = 0;
    operations.inspectInstance = async () => launches ? active : { state: 'stopped' };
    operations.startManaged = async () => { launches++; return active; };
    for (const name of ['start', 'start', 'status']) {
      assert.equal(await local.command(name), 0);
      const output = JSON.parse(local.stdout().trim().split('\n').at(-1));
      assert.equal(output.windowsOuterJob, ['none', 'present'].includes(value) ? value : 'unknown');
      if (value === 'none') {
        assert.equal(output.backgroundWarning, undefined);
        assert.match(local.terminal.screen(), /You can close this terminal/);
      } else {
        assert.match(output.backgroundWarning, /Windows Job.*pending writes.*independent local terminal.*--foreground/);
        assert.ok(local.terminal.screen().includes(output.backgroundWarning));
        assert.doesNotMatch(local.terminal.screen() + local.stdout(), /You can close|private-data/);
      }
    }
    assert.equal(launches, 1);
  }
});

test('explicit foreground first start bypasses background checks and keeps the terminal open', { timeout: 12000 }, async t => {
  const local = await commandFixture(t);
  const result = local.command('start', { foreground: true });
  await submitStartupCredentials(local.terminal);
  assert.equal(await result, 0);
  assert.deepEqual(local.events, ['first-run', 'saved', 'prepared', 'unlock', 'foreground-start']);
  assert.match(local.stdout(), /Local Bridge and Tunnel ready.*Keep this terminal open.*Ctrl\+C/);
  assert.doesNotMatch(local.stdout() + local.terminal.screen(), /chatgpt|connector/i);
});

test('first-start Ctrl+C during Tunnel confirmation releases the command lock', { timeout: 12000 }, async t => {
  const local = await commandFixture(t);
  const rejection = assert.rejects(local.command(), { code: 'configuration-cancelled' });
  await waitForPrompt(local.terminal, 'Type yes to continue: ');
  local.terminal.input.write('\x03');
  await rejection;
  assert.deepEqual(local.events, ['background-check', 'first-run', 'unlock']);
  assert.equal(local.terminal.input.isRaw, false);
});

for (const [code, guidance] of [
  ['service-manager-unavailable', 'Use a working systemd user session or run start --foreground in a terminal'],
  ['linger-required', 'Run loginctl enable-linger when authorized or run start --foreground in a terminal']
]) {
  test(`Ubuntu start offers foreground on ${code}, Enter accepts, and non-TTY reports the prerequisite`, { timeout: 12000 }, async t => {
    const backgroundIssue = new LauncherError(code, guidance);
    const local = await commandFixture(t, { backgroundIssue });
    const result = local.command();
    await waitForPrompt(local.terminal, 'Start in the foreground? [Y/n] ');
    assert.match(local.terminal.screen(), /Keep this terminal open.*Ctrl\+C/);
    local.terminal.input.write('\r');
    await submitStartupCredentials(local.terminal);
    assert.equal(await result, 0);
    assert.deepEqual(local.events, ['background-check', 'first-run', 'saved', 'prepared', 'unlock', 'foreground-start']);

    const piped = await commandFixture(t, { tty: false, backgroundIssue });
    await assert.rejects(piped.command(), { code, message: code + ': ' + guidance });
    assert.deepEqual(piped.events, ['background-check', 'unlock']);
  });

  test(`Ubuntu configure saves the key before offering foreground on ${code}`, { timeout: 12000 }, async t => {
    const backgroundIssue = new LauncherError(code, guidance);
    const local = await commandFixture(t, { backgroundIssue });
    const result = local.command('configure');
    await submitStartupCredentials(local.terminal);
    await waitForPrompt(local.terminal, 'Start in the foreground? [Y/n] ');
    assert.deepEqual(local.events, ['configure', 'saved', 'background-check']);
    local.terminal.input.write('\r');
    assert.equal(await result, 0);
    assert.deepEqual(local.events.slice(3), ['prepared', 'unlock', 'foreground-start']);
    assert.match(local.stdout(), /Local Bridge and Tunnel ready.*Keep this terminal open.*Ctrl\+C/);
    assert.doesNotMatch(local.stdout() + local.terminal.screen(), /chatgpt|connector/i);

    const piped = await commandFixture(t, { tty: false, backgroundIssue, configureEnv: {
      CONTROL_PLANE_TUNNEL_ID: credentialId, CONTROL_PLANE_API_KEY: randomBytes(12).toString('hex')
    } });
    await assert.rejects(piped.command('configure'), { code, message: code + ': ' + guidance });
    assert.deepEqual(piped.events, ['configure', 'saved', 'background-check', 'unlock']);
    assert.match(piped.terminal.screen(), /Tunnel credentials verified and saved/);
    assert.doesNotMatch(piped.terminal.screen(), /Start in the foreground\?/);
  });
}

test('Ubuntu foreground fallback can be declined or cancelled before configuring credentials', { timeout: 12000 }, async t => {
  const backgroundIssue = new LauncherError('service-manager-unavailable', 'Use a working systemd user session');
  for (const answer of ['n\r', '\x03']) {
    const local = await commandFixture(t, { backgroundIssue });
    const rejection = assert.rejects(local.command(), { code: 'startup-cancelled' });
    await waitForPrompt(local.terminal, 'Start in the foreground? [Y/n] ');
    local.terminal.input.write(answer);
    await rejection;
    assert.deepEqual(local.events, ['background-check', 'unlock']);
    assert.equal(local.terminal.input.isRaw, false);
  }
});

test('configure refuses an active instance before prompting, changing credentials or starting', async t => {
  const running = await commandFixture(t, { withCredentials: true, existing: { state: 'active', mode: 'manual' } });
  const before = await running.credentialBytes();
  await assert.rejects(running.command('configure'), { code: 'instance-busy', message: /tasks and approvals.*stop.*Ctrl\+C.*configure/ });
  assert.deepEqual(running.events, ['unlock']);
  assert.equal((await running.credentialBytes()).equals(before), true);
  assert.equal(running.terminal.screen(), '');
});

test('Windows configure retains credential setup before startup preflight', { skip: !windows, timeout: 12000 }, async t => {
  const local = await commandFixture(t, { withCredentials: true });
  const before = await local.credentialBytes();
  await writeFile(path.join(local.dataRoot, 'config.json'), JSON.stringify({ allowedRoots: [path.join(local.cwd, 'absent')] }));
  const result = local.command('configure');
  await submitStartupCredentials(local.terminal);
  assert.equal(await result, 0);
  assert.equal((await local.credentialBytes()).equals(before), false);
  // Startup is simulated here. Configuration reaches credential validation before handing off to prepareStartup.
  assert.deepEqual(local.events, ['configure', 'saved', 'background-check', 'prepared', 'background-start', 'unlock']);
  assert.match(local.terminal.screen(), /You can close this terminal/);
});

test('Windows autostart checks saved credentials before preparing the workspace and only registers', { skip: !windows }, async t => {
  assert.equal(userDataRoot(), path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'CodexBridge'));
  const absent = await commandFixture(t);
  await assert.rejects(absent.command('autostart', { action: 'enable' }), { code: 'credentials-required' });
  await assert.rejects(access(path.join(absent.dataRoot, 'workspace')), { code: 'ENOENT' });
  assert.deepEqual(absent.events, ['unlock']);
  const configured = await commandFixture(t, { withCredentials: true, existing: { state: 'active', mode: 'manual' } });
  const before = await configured.credentialBytes();
  await writeFile(path.join(configured.dataRoot, 'config.json'), JSON.stringify({ codexExecutable: await realpath(process.execPath) }));
  assert.equal(await configured.command('autostart', { action: 'enable' }), 0);
  await access(path.join(configured.dataRoot, 'workspace'));
  assert.deepEqual(configured.events, ['autostart-register', 'unlock']);
  assert.equal((await configured.credentialBytes()).equals(before), true);
});

for (const withCredentials of [false, true]) {
  test(`configure ${withCredentials ? 'rotates saved credentials' : 'provisions a new instance'} and continues into managed startup`,
    { timeout: 12000 }, async t => {
      const local = await commandFixture(t, { withCredentials });
      const before = withCredentials ? await local.credentialBytes() : null;
      const result = local.command('configure');
      await submitStartupCredentials(local.terminal);
      assert.equal(await result, 0);
      assert.deepEqual(local.events, ['configure', 'saved', 'background-check', 'prepared', 'background-start', 'unlock']);
      if (before) assert.equal((await local.credentialBytes()).equals(before), false);
      assert.equal(JSON.parse(local.stdout()).state, 'active');
      assert.match(local.terminal.screen(), /verified and saved.*You can close this terminal/s);
      assert.doesNotMatch(local.stdout() + local.terminal.screen(), /chatgpt|connector/i);
    });
}

test('configure preserves saved credentials and skips startup when Tunnel validation fails', { timeout: 12000 }, async t => {
  const local = await commandFixture(t, { withCredentials: true, validationError: new LauncherError('tunnel-authorization-failed') });
  const before = await local.credentialBytes();
  const rejection = assert.rejects(local.command('configure'), { code: 'tunnel-authorization-failed' });
  await submitStartupCredentials(local.terminal);
  await rejection;
  assert.deepEqual(local.events, ['configure', 'unlock']);
  assert.equal((await local.credentialBytes()).equals(before), true);
  assert.equal(local.stdout(), '');
  assert.doesNotMatch(local.terminal.screen(), /credentials verified and saved|you can close this terminal/i);
});

test('local status reports the Tunnel and control plane without a Connector field', async t => {
  const local = await commandFixture(t);
  assert.equal(await local.command('status'), 1);
  const status = JSON.parse(local.stdout());
  assert.equal(status.tunnel, 'not-ready');
  assert.equal(status.controlPlane, 'unknown');
  assert.equal(Object.hasOwn(status, 'chatgpt'), false);
});

test('local doctor network evidence covers only the Tunnel and control plane', async t => {
  const local = await commandFixture(t);
  const configPath = path.join(local.cwd, 'doctor.json');
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  await writeFile(configPath, JSON.stringify({ port, codexExecutable: path.join(local.cwd, 'missing-codex') }));
  assert.equal(await local.command('doctor', { configPath }), 1);
  assert.deepEqual(JSON.parse(local.stdout()).checks.network, { local: 'not-ready', controlPlane: 'unknown' });
});

test('doctor reports normalized local Codex authentication with the same executable and environment as its native check', async t => {
  const node = await realpath(process.execPath);
  // On both POSIX platforms the real resolver checks --version before pinCodex.
  const useNativeFixture = linuxNativeTests || process.platform === 'darwin';
  let executable = node;
  if (useNativeFixture) {
    const native = await posixCodexFixture(t);
    if (!native) return;
    executable = await realpath(await native.place('native/codex'));
  }
  let response, nativeOptions, loginCalls = 0;
  const local = await commandFixture(t, { withCredentials: true, existing: { state: 'stopped' }, doctorNative: {
    async pinCodex(file, options) {
      assert.equal(file, executable);
      nativeOptions = options;
      return { version: 'codex-cli 0.0.0' };
    },
    async runCodex(file, args, options) {
      loginCalls++;
      assert.equal(file, executable);
      assert.deepEqual(args, ['login', 'status']);
      assert.equal(options.cwd, nativeOptions.cwd);
      assert.strictEqual(options.env, nativeOptions.env);
      assert.equal(options.env.CODEX_HOME, path.join(local.cwd, 'local-codex-home'));
      assert.equal(options.timeout, 5000);
      if (response instanceof Error) throw response;
      return response;
    }
  } });
  const originalCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(local.cwd, 'local-codex-home');
  t.after(() => {
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
  });
  const configPath = path.join(local.dataRoot, 'config.json');
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const selectExecutable = codexExecutable => writeFile(configPath,
    JSON.stringify({ port, allowedRoots: [local.cwd], codexExecutable }), { mode: 0o600 });
  if (useNativeFixture) {
    await selectExecutable(node);
    assert.equal(await local.command('doctor', { configPath }), 1);
    const { checks } = JSON.parse(local.stdout());
    assert.equal(checks.native.code, 'native-codex-path-invalid');
    assert.equal(checks.codexAuth.state, 'unknown');
    assert.equal(nativeOptions, undefined);
    assert.equal(loginCalls, 0);
  }
  await selectExecutable(executable);
  const privateOutput = 'fixture-only@example.invalid fixture-token fixture-api-key fixture-cookie';
  const failure = (code, stderr, options = {}) => Object.assign(new Error(privateOutput), {
    code, stdout: '', stderr, ...options
  });
  const cases = [
    [{ stdout: '', stderr: 'Logged in using ChatGPT\r\n' }, 'authenticated'],
    [{ stdout: 'Logged in using an API key', stderr: '' }, 'authenticated'],
    [{ stdout: '', stderr: 'API key configured' }, 'authenticated'],
    [{ stdout: privateOutput, stderr: 'Logged in using ChatGPT' }, 'unknown'],
    [{ stdout: 'Logged in using ChatGPT', stderr: 'Error: ' + privateOutput }, 'unknown'],
    [{ stdout: '', stderr: 'Logged in using an API key - ' + privateOutput }, 'unknown'],
    [{ stdout: '', stderr: 'API key configured - ' + privateOutput }, 'unknown'],
    [{ stdout: 'Not logged in\r\n', stderr: '' }, 'unauthenticated'],
    [failure(1, 'Not logged in\n'), 'unauthenticated'],
    [{ stdout: privateOutput, stderr: 'Unknown login status' }, 'unknown'],
    [{ stdout: 'Not logged in', stderr: 'Logged in using ChatGPT' }, 'unknown'],
    [failure(2, 'error: unrecognized subcommand status\n' + privateOutput), 'unknown'],
    [failure(1, 'Not logged in\n', { killed: true, signal: 'SIGTERM' }), 'unknown'],
    [failure(1, 'Logged in using ChatGPT'), 'unknown'],
    [failure(1, privateOutput), 'unknown']
  ];
  for (const [result, expected] of cases) {
    response = result;
    const exit = await local.command('doctor', { configPath });
    const checks = JSON.parse(local.stdout().trim().split('\n').at(-1)).checks;
    const failed = Object.keys(checks).filter(name => checks[name].ok === false);
    assert.equal(exit, expected === 'unauthenticated' ? 1 : 0, expected + ', failed checks: ' + failed.join(', '));
    assert.equal(checks.native.ok, true);
    assert.equal(checks.codexAuth.state, expected);
    assert.equal(checks.codexAuth.ok, expected !== 'unauthenticated');
    if (expected === 'unauthenticated') assert.equal(checks.codexAuth.detail, 'Run codex login on this device.');
  }
  assert.equal(loginCalls, cases.length);
  assert.equal(/fixture-only|fixture-token|fixture-api-key|fixture-cookie/.test(local.stdout() + local.terminal.screen()), false);
  assert.equal(await local.command('start', { configPath }), 0);
  assert.ok(local.events.includes('background-start'));
  assert.equal(loginCalls, cases.length);
});

test('startup identifies invalid authorized directories and doctor checks native Codex separately', async t => {
  const local = await commandFixture(t);
  const configPath = path.join(local.cwd, 'authorized-roots.json');
  const missing = path.join(local.cwd, "owner's missing workspace");
  const file = path.join(local.cwd, 'regular-file');
  const codexExecutable = path.join(local.cwd, 'missing-codex');
  await writeFile(file, 'fixture');
  await writeFile(configPath, JSON.stringify({ allowedRoots: [local.cwd, missing], codexExecutable }));
  await assert.rejects(local.command('start', { foreground: true, configPath }), {
    code: 'allowed-root-missing', message: /allowedRoots\[1\].*missing workspace.*does not exist/
  });
  assert.deepEqual(local.events, ['unlock']);
  assert.equal(local.terminal.screen(), '');
  assert.equal(await local.command('doctor', { configPath }), 1);
  const invalid = JSON.parse(local.stdout()).checks;
  assert.equal(invalid.configuration.code, 'allowed-root-missing');
  assert.equal(invalid.native.code, 'native-codex-path-invalid');
  assert.equal(invalid.codexAuth.state, 'unknown');

  await writeFile(configPath, JSON.stringify({ allowedRoots: [file], codexExecutable }));
  await assert.rejects(local.command('start', { foreground: true, configPath }), {
    code: 'allowed-root-not-directory', message: /allowedRoots\[0\].*regular-file.*is not a directory/
  });
  if (!windows && process.getuid() !== 0) {
    const inaccessible = path.join(local.cwd, 'inaccessible');
    await mkdir(inaccessible, { mode: 0o600 });
    try {
      await writeFile(configPath, JSON.stringify({ allowedRoots: [inaccessible], codexExecutable }));
      await assert.rejects(local.command('start', { foreground: true, configPath }), { code: 'allowed-root-unreadable' });
    } finally {
      await chmod(inaccessible, 0o700);
    }
  }
  await writeFile(configPath, JSON.stringify({ allowedRoots: [local.cwd], codexExecutable }));
  assert.equal(await local.command('doctor', { configPath }), 1);
  const corrected = JSON.parse(local.stdout().trim().split('\n').at(-1)).checks;
  assert.equal(corrected.configuration.ok, true);
  assert.equal(corrected.native.code, 'native-codex-path-invalid');
});

test('an absent native Codex is reported as missing with an empty search path', async t => {
  const cwd = await fixture(t);
  const native = new URL('../src/launcher/native.mjs', import.meta.url).href;
  const script = `import { resolveLauncherCodex } from ${JSON.stringify(native)};
    try { await resolveLauncherCodex({ dataRoot: process.cwd() }); }
    catch (error) { console.log(error.code); }`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd, env: { ...process.env, PATH: cwd, APPDATA: cwd }, encoding: 'utf8'
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'native-codex-not-found');
});

async function posixCodexFixture(t) {
  const root = await fixture(t);
  const source = path.join(root, 'fixture.c');
  const binary = path.join(root, 'fixture');
  await writeFile(source, [
    '#include <stdio.h>',
    '#include <stdlib.h>',
    '#include <string.h>',
    'int main(int argc, char **argv) {',
    '  if (strstr(argv[0], "volta-shim")) return 7;',
    '  if (argc == 2 && !strcmp(argv[1], "--version")) { puts("codex-cli 0.0.0"); return 0; }',
    '  if (argc != 3 || strcmp(argv[1], "which") || strcmp(argv[2], "codex")) return 8;',
    '  const char *home = getenv("VOLTA_HOME");',
    '  char file[4096], result[4096];',
    '  if (!home || snprintf(file, sizeof(file), "%s/selection", home) >= (int) sizeof(file)) return 9;',
    '  FILE *input = fopen(file, "r");',
    '  if (!input || !fgets(result, sizeof(result), input)) return 10;',
    '  fclose(input); puts(result); return 0;',
    '}'
  ].join('\n'));
  const arch = process.platform === 'darwin' ? ['-arch', { x64: 'x86_64', arm64: 'arm64' }[process.arch]] : [];
  const compile = spawnSync('/usr/bin/cc', [...arch, '-o', binary, source], {
    cwd: root, env: { PATH: '/usr/bin:/bin', TMPDIR: root }, encoding: 'utf8'
  });
  if (linuxNativeTests && compile.error?.code === 'ENOENT') {
    t.skip('Linux ELF fixture requires a C compiler');
    return null;
  }
  if (compile.error) throw compile.error;
  assert.equal(compile.status, 0, 'Native Codex fixture failed to compile');
  async function place(relative) {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await copyFile(binary, file);
    await chmod(file, 0o755);
    return file;
  }
  function resolve(directories, configured, { cache = false } = {}) {
    const module = new URL(cache ? '../src/launcher/native.mjs' : '../src/codex-executable.mjs', import.meta.url).href;
    const name = cache ? 'resolveLauncherCodex' : 'resolveCodexExecutable';
    const instance = JSON.stringify({ dataRoot: path.join(root, 'data') });
    const script = 'import { ' + name + ' } from ' + JSON.stringify(module) + '; ' +
      'try { console.log(await ' + name + '(' + (cache ? instance + ', ' : '') +
      (JSON.stringify(configured) ?? 'undefined') + ')); } catch (error) { console.log(error.code); }';
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: root, env: { ...filteredEnvironment(), PATH: directories.map(dir => path.join(root, dir)).join(':') },
      encoding: 'utf8', timeout: 15000
    });
    assert.equal(result.status, 0, 'Linux resolver fixture failed');
    assert.equal(result.stderr, '');
    return result.stdout.trim();
  }
  return { root, place, resolve };
}

test('Linux resolver checks ELF architecture, version, executable permissions and safe symlinks', { skip: !linuxNativeTests }, async t => {
  const local = await posixCodexFixture(t);
  if (!local) return;
  const native = await local.place('native/codex');
  await local.place('interop/codex');
  await writeFile(path.join(local.root, 'interop/codex'), '#!/usr/bin/env bash\nexec volta run codex "$@"\n');
  const wrong = await local.place('wrong-arch/codex');
  const bytes = await readFile(wrong);
  bytes.writeUInt16LE(process.arch === 'x64' ? 183 : 62, 18);
  await writeFile(wrong, bytes);
  const wrongVersion = await local.place('wrong-version/codex');
  await copyFile(process.execPath, wrongVersion);
  const writable = await local.place('writable/codex');
  await chmod(writable, 0o777);
  const logical = path.join(local.root, 'codex');
  await symlink(native, logical);
  assert.equal(local.resolve(['interop', 'wrong-arch', 'wrong-version', 'writable', 'native']), native);
  assert.equal(local.resolve([], logical), native);
  for (const invalid of ['codex', path.join(local.root, 'interop/codex'), wrong, wrongVersion, writable]) {
    assert.equal(local.resolve(['native'], invalid), 'native-codex-path-invalid');
  }
});

test('Linux Volta resolver pins the native target and rejects broken or escaping shim paths', { skip: !linuxNativeTests }, async t => {
  const local = await posixCodexFixture(t);
  if (!local) return;
  const shim = await local.place('.volta/bin/volta-shim');
  await local.place('.volta/bin/volta');
  const logical = path.join(local.root, '.volta/bin/codex');
  await symlink('volta-shim', logical);
  const packageRoot = '.volta/tools/image/packages/@openai/codex';
  const target = process.arch === 'x64' ? 'x86_64' : 'aarch64';
  const native = await local.place(packageRoot + '/vendor/' + target + '-unknown-linux-musl/bin/codex');
  const js = path.join(local.root, packageRoot, 'bin/codex.js');
  await mkdir(path.dirname(js), { recursive: true });
  await writeFile(js, '');
  await writeFile(path.join(local.root, packageRoot, 'package.json'), JSON.stringify({ name: '@openai/codex', bin: 'bin/codex.js' }));
  const next = await local.place('later/codex');
  const selection = path.join(local.root, '.volta/selection');
  assert.equal(local.resolve(['.volta/bin', 'later']), next);
  await writeFile(selection, js);
  assert.equal(local.resolve(['.volta/bin', 'later']), native);
  assert.equal(local.resolve(['later'], logical), native);
  assert.equal(local.resolve(['later'], shim), 'native-codex-path-invalid');
  const escaped = path.join(local.root, '.volta/tools/escaped');
  await symlink(next, escaped);
  await writeFile(selection, escaped);
  assert.equal(local.resolve(['.volta/bin', 'later']), next);
  assert.equal(local.resolve(['later'], logical), 'native-codex-path-invalid');
});

test('Linux PATH skips broken npm candidates in order and reaches managed-cache verification', { skip: !linuxNativeTests }, async t => {
  const local = await posixCodexFixture(t);
  if (!local) return;
  const npmRoot = path.join(local.root, 'lib/node_modules/@openai/codex');
  await mkdir(path.join(npmRoot, 'bin'), { recursive: true });
  const js = path.join(npmRoot, 'bin/codex.js');
  await writeFile(js, '');
  await mkdir(path.join(local.root, 'npm-bin'));
  const shim = path.join(local.root, 'npm-bin/codex');
  await symlink(js, shim);
  await writeFile(path.join(npmRoot, 'package.json'), '{malformed');
  const first = await local.place('first/codex');
  const second = await local.place('second/codex');
  assert.equal(local.resolve(['npm-bin', 'first', 'second']), first);
  assert.equal(local.resolve(['npm-bin', 'second', 'first']), second);
  assert.equal(local.resolve(['first'], shim), 'native-codex-path-invalid');
  const dataRoot = path.join(local.root, 'data');
  const cache = path.join(dataRoot, 'codex', linuxCodexVersion, 'linux-' + process.arch);
  assert.equal(local.resolve(['npm-bin'], undefined, { cache: true }), 'native-codex-not-found');
  await stateDirectory(cache, dataRoot, true);
  await writeFile(path.join(cache, 'codex'), 'tampered', { mode: 0o700 });
  assert.equal(local.resolve(['npm-bin'], undefined, { cache: true }), 'native-codex-integrity-mismatch');
  assert.equal(local.resolve(['first'], shim, { cache: true }), 'native-codex-path-invalid');
});

test('Linux dependencies include installed tar and classify a missing extractor before downloading', { skip: !linuxNativeTests }, async t => {
  await platform.dependencies();
  const cwd = await fixture(t);
  const original = fs.access;
  const missing = t.mock.method(fs, 'access', (file, mode) => {
    if (file === '/usr/bin/tar') throw Object.assign(new Error('fixture'), { code: 'ENOENT' });
    return original(file, mode);
  });
  syncBuiltinESMExports();
  try {
    const expected = { code: 'platform-dependency-missing', message: 'platform-dependency-missing: Install tar' };
    await assert.rejects(platform.dependencies(), expected);
    await assert.rejects(installLauncherCodex({ dataRoot: path.join(cwd, 'data') }, platform), expected);
    assert.equal(missing.mock.calls.filter(call => call.arguments[0] === '/usr/bin/tar').length, 2);
  } finally {
    missing.mock.restore();
    syncBuiltinESMExports();
  }
});

test('Linux Codex installation rejects an invalid download before extraction and can retry',
  { skip: !linuxNativeTests }, async t => {
    const cwd = await fixture(t);
    const instance = await selectInstance(undefined, cwd, path.join(cwd, 'data'));
    const download = t.mock.method(globalThis, 'fetch', async url => {
      assert.equal(url.origin, 'https://github.com');
      assert.match(url.pathname, new RegExp('/openai/codex/releases/download/rust-v' + linuxCodexVersion + '/'));
      return new Response('invalid archive');
    });
    let releases = 0;
    const adapter = {
      async dependencies() {},
      async lock() { return () => { releases++; }; },
      extractCodex() { assert.fail('An unverified archive must not be extracted'); }
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(installLauncherCodex(instance, adapter), { code: 'native-codex-integrity-mismatch' });
    }
    assert.equal(download.mock.callCount(), 2);
    assert.equal(releases, 2);
  });

test('Windows isolated validator preserves the protected credential file on a port failure',
  { skip: !windows, timeout: 25000 }, async t => {
    const cwd = await fixture(t);
    const dataRoot = path.join(cwd, 'data');
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const configPath = path.join(cwd, 'config.json');
    await writeFile(configPath, JSON.stringify({ port: server.address().port }));
    const instance = await selectInstance(configPath, cwd, dataRoot);
    await ensureState(instance);
    await commitCredentials(instance, platform, { id: credentialId, key: randomBytes(12).toString('hex') }, null);
    const file = path.join(instance.directory, 'tunnel.local.json');
    const before = await readFile(file);
    const terminal = credentialTerminal();
    const rejection = assert.rejects(configure(instance, { firstRun: true, ...terminal }), { code: 'port-conflict' });
    await submitStartupCredentials(terminal);
    await rejection;
    assert.equal((await readFile(file)).equals(before), true);
  });

test('credential records retain the same token and refuse to replace unreadable state', async t => {
  const root = await fixture(t);
  const instance = await selectInstance(undefined, root, path.join(root, 'CodexBridge'));
  await stateDirectory(instance.directory, instance.dataRoot, true);
  assert.equal(await savedCredentials(instance, platform, true), null);
  const token = await savedToken(instance, platform, true);
  assert.equal(await savedToken(instance, platform, true), token);
  const candidate = { id: 'tunnel_' + 'a'.repeat(32), key: 'synthetic-test-data' };
  await commitCredentials(instance, platform, candidate, null);
  const previous = await savedCredentials(instance, platform);
  assert.equal(previous.id, candidate.id);
  assert.equal(previous.key, candidate.key);
  const file = path.join(instance.directory, 'tunnel.local.json');
  if (windows) assert.doesNotMatch(await readFile(file, 'utf8'), /synthetic-test-data/);
  else assert.equal((await import('node:fs/promises').then(fs => fs.stat(file))).mode & 0o777, 0o600);
  await writeFile(file, 'null');
  await assert.rejects(savedCredentials(instance, platform, true), /unsafe-state-file/);
});

test('platform lock keeps ownership after the system lock request exits', { timeout: 30000 }, async t => {
  const root = await fixture(t);
  const directory = path.join(root, 'test-state');
  await mkdir(directory, { mode: 0o700 });
  const file = path.join(directory, 'fixture.lock');
  const unlock = await platform.lock(file);
  try {
    await assert.rejects(platform.lock(file), /instance-busy/);
  } finally { await unlock(); }
  await (await platform.lock(file))();
});

test('Windows listener diagnostics retain only bounded structured fields', () => {
  const line = event => 'codex-bridge-listener-ps ' + JSON.stringify(event);
  const privateText = 'C:\\Users\\Fixture\\private.ps1\nFixtureUser:fixture-secret';
  const error = { stage: 'query-error', elapsedMs: 120, exceptionType: 'Microsoft.Management.Infrastructure.CimException',
    fullyQualifiedErrorId: 'HRESULT 0x80041003,Get-NetTCPConnection', categoryInfo: 'PermissionDenied',
    commandName: 'Get-NetTCPConnection', message: 'Access denied.' };
  const unavailable = { stage: 'query-error', exceptionType: 'System.Management.Automation.CommandNotFoundException',
    fullyQualifiedErrorId: 'CouldNotAutoLoadModule', categoryInfo: 'ObjectNotFound', commandName: null,
    message: 'Listener query command unavailable.' };
  assert.deepEqual(parseListenerDiagnostics(Buffer.from([
    privateText, line({ stage: 'start', cwd: privateText }), line({ stage: 'module', source: privateText }),
    line({ stage: 'query-start' }), line({ ...error, pid: 27, port: 12345, account: privateText }), line(unavailable),
    line({ ...error, elapsedMs: -1, exceptionType: privateText, fullyQualifiedErrorId: privateText,
      categoryInfo: privateText, commandName: privateText, message: privateText }),
    line({ stage: '__proto__', message: privateText }), 'codex-bridge-listener-ps {"stage":"query-end"'
  ].join('\r\n'))), [
    { stage: 'start' }, { stage: 'query-start' }, error, unavailable, { stage: 'query-error' }
  ]);
  assert.deepEqual(parseListenerDiagnostics([
    line({ stage: 'query-end', count: 1, match: 'match', elapsedMs: 7, excess: 'x'.repeat(1024) }),
    line({ stage: 'query-end', count: 0, match: 'no-match', elapsedMs: 9 })
  ].join('\n')), [{ stage: 'query-end', count: 0, match: 'no-match', elapsedMs: 9 }]);
});

test('local listener probes require the actual listening process', { timeout: 45000 }, async t => {
  const http = createServer(socket => socket.end());
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => http.close());
  const { port } = http.address();
  const owner = await platform.identity(process.pid);
  const flag = 'CODEX_BRIDGE_TEST_WINDOWS_LISTENER_DIAGNOSTICS';
  const previous = process.env[flag];
  try {
    if (windows) process.env[flag] = '1';
    assert.equal(await platform.listener(owner, port, owner.image), true);
    assert.equal(await platform.listener({ ...owner, birth: 'earlier' }, port, owner.image), false);
    await new Promise((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
    assert.equal(await platform.listener(owner, port, owner.image), false);
  } finally {
    if (windows && previous === undefined) delete process.env[flag];
    else if (windows) process.env[flag] = previous;
  }
});

test('configuration MCP endpoint authenticates, discovers no tools and rejects task invocations', async t => {
  const token = 'fixture-' + 'a'.repeat(40);
  const http = await validationEndpoint(0, token);
  t.after(() => { http.close(); http.closeAllConnections(); });
  const port = http.address().port;
  const post = (method, params, value = token) => loopback(port, '/mcp', { token: value,
    body: { jsonrpc: '2.0', id: 1, method, params } });
  const initialize = await post('initialize', { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'test', version: '1' } });
  assert.equal(JSON.parse(initialize.text).result.serverInfo.name, 'codex-bridge-connection-validation');
  assert.deepEqual(JSON.parse((await post('tools/list', {})).text).result.tools, []);
  assert.ok(JSON.parse((await post('tools/call', { name: 'codex_turn_start' })).text).error);
  assert.equal((await post('tools/list', {}, 'wrong')).status, 401);
});

test('Runtime status requires matching schema and fresh generation evidence', () => {
  const now = Date.now();
  const recent = new Date(now - 1000).toISOString();
  const started = now - 2000;
  const observation = { component: 'control-plane', snapshot_at: recent, schema_version: 1,
    status: 'ok', state: 'polling', details: { last_success: recent, consecutive_failures: 0 } };
  assert.equal(pollState(observation, started, now).state, 'connected');
  assert.equal(pollState(observation, now, now).state, 'unknown');
  assert.equal(pollState({ ...observation, schema_version: 2 }, started, now).state, 'unknown');
  const failure = { ...observation, status: 'degraded', state: 'backoff',
    details: { last_error: recent, consecutive_failures: 1, http_status: 403, failure_category: 'http_error' } };
  assert.equal(pollState(failure, started, now).state, 'authorization-failed');
  assert.equal(pollState({ ...failure, details: { ...failure.details, http_status: 503 } }, started, now).state, 'retrying');
  assert.equal(runtimeSpec('.', 'linux', 'x64').hashes[1], 'd82fa113e4bc7ab896ff143120b725e588c2f244935e6d315ccea4ee90c03647');
  assert.match(runtimeSpec('.', 'linux', 'arm64').asset, /linux-arm64\.zip$/);
});
