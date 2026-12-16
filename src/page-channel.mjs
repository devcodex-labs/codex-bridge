import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { request } from 'node:http';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

// One short-lived duplex stream over the relay's existing discovery listener.
// The public correlation tag never authorizes access. Check both ends against
// the live Windows process tree, without reading command lines or credentials.
const unavailable = () => new Error('Page channel unavailable');
const path = '/managed-page';
const protocol = 'bridge-page-v1';
// Bound the entire native call, including relay authentication and tab reservation.
export const pageCallMs = 220000;

async function verify(socket, relay) {
  const { localPort, remotePort } = socket;
  if (process.platform !== 'win32' || socket.remoteAddress !== '127.0.0.1' || !localPort || !remotePort) throw unavailable();
  const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const cmd = "$ErrorActionPreference='Stop'; " +
    '$peer=@(Get-NetTCPConnection -LocalAddress 127.0.0.1 -RemoteAddress 127.0.0.1 -State Established -LocalPort ' +
    remotePort + ' -RemotePort ' + localPort + '); if($peer.Count -ne 1){exit 1}; ' +
    (relay ? '$parentId=$peer[0].OwningProcess; $childId=' + process.pid :
      '$childId=$peer[0].OwningProcess; $parentId=' + process.pid) +
    '; $birth=[datetime]::MaxValue; for($i=0;$i -le 6;$i++){' +
    '$p=Get-CimInstance Win32_Process -Filter "ProcessId=$childId" -Property ProcessId,ParentProcessId,CreationDate; ' +
    'if(!$p -or $p.CreationDate -gt $birth){exit 1}; if($i -and $p.ProcessId -eq $parentId){exit 0}; ' +
    '$birth=$p.CreationDate; $childId=$p.ParentProcessId}; exit 1';
  await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', cmd],
    { timeout: 8000, windowsHide: true, maxBuffer: 1024,
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot } });
  if (socket.destroyed || socket.remotePort !== remotePort) throw unavailable();
}

function channel(socket, limit) {
  let pending, buffer = '';
  socket.on('end', () => socket.destroy());
  socket.on('error', () => socket.destroy());
  socket.on('close', () => pending?.reject(unavailable()));
  socket.on('data', chunk => {
    buffer += chunk.toString('utf8');
    if (!pending || buffer.length > limit) return socket.destroy();
    if (!buffer.includes('\n')) return;
    try {
      pending.resolve(JSON.parse(buffer));
      pending = undefined;
      buffer = '';
    } catch { socket.destroy(); }
  });
  return {
    close: () => socket.destroy(),
    onClose: fn => socket.once('close', fn),
    send(value) {
      if (socket.destroyed || !socket.writable) throw unavailable();
      socket.write(JSON.stringify(value) + '\n');
    },
    read() {
      if (pending || socket.destroyed) throw unavailable();
      pending = Promise.withResolvers();
      return pending.promise;
    }
  };
}

export function acceptPage(service, available, handle, verifyPeer = verify) {
  service.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(165000, () => socket.destroy());
    try {
      if (req.url !== path || req.method !== 'GET' || req.headers.upgrade !== protocol ||
          req.headers.origin || head.length || !available()) throw unavailable();
      await verifyPeer(socket, true);
      const peer = channel(socket, 512);
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ' + protocol + '\r\n\r\n');
      await handle(peer, await peer.read());
    } catch { socket.destroy(); }
  });
}

function connectPage(port, signal, verifyPeer = verify) {
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw unavailable();
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, agent: false, signal,
      headers: { Connection: 'Upgrade', Upgrade: protocol } });
    req.on('error', () => reject(unavailable()));
    req.on('response', res => { res.destroy(); reject(unavailable()); });
    req.on('upgrade', async (res, socket, head) => {
      socket.on('error', () => socket.destroy());
      signal.addEventListener('abort', () => socket.destroy(), { once: true });
      try {
        if (res.headers.upgrade !== protocol || head.length) throw unavailable();
        await verifyPeer(socket, false);
        signal.throwIfAborted();
        resolve(channel(socket, 150000));
      } catch { socket.destroy(); reject(unavailable()); }
    });
    req.end();
  });
}

// Created only by a verified live native item, never by an SDK argument.
export function pageSession({ tag, pageId, port }, item, scope, dispose, verifyPeer) {
  const args = item.arguments;
  if ((!verifyPeer && process.platform !== 'win32') || !scope.expectedDeviceId || !Number.isSafeInteger(port) ||
      args?.pageId !== pageId || args.publicDocument !== true || Object.keys(args).length !== 3 ||
      typeof args.requestKey !== 'string' || !/^[a-zA-Z0-9_-]{12,64}$/.test(args.requestKey)) return;
  const abort = new AbortController();
  let peer, state, token, expires = Date.now() + 55000, busy = false;
  let timer = setTimeout(close, 55000).unref();
  function close() {
    if (abort.signal.aborted) return;
    abort.abort();
    clearTimeout(timer);
    token = undefined;
    peer?.close();
    dispose();
  }
  function limit(result) {
    if (!Number.isSafeInteger(result.expires) || result.expires <= Date.now() ||
        result.expires > Date.now() + 151000) throw unavailable();
    clearTimeout(timer);
    expires = result.expires;
    // The relay owns the deadline. Leave a short interval for its terminal close.
    timer = setTimeout(close, expires - Date.now() + 500).unref();
    state = result.state;
  }
  async function bind() {
    peer = await connectPage(port, abort.signal, verifyPeer);
    peer.onClose(close);
    if (abort.signal.aborted || Date.now() >= expires) throw unavailable();
    peer.send({ pageId, tag, requestKey: args.requestKey });
    const initial = await peer.read();
    if (initial.state !== 'waiting' || abort.signal.aborted || Date.now() >= expires) throw unavailable();
    limit(initial);
  }
  const ready = bind().catch(close);
  return {
    scope, itemId: item.id, close,
    available: () => state === 'waiting' && !busy && !token && !abort.signal.aborted && Date.now() < expires,
    async perform({ action, ticket, x, y }, check) {
      if (busy || ticket !== token || Boolean(action) !== Boolean(token)) throw unavailable();
      busy = true;
      try {
        await ready;
        check();
        if (abort.signal.aborted || Date.now() >= expires) throw unavailable();
        let frame;
        if (action) {
          if ((action === 'take' && state !== 'waiting') || (action === 'select' && !['held','changed'].includes(state))) throw unavailable();
          token = undefined;
          peer.send({ action, x, y });
          const result = await peer.read();
          if (action === 'cancel' || action === 'return') {
            if (result.state !== (action === 'return' ? 'returned' : 'cancelled')) throw unavailable();
            close();
            return { state: result.state };
          }
          if (result.state !== (action === 'take' ? 'held' : 'changed') ||
              typeof result.data !== 'string' || result.data.length > 131072) throw unavailable();
          limit(result);
          frame = result;
        }
        check();
        token = randomBytes(32).toString('base64url');
        return { state, token, frame, expires, scope };
      } catch { close(); throw unavailable(); }
      finally { busy = false; }
    }
  };
}
