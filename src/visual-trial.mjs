import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { isolatedChrome, syntheticPage } from './trial-chrome.mjs';

const ttl = 300_000;
const denied = () => { throw new Error('Visual trial unavailable'); };

// Exactly one slot per explicit local launch, shared across stateless MCP requests.
// A one-use local grant for this public fixture only. No Chat identity or task rights.
export async function openTrial({ bridge, current, html, lines, output, launch = isolatedChrome,
  prepare = syntheticPage, now = Date.now }) {
  const { deviceId, epoch, connection } = bridge;
  if (!deviceId || !epoch || !html?.trim() || !lines || !output.isTTY) denied();
  const id = randomUUID(), start = now(), tick = performance.now(), expires = start + ttl;
  let state = 'starting', snapshot, secret, stopped = false, closing, timer, browser, page;
  const write = message => output.write('[Local synthetic trial] ' + message + '\n');
  const active = candidate => {
    const time = now();
    if (stopped || candidate !== bridge) return false;
    try {
      if (!lines.closed && output.isTTY && current() === bridge && connection.state === 'ready' && bridge.connection === connection &&
          bridge.deviceId === deviceId && bridge.epoch === epoch && !browser?.signal.aborted &&
          time >= start && time < expires && performance.now() - tick < ttl) return true;
    } catch {}
    void stop();
    return false;
  };
  function guard(candidate) {
    if (!active(candidate)) denied();
  }
  function frame(data) {
    return { id, frame: randomUUID(), width: 320, height: 160, expires, data };
  }
  function read(candidate, expected) {
    guard(candidate);
    if (expected !== undefined && expected !== id) denied();
    if (state === 'unknown') return { state };
    if (!snapshot) denied();
    return { state, snapshot };
  }
  function command(line) {
    if (line === 'trial revoke') return void stop();
    if (line === 'trial status') return write(state);
  }
  function releaseBrowser() {
    const owned = browser;
    browser = page = undefined;
    owned?.signal.removeEventListener('abort', lost);
    return closing ??= Promise.resolve().then(() => owned?.close()).catch(() => write('Browser cleanup unconfirmed.'));
  }
  function lost() {
    if (state !== 'dispatched') void stop();
    // A rejected CDP call after dispatch takes the unknown-outcome branch below.
  }
  function stop() {
    if (stopped) return closing;
    stopped = true;
    clearTimeout(timer);
    snapshot = undefined;
    secret = undefined;
    connection.off('disconnected', stop);
    lines.off('line', command);
    lines.off('close', stop);
    lines.off('error', stop);
    write('Closed. No further trial operations.');
    return releaseBrowser();
  }
  async function click(candidate, args, signal) {
    guard(candidate);
    const { x, y, proof, action } = args;
    if (state !== 'ready' || !snapshot || args.id !== id || args.frame !== snapshot.frame ||
        !Number.isInteger(x) || !Number.isInteger(y) ||
        !(action === 'click' && x >= 64 && x < 256 && y >= 72 && y < 128 ||
          action === 'revoke' && x === 0 && y === 0) ||
        !/^[a-f0-9]{64}$/.test(proof) || signal?.aborted) denied();
    state = 'confirming'; // Reserve synchronously, including across clients and remounts.
    const deadline = Math.min(expires, now() + 18_000), began = performance.now();
    try {
      const expected = createHmac('sha256', secret)
        .update(JSON.stringify(['visual-v1', id, snapshot.frame, expires, action, x, y])).digest();
      secret = undefined;
      if (!timingSafeEqual(expected, Buffer.from(proof, 'hex'))) denied();
      if (action === 'revoke') {
        await stop();
        return { state: 'revoked' };
      }
      const valid = () => active(candidate) && !signal?.aborted && args.frame === snapshot.frame &&
        now() < deadline && performance.now() - began < 18_000;
      // Reconfirm the exact pixels, not just the URL and the button geometry.
      if (await page.image(0) !== snapshot.data) denied();
      if (!valid()) denied();
      await page.activate({ x, y }, deadline, () => {
        if (state !== 'confirming' || !valid()) denied();
        state = 'dispatched'; // Consume BEFORE the single document-bound operation.
      });
      const next = await page.image(1);
      guard(candidate);
      if (signal?.aborted || next === snapshot.data) denied();
      snapshot = frame(next);
      state = 'done';
      write('Confirmed one change.');
      return read(candidate, id);
    } catch {
      if (state === 'dispatched' && !stopped) {
        state = 'unknown';
        snapshot = undefined;
        write('Outcome unknown. Do not repeat.');
        await releaseBrowser();
        denied();
      }
      snapshot = undefined;
      write(state === 'dispatched' ? 'Outcome unknown. Do not repeat.' : 'Cancelled.');
      void stop();
      denied();
    }
  }
  try {
    guard(bridge);
    browser = await launch();
    guard(bridge);
    connection.once('disconnected', stop);
    browser.signal.addEventListener('abort', lost, { once: true });
    lines.on('line', command);
    lines.once('close', stop);
    lines.once('error', stop);
    timer = setTimeout(stop, Math.max(0, expires - now()));
    page = await prepare(browser);
    snapshot = frame(await page.image(0));
    guard(bridge);
    state = 'ready';
    secret = String(randomInt(1_000_000_000_000)).padStart(12, '0');
    write('One synthetic +1 only, up to five minutes. Use trial status or trial revoke.');
    write('Enter only on the trial keypad. Never send in chat. ' + secret);
    return { active, read, click, stop, html };
  } catch {
    await stop();
    denied();
  }
}
