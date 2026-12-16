// Opt in explicitly with npm run test:visual. No live Bridge, Tunnel or existing browser.
import { test as runTest } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { owned, evaluate } from './fixtures/visual-browser.mjs';
import { scope, setup } from './fixtures/visual.mjs';
import { checkCard } from './fixtures/visual-card.mjs';

const test = process.env.npm_lifecycle_event === 'test:visual' ? runTest : runTest.skip;

for (const mode of ['touch', 'mouse', 'return']) test('isolated browser handoff and ' + mode, async t => {
  const target = await owned(t);
  await checkCard(t, mode, await setup(t, target), target);
});

test('real replacement document cannot be clicked even at identical URL', async t => {
  const target = await owned(t);
  const f = await setup(t, target);
  const before = (await target.send('Page.getFrameTree')).frameTree.frame;
  await target.send('Page.navigate', { url: before.url });
  for (let i = 0; i < 40; i++) {
    if ((await target.send('Page.getFrameTree')).frameTree.frame.loaderId !== before.loaderId) break;
    await wait(50);
  }
  assert.ok((await target.send('Page.getFrameTree')).frameTree.frame.loaderId !== before.loaderId);
  f.approve();
  await assert.rejects(f.request(f.args));
  assert.deepEqual(f.releases, ['returned']);
});

test('changed real viewport invalidates the frame before any dispatch', async t => {
  const target = await owned(t);
  const f = await setup(t, target);
  await target.send('Emulation.setDeviceMetricsOverride', { width: 340, height: 160, mobile: false, deviceScaleFactor: 1 });
  f.approve();
  await assert.rejects(f.request(f.args));
  assert.deepEqual(f.releases, ['returned']);
});

test('concurrent attempts, expiration and delayed reads cannot reverse confirmation', async t => {
  const target = await owned(t), f = await setup(t, target);
  f.approve();
  const original = (await target.send('Page.getFrameTree')).frameTree.frame;
  const results = await Promise.allSettled([f.request(f.args), f.request(f.args)]);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled','rejected']);
  assert.equal(results.find(r => r.value).value.state, 'done');
  const final = (await target.send('Page.getFrameTree')).frameTree.frame;
  assert.ok(final.loaderId === original.loaderId && final.id === original.id && final.url === original.url);
  assert.equal(await evaluate(target, 'document.querySelector("details").open'), true);
  const captured = await target.send('Page.captureScreenshot', { format: 'png', fromSurface: true,
    clip: { x: 0, y: 0, width: 360, height: 240, scale: 1 } });
  assert.ok(captured.data === results.find(r => r.value).value.frame.data);
  t.mock.method(Date, 'now', () => f.expires + 1);
  const read = { ...scope, id: f.args.id };
  assert.deepEqual(await f.request(read), { state: 'done' });
  await assert.rejects(async () => f.request(f.args));
  assert.deepEqual(f.releases, ['done']);
});

test('a revoked transfer cannot be revived from the original frame', async t => {
  const target = await owned(t), f = await setup(t, target);
  f.approve();
  f.stop();
  await assert.rejects(async () => f.request(f.args));
  assert.deepEqual(f.releases, ['returned']);
});

test('forms are refused before initial capture even with owner consent', async t => {
  const target = await owned(t);
  const send = WebSocket.prototype.send;
  let captures = 0;
  t.mock.method(WebSocket.prototype, 'send', function (data) {
    if (JSON.parse(data).method === 'Page.captureScreenshot') captures++;
    send.call(this, data);
  });
  await assert.rejects(setup(t, target, '<details><summary>Title</summary><input></details>'), /handoff unavailable/);
  assert.equal(captures, 0);
});

test('lost request after Chrome dispatch stays unknown and sends exactly once', async t => {
  const target = await owned(t), f = await setup(t, target), request = new AbortController();
  const send = WebSocket.prototype.send;
  let count = 0;
  t.mock.method(WebSocket.prototype, 'send', function (data) {
    const message = JSON.parse(data);
    send.call(this, data);
    if (message.method === 'Runtime.callFunctionOn' && message.params.arguments.length === 3) {
      count++;
      request.abort();
    }
  });
  f.approve();
  await assert.rejects(f.request(f.args, request.signal));
  assert.deepEqual(await f.request({ ...scope, id: f.args.id }), { state: 'unknown' });
  await assert.rejects(f.request(f.args));
  assert.equal(count, 1);
  assert.deepEqual(f.releases, ['unknown']);
});

test('expiry before action clears pixels and prevents dispatch', async t => {
  const target = await owned(t), f = await setup(t, target);
  t.mock.method(Date, 'now', () => f.expires);
  f.approve();
  await assert.rejects(f.request(f.args));
  await assert.rejects(f.request({ ...scope, id: f.args.id }));
  assert.equal(await evaluate(target, 'document.querySelector("details").open'), false);
});
