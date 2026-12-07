import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { parseCommand } from '../scripts/cli.mjs';
import { filteredEnvironment } from '../src/app-server.mjs';
import { runCommand } from '../src/launcher/commands.mjs';
import { editConfig, LauncherError, loadInstanceConfig, selectInstance } from '../src/launcher/config.mjs';
import { collectCredentials, commitCredentials, savedCredentials, savedToken } from '../src/launcher/credentials.mjs';
import { platform } from '../src/launcher/platform/index.mjs';
import { launchRuntime, loopback, pollState, runtimeEnvironment, runtimeSpec } from '../src/launcher/runtime.mjs';
import { stateDirectory } from '../src/launcher/state.mjs';
import { configure, ensureState, inspectInstance } from '../src/launcher/supervisor.mjs';
import { validationEndpoint } from '../src/launcher/validation.mjs';

const bin = fileURLToPath(new URL('../scripts/cli.mjs', import.meta.url));
const windows = process.platform === 'win32';
async function fixture(t) {
  const location = windows ? tmpdir() : homedir();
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
  assert.deepEqual(filteredEnvironment({ ...source, ...env(source), PATH: 'fixture' }), { PATH: 'fixture',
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

test('configuration selection survives default creation, broken JSON and port changes', async t => {
  const root = await fixture(t);
  const data = path.join(root, 'CodexBridge');
  const orig = await selectInstance(undefined, root, data);
  assert.equal((await loadInstanceConfig(orig)).sandbox, 'read-only');
  await writeFile(path.join(root, 'config.local.json'), '{"port":7654}');
  assert.equal((await loadInstanceConfig(orig)).port, 8765);
  const editor = { findEditor: () => 'fixture', openEditor: (_, file) => assert.equal(file, orig.configPath) };
  await editConfig(orig, editor);
  const content = await readFile(orig.configPath, 'utf8');
  assert.equal(JSON.parse(content).sandbox, 'danger-full-access');
  await editConfig(orig, editor);
  assert.equal(await readFile(orig.configPath, 'utf8'), content);
  const explicit = await selectInstance(orig.configPath, root, data);
  assert.equal(explicit.instanceId, orig.instanceId);
  const custom = await selectInstance('./custom.json', root, data);
  await writeFile(custom.configPath, '{"port":9345}');
  assert.equal((await selectInstance(custom.configPath, root, data)).instanceId, custom.instanceId);
  await writeFile(custom.configPath, '{"port":9123}');
  assert.equal((await loadInstanceConfig(custom)).port, 9123);
  await writeFile(custom.configPath, '{');
  await assert.rejects(loadInstanceConfig(custom), /Cannot read/);
  assert.equal((await selectInstance(custom.configPath, root, data)).instanceId, custom.instanceId);
  await link(custom.configPath, path.join(root, 'alias.json'));
  await assert.rejects(selectInstance(custom.configPath, root, data), /one hard link/);
  await assert.rejects(selectInstance('tunnel.local.json', root, data), /Bridge configuration file/);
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
  validationError, configureEnv = {} } = {}) {
  const cwd = await fixture(t);
  const dataRoot = path.join(cwd, 'data');
  const terminal = credentialTerminal(tty, tty);
  const events = [];
  const secrets = new Map();
  const adapter = {
    async lock() { return () => events.push('unlock'); },
    async inspectAutostart() { return 'disabled'; },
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
    }
  };
  const instance = await selectInstance(undefined, cwd, dataRoot);
  if (withCredentials) {
    await ensureState(instance);
    await savedToken(instance, adapter, true);
    await commitCredentials(instance, adapter, { id: credentialId, key: randomBytes(12).toString('hex') }, null);
  }
  const context = { deployment: { installed: false, build: { state: 'clean' } }, cwd, dataRoot, adapter, io, operations };
  return { cwd, terminal, events, stdout: () => standardOutput,
    credentialBytes: () => readFile(path.join(instance.directory, 'tunnel.local.json')),
    command: (name = 'start', options = {}) => runCommand({ name, ...options }, context) };
}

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
  assert.match(local.terminal.screen(), /npm run status \| npm run logs \| npm run stop/);
  assert.equal(JSON.parse(local.stdout()).controlPlane, 'connected');
  assert.doesNotMatch(local.stdout() + local.terminal.screen(), /chatgpt|connector/i);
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

test('local listener probes require the actual listening process', { timeout: 30000 }, async t => {
  const http = createServer(socket => socket.end());
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => http.close());
  const owner = await platform.identity(process.pid);
  assert.equal(await platform.listener(owner, http.address().port, owner.image), true);
  assert.equal(await platform.listener({ ...owner, birth: 'earlier' }, http.address().port, owner.image), false);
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
  assert.ok(JSON.parse((await post('tools/call', { name: 'codex_call' })).text).error);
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
