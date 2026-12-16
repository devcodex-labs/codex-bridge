import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bindDisclosure } from './page-disclosure.mjs';
import { pageCallMs } from '../src/page-channel.mjs';

const fail = () => { throw new Error('managed-tab-unavailable'); };
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 32);
const pageTools = new Set(['take_snapshot', 'wait_for', 'click', 'hover', 'fill', 'select_page', 'close_page', 'navigate_page']);

// The registered private directory is common to every relay. Publish before scanning:
// racing calls and holds cannot both miss one another. No global lock or wait queue.
// Names contain only opaque keys. Remove only an exact, never-reused marker.
function enter(directory, scope, expires, child) {
  const prefix = '.managed-tab';
  const nonce = randomBytes(12).toString('hex');
  const name = [prefix, scope, expires, process.pid, child, nonce].join('.');
  const path = join(directory, name);
  writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
  const leave = () => {
    try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  };
  try {
    const paused = new Set();
    for (const file of readdirSync(directory)) {
      if (file === name || !file.startsWith(prefix + '.')) continue;
      const match = /^\.managed-tab\.(all|inventory|[a-f0-9]{32})\.(\d+)\.(\d+)\.(\d+)\.[a-f0-9]{24}$/.exec(file);
      if (!match) fail();
      const [, key, until, pid, upstream] = match;
      if ((+until && +until <= Date.now()) || (!alive(+pid) && !alive(+upstream))) {
        try { unlinkSync(join(directory, file)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        continue;
      }
      if (+until) paused.add(key);
      if ((expires && key === 'inventory') ||
          ((expires || +until) && (scope === 'all' || key === 'all' || scope === key))) fail();
    }
    return { leave, paused, present: () => existsSync(path) };
  } catch (error) { leave(); throw error; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

// Only use an already attested browser socket. A disclosure session is opened
// only after takeover, on the original isolated document.
async function inspect(endpoint, tabId, before, use, signal) {
  const socket = new WebSocket(endpoint);
  signal?.addEventListener('abort', () => socket.close(), { once: true });
  let sequence = 0;
  try {
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('managed-tab-timeout')), 2000);
      socket.onclose = socket.onerror = () => { clearTimeout(timeout); reject(new Error('managed-tab-closed')); };
      function read(method, params = {}, sessionId) {
        return new Promise((done, abort) => {
          const id = ++sequence;
          socket.onmessage = ({ data }) => {
            try {
              if (typeof data !== 'string' || data.length > 1024 * 1024) fail();
              const message = JSON.parse(data);
              if (message.id !== id) return;
              if (!message.result || message.sessionId !== sessionId) fail();
              done(message.result);
            } catch (error) { abort(error); }
          };
          socket.send(JSON.stringify({ id, method, params, sessionId }));
        });
      }
      socket.onopen = async () => {
        try {
          if (!tabId) return resolve((await read('Target.getBrowserContexts')).browserContextIds);
          const { targetInfo } = await read('Target.getTargetInfo', { targetId: tabId });
          const context = targetInfo.browserContextId;
          if (targetInfo.type !== 'tab' || targetInfo.targetId !== tabId || !context) fail();
          // For a sibling, learn only its routing boundary. Never attach to a borrowed page.
          if (!before) return resolve({ context });
          if (before.includes(context) || !(await read('Target.getBrowserContexts')).browserContextIds.includes(context)) fail();
          const { targetInfos } = await read('Target.getTargets', { filter: [{ type: 'tab' }, { type: 'page' }] });
          const members = targetInfos.filter(t => t.browserContextId === context);
          const page = members.find(t => t.type === 'page');
          if (members.length !== 2 || !members.some(t => t.targetId === tabId) || !page || page.openerId || page.subtype) fail();
          const { targetId } = page;
          const { sessionId } = await read('Target.attachToTarget', { targetId, flatten: true });
          const { frameTree } = await read('Page.getFrameTree', {}, sessionId);
          const { id, loaderId } = frameTree.frame;
          if (id !== targetId || !loaderId) fail();
          const proof = { context, document: hash(JSON.stringify([tabId, targetId, loaderId])) };
          if (!use) return resolve(proof);
          clearTimeout(timeout);
          resolve(await use(proof, { targetId, loaderId, context,
            send: (method, params) => read(method, params, sessionId) }));
        } catch (error) { reject(error); }
        finally { clearTimeout(timeout); }
      };
    });
  } finally { socket.close(); }
}

export function managedTabs(directory) {
  let generation, held, offer;
  const known = new Map();
  const contexts = new Set();
  function reset() {
    generation = offer = undefined;
    known.clear();
    contexts.clear();
    held?.release();
  }
  return {
    reset,
    reserve(peer, name, args) {
      const binding = known.get(args?.pageId);
      // Other peers' isolated contexts have generated names in the pinned MCP.
      // Never let a new tab join one of those or reuse a local name during a pause.
      const context = args?.isolatedContext;
      const fresh = context === undefined || (typeof context === 'string' && context.length > 0 &&
        !context.startsWith('isolated-context-') && contexts.size < 128 && !contexts.has(hash(context)));
      const inventory = name === 'list_pages' || (name === 'new_page' && fresh && args?.background === true);
      // No focus fallback, global commands, arbitrary scripts or file destinations under a hold.
      const scoped = binding && pageTools.has(name) && args.initScript === undefined && args.filePath === undefined &&
        !args.bringToFront && (name !== 'navigate_page' || (args.type === 'reload' && args.url === undefined));
      return enter(directory, inventory ? 'inventory' : scoped ? binding.scope : 'all', 0, peer?.child.pid ?? process.pid);
    },
    async begin(owner, peer, name, args) {
      const key = peer.serial + ':' + owner.key + ':' + owner.endpoint;
      if (generation !== key) { reset(); generation = key; }
      const id = args?.pageId;
      const binding = known.get(id);
      const endpoint = owner.endpoint;
      let before;
      if (name === 'new_page') {
        offer = undefined;
        if (typeof args?.isolatedContext === 'string' && args.isolatedContext) {
          if (contexts.size < 128) contexts.add(hash(args.isolatedContext));
          before = await inspect(endpoint).catch(() => null);
        }
      }
      return async (result, getTab, rows) => {
        if (key !== generation || !result || result.isError || result.truncated) return;
        if (name === 'close_page') { known.delete(id); return; }
        const created = before && result._meta?.['codexBridge/page'];
        const selected = Array.isArray(rows) ? rows.filter(p => p?.selected === true) : [];
        const selectedId = selected.length === 1 ? selected[0].id : undefined;
        const observed = name === 'take_snapshot' || (name === 'select_page' && selectedId === id);
        const pageId = name === 'new_page' ? created?.pageId ?? selectedId : observed && !binding ? id : undefined;
        if (!Number.isSafeInteger(pageId) || pageId <= 0) return;
        const tabId = await getTab(pageId);
        if (typeof tabId !== 'string' || !/^[a-f0-9]{32}$/i.test(tabId)) return;
        const { context, document } = await inspect(endpoint, tabId, created ? before : undefined);
        if (key !== generation) return;
        const scope = hash(endpoint + ':' + context);
        if (known.size >= 64) known.delete(known.keys().next().value);
        known.set(pageId, { scope });
        if (created) {
          // A fresh browser context and an exact initial URL are both necessary.
          // Neither a redirect nor a pre-existing tab may be substituted.
          const url = URL.parse(args.url);
          let digest;
          if (url && ['https:', 'http:'].includes(url.protocol) && url.href.length <= 2048 &&
              !url.username && !url.password && !url.search && !url.hash &&
              !/login|signin|password|oauth|account|auth|checkout|payment|token/i.test(decodeURIComponent(url.pathname))) {
            digest = createHash('sha256').update(url.href).digest('hex');
          }
          offer = { ...created, endpoint, scope, document, tabId, peer, digest, expires: Date.now() + 60000 };
          return Boolean(digest);
        }
      };
    },
    filter(result, rows, paused) {
      if (!paused.size || !Array.isArray(rows) || result.isError) return;
      // Rebuild from structured records, never by parsing URLs, titles or page text.
      const text = ['## Pages (filtered during handoff)'];
      for (const row of rows) {
        const binding = known.get(row?.id);
        if (binding && !paused.has(binding.scope)) text.push(row.id + ': ' + row.url + (row.selected ? ' [selected]' : ''));
      }
      result.content = [{ type: 'text', text: text.join('\n') }];
    },
    // The legacy process-private pause does not expose the disclosure session.
    async pause({ pageId, tag }, handoff = false) {
      const page = offer;
      if (!page || page.pageId !== pageId || page.tag !== tag || held || Date.now() >= page.expires ||
          known.get(pageId)?.scope !== page.scope) fail();
      if (handoff && !page.digest) fail();
      if (handoff) page.expires = Date.now() + pageCallMs;
      const stop = new AbortController();
      const marker = enter(directory, page.scope, page.expires, page.peer.child.pid);
      offer = undefined;
      const release = () => {
        if (held !== lease) return false;
        held = undefined;
        stop.abort();
        clearTimeout(timer);
        marker.leave();
        return true;
      };
      const current = async () => {
        if (held !== lease) return false;
        const now = await inspect(page.endpoint, page.tabId, []).catch(() => null);
        if (held === lease && marker.present() && Date.now() < page.expires && now?.document === page.document &&
            hash(page.endpoint + ':' + now.context) === page.scope) return true;
        release();
        return false;
      };
      const guard = () => {
        if (held !== lease || !marker.present() || Date.now() >= page.expires) fail();
      };
      const use = fn => inspect(page.endpoint, page.tabId, [], async (proof, browser) => {
        guard();
        if (proof.document !== page.document || hash(page.endpoint + ':' + proof.context) !== page.scope) fail();
        const view = await bindDisclosure(browser, { loaderId: browser.loaderId, digest: page.digest });
        guard();
        await fn(view, guard);
      }, stop.signal);
      const lease = held = Object.freeze({ release, current, ...(handoff && { use }) });
      const timer = setTimeout(release, Math.max(0, page.expires - Date.now())).unref();
      if (!await current()) fail();
      return lease;
    }
  };
}
