// Opt in explicitly with npm run test:visual. No live Bridge, Tunnel or existing browser.
import { test as runTest } from 'node:test';
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { isolatedChrome } from '../src/trial-chrome.mjs';
import { setup, clientFor, open, click, key } from './fixtures/visual.mjs';

const test = process.env.npm_lifecycle_event === 'test:visual' ? runTest : runTest.skip;

async function owned(t) {
  const b = await isolatedChrome();
  t.after(async () => {
    await b.close();
    assert.equal(b.exitCode, 0);
    await assert.rejects(access(b.dir), { code: 'ENOENT' });
  });
  return b;
}
async function evaluate(browser, expression) {
  const response = await browser.send('Runtime.evaluate', { expression, returnByValue: true });
  assert.ok(!response.exceptionDetails, 'evaluation failed');
  return response.result.value;
}

function host(html, opening) {
  const box = document.createElement('iframe');
  box.style.cssText = 'width:100%;height:100vh;border:0;display:block';
  const send = m => box.contentWindow.postMessage({ jsonrpc: '2.0', ...m }, location.origin);
  const notify = () => send({ method: 'ui/notifications/tool-result', params: opening });
  window.local = { box, send, queue: [], notify };
  window.addEventListener('message', e => {
    if (e.source !== box.contentWindow || e.origin !== location.origin) return;
    const { method, id, params } = e.data;
    if (method === 'ui/initialize') send({ id, result: { protocolVersion: '2026-01-26',
      hostInfo: { name: 'loopback', version: '1' }, hostCapabilities: {}, hostContext: {} } });
    else if (method === 'ui/notifications/initialized') { notify(); notify(); }
    else if (method !== 'ui/notifications/size-changed') local.queue.push({ method, id, params });
  });
  box.srcdoc = html;
  document.body.append(box);
}
async function loadHost(ui, width, mobile) {
  // A blank loopback origin allows Web Crypto. Stop serving before delivering the card.
  const server = createServer((req, res) => res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0">'));
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  try {
    await ui.send('Emulation.setDeviceMetricsOverride', { width, height: 900, mobile, deviceScaleFactor: mobile ? 3 : 1 });
    await ui.send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
    await ui.send('Network.setBlockedURLs', { urls: [] });
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    const nav = await ui.send('Page.navigate', { url });
    if (nav.errorText) throw new Error('loopback ' + nav.errorText);
    for (let i = 0; i < 60; i++) {
      if (await evaluate(ui, 'document.readyState==="complete" && location.href===' + JSON.stringify(url))) return;
      await wait(50);
    }
    assert.fail('loopback fixture unavailable');
  } finally {
    server.close();
    server.closeAllConnections();
    await ui.send('Network.setBlockedURLs', { urls: ['http://*','https://*','ws://*','wss://*','file://*'] });
  }
}

for (const mode of ['touch', 'mouse', 'revoke']) test('real fixed page, SDK card and ' + mode, async t => {
  const mobile = mode !== 'mouse';
  const target = await owned(t), ui = await owned(t);
  const f = await setup(t, { real: target });
  const c = await clientFor(t, f.bridge, f.trial);
  const resource = (await c.listResources()).resources.find(r => r.uri.endsWith('/visual-trial.html'));
  const html = (await c.readResource({ uri: resource.uri })).contents[0].text;
  const initial = await c.callTool({ name: open, arguments: {} });
  const root = async () => (await target.send('Page.getFrameTree')).frameTree.frame;
  const original = await root();
  const value = () => evaluate(target, 'document.querySelector("output").textContent');
  assert.equal(await value(), '0');
  const width = mobile ? 390 : 1000;
  await loadHost(ui, width, mobile);
  const run = exp => evaluate(ui, exp);
  const d = 'local.box.contentDocument';
  const until = async exp => {
    for (let i = 0; i < 100; i++) {
      if (await run(exp)) return;
      await wait(30);
    }
    assert.fail('UI condition not reached');
  };
  const pump = async name => {
    await until('local.queue.length');
    const call = await run('local.queue.shift()');
    assert.equal(call.method, 'tools/call');
    assert.equal(call.params.name, name);
    assert.ok(!JSON.stringify(call.params).includes(f.secret));
    const reply = await c.callTool(call.params);
    assert.ok(!reply.isError, 'tool failed');
    assert.equal(reply.content[0].text, JSON.stringify({ state: reply.structuredContent.state }));
    await run('local.send(' + JSON.stringify({ id: call.id, result: reply }) + ')');
    return reply;
  };
  const mount = async () => {
    await run('(' + host + ')(' + JSON.stringify(html) + ',' + JSON.stringify(initial) + ')');
    const view = await pump(open);
    await until(d + '.getElementById("shot").naturalWidth===320');
    return view;
  };
  const first = await mount();
  const data = first._meta[key].data;
  const capture = async () => (await target.send('Page.captureScreenshot', { format: 'png', fromSurface: true,
    clip: { x: 0, y: 0, width: 320, height: 160, scale: 1 } })).data;
  assert.ok(data === await capture());
  await run('window.hits=[];' + d + '.addEventListener("click",e=>{if(e.target.id==="shot")hits.push([e.isTrusted,e.pointerType])},true)');
  const press = async selector => {
    const pos = await run('(()=>{const r=' + d + '.querySelector(' + JSON.stringify(selector) +
      ').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()');
    assert.ok(pos.x > 0 && pos.x < width && pos.y > 0 && pos.y < 900);
    if (mobile) {
      await ui.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pos] });
      await ui.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      for (const type of ['mousePressed','mouseReleased']) await ui.send('Input.dispatchMouseEvent',
        { ...pos, type, button: 'left', clickCount: 1 });
    }
    await wait(45);
  };
  for (const digit of f.secret) await press('#pad button:nth-child(' + (Number(digit) || 11) + ')');
  await until('!' + d + '.getElementById("revoke").hidden');
  if (mode === 'revoke') {
    await press('#revoke');
    const r = await pump(click);
    assert.equal(r.structuredContent.state, 'revoked');
    await until(d + '.getElementById("state").innerText.startsWith("Revoked")');
    assert.equal(target.exitCode, 0);
    assert.equal(f.trial.active(f.bridge), false);
    return;
  }
  await press('#shot');
  const result = await pump(click);
  assert.equal(result.structuredContent.state, 'done');
  await until(d + '.getElementById("state").innerText.startsWith("Confirmed")');
  assert.deepEqual(await run('hits'), [[true, mobile ? 'touch' : 'mouse']]);
  const next = result._meta[key].data;
  assert.ok(next !== data && next === await capture());
  assert.ok(await run(d + '.getElementById("shot").src.endsWith(' + JSON.stringify(next) + ')'));
  await press('#shot');
  await run('local.notify()');
  await wait(150);
  assert.equal(await run('local.queue.length'), 0);
  await run('local.box.remove()');
  const again = await mount();
  assert.equal(again.structuredContent.state, 'done');
  assert.ok(await run(d + '.getElementById("pad").hidden'));
  assert.equal(await run('local.queue.length'), 0);
  const last = await root();
  assert.ok(original.id === last.id && original.loaderId === last.loaderId && original.url === last.url);
  assert.equal(await value(), '1');
  console.log('trial result', { width, mobile, frames: [data.length,next.length], count: 1, remount: 'done' });
});

test('real replacement document cannot be clicked even at identical URL', async t => {
  const target = await owned(t);
  const f = await setup(t, { real: target });
  const before = (await target.send('Page.getFrameTree')).frameTree.frame;
  await target.send('Page.navigate', { url: before.url });
  for (let i = 0; i < 40; i++) {
    if ((await target.send('Page.getFrameTree')).frameTree.frame.loaderId !== before.loaderId) break;
    await wait(50);
  }
  assert.ok((await target.send('Page.getFrameTree')).frameTree.frame.loaderId !== before.loaderId);
  await assert.rejects(f.trial.click(f.bridge, f.sign()));
  await f.trial.stop();
});

test('changed real viewport invalidates the frame before any dispatch', async t => {
  const target = await owned(t);
  const f = await setup(t, { real: target });
  await target.send('Emulation.setDeviceMetricsOverride', { width: 340, height: 160, mobile: false, deviceScaleFactor: 1 });
  await assert.rejects(f.trial.click(f.bridge, f.sign()));
  assert.equal(f.trial.active(f.bridge), false);
  await f.trial.stop();
});
