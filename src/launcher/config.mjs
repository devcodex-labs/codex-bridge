import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, open, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { localPath } from '../boundary.mjs';
import { executableDigest } from '../codex-executable.mjs';
import { readConfig } from './config-schema.mjs';
import { stateDirectory } from './state.mjs';
import { resolveLauncherCodex } from './native.mjs';

const windows = process.platform === 'win32';
const template = new URL('../../config.example.json', import.meta.url);
const absent = error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
};

export class LauncherError extends Error {
  name = 'LauncherError';
  constructor(code, guidance) {
    super(guidance ? code + ': ' + guidance : code);
    this.code = code;
  }
}

export function userDataRoot(platform = process.platform, home = homedir(), env = process.env) {
  const parent = platform === 'win32' ? env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    : platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : path.join(home, '.local', 'share');
  return path.join(parent, 'CodexBridge');
}

async function canonicalDirectory(directory) {
  const parent = path.dirname(directory);
  const info = await lstat(directory).catch(absent);
  if (info) {
    const canonical = await realpath(directory);
    if (!(await stat(canonical)).isDirectory()) throw new LauncherError('configuration-invalid');
    return canonical;
  }
  if (parent === directory) throw new LauncherError('configuration-invalid');
  return path.join(await canonicalDirectory(parent), path.basename(directory));
}

function validatePath(file) {
  try { localPath(file); } catch { throw new LauncherError('configuration-invalid'); }
  if (/[\u0000-\u001f\u007f]/u.test(file) || (windows && file.slice(3).split(/[\\/]/).some(part =>
    /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.|$)|[. ]$/iu.test(part)))) {
    throw new LauncherError('configuration-invalid');
  }
}

async function checkConfigFile(file) {
  const info = await lstat(file).catch(absent);
  if (!info) return false;
  if (!info.isFile() || info.nlink !== 1 || (!windows &&
    (info.uid !== process.getuid() || (info.mode & (process.platform === 'darwin' ? 0o077 : 0o022)) !== 0))) {
    throw new LauncherError('configuration-invalid', 'Select a regular, user-owned JSON file with one hard link');
  }
  return true;
}

export async function selectInstance(argument, cwd = process.cwd(), root = userDataRoot()) {
  validatePath(root);
  const dataRoot = await canonicalDirectory(root);
  if (path.relative(root, dataRoot)) throw new LauncherError('configuration-invalid', 'Bridge data directory is redirected');
  if (argument !== undefined && (!argument.trim() || (windows && /^(?:[A-Za-z]:(?![\\/])|[\\/](?![\\/]))/.test(argument)))) {
    throw new LauncherError('configuration-invalid');
  }
  const defaultPath = path.join(dataRoot, 'config.json');
  const requested = path.resolve(cwd, argument ?? defaultPath);
  validatePath(requested);
  const parent = await canonicalDirectory(path.dirname(requested));
  const configPath = path.join(parent, path.basename(requested));
  const relative = path.relative(dataRoot, configPath);
  if (path.extname(configPath).toLowerCase() !== '.json' || /^(?:tunnel\.local|service-input|lifecycle)\.json$/i.test(path.basename(configPath)) ||
      /^(?:instances|runtime)(?:[\\/]|$)/i.test(relative)) throw new LauncherError('configuration-invalid', 'Select a Bridge configuration file');
  await checkConfigFile(configPath);
  const key = windows ? configPath.toLowerCase() : configPath;
  const isDefault = !path.relative(configPath, defaultPath);
  const instanceId = digest(['codex-bridge-instance-v2', windows ? dataRoot.toLowerCase() : dataRoot, isDefault ? null : key]);
  return { dataRoot, configPath, instanceId, isDefault, directory: path.join(dataRoot, 'instances', instanceId) };
}

export async function loadInstanceConfig(instance) {
  await checkConfigFile(instance.configPath);
  const { resolved, ...config } = await readConfig(instance.configPath, instance.isDefault).catch(error => {
    const original = error.message ?? '';
    const detail = /^(?:Invalid local (?!Bridge configuration field:)|Bridge requires |Configure (?:an absolute|1–32|explicit ))/.test(original)
      ? original : 'Cannot read or validate the selected Bridge JSON configuration';
    throw new LauncherError('configuration-invalid', detail);
  });
  if (resolved && path.relative(resolved, instance.configPath)) throw new LauncherError('configuration-invalid');
  return config;
}

export async function loadStartupConfig(argument, cwd) {
  const instance = await selectInstance(argument, cwd);
  return { ...instance, config: await loadInstanceConfig(instance) };
}

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export async function resolveAllowedRoots(roots, workspace = null) {
  const canonicalRoots = [];
  for (const [index, root] of roots.entries()) {
    validatePath(root);
    const field = workspace === root ? 'The default workspace' : 'allowedRoots[' + index + ']';
    const location = field + ' ' + JSON.stringify(root).replaceAll("'", '\\u0027');
    const selectDirectory = '. Update the Bridge configuration to select an existing directory';
    let canonical;
    let info;
    try {
      canonical = await realpath(root);
      info = await stat(canonical);
      if (info.isDirectory()) await access(canonical, constants.X_OK);
    } catch (error) {
      if (error.code === 'ENOENT') throw new LauncherError('allowed-root-missing', location + ' does not exist' + selectDirectory);
      if (error.code === 'ENOTDIR') throw new LauncherError('allowed-root-not-directory', location + ' is not a directory' + selectDirectory);
      throw new LauncherError('allowed-root-unreadable', 'Cannot access ' + location + '. Check directory permissions');
    }
    if (!info.isDirectory()) throw new LauncherError('allowed-root-not-directory', location + ' is not a directory' + selectDirectory);
    if (workspace && !path.relative(root, workspace) && path.relative(canonical, root)) {
      throw new LauncherError('configuration-invalid', 'The default workspace is redirected');
    }
    canonicalRoots.push(canonical);
  }
  return canonicalRoots;
}

export function defaultWorkspace(dataRoot) {
  return process.platform === 'darwin' && dataRoot === userDataRoot()
    ? path.join(homedir(), 'workspace') : path.join(dataRoot, 'workspace');
}

export async function startupSnapshot(instance, deployment, { prepareWorkspace = false } = {}) {
  const config = await loadInstanceConfig(instance);
  const workspace = defaultWorkspace(instance.dataRoot);
  if (!config.allowedRoots) {
    if (prepareWorkspace) await mkdir(workspace, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    config.allowedRoots = [workspace];
  }
  config.allowedRoots = await resolveAllowedRoots(config.allowedRoots, workspace);
  const executable = await resolveLauncherCodex(instance, config.codexExecutable);
  config.codexExecutable = executable;
  const nativeHash = await executableDigest(executable).catch(() => {
    throw new LauncherError('native-codex-unverified', 'Check the selected native Codex executable and its permissions');
  });
  return { config, nativeHash, build: deployment.build.sha256,
    instanceId: instance.instanceId };
}

async function editTarget(instance) {
  if (!await checkConfigFile(instance.configPath)) {
    const config = JSON.parse(await readFile(template, 'utf8'));
    if (!windows) {
      config.allowedRoots = [path.join(homedir(), 'workspace')];
      config.tempArtifactsDir = path.join(instance.dataRoot, 'temp-artifacts');
    }
    let file;
    try {
      if (instance.isDefault) {
        if (process.platform === 'darwin') await stateDirectory(instance.dataRoot, instance.dataRoot, true);
        else await mkdir(instance.dataRoot, { recursive: true, mode: 0o700 });
      }
      file = await open(instance.configPath, 'wx', 0o600);
      await file.writeFile(JSON.stringify(config, null, 2) + '\n');
      process.stderr.write('Created an advanced template. Replace allowedRoots with existing absolute directories. Threads can use a listed root or a directory that resolves inside it. danger-full-access grants the current user’s file and network permissions.\n');
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      await file?.close();
    }
  }
  if (!await checkConfigFile(instance.configPath) ||
      path.relative(await realpath(instance.configPath), instance.configPath)) throw new LauncherError('configuration-invalid');
  return instance.configPath;
}

export async function editConfig(instance, platform) {
  const editor = await platform.findEditor();
  const file = await editTarget(instance);
  await platform.openEditor(editor, file);
}

export async function findOnPath(name) {
  for (const folder of (process.env.PATH ?? '').split(path.delimiter).filter(p => path.isAbsolute(p))) {
    const file = await realpath(path.join(folder, name)).catch(() => null);
    if (file && await access(file, constants.X_OK).then(() => true, () => false) &&
      (await stat(file)).isFile()) return file;
  }
  return null;
}
