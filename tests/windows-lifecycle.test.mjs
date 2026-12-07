import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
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

const skip = process.platform !== 'win32';
for (const abrupt of [false, true]) {
  test('Windows Job keeps the isolated worker tree after launch and reaps it on ' + (abrupt ? 'worker failure' : 'normal stop'),
    { skip, timeout: 45000 }, async t => {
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
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        "fs.writeFileSync(dir + '/ready.json', JSON.stringify({ parent: process.pid, child: child.pid }));",
        "setInterval(() => { if (fs.existsSync(dir + '/stop')) {",
        "  child.once('exit', () => { fs.writeFileSync(dir + '/stopped', 'graceful'); process.exit(0); });",
        "  child.kill();",
        "} }, 100);"
      ].join('\n'));
      const file = path.join(run, 'worker.json');
      await writeExclusive(file, { node: await realpath(process.execPath), entry, runId, instanceId,
        environment: { SystemRoot: process.env.SystemRoot, Path: process.env.Path ?? process.env.PATH } });
      const dispatch = await windows.startManaged(instance, {}, file);
      const worker = await windows.workerIdentity(dispatch.pid, file);
      assert.equal(worker.birth, dispatch.birth);
      try {
        const ready = await until(async () => JSON.parse(await readFile(path.join(run, 'ready.json'), 'utf8').catch(() => 'null')));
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
        if (await windows.workerIdentity(worker.pid, file)) await windows.stopManaged(instance, { runId, worker });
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
