import { acceptPage, pageCallMs } from '../src/page-channel.mjs';
import { setTimeout as delay } from 'node:timers/promises';

export const pageTool = {
  name: 'handoff_page',
  description: 'Only when expressly authorized, offer this Turn’s new_page in a fresh isolatedContext to the user and wait. Public HTTP(S) documents only. Native disclosures, standalone checkboxes and radio options. No query, credentials, script, form or private data. Use its explicit pageId and a fresh unique requestKey. After return verify the original page by ID. Never replay an unknown result.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['pageId', 'requestKey', 'publicDocument'],
    properties: { pageId: { type: 'integer', minimum: 1 }, requestKey: { type: 'string', pattern: '^[a-zA-Z0-9_-]{12,64}$' },
      publicDocument: { type: 'boolean', const: true } } },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
};

export function pageRequests(service, tabs, verifyPeer) {
  let offered, waiting;
  function finish(w, reason) {
    if (waiting !== w) return;
    waiting = undefined;
    clearTimeout(w.timer);
    w.lease?.release();
    w.peer?.close();
    w.resolve({ content: [{ type: 'text', text: JSON.stringify({ reason, outcome: w.outcome, confirmed: w.count ?? 0,
      pageId: w.pageId, instruction: 'Verify the same page read-only before continuing. Never replay.' }) }] });
  }
  function limit(w, ms) {
    clearTimeout(w.timer);
    w.until = Math.min(w.end, Date.now() + ms);
    w.timer = setTimeout(() => finish(w, 'expired'), Math.max(0, w.until - Date.now())).unref();
  }
  acceptPage(service, () => !!(offered || waiting), async (peer, ref) => {
    // Native item/started can precede a separate approval. No pause, card
    // or screenshot until the authorized tools/call reaches this very relay.
    if (!waiting && offered && offered.tag === ref.tag && offered.pageId === ref.pageId) {
      const { arrived } = offered;
      await Promise.race([arrived.promise, new Promise(resolve => peer.onClose(resolve))]);
    }
    const w = waiting;
    if (!w || w.peer || w.tag !== ref.tag || w.pageId !== ref.pageId || w.requestKey !== ref.requestKey) {
      return peer.close();
    }
    w.peer = peer;
    peer.onClose(() => finish(w, 'disconnected'));
    const guard = () => {
      if (waiting !== w || Date.now() >= w.until) throw new Error('Expired page request');
    };
    try {
      if (Date.now() >= w.until) return finish(w, 'expired');
      const lease = await tabs.pause(w, true);
      if (waiting !== w) return lease.release();
      w.lease = lease;
      // A delayed timer must not convert an expired reservation into a fresh wait.
      if (Date.now() >= w.until) return finish(w, 'expired');
      limit(w, 150000);
      peer.send({ state: 'waiting', expires: w.until });
      const first = await peer.read();
      guard();
      if (first.action !== 'take') return release(first.action);
      limit(w, 90000);
      await lease.use(async (view, check) => {
        const current = () => { guard(); check(); };
        let previous, count = 0;
        const show = async done => {
          // Native check/radio paint can outlive the DOM mutation. Require
          // two matching frames before issuing another selection capability.
          let data = await view.image(done, current);
          if (done) {
            for (let i = 0; i < 4; i++) {
              await delay(100);
              current();
              const next = await view.image(done, current);
              if (next === data) break;
              if (i === 3) throw new Error('Page not stable');
              data = next;
            }
          }
          if (!done && !view.controls.length) throw new Error('No visible controls');
          previous = data;
          peer.send({ state: done ? 'changed' : 'held', data, controls: count < 12 ? view.controls : [], count,
            width: view.width, height: view.height, expires: w.until });
        };
        await show(false);
        let next = await peer.read();
        current();
        while (next.action === 'select' && count < 12) {
          const { x, y } = next;
          if (!Number.isInteger(x) || !Number.isInteger(y) || !view.controls.some(([l,t,b,h]) =>
              x >= l && x < l+b && y >= t && y < t+h) || previous !== await view.image(count > 0, current)) {
            throw new Error('Stale page or invalid point');
          }
          await view.select({ x, y }, w.until, () => { current(); w.outcome = 'unknown'; });
          w.outcome = 'changed';
          w.count = ++count;
          await show(true);
          next = await peer.read();
          current();
        }
        if (!await lease.current()) throw new Error('Document changed');
        release(next.action);
      });
      function release(action) {
        if (action !== 'return' && action !== 'cancel') throw new Error('Invalid release');
        guard();
        w.lease.release();
        peer.send({ state: action === 'return' ? 'returned' : 'cancelled' });
        finish(w, action);
      }
    } catch { finish(w, 'unavailable'); }
  }, verifyPeer);

  return {
    offer(ref) {
      offered?.arrived.resolve();
      offered = { ...ref, arrived: Promise.withResolvers() };
      ref.port = service.address().port;
    },
    reset() {
      offered?.arrived.resolve();
      offered = undefined;
      if (waiting) finish(waiting, 'disconnected');
    },
    wait(args, signal) {
      if (waiting || !offered || args?.pageId !== offered.pageId || args.publicDocument !== true ||
          typeof args.requestKey !== 'string' || !/^[a-zA-Z0-9_-]{12,64}$/.test(args.requestKey) ||
          Object.keys(args).length !== 3) throw new Error('managed-tab-unavailable');
      const reply = Promise.withResolvers();
      offered.arrived.resolve();
      const w = waiting = { ...offered, requestKey: args.requestKey, outcome: 'unchanged',
        end: Date.now() + pageCallMs, resolve: reply.resolve };
      offered = undefined;
      signal.addEventListener('abort', () => finish(w, 'cancelled'), { once: true });
      limit(w, 18000);
      return reply.promise;
    }
  };
}
