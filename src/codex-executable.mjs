import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { access, open, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { filteredEnvironment } from './app-server.mjs';

const windows = process.platform === 'win32';
const linux = process.platform === 'linux';
const darwin = process.platform === 'darwin';
const executableName = windows ? 'codex.exe' : 'codex';

async function isFile(file) {
  const info = await stat(file).catch(() => null);
  return info?.isFile() === true;
}

// Accept a thin 64-bit executable or a verified matching slice of a universal binary.
export async function isMachExecutable(file, arch) {
  const cpu = { x64: 0x01000007, arm64: 0x0100000c }[arch];
  if (!cpu) return false;
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const header = Buffer.alloc(32);
    const read = async (offset, length) => (await handle.read(header, 0, length, offset)).bytesRead === length;
    const thin = () => header.readUInt32LE(0) === 0xfeedfacf &&
      header.readUInt32LE(4) === cpu && header.readUInt32LE(12) === 2;
    if (!await read(0, 32)) return false;
    if (thin()) return true;
    const magic = header.readUInt32BE(0);
    const fat64 = magic === 0xcafebabf;
    if (magic !== 0xcafebabe && !fat64) return false;
    const count = header.readUInt32BE(4);
    if (count < 1 || count > 64) return false;
    const stride = fat64 ? 32 : 20;
    const tableEnd = 8 + count * stride;
    for (let index = 0; index < count; index++) {
      if (!await read(8 + index * stride, stride)) return false;
      if (header.readUInt32BE(0) !== cpu) continue;
      const offset = fat64 ? header.readBigUInt64BE(8) : BigInt(header.readUInt32BE(8));
      const length = fat64 ? header.readBigUInt64BE(16) : BigInt(header.readUInt32BE(12));
      if (offset < BigInt(tableEnd) || length < 32n || offset + length > BigInt(size)) return false;
      if (await read(Number(offset), 32) && thin()) return true;
    }
    return false;
  } finally { await handle.close(); }
}

async function nativeFile(candidate) {
  try {
    const file = await realpath(candidate);
    if (windows && path.extname(file).toLowerCase() !== '.exe') return null;
    const info = await stat(file);
    if (!info.isFile() || ((linux || darwin) && (info.mode & 0o022))) return null;
    await access(file, constants.X_OK);
    if (linux) {
      const handle = await open(file, 'r');
      try {
        const magic = Buffer.alloc(20);
        const { bytesRead } = await handle.read(magic, 0, magic.length, 0);
        const machine = { x64: 62, arm64: 183 }[process.arch];
        if (bytesRead !== magic.length || magic.readUInt32BE(0) !== 0x7f454c46 ||
            magic[4] !== 2 || magic[5] !== 1 || magic.readUInt16LE(18) !== machine) return null;
      } finally { await handle.close(); }
    }
    if (darwin && !await isMachExecutable(file, process.arch)) return null;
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

function isWithin(directory, file) {
  const relative = path.relative(directory, file);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function posixPackageBinary(root, target) {
  const binary = await nativeFile(path.join(root, 'vendor', target, 'bin', executableName));
  return binary && isWithin(await realpath(root), binary) ? binary : null;
}

async function posixNpmBinary(candidate) {
  const targets = darwin ? { x64: 'x86_64-apple-darwin', arm64: 'aarch64-apple-darwin' }
    : { x64: 'x86_64-unknown-linux-musl', arm64: 'aarch64-unknown-linux-musl' };
  const target = targets[process.arch];
  if (!target) return null;
  const shim = await realpath(candidate).catch(() => null);
  if (!shim || !shim.endsWith('/@openai/codex/bin/codex.js')) return null;
  const packageRoot = path.dirname(path.dirname(shim));
  const metadata = async root => JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const pkg = await metadata(packageRoot);
  if (pkg.name !== '@openai/codex' || !/^(?:\.\/)?bin\/codex\.js$/.test(
    typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.codex ?? '')) throw new Error('Could not verify the official Codex npm shim');
  const name = 'codex-' + process.platform + '-' + process.arch;
  const platformRoots = [path.join(packageRoot, 'node_modules', '@openai', name), path.join(path.dirname(packageRoot), name)];
  for (const root of platformRoots) {
    if (!await isFile(path.join(root, 'package.json'))) continue;
    const selected = await metadata(root);
    if (!['@openai/codex', '@openai/' + name].includes(selected.name)) throw new Error('Could not verify the Codex npm platform package');
    const file = await posixPackageBinary(root, target);
    if (file) return file;
    throw new Error('Could not find the native executable in the Codex npm platform package');
  }
  const bundled = await posixPackageBinary(packageRoot, target);
  if (bundled) return bundled;
  throw new Error('Could not find the Codex npm platform package for this architecture');
}

async function linuxVoltaBinary(candidate, shim) {
  const bin = path.dirname(shim);
  if (path.basename(candidate) !== 'codex' || path.basename(bin) !== 'bin' ||
      await realpath(path.dirname(candidate)) !== bin) return null;
  const volta = path.join(bin, 'volta');
  if (await nativeFile(volta) !== volta) return null;
  const home = path.dirname(bin);
  // Ask the owning Volta installation for the actual binary. Never pin or spawn the generic shim.
  const { stdout } = await exec(volta, ['which', 'codex'], {
    cwd: home, env: { ...filteredEnvironment(), VOLTA_HOME: home }, timeout: 10000, maxBuffer: 65536, encoding: 'utf8'
  });
  const selected = stdout.trim();
  if (!path.isAbsolute(selected) || /[\u0000-\u001f\u007f]/u.test(selected)) return null;
  const file = await realpath(selected);
  const tools = path.join(home, 'tools');
  if (!isWithin(tools, file) || path.basename(file) === 'volta-shim') return null;
  const binary = await nativeFile(file) ?? await posixNpmBinary(file);
  return binary && isWithin(tools, binary) ? binary : null;
}

async function resolveCandidate(candidate) {
  const binary = await nativeFile(candidate);
  if (linux || darwin) {
    try {
      const file = !binary ? await posixNpmBinary(candidate) : linux && path.basename(binary) === 'volta-shim'
        ? await linuxVoltaBinary(candidate, binary) : binary;
      if (!file) return null;
      await executableVersion(file, { env: filteredEnvironment() });
      return file;
    } catch {
      // A malformed installation or a failed version probe invalidates only this candidate.
      return null;
    }
  }
  if (binary) return binary;
  if (windows && /\.(?:cmd|ps1)$/i.test(candidate) && /^codex\./i.test(path.basename(candidate)) && await isFile(candidate)) {
    return windowsNpmBinary(path.dirname(candidate));
  }
  return null;
}

class CodexResolutionError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export async function resolveCodexExecutable(configured) {
  if (configured !== undefined) {
    const file = typeof configured === 'string' && path.isAbsolute(configured) ? await resolveCandidate(configured) : null;
    if (!file) throw new CodexResolutionError('native-codex-path-invalid', 'The configured Codex path must resolve to the native executable');
    return file;
  }
  const entries = (process.env.PATH ?? '').split(path.delimiter)
    .map(entry => entry.replace(/^"(.*)"$/, '$1'))
    .filter(entry => path.isAbsolute(entry));
  if (darwin) entries.push(process.arch === 'arm64' ? '/opt/homebrew/bin' : '/usr/local/bin');
  for (const directory of new Set(entries)) {
    const native = await resolveCandidate(path.join(directory, executableName));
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
  throw new CodexResolutionError('native-codex-not-found', 'Could not find the native Codex CLI. Install Codex or add its installation to PATH');
}

const exec = promisify(execFile);
export class NativeIdentityError extends Error {
  constructor(reason) {
    super(reason === 'native-identity-mismatch'
      ? 'Native executable changed since schema generation. Arrange a manual Bridge restart with the intended Codex installation.'
      : 'Native executable identity could not be verified. Check the Codex installation before restarting Bridge.');
    this.reason = reason;
  }
}

export async function executableDigest(file, signal) {
  let handle;
  try {
    signal?.throwIfAborted();
    if (path.relative(file, await realpath(file))) throw new NativeIdentityError('native-identity-mismatch');
    handle = await open(file, 'r');
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size < 1n || before.size > 1024n * 1024n * 1024n) throw new Error();
    const deadline = AbortSignal.timeout(15000);
    const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const hash = createHash('sha256');
    let bytes = 0n;
    for await (const chunk of handle.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024, end: Number(before.size), signal: bounded })) {
      bytes += BigInt(chunk.length);
      hash.update(chunk);
    }
    const openFile = await handle.stat({ bigint: true });
    // Older Node versions on Windows can report dev=0 for a path stat of the same file.
    const current = await open(file, 'r');
    try {
      const onDisk = await current.stat({ bigint: true });
      const keys = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'];
      if (path.relative(file, await realpath(file)) || bytes !== before.size ||
          keys.some(key => before[key] !== openFile[key] || before[key] !== onDisk[key])) {
        throw new NativeIdentityError('native-identity-mismatch');
      }
    } finally {
      await current.close();
    }
    return hash.digest('hex');
  } catch (error) {
    if (error instanceof NativeIdentityError) throw error;
    throw new NativeIdentityError('native-identity-unavailable');
  } finally {
    await handle?.close();
  }
}

export async function executableVersion(file, { cwd, env, signal }) {
  try {
    const { stdout } = await exec(file, ['--version'], { cwd, env, signal, encoding: 'utf8',
      timeout: 10000, maxBuffer: 65536, windowsHide: true });
    const version = stdout.trim();
    if (version.length <= 128 && /^codex(?:-cli)? [\w.+-]+$/.test(version)) return version;
  } catch { /* Local tool and OS errors can include paths or private environment details. */ }
  throw new NativeIdentityError('native-identity-unavailable');
}

export async function pinNativeExecutable(file, options) {
  const sha256 = await executableDigest(file, options.signal);
  const version = await executableVersion(file, options);
  await verifyNativeExecutable(file, { sha256 }, options);
  return Object.freeze({ sha256, version });
}

export async function verifyNativeExecutable(file, pinned, options, probeVersion = false) {
  if (await executableDigest(file, options.signal) !== pinned.sha256 ||
      (probeVersion && await executableVersion(file, options) !== pinned.version)) {
    throw new NativeIdentityError('native-identity-mismatch');
  }
}
