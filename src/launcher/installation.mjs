import { constants } from 'node:fs';
import { access, lstat, readFile, readdir, realpath, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDeployment } from '../deployment.mjs';
import { digest, LauncherError, userDataRoot } from './config.mjs';
import { checkedPid, run, sameProcess } from './platform/common.mjs';
import { platform } from './platform/index.mjs';
import { instancePattern, readLifecycle, readState, stateDirectory, writeExclusive } from './state.mjs';

const directory = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const cliPath = path.join('scripts', 'cli.mjs');
const absent = error => { if (error.code === 'ENOENT') return null; throw error; };
const samePath = (left, right) => !path.relative(left, right);
const prefixError = () => new LauncherError('update-prefix-unverified',
  'Use npm install --global --prefix YOUR_PREFIX @devcodex/codex-bridge for the intended Node installation');
const busy = () => new LauncherError('update-installation-busy',
  'Complete pending tasks and approvals, stop all Bridge instances for this installation and temporarily disable their login startup');
const recoveryError = () => new LauncherError('update-recovery-required',
  'Inspect the transaction journal in the verified npm prefix before starting or updating Bridge');

export function installationLayout(prefix) {
  const windows = process.platform === 'win32';
  const modules = windows ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules');
  const bin = windows ? prefix : path.join(prefix, 'bin');
  const packageRoot = path.join(modules, '@devcodex', 'codex-bridge');
  return { prefix, packageRoot, bin, entry: path.join(packageRoot, cliPath), control: path.join(prefix, '.codex-bridge-update') };
}

function layoutOfPackage(packageRoot) {
  // Infer the only possible global prefix from the loaded file, never from npm config or cwd.
  const modules = path.dirname(path.dirname(packageRoot));
  const prefix = process.platform === 'win32' ? path.dirname(modules) : path.dirname(path.dirname(modules));
  const install = installationLayout(prefix);
  return samePath(install.packageRoot, packageRoot) ? install : null;
}

export async function readInstallation(packageRoot = directory) {
  const install = layoutOfPackage(packageRoot);
  if (!install) return null;
  if (!samePath(await realpath(packageRoot), packageRoot) || !samePath(await realpath(install.prefix), install.prefix) ||
      !samePath(await realpath(install.bin), install.bin)) throw prefixError();
  return install;
}

async function privatePosixPrefix(install) {
  const uid = process.getuid();
  let directory = install.packageRoot;
  let privateAncestor = false;
  for (;;) {
    const info = await lstat(directory);
    if (!info.isDirectory() || (info.uid !== 0 && info.uid !== uid) || (info.mode & 0o022)) return false;
    if (info.uid === uid && !(info.mode & 0o077) && directory !== install.packageRoot &&
        !path.relative(directory, install.prefix).startsWith('..')) {
      if (process.platform === 'darwin') {
        const { stdout } = await run('/bin/ls', ['-lde', directory],
          { env: { LC_ALL: 'C', PATH: '/bin:/usr/bin' }, timeout: 3000, maxBuffer: 16384 });
        if (stdout.split('\n').slice(1).some(line => /\ballow\b/.test(line))) return false;
      }
      privateAncestor = true;
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  const prefix = await lstat(install.prefix);
  return privateAncestor && prefix.uid === uid;
}

export async function privatePrefix(install, adapter = platform) {
  return process.platform === 'win32' ? adapter.privatePrefix(install.prefix, install.packageRoot) : privatePosixPrefix(install);
}

export function shimPaths(install) {
  const files = process.platform === 'win32' ? ['codex-bridge', 'codex-bridge.cmd', 'codex-bridge.ps1'] : ['codex-bridge'];
  return files.map(name => path.join(install.bin, name));
}

async function shimFiles(install) {
  return Promise.all(shimPaths(install).map(async file => {
    const info = await lstat(file);
    if (process.platform !== 'win32') {
      if (!info.isSymbolicLink() || !samePath(await realpath(file), install.entry)) throw prefixError();
      return null;
    }
    if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > 8192 ||
        !samePath(await realpath(file), file)) throw prefixError();
    const text = (await readFile(file, 'utf8')).replaceAll('\r\n', '\n');
    if (!/node_modules[\\/]@devcodex[\\/]codex-bridge[\\/]scripts[\\/]cli\.mjs/i.test(text)) throw prefixError();
    return text;
  }));
}

export async function verifyShims(install, staged) {
  const actual = await shimFiles(install).catch(() => { throw prefixError(); });
  if (staged) {
    const expected = await shimFiles(staged);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw prefixError();
  }
  return actual;
}

export async function matchInstallation(deployment, invoked) {
  if (!deployment.installed) throw new LauncherError('update-not-global',
    'Use the official npm global package for self updates, or update the source checkout with Git');
  const install = await readInstallation().catch(() => null);
  if (!install || !invoked || !samePath(await realpath(invoked), install.entry) || !await privatePrefix(install)) {
    throw prefixError();
  }
  await verifyShims(install);
  if (await stateDirectory(install.control, install.control) &&
      await readState(path.join(install.control, 'transaction.json'), { optional: true })) throw recoveryError();
  await access(path.dirname(install.packageRoot), constants.W_OK).catch(() => {
    throw new LauncherError('update-permission-denied', 'Use the owning account and a writable private npm prefix');
  });
  return install;
}

export async function installationGate(install, adapter = platform) {
  await stateDirectory(install.control, install.control, true);
  const unlock = await adapter.lock(path.join(install.control, 'gate.lock')).catch(error => {
    if (error.code === 'instance-busy') throw busy();
    throw error;
  });
  try {
    if (await readState(path.join(install.control, 'transaction.json'), { optional: true })) throw recoveryError();
    return unlock;
  } catch (error) {
    await unlock();
    throw error;
  }
}

export async function verifyCurrentPackage(install, deployment) {
  const current = await readDeployment(install.packageRoot, { installed: true });
  if (current.build.state !== 'package-match' || current.build.sha256 !== deployment.build.sha256) {
    throw new LauncherError('update-package-changed', 'Run the command again using the installed CLI');
  }
}

export async function beginInstallationUse(deployment, dataRoot, adapter = platform) {
  if (!deployment.installed) return;
  const install = layoutOfPackage(directory);
  if (!install) return;
  const participating = () => lstat(install.control).catch(absent);
  if (!await participating()) {
    // Once a gate exists, an already-loaded launcher must use it even while
    // the live package directory or its shim target is temporarily absent.
    const eligible = await readInstallation().then(async found => !!found &&
      await privatePrefix(found, adapter) && !!await verifyShims(found)).catch(() => false);
    if (!eligible && !await participating()) return;
  }
  const unlock = await installationGate(install, adapter);
  try {
    await verifyCurrentPackage(install, deployment);
    const owner = await adapter.identity(process.pid);
    if (!owner) throw new LauncherError('owner-unknown');
    const rootFile = path.join(install.control, 'root-' + digest(dataRoot) + '.json');
    if (!await readState(rootFile, { optional: true })) await writeExclusive(rootFile, { dataRoot });
    const lease = path.join(install.control, 'use-' + randomUUID() + '.json');
    await writeExclusive(lease, owner);
    return () => unlink(lease);
  } finally { await unlock(); }
}

export async function assertInstallationIdle(install, adapter = platform,
  knownRoots = [userDataRoot(), userDataRoot(process.platform, userInfo().homedir, {})]) {
  const roots = new Set(knownRoots);
  for (const name of await readdir(install.control)) {
    const file = path.join(install.control, name);
    if (/^root-[0-9a-f]{64}\.json$/.test(name)) {
      const registered = await readState(file);
      if (typeof registered.dataRoot !== 'string' || !path.isAbsolute(registered.dataRoot) ||
          name !== 'root-' + digest(registered.dataRoot) + '.json') throw busy();
      roots.add(registered.dataRoot);
    } else if (/^use-/.test(name)) {
      const owner = await readState(file, { optional: true });
      if (owner && (!checkedPid(owner.pid) || typeof owner.birth !== 'string' ||
          sameProcess(owner, await adapter.identity(owner.pid)))) throw busy();
    }
  }

  for (const dataRoot of roots) {
    const instances = path.join(dataRoot, 'instances');
    if (!await stateDirectory(instances, dataRoot)) continue;
    for (const instanceId of await readdir(instances)) {
      if (!instancePattern.test(instanceId)) throw busy();
      const directory = path.join(instances, instanceId);
      if (!await stateDirectory(directory, dataRoot)) throw busy();
      const instance = { dataRoot, directory, instanceId };
      if (await readState(path.join(directory, 'launch.json'), { optional: true })) throw busy();
      const record = await readLifecycle(instance);
      for (const owner of record ? [record.owner, record.worker, record.bridge, record.tunnel] : []) {
        if (owner && (!checkedPid(owner.pid) || await adapter.identity(owner.pid))) throw busy();
      }
      const registration = await adapter.inspectAutostart(instance);
      if (registration !== 'disabled' || (await adapter.inspectManaged(instance, record)).some(job => !job.idle)) throw busy();
    }
  }
}
