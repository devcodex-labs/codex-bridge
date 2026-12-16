import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { evaluate } from './visual-browser.mjs';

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
