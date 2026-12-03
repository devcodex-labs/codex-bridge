import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs, { access, mkdir, mkdtemp, readFile, realpath, rename, writeFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createServer } from 'node:net';
import { spawnAppServer } from '../src/app-server.mjs';
import { executableDigest, resolveCodexExecutable, verifyNativeExecutable } from '../src/codex-executable.mjs';
import { inspectChrome } from '../scripts/chrome-doctor.mjs';
import { callMethods, queryMethods } from '../src/boundary.mjs';

const entry = fileURLToPath(new URL('../src/index.mjs', import.meta.url));
const token = randomBytes(32).toString('base64url');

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
  put('ClientRequest.json', { oneOf: [{ properties: { method: { const: 'thread/read' }, params: { type: 'object', properties: { threadId: {type: 'string'}, includeTurns: {type: 'boolean'} } } } }] });
  put('ServerRequest.json', { oneOf: [] });
  put('ServerNotification.json', { oneOf: [] });
  put('v1/InitializeResponse.json', { type: 'object', required: ['userAgent'], properties: { userAgent: { type: 'string' } } });
  put('v2/ThreadReadResponse.json', object);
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
    assert.equal(status.result.defaultReasoningEffort, defaultReasoningEffort ?? null);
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
