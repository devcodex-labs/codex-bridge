import { randomUUID } from 'node:crypto';
import { chmod, lstat, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { filteredEnvironment } from '../app-server.mjs';
import { executableDigest, executableVersion, resolveCodexExecutable } from '../codex-executable.mjs';
import { LauncherError } from './config.mjs';
import { downloadReleaseAsset } from './runtime.mjs';
import { stateDirectory } from './state.mjs';

export const linuxCodexVersion = '0.172.0';
// GitHub release asset SHA-256 and SHA-256 of its single executable member.
const releases = {
  x64: ['x86_64', 'a2342a8f7f68f088be30620ccfe9cb84162c93a6b56177855961cda3ed6be392',
    'ad83b94c093f0cdd8176a6bc8005a461bdf23a759863e157d40f562b8a9d664d'],
  arm64: ['aarch64', '0b99526c185a4425fe96a2214fb7b6a6a7f7c1471883b7afbebe97e15e83e79e',
    '28c24ad7fb3bf29c95cd66a12e72d2219f06170efefae8b02002ceb50e2866b9']
};

function codexSpec(root) {
  const release = process.platform === 'linux' && releases[process.arch];
  if (!release) return null;
  const [target, archiveHash, binaryHash] = release;
  const member = 'codex-' + target + '-unknown-linux-musl';
  const directory = path.join(root, 'codex', linuxCodexVersion, 'linux-' + process.arch);
  const url = 'https://github.com/openai/codex/releases/download/rust-v' + linuxCodexVersion + '/' + member + '.tar.gz';
  return { directory, executable: path.join(directory, 'codex'), member, url, archiveHash, binaryHash };
}

const integrityError = () => new LauncherError('native-codex-integrity-mismatch', 'Check the Bridge Codex cache or select a verified executable with codexExecutable');

async function verifyCodex(binary, sha256, signal) {
  const info = await lstat(binary).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw integrityError();
  });
  if (!info) return false;
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700 ||
      await executableDigest(binary, signal).catch(() => null) !== sha256) throw integrityError();
  return true;
}

export async function resolveLauncherCodex(instance, configured) {
  try {
    return await resolveCodexExecutable(configured);
  } catch (error) {
    if (configured !== undefined) throw new LauncherError('native-codex-path-invalid',
      'Set codexExecutable to an absolute path to a working native Codex CLI');
    if (error.code !== 'native-codex-not-found') throw new LauncherError('native-codex-invalid',
      'Repair the local Codex installation or select its native executable with codexExecutable');
  }
  const spec = codexSpec(instance.dataRoot);
  if (spec && await stateDirectory(spec.directory, instance.dataRoot) && await verifyCodex(spec.executable, spec.binaryHash)) {
    return spec.executable;
  }
  const guidance = spec ? 'Run start in a terminal to install the Linux Codex CLI, or set codexExecutable' :
    'Install the native Codex CLI and add it to PATH, or set codexExecutable. Run codex login if needed';
  throw new LauncherError('native-codex-not-found', guidance);
}

export async function installLauncherCodex(instance, platform) {
  const spec = codexSpec(instance.dataRoot);
  if (!spec) throw new LauncherError('native-codex-platform-unsupported');
  await platform.dependencies();
  await stateDirectory(spec.directory, instance.dataRoot, true);
  const release = await platform.lock(path.join(spec.directory, 'cache.lock'), 180000);
  const cancel = new AbortController();
  const stop = () => cancel.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const temporary = path.join(spec.directory, '.download-' + randomUUID());
  const archive = temporary + '.tar.gz';
  const binary = temporary + '.binary';
  try {
    if (await verifyCodex(spec.executable, spec.binaryHash, cancel.signal)) return spec.executable;
    await downloadReleaseAsset(spec.url, archive, { sha256: spec.archiveHash, maxBytes: 160 * 1024 * 1024,
      component: 'native-codex', signal: cancel.signal });
    await platform.extractCodex(archive, spec.member, binary, 512 * 1024 * 1024, cancel.signal).catch(error => {
      if (error.code === 'platform-dependency-missing') throw error;
      throw integrityError();
    });
    await chmod(binary, 0o700);
    if (!await verifyCodex(binary, spec.binaryHash, cancel.signal)) throw integrityError();
    await resolveCodexExecutable(binary);
    const version = await executableVersion(binary, { cwd: spec.directory, env: filteredEnvironment(), signal: cancel.signal });
    if (version !== 'codex-cli ' + linuxCodexVersion) throw integrityError();
    cancel.signal.throwIfAborted();
    await rename(binary, spec.executable);
    return spec.executable;
  } catch (error) {
    if (cancel.signal.aborted) throw new LauncherError('native-codex-install-cancelled');
    if (error instanceof LauncherError) throw error;
    throw new LauncherError('native-codex-install-failed', 'Check the Bridge data directory and retry');
  } finally {
    try {
      for (const file of [archive, binary]) await unlink(file).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    } finally {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
      await release();
    }
  }
}
