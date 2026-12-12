import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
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
import { writeExclusive } from './state.mjs';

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

async function npmEntry() {
  const bin = path.dirname(await realpath(process.execPath));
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
          metadata.name === 'npm' && metadata.bin?.npm === 'bin/npm-cli.js') return entry;
    } catch { /* Try the next supported layout of the same Node installation. */ }
  }
  throw new LauncherError('update-npm-unverified', 'Install npm for the Node executable running this CLI');
}

export async function installStaged(archive, workspace) {
  const userConfig = path.join(workspace, 'user.npmrc');
  const globalConfig = path.join(workspace, 'global.npmrc');
  await Promise.all([userConfig, globalConfig].map(file => writeFile(file, '', { flag: 'wx', mode: 0o600 })));
  const install = installationLayout(path.join(workspace, 'prefix'));
  const npm = await npmEntry();
  try {
    await run(process.execPath, [npm, 'install', '--global', '--prefix', install.prefix, '--offline', '--ignore-scripts',
      '--no-audit', '--no-fund', '--no-update-notifier', '--registry', registry, '--cache', path.join(workspace, 'cache'),
      '--userconfig', userConfig, '--globalconfig', globalConfig, archive],
    { cwd: workspace, env: isolatedEnvironment(workspace), timeout: 90000, maxBuffer: 65536, windowsHide: true });
  } catch {
    throw new LauncherError('update-stage-failed', 'npm could not stage the verified release in isolation');
  }
  return install;
}

const deploymentProbe = `
const verified = await (await import(process.argv[1])).requireDeployment();
if (!verified.installed || verified.build.state !== 'package-match') process.exit(1);
`;

export async function probePackage(install, version, workspace) {
  try {
    const manifest = JSON.parse(await readFile(path.join(install.packageRoot, 'package.json'), 'utf8'));
    if (manifest.name !== pkg.name || manifest.version !== version || manifest.bin?.['codex-bridge'] !== 'scripts/cli.mjs' ||
        path.relative(install.entry, await realpath(install.entry))) throw new Error();
    const options = { cwd: workspace, env: isolatedEnvironment(workspace),
      timeout: 15000, maxBuffer: 65536, windowsHide: true };
    await run(process.execPath, ['--input-type=module', '-e', deploymentProbe,
      pathToFileURL(path.join(install.packageRoot, 'src', 'deployment.mjs')).href], options);
    const { stdout, stderr } = await run(process.execPath, [install.entry, '--version'], options);
    if (stdout.trim() !== version || stderr.trim()) throw new Error();
  } catch {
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

export async function swapPackage(install, staged, workspace, { current, target, shims, probe = probePackage, move = rename }) {
  const backup = path.join(workspace, 'previous-package');
  const failed = path.join(workspace, 'failed-package');
  const savedDirectory = path.join(workspace, 'previous-shims');
  const journal = path.join(install.control, 'transaction.json');
  const shimMoves = shimPaths(install).map(file => ({ file, saved: path.join(savedDirectory, path.basename(file)) }));
  const hidden = [];
  let interrupted = false;
  let exposed = false;
  let backedUp = false;
  let placed = false;
  const interrupt = () => { interrupted = true; };
  const checkSignals = () => { if (interrupted) throw new LauncherError('update-interrupted'); };
  const verify = async () => {
    if (JSON.stringify(await verifyShims(install)) !== JSON.stringify(shims)) throw new LauncherError('update-prefix-unverified');
  };
  const restoreShims = async () => {
    for (const { file, saved } of hidden) {
      const exists = await lstat(file).then(() => true, error => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      if (exists) throw new LauncherError('update-prefix-unverified');
      await move(saved, file);
      exposed = true;
    }
  };
  const recovery = () => {
    const error = new LauncherError('update-recovery-required', 'Keep the journal and inspect the saved package and shims');
    error.journal = journal;
    return error;
  };

  await mkdir(savedDirectory, { mode: 0o700 });
  await writeExclusive(journal, { current, target, packageRoot: install.packageRoot, backup, failed, workspace, shims: shimMoves });
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    // Older official releases lack the installation gate. Withhold the npm
    // entry points until the replacement has passed its final executable probe.
    for (const shim of shimMoves) {
      await move(shim.file, shim.saved);
      hidden.push(shim);
    }
    checkSignals();
    await move(install.packageRoot, backup);
    backedUp = true;
    checkSignals();
    await move(staged.packageRoot, install.packageRoot);
    placed = true;
    await probe(install, target, workspace);
    checkSignals();
    await restoreShims();
    await verify();
    await unlink(journal);
  } catch {
    // A verified target may already have started through a restored shim.
    if (placed && exposed) throw recovery();
    try {
      if (placed) await move(install.packageRoot, failed);
      if (backedUp) await move(backup, install.packageRoot);
      await probe(install, current, workspace);
      await restoreShims();
      await verify();
      await unlink(journal);
    } catch { throw recovery(); }
    throw new LauncherError('update-rolled-back', 'The previous CLI and shims were verified and restored');
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

export async function runUpdate(command, { deployment, invoked, io = process, current = pkg.version, request,
  confirm = confirmDowngrade, locate = matchInstallation, adapter = platform, knownRoots } = {}) {
  const install = command.check ? null : await locate(deployment, invoked);
  const release = await officialVersion(command.version, { request });
  const comparison = compareVersions(release.version, current);
  const output = value => io.stdout.write(JSON.stringify(value) + '\n');
  if (command.check || comparison === 0) {
    const state = comparison > 0 ? 'available' : comparison < 0 ? 'ahead' : 'current';
    output({ current, version: release.version, state });
    return 0;
  }
  if (comparison < 0 && !await confirm(io, current, release.version)) throw new LauncherError('update-cancelled');

  const archive = await downloadPackage(release, { request });
  const unlock = await installationGate(install, adapter);
  let workspace;
  let preserve = false;
  try {
    await verifyCurrentPackage(install, deployment);
    await assertInstallationIdle(install, adapter, knownRoots);
    workspace = await mkdtemp(path.join(install.control, 'stage-'));
    const file = path.join(workspace, 'release.tgz');
    await writeFile(file, archive, { flag: 'wx', mode: 0o600 });
    const staged = await installStaged(file, workspace);
    await probePackage(staged, release.version, workspace);
    await probePackage(install, current, workspace);
    const shims = await verifyShims(install, staged);
    if (!await privatePrefix(install, adapter)) throw new LauncherError('update-prefix-unverified');
    await assertInstallationIdle(install, adapter, knownRoots);
    await swapPackage(install, staged, workspace, { current, target: release.version, shims });
    output({ previous: current, version: release.version, state: 'updated' });
    return 0;
  } catch (error) {
    if (error.journal) {
      preserve = true;
      io.stderr.write('Recovery journal ' + JSON.stringify(error.journal) + '\n');
    }
    throw error;
  } finally {
    try { if (workspace && !preserve) await rm(workspace, { recursive: true, force: true }).catch(() => {}); }
    finally { await unlock(); }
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
