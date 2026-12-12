import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import pkg from '../../package.json' with { type: 'json' };
import { stableVersion } from '../deployment.mjs';
import { LauncherError } from './config.mjs';
import { assertInstallationIdle, installationGate, installationLayout, matchInstallation, privatePrefix, shimPaths,
  verifyCurrentPackage, verifyShims } from './installation.mjs';
import { run } from './platform/common.mjs';
import { platform } from './platform/index.mjs';
import { readState, replaceState } from './state.mjs';

const registry = 'https://registry.npmjs.org';
const metadataUrl = registry + '/@devcodex%2fcodex-bridge/';
const tarballUrl = version => registry + '/@devcodex/codex-bridge/-/codex-bridge-' + version + '.tgz';
const maxArchive = 32 * 1024 * 1024;

export function compareVersions(left, right) {
  if (!stableVersion(left) || !stableVersion(right)) throw new LauncherError('update-version-invalid');
  const first = left.split('.').map(BigInt);
  const second = right.split('.').map(BigInt);
  for (let index = 0; index < first.length; index++) {
    if (first[index] !== second[index]) return first[index] < second[index] ? -1 : 1;
  }
  return 0;
}

function officialRegistry(env = process.env) {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new LauncherError('update-registry-tls-unverified');
  for (const [key, value] of Object.entries(env)) {
    if (/^npm_config_(?:registry|@devcodex:registry)$/i.test(key) && value &&
        value !== registry && value !== registry + '/') throw new LauncherError('update-registry-unsupported');
  }
}

async function receive(url, { request = fetch, maxBytes, timeout, accept, requireLength = false }) {
  let response;
  try {
    response = await request(url, { method: 'GET', signal: AbortSignal.timeout(timeout),
      redirect: 'error', headers: { accept, 'accept-encoding': 'identity' } });
    if (response.status === 404) throw new LauncherError('update-version-not-found');
    if (response.status === 429) throw new LauncherError('update-registry-rate-limited');
    if (response.status !== 200 || (response.url && response.url !== url) || !response.body) {
      throw new LauncherError('update-registry-unavailable');
    }
    const size = response.headers.get('content-length');
    if ((requireLength && size === null) || (size !== null && (!/^\d+$/.test(size) ||
        Number(size) < 1 || Number(size) > maxBytes))) throw new LauncherError('update-download-size-invalid');
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > maxBytes) throw new LauncherError('update-download-size-invalid');
      chunks.push(chunk);
    }
    if (!length || (size !== null && Number(size) !== length)) throw new LauncherError('update-download-size-invalid');
    return Buffer.concat(chunks, length);
  } catch (error) {
    await response?.body?.cancel().catch(() => {});
    if (error instanceof LauncherError) throw error;
    throw new LauncherError('update-registry-unavailable', 'Check access to the official npm registry and retry');
  }
}

export async function officialVersion(version, { request, timeout = 5000, env } = {}) {
  officialRegistry(env);
  if (version !== undefined && !stableVersion(version)) throw new LauncherError('update-version-invalid');
  const response = await receive(metadataUrl + (version ?? 'latest'), {
    request, timeout, maxBytes: 256 * 1024, accept: 'application/json'
  });
  let value;
  try { value = JSON.parse(response); } catch { throw new LauncherError('update-metadata-invalid'); }
  const dist = value?.dist;
  if (value?.name !== pkg.name || !stableVersion(value.version) || (version && version !== value.version) ||
      value.deprecated || value.bin?.['codex-bridge'] !== 'scripts/cli.mjs' ||
      dist?.tarball !== tarballUrl(value.version) || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(dist.integrity) ||
      !Number.isSafeInteger(dist.unpackedSize) || dist.unpackedSize < 1 || dist.unpackedSize > 64 * 1024 * 1024) {
    throw new LauncherError('update-metadata-invalid');
  }
  return { version: value.version, url: dist.tarball, integrity: dist.integrity };
}

export async function downloadPackage(release, { request } = {}) {
  if (!stableVersion(release.version) || release.url !== tarballUrl(release.version)) {
    throw new LauncherError('update-metadata-invalid');
  }
  const bytes = await receive(release.url, { request, timeout: 30000, requireLength: true,
    maxBytes: maxArchive, accept: 'application/octet-stream' });
  if ('sha512-' + createHash('sha512').update(bytes).digest('base64') !== release.integrity) {
    throw new LauncherError('update-integrity-mismatch');
  }
  return bytes;
}

function isolatedEnvironment(workspace) {
  // npm reads neither the caller's configuration nor its credential and Node injection variables.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(systemroot|windir|systemdrive|comspec|pathext)$/i.test(key)));
  return { ...env, PATH: path.dirname(process.execPath), HOME: workspace, USERPROFILE: workspace,
    TEMP: workspace, TMP: workspace, TMPDIR: workspace, LC_ALL: 'C' };
}

export async function verifiedNpm() {
  const node = await realpath(process.execPath);
  const bin = path.dirname(node);
  const windows = process.platform === 'win32';
  const root = path.dirname(bin);
  const candidates = windows ? [path.join(bin, 'node_modules', 'npm')]
    : [path.join(root, 'lib', 'node_modules', 'npm'), path.join(root, 'libexec', 'lib', 'node_modules', 'npm')];
  if (bin === '/usr/bin' && process.platform === 'linux') candidates.push('/usr/share/nodejs/npm');
  for (const candidate of candidates) {
    try {
      const npmRoot = await realpath(candidate);
      if (path.relative(candidate, npmRoot) && bin !== '/usr/bin') continue;
      const entry = path.join(npmRoot, 'bin', 'npm-cli.js');
      const info = await lstat(entry);
      const metadata = JSON.parse(await readFile(path.join(npmRoot, 'package.json'), 'utf8'));
      if (info.isFile() && info.nlink === 1 && !path.relative(await realpath(entry), entry) &&
          (windows || ([0, process.getuid()].includes(info.uid) && !(info.mode & 0o022))) &&
          metadata.name === 'npm' && metadata.bin?.npm === 'bin/npm-cli.js') return { node, entry };
    } catch { /* Try the next supported layout of the same Node installation. */ }
  }
  throw new LauncherError('update-npm-unverified', 'Install npm for the Node executable running this CLI');
}

export function manualInstallCommand({ node, entry }, prefix, version, os = process.platform) {
  const windows = os === 'win32';
  const grammar = windows ? path.win32 : path.posix;
  if (!stableVersion(version) || [node, entry, prefix].some(file =>
    typeof file !== 'string' || !grammar.isAbsolute(file) || /[\u0000-\u001f\u007f]/u.test(file) ||
      (windows && /[\u2018\u2019]/u.test(file)))) return null;
  const args = [node, entry, 'install', '--global', '--prefix', prefix, '--ignore-scripts', '--no-audit', '--no-fund',
    '--registry=' + registry + '/', '--@devcodex:registry=' + registry + '/', pkg.name + '@' + version];
  const quote = text => "'" + text.replaceAll("'", windows ? "''" : "'\"'\"'") + "'";
  return (windows ? '& ' : '') + args.map(quote).join(' ');
}

const maintenanceCodes = new Set(['update-prefix-shared', 'update-permission-denied', 'update-autostart-enabled']);

async function showManualInstall(io, install, staged, deployment, tooling, version) {
  try {
    await verifyCurrentPackage(install, deployment);
    await verifyShims(install, staged);
    const command = manualInstallCommand(tooling, install.prefix, version);
    if (!command) throw new LauncherError('update-prefix-unverified');
    const shell = process.platform === 'win32' ? 'PowerShell' : 'POSIX shell';
    io.stderr.write(
      'Manual npm maintenance (' + shell + ')\n' +
      'Coordinate all affected accounts. Finish their tasks and approvals, stop the affected instances normally, ' +
      'and temporarily disable login startup for this installation if enabled. Keep other updates out of this maintenance window.\n' +
      command + '\n' +
      'After the command succeeds, verify the installed version through its normal shim and restore login startup and running instances as intended.\n'
    );
  } catch {
    io.stderr.write('Manual npm command unavailable because the installed package, npm shims or command paths could not be verified.\n');
  }
}

export async function installStaged(archive, workspace, tooling) {
  const userConfig = path.join(workspace, 'user.npmrc');
  const globalConfig = path.join(workspace, 'global.npmrc');
  await Promise.all([userConfig, globalConfig].map(file => writeFile(file, '', { flag: 'wx', mode: 0o600 })));
  const install = installationLayout(path.join(workspace, 'prefix'));
  tooling ??= await verifiedNpm();
  try {
    await run(tooling.node, [tooling.entry, 'install', '--global', '--prefix', install.prefix, '--offline', '--ignore-scripts',
      '--no-audit', '--no-fund', '--no-update-notifier', '--registry', registry, '--cache', path.join(workspace, 'cache'),
      '--userconfig', userConfig, '--globalconfig', globalConfig, archive],
    { cwd: workspace, env: isolatedEnvironment(workspace), timeout: 90000, maxBuffer: 65536, windowsHide: true });
  } catch (error) {
    if (/\bEBAD(?:PLATFORM|ENGINE)\b/.test(error.stderr ?? '')) {
      throw new LauncherError('update-target-incompatible', 'Choose a release that supports this OS, architecture and Node.js version');
    }
    throw new LauncherError('update-stage-failed', 'npm could not stage the verified release in isolation');
  }
  return install;
}

// These SHA-512 values identify audited official archives from before npm
// platform declarations. 1.0.1 and 1.0.2 have Windows-only launchers.
const legacyReleases = new Map([
  ['1.0.1', '7tz9vZjynET+qW/DDldP3kGMwSyaghGCi5JmdwoqVE/OscUrF7lvFXTZVx5QbA0Ba8L7jZOa1ZRNftkvmtbgxw=='],
  ['1.0.2', 'EK3so5CQd1Bc7g5T7KIv8v20UDO29/+7uCCiZJkCE8RIAHOt32ajsXSK5llRHiqUhmi7NIBvhuUJc5I2iFWhMQ=='],
  ['1.0.3', 'ww9JCGUkCaTt8AD9XKJGs/nTcDOMLuUauadUle+hgaOsUPCa/9P+H6amBtNiGYlCF/WQ5JdCFlnH7mcthnghkQ=='],
  ['1.0.4', 'MdfQDdHBzT69ME92d97Yr9dkq+fINAyY74O4hfCczGviDEYdHE5EG1fcMUKAlRV7/bCvb2Gp8obnoyyNCNFB4A=='],
  ['1.0.5', 'Dv21/BWUoUxAUIdX23X/6DApAzPra2Uu1AXJXyCUecY3AmsIG8J/7zLmhtNgK9qkmrBZxBGYR07WD4I4EDYFIA=='],
  ['1.0.6', 'ga4lpLEDW70Y4u0gxalS+ThoP1PXespbaOvZXmjvbaK/DwJ1RIYGkEhKfB5Nss4nBuzonLtAc5P9IEjKKG18Iw=='],
  ['1.1.0', 'CkXxlO+jUEPjPmdeRbHn+d6Inkga0tD4kt4QCYZcXcjCcV6TW28Wcu7toqEr2KgKMFpD74UVhnsU58GdIpwOrg=='],
  ['1.1.1', '0ebXsRQYlxmIQEszZYrrsZgOPomEZiODR0oLzWELeCENQFzrUgIXKnJDFwBdX12drQ1rHqbQuvygkzoohfywdg=='],
  ['1.1.2', 'ihayPmEGDaYiRgVYBsRdsCsv6c3IKNnvSpaN2bQksrwvja4GH9p9BkkuVJqVlJ/9ZljbT7XJUlFvNrHFv1D5zw==']
]);

export function verifyTargetCompatibility(manifest, release, host = process) {
  const unknown = () => new LauncherError('update-compatibility-unverified',
    'The official archive does not declare a verifiable launcher platform and Node.js contract');
  let { os, cpu } = manifest;
  if (os === undefined && cpu === undefined) {
    const digest = legacyReleases.get(release.version);
    if (!digest || release.integrity !== 'sha512-' + digest) throw unknown();
    os = ['1.0.1', '1.0.2'].includes(release.version) ? ['win32'] : ['win32', 'linux'];
    cpu = ['x64', 'arm64'];
  }
  const validList = items => Array.isArray(items) && items.length > 0 &&
    new Set(items).size === items.length && items.every(value => typeof value === 'string' && /^[a-z0-9]+$/.test(value));
  const engine = manifest.engines?.node;
  const minimum = typeof engine === 'string' && engine.startsWith('>=') ? engine.slice(2) : undefined;
  const node = host.versions.node;
  if (!validList(os) || !validList(cpu) || !stableVersion(minimum) || !stableVersion(node)) throw unknown();
  if (!os.includes(host.platform) || !cpu.includes(host.arch) || compareVersions(node, minimum) < 0) {
    throw new LauncherError('update-target-incompatible', 'Choose a release that supports this OS, architecture and Node.js version');
  }
}

const deploymentProbe = `
const { readDeployment } = await import(process.argv[1]);
const verified = await readDeployment(undefined, { installed: true });
if (verified.build.state !== 'package-match') process.exit(1);
`;

export async function probePackage(install, version, workspace, release, host) {
  try {
    const manifest = JSON.parse(await readFile(path.join(install.packageRoot, 'package.json'), 'utf8'));
    if (manifest.name !== pkg.name || manifest.version !== version || manifest.bin?.['codex-bridge'] !== 'scripts/cli.mjs' ||
        path.relative(install.entry, await realpath(install.entry))) throw new Error();
    if (release) verifyTargetCompatibility(manifest, release, host);
    const options = { cwd: workspace, env: isolatedEnvironment(workspace),
      timeout: 15000, maxBuffer: 65536, windowsHide: true };
    await run(process.execPath, ['--input-type=module', '-e', deploymentProbe,
      pathToFileURL(path.join(install.packageRoot, 'src', 'deployment.mjs')).href], options);
    const { stdout, stderr } = await run(process.execPath, [install.entry, '--version'], options);
    if (stdout.trim() !== version || stderr.trim()) throw new Error();
  } catch (error) {
    if (error instanceof LauncherError) throw error;
    throw new LauncherError('update-package-unverified', 'The staged or installed package failed its integrity or CLI version check');
  }
}

async function confirmDowngrade(io, current, target) {
  if (!io.stdin.isTTY || !io.stderr.isTTY) {
    throw new LauncherError('update-downgrade-confirmation-required', 'Run the update in a local interactive terminal');
  }
  const prompt = createInterface({ input: io.stdin, output: io.stderr });
  const cancel = new AbortController();
  prompt.once('close', () => cancel.abort());
  try {
    const choice = await prompt.question('Downgrade Codex Bridge from ' + current + ' to ' + target + '? [y/N] ', { signal: cancel.signal });
    return /^y(?:es)?$/i.test(choice.trim());
  } catch (error) {
    if (!cancel.signal.aborted) throw error;
    return false;
  } finally { prompt.close(); }
}

async function fileIdentity(file) {
  const info = await lstat(file, { bigint: true }).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return null;
  if (!info.ino) throw new LauncherError('owner-unknown');
  return info.dev + '/' + info.ino;
}

export async function swapPackage(install, staged, workspace, { current, target, shims, probe = probePackage,
  move = rename, saveJournal = replaceState }) {
  const backup = path.join(workspace, 'previous-package');
  const failed = path.join(workspace, 'failed-package');
  const savedDirectory = path.join(workspace, 'previous-shims');
  const journal = path.join(install.control, 'transaction.json');
  const shimMoves = shimPaths(install).map(file => ({ file, saved: path.join(savedDirectory, path.basename(file)) }));
  const receipt = { current, target, packageRoot: install.packageRoot, backup, failed, workspace, shims: shimMoves };
  const oldId = await fileIdentity(install.packageRoot);
  const newId = await fileIdentity(staged.packageRoot);
  const shimIds = await Promise.all(shimMoves.map(({ file }) => fileIdentity(file)));
  if (!oldId || !newId || oldId === newId || shimIds.some(id => !id)) throw new LauncherError('owner-unknown');
  if (await fileIdentity(journal)) throw new LauncherError('update-recovery-required', 'Inspect the existing transaction journal');

  let interrupted = false;
  let moving = false;
  const interrupt = () => { interrupted = true; };
  const checkSignals = () => { if (interrupted) throw new LauncherError('update-interrupted'); };
  const verify = async () => {
    if (JSON.stringify(await verifyShims(install)) !== JSON.stringify(shims)) throw new LauncherError('update-prefix-unverified');
  };
  const moveKnown = async (from, to, expected) => {
    if (await fileIdentity(from) !== expected || await fileIdentity(to)) throw new LauncherError('owner-unknown');
    await move(from, to);
    if (await fileIdentity(from) || await fileIdentity(to) !== expected) throw new LauncherError('owner-unknown');
  };
  const recovery = () => {
    const error = new LauncherError('update-recovery-required', 'Keep the journal and inspect the saved package and shims');
    error.recovery = { journal, workspace };
    return error;
  };

  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    await mkdir(savedDirectory, { mode: 0o700 });
    // A failed create/write/sync can leave a temporary file or a fully
    // published receipt. Do not start moving files until publication returns.
    await saveJournal(journal, receipt);
    checkSignals();
    moving = true;
    for (const [index, { file, saved }] of shimMoves.entries()) await moveKnown(file, saved, shimIds[index]);
    checkSignals();
    await moveKnown(install.packageRoot, backup, oldId);
    checkSignals();
    await moveKnown(staged.packageRoot, install.packageRoot, newId);
    await probe(install, target, workspace);
    checkSignals();
    for (const [index, { file, saved }] of shimMoves.entries()) await moveKnown(saved, file, shimIds[index]);
    await verify();
    await unlink(journal);
  } catch {
    try {
      const observed = await readState(journal, { optional: true });
      if ((observed && JSON.stringify(observed) !== JSON.stringify(receipt)) || (!observed && moving)) throw recovery();
      const live = await fileIdentity(install.packageRoot);
      const old = await fileIdentity(backup);
      const stagedId = await fileIdentity(staged.packageRoot);
      const shimAtEntry = [];
      for (const [index, { file, saved }] of shimMoves.entries()) {
        const actual = await fileIdentity(file);
        const prior = await fileIdentity(saved);
        if (!((actual === shimIds[index] && !prior) || (!actual && prior === shimIds[index]))) throw recovery();
        shimAtEntry.push(!!actual);
      }
      // A verified target may already be running through a restored shim.
      if (live === newId && shimAtEntry.some(Boolean)) throw recovery();
      if (live === oldId && !old && stagedId === newId) {
        // Journal creation or a shim move failed before package replacement.
      } else if (old === oldId && ((live === newId && !stagedId) || (!live && stagedId === newId))) {
        if (live) await moveKnown(install.packageRoot, failed, newId);
        await moveKnown(backup, install.packageRoot, oldId);
      } else throw recovery();
      await probe(install, current, workspace);
      for (const [index, { file, saved }] of shimMoves.entries()) {
        if (!shimAtEntry[index]) await moveKnown(saved, file, shimIds[index]);
      }
      await verify();
      if (observed) await unlink(journal);
    } catch { throw recovery(); }
    throw new LauncherError('update-rolled-back', 'The previous CLI and shims were verified and restored');
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

export async function runUpdate(command, { deployment, invoked, io = process, current = pkg.version, request,
  confirm = confirmDowngrade, locate = matchInstallation, adapter = platform, knownRoots, host } = {}) {
  let maintenanceError;
  const install = command.check ? null : await locate(deployment, invoked).catch(error => {
    if (maintenanceCodes.has(error.code) && error.installation) {
      maintenanceError = error;
      return error.installation;
    }
    if (error.recovery) io.stderr.write('Update recovery paths ' + JSON.stringify(error.recovery) + '\n');
    throw error;
  });
  const release = await officialVersion(command.version, { request });
  const comparison = compareVersions(release.version, current);
  const output = value => io.stdout.write(JSON.stringify(value) + '\n');
  if (command.check || comparison === 0) {
    const state = comparison > 0 ? 'available' : comparison < 0 ? 'ahead' : 'current';
    output({ current, version: release.version, state });
    return 0;
  }
  if (!maintenanceError && comparison < 0 && !await confirm(io, current, release.version)) throw new LauncherError('update-cancelled');

  const archive = await downloadPackage(release, { request });
  const temporary = await mkdtemp(path.join(tmpdir(), 'codex-bridge-target-'));
  let workspace, unlock, staged, tooling;
  let preserve = false;
  try {
    const scratch = await realpath(temporary);
    const file = path.join(scratch, 'release.tgz');
    await writeFile(file, archive, { flag: 'wx', mode: 0o600 });
    tooling = await verifiedNpm();
    const candidate = await installStaged(file, scratch, tooling);
    await probePackage(candidate, release.version, scratch, release, host);
    staged = candidate;
    if (maintenanceError) throw maintenanceError;

    unlock = await installationGate(install, adapter);
    await verifyCurrentPackage(install, deployment);
    await assertInstallationIdle(install, adapter, knownRoots);
    workspace = await mkdtemp(path.join(install.control, 'stage-'));
    const replacement = installationLayout(path.join(workspace, 'prefix'));
    await cp(staged.prefix, replacement.prefix, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
    await probePackage(replacement, release.version, workspace, release, host);
    await probePackage(install, current, workspace);
    const shims = await verifyShims(install, replacement);
    if (!await privatePrefix(install, adapter)) throw new LauncherError('update-prefix-unverified');
    await assertInstallationIdle(install, adapter, knownRoots);
    await verifyCurrentPackage(install, deployment);
    const probe = async (observed, version, workdir) => {
      await probePackage(observed, version, workdir);
      if (version === current) await verifyCurrentPackage(observed, deployment);
    };
    await swapPackage(install, replacement, workspace, { current, target: release.version, shims, probe });
    output({ previous: current, version: release.version, state: 'updated' });
    return 0;
  } catch (error) {
    if (staged && maintenanceCodes.has(error.code)) {
      await showManualInstall(io, install, staged, deployment, tooling, release.version);
    }
    if (error.recovery) {
      preserve = true;
      io.stderr.write('Update recovery paths ' + JSON.stringify(error.recovery) + '\n');
    }
    throw error;
  } finally {
    try {
      if (workspace && !preserve) await rm(workspace, { recursive: true, force: true }).catch(() => {});
    } finally {
      try { await unlock?.(); }
      finally { await rm(temporary, { recursive: true, force: true }).catch(() => {}); }
    }
  }
}

export function showUpdateNotice(stderr = process.stderr) {
  try {
    const worker = new Worker(new URL(import.meta.url), { workerData: 'update-notice', execArgv: [] });
    worker.on('message', version => {
      if (stableVersion(version)) stderr.write('Codex Bridge ' + version + ' is available. Run codex-bridge update --check.\n');
    });
    worker.on('error', () => {});
    worker.unref();
  } catch { /* Startup continues when the notice is unavailable. */ }
}
if (!isMainThread && workerData === 'update-notice') {
  const update = await officialVersion(undefined, { timeout: 1250 }).catch(() => null);
  if (update && compareVersions(update.version, pkg.version) > 0) parentPort.postMessage(update.version);
}
