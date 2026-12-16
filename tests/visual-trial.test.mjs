import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { parseCommand } from '../scripts/cli.mjs';
import { packageFiles } from '../src/deployment.mjs';
import { setup, makeBridge, clientFor, click, open, key, deployment } from './fixtures/visual.mjs';

test('explicit foreground only, package assets and local build snapshot', () => {
  assert.equal(parseCommand(['start', '--visual-trial', '--foreground']).visualTrial, true);
  for (const args of [['start'], ['restart'], ['status'], ['start','--foreground','--visual-trial']]) {
    assert.throws(() => parseCommand([...args, '--visual-trial']));
  }
  assert.ok(!parseCommand(['start','--foreground']).visualTrial);
  for (const file of ['src/visual-trial.mjs','src/trial-chrome.mjs','src/visual-trial.html']) assert.ok(packageFiles.includes(file));
  assert.match(deployment.trialHtml, /default-src 'none'; img-src data:/);
  assert.doesNotMatch(deployment.trialHtml, /ui\/message|fetch\(|localStorage|<input|<textarea/);
  console.log('source candidate', deployment.build.state, deployment.build.sha256);
});

test('discovery, annotations, metadata only, direct SDK cannot authorize itself', async t => {
  const f = await setup(t);
  for (const [trial, expected] of [[undefined,[20,5,4]], [f.trial,[22,6,5]]]) {
    const c = await clientFor(t, f.bridge, trial);
    const { tools } = await c.listTools(), { resources } = await c.listResources();
    assert.deepEqual([tools.length, tools.filter(v => v._meta?.ui?.visibility?.join() === 'app').length, resources.length], expected);
    if (!trial) continue;
    for (const name of [open,click]) assert.deepEqual(tools.find(v => v.name === name).annotations, {
      readOnlyHint: name === open, destructiveHint: false, idempotentHint: name === open, openWorldHint: false });
    const view = await c.callTool({ name: open, arguments: {} });
    assert.equal(view._meta[key].data, 'private-pixels-0');
    assert.deepEqual(view.structuredContent, { state: 'ready' });
    assert.equal(view.content[0].text, JSON.stringify(view.structuredContent));
    assert.ok(!JSON.stringify(view).includes(f.secret));
    for (const args of [{}, { ...f.sign(), url: 'about:blank' }, { ...f.sign(), script: 'invalid' },
      { ...f.sign(), target: 'invalid' }, { ...f.sign(), id: randomUUID() }, { ...f.sign(), frame: randomUUID() },
      f.sign('click', 256, 80), f.sign('click', 100, 71), f.sign('click', 63, 80), f.sign('click', 100, 128)]) {
      const reply = await c.callTool({ name: click, arguments: args });
      assert.ok(reply.isError);
      for (const s of [f.secret, args.frame, args.proof, 'private-pixels']) if (s) assert.ok(!JSON.stringify(reply).includes(s));
    }
    const bad = await c.callTool({ name: click, arguments: { ...f.sign(), x: 161 } });
    assert.ok(bad.isError);
    assert.ok((await c.callTool({ name: click, arguments: f.sign() })).isError);
    assert.equal(f.clicks, 0);
  }
});

test('two clients race, repeated read across mounts cannot mint another grant', async t => {
  const f = await setup(t), first = await clientFor(t, f.bridge, f.trial), second = await clientFor(t, f.bridge, f.trial);
  const args = { name: click, arguments: f.sign() };
  const results = await Promise.all([first.callTool(args), second.callTool(args)]);
  assert.equal(results.filter(r => r.isError).length, 1);
  const read = await second.callTool({ name: open, arguments: { id: args.arguments.id } });
  assert.deepEqual(read.structuredContent, { state: 'done' });
  assert.equal(read._meta[key].data, 'private-pixels-1');
  assert.notEqual(read._meta[key].frame, args.arguments.frame);
  assert.ok((await first.callTool(args)).isError);
  assert.equal(f.clicks, 1);
});

for (const reason of ['expire','revoke','disconnect','generation','device','epoch','cancel','unknown']) {
  test('consume fence and no replay: ' + reason, async t => {
    const abort = new AbortController();
    const f = await setup(t, { before(x) {
      if (reason === 'expire') x.time += 300000;
      if (reason === 'revoke') x.lines.emit('line', 'trial revoke');
      if (reason === 'disconnect') x.bridge.connection.emit('disconnected');
      if (reason === 'generation') x.current = makeBridge();
      if (reason === 'device') x.bridge.deviceId = 'c'.repeat(64);
      if (reason === 'epoch') x.bridge.epoch = 'next';
      if (reason === 'cancel') abort.abort();
    }, after() { if (reason === 'unknown') throw Error('lost response'); } });
    await assert.rejects(f.trial.click(f.bridge, f.sign(), abort.signal));
    await assert.rejects(f.trial.click(f.bridge, f.sign()));
    assert.equal(f.clicks, reason === 'unknown' ? 1 : 0);
    if (reason === 'unknown') {
      assert.equal(f.closed, 1);
      const c = await clientFor(t, f.bridge, f.trial);
      const receipt = await c.callTool({ name: open, arguments: { id: f.sign().id } });
      assert.deepEqual(receipt.structuredContent, { state: 'unknown' });
      assert.equal(receipt._meta, undefined);
      assert.equal(f.clicks, 1);
    }
    await f.trial.stop();
    assert.equal(f.closed, 1);
    assert.equal(f.trial.active(f.bridge), false);
  });
}

test('signed revoke consumes the same opportunity, no browser effect', async t => {
  const f = await setup(t);
  assert.throws(() => f.trial.read(makeBridge()));
  assert.throws(() => f.trial.read(f.bridge, randomUUID()));
  const c = await clientFor(t, f.bridge, f.trial);
  const r = await c.callTool({ name: click, arguments: f.sign('revoke', 0, 0) });
  assert.deepEqual(r.structuredContent, { state: 'revoked' });
  assert.equal(f.closed, 1);
  assert.equal(f.clicks, 0);
  await assert.rejects(f.trial.click(f.bridge, f.sign()));
  const other = await clientFor(t, f.bridge, f.trial);
  assert.equal((await other.listTools()).tools.length, 20);
});

test('absolute expiry retires the original scope permanently, local status does not print the code again', async t => {
  const f = await setup(t);
  f.lines.emit('line', 'trial status');
  assert.match(f.status, /ready/);
  const { expires } = f.trial.read(f.bridge).snapshot;
  f.time = expires;
  assert.throws(() => f.trial.read(f.bridge));
  f.time -= 1000;
  await assert.rejects(f.trial.click(f.bridge, f.sign()));
  await f.trial.stop();
  assert.equal(f.closed, 1);
  assert.equal(f.clicks, 0);
});
