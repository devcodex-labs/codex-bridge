import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { run as runProcess } from '../src/launcher/platform/common.mjs';
import { windows } from '../src/launcher/platform/windows.mjs';
import { runDirectory, stateDirectory, writeExclusive } from '../src/launcher/state.mjs';

async function until(check, timeout = 15000) {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(150);
  } while (Date.now() < end);
  assert.fail('Timed out waiting for verified fixture state');
}

// Only the disposable PowerShell caller joins these Jobs. Keep all Job handles
// open through readiness, then close them by letting the caller exit normally.
async function launchUnderJob(file, policy) {
  const source = `
$ErrorActionPreference = 'Stop'
. "$env:FIXTURE_PLATFORM/windows-job.ps1"
Initialize-BridgeProcessNative
$ambient = [BridgeProcessJob]::CurrentJob()
if ($env:FIXTURE_JOB -in 'deny','nested') { Enter-BridgeJob }
if ($env:FIXTURE_JOB -in 'allow','nested') {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FixtureJob {
    [DllImport("kernel32.dll")] static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] info, int size);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    public static void Enter() {
        var job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        var info = new byte[144];
        BitConverter.GetBytes(0x2800).CopyTo(info, 16); // kill on close, explicit breakaway allowed
        if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, info, info.Length) ||
            !AssignProcessToJobObject(job, GetCurrentProcess())) throw new InvalidOperationException();
    }
}
'@
    [FixtureJob]::Enter()
}
[Console]::SetIn([IO.StringReader]::new((@{path=$env:FIXTURE_FILE} | ConvertTo-Json -Compress)))
& "$env:FIXTURE_PLATFORM/windows.ps1" worker
$ready = Join-Path (Split-Path $env:FIXTURE_FILE) 'ready.json'
$timer = [Diagnostics.Stopwatch]::StartNew()
while (![IO.File]::Exists($ready)) {
    if ($timer.ElapsedMilliseconds -gt 15000) { throw 'No ready signal' }
    Start-Sleep -Milliseconds 100
}
$tree = [IO.File]::ReadAllText($ready) | ConvertFrom-Json
$null = Get-Process -Id $tree.worker,$tree.parent,$tree.child
[Console]::Out.WriteLine($ambient)
`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|systemdrive|comspec|localappdata|appdata|userprofile|programfiles|temp|tmp)$/i.test(key)));
  const { stdout } = await runProcess(await windows.approvalShell(),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', source], {
      timeout: 30000, windowsHide: true, maxBuffer: 16384,
      env: { ...env, FIXTURE_PLATFORM: path.dirname(fileURLToPath(new URL('../src/launcher/platform/windows.ps1', import.meta.url))),
        FIXTURE_FILE: file, FIXTURE_JOB: policy }
    });
  const [dispatch, ambient] = stdout.trim().split(/\r?\n/);
  assert.ok(['none', 'present'].includes(ambient));
  return { ...JSON.parse(dispatch), ambient };
}

const skip = process.platform !== 'win32';
for (const [policy, abrupt] of [['ambient', false], ['ambient', true], ['allow', false], ['allow', true],
  ['deny', false], ['nested', false]]) {
  const restricted = policy === 'deny' || policy === 'nested';
  const outcome = restricted ? 'host cleanup' : abrupt ? 'worker failure' : 'normal stop';
  test(policy === 'ambient' ? 'Windows Job keeps the isolated worker tree after launch and reaps it on ' + outcome
    : `Windows Job worker tree with ${policy} policy and ${outcome}`,
    { skip, timeout: 90000 }, async t => {
      const root = await realpath(await mkdtemp(path.join(tmpdir(), 'bridge-job-')));
      t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
      const instanceId = 'f'.repeat(64);
      const instance = { instanceId, directory: path.join(root, 'instances', instanceId), dataRoot: root };
      const runId = randomUUID();
      const run = runDirectory(instance, runId);
      await stateDirectory(run, root, true);
      const entry = path.join(run, 'fixture.cjs');
      await writeFile(entry, [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "const dir = require('node:path').dirname(process.argv[2]);",
        "setTimeout(() => process.exit(2), 60000);",
        "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });",
        "fs.writeFileSync(dir + '/ready.tmp', JSON.stringify({ worker: process.ppid, parent: process.pid,",
        "  child: child.pid, outerJob: process.env.CODEX_BRIDGE_WINDOWS_OUTER_JOB }));",
        "fs.renameSync(dir + '/ready.tmp', dir + '/ready.json');",
        "setInterval(() => { if (fs.existsSync(dir + '/stop')) {",
        "  child.once('exit', () => { fs.writeFileSync(dir + '/stopped', 'graceful'); process.exit(0); });",
        "  child.kill();",
        "} }, 100);"
      ].join('\n'));
      const file = path.join(run, 'worker.json');
      await writeExclusive(file, { node: await realpath(process.execPath), entry, runId, instanceId,
        environment: { SystemRoot: process.env.SystemRoot, Path: process.env.Path ?? process.env.PATH } });
      let dispatch;
      try {
        dispatch = policy === 'ambient' ? await windows.startManaged(instance, {}, file) : await launchUnderJob(file, policy);
        const ready = await until(async () => JSON.parse(await readFile(path.join(run, 'ready.json'), 'utf8').catch(() => 'null')));
        assert.equal(ready.worker, dispatch.pid);
        assert.ok(['none', 'present'].includes(ready.outerJob));
        if (policy !== 'ambient') await delay(1500);
        if (restricted) {
          assert.equal(ready.outerJob, 'present');
          for (const pid of [ready.worker, ready.parent, ready.child]) await until(async () => !await windows.identity(pid));
          return;
        }
        // A CI runner can supply a further, restrictive ancestor.
        if (policy === 'allow' && dispatch.ambient === 'none') assert.equal(ready.outerJob, 'none');
        const worker = await windows.workerIdentity(dispatch.pid, file);
        assert.equal(worker.birth, dispatch.birth);
        const parent = await windows.identity(ready.parent);
        const child = await windows.identity(ready.child);
        assert.equal(parent.parent, worker.pid);
        assert.equal(child.parent, parent.pid);
        if (abrupt) await windows.stopManaged(instance, { runId, worker });
        else {
          await writeFile(path.join(run, 'stop'), '', { flag: 'wx' });
          await until(() => readFile(path.join(run, 'stopped'), 'utf8').catch(() => null));
        }
        for (const owner of [worker, parent, child]) await until(async () => !await windows.identity(owner.pid));
        if (abrupt) await assert.rejects(readFile(path.join(run, 'stopped')), { code: 'ENOENT' });
      } finally {
        await writeFile(path.join(run, 'stop'), '');
        const worker = dispatch && await windows.workerIdentity(dispatch.pid, file);
        if (worker && worker.birth === dispatch.birth) await windows.stopManaged(instance, { runId, worker });
      }
    });
}

test('Windows releases the exclusive command lock when the holding Node process exits abruptly', { skip, timeout: 35000 }, async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'bridge-lock-exit-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const file = path.join(root, 'command.lock');
  const source = [
    'import { windows } from ' + JSON.stringify(new URL('../src/launcher/platform/windows.mjs', import.meta.url).href) + ';',
    'await windows.lock(process.argv[1]);',
    'process.stdout.write("locked\\n");',
    'setInterval(() => {},1000);'
  ].join('\n');
  const holder = spawn(process.execPath, ['--input-type=module', '-e', source, file],
    { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const done = new Promise(resolve => holder.once('exit', resolve));
  try {
    await new Promise((resolve, reject) => {
      holder.once('error', reject);
      holder.once('exit', () => reject(new Error('Lock holder exited')));
      holder.stdout.once('data', chunk => chunk.toString().trim() === 'locked' ? resolve() : reject(new Error('Lock not held')));
    });
    await assert.rejects(windows.lock(file), /instance-busy/);
  } finally {
    holder.kill();
    await done;
  }
  await (await windows.lock(file, 10000))();
});
