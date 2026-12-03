import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pkg from '../package.json' with { type: 'json' };

export const bridgeVersion = pkg.version;
const root = fileURLToPath(new URL('..', import.meta.url));
const files = [
  'package.json', 'package-lock.json', 'scripts/start.mjs', 'scripts/start-windows.ps1', 'scripts/chrome-doctor.mjs',
  'src/app-server.mjs', 'src/approval.html', 'src/approvals.mjs', 'src/boundary.mjs',
  'src/bridge.mjs', 'src/browser-approval.mjs', 'src/codex-executable.mjs', 'src/deployment.mjs',
  'src/diagnostics.mjs', 'src/elicitation.mjs', 'src/index.mjs', 'src/mcp.mjs',
  'src/messages.mjs', 'src/native-controller.mjs', 'src/progress.html', 'src/progress.mjs', 'src/protocol.mjs', 'src/user-input.mjs'
];
const sha256 = data => createHash('sha256').update(data).digest('hex');
const exec = promisify(execFile);

async function readSnapshotFile(directory, file) {
  const expected = path.join(directory, file);
  if (path.relative(expected, await realpath(expected))) throw new Error('Deployment file is redirected');
  const handle = await open(expected, 'r');
  try {
    const limit = 1024 * 1024;
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error('Invalid deployment file');
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead !== stat.size) throw new Error('Deployment file changed while reading');
    return data.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

const blobId = (data, algorithm) => createHash(algorithm).update('blob ' + data.length + '\0').update(data).digest('hex');
async function gitState(directory, snapshot) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|systemdrive|comspec|temp|tmp)$/i.test(key)));
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.GIT_OPTIONAL_LOCKS = '0';
  const git = async (...args) => (await exec('git', args, { cwd: directory, env,
    timeout: 4000, maxBuffer: 65536, windowsHide: true })).stdout.trimEnd();
  try {
    if (path.relative(await realpath(directory), await realpath(await git('rev-parse', '--show-toplevel')))) return null;
    const commit = await git('rev-parse', '--verify', 'HEAD^{commit}');
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) return null;
    const tree = await git('ls-tree', '-r', commit, '--', ...files);
    const blobs = new Map(tree.split(/\r?\n/).map(line => {
      const [, id, file] = /^100(?:644|755) blob ([0-9a-f]+)\t(.+)$/.exec(line) ?? [];
      return [file, id];
    }));
    const algorithm = commit.length === 40 ? 'sha1' : 'sha256';
    const differs = files.some(file => {
      const data = snapshot.get(file);
      const expected = blobs.get(file);
      return !data || (blobId(data, algorithm) !== expected &&
        blobId(Buffer.from(data.toString('utf8').replaceAll('\r\n', '\n')), algorithm) !== expected);
    });
    const staged = await git('diff', '--cached', '--name-only', commit, '--', ...files);
    if (await git('rev-parse', '--verify', 'HEAD^{commit}') !== commit) return null;
    return { commit, dirty: differs || !!staged };
  } catch {
    return null;
  }
}

async function installedDependencies(directory, lockFile) {
  try {
    const lock = JSON.parse(lockFile);
    const nodeModules = await realpath(path.join(directory, 'node_modules'));
    let match = lock.version === bridgeVersion && lock.packages?.['']?.version === bridgeVersion;
    const versions = [];
    for (const [name, declared] of Object.entries(pkg.dependencies)) {
      const prefix = 'node_modules/' + name;
      const metadata = JSON.parse(await readSnapshotFile(nodeModules, name + '/package.json'));
      if (metadata.name !== name || typeof metadata.version !== 'string') return { state: 'unknown' };
      versions.push([name, metadata.version]);
      match &&= lock.packages?.[prefix]?.version === metadata.version && lock.packages?.['']?.dependencies?.[name] === declared;
    }
    return { state: match ? 'match' : 'mismatch', versions };
  } catch {
    return { state: 'unknown' };
  }
}

// The identity covers the observed deployment files, not all code mapped by Node or its dependencies.
export async function readDeployment(directory = root) {
  directory = await realpath(directory);
  const snapshot = new Map(await Promise.all(files.map(async file =>
    [file, await readSnapshotFile(directory, file).catch(() => null)])));
  const deps = await installedDependencies(directory, snapshot.get('package-lock.json'));
  const git = await gitState(directory, snapshot);
  const packageMatches = snapshot.get('package.json') && JSON.stringify(JSON.parse(snapshot.get('package.json'))) === JSON.stringify(pkg);
  const complete = [...snapshot.values()].every(Boolean) && !!deps.versions;
  const sha = sha256(JSON.stringify([
    [...snapshot].map(([name, bytes]) => [name, bytes && sha256(bytes)]), deps.versions
  ]));
  const state = deps.state === 'mismatch' || (complete && !packageMatches) ? 'mismatch'
    : !complete || !git ? 'unknown' : git.dirty ? 'dirty' : 'clean';
  return { build: Object.freeze({ state, commit: git?.commit ?? null, sha256: sha, dependencies: deps.state }),
    approvalHtml: snapshot.get('src/approval.html')?.toString('utf8'),
    progressHtml: snapshot.get('src/progress.html')?.toString('utf8') };
}
