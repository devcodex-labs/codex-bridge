// A private, disposable Windows Chrome. No caller-supplied executable, profile or endpoint.
import { bindDisclosure as bind } from '../../scripts/page-disclosure.mjs';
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
export async function isolatedChrome(highDpi = false) {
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
        try { await send('Browser.close', {}, null); } catch {}
        socket.close();
      }
      fail();
      if (child?.pid && !await Promise.race([exited, delay(8000, false, { ref: false })])) {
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
      ...(highDpi ? ['--force-device-scale-factor=1.5', '--window-size=1440,900'] : []),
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

export async function bindDisclosure(browser, proof) {
  requireMatch(owned.delete(browser));
  return bind(browser, proof);
}
