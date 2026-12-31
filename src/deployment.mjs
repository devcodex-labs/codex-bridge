import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pkg from '../package.json' with { type: 'json' };

export const bridgeVersion = pkg.version;
export const stableVersion = value => typeof value === 'string' && value.length <= 90 &&
  /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/u.test(value) && value.trim() === value;
export const launcherPlatforms = Object.freeze(['win32', 'linux', 'darwin']);
export const launcherArchitectures = Object.freeze(['x64', 'arm64']);
const launcherNodeMinimum = '22.13.0';

export function checkLauncherDeclaration(manifest) {
  for (const [field, expected] of [['os', launcherPlatforms], ['cpu', launcherArchitectures]]) {
    const declared = manifest[field];
    if (!Array.isArray(declared) || declared.length !== expected.length || !expected.every(value => declared.includes(value))) {
      throw new Error('Launcher package ' + field + ' must declare ' + expected.join(', '));
    }
  }
  if (manifest.engines?.node !== '>=' + launcherNodeMinimum) {
    throw new Error('Launcher package engines.node must be >=' + launcherNodeMinimum);
  }
}

const root = fileURLToPath(new URL('..', import.meta.url));
const approvalHelperFile = 'scripts/local-approval.ps1';
const ubuntuTestPageHtml = 'poc/ubuntu-test-page/card.html';
const ubuntuTestPageFiles = [ubuntuTestPageHtml, 'poc/ubuntu-test-page/browser.mjs',
  'poc/ubuntu-test-page/docs-browser.mjs', 'poc/ubuntu-test-page/sample.mjs'];
const ubuntuLiveTestPage = 'poc/ubuntu-test-live/mcp-page.mjs';
const ubuntuOwnerNativeFiles = [
  'poc/ubuntu-test-live/owner-native-tools.mjs', 'poc/ubuntu-test-live/owner-native-channel.mjs'
];
const files = [
  'package.json', 'package-lock.json', 'config.example.json', 'scripts/cli.mjs', 'scripts/chrome-doctor.mjs', approvalHelperFile,
  'scripts/managed-chrome.mjs', 'scripts/managed-chrome.ps1', 'scripts/managed-tabs.mjs',
  'scripts/page-disclosure.mjs', 'scripts/page-request.mjs', 'src/page-channel.mjs', 'src/page.html',
  'src/launcher/commands.mjs',
  'src/launcher/config-schema.mjs',
  'src/launcher/config.mjs',
  'src/launcher/credentials.mjs',
  'src/launcher/installation.mjs',
  'src/launcher/native.mjs',
  'src/launcher/platform/common.mjs',
  'src/launcher/platform/darwin.mjs',
  'src/launcher/platform/index.mjs',
  'src/launcher/platform/linux.mjs',
  'src/launcher/platform/posix.mjs',
  'src/launcher/platform/windows-job.ps1',
  'src/launcher/platform/windows-worker.ps1',
  'src/launcher/platform/windows.mjs',
  'src/launcher/platform/windows.ps1',
  'src/launcher/runtime.mjs',
  'src/launcher/state.mjs',
  'src/launcher/supervisor.mjs',
  'src/launcher/update.mjs',
  'src/launcher/validation.mjs',
  'src/app-server.mjs', 'src/approval.html', 'src/approvals.mjs', 'src/boundary.mjs',
  'src/bridge.mjs', 'src/browser-approval.mjs', 'src/browser-takeover.mjs', 'src/codex-executable.mjs', 'src/collaboration-rules.mjs', 'src/deployment.mjs',
  'src/device-routing.mjs', 'src/diagnostics.mjs', 'src/elicitation.mjs', 'src/index.mjs', 'src/mcp.mjs',
  'src/messages.mjs', 'src/native-controller.mjs', 'src/progress.html', 'src/progress.mjs', 'src/protocol.mjs',
  'src/thread-admissions.html', 'src/thread-resources.mjs',
  'src/task-handoff.mjs', 'src/task-plan.mjs', 'src/task-registry.mjs', 'src/user-input.mjs'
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
    const observed = [...snapshot.keys()];
    const tree = await git('ls-tree', '-r', commit, '--', ...observed);
    const blobs = new Map(tree.split(/\r?\n/).map(line => {
      const [, id, file] = /^100(?:644|755) blob ([0-9a-f]+)\t(.+)$/.exec(line) ?? [];
      return [file, id];
    }));
    if (!['src/index.mjs', 'scripts/cli.mjs', 'package.json'].every(file => blobs.get(file)) ||
        JSON.parse(await git('show', commit + ':package.json')).name !== pkg.name) return null;
    const algorithm = commit.length === 40 ? 'sha1' : 'sha256';
    const verifiedBytes = file => {
      const data = snapshot.get(file);
      const expected = blobs.get(file);
      if (!data) return;
      if (blobId(data, algorithm) === expected) return data;
      const normalized = Buffer.from(data.toString('utf8').replaceAll('\r\n', '\n'));
      if (blobId(normalized, algorithm) === expected) return normalized;
    };
    const differs = observed.some(file => !verifiedBytes(file));
    const staged = await git('diff', '--cached', '--name-only', commit, '--', ...observed);
    if (await git('rev-parse', '--verify', 'HEAD^{commit}') !== commit) return null;
    return { commit, dirty: differs || !!staged, approvalHelper: verifiedBytes(approvalHelperFile)?.toString('base64') };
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
export const packageManifestName = 'package-integrity.json';
export const packageFiles = Object.freeze([...new Set(['package.json', 'README.md', 'LICENSE',
  ...pkg.files.filter(file => file !== packageManifestName)])].sort());

export async function createPackageManifest(directory, sourceBase) {
  directory = await realpath(directory);
  const entries = await Promise.all(packageFiles.map(async file => [file, sha256(await readSnapshotFile(directory, file))]));
  return { format: 1, name: pkg.name, version: bridgeVersion, sourceBase, files: Object.fromEntries(entries) };
}

// The release lock describes the required, platform-independent bundle produced by npm ci.
const dependencyPath = /^(?:node_modules\/(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*\/)*node_modules\/((?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*)$/;

async function bundledPaths(directory, packages) {
  const pending = [
    [path.join(directory, 'src'), 'files'],
    [path.join(directory, 'scripts'), 'files'],
    [path.join(directory, 'node_modules'), 'modules']
  ];
  try {
    while (pending.length) {
      const [folder, kind] = pending.pop();
      if (path.relative(folder, await realpath(folder))) return 'unknown';
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        // npm also writes shim and lock metadata that is not a package.
        if (kind === 'modules' && (entry.name === '.bin' || entry.name === '.package-lock.json')) continue;
        if (entry.isSymbolicLink()) return 'unknown';
        if (entry.isFile()) continue;
        if (!entry.isDirectory()) return 'unknown';
        const child = path.join(folder, entry.name);
        if (kind === 'files') {
          const name = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
          // Importers can be below dist/ or any other package subdirectory.
          pending.push([child, name === 'node_modules' ? 'modules' : 'files']);
        } else if (kind === 'modules' && /^@[a-z0-9._-]+$/.test(entry.name)) {
          pending.push([child, 'scope']);
        } else {
          if (!packages.has(child)) return 'mismatch';
          pending.push([child, 'files']);
        }
      }
    }
    return 'match';
  } catch {
    return 'unknown';
  }
}

async function packagedDependencies(directory, lockFile) {
  try {
    const lock = JSON.parse(lockFile);
    const declared = lock.packages?.[''];
    if (lock.name !== pkg.name || lock.version !== bridgeVersion || lock.lockfileVersion !== 3 ||
        declared?.name !== pkg.name || declared.version !== bridgeVersion ||
        JSON.stringify(declared.dependencies) !== JSON.stringify(pkg.dependencies) ||
        JSON.stringify(declared.bin) !== JSON.stringify(pkg.bin) ||
        JSON.stringify(declared.bundleDependencies) !== JSON.stringify(pkg.bundleDependencies) ||
        JSON.stringify(pkg.bundleDependencies) !== JSON.stringify(Object.keys(pkg.dependencies))) return { state: 'mismatch' };

    const packages = new Map();
    const versions = [];
    for (const [file, entry] of Object.entries(lock.packages)) {
      if (!file) continue;
      const name = dependencyPath.exec(file)?.[1];
      // A conditional or linked install needs its own verified release layout.
      if (!name || !entry?.version || entry.link || entry.dev || entry.optional || entry.devOptional ||
          entry.os || entry.cpu || entry.libc || entry.optionalDependencies) return { state: 'unknown' };
      const location = path.join(directory, file);
      const metadata = JSON.parse(await readSnapshotFile(location, 'package.json'));
      if (metadata.name !== name || metadata.version !== entry.version) return { state: 'mismatch' };
      if (Object.hasOwn(declared.dependencies, name) && file === 'node_modules/' + name &&
          entry.version !== declared.dependencies[name]) return { state: 'mismatch' };
      packages.set(location, entry);
      versions.push([file, metadata.version]);
    }

    const layout = await bundledPaths(directory, packages);
    if (layout !== 'match') return { state: layout };

    const locations = new Map();
    const exists = async file => {
      if (!locations.has(file)) locations.set(file, lstat(file).then(() => true, error => {
        if (error.code === 'ENOENT') return false;
        throw error;
      }));
      return locations.get(file);
    };
    for (const [location, entry] of [[path.join(directory, 'src'), declared], ...packages]) {
      const from = createRequire(path.join(location, 'package.json'));
      for (const name of new Set([...Object.keys(entry.dependencies ?? {}), ...Object.keys(entry.peerDependencies ?? {})])) {
        if (!dependencyPath.test('node_modules/' + name)) return { state: 'unknown' };
        const search = from.resolve.paths(name);
        if (!search) return { state: 'unknown' };
        const candidates = search.map(base => path.join(base, name));
        const expected = candidates.find(candidate => packages.has(candidate));
        const optionalPeer = !Object.hasOwn(entry.dependencies ?? {}, name) && entry.peerDependenciesMeta?.[name]?.optional === true;
        if (!expected && !optionalPeer) return { state: 'mismatch' };

        // Reject a nearer, untracked package even if the expected copy still exists.
        let actual;
        for (const candidate of candidates) {
          if (await exists(candidate)) {
            actual = candidate;
            break;
          }
        }
        if (actual !== expected) return { state: 'mismatch' };

        if (expected) {
          const specifier = name === '@modelcontextprotocol/sdk' ? name + '/server/mcp.js' : name;
          try {
            const relative = path.relative(expected, await realpath(from.resolve(specifier)));
            if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
              return { state: 'mismatch' };
            }
          } catch (error) {
            // A package that only exports subpaths or ESM conditions still uses
            // the package location checked above.
            if (specifier !== name || error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
          }
        }
      }
    }
    return { state: 'match', versions };
  } catch (error) {
    return { state: error.code === 'ENOENT' || error.code === 'MODULE_NOT_FOUND' ? 'mismatch' : 'unknown' };
  }
}

async function readPackage(directory) {
  const snapshot = new Map(await Promise.all(packageFiles.map(async file =>
    [file, await readSnapshotFile(directory, file).catch(() => null)])));
  const manifestBytes = await readSnapshotFile(directory, packageManifestName).catch(() => null);
  let manifest;
  try { if (manifestBytes) manifest = JSON.parse(manifestBytes); } catch { /* Malformed manifest. */ }
  const shape = manifest?.format === 1 && typeof manifest.sourceBase === 'string' &&
    /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(manifest.sourceBase) &&
    manifest.files && JSON.stringify(Object.keys(manifest.files).sort()) === JSON.stringify(packageFiles) &&
    Object.values(manifest.files).every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
  const observed = [...snapshot].map(([file, bytes]) => [file, bytes && sha256(bytes)]);
  const deps = await packagedDependencies(directory, snapshot.get('npm-shrinkwrap.json'));
  let packageMatches = false;
  try { packageMatches = JSON.stringify(JSON.parse(snapshot.get('package.json'))) === JSON.stringify(pkg); } catch { /* Invalid package metadata. */ }
  const filesMatch = shape && packageMatches && manifest.name === pkg.name && manifest.version === bridgeVersion &&
    observed.every(([file, hash]) => hash === manifest.files[file]);
  const state = !shape ? 'unknown' : !filesMatch || deps.state === 'mismatch' ? 'mismatch'
    : deps.state === 'match' ? 'package-match' : 'unknown';
  const sha = sha256(JSON.stringify([observed, manifestBytes && sha256(manifestBytes), deps.versions]));
  return { build: Object.freeze({ state, mode: 'package', source: 'unverified', commit: null,
    sourceBase: shape ? manifest.sourceBase : null, sha256: sha, dependencies: deps.state,
    packageFiles: !shape ? 'unknown' : filesMatch ? 'match' : 'mismatch' }),
  approvalHtml: snapshot.get('src/approval.html')?.toString('utf8'),
  pageHtml: snapshot.get('src/page.html')?.toString('utf8'),
  progressHtml: snapshot.get('src/progress.html')?.toString('utf8'),
  admissionsHtml: snapshot.get('src/thread-admissions.html')?.toString('utf8'),
  approvalHelper: state === 'package-match' ? snapshot.get(approvalHelperFile)?.toString('base64') : undefined };
}

export async function readDeployment(directory = root, { installed = false,
  testPageMode = process.env.CODEX_BRIDGE_UBUNTU_TEST_PAGE,
  ownerNative = process.env.CODEX_BRIDGE_UBUNTU_TEST_OWNER_NATIVE === '1' } = {}) {
  directory = await realpath(directory);
  if (installed) return readPackage(directory);
  const snapshot = new Map(await Promise.all(files.map(async file =>
    [file, await readSnapshotFile(directory, file).catch(() => null)])));
  // Only the explicitly selected source prototype participates in the snapshot.
  const testFiles = [
    ...(['1', 'docs'].includes(testPageMode) ? ubuntuTestPageFiles : testPageMode === 'live-docs' ? [ubuntuLiveTestPage] : []),
    ...(ownerNative && process.platform === 'linux' ? ubuntuOwnerNativeFiles : [])
  ];
  for (const [file, bytes] of await Promise.all(testFiles.map(async file =>
    [file, await readSnapshotFile(directory, file).catch(() => null)]))) {
    if (bytes) snapshot.set(file, bytes);
  }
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
    pageHtml: snapshot.get('src/page.html')?.toString('utf8'),
    ubuntuTestPageHtml: ubuntuTestPageFiles.every(file => snapshot.has(file)) ? snapshot.get(ubuntuTestPageHtml).toString('utf8') : undefined,
    ubuntuLiveTestPageAvailable: snapshot.has(ubuntuLiveTestPage),
    ubuntuOwnerNativeAvailable: ubuntuOwnerNativeFiles.every(file => snapshot.has(file)),
    progressHtml: snapshot.get('src/progress.html')?.toString('utf8'),
    admissionsHtml: snapshot.get('src/thread-admissions.html')?.toString('utf8'),
    approvalHelper: git?.approvalHelper };
}

export async function requireDeployment(testPageMode, ownerNative) {
  // npm installs and copied directories cannot use an enclosing repository's identity.
  const entry = await realpath(root);
  const source = await readDeployment(entry, { testPageMode, ownerNative });
  if (source.build.commit && ['clean', 'dirty'].includes(source.build.state)) {
    // Check package markers even when an installation is inside a Git checkout.
    const packaged = await Promise.all([packageManifestName, 'npm-shrinkwrap.json'].map(file =>
      lstat(path.join(entry, file)).then(() => true, error => {
        if (error.code === 'ENOENT') return false;
        throw error;
      })));
    if (!packaged.some(Boolean) && !entry.split(path.sep).some(part => part.toLowerCase() === 'node_modules')) {
      return { ...source, installed: false };
    }
  }
  const installed = await readDeployment(entry, { installed: true });
  if (installed.build.state !== 'package-match') throw new Error('deployment-integrity-unverified');
  return { ...installed, installed: true };
}
