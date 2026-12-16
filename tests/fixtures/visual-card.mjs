import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
import { scope, click, key, read } from './visual.mjs';
import { owned, evaluate } from './visual-browser.mjs';

export function host(html, opening) {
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
export async function loadHost(ui, width, mobile) {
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

export async function checkCard(t, mode, session, target) {
  const mobile = mode !== 'mouse';
  const ui = await owned(t);
  const html = await readFile(new URL('./visual.html', import.meta.url), 'utf8');
  const { args: point, request } = session;
  const { id } = point;
  const replyFor = ({ state, frame }) => ({ content: [{ type: 'text', text: JSON.stringify({ state }) }],
    structuredContent: { state }, ...(frame && { _meta: { [key]: frame } }) });
  const initial = replyFor(await request({ ...scope, id }));
  const original = (await target.send('Page.getFrameTree')).frameTree.frame;
  const expanded = () => evaluate(target, 'document.querySelector("details").open');
  assert.equal(await expanded(), false);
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
    const input = call.params.arguments;
    if (name === click) {
      const action = mode === 'return' ? 'return' : 'expand';
      assert.deepEqual(await run('hits'), [[true, mobile ? 'touch' : 'mouse', action === 'expand' ? 'shot' : 'release']]);
      assert.equal(input.action, action);
      assert.equal(input.id, point.id);
      assert.equal(input.frame, point.frame);
      if (action === 'expand') assert.ok(Math.abs(input.x - point.x) < 3 && Math.abs(input.y - point.y) < 3);
      await assert.rejects(request(input)); // No independent permission yet.
      session.approve(input); // Test-only witness of this exact click.
    }
    const reply = replyFor(await request(input));
    if (name === click) await assert.rejects(request(input));
    assert.equal(reply.content[0].text, JSON.stringify({ state: reply.structuredContent.state }));
    await run('local.send(' + JSON.stringify({ id: call.id, result: reply }) + ')');
    return reply;
  };
  const mount = async () => {
    await run('(' + host + ')(' + JSON.stringify(html) + ',' + JSON.stringify(initial) + ')');
    const view = await pump(read);
    await until(d + '.getElementById("shot").naturalWidth===360');
    return view;
  };
  const first = await mount();
  const data = first._meta[key].data;
  const capture = async () => (await target.send('Page.captureScreenshot', { format: 'png', fromSurface: true,
    clip: { x: 0, y: 0, width: 360, height: 240, scale: 1 } })).data;
  assert.ok(data === await capture());
  await run('window.hits=[];' + d + '.addEventListener("click",e=>{hits.push([e.isTrusted,e.pointerType,e.target.id])},true)');
  const press = async selector => {
    const pos = await run('(()=>{const r=' + d + '.querySelector(' + JSON.stringify(selector) +
      ').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()');
    if (selector === '#shot') {
      const rect = await run(d + '.getElementById("shot").getBoundingClientRect().toJSON()');
      pos.x = rect.x + rect.width * point.x / 360;
      pos.y = rect.y + rect.height * point.y / 240;
    }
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
  for (const change of [{ frame: randomUUID() }, { id: randomUUID() }, { epoch: 'wrong' },
    { expectedAdmissionGeneration: 'wrong' }, { turnId: 'wrong' }, { x: 0 }, { y: 0 }, { url: 'invalid' }]) {
    const bad = { ...point, ...change };
    session.approve(bad);
    await assert.rejects(request(bad));
  }
  assert.equal(await expanded(), false);
  if (mode === 'return') {
    await press('#release');
    const r = await pump(click);
    assert.equal(r.structuredContent.state, 'returned');
    await until(d + '.getElementById("state").innerText.startsWith("Returned")');
    assert.equal(await expanded(), false);
    assert.deepEqual(session.releases, ['returned']);
    return;
  }
  await press('#shot');
  const result = await pump(click);
  assert.equal(result.structuredContent.state, 'done');
  await until(d + '.getElementById("state").innerText.startsWith("Confirmed")');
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
  assert.ok(await run(d + '.getElementById("release").hidden'));
  assert.equal(await run('local.queue.length'), 0);
  const last = (await target.send('Page.getFrameTree')).frameTree.frame;
  assert.ok(original.id === last.id && original.loaderId === last.loaderId && original.url === last.url);
  assert.equal(await expanded(), true);
  assert.deepEqual(session.releases, ['done']);
  await ui.send('Emulation.setVirtualTimePolicy', { policy: 'advance', budget: 301000 });
  await until(d + '.getElementById("shot").hidden');
  assert.equal(await run(d + '.getElementById("state").innerText'), 'Confirmed · 原页已确认');
  assert.ok(await run(d + '.getElementById("read").disabled'));
  console.log('isolated handoff', { width, mobile, frames: [data.length,next.length], remount: 'done' });
}
