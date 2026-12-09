import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat, realpath, stat } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { readState, stateDirectory } from '../src/launcher/state.mjs';

const ownerPath = fileURLToPath(new URL('./managed-chrome.ps1', import.meta.url));
const upstreamName = 'chrome-devtools-mcp';
const maxLine = 4 * 1024 * 1024;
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

async function verifyMcp(entry) {
  if (path.basename(entry) !== 'chrome-devtools-mcp.js' || /(?:^|[\\/])(?:_npx|npm-cache)(?:[\\/]|$)/i.test(entry)) {
    throw fail('approved-mcp-install-required');
  }
  let directory = path.dirname(entry);
  for (let depth = 0; depth < 9; depth++, directory = path.dirname(directory)) {
    if (path.basename(directory) !== upstreamName || path.basename(path.dirname(directory)) !== 'node_modules') continue;
    const manifest = await readState(await exact(path.join(directory, 'package.json')));
    const bin = manifest.bin?.[upstreamName];
    if (manifest.name === upstreamName && manifest.version === '1.14.0' &&
        typeof bin === 'string' && !path.isAbsolute(bin) && !path.relative(path.resolve(directory, bin), entry)) return;
  }
  throw fail('approved-mcp-install-required');
}

export async function loadManagedChrome(file) {
  if (process.platform !== 'win32') throw fail('windows-only');
  const config = await exact(file);
  if (path.basename(config) !== 'managed-chrome.json') throw fail('config-path');
  const directory = path.dirname(config);
  // Also validate ancestors. A redirected parent can bypass an exact-file check.
  await stateDirectory(directory, directory);
  const value = await readState(config, { limit: 16384 });
  if (Object.keys(value).sort().join(',') !== 'chrome,mcp,port' ||
      !Number.isInteger(value.port) || value.port < 1024 || value.port > 65535) throw fail('config-invalid');
  const chrome = await exact(value.chrome);
  const chromeRoots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA];
  const approved = chromeRoots.filter(localPath).some(base =>
    !path.relative(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'), chrome));
  if (!approved) throw fail('chrome-install-required');
  const mcp = await exact(value.mcp);
  await verifyMcp(mcp);
  const shell = await exact(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), true);
  return { config, browser: { chrome, mcp, port: value.port }, shell, directory };
}

async function windows(instance, action, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(instance.shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', ownerPath, action], {
      env: readEnvironment(), timeout: 7000, windowsHide: true, maxBuffer: 8192, signal
    }, (error, stdout, stderr) => {
      if (error) {
        const code = stderr.trim();
        reject(validCode.test(code) ? new Error(code) : fail('windows-operation-failed'));
      } else {
        try { resolve(JSON.parse(stdout)); } catch { reject(fail('windows-operation-failed')); }
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ config: instance.config, ...instance.browser }) + '\n');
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
  let rest = '';
  stream.setEncoding('utf8');
  for await (const chunk of stream) {
    rest += chunk;
    let end;
    while ((end = rest.indexOf('\n')) >= 0) {
      if (end > maxLine) throw fail('message-too-large');
      const line = rest.slice(0, end);
      rest = rest.slice(end + 1);
      if (line.trim()) yield line;
    }
    if (rest.length > maxLine) throw fail('message-too-large');
  }
  if (rest.trim()) throw fail('incomplete-message');
}

export function managedToolGate() {
  let last;
  let active;
  let needsPages = false;
  return {
    admit(id, tool, generation) {
      if (active) throw fail('tool-in-progress');
      if (last && last !== generation) needsPages = true;
      last = generation;
      if (needsPages && tool !== 'list_pages') throw fail('refresh-pages-after-reconnect');
      active = { id, tool };
    },
    settle(message) {
      if (active && active.id === message.id && ('result' in message || 'error' in message)) {
        if (active.tool === 'list_pages' && message.result && !message.result.isError) needsPages = false;
        active = undefined;
      }
    },
    get busy() { return Boolean(active); }
  };
}

async function ensure(instance, entitled) {
  let current = await windows(instance, 'status', entitled);
  if (current.state === 'unregistered') throw fail('not-registered');
  const until = Date.now() + 14000;
  let requested = false;
  while (current.state !== 'ready' && Date.now() < until) {
    if (!requested && current.state === 'idle') {
      const launch = await windows(instance, 'demand', entitled);
      requested = launch.requested === true;
    }
    await pause(180, undefined, { signal: entitled });
    current = await windows(instance, 'status', entitled);
  }
  if (current.state !== 'ready') throw fail('browser-start-timeout');
  return attestChrome(instance.browser.port, current, () => windows(instance, 'status', entitled));
}

async function relay(instance, input, output) {
  const authorizedPath = '/' + randomBytes(24).toString('hex');
  const gate = managedToolGate();
  let current;
  const service = createServer({ requestTimeout: 12000, headersTimeout: 4000, keepAliveTimeout: 500 },
    async (request, response) => {
      if (request.method !== 'GET' || request.url !== authorizedPath + '/json/version' || !gate.busy || !current) {
        response.writeHead(404).end();
        return;
      }
      const expected = current;
      try {
        const signal = AbortSignal.timeout(8500);
        const owned = await windows(instance, 'status', signal);
        const proof = await attestChrome(instance.browser.port, owned, () => windows(instance, 'status', signal));
        if (proof.key !== expected.key || proof.endpoint !== expected.endpoint || current !== expected || !gate.busy) {
          throw fail('browser-generation-changed');
        }
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          .end(JSON.stringify({ webSocketDebuggerUrl: expected.endpoint }));
      } catch { response.writeHead(503).end(); }
    });
  service.maxConnections = 4;
  await new Promise((resolve, reject) => {
    service.once('error', reject);
    service.listen(0, '127.0.0.1', resolve);
  });

  const upstream = spawn(process.execPath, [instance.browser.mcp,
    '--browserUrl=http://127.0.0.1:' + service.address().port + authorizedPath,
    '--no-usage-statistics', '--no-performance-crux'], { windowsHide: true, cwd: instance.directory,
    env: environmentForUpstream(), stdio: ['pipe', 'pipe', 'pipe'] });
  upstream.stderr.resume();
  upstream.stdin.on('error', () => {});
  const ended = new Promise(resolve => {
    upstream.once('close', code => resolve(code ?? 1));
    upstream.once('error', () => resolve(1));
  });
  const send = message => new Promise((resolve, reject) =>
    output.write(JSON.stringify(message) + '\n', error => error ? reject(error) : resolve()));
  const fromUpstream = (async () => {
    for await (const line of jsonLines(upstream.stdout)) {
      const safe = current ? line.replaceAll(authorizedPath, '/<private-discovery>').replaceAll(current.endpoint, '<private-endpoint>') :
        line.replaceAll(authorizedPath, '/<private-discovery>');
      const message = JSON.parse(safe);
      gate.settle(message);
      await send(message);
    }
  })();
  const fromClient = (async () => {
    for await (const line of jsonLines(input)) {
      const message = JSON.parse(line);
      if (message?.method === 'tools/call' && (typeof message.id === 'number' || typeof message.id === 'string')) {
        try {
          if (gate.busy) throw fail('tool-in-progress');
          const owner = await ensure(instance, AbortSignal.timeout(26000));
          gate.admit(message.id, message.params?.name, owner.key + ':' + owner.endpoint);
          current = owner;
        } catch (error) {
          await send({ jsonrpc: '2.0', id: message.id, result: { isError: true,
            content: [{ type: 'text', text: errorCode(error) }] } });
          continue;
        }
      }
      // Notifications, inventory and requests are forwarded once as received.
      // A write that starts and fails is uncertain and is never replayed.
      await new Promise((resolve, reject) =>
        upstream.stdin.write(line + '\n', error => error ? reject(error) : resolve()));
    }
    upstream.stdin.end();
  })();

  try {
    await Promise.race([fromClient, fromUpstream, ended]);
    return await Promise.race([ended, pause(6500, 1, { ref: false })]);
  } finally {
    upstream.stdin.destroy();
    if (upstream.exitCode === null && upstream.signalCode === null) upstream.kill();
    service.closeAllConnections();
    service.close();
  }
}

export const inspectManagedChrome = instance => windows(instance, 'status');

export async function runManagedChrome(action, { configPath, stdin = process.stdin, stdout = process.stdout } = {}) {
  const instance = await loadManagedChrome(configPath);
  if (action === 'mcp') return relay(instance, stdin, stdout);
  const result = await windows(instance, action);
  stdout.write(JSON.stringify(result) + '\n');
  return 0;
}
