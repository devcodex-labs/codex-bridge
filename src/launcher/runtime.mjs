import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { chmod, lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { arch as osArch } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { executableDigest, isMachExecutable } from '../codex-executable.mjs';
import { LauncherError } from './config.mjs';
import { waitChild } from './platform/common.mjs';
import { readState, stateDirectory } from './state.mjs';

export const runtimeVersion = '0.0.21';
const hashes = {
  'win32-x64': ['d991623bd171049e2100b402d72af7ebc8edf558051ae8fc924173373d1611a8', 'db590a52993c830a4c806108c3f25345ea986c6248210b86df640e5081ff6a0b'],
  'win32-arm64': ['8a69df74b05d1ef64815b3ed21bb8d1fa49b10795ae4d32c369621d666ca3158', 'c0a761e328ed9c60ed92688a31013c647af222be1e7fecd700f41cd661c9b8e1'],
  'linux-x64': ['fa53182b766aeaceb652d86aee291c48daf7b90b5d73586dba370f4c1801325e', 'd82fa113e4bc7ab896ff143120b725e588c2f244935e6d315ccea4ee90c03647'],
  'linux-arm64': ['164b757ee0c0389508e6e17e129b0080f7733d8b3108e0bd1d7fe31e01016f97', 'fec6326e8fe8bead2eba48243340e80a6d610c9305fb08041aadef9a76bca860'],
  'darwin-x64': ['8cf1d3f4abe799fac6132c9b627a2ed5a6b258721b309359748307d57ef41fec', 'c65108fd18245ef5e4976f336c1de018a1e62abc837f8bbf3c30583f31ebaa0d'],
  'darwin-arm64': ['fb8d555232ed2f935647ecfb0a01fd8207f0f5a980aab44007eb917beb7482ed', '16b48a2283e47246262e053cb55b1927ebc1d0a67e1a6d888c82e993c70c0fd9']
};
const maxArchive = 32 * 1024 * 1024;
const maxExecutable = 64 * 1024 * 1024;
const officialEndpoint = 'https://api.openai.com';

export function runtimeSpec(root, platform = process.platform, arch = osArch()) {
  const pair = platform + '-' + arch;
  if (!hashes[pair]) throw new LauncherError('runtime-platform-unsupported');
  const directory = path.join(root, 'runtime', runtimeVersion, pair);
  const windows = platform === 'win32';
  const member = windows ? 'tunnel-client-runtime.exe' : 'tunnel-client-runtime';
  const asset = 'tunnel-client-runtime-v' + runtimeVersion + '-' + (windows ? 'windows' : platform) + '-' +
    (arch === 'x64' ? 'amd64' : arch) + '.zip';
  return { directory, member, asset, executable: path.join(directory, member), hashes: hashes[pair], ...(platform === 'darwin' && { machArch: arch }) };
}

export async function verifyRuntime(spec) {
  const info = await lstat(spec.executable).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return false;
  if (!info.isFile() || info.nlink !== 1 || (process.platform !== 'win32' &&
      (info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700)) ||
      await executableDigest(spec.executable).catch(() => null) !== spec.hashes[1] ||
      (spec.machArch && !await isMachExecutable(spec.executable, spec.machArch).catch(() => false))) {
    throw new LauncherError('runtime-integrity-mismatch');
  }
  return true;
}

export async function downloadReleaseAsset(source, destination, { sha256, maxBytes, component, signal }) {
  const timeout = AbortSignal.timeout(180000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const failed = () => timeout.aborted && !signal?.aborted
    ? new LauncherError(component + '-download-timeout', 'Check network or proxy access to GitHub Releases and retry')
    : new LauncherError(component + '-download-failed', 'Check network access to GitHub Releases and retry');
  let response;
  let file;
  const hash = createHash('sha256');
  let size = 0;
  try {
    let url = new URL(source);
    for (let hop = 0; hop < 4; hop++) {
      deadline.throwIfAborted();
      if (url.protocol !== 'https:' || url.username || url.password || url.port ||
          !['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(url.hostname)) {
        throw failed();
      }
      // Keep Node's fetch dispatcher, including its configured proxy behavior, for release downloads.
      response = await fetch(url, { signal: deadline, redirect: 'manual' });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw failed();
      url = new URL(location, url);
    }
    if (response?.status !== 200 || !response.body || Number(response.headers.get('content-length')) > maxBytes) throw failed();
    const cacheError = () => new LauncherError(component + '-cache-unavailable', 'Check access to the Bridge cache directory and retry');
    file = await open(destination, 'wx', 0o600).catch(() => { throw cacheError(); });
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) throw failed();
      hash.update(chunk);
      await file.writeFile(chunk).catch(() => { throw cacheError(); });
    }
    deadline.throwIfAborted();
    if (hash.digest('hex') !== sha256) throw new LauncherError(component + '-integrity-mismatch');
  } catch (error) {
    if (error instanceof LauncherError) throw error;
    throw failed();
  } finally {
    await response?.body?.cancel().catch(() => {});
    await file?.close();
  }
}

export async function prepareRuntime(root, platform) {
  const spec = runtimeSpec(root);
  await stateDirectory(spec.directory, root, true);
  const release = await platform.lock(path.join(spec.directory, 'cache.lock'), 180000);
  try {
    if (await verifyRuntime(spec)) return spec;
    const prefix = path.join(spec.directory, '.download-' + randomUUID());
    const archive = prefix + '.zip';
    const binary = prefix + '.binary';
    try {
      const url = 'https://github.com/openai/tunnel-client/releases/download/v' + runtimeVersion + '/' + spec.asset;
      await downloadReleaseAsset(url, archive, { sha256: spec.hashes[0], maxBytes: maxArchive, component: 'runtime' });
      // The pinned archive is authenticated before a system extractor sees it.
      // Stream just the fixed member to an exclusive file. No archive paths are created.
      await platform.extractMember(archive, spec.member, binary, maxExecutable);
      if (process.platform !== 'win32') await chmod(binary, 0o700);
      if (!await verifyRuntime({ ...spec, executable: binary })) throw new LauncherError('runtime-integrity-mismatch');
      await rename(binary, spec.executable);
    } finally {
      for (const file of [archive, binary]) await unlink(file).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
    return spec;
  } finally {
    await release();
  }
}

export function proxyEnvironment(source = process.env) {
  const env = {};
  // Match Go's nonempty uppercase-first lookup and emit one key per variable
  // for Windows, where the parent process environment is case-insensitive.
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']) {
    const value = source[key] || source[key.toLowerCase()];
    if (value) env[key] = value;
  }
  return env;
}

function credentialFreeProxy(value) {
  if (/[?#\s\\]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return ['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol) && !!url.hostname &&
      !url.username && !url.password && ['', '/'].includes(url.pathname);
  } catch {
    return false;
  }
}

export function nativeProxySettings(config, source = process.env) {
  const disabled = { environment: {}, shellExclusions: [] };
  if (config.nativeAppServerProxy === false) return disabled;
  const environment = proxyEnvironment(source);
  const endpoints = [environment.HTTP_PROXY, environment.HTTPS_PROXY].filter(Boolean);
  const networkAllowed = config.sandbox === 'danger-full-access' ||
    (config.sandbox === 'workspace-write' && config.networkAccess === true);
  const shareWithShell = networkAllowed && endpoints.length > 0 && endpoints.every(credentialFreeProxy);
  if (shareWithShell) {
    // curl uses lowercase http_proxy on Unix. Windows environment keys are case insensitive.
    if (process.platform !== 'win32') {
      for (const [name, value] of Object.entries(environment)) environment[name.toLowerCase()] = value;
    }
    return { environment, shellExclusions: [] };
  }
  if (config.nativeAppServerProxy !== true) return disabled;
  return { environment, shellExclusions: Object.keys(environment).flatMap(name => [name, name.toLowerCase()]) };
}

export function runtimeEnvironment(run, credentials, token, source = process.env) {
  const env = Object.fromEntries(Object.entries(source).filter(([key]) => /^(systemroot|windir)$/i.test(key)));
  return { ...env, ...proxyEnvironment(source), HOME: run, USERPROFILE: run, XDG_CONFIG_HOME: run, LOCALAPPDATA: run, APPDATA: run,
    TMP: run, TEMP: run, TMPDIR: run, CONTROL_PLANE_TUNNEL_ID: credentials.id,
    CONTROL_PLANE_API_KEY: credentials.key, CODEX_BRIDGE_TOKEN: token };
}

export async function launchRuntime(spec, run, port, credentials, token) {
  if (!await verifyRuntime(spec)) throw new LauncherError('runtime-integrity-mismatch');
  const profile = path.join(run, 'runtime.yaml');
  const file = await open(profile, 'wx', 0o600);
  try { await file.writeFile('{}\n'); } finally { await file.close(); }
  const health = path.join(run, 'health-url');
  const headers = 'X-Codex-Bridge-Token: env:CODEX_BRIDGE_TOKEN';
  const started = Date.now();
  // CreateProcess limits the working directory even when absolute file paths
  // can be longer. The pinned executable's cache is shallower than the run.
  const child = spawn(spec.executable, [
    'run', '--config=' + profile, '--control-plane.base-url=' + officialEndpoint,
    '--mcp.server-url=channel=main,url=http://127.0.0.1:' + port + '/mcp',
    '--control-plane.api-key=env:CONTROL_PLANE_API_KEY', '--mcp.extra-headers=' + headers,
    '--mcp.discovery-extra-headers=' + headers, '--mcp.oauth-discovery=disabled',
    '--health.listen-addr=127.0.0.1:0', '--health.url-file=' + health
  ], { env: runtimeEnvironment(run, credentials, token), cwd: spec.directory, stdio: 'ignore', windowsHide: true });
  return { child, started, done: waitChild(child) };
}

export function loopback(port, endpoint, { token, body, limit = 65536 } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.reject(new LauncherError('owner-unknown'));
  const data = body && JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: endpoint, agent: false, method: data ? 'POST' : 'GET',
      signal: AbortSignal.timeout(2000), headers: data ? { 'Content-Length': Buffer.byteLength(data),
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18', 'X-Codex-Bridge-Token': token } : undefined }, res => {
      let size = 0;
      const chunks = [];
      res.on('data', chunk => {
        size += chunk.length;
        if (size > limit) req.destroy(new LauncherError('probe-response-too-large'));
        else chunks.push(chunk);
      });
      res.once('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      res.once('error', reject);
    });
    req.once('error', reject);
    req.end(data);
  });
}

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)) return NaN;
  return Date.parse(value);
}

export function pollState(observation, started, now = Date.now()) {
  const { details, state, status } = observation ?? {};
  const count = details?.consecutive_failures;
  const fresh = time => time >= started && time <= now && now - time <= 75000;
  if (observation?.schema_version !== 1 || observation.component !== 'control-plane' ||
      !Number.isSafeInteger(count) || count < 0 || !fresh(timestamp(observation.snapshot_at))) return { state: 'unknown' };
  if (state === 'stopped') return { state: 'stopped' };
  const success = timestamp(details.last_success);
  if (count === 0 && ['starting', 'idle', 'polling', 'backpressured'].includes(state)) {
    if (status === 'ok' && fresh(success)) return { state: 'connected', success };
    if (!details.last_success && status === 'unknown') return { state: 'connecting' };
  }
  if (count > 0 && status === 'degraded' && ['backoff', 'polling'].includes(state) && fresh(timestamp(details.last_error))) {
    const code = details.http_status;
    if (details.failure_category === 'http_error' && [401, 403, 404].includes(code)) return { state: 'authorization-failed' };
    if ((['network_error', 'timeout'].includes(details.failure_category) && !code) ||
        (details.failure_category === 'http_error' && Number.isInteger(code) && ([408, 429].includes(code) || code >= 500 && code <= 599))) {
      return { state: 'retrying' };
    }
  }
  return { state: 'unknown' };
}

export async function getHealthPort(run) {
  const file = path.join(run, 'health-url');
  // The Go Runtime writes this 0600 on Unix.
  const url = await readState(file, { json: false, optional: true, limit: 128 });
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/.exec(url?.trim());
  return match && Number(match[1]) <= 65535 ? Number(match[1]) : null;
}

export async function observeRuntime(platform, spec, run, owner, started) {
  const unknown = { local: 'unknown', state: 'unknown' };
  try {
    const port = await getHealthPort(run);
    if (!port || !owner) return { local: 'not-ready', state: 'unknown' };
    if (!await platform.listener(owner, port, spec.executable)) return unknown;
    const [ready, aggregate, poll] = await Promise.all([
      loopback(port, '/readyz'), loopback(port, '/health'),
      loopback(port, '/health/control-plane').catch(() => null)
    ]);
    if (await getHealthPort(run) !== port || !await platform.listener(owner, port, spec.executable)) return unknown;
    const health = aggregate.status === 200 ? JSON.parse(aggregate.text) : null;
    const runtime = health?.runtime;
    const runtimeStart = timestamp(runtime?.started_at);
    const now = Date.now();
    if (health?.schema_version !== 1 || health.live !== true || runtimeStart < started || !(runtimeStart <= now) ||
        typeof runtime?.instance_id !== 'string' || !runtime.instance_id || runtime.flavor !== 'runtime' ||
        runtime.version !== '0.0.21+714f2d67844b660af25754f1d19b0360b346b13b') return unknown;
    let result = { state: 'unknown' };
    if (poll?.status === 200) {
      try { result = pollState(JSON.parse(poll.text), runtimeStart, now); } catch { /* Unverified control-plane response. */ }
    }
    return { ...result, port, local: ready.status === 200 && health.ready === true ? 'ready' : 'not-ready' };
  } catch {
    return unknown;
  }
}

export async function extractWith(tool, args, destination, limit, signal) {
  const timeout = AbortSignal.timeout(30000);
  const child = spawn(tool, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  const closed = new Promise(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
  const file = await open(destination, 'wx', 0o600);
  try {
    let total = 0;
    for await (const chunk of child.stdout) {
      total += chunk.length;
      if (total > limit) throw new LauncherError('runtime-integrity-mismatch');
      await file.writeFile(chunk);
    }
    if (!await closed || !total || path.relative(destination, await realpath(destination))) {
      throw new LauncherError('runtime-integrity-mismatch');
    }
    await file.sync();
  } finally {
    if (child.exitCode === null) child.kill();
    await file.close();
  }
}
