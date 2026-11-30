import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

const windows = process.platform === 'win32';
const executableName = windows ? 'codex.exe' : 'codex';

async function isFile(file) {
  const info = await stat(file).catch(() => null);
  return info?.isFile() === true;
}

async function nativeFile(candidate) {
  try {
    const file = await realpath(candidate);
    if (windows && path.extname(file).toLowerCase() !== '.exe') return null;
    if (!await isFile(file)) return null;
    await access(file, constants.X_OK);
    return file;
  } catch {
    return null;
  }
}

async function windowsNpmBinary(prefix) {
  const target = { x64: 'x86_64-pc-windows-msvc', arm64: 'aarch64-pc-windows-msvc' }[process.arch];
  if (!target) return null;
  const scope = path.join(prefix, 'node_modules', '@openai');
  const packageRoot = path.join(scope, 'codex');
  if (!await isFile(path.join(packageRoot, 'bin', 'codex.js'))) return null;
  const platformPackage = 'codex-win32-' + process.arch;
  const roots = [path.join(packageRoot, 'node_modules', '@openai', platformPackage), path.join(scope, platformPackage), packageRoot];
  for (const root of roots) {
    const binary = await nativeFile(path.join(root, 'vendor', target, 'bin', executableName));
    if (binary) return binary;
  }
  return null;
}

export async function resolveCodexExecutable(configured) {
  if (configured !== undefined) {
    const file = await nativeFile(configured);
    if (!file) throw new Error('The configured Codex path must resolve to the native executable');
    return file;
  }
  const entries = (process.env.PATH ?? '').split(path.delimiter)
    .map(entry => entry.replace(/^"(.*)"$/, '$1'))
    .filter(entry => path.isAbsolute(entry));
  for (const directory of new Set(entries)) {
    const native = await nativeFile(path.join(directory, executableName));
    if (native) return native;
    if (windows && (await isFile(path.join(directory, 'codex.cmd')) || await isFile(path.join(directory, 'codex.ps1')))) {
      const npm = await windowsNpmBinary(directory);
      if (npm) return npm;
    }
  }
  if (windows && process.env.APPDATA && path.isAbsolute(process.env.APPDATA)) {
    const npm = await windowsNpmBinary(path.join(process.env.APPDATA, 'npm'));
    if (npm) return npm;
  }
  throw new Error('Could not find the native Codex CLI. Install Codex or add its installation to PATH');
}
