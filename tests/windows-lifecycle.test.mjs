import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('Windows managed lifecycle owns real processes and survives the calling PowerShell exit', {
  skip: process.platform !== 'win32',
  timeout: 240_000
}, async t => {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'codex-bridge-lifecycle-')));
  const scripts = join(root, 'scripts');
  const data = join(root, 'data');
  const src = join(root, 'src');
  const instance = randomBytes(32).toString('hex');
  const directory = join(data, 'instances', instance);
  await Promise.all([scripts, src, directory].map(dir => fs.mkdir(dir, { recursive: true })));
  const port = await freePort();
  const configuration = join(root, 'test config.json');
  await fs.writeFile(configuration, JSON.stringify({ port, instanceId: instance, dataRoot: data, configPath: configuration }));
  await fs.writeFile(join(root, 'package.json'), JSON.stringify({ version: '1.0.1', scripts: { start: 'node scripts/start.mjs' } }));
  for (const file of ['cli.mjs', 'start.mjs', 'windows-lifecycle.ps1', 'windows-autostart.ps1']) {
    await fs.copyFile(new URL('../scripts/' + file, import.meta.url), join(scripts, file));
  }
  let launcher = (await fs.readFile(new URL('../scripts/start-windows.ps1', import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
  const failureFile = join(root, 'fixture-error.txt');
  const windowFailure = join(root, 'window-error.txt');
  const pause = join(root, 'pause-before-record');
  const locked = join(root, 'launcher-locked');
  const replace = (from, to) => {
    assert.equal(launcher.split(from).length, 2, from);
    launcher = launcher.replace(from, () => to);
  };
  // Use the real supervisor, console, Job Object, CLI and loopback sockets. The
  // application servers and pinned Runtime identity are local substitutes.
  replace("    $spec = Get-TunnelRuntimeSpec $StateDirectory\n    $version",
    "    return $node\n    $version");
  replace('    $port = $config.port\n    $endpoint =', `    if ($ManagedRun -and (Test-Path -LiteralPath '${pause.replaceAll("'", "''")}')) {
        [IO.File]::WriteAllText('${locked.replaceAll("'", "''")}', '')
        while (Test-Path -LiteralPath '${pause.replaceAll("'", "''")}') { Start-Sleep -Milliseconds 50 }
    }
    $port = $config.port
    $endpoint =`);
  replace('                & $npm ci --ignore-scripts --no-audit --no-fund',
    "                throw 'The lifecycle fixture must never install dependencies.'");
  replace('    $start = [Diagnostics.ProcessStartInfo]::new($Spec.path)',
    '    $start = [Diagnostics.ProcessStartInfo]::new($node)\n' +
    "    $RuntimeArguments = @((Join-Path $project 'src/fixture.mjs'), 'runtime', $HealthFile)");
  replace('    $before = Get-TunnelListenerIdentity $healthPort $Spec $HealthFile $BridgePort',
    '    $listener = Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort $healthPort\n' +
    "    $before = @{ state = 'match'; id = $listener.OwningProcess; started = $listener.CreationTime }");
  replace('    $after = Get-TunnelListenerIdentity $healthPort $Spec $HealthFile $BridgePort',
    '    $listener = Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort $healthPort\n' +
    "    $after = @{ state = 'match'; id = $listener.OwningProcess; started = $listener.CreationTime }");
  replace('function Get-DeploymentProbe([string]$Node, $Config, [switch]$WithChrome) {',
    'function Get-DeploymentProbe([string]$Node, $Config, [switch]$WithChrome) {\n' +
    "    return @{ bridgeVersion = '1.0.1'; build = @{ mode = 'package'; state = 'package-match'; sha256 = 'fixture' }; native = @{ version = 'fixture'; sha256 = 'fixture' } }");
  replace('    if ($managed -and $stopEvent) {',
    `    if ($ManagedRun) { [IO.File]::WriteAllText('${failureFile.replaceAll("'", "''")}', $_.Exception.Message) }
    if ($managed -and $stopEvent) {`);
  await fs.writeFile(join(scripts, 'start-windows.ps1'), launcher);
  const fixture = `
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { windowConfirmation } from ${JSON.stringify(new URL('../src/index.mjs', import.meta.url).href)};
const config = ${JSON.stringify(configuration)};
const [mode, target] = process.argv.slice(2);
if (mode === '--launcher-config') {
  console.log(readFileSync(target, 'utf8'));
} else if (mode === '--package-check') {
  console.log('{"state":"package-match"}');
} else if (mode === 'runtime') {
  const server = createServer((_req, res) => res.end('ready'));
  server.listen(0, '127.0.0.1', () => writeFileSync(target, 'http://127.0.0.1:' + server.address().port));
} else {
  const { port, instanceId } = JSON.parse(readFileSync(config, 'utf8'));
  writeFileSync(${JSON.stringify(join(root, 'console.json'))}, JSON.stringify({
    stdin: !!process.stdin.isTTY, stderr: !!process.stderr.isTTY,
    usesWindowHelper: !!process.env.CODEX_BRIDGE_LOCAL_APPROVAL_PWSH
  }));
  console.log('synthetic Bridge startup');
  const helper = readFileSync(new URL(${JSON.stringify(new URL('../scripts/local-approval.ps1', import.meta.url).href)})).toString('base64');
  const confirm = windowConfirmation(x => x, process.env.CODEX_BRIDGE_LOCAL_APPROVAL_PWSH, helper, (file, args, options, callback) => {
    const child = execFile(file, args, options, (error, stdout, stderr) => {
      if (stderr) writeFileSync(${JSON.stringify(windowFailure)}, stderr);
      callback(error, stdout, stderr);
    });
    const end = child.stdin.end.bind(child.stdin);
    child.stdin.end = (input, ...rest) => {
      const title = 'Codex Bridge | Local approval ' + JSON.parse(input.slice(input.indexOf('\\n') + 1)).nonce.slice(0, 8);
      writeFileSync(${JSON.stringify(join(root, 'fixture-window.json'))}, JSON.stringify({ pid: child.pid, title }));
      return end(input, ...rest);
    };
    return child;
  });
  createServer((req, res) => {
    if (req.headers['x-codex-bridge-token'] !== process.env.CODEX_BRIDGE_TOKEN) {
      res.writeHead(403).end();
    } else if (req.url === '/fixture-exit') {
      res.end('exiting', () => process.exit(17));
    } else if (req.url === '/fixture-task') {
      res.end('isolated task complete');
    } else if (req.url === '/fixture-approval' || req.url === '/fixture-approval-timeout') {
      const wait = req.url.endsWith('timeout') ? 4500 : 18000;
      confirm({ method: 'synthetic action', expiresAt: Date.now() + wait, signal: new AbortController().signal })
        .then(allowed => res.end(JSON.stringify({ allowed })));
    } else {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: { structuredContent: {
        result: { ready: true, bridgeVersion: '1.0.1', codexVersion: 'fixture',
          nativeIdentity: { sha256: 'fixture' },
          build: { instanceId, mode: 'package', state: 'package-match', sha256: 'fixture' } }
      } } }));
    }
  }).listen(port, '127.0.0.1');
}
`;
  await Promise.all(['index.mjs', 'fixture.mjs'].map(file => fs.writeFile(join(src, file), fixture)));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(path|pathext|systemroot|systemdrive|windir|comspec|programfiles|programfiles\(x86\))$/i.test(name)));
  Object.assign(env, {
    LOCALAPPDATA: data, APPDATA: data, USERPROFILE: root, TEMP: root, TMP: root,
    CODEX_BRIDGE_TOKEN: randomBytes(32).toString('base64url'), CONTROL_PLANE_API_KEY: 'synthetic',
    CONTROL_PLANE_TUNNEL_ID: 'tunnel_' + 'a'.repeat(32),
    npm_config_userconfig: join(root, 'npm-user.conf'), npm_config_globalconfig: join(root, 'npm-global.conf'),
    npm_config_cache: join(root, 'npm-cache'), npm_config_offline: 'true'
  });
  const sdk = join(root, 'node_modules', '@modelcontextprotocol', 'sdk');
  const lock = '{}\n';
  await fs.mkdir(sdk, { recursive: true });
  await Promise.all([
    fs.writeFile(join(root, 'package-lock.json'), lock),
    fs.writeFile(join(sdk, 'package.json'), '{}'),
    fs.writeFile(join(root, 'node_modules', '.codex-bridge-lock'), createHash('sha256').update(lock).digest('hex').toUpperCase()),
    fs.writeFile(env.npm_config_userconfig, ''), fs.writeFile(env.npm_config_globalconfig, '')
  ]);
  const cli = join(scripts, 'cli.mjs');
  const run = (file, args) => new Promise(resolve => {
    execFile(file, args, { env, cwd: root, windowsHide: true, timeout: 130_000 }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr: stderr || error?.message || '' }));
  });
  const command = (...args) => run(process.execPath, [cli, ...args, '--config', 'test config.json']);
  const recordFile = join(directory, 'lifecycle.json');
  const record = async () => JSON.parse(await fs.readFile(recordFile, 'utf8'));
  const notListening = async (listenerPort = port) => {
    const deadline = Date.now() + 5000;
    while (true) {
      try { assert.ok((await fetch('http://127.0.0.1:' + listenerPort)).status); }
      catch (error) { if (error instanceof TypeError) return; throw error; }
      if (Date.now() > deadline) assert.fail('The fixture Bridge listener did not exit');
      await delay(100);
    }
  };
  t.after(async () => {
    const stop = await command('stop');
    assert.equal(stop.code, 0, stop.stderr);
    await notListening();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const callerResult = join(root, 'caller.json');
  const sourceStart = `
    $interactive = ![Console]::IsInputRedirected -and ![Console]::IsErrorRedirected
    $messages = npm.cmd run start -- --config 'test config.json'
    $code = $LASTEXITCODE
    @{ interactive = $interactive; messages = $messages } | ConvertTo-Json | Set-Content -LiteralPath '${callerResult.replaceAll("'", "''")}'
    exit $code`;
  const encoded = Buffer.from(sourceStart, 'utf16le').toString('base64');
  const parent = await run('pwsh.exe', ['-NoProfile', '-Command',
    `$shell = (Get-Process -Id $PID).Path
    $caller = Start-Process -FilePath $shell -ArgumentList '-NoProfile -EncodedCommand ${encoded}' -PassThru
    $caller.WaitForExit()
    exit $caller.ExitCode`]);
  assert.equal(parent.code, 0, parent.stderr + await fs.readFile(failureFile, 'utf8').catch(() => ''));
  const caller = JSON.parse(await fs.readFile(callerResult, 'utf8'));
  assert.equal(caller.interactive, true);
  assert.match(caller.messages.join('\n'), /Started successfully in the background.*close this terminal/);
  const first = await record();
  assert.equal(first.phase, 'ready');
  const console = JSON.parse(await fs.readFile(join(root, 'console.json'), 'utf8'));
  assert.equal(console.usesWindowHelper, true);
  const processIds = [first.pid, first.bridge.pid, first.runtime.pid];
  assert.ok(processIds.every(id => Number.isInteger(id) && id > 0));
  const noVisibleConsole = await run('pwsh.exe', ['-NoProfile', '-Command', `
    Add-Type @'
using System;
using System.Runtime.InteropServices;
public class FixtureConsole {
    [DllImport("kernel32.dll")] static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AttachConsole(int pid);
    [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    public static bool Hidden(int pid) {
        FreeConsole();
        if (!AttachConsole(pid)) return Marshal.GetLastWin32Error() == 6;
        try { return !IsWindowVisible(GetConsoleWindow()); }
        finally { FreeConsole(); }
    }
}
'@
    foreach ($ownedPid in @(${processIds.join(',')})) {
        if (![FixtureConsole]::Hidden($ownedPid)) { exit 1 }
    }
    exit 0`]);
  assert.equal(noVisibleConsole.code, 0, noVisibleConsole.stderr);
  const status = await command('status');
  assert.equal(status.code, 0);
  assert.match(status.stdout, /ready locally/);
  assert.match(status.stdout, /Auto-start: not enabled/);
  const fixtureCall = route => fetch('http://127.0.0.1:' + port + route, {
    headers: { 'X-Codex-Bridge-Token': env.CODEX_BRIDGE_TOKEN }
  });
  assert.equal(await (await fixtureCall('/fixture-task')).text(), 'isolated task complete');
  if (!process.env.CI) {
    const marker = join(root, 'fixture-window.json');
    for (let index = 0; index < 2; index++) {
      const reply = fixtureCall('/fixture-approval');
      let owned;
      for (let attempt = 0; ; attempt++) {
        owned = await fs.readFile(marker, 'utf8').then(JSON.parse, () => null);
        if (owned) break;
        assert.ok(attempt < 100, 'Window helper did not start');
        await delay(50);
      }
      assert.match(owned.title, /^Codex Bridge \| Local approval [0-9a-f]{8}$/);
      assert.ok(Number.isInteger(owned.pid) && owned.pid > 0);
      assert.deepEqual(await (await fixtureCall('/fixture-approval')).json(), { allowed: false });
      const close = await run('pwsh.exe', ['-NoProfile', '-Command', `
        Add-Type @'
using System;
using System.Runtime.InteropServices;
public class FixtureApprovalWindow {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindow(string type, string title);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr wparam, IntPtr lparam);
    public static bool Close(int owner, string title) {
        var window = FindWindow(null, title);
        return window != IntPtr.Zero && GetWindowThreadProcessId(window, out var pid) != 0 &&
            pid == owner && PostMessage(window, 0x10, IntPtr.Zero, IntPtr.Zero);
    }
}
'@
        for ($i = 0; $i -lt 100; $i++) {
          if ([FixtureApprovalWindow]::Close(${owned.pid}, '${owned.title}')) { exit 0 }
          Start-Sleep -Milliseconds 100
        }
        exit 3`]);
      const decision = await (await reply).json();
      assert.equal(close.code, 0, close.stderr + await fs.readFile(windowFailure, 'utf8').catch(() => ''));
      assert.deepEqual(decision, { allowed: false });
      await fs.unlink(marker);
      assert.equal(await (await fixtureCall('/fixture-task')).text(), 'isolated task complete');
    }
    const timeout = await fixtureCall('/fixture-approval-timeout');
    assert.deepEqual(await timeout.json(), { allowed: false });
    await fs.unlink(marker);
    assert.equal((await command('status')).code, 0);
  }
  const again = await command('start');
  assert.equal(again.code, 0);
  assert.match(again.stdout, /Already running.*No new instance/);
  assert.equal((await record()).run, first.run);
  assert.match((await command('logs')).stdout, /ready/);
  const restart = await command('restart');
  assert.equal(restart.code, 0, restart.stderr);
  assert.notEqual((await record()).run, first.run);
  let current = await record();
  // Startup returns before the observer's initial lifecycle update. Settle that
  // write before making the deliberately stale record in this test.
  for (let attempt = 0; !current.controlPlane; attempt++) {
    assert.ok(attempt < 100, 'The post-start control-plane observation was not recorded');
    await delay(100);
    current = await record();
  }
  const currentBytes = await fs.readFile(recordFile, 'utf8');
  // A stale start time cannot control even an existing PID.
  try {
    await fs.writeFile(recordFile, JSON.stringify({ ...current, started: current.started - 10_000_000 }));
    assert.equal((await command('status')).code, 1);
    assert.equal((await command('stop')).code, 1);
  } finally { await fs.writeFile(recordFile, currentBytes); }
  assert.equal((await command('status')).code, 0);
  // The authenticated fixture endpoint exits only this test's Bridge process.
  const runtimePort = Number(new URL(await fs.readFile(join(directory, 'health-url'), 'utf8')).port);
  const exit = await fetch('http://127.0.0.1:' + port + '/fixture-exit', {
    headers: { 'X-Codex-Bridge-Token': env.CODEX_BRIDGE_TOKEN }
  });
  assert.equal(await exit.text(), 'exiting');
  await notListening();
  await notListening(runtimePort);
  for (let attempt = 0; ; attempt++) {
    const status = await command('status');
    assert.equal(status.code, 1, status.stderr);
    if (status.stdout.includes('not running')) break;
    assert.ok(attempt < 5, status.stdout);
    await delay(150);
  }
  const concurrent = await Promise.all([command('start'), command('start')]);
  assert.ok(concurrent.some(result => result.code === 0), JSON.stringify(concurrent));
  assert.equal((await command('status')).code, 0);
  assert.equal((await command('stop')).code, 0);
  await notListening();
  await fs.writeFile(pause, '');
  const pausedStart = command('start');
  try {
    for (let attempt = 0; ; attempt++) {
      if (await fs.access(locked).then(() => true, () => false)) break;
      assert.ok(attempt < 140, 'Supervisor never reached the held launcher lock');
      await delay(50);
    }
    const prematureStop = await command('stop');
    assert.equal(prematureStop.code, 1, prematureStop.stdout + prematureStop.stderr);
    assert.match(prematureStop.stderr, /starting|busy/i);
    const prematureRestart = await command('restart');
    assert.equal(prematureRestart.code, 1, prematureRestart.stdout + prematureRestart.stderr);
    assert.match(prematureRestart.stderr, /starting|busy/i);
  } finally {
    await fs.unlink(pause);
    await pausedStart;
  }
  assert.equal((await command('stop')).code, 0);
  await notListening();
  await fs.unlink(locked);
  await fs.writeFile(pause, '');
  const resumedStart = command('start');
  let lateStop;
  try {
    for (let attempt = 0; ; attempt++) {
      if (await fs.access(locked).then(() => true, () => false)) break;
      assert.ok(attempt < 140, 'Supervisor never reached the second startup barrier');
      await delay(50);
    }
    lateStop = command('stop');
    await delay(500);
  } finally {
    await fs.unlink(pause);
    await resumedStart;
    if (lateStop) assert.equal((await lateStop).code, 0);
  }
  await notListening();
  const conflict = createServer().listen(port, '127.0.0.1');
  try {
    await new Promise((resolve, reject) => conflict.once('listening', resolve).once('error', reject));
    assert.equal((await command('start')).code, 1);
    assert.equal(conflict.listening, true);
    assert.match((await command('logs')).stdout, /startup-failed/);
  } finally { await new Promise(resolve => conflict.close(resolve)); }
});
