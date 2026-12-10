import { execFile } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { get } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const packageName = 'chrome-devtools-mcp';
const pin = '1.14.0';
const testedChrome = '158.0.8127.91';
const testedNode = '24.22.2';
const names = ['chrome_dedicated', 'chrome_headless'];
const updateFlag = 'CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const absoluteLocal = value => typeof value === 'string' && !value.includes('\0') &&
  (process.platform === 'win32' ? /^[a-z]:[/\\][^:]*$/i.test(value) : value.startsWith('/') && !value.startsWith('//'));
const samePath = (left, right) => !!left && !!right && path.relative(left, right) === '';
const personalProfile = /(?:^|[/\\])(?:Google[/\\]Chrome(?: Beta| Dev| SxS)?|Chromium|Microsoft[/\\]Edge(?: Beta| Dev| SxS)?)[/\\]User Data(?:[/\\]|$)/i;
const personalRoots = [
  ...['Chrome', 'Chrome Beta', 'Chrome Dev', 'Chrome SxS'].map(name => ['Google', name, 'User Data']),
  ['Chromium', 'User Data'],
  ...['Edge', 'Edge Beta', 'Edge Dev', 'Edge SxS'].map(name => ['Microsoft', name, 'User Data'])
];

function canonicalDirectory(directory) {
  if (!absoluteLocal(directory)) return;
  const actual = realpathSync.native(directory);
  if (absoluteLocal(actual) && statSync(actual).isDirectory()) return actual;
}

function profileIdentity(profile, localAppData) {
  try {
    const actual = canonicalDirectory(profile);
    if (!actual) return 'unknown';
    if (personalProfile.test(path.normalize(profile)) || personalProfile.test(actual)) return 'personal';
    const base = canonicalDirectory(localAppData);
    if (!base) return 'unknown';
    for (const segments of personalRoots) {
      let root = base;
      for (const segment of segments) {
        const next = path.join(root, segment);
        try { lstatSync(next); } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
          root = undefined;
          break;
        }
        // An existing but unresolved junction is different from an absent installation.
        root = canonicalDirectory(next);
        if (!root) return 'unknown';
      }
      if (!root) continue;
      const relative = path.relative(root, actual);
      if (relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) {
        return 'personal';
      }
    }
    return 'separate';
  } catch { return 'unknown'; }
}

function localFile(file) {
  if (!absoluteLocal(file)) return;
  try {
    const canonical = realpathSync(file);
    if (absoluteLocal(canonical) && statSync(canonical).isFile()) return canonical;
  } catch { /* File metadata is optional and cannot affect the core doctor. */ }
}

function metadata(file, limit) {
  try {
    if (samePath(file, localFile(file)) && statSync(file).size <= limit) return JSON.parse(readFileSync(file, 'utf8'));
  } catch { /* Invalid or unavailable metadata leaves the source unknown. */ }
}

function inspectPackage(entry) {
  if (path.basename(entry) !== 'chrome-devtools-mcp.js') return;
  let directory = path.dirname(entry);
  for (let depth = 0; depth < 8; depth++, directory = path.dirname(directory)) {
    if (path.basename(directory) !== packageName || path.basename(path.dirname(directory)) !== 'node_modules') continue;
    const manifest = metadata(path.join(directory, 'package.json'), 64 * 1024);
    const bin = typeof manifest?.bin === 'string' ? manifest.bin : manifest?.bin?.[packageName];
    const version = manifest?.version;
    if (manifest?.name !== packageName || typeof version !== 'string' || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version) ||
        typeof bin !== 'string' || !samePath(path.resolve(directory, bin), entry)) return;
    const install = path.dirname(path.dirname(directory));
    const lock = metadata(path.join(install, 'package-lock.json'), 2 * 1024 * 1024)?.packages?.['node_modules/' + packageName];
    const expectedTarball = 'https://registry.npmjs.org/' + packageName + '/-/' + packageName + '-' + version + '.tgz';
    const registryRecord = lock?.version === version && lock.resolved === expectedTarball &&
      typeof lock.integrity === 'string' && /^sha512-[a-z0-9+/]{86}==$/i.test(lock.integrity);
    return { version, source: registryRecord ? 'npm-lock-metadata' : 'unknown',
      location: install.split(path.sep).includes('_npx') ? 'temporary-npm-cache' : 'local-install' };
  }
}

const optionNames = new Map([
  ['browserUrl', 'endpoint'], ['browser-url', 'endpoint'],
  ['executablePath', 'chrome'], ['executable-path', 'chrome'],
  ['userDataDir', 'profile'], ['user-data-dir', 'profile'],
  ['headless', 'headless'], ['isolated', 'isolated'],
  ['no-usage-statistics', 'noStats'], ['no-performance-crux', 'noCrux']
]);

function recognizedOptions(args) {
  const options = new Map();
  for (let index = 1; index < args.length; index++) {
    const match = /^--([a-zA-Z-]+)(?:=(.*))?$/.exec(args[index]);
    const key = optionNames.get(match?.[1]);
    if (!key || options.has(key)) return;
    if (['endpoint', 'chrome', 'profile'].includes(key)) {
      const value = match[2] ?? args[++index];
      if (!value) return;
      options.set(key, value);
    } else {
      if (match[2] !== undefined) return;
      options.set(key, true);
    }
  }
  return options;
}

function attachmentPort(endpoint) {
  const match = typeof endpoint === 'string' && /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/?$/.exec(endpoint);
  if (!match || match[0] !== endpoint || Number(match[1]) > 65535) return;
  return Number(match[1]);
}

export async function probeChromeAttachment(endpoint, { timeoutMs = 3000 } = {}) {
  const port = attachmentPort(endpoint);
  if (port === undefined) return { state: 'not-checked' };
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ state: 'timeout' }), Math.min(timeoutMs, 3000));
    // Use a literal address and one fixed HTTP request. No proxy, redirect, or WebSocket handshake.
    const request = get({ hostname: '127.0.0.1', port, path: '/json/version', agent: false }, response => {
      if (response.statusCode !== 200) {
        finish({ state: 'http-error', statusCode: response.statusCode });
        return;
      }
      const invalid = () => finish({ state: 'invalid-response' });
      const limit = 64 * 1024;
      if (Number(response.headers['content-length']) > limit) return invalid();
      const chunks = [];
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > limit) return invalid();
        chunks.push(chunk);
      });
      response.on('error', invalid);
      response.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!object(data) || typeof data.Browser !== 'string' || !/^[\w.-]{1,64}\/[0-9][\w.-]{0,63}$/.test(data.Browser) ||
              typeof data['Protocol-Version'] !== 'string' || !/^\d{1,4}\.\d{1,4}$/.test(data['Protocol-Version']) ||
              typeof data.webSocketDebuggerUrl !== 'string') return invalid();
          const ws = new URL(data.webSocketDebuggerUrl);
          if (ws.protocol !== 'ws:' || !['127.0.0.1', 'localhost'].includes(ws.hostname) ||
              Number(ws.port || 80) !== port || ws.username || ws.password || ws.search || ws.hash ||
              !/^\/devtools\/browser\/[\w-]+$/.test(ws.pathname)) return invalid();
          finish({ state: 'responsive' });
        } catch { invalid(); }
      });
    });
    request.on('upgrade', (_, socket) => { socket.destroy(); finish({ state: 'invalid-response' }); });
    request.on('error', error => finish({ state: error?.code?.startsWith('HPE_') ? 'invalid-response' : 'unreachable' }));
  });
}

function modeFor(name, options) {
  if (!options?.has('noStats') || !options.has('noCrux')) return;
  const endpoint = options.get('endpoint'), profile = options.get('profile'), chrome = options.get('chrome');
  if (name === 'chrome_headless') {
    if (!endpoint && !profile && absoluteLocal(chrome) && options.has('headless') && options.has('isolated')) return 'headless-isolated';
    return;
  }
  if (options.has('headless') || options.has('isolated')) return;
  if (!profile && !chrome && attachmentPort(endpoint) !== undefined) return 'dedicated-attachment';
  if (!endpoint && absoluteLocal(chrome) && absoluteLocal(profile)) return 'dedicated-profile';
}

function supportLevel(nodeVersion, chromeVersion, version) {
  if (version !== pin) return 'not-verified';
  const [major, minor] = nodeVersion.split('.').map(Number);
  if (major < 20 || major === 21 || (major === 20 && minor < 19) || (major === 22 && minor < 12)) return 'incompatible-node';
  if (!chromeVersion) return 'unknown-chrome';
  return nodeVersion === testedNode && chromeVersion === testedChrome ? 'poc-version-combination' : 'not-verified';
}

function inspectEntry(name, rows, { chrome, node, nodeVersion, localAppData }) {
  const facts = { name, configured: rows.length > 0, entry: 'not-checked', runtime: 'not-checked' };
  if (!rows.length) return { ...facts, configuration: 'missing', action: 'manual-preview' };
  const conflict = () => ({ ...facts, configuration: 'conflict', action: 'preserve' });
  if (rows.length !== 1 || rows[0].name !== name || typeof rows[0].enabled !== 'boolean') return conflict();
  facts.enabled = rows[0].enabled;
  if (!facts.enabled) return { ...facts, configuration: 'disabled', action: 'preserve' };
  const t = rows[0].transport;
  if (t?.type !== 'stdio' || t.cwd != null || (t.env_vars != null && (!Array.isArray(t.env_vars) || t.env_vars.length)) ||
      (t.env != null && (!object(t.env) || Object.keys(t.env).some(key => key !== updateFlag) ||
        (Object.hasOwn(t.env, updateFlag) && t.env[updateFlag] !== '1'))) ||
      !Array.isArray(t.args) || !t.args.every(arg => typeof arg === 'string') ||
      !absoluteLocal(t.command) || !absoluteLocal(t.args[0])) return conflict();
  if (process.platform === 'win32' && name === 'chrome_dedicated' && t.args.length === 5 &&
      t.args[1] === 'chrome-dedicated' && t.args[2] === 'mcp' && t.args[3] === '--config' &&
      absoluteLocal(t.args[4]) && samePath(localFile(t.command), node) &&
      samePath(localFile(t.args[0]), localFile(fileURLToPath(new URL('./cli.mjs', import.meta.url))))) {
    return { ...facts, mode: 'dedicated-managed', configuration: 'configured-unverified', entry: 'present',
      profile: 'not-checked', action: 'preserve' };
  }
  const options = recognizedOptions(t.args);
  const mode = modeFor(name, options);
  if (!mode) return conflict();
  facts.mode = mode;
  if (mode === 'dedicated-attachment') facts.profile = 'unknown';
  if (mode === 'dedicated-profile') {
    const identity = profileIdentity(options.get('profile'), localAppData);
    if (identity === 'personal') return conflict();
    if (identity === 'unknown') return { ...facts, profile: 'unknown', configuration: 'unverified', action: 'preserve' };
  }
  const configuredNode = localFile(t.command), entry = localFile(t.args[0]);
  if (!configuredNode || !entry) return { ...facts, entry: 'missing', configuration: 'unverified', action: 'preserve' };
  if (!samePath(configuredNode, node)) return conflict();
  const installed = inspectPackage(entry);
  if (!installed) return { ...facts, entry: 'unverified', source: 'unknown', configuration: 'unverified', action: 'preserve' };
  const chromePath = options.get('chrome');
  const browser = localFile(chromePath);
  const chromeVersion = chrome.find(candidate => samePath(localFile(candidate?.path), browser))?.version;
  const knownVersion = typeof chromeVersion === 'string' && /^(\d{1,6}\.){3}\d{1,6}$/.test(chromeVersion) ? chromeVersion : undefined;
  const compatibility = chromePath && !browser ? 'chrome-missing' : installed.source === 'unknown' ? 'unknown-package-source' :
    supportLevel(nodeVersion, knownVersion, installed.version);
  const reusable = installed.version === pin && installed.source !== 'unknown' && !['chrome-missing', 'incompatible-node'].includes(compatibility);
  return { ...facts, ...installed, entry: 'present', ...(knownVersion && { chromeVersion: knownVersion }),
    compatibility, configuration: reusable ? 'configured-unverified' : 'unverified', action: reusable ? 'reuse' : 'preserve' };
}

function inspectUvWindowsMcp(entry, { APPDATA, USERPROFILE }) {
  if (!absoluteLocal(APPDATA)) return;
  const install = path.join(APPDATA, 'uv', 'tools', 'windows-mcp');
  const root = canonicalDirectory(install);
  const source = localFile(path.join(install, 'Scripts', 'windows-mcp.exe'));
  if (!root || !samePath(source, path.join(root, 'Scripts', 'windows-mcp.exe'))) return;
  if (!samePath(source, entry)) {
    const exported = absoluteLocal(USERPROFILE) && localFile(path.join(USERPROFILE, '.local', 'bin', 'windows-mcp.exe'));
    const size = statSync(source).size;
    if (!samePath(exported, entry) || size > 1024 * 1024 || statSync(entry).size !== size ||
        !readFileSync(source).equals(readFileSync(entry))) return;
  }
  const site = canonicalDirectory(path.join(install, 'Lib', 'site-packages'));
  if (!samePath(site, path.join(root, 'Lib', 'site-packages'))) return;
  const matches = readdirSync(site, { withFileTypes: true }).filter(item => item.isDirectory() &&
    /^windows_mcp-\d{1,4}\.\d{1,4}\.\d{1,4}\.dist-info$/i.test(item.name));
  if (matches.length !== 1) return;
  const file = path.join(site, matches[0].name, 'METADATA');
  if (!samePath(file, localFile(file)) || statSync(file).size > 128 * 1024) return;
  const headers = readFileSync(file, 'utf8').split(/\r?\n\r?\n/, 1)[0];
  const identity = new Map();
  let previous;
  const lines = headers.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    if (/^[ \t]/.test(line)) {
      if (!previous || previous === 'name' || previous === 'version') return;
      continue;
    }
    const header = /^([a-z0-9-]+):[ \t]*(.*)$/i.exec(line);
    if (!header) return;
    previous = header[1].toLowerCase();
    if (previous !== 'name' && previous !== 'version') continue;
    if (identity.has(previous)) return;
    identity.set(previous, header[2].trim());
  }
  const version = identity.get('version');
  if (/^windows[-_]mcp$/i.test(identity.get('name') ?? '') && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version ?? '') &&
      matches[0].name.toLowerCase() === `windows_mcp-${version}.dist-info`) {
    return { version, source: 'uv-package-metadata' };
  }
}

function windowsMcpPathEntry(command, { PATH, PATHEXT }) {
  // Inspect PATH files only. An earlier wrapper is not evidence for a later EXE.
  const extensions = command.toLowerCase().endsWith('.exe') ? [''] :
    [...new Set((PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(ext => /^\.[a-z0-9]{1,8}$/i.test(ext)))];
  for (const dir of (PATH || '').split(path.delimiter).filter(Boolean).map(dir => dir.replace(/^"(.*)"$/, '$1'))) {
    if (!absoluteLocal(dir)) return;
    for (const extension of extensions) {
      const candidate = path.join(dir, command + extension);
      try { lstatSync(candidate); } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue;
        throw error;
      }
      return /\.exe$/i.test(candidate) ? localFile(candidate) : undefined;
    }
  }
}

function inspectWindowsMcp({ inventory, rows }, diagnosticEnv) {
  const facts = { inventory, configuration: 'unknown', entry: 'not-checked', resolution: 'not-checked',
    source: 'unknown', nativeDiscovery: 'not-checked', startup: 'not-checked', operation: 'not-checked' };
  if (!rows) return facts;
  const matches = rows.filter(row => row.name.toLowerCase() === 'windows-mcp');
  if (!matches.length) return { ...facts, configuration: 'missing' };
  if (matches.length !== 1 || matches[0].name !== 'windows-mcp' || typeof matches[0].enabled !== 'boolean') {
    return { ...facts, configuration: 'conflict' };
  }
  if (!matches[0].enabled) return { ...facts, configuration: 'disabled' };
  facts.configuration = 'enabled';
  const { type, command } = matches[0].transport ?? {};
  if (type !== 'stdio' || typeof command !== 'string') return { ...facts, entry: 'unverified' };
  try {
    const absolute = absoluteLocal(command) && /^windows-mcp\.exe$/i.test(path.basename(command));
    const bare = /^windows-mcp(?:\.exe)?$/i.test(command);
    if (!(absolute || bare)) return { ...facts, entry: 'unverified' };
    facts.resolution = absolute ? 'configured-path' : 'diagnostic-path';
    const entry = absolute ? localFile(command) : windowsMcpPathEntry(command, diagnosticEnv);
    if (!entry) return { ...facts, entry: absolute ? 'missing-or-unreadable' : 'unresolved' };
    facts.entry = 'present';
    return { ...facts, ...inspectUvWindowsMcp(entry, diagnosticEnv) };
  } catch { return { ...facts, entry: facts.entry === 'present' ? 'present' : 'unverified' }; }
}

// Invoke only the caller's verified native CLI, using its read-only inventory command.
async function readMcpInventory(codex, { cwd, env, run = exec }) {
  const unavailable = inventory => ({ inventory });
  let stdout;
  try {
    ({ stdout } = await run(codex, ['mcp', 'list', '--json'], { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 512 * 1024 }));
  } catch (error) {
    if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return unavailable('invalid-output');
    return unavailable(error?.killed ? 'timeout' : 'failed');
  }
  let rows;
  try { rows = JSON.parse(stdout); } catch { return unavailable('invalid-output'); }
  if (!Array.isArray(rows) || rows.some(row => !object(row) || typeof row.name !== 'string')) return unavailable('invalid-output');
  return { inventory: 'ok', rows };
}

function chromeInventory({ inventory, rows }, {
  chrome = [], node = process.execPath, nodeVersion = process.versions.node, localAppData = process.env.LOCALAPPDATA
}) {
  if (!rows) return { inventory, runtime: 'not-checked' };
  return { inventory, runtime: 'not-checked', entries: names.map(name => inspectEntry(name,
    rows.filter(row => row.name.toLowerCase() === name), { chrome, node: localFile(node), nodeVersion, localAppData })) };
}

export async function inspectChrome(codex, options = {}) {
  return chromeInventory(await readMcpInventory(codex, options), options);
}

export async function inspectOptionalMcp(codex, options = {}) {
  const inventory = await readMcpInventory(codex, options);
  const browser = chromeInventory(inventory, options);
  const dedicated = browser.entries?.find(entry => entry.name === 'chrome_dedicated');
  if (dedicated?.mode === 'dedicated-managed' && options.checkAttachment === true) {
    const row = inventory.rows.find(entry => entry.name === 'chrome_dedicated');
    try {
      const { loadManagedChrome, inspectManagedChrome } = await import('./managed-chrome.mjs');
      const instance = await loadManagedChrome(row.transport.args[4], { checkExecutables: false });
      const snapshot = await inspectManagedChrome(instance);
      dedicated.managed = { state: snapshot.state };
    } catch { dedicated.managed = { state: 'unverified' }; }
  }
  browser.cdp = { state: 'not-checked' };
  if (process.platform === 'win32' && options.checkAttachment === true &&
      dedicated?.mode === 'dedicated-attachment' && dedicated.configuration !== 'conflict') {
    const row = inventory.rows.find(entry => entry.name === 'chrome_dedicated');
    browser.cdp = await probeChromeAttachment(recognizedOptions(row.transport.args)?.get('endpoint'));
  }
  return {
    browser,
    windowsMcp: inspectWindowsMcp(inventory, options.diagnosticEnv ?? options.env ?? process.env)
  };
}
