// Offline fixture only. No route from a Bridge, native Turn or existing tab.
import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { bindDisclosure } from './visual-chrome.mjs';

export const scope = { epoch: 'fixture', threadId: 'thread', turnId: 'turn',
  expectedDeviceId: 'b'.repeat(64), expectedAdmissionGeneration: 'generation' };
export const click = 'codex_visual_action', read = 'codex_visual_read', key = 'codexBridge/visual';
function deny() { throw new Error('Visual handoff unavailable'); }

export async function setup(t, browser, markup = '<title>Build</title><main><h1>Build report</h1><details><summary>Review results</summary><p>Checks passed</p></details></main>') {
  await browser.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 240, mobile: false, deviceScaleFactor: 1 });
  const url = 'data:text/html;base64,' + Buffer.from('<!doctype html>' + markup).toString('base64');
  const digest = createHash('sha256').update(url).digest('hex');
  const { loaderId } = browser.context
    ? (await browser.send('Page.getFrameTree')).frameTree.frame
    : await browser.send('Page.navigate', { url });
  const page = await bindDisclosure(browser, { digest, loaderId });
  const expires = Date.now() + 90000, id = randomUUID(), releases = [];
  const [left, top, width, height] = page.bounds;
  const snapshot = data => ({ scope, id, frame: randomUUID(), expires, bounds: page.bounds, data });
  let state = 'ready', witness, frame;
  const timer = setTimeout(stop, expires - Date.now());
  browser.signal.addEventListener('abort', stop, { once: true });
  t.after(stop);
  function release() {
    if (!releases.length) releases.push(state);
  }
  function stop() {
    clearTimeout(timer);
    browser.signal.removeEventListener('abort', stop);
    frame = witness = undefined;
    if (state !== 'done' && state !== 'unknown') state = 'returned';
    release();
  }
  function guard() {
    if (Date.now() >= expires || browser.signal.aborted) stop();
    if (state === 'returned' || Date.now() >= expires || browser.signal.aborted) deny();
  }
  frame = snapshot(await page.image(false, guard));
  const args = { ...scope, id, frame: frame.frame, action: 'expand', attempt: randomUUID(),
    x: Math.floor(left + width / 2), y: Math.floor(top + height / 2) };

  async function request(input, signal) {
    const { action, attempt, frame: version, x, y, ...route } = input;
    if (!isDeepStrictEqual(route, { ...scope, id })) deny();
    if (Date.now() >= expires) stop();
    if (!action) {
      if (state === 'returned') deny();
      if (state === 'ready') {
        try { await page.validate(); } catch { stop(); deny(); }
        guard();
      }
      return { state, ...(frame && (state === 'ready' || state === 'done') && { frame }) };
    }
    guard();
    if (state !== 'ready' || signal?.aborted || version !== frame.frame || !attempt ||
        !isDeepStrictEqual(input, witness)) deny();
    if (action === 'expand' ? !Number.isInteger(x) || !Number.isInteger(y) ||
        x < left || x >= left + width || y < top || y >= top + height :
        action !== 'return' || x !== undefined || y !== undefined) deny();
    witness = undefined;
    if (action === 'return') { stop(); return { state }; }
    state = 'checking';
    try {
      if (await page.image(false, guard) !== frame.data) deny();
      await page.select({ x, y }, expires, () => {
        guard();
        if (signal?.aborted) deny();
        state = 'unknown'; // Spend before dispatch. Never retry an uncertain write.
      });
      const data = await page.image(true, guard);
      if (signal?.aborted || data === frame.data) deny();
      frame = snapshot(data);
      state = 'done';
      release();
      return { state, frame };
    } catch { stop(); deny(); }
  }
  return { request, args, stop, releases, expires, approve(input = args) { witness = structuredClone(input); } };
}
