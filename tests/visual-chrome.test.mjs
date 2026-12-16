// Opt in explicitly with npm run test:visual. No live Bridge, Tunnel or existing browser.
import { test as runTest } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { owned, evaluate, disclosureFor } from './fixtures/visual-browser.mjs';
import { exchange } from './fixtures/page-session.mjs';

const test = process.env.npm_lifecycle_event === 'test:visual' ? runTest : runTest.skip;

async function take(t, target) {
  const view = await disclosureFor(target);
  let held = true;
  const { page, open, result, request } = exchange(t, async () => ({
    current: () => held,
    release() { held = false; },
    use: fn => fn(view, () => assert.ok(held))
  }));
  const perform = args => page.perform(args, () => {});
  const card = await open();
  const taken = await perform({ action: 'take', ticket: card.token });
  // A duplexPair can deliver the frame synchronously, before show() resumes
  // and arms the next read. Real card input arrives in a later I/O turn.
  await new Promise(resolve => setImmediate(resolve));
  const [l, top, w, h] = taken.frame.controls[0];
  return {
    expires: taken.expires, request,
    select: () => perform({ action: 'select', ticket: taken.token, x: Math.floor(l+w/2), y: Math.floor(top+h/2) }),
    release: (token = taken.token) => perform({ action: 'return', ticket: token }),
    async receipt() {
      const reply = JSON.parse((await result).content[0].text);
      assert.equal(held, false);
      return reply;
    }
  };
}

test('real replacement document cannot be clicked even at identical URL', async t => {
  const target = await owned(t);
  const f = await take(t, target);
  const before = (await target.send('Page.getFrameTree')).frameTree.frame;
  await target.send('Page.navigate', { url: before.url });
  for (let i = 0; i < 40; i++) {
    if ((await target.send('Page.getFrameTree')).frameTree.frame.loaderId !== before.loaderId) break;
    await wait(50);
  }
  assert.ok((await target.send('Page.getFrameTree')).frameTree.frame.loaderId !== before.loaderId);
  await assert.rejects(f.select());
  assert.equal((await f.receipt()).confirmed, 0);
});

test('changed real viewport invalidates the frame before any dispatch', async t => {
  const target = await owned(t);
  const f = await take(t, target);
  await target.send('Emulation.setDeviceMetricsOverride', { width: 340, height: 160, mobile: false, deviceScaleFactor: 1 });
  await assert.rejects(f.select());
  assert.equal((await f.receipt()).confirmed, 0);
});

test('concurrent attempts, expiration and delayed reads cannot reverse confirmation', async t => {
  const target = await owned(t), f = await take(t, target);
  const original = (await target.send('Page.getFrameTree')).frameTree.frame;
  const results = await Promise.allSettled([f.select(), f.select()]);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled','rejected']);
  const changed = results.find(r => r.value).value;
  assert.equal(changed.state, 'changed');
  const final = (await target.send('Page.getFrameTree')).frameTree.frame;
  assert.ok(final.loaderId === original.loaderId && final.id === original.id && final.url === original.url);
  assert.equal(await evaluate(target, 'document.querySelector("details").open'), true);
  const captured = await target.send('Page.captureScreenshot', { format: 'png', fromSurface: true,
    clip: { x: 0, y: 0, width: 360, height: 240, scale: 1 } });
  assert.ok(captured.data === changed.frame.data);
  await assert.rejects(f.select());
  assert.equal((await f.release(changed.token)).state, 'returned');
  t.mock.method(Date, 'now', () => f.expires + 1);
  await assert.rejects(f.select());
  assert.equal((await f.receipt()).confirmed, 1);
});

test('a revoked transfer cannot be revived from the original frame', async t => {
  const target = await owned(t), f = await take(t, target);
  assert.equal((await f.release()).state, 'returned');
  await assert.rejects(f.select());
  assert.equal((await f.receipt()).confirmed, 0);
});

test('forms are refused before initial capture even with owner consent', async t => {
  const target = await owned(t);
  const send = WebSocket.prototype.send;
  let captures = 0;
  t.mock.method(WebSocket.prototype, 'send', function (data) {
    if (JSON.parse(data).method === 'Page.captureScreenshot') captures++;
    send.call(this, data);
  });
  await assert.rejects(disclosureFor(target, '<details><summary>Title</summary><input></details>'), /Visual handoff unavailable/);
  assert.equal(captures, 0);
});

test('lost request after Chrome dispatch stays unknown and sends exactly once', async t => {
  const target = await owned(t), f = await take(t, target);
  const send = WebSocket.prototype.send;
  let count = 0;
  t.mock.method(WebSocket.prototype, 'send', function (data) {
    const message = JSON.parse(data);
    send.call(this, data);
    if (message.method === 'Runtime.callFunctionOn' && message.params.arguments.length === 3) {
      count++;
      f.request.abort();
    }
  });
  await assert.rejects(f.select());
  assert.equal((await f.receipt()).outcome, 'unknown');
  await assert.rejects(f.select());
  assert.equal(count, 1);
});

test('expiry before action invalidates the ticket and prevents dispatch', async t => {
  const target = await owned(t), f = await take(t, target);
  t.mock.method(Date, 'now', () => f.expires);
  await assert.rejects(f.select());
  await assert.rejects(f.release());
  assert.equal((await f.receipt()).confirmed, 0);
  assert.equal(await evaluate(target, 'document.querySelector("details").open'), false);
});
