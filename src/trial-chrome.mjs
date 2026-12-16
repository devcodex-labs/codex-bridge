// A private, disposable Windows Chrome. No caller-supplied executable, profile or endpoint.
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const unavailable = () => new Error('Trial browser unavailable');
function requireMatch(ok) { if (!ok) throw unavailable(); }

// Internal transport shared with the opt-in local browser test. Never exposed by MCP.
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
      try { socket.send(JSON.stringify({ id, method, params, sessionId: session })); }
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
    return { send, close, targetId, signal: failure.signal, dir, get exitCode() { return child.exitCode; } };
  } catch {
    await close();
    throw new Error('Trial browser unavailable at ' + stage);
  }
}

const width = 320, height = 160;
const page = '<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" ' +
  'content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">' +
  '<style>body{margin:0;background:#142438;color:white;text-align:center;font:18px/64px Arial}' +
  'button{position:absolute;left:64px;top:72px;width:192px;height:56px;border:0;border-radius:12px;' +
  'background:#aef3dc;color:#142438;font:bold 20px Arial}button:disabled{background:#ddd}</style>' +
  '<body>LOCAL DEMO · <output>0</output><button type="button">+ 1</button>';
const url = 'data:text/html;base64,' + Buffer.from(page).toString('base64');

// Retain a remote object in this document's isolated world. A successor document
// cannot inherit it. The only mutation and its final checks run in one JS turn.
function fixture() {
  const button = document.querySelector('button'), counter = document.querySelector('output');
  let count = 0, original = document.documentElement.outerHTML;
  button.onclick = () => {
    if (count) return;
    counter.textContent = String(++count);
    button.disabled = true;
    button.textContent = 'DONE';
    original = document.documentElement.outerHTML;
  };
  return { inspect(expected, point, deadline) {
    const r = button.getBoundingClientRect();
    if (document.visibilityState !== 'visible' || document.documentElement.outerHTML !== original ||
        innerWidth !== 320 || innerHeight !== 160 || devicePixelRatio !== 1 || visualViewport.scale !== 1 ||
        r.x !== 64 || r.y !== 72 || r.width !== 192 || r.height !== 56 ||
        count !== expected || counter.textContent !== String(expected)) throw Error();
    if (point) {
      if (count || document.elementFromPoint(point.x, point.y) !== button || Date.now() >= deadline) throw Error();
      button.click();
    }
    return count;
  } };
}

export async function syntheticPage(browser) {
  const { send, targetId } = browser;
  await send('Emulation.setDeviceMetricsOverride', { width, height, mobile: false, deviceScaleFactor: 1 });
  const { frameId, loaderId } = await send('Page.navigate', { url });
  requireMatch(frameId && loaderId);
  async function sameDocument() {
    const { frameTree: { frame, childFrames } } = await send('Page.getFrameTree');
    requireMatch(frame.id === frameId && frame.loaderId === loaderId && frame.url === url && !childFrames?.length);
    const pages = (await send('Target.getTargets')).targetInfos.filter(t => t.type === 'page');
    requireMatch(pages.length === 1 && pages[0].targetId === targetId);
  }
  for (let i = 0; i < 40; i++) {
    if ((await send('Page.getFrameTree')).frameTree.frame.loaderId === loaderId &&
        (await send('Runtime.evaluate', { expression: 'document.readyState' })).result.value === 'complete') break;
    await delay(50);
  }
  await sameDocument();
  const { executionContextId } = await send('Page.createIsolatedWorld', { frameId, worldName: 'synthetic' });
  const { result: { objectId } } = await send('Runtime.evaluate', { contextId: executionContextId, expression: '(' + fixture + ')()' });
  requireMatch(objectId);
  async function inspect(expected, point, deadline) {
    const { result } = await send('Runtime.callFunctionOn', { objectId, functionDeclaration:
      'function(n,p,d){ return this.inspect(n,p,d) }', arguments: [expected, point, deadline].map(value => ({ value })) });
    requireMatch(result.value === (point ? 1 : expected));
  }
  return {
    async image(count) {
      await sameDocument();
      await inspect(count);
      const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true,
        clip: { x: 0, y: 0, width, height, scale: 1 } });
      await sameDocument();
      await inspect(count);
      requireMatch(data.length <= 65536);
      const png = Buffer.from(data, 'base64');
      requireMatch(png.readUInt32BE(16) === width && png.readUInt32BE(20) === height);
      return data;
    },
    async activate(point, deadline, consume) {
      await sameDocument();
      await inspect(0);
      consume();
      await inspect(0, point, deadline);
    }
  };
}
