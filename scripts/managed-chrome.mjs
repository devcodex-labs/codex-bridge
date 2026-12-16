import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, watch } from 'node:fs';
import { lstat, readdir, realpath, unlink } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { userDataRoot } from '../src/launcher/config.mjs';
import { readState, replaceState, stateDirectory } from '../src/launcher/state.mjs';
import { managedTabs } from './managed-tabs.mjs';
import { pageTool } from './page-request.mjs';

const ownerPath = fileURLToPath(new URL('./managed-chrome.ps1', import.meta.url));
const upstreamName = 'chrome-devtools-mcp';
export const managedFrameLimit = 8 * 1024 * 1024;
const browserPath = /^\/devtools\/browser\/[0-9a-f-]{36}$/i;
const fail = code => new Error('managed-' + code);
const validCode = /^managed-[a-z-]+$/;
const errorCode = error => validCode.test(error?.message) ? error.message : 'managed-operation-failed';

function localPath(value) {
  return typeof value === 'string' && /^[a-z]:[/\\][^:"<>\u0000-\u001f]+$/i.test(value);
}

async function exact(file, systemBinary = false) {
  if (!localPath(file)) throw fail('path-invalid');
  const normalized = path.resolve(file);
  const resolved = await realpath(normalized);
  const info = await lstat(normalized);
  if (path.relative(resolved, normalized) || info.isSymbolicLink() ||
      (!info.isFile() || (!systemBinary && info.nlink !== 1))) throw fail('redirected-path');
  return resolved;
}

function readEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(systemroot|windir|systemdrive|comspec|localappdata|appdata|userprofile|programfiles(?:\(x86\))?|temp|tmp|username|userdomain)$/i.test(key)));
}

// The reviewed 1.14.0 distribution is self contained. Pin the entire tree,
// including lazy imports, rather than trusting a version label or a bin shim.
const distribution = '13e8dc945c6415438f9d47e8148b5949958a0aad3eb3b3da0bf9781490e22ca6';
const sha = data => createHash('sha256').update(data).digest('hex');
export async function verifyDistribution(root) {
  const lines = [];
  let total = 0;
  async function visit(relative, depth) {
    const directory = path.join(root, relative);
    const children = await readdir(directory, { withFileTypes: true });
    if (depth > 16 || !children.length || children.length > 392) throw fail('mcp-tree');
    for (const item of children) {
      const name = relative + item.name;
      if (item.isDirectory()) await visit(name + '/', depth + 1);
      else {
        if (!item.isFile() || lines.length >= 392) throw fail('mcp-tree');
        const data = await readState(path.join(root, name), { bytes: true, limit: 12 * 1024 * 1024 });
        total += data.length;
        if (total > 11519888) throw fail('mcp-tree');
        lines.push(name + ' ' + sha(data));
      }
    }
  }
  await visit('', 0);
  if (sha(lines.sort().join('\n')) !== distribution) throw fail('mcp-integrity');
}

const workerFile = root => path.join(root, 'managed-chrome', 'worker', 'managed-chrome.json');

async function verifyMcp(entry, worker) {
  if (path.basename(entry) !== 'chrome-devtools-mcp.js' || /(?:^|[\\/])(?:_npx|npm-cache)(?:[\\/]|$)/i.test(entry)) {
    throw fail('approved-mcp-install-required');
  }
  let directory = path.dirname(entry);
  for (let depth = 0; depth < 9; depth++, directory = path.dirname(directory)) {
    if (path.basename(directory) !== upstreamName || path.basename(path.dirname(directory)) !== 'node_modules') continue;
    const manifest = await readState(await exact(path.join(directory, 'package.json')));
    const bin = manifest.bin?.[upstreamName];
    if (manifest.name === upstreamName && manifest.version === '1.14.0' &&
        typeof bin === 'string' && !path.isAbsolute(bin) && !path.relative(path.resolve(directory, bin), entry)) {
      if (worker) {
        await stateDirectory(directory, directory);
        await verifyDistribution(directory);
      }
      return directory;
    }
  }
  throw fail('approved-mcp-install-required');
}

export async function loadManagedChrome(file, { checkExecutables = true } = {}) {
  if (process.platform !== 'win32') throw fail('windows-only');
  const config = await exact(file);
  if (path.basename(config) !== 'managed-chrome.json') throw fail('config-path');
  const directory = path.dirname(config);
  // Also validate ancestors. A redirected parent can bypass an exact-file check.
  await stateDirectory(directory, directory);
  const value = await readState(config, { limit: 16384 });
  const worker = value.owner === 'bridge';
  const keys = Object.keys(value).sort().join(',');
  if (worker && (path.relative(workerFile(userDataRoot()), config) ||
      !['chrome,mcp,owner,port', 'chrome,mcp,owner,port,profile', 'allowSandboxRead,chrome,mcp,owner,port,profile'].includes(keys) ||
      ('allowSandboxRead' in value && value.allowSandboxRead !== true))) throw fail('worker-config');
  if ((!worker && keys !== 'chrome,mcp,port') || !localPath(value.chrome) || !localPath(value.mcp) ||
      !Number.isInteger(value.port) || value.port < 1024 || value.port > 65535) throw fail('config-invalid');
  let profileId;
  const profile = worker && 'profile' in value ? value.profile : undefined;
  if (worker && 'profile' in value) {
    const known = path.join(process.env.LOCALAPPDATA, 'CodexChromeMCP', 'profiles', 'dedicated');
    if (!localPath(profile) || known.toLowerCase() !== profile.toLowerCase() ||
        !await stateDirectory(profile, profile)) throw fail('dedicated-profile-required');
    const info = await lstat(profile, { bigint: true });
    if (!info.isDirectory() || !info.ino) throw fail('dedicated-profile-required');
    profileId = info.dev + ':' + info.ino;
  }
  // Cleanup still compares the canonical configuration with the protected
  // registration. Missing executables do not invalidate that local identity.
  let chrome = path.resolve(value.chrome);
  let mcp = path.resolve(value.mcp);
  let packageRoot;
  if (checkExecutables) {
    chrome = await exact(chrome);
    const chromeRoots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA];
    const approved = chromeRoots.filter(localPath).some(base =>
      !path.relative(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'), chrome));
    if (!approved) throw fail('chrome-install-required');
    mcp = await exact(mcp);
    packageRoot = await verifyMcp(mcp, worker);
  }
  const shell = await exact(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), true);
  const browser = { chrome, mcp, port: value.port };
  if (worker) Object.assign(browser, { owner: 'bridge', profile, profileId, allowSandboxRead: value.allowSandboxRead === true });
  return { config, browser, shell, directory, worker, packageRoot };
}

async function windows(instance, action, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(instance.shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', ownerPath, action], {
      env: readEnvironment(), timeout: 9000, windowsHide: true, maxBuffer: 8192, signal
    }, (error, stdout, stderr) => {
      if (error) {
        const code = stderr.trim();
        reject(validCode.test(code) ? new Error(code) :
          fail(error.killed && !signal?.aborted ? 'windows-operation-timeout' : 'windows-operation-failed'));
      } else {
        try { resolve(JSON.parse(stdout)); } catch { reject(fail('windows-operation-failed')); }
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ config: instance.config, ...instance.browser, packageRoot: instance.packageRoot }) + '\n');
  });
}

export function discoveryEndpoint(port, data) {
  try {
    const ws = new URL(data.webSocketDebuggerUrl);
    if (!/^Chrome\/[\d.]+$/.test(data.Browser) || !/^\d+\.\d+$/.test(data['Protocol-Version']) ||
        ws.protocol !== 'ws:' || ws.hostname !== '127.0.0.1' || Number(ws.port) !== port ||
        ws.username || ws.password || ws.search || ws.hash || !browserPath.test(ws.pathname)) throw fail('discovery-invalid');
    return ws.href;
  } catch { throw fail('discovery-invalid'); }
}

function requestEndpoint(port, read) {
  return new Promise((resolve, reject) => {
    const request = get({ hostname: '127.0.0.1', port, path: '/json/version', agent: false, signal: AbortSignal.timeout(1250) },
      response => {
        if (response.statusCode !== 200) {
          request.destroy(fail('discovery-invalid'));
          return;
        }
        let size = 0;
        const chunks = [];
        response.on('data', chunk => {
          size += chunk.length;
          if (size > 8192) request.destroy(fail('discovery-invalid'));
          else chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          try { resolve(read(port, JSON.parse(Buffer.concat(chunks)))); } catch { reject(fail('discovery-invalid')); }
        });
      });
    request.on('error', reject);
  });
}

function processKey(owner) { return owner.pid + ':' + owner.birth + ':' + owner.ownerPid; }

export async function attestChrome(port, first, observe, read = requestEndpoint) {
  if (first.state !== 'ready') throw fail('browser-not-ready');
  const endpoint = await read(port, discoveryEndpoint);
  const current = await observe();
  if (current.state !== 'ready' || processKey(first) !== processKey(current)) throw fail('browser-generation-changed');
  return { key: processKey(first), endpoint };
}

function environmentForUpstream() {
  const env = readEnvironment();
  env.PATH = [path.dirname(process.execPath), path.join(process.env.SystemRoot, 'System32')].join(path.delimiter);
  env.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS = '1';
  return env;
}

async function* jsonLines(stream) {
  const frame = Buffer.allocUnsafe(managedFrameLimit);
  let size = 0;
  let discard = false;
  for await (const data of stream) {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    for (let offset = 0; offset < chunk.length;) {
      const newline = chunk.indexOf(10, offset);
      const end = newline === -1 ? chunk.length : newline;
      if (!discard) {
        if (size + end - offset > frame.length) {
          discard = true;
          yield { error: 'message-too-large' };
        } else {
          size += chunk.copy(frame, size, offset, end);
        }
      }
      if (newline !== -1) {
        if (!discard && size) {
          const line = frame.toString('utf8', 0, size);
          if (line.trim()) yield { line };
        }
        size = 0;
        discard = false;
      }
      offset = end + 1;
    }
  }
  if (size && !discard) yield { error: 'incomplete-message' };
}

const rpcId = id => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
const isResponse = message => message && rpcId(message.id) &&
  (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'));
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
function rejection(entry, error) {
  const code = errorCode(error);
  return entry.tool ? { jsonrpc: '2.0', id: entry.id, result: {
    isError: true, content: [{ type: 'text', text: code }]
  } } : rpcError(entry.id, -32000, code);
}
function writeLine(stream, line) {
  return new Promise((resolve, reject) => stream.write(line + '\n', error => error ? reject(error) : resolve()));
}

export function managedToolGate(requireDiscovery = false, observePages = false) {
  let last;
  let active;
  let needsPages = false;
  // Page IDs are local to one upstream. Never infer them from URLs, text or focus.
  const pages = new Map();
  const field = 'codexBridge/page';
  function observe({ tool, pageId, context }, result, { pages: rows, snapshot, reconnected }) {
    if (reconnected) { pages.clear(); return; }
    if (result.isError || result.truncated || !Array.isArray(result.content)) return;
    if (tool === 'close_page') pages.delete(pageId);
    if (tool === 'new_page' && typeof context === 'string' && context.length && Array.isArray(rows)) {
      const matches = rows.filter(row => row?.isolatedContext === context);
      const page = matches[0];
      if (matches.length !== 1 || page.selected !== true || rows.filter(row => row?.selected).length !== 1 ||
          !Number.isSafeInteger(page.id) || page.id <= 0 || rows.filter(row => row?.id === page.id).length !== 1) return;
      pageId = page.id;
      if (pages.size >= 64) pages.delete(pages.keys().next().value);
      pages.set(pageId, randomBytes(16).toString('hex'));
    } else if (tool !== 'take_snapshot' || !snapshot || typeof snapshot !== 'object') return;
    const tag = pages.get(pageId);
    if (tag) result._meta = { ...result._meta, [field]: { tag, pageId } };
  }
  return {
    admit(id, tool, generation, args) {
      if (active) throw fail('tool-in-progress');
      if (last && last !== generation) { needsPages = true; pages.clear(); }
      if (!last && requireDiscovery && !['list_pages', 'new_page'].includes(tool)) {
        throw fail('refresh-pages-after-reconnect');
      }
      last = generation;
      if (needsPages && tool !== 'list_pages') throw fail('refresh-pages-after-reconnect');
      active = { id, tool, context: args?.isolatedContext, pageId: args?.pageId };
    },
    settle(message) {
      if (active && active.id === message.id && isResponse(message)) {
        if (message.result && !message.error) {
          const { result } = message;
          const structured = result.structuredContent;
          // Structured output is private to this adapter. Preserve the existing text contract.
          delete result.structuredContent;
          if (result._meta) delete result._meta[field];
          if (observePages) observe(active, result, structured ?? {});
        }
        if (active.tool === 'list_pages' && message.result && !message.result.isError) needsPages = false;
        active = undefined;
      }
    },
    get busy() { return Boolean(active); }
  };
}

// An opaque browser-generation + CDP tab identity, never a handoff ticket.
// A reconnect can renumber every page. Do not correlate by URL or selection.
export async function tabReferences(endpoint, rows, getTab) {
  if (!Array.isArray(rows) || rows.length > 64) return [];
  const refs = [];
  const seen = new Set();
  for (const { id } of rows) {
    if (!Number.isSafeInteger(id) || id < 1 || seen.has(id)) return [];
    const tab = await getTab(id);
    if (typeof tab !== 'string' || !/^[a-f0-9]{32}$/i.test(tab) || seen.has(tab)) return [];
    seen.add(id);
    seen.add(tab);
    refs.push({ pageId: id, tabRef: sha(endpoint + ':' + tab).slice(0, 32) });
  }
  return refs;
}

// A private, single-purpose wake-up. No executable, paths, URL or arguments
// come from the requester. Only a live Bridge watches its own registration.
export function watchDedicated(root) {
  const file = workerFile(root);
  if (!existsSync(file)) return;
  let watcher, pending, child, exited, closing = false;
  async function launch(name) {
    const instance = await loadManagedChrome(file);
    if (!instance.worker || closing) return;
    const marker = await readState(path.join(instance.directory, name), { optional: true, limit: 64 });
    if (!Number.isSafeInteger(marker?.until) || marker.until <= Date.now() || marker.until > Date.now() + 26000) return;
    if (closing) return;
    child = spawn(instance.shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy',
      'RemoteSigned', '-File', ownerPath, 'bridge-owner'], {
      env: readEnvironment(), windowsHide: true, stdio: ['pipe', 'ignore', 'ignore']
    });
    exited = new Promise(resolve => child.once('close', code => { child = undefined; resolve(code); }));
    child.on('error', () => {});
    child.stdin.on('error', () => {});
    child.stdin.write(JSON.stringify({ config: file, ...instance.browser, parent: process.pid }) + '\n');
  }
  const failed = () => process.stderr.write('Dedicated Chrome owner unavailable\n');
  try {
    watcher = watch(path.dirname(file), { persistent: false }, (_, name) => {
      if (closing || pending || child || !/^\.demand-[a-f0-9]{32}$/.test(name)) return;
      pending = launch(name).catch(failed).finally(() => { pending = undefined; });
    });
    watcher.on('error', failed);
  } catch { failed(); }
  return {
    async close() {
      closing = true;
      watcher?.close();
      await pending;
      if (!child) return;
      child.stdin.end();
      if (await Promise.race([exited, pause(4000, -1, { ref: false })]) !== 0) {
        child?.unref();
        throw fail('owner-close');
      }
    }
  };
}

async function ensure(instance, entitled) {
  let current = await windows(instance, 'status', entitled);
  if (current.state === 'unregistered') throw fail('not-registered');
  const until = Date.now() + 14000;
  let requested = false;
  let marker;
  try {
    while (current.state !== 'ready' && Date.now() < until) {
      if (!requested && current.state === 'idle') {
        if (instance.worker) {
          const name = path.join(instance.directory, '.demand-' + randomBytes(16).toString('hex'));
          // Publish atomically. A watcher must not see a half-written request.
          await replaceState(name, { until });
          marker = name;
          requested = true;
        } else {
          const launch = await windows(instance, 'demand', entitled);
          requested = launch.requested === true;
        }
      }
      await pause(180, undefined, { signal: entitled });
      current = await windows(instance, 'status', entitled);
    }
  } finally { if (marker) await unlink(marker); }
  if (current.state !== 'ready') throw fail('browser-start-timeout');
  return attestChrome(instance.browser.port, current, () => windows(instance, 'status', entitled));
}

async function stopUpstream(peer) {
  peer.child.stdin.end();
  if (await Promise.race([peer.exited, pause(1200, false, { ref: false })])) return;
  peer.child.kill();
  if (!await Promise.race([peer.exited, pause(1200, false, { ref: false })])) throw fail('upstream-stop-timeout');
}

// Only isolated fixtures supply the deferred handoff assembly.
export async function managedChromeRelay(instance, input, output, createPageRequests) {
  const tabs = createPageRequests && managedTabs(instance.directory);
  const authorizedPath = '/' + randomBytes(24).toString('hex');
  const gate = managedToolGate(instance.worker, Boolean(tabs));
  const pending = new Map();
  let activeTool, upstream, retiring, handshake, initialized;
  let closing = false;
  let serial = 0;

  const ended = new AbortController();
  const finishRelay = new Promise(resolve => ended.signal.addEventListener('abort', resolve, { once: true }));
  const outputFailed = () => ended.abort();
  const send = message => writeLine(output, JSON.stringify(message));

  function release(entry) {
    pending.delete(entry.id);
    if (activeTool === entry) {
      activeTool = undefined;
      if (entry.forwarded) gate.settle({ id: entry.id, error: {} });
    }
    entry.abort.abort();
    if (entry.guard) {
      if (entry.forwarded && !entry.settled) void entry.peer.exited.then(entry.guard.leave).catch(outputFailed);
      else entry.guard.leave();
    }
  }
  function failRequest(entry, error) {
    if (pending.get(entry.id) !== entry) return;
    release(entry);
    if (!closing) void send(rejection(entry, error)).catch(outputFailed);
  }
  function retire(peer, error) {
    if (upstream !== peer) return;
    upstream = undefined;
    pages?.reset();
    tabs?.reset();
    peer.probe?.resolve();
    peer.restore?.reject(error);
    for (const entry of pending.values()) {
      if (entry.peer === peer) failRequest(entry, error);
    }
    // Only an owned stdio child is stopped. Its browser attachment is not the owner.
    retiring = stopUpstream(peer);
    void retiring.catch(() => {});
  }

  const service = createServer({ requestTimeout: 12000, headersTimeout: 4000, keepAliveTimeout: 500 },
    async (request, response) => {
      const tool = activeTool;
      if (request.method !== 'GET' || request.url !== authorizedPath + '/json/version' ||
          !tool?.forwarded || !tool.owner || tool.peer !== upstream) {
        response.writeHead(404).end();
        return;
      }
      try {
        const signal = AbortSignal.any([AbortSignal.timeout(14000), tool.abort.signal]);
        const owned = await windows(instance, 'status', signal);
        const proof = await attestChrome(instance.browser.port, owned, () => windows(instance, 'status', signal));
        if (proof.key !== tool.owner.key || proof.endpoint !== tool.owner.endpoint || activeTool !== tool ||
            tool.peer !== upstream || signal.aborted) throw fail('browser-generation-changed');
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          .end(JSON.stringify({ webSocketDebuggerUrl: proof.endpoint }));
      } catch { response.writeHead(503).end(); }
    });
  service.maxConnections = 4;
  const pages = createPageRequests?.(service, tabs);
  await new Promise((resolve, reject) => {
    service.once('error', reject);
    service.listen(0, '127.0.0.1', resolve);
  });

  async function pageTarget(peer, pageId) {
    const probe = peer.probe = { id: randomBytes(24).toString('hex'), ...Promise.withResolvers() };
    const timer = setTimeout(() => probe.resolve(), 3000);
    try {
      await writeLine(peer.child.stdin, JSON.stringify({ jsonrpc: '2.0', id: probe.id,
        method: 'tools/call', params: { name: 'get_tab_id', arguments: { pageId } } }));
      return await probe.promise;
    } finally {
      clearTimeout(timer);
      peer.probe = undefined;
    }
  }

  async function complete(entry, message) {
    const result = message.result;
    if (entry.method === 'tools/list' && Array.isArray(result?.tools)) {
      result.tools = result.tools.filter(t => t.name !== 'get_tab_id' && t.name !== pageTool.name);
      if (pages) result.tools.push(pageTool);
    }
    if (entry.tool) {
      const reconnect = result?.structuredContent?.reconnected;
      const rows = result?.structuredContent?.pages;
      gate.settle(message);
      if (pages) {
        if (reconnect) { pages.reset(); tabs.reset(); }
        else if (await entry.observe(result, id => pageTarget(entry.peer, id), rows).catch(() => false)) {
          pages.offer(result._meta['codexBridge/page']);
        }
        tabs.filter(result, rows, entry.guard.paused);
      }
      if (instance.worker && !entry.guard?.paused.size && !result?.isError && !reconnect &&
          ['list_pages', 'new_page'].includes(entry.name) && Array.isArray(result?.content)) {
        const refs = await tabReferences(entry.owner.endpoint, rows, id => {
          entry.abort.signal.throwIfAborted();
          return pageTarget(entry.peer, id);
        }).catch(() => []);
        if (refs.length) result.content.push({ type: 'text', text: 'Bridge tab references: ' + JSON.stringify(refs) });
      }
    }
    if (pending.get(entry.id) !== entry) return;
    entry.settled = true;
    release(entry);
    await send(message);
  }

  async function receive(peer) {
    try {
      for await (const frame of jsonLines(peer.child.stdout)) {
        if (upstream !== peer) return;
        if (frame.error) {
          retire(peer, fail(frame.error));
          return;
        }
        let message;
        try {
          const safe = frame.line.replaceAll(authorizedPath, '/<private-discovery>')
            .replace(/ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[0-9a-f-]{36}/gi, '<private-endpoint>');
          message = JSON.parse(safe);
          if (message?.jsonrpc !== '2.0' || (!isResponse(message) && typeof message.method !== 'string')) {
            throw fail('invalid-upstream-frame');
          }
        } catch {
          retire(peer, fail('invalid-upstream-frame'));
          return;
        }
        if (isResponse(message)) {
          if (peer.probe?.id === message.id) {
            peer.probe.resolve(!message.result?.isError && message.result?.structuredContent?.tabId);
            continue;
          }
          if (peer.restore?.id === message.id) {
            peer.restore.resolve(message);
            continue;
          }
          const entry = pending.get(message.id);
          if (entry?.peer !== peer || !entry.forwarded) continue;
          if (entry.method === 'initialize' && typeof message.result?.protocolVersion === 'string') {
            handshake = { line: entry.initialize, id: entry.id, version: message.result.protocolVersion };
          }
          void complete(entry, message).catch(outputFailed);
          continue;
        } else if (peer.restore) continue;
        await send(message).catch(outputFailed);
      }
      retire(peer, fail('upstream-closed'));
    } catch {
      retire(peer, fail('upstream-closed'));
    }
  }

  async function restore(peer) {
    const response = Promise.withResolvers();
    void response.promise.catch(() => {});
    peer.restore = { ...response, id: handshake.id };
    const timeout = setTimeout(() => response.reject(fail('upstream-initialize-timeout')), 8000);
    try {
      // Only MCP negotiation is repeated. No inventory request or tool call is replayed.
      await writeLine(peer.child.stdin, handshake.line);
      const reply = await response.promise;
      if (reply.result?.protocolVersion !== handshake.version) throw fail('upstream-initialize-failed');
      await writeLine(peer.child.stdin, initialized);
    } finally {
      clearTimeout(timeout);
      peer.restore = undefined;
    }
  }

  function startUpstream() {
    const child = spawn(process.execPath, [instance.browser.mcp,
      '--browserUrl=http://127.0.0.1:' + service.address().port + authorizedPath,
      '--experimentalStructuredContent', '--experimentalInteropTools', '--no-usage-statistics', '--no-performance-crux'], { windowsHide: true, cwd: instance.directory,
      env: environmentForUpstream(), stdio: ['pipe', 'pipe', 'pipe'] });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    const exited = new Promise(resolve => child.once('close', () => resolve(true)));
    const peer = { child, exited, serial: ++serial };
    upstream = peer;
    child.once('error', () => retire(peer, fail('upstream-closed')));
    void exited.then(() => retire(peer, fail('upstream-closed')));
    void receive(peer);
    peer.ready = handshake && initialized ? restore(peer).catch(error => {
      retire(peer, error);
      throw error;
    }) : Promise.resolve();
    void peer.ready.catch(() => {});
    return peer;
  }

  async function forward(entry, line, params) {
    try {
      if (entry.handoff) {
        const result = await pages.wait(params.arguments, entry.abort.signal);
        if (pending.get(entry.id) !== entry) return;
        release(entry);
        return send({ jsonrpc: '2.0', id: entry.id, result });
      }
      if (entry.tool) {
        if (params?.name === 'get_tab_id' || params?.name === pageTool.name || entry.task) throw fail('unsupported-tool');
        // Reserve before Windows ownership checks when the fixture enables handoff.
        entry.guard = tabs?.reserve(upstream, params?.name, params?.arguments);
      }
      if (retiring) await retiring;
      if (entry.abort.signal.aborted) return;
      if (!upstream && instance.worker && serial) {
        await verifyDistribution(instance.packageRoot);
        if (entry.abort.signal.aborted) return;
      }
      const peer = upstream ?? startUpstream();
      entry.peer = peer;
      await peer.ready;
      if (entry.abort.signal.aborted) return;
      if (entry.tool) {
        const signal = AbortSignal.any([AbortSignal.timeout(26000), entry.abort.signal]);
        entry.owner = await ensure(instance, signal);
        if (entry.abort.signal.aborted) return;
        if (tabs) entry.observe = await tabs.begin(entry.owner, peer, params?.name, params?.arguments);
        if (entry.abort.signal.aborted) return;
        gate.admit(entry.id, params?.name, peer.serial + ':' + entry.owner.key + ':' + entry.owner.endpoint, params?.arguments);
      }
      entry.forwarded = true;
      await writeLine(peer.child.stdin, line);
    } catch (error) {
      if (entry.forwarded) retire(entry.peer, fail('upstream-closed'));
      failRequest(entry, error);
    }
  }

  function cancel(message, line) {
    const id = message.params?.requestId;
    if (Object.hasOwn(message, 'id') || !rpcId(id) ||
        (message.params.reason !== undefined && typeof message.params.reason !== 'string')) return;
    const entry = pending.get(id);
    if (!entry || entry.method === 'initialize' || entry.task) return;
    release(entry);
    if (entry.forwarded) {
      // Preserve wire order. End follows the single cancellation write even when
      // the server omits a terminal response or finishes the original operation.
      void writeLine(entry.peer.child.stdin, line).catch(() => {});
      retire(entry.peer, fail('upstream-cancelled'));
    }
  }

  async function fromClient() {
    for await (const frame of jsonLines(input)) {
      if (frame.error) {
        await send(rpcError(null, -32600, 'managed-' + frame.error));
        continue;
      }
      const { line } = frame;
      let message;
      try { message = JSON.parse(line); } catch {
        await send(rpcError(null, -32700, 'managed-invalid-json'));
        continue;
      }
      if (message?.jsonrpc !== '2.0') {
        await send(rpcError(null, -32600, 'managed-invalid-request'));
        continue;
      }
      const { id, method } = message;
      if (method === 'tools/call' && !rpcId(id)) continue;
      if (method === 'notifications/cancelled') {
        cancel(message, line);
        continue;
      }
      if (rpcId(id) && typeof method === 'string') {
        if (pending.has(id)) {
          await send(rpcError(null, -32600, 'managed-duplicate-id'));
          continue;
        }
        const entry = { id, method, abort: new AbortController(), tool: method === 'tools/call',
          task: Boolean(message.params?.task), initialize: method === 'initialize' ? line : undefined };
        if ((entry.tool && activeTool) || pending.size >= 16) {
          await send(rejection(entry, fail(entry.tool && activeTool ? 'tool-in-progress' : 'too-many-requests')));
          continue;
        }
        entry.handoff = pages && entry.tool && !entry.task && message.params?.name === pageTool.name;
        entry.name = message.params?.name;
        pending.set(id, entry);
        if (entry.tool && !entry.handoff) activeTool = entry;
        void forward(entry, line, message.params);
      } else if (upstream && !upstream.restore) {
        if (method === 'notifications/initialized' && handshake) initialized = line;
        const peer = upstream;
        if (peer.child.stdin.writableLength + Buffer.byteLength(line) + 1 > managedFrameLimit) {
          retire(peer, fail('upstream-write-limit'));
        } else {
          void writeLine(peer.child.stdin, line).catch(() => retire(peer, fail('upstream-closed')));
        }
      }
    }
  }

  output.on('error', outputFailed);
  try {
    await Promise.race([fromClient(), finishRelay]);
    return ended.signal.aborted ? 1 : 0;
  } finally {
    closing = true;
    pages?.reset();
    tabs?.reset();
    input.destroy();
    for (const entry of pending.values()) release(entry);
    if (upstream) retire(upstream, fail('upstream-closed'));
    service.closeAllConnections();
    service.close();
    await retiring;
    output.off('error', outputFailed);
  }
}


export const inspectManagedChrome = instance => windows(instance, 'status');

export async function runManagedChrome(action, { configPath, stdin = process.stdin, stdout = process.stdout } = {}, createPageRequests) {
  const instance = await loadManagedChrome(configPath, { checkExecutables: action === 'register' || action === 'mcp' });
  if (action === 'mcp') {
    if (instance.worker) await windows(instance, 'verify');
    return managedChromeRelay(instance, stdin, stdout, createPageRequests);
  }
  const result = await windows(instance, action);
  stdout.write(JSON.stringify(result) + '\n');
  return 0;
}
