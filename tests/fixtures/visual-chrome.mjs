// A private, disposable Windows Chrome. No caller-supplied executable, profile or endpoint.
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const unavailable = () => new Error('Owned browser unavailable');
const owned = new WeakSet();
function requireMatch(ok) { if (!ok) throw unavailable(); }

// Isolated test transport only. Never exposed by MCP.
export async function isolatedChrome() {
  requireMatch(process.platform === 'win32' && typeof WebSocket === 'function');
  const exe = path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe');
  const shell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const base = await realpath(tmpdir());
  const dir = await mkdtemp(path.join(base, 'codex-visual-'));
  const profile = path.join(dir, 'profile');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|windir|ProgramFiles(?:\(x86\))?|SystemDrive|USERPROFILE|LOCALAPPDATA|APPDATA|ProgramData)$/i.test(key)));
  Object.assign(env, { TEMP: dir, TMP: dir, PATH: path.dirname(shell) + ';' + path.join(process.env.SystemRoot, 'System32') });
  const opts = { env, windowsHide: true, cwd: dir };
  let child, exited, socket, shutting, sessionId, sequence = 0, lost = false;
  const pending = new Map();
  const failure = new AbortController();
  function fail() {
    lost = true;
    for (const reply of pending.values()) reply();
    failure.abort();
  }
  function send(method, params = {}, session = sessionId) {
    return new Promise((resolve, reject) => {
      if (lost || socket?.readyState !== 1 || pending.size >= 8) return reject(unavailable());
      const id = ++sequence;
      const finish = message => {
        clearTimeout(timer);
        pending.delete(id);
        if (message?.result) resolve(message.result);
        else reject(unavailable());
      };
      const timer = setTimeout(finish, 3500);
      pending.set(id, finish);
      try { socket.send(JSON.stringify({ id, method, params, sessionId: session ?? undefined })); }
      catch { finish(); }
    });
  }
  function close() {
    return shutting ??= (async () => {
      if (socket?.readyState === 1) {
        try { socket.send(JSON.stringify({ id: ++sequence, method: 'Browser.close' })); } catch {}
        socket.close();
      }
      fail();
      if (child?.pid && !await Promise.race([exited, delay(2500, false, { ref: false })])) {
        child.kill(); // Only the still-owned child handle, never a discovered PID.
        requireMatch(await Promise.race([exited, delay(2000, false, { ref: false })]));
      }
      requireMatch(await realpath(dir) === dir && path.dirname(dir) === base);
      await rm(dir, { recursive: true, maxRetries: 5, retryDelay: 160 });
    })();
  }
  let stage = 'launch';
  try {
    child = spawn(exe, ['--headless=new', '--user-data-dir=' + profile, '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      '--disable-component-update', '--disable-default-apps', '--disable-sync', '--disable-extensions',
      '--disable-crash-reporter', '--disable-domain-reliability', '--no-proxy-server', '--metrics-recording-only',
      '--disable-features=MediaRouter,OptimizationHints,AutofillServerCommunication,Translate',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'], { ...opts, stdio: ['ignore', 'ignore', 'pipe'] });
    exited = new Promise(resolve => {
      child.once('exit', () => { resolve(true); fail(); });
      child.on('error', fail);
    });
    let output = '', endpoint;
    child.stderr.on('data', chunk => {
      if (endpoint) return;
      output = (output + chunk).slice(-4096);
      endpoint = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-f0-9-]{36})/.exec(output)?.[1];
    });
    for (let i = 0; !lost && !endpoint && i < 100; i++) await delay(60);
    requireMatch(!lost && endpoint);
    stage = 'endpoint';
    // Chrome may announce the endpoint before it finishes writing its port file.
    let port, suffix;
    for (let i = 0; !lost && i < 40; i++) {
      const contents = await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
      [port, suffix] = contents.trim().split(/\r?\n/);
      if (/^\/devtools\/browser\/[a-f0-9-]{36}$/.test(suffix)) break;
      await delay(50);
    }
    requireMatch(/^\d{1,5}$/.test(port) && endpoint === 'ws://127.0.0.1:' + port + suffix);
    const verifyOwner = () => exec(shell, ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; $s=@(Get-NetTCPConnection -LocalPort " + port + " -State Listen); " +
      "if($s.Count -ne 1 -or $s[0].LocalAddress -ne '127.0.0.1' -or $s[0].OwningProcess -ne " + child.pid + '){exit 1}'],
    { ...opts, timeout: 8000, maxBuffer: 4096 });
    stage = 'owner';
    await verifyOwner();
    requireMatch(!lost);
    stage = 'socket';
    socket = new WebSocket(endpoint);
    socket.onclose = socket.onerror = fail;
    socket.onmessage = ({ data }) => {
      try {
        requireMatch(typeof data === 'string' && data.length < 512 * 1024);
        const msg = JSON.parse(data);
        pending.get(msg.id)?.(msg);
        if (msg.method === 'Target.detachedFromTarget' && msg.params.sessionId === sessionId) fail();
      } catch { fail(); }
    };
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(unavailable()), 4000);
      socket.onopen = () => { clearTimeout(timer); resolve(); };
    });
    stage = 'target';
    const pages = (await send('Target.getTargets')).targetInfos.filter(t => t.type === 'page');
    requireMatch(pages.length === 1 && pages[0].url === 'about:blank');
    const targetId = pages[0].targetId;
    ({ sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }));
    await send('Page.enable');
    await send('Network.enable');
    await send('Network.setBlockedURLs', { urls: ['http://*', 'https://*', 'ws://*', 'wss://*', 'file://*'] });
    // Only for a private test process with one producer. Do not infer ownership
    // from a target delta in a shared browser.
    async function newContextPage(create) {
      const contexts = async () => (await send('Target.getBrowserContexts', {}, null)).browserContextIds;
      const before = await contexts();
      await create();
      const added = (await contexts()).filter(id => !before.includes(id));
      requireMatch(added.length === 1);
      const pages = (await send('Target.getTargets')).targetInfos.filter(t =>
        t.type === 'page' && t.browserContextId === added[0]);
      requireMatch(pages.length === 1);
      const id = pages[0].targetId;
      const { sessionId: tab } = await send('Target.attachToTarget', { targetId: id, flatten: true });
      const page = Object.freeze({ targetId: id, context: added[0], signal: failure.signal,
        send: (method, params) => send(method, params, tab) });
      owned.add(page);
      return page;
    }
    const session = Object.freeze({ send, close, targetId, port, newContextPage, signal: failure.signal, dir,
      get exitCode() { return child.exitCode; } });
    owned.add(session);
    return session;
  } catch {
    await close();
    throw new Error('Owned browser unavailable at ' + stage);
  }
}

// Inspect only the already-open public document entrusted by the local page owner.
// The card never supplies a URL, target, expression, selector or debugging address.
function disclosure() {
  const summary = document.querySelector('details > summary'), section = summary?.parentElement;
  const safe = new Set(['HTML', 'HEAD', 'TITLE', 'BODY', 'MAIN', 'H1', 'H2', 'P', 'UL', 'LI', 'DETAILS', 'SUMMARY']);
  if (!section || section.open || document.querySelectorAll('summary,details').length !== 2 ||
      [...document.querySelectorAll('*')].some(node => !safe.has(node.tagName) || node.attributes.length)) throw Error();
  const original = document.documentElement.outerHTML;
  const box = () => {
    const { x, y, width, height } = summary.getBoundingClientRect();
    return [x, y, width, height];
  };
  const bounds = box();
  let opened;
  return { bounds, inspect(done, point, deadline) {
    if (document.visibilityState !== 'visible' || window !== top || frames.length ||
        innerWidth !== 360 || innerHeight !== 240 || devicePixelRatio !== 1 || visualViewport.scale !== 1 ||
        scrollX || scrollY || document.documentElement.outerHTML !== (done ? opened : original) ||
        !summary.isConnected || section.open !== done || box().some((v,i) => v !== bounds[i])) throw Error();
    if (point) {
      if (done || opened || document.elementFromPoint(point.x, point.y) !== summary || Date.now() >= deadline) throw Error();
      summary.click();
      if (!section.open) throw Error();
      opened = document.documentElement.outerHTML;
    }
    return section.open;
  } };
}

export async function bindDisclosure(browser, { loaderId, digest }) {
  requireMatch(owned.delete(browser) && loaderId && /^[a-f0-9]{64}$/.test(digest));
  const { send, targetId } = browser;
  async function verify() {
    const { frameTree: { frame, childFrames } } = await send('Page.getFrameTree');
    requireMatch(frame.id === targetId && frame.loaderId === loaderId && !childFrames?.length &&
      frame.url.length < 32768 && frame.url.startsWith('data:text/html;base64,') &&
      createHash('sha256').update(frame.url).digest('hex') === digest);
    const pages = (await send('Target.getTargets')).targetInfos.filter(t => t.type === 'page' &&
      (!browser.context || t.browserContextId === browser.context));
    requireMatch(pages.length === 1 && pages[0].targetId === targetId);
  }
  await verify();
  const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: targetId, worldName: 'handoff' });
  const { result: { objectId }, exceptionDetails } = await send('Runtime.evaluate', {
    contextId: executionContextId, expression: '(' + disclosure + ')()'
  });
  // CDP also assigns object IDs to exceptions. Never inspect them as a page handle.
  if (exceptionDetails || !objectId) throw new Error('Visual handoff unavailable');
  const call = async (functionDeclaration, ...args) => {
    const result = await send('Runtime.callFunctionOn', { objectId, functionDeclaration,
      arguments: args.map(value => ({ value })), returnByValue: true });
    requireMatch(!result.exceptionDetails);
    return result.result.value;
  };
  const bounds = await call('function(){return this.bounds}');
  requireMatch(Array.isArray(bounds) && bounds.length === 4);
  const [x, y, width, height] = bounds;
  requireMatch(bounds.every(Number.isFinite) && x >= 0 && y >= 0 && width > 0 && height > 0 &&
    x + width <= 360 && y + height <= 240);
  const inspect = (done, ...args) => call('function(...a){return this.inspect(...a)}', done, ...args);
  return {
    bounds,
    async validate() {
      await verify();
      requireMatch(await inspect(false) === false);
    },
    async image(done, guard) {
      await verify();
      requireMatch(await inspect(done) === done);
      guard();
      const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true,
        clip: { x: 0, y: 0, width: 360, height: 240, scale: 1 } });
      await verify();
      requireMatch(await inspect(done) === done && data.length <= 65536);
      const png = Buffer.from(data, 'base64');
      requireMatch(png.readUInt32BE(16) === 360 && png.readUInt32BE(20) === 240);
      guard();
      return data;
    },
    async expand(point, deadline, consume) {
      await verify();
      consume();
      // Never dispatch a coordinate to a possibly replaced document.
      requireMatch(await inspect(false, point, deadline) === true);
    }
  };
}
