import { constants } from 'node:fs';
import { access, lstat, readFile, readdir, readlink, realpath, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDeployment } from '../deployment.mjs';
import { digest, LauncherError, userDataRoot } from './config.mjs';
import { checkedPid, run, sameProcess } from './platform/common.mjs';
import { platform } from './platform/index.mjs';
import { instancePattern, readLifecycle, readState, runPattern, stateDirectory, writeExclusive } from './state.mjs';

const directory = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const cliPath = path.join('scripts', 'cli.mjs');
const absent = error => { if (error.code === 'ENOENT') return null; throw error; };
const samePath = (left, right) => !path.relative(left, right);
const prefixError = () => new LauncherError('update-prefix-unverified',
  'Use the canonical npm global Bridge shim for the intended Node installation');
function maintenanceError(code, guidance, installation) {
  const error = new LauncherError(code, guidance);
  error.installation = installation;
  return error;
}
const busy = () => new LauncherError('update-installation-busy',
  'Complete pending tasks and approvals, stop all Bridge instances for this installation and temporarily disable their login startup');
const uncertainRegistration = () => new LauncherError('update-registration-unverified',
  'Verify the user service manager and Bridge registrations, then stop this installation before updating');

function recoveryError(install) {
  const error = new LauncherError('update-recovery-required',
    'Inspect the transaction journal in the verified npm prefix before starting or updating Bridge');
  error.recovery = { journal: path.join(install.control, 'transaction.json') };
  return error;
}

export function installationLayout(prefix, os = process.platform) {
  const windows = os === 'win32';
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
  const bin = await lstat(install.bin);
  return privateAncestor && prefix.uid === uid && bin.isDirectory() &&
    [0, uid].includes(bin.uid) && !(bin.mode & 0o022);
}

export async function privatePrefix(install, adapter = platform) {
  if (process.platform !== 'win32') return privatePosixPrefix(install);
  const scope = path.dirname(install.packageRoot);
  const locations = [install.prefix, path.dirname(scope), scope, install.packageRoot, path.dirname(install.entry),
    install.entry, ...shimPaths(install)];
  if (await lstat(install.control).catch(absent)) locations.push(install.control);
  return adapter.privatePrefix(locations);
}

export function shimPaths(install, os = process.platform) {
  const files = os === 'win32' ? ['codex-bridge', 'codex-bridge.cmd', 'codex-bridge.ps1'] : ['codex-bridge'];
  return files.map(name => path.join(install.bin, name));
}

// Recognize npm's Node launchers without evaluating them. Check the directory
// binding and every invocation, including pipeline and fallback branches.
const bridgeTarget = 'node_modules/@devcodex/codex-bridge/scripts/cli.mjs';
function matchesWindowsShim(file, text) {
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
  const target = '"$basedir/' + bridgeTarget + '"';
  let expected;
  if (file.endsWith('.cmd')) {
    const last = lines.pop()?.match(/^endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%" +"%(?:dp0%|~dp0)\\([^"]+)" %\*$/);
    if (last?.[1] !== bridgeTarget.replaceAll('/', '\\')) return false;
    expected = ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start',
      'SETLOCAL', 'CALL :find_dp0', 'IF EXIST "%dp0%\\node.exe" (', 'SET "_prog=%dp0%\\node.exe"',
      ') ELSE (', 'SET "_prog=node"', 'SET PATHEXT=%PATHEXT:;.JS;=;%', ')'];
  } else if (file.endsWith('.ps1')) {
    const branch = node => [
      'if ($MyInvocation.ExpectingInput) {', '$input | & "' + node + '" ' + target + ' $args',
      '} else {', '& "' + node + '" ' + target + ' $args', '}', '$ret=$LASTEXITCODE'
    ];
    expected = ['#!/usr/bin/env pwsh', '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
      '$exe=""', 'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {', '$exe=".exe"', '}',
      '$ret=0', 'if (Test-Path "$basedir/node$exe") {', ...branch('$basedir/node$exe'),
      '} else {', ...branch('node$exe'), '}', 'exit $ret'];
  } else {
    expected = ['#!/bin/sh', 'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
      'case `uname` in', '*CYGWIN*|*MINGW*|*MSYS*)', 'if command -v cygpath > /dev/null 2>&1; then',
      'basedir=`cygpath -w "$basedir"`', 'fi', ';;', 'esac', 'if [ -x "$basedir/node" ]; then',
      'exec "$basedir/node" ' + target + ' "$@"', 'else', 'exec node ' + target + ' "$@"', 'fi'];
  }
  const commands = file.endsWith('.cmd') ? lines : lines.filter(line => !line.startsWith('# '))
    .map(line => line.replace(/ +(?="\$basedir\/node_modules\/)/, ' '));
  return commands.length === expected.length && expected.every((line, i) => commands[i] === line);
}

async function shimFiles(install, os) {
  if (os === 'win32') {
    const entry = path.join(install.bin, bridgeTarget);
    if (!samePath(entry, install.entry) || !samePath(await realpath(entry), entry) ||
        !(await lstat(entry)).isFile()) throw prefixError();
  }
  return Promise.all(shimPaths(install, os).map(async file => {
    const info = await lstat(file);
    if (os !== 'win32') {
      if (!info.isSymbolicLink() || !samePath(await realpath(file), install.entry)) throw prefixError();
      return null;
    }
    if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > 8192 ||
        !samePath(await realpath(file), file)) throw prefixError();
    const text = (await readFile(file, 'utf8')).replaceAll('\r\n', '\n');
    if (!matchesWindowsShim(file, text)) throw prefixError();
    return text;
  }));
}

export async function verifyShims(install, staged, os = process.platform) {
  const actual = await shimFiles(install, os).catch(() => { throw prefixError(); });
  if (staged) {
    const expected = await shimFiles(staged, os);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw prefixError();
  }
  return actual;
}

export async function throughGlobalShim(install, invoked) {
  if (!invoked || !samePath(await realpath(invoked), install.entry)) return false;
  // Windows npm cmd/PowerShell shims pass the resolved JS entry to Node.
  if (process.platform === 'win32') return true;
  let entry = path.resolve(invoked);
  const [shim] = shimPaths(install);
  for (let hop = 0; hop < 16; hop++) {
    const name = path.basename(entry);
    entry = path.join(await realpath(path.dirname(entry)), name);
    if (samePath(entry, shim)) return true;
    if (!(await lstat(entry)).isSymbolicLink()) return false;
    entry = path.resolve(path.dirname(entry), await readlink(entry));
  }
  return false;
}

export async function matchInstallation(deployment, invoked, { adapter = platform, packageRoot, canWrite = access } = {}) {
  if (!deployment.installed) throw new LauncherError('update-not-global',
    'Use the official npm global package for self updates, or update the source checkout with Git');
  const install = await readInstallation(packageRoot).catch(() => null);
  if (!install) throw prefixError();
  if (await stateDirectory(install.control, install.control) &&
      await lstat(path.join(install.control, 'transaction.json')).catch(absent)) throw recoveryError(install);
  if (!await throughGlobalShim(install, invoked).catch(() => false)) throw prefixError();
  await verifyShims(install);
  if (!await privatePrefix(install, adapter)) {
    throw maintenanceError('update-prefix-shared',
      'Coordinate all affected users, stop their instances and handle login startup before maintaining this npm prefix manually', install);
  }
  await Promise.all([...new Set([install.prefix, install.bin, path.dirname(install.packageRoot)])]
    .map(file => canWrite(file, constants.W_OK))).catch(() => {
    throw maintenanceError('update-permission-denied', 'Use the owning account and a writable npm prefix and bin directory', install);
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
    if (await lstat(path.join(install.control, 'transaction.json')).catch(absent)) throw recoveryError(install);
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

const descriptorNames = ['service-input.json', 'autostart-input.json'];
const supervisor = path.join('src', 'launcher', 'supervisor.mjs');
const inside = (parent, file) => {
  const relative = path.relative(parent, file);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
};

async function otherInstallation(install, descriptor) {
  const entry = descriptor?.entry;
  const node = descriptor?.node;
  if (typeof entry !== 'string' || !path.isAbsolute(entry) || typeof node !== 'string' || !path.isAbsolute(node) ||
      inside(install.packageRoot, entry) || inside(install.packageRoot, node)) return false;
  try {
    const root = path.dirname(path.dirname(path.dirname(entry)));
    const other = await readInstallation(root);
    if (!other || inside(install.packageRoot, other.packageRoot) || inside(other.packageRoot, install.packageRoot) ||
        !samePath(path.join(root, supervisor), entry) || !samePath(entry, await realpath(entry)) ||
        !samePath(node, await realpath(node))) return false;
    const [entryInfo, nodeInfo, { build }] = await Promise.all([
      lstat(entry), lstat(node), readDeployment(other.packageRoot, { installed: true })
    ]);
    if (!entryInfo.isFile() || entryInfo.nlink !== 1 || !nodeInfo.isFile() ||
        build.state !== 'package-match' || build.sha256 !== descriptor.build) return false;
    await verifyShims(other);
    return true;
  } catch { return false; }
}

async function noManagedHistory(instance, record) {
  if (record && (!['foreground', 'configure'].includes(record.mode) || !['stopped', 'failed'].includes(record.phase))) {
    return false;
  }
  const history = path.join(instance.directory, 'runs');
  if (!await stateDirectory(history, instance.dataRoot)) return true;
  for (const name of await readdir(history)) {
    const run = path.join(history, name);
    if (!runPattern.test(name) || !await stateDirectory(run, instance.dataRoot)) return false;
    for (const file of ['worker.json', 'planned.json', 'dispatch.json', 'consumed.json']) {
      if (await lstat(path.join(run, file)).catch(absent)) return false;
    }
  }
  return true;
}

async function checkRegistrations(install, instance, record, adapter) {
  try {
    const files = descriptorNames.map(name => path.join(instance.directory, name));
    const [manual, login] = await Promise.all(files.map(file => readState(file, { optional: true })));
    for (const input of [manual, login]) {
      if (input && (input.root !== instance.dataRoot || input.instanceId !== instance.instanceId ||
          typeof input.entry !== 'string' || !path.isAbsolute(input.entry) ||
          typeof input.node !== 'string' || !path.isAbsolute(input.node) ||
          typeof input.configPath !== 'string' || !path.isAbsolute(input.configPath) ||
          typeof input.build !== 'string' || !/^[0-9a-f]{64}$/.test(input.build))) throw uncertainRegistration();
    }
    const withoutHistory = !manual && !login && adapter.noRegistrationFiles && await noManagedHistory(instance, record);
    if (withoutHistory && await adapter.noRegistrationFiles(instance)) return;

    let registration;
    try { registration = await adapter.inspectAutostart(instance, { forUpdate: true }); }
    catch (error) {
      if (withoutHistory && error.code === 'service-manager-unavailable' && error.missingBusPath &&
          await adapter.noRegistrationFiles(instance, { missingBusPath: error.missingBusPath })) return;
      throw error;
    }
    if (!['enabled', 'disabled'].includes(registration)) throw uncertainRegistration();
    const services = await adapter.inspectManaged(instance, record);
    if (services.some(job => !job.idle)) throw busy();
    if (registration === 'enabled') {
      const latest = await readState(files[1], { optional: true });
      if (!login || JSON.stringify(login) !== JSON.stringify(latest)) throw uncertainRegistration();
      if (inside(install.packageRoot, login.entry)) {
        throw new LauncherError('update-autostart-enabled',
          'Temporarily disable login startup for this stopped installation, update, then enable it again if desired');
      }
      if (!await otherInstallation(install, login)) throw uncertainRegistration();
    }
  } catch (error) {
    if (['update-installation-busy', 'update-autostart-enabled', 'update-registration-unverified'].includes(error.code)) throw error;
    throw uncertainRegistration();
  }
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
      if (record && !record.owner) throw busy();
      for (const owner of record ? [record.owner, record.worker, record.bridge, record.tunnel] : []) {
        if (owner && (!checkedPid(owner.pid) || await adapter.identity(owner.pid))) throw busy();
      }
      await checkRegistrations(install, instance, record, adapter);
    }
  }
}
