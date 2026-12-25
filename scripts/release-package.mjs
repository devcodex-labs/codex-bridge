import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkLauncherDeclaration, packageFiles } from '../src/deployment.mjs';
import { checkRecoveryWorkflow, releaseRecovery, releaseWaiver, waiverTagMessage } from './release-recovery.mjs';

const repository = 'devcodex-labs/codex-bridge';
const origin = 'https://github.com/' + repository;
const registry = 'https://registry.npmjs.org';
const packageName = '@devcodex/codex-bridge';
const archiveStem = packageName.slice(1).replace('/', '-');
const registryPackage = registry + '/' + packageName.replace('/', '%2f');
const bootstrap = '1.0.1';
const hex = /^[0-9a-f]{40}$/;
const stable = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
export { repository, registry, packageName, registryPackage };

export function githubRequest(resource, token, request = fetch, redirect = 'error') {
  const url = new URL(resource, 'https://api.github.com');
  assert(url.origin === 'https://api.github.com' && !url.username && !url.password && !url.hash,
    'Unexpected GitHub API destination');
  assert(typeof token === 'string' && token.trim() && ['error', 'manual'].includes(redirect),
    'Missing or invalid GitHub request credentials');
  return request(url.href, {
    method: 'GET',
    headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28' },
    redirect, signal: AbortSignal.timeout(20_000)
  });
}

function parts(version) {
  const match = typeof version === 'string' && version.match(stable);
  assert(match && match[0] === version, 'Expected a stable SemVer version');
  return match.slice(1).map(BigInt);
}

function isNewer(version, previous) {
  const before = parts(previous);
  const after = parts(version);
  const first = after.findIndex((value, index) => value !== before[index]);
  return first >= 0 && after[first] > before[first];
}

export function releaseVersion({ ref, repo, event, created, forced, after }, pkg, lock) {
  assert(repo === repository && event === 'push' && created === true && forced === false && hex.test(after),
    'Expected a new, non-forced tag push in the canonical repository');
  assert(typeof ref === 'string' && ref.startsWith('refs/tags/v'), 'Expected a v-prefixed tag');
  const version = ref.slice('refs/tags/v'.length);
  assert(isNewer(version, bootstrap), 'Versions through v1.0.1 are reserved for manual releases');
  checkPackage(pkg, lock, version);
  return version;
}

export function checkPackage(pkg, lock, version) {
  parts(version);
  assert(pkg.name === packageName && pkg.version === version && (pkg.private === undefined || pkg.private === false) &&
    pkg.license === 'MIT' && pkg.repository?.url === 'git+' + origin + '.git' &&
    pkg.publishConfig?.access === 'public' && pkg.publishConfig?.registry === registry + '/',
  'Unexpected package publication metadata');
  checkLauncherDeclaration(pkg);
  const root = lock.packages?.[''];
  assert(lock.name === pkg.name && lock.version === version && lock.lockfileVersion === 3 &&
    root?.name === pkg.name && root.version === version, 'Package and lock versions or names do not match');
  for (const field of ['bin', 'dependencies', 'bundleDependencies', 'engines']) {
    assert.deepEqual(root[field], pkg[field], 'Package and lock differ at ' + field);
  }
}

export function checkRegistry(status, packument, version) {
  assert(status === 200, status === 404 ? 'Manual npm bootstrap must complete first' : 'npm registry check failed: ' + status);
  const registered = packument?.versions?.[bootstrap];
  assert(packument?.name === packageName && registered?.name === packageName && registered.version === bootstrap,
    'Cannot verify the registered bootstrap version');
  assert(!Object.hasOwn(packument.versions, version), 'npm version already exists; inspect the existing release manually');
  assert(isNewer(version, packument['dist-tags']?.latest), 'Release must advance the npm latest version');
}

export async function checkGitHubReleaseGuard(version, token, request = fetch) {
  parts(version);
  const resource = '/repos/' + repository;
  const [release, repoInfo] = await Promise.all([
    githubRequest(resource + '/releases/tags/v' + version, token, request),
    githubRequest(resource, token, request)
  ]);
  assert(release.status === 404,
    'GitHub Release already exists or its absence could not be verified (HTTP ' + release.status + ')');
  assert(repoInfo.ok, 'GitHub repository visibility could not be verified');
  const repo = await repoInfo.json();
  assert(repo.full_name === repository && repo.visibility === 'public', 'Expected the canonical public repository');
}

export async function readReleaseInventory(token, request = fetch) {
  const api = 'https://api.github.com/repos/' + repository;
  const get = async url => {
    const response = await githubRequest(url, token, request);
    assert.equal(response.status, 200, 'Authenticated GitHub release inventory query failed');
    return response;
  };
  const repo = await (await get(api)).json();
  assert(repo?.full_name === repository && Number.isSafeInteger(repo.id) &&
    repo.visibility === 'public', 'Cannot verify the public release repository');
  // The workflow grants this job contents: write. Repository GET does not reliably
  // project collaborator permissions for an installation token.
  const accessResponse = await get('https://api.github.com/installation/repositories?per_page=100');
  const access = await accessResponse.json();
  assert(access?.total_count === 1 && Array.isArray(access.repositories) &&
    access.repositories.length === 1 && access.repositories[0]?.id === repo.id &&
    access.repositories[0]?.full_name === repository && accessResponse.headers.get('link') === null,
  'Cannot verify the repository-scoped GitHub installation credential; npm publish is blocked');
  const seen = new Map();
  for (let page = 1; page <= 100; page++) {
    const response = await get(api + '/releases?per_page=100&page=' + page);
    const releases = await response.json();
    assert(Array.isArray(releases) && releases.length <= 100, 'Invalid GitHub release page');
    for (const release of releases) {
      assert(release && Number.isSafeInteger(release.id) && release.id > 0 && !seen.has(release.id) &&
        typeof release.tag_name === 'string' && release.tag_name.length > 0 &&
        (release.name === null || typeof release.name === 'string') &&
        typeof release.draft === 'boolean' && typeof release.prerelease === 'boolean',
      'Invalid or overlapping GitHub release page');
      seen.set(release.id, { id: release.id, tag_name: release.tag_name, name: release.name,
        draft: release.draft, assetCount: Array.isArray(release.assets) ? release.assets.length : null });
    }
    const link = response.headers.get('link');
    assert(link === null || /^<[^<>]+>; rel="(?:first|prev|next|last)"(?:,\s*<[^<>]+>; rel="(?:first|prev|next|last)")*$/.test(link),
      'Invalid GitHub release pagination header');
    const next = [...(link ?? '').matchAll(/<([^<>]+)>; rel="next"/g)];
    assert(next.length <= 1, 'Ambiguous GitHub release pagination');
    const hasNext = next.length === 1;
    if (hasNext) {
      const url = new URL(next[0][1]);
      assert(url.origin === 'https://api.github.com' && !url.username && !url.password && !url.hash &&
        [new URL(api).pathname + '/releases', '/repositories/' + repo.id + '/releases'].includes(url.pathname) &&
        [...url.searchParams.keys()].sort().join(',') === 'page,per_page' &&
        url.searchParams.get('page') === String(page + 1) && url.searchParams.get('per_page') === '100',
      'Unexpected GitHub release pagination target');
    }
    assert(releases.length > 0 || !hasNext, 'Empty GitHub release page has a next link');
    // Construct the next canonical request ourselves. Never send the credential to a Link URL.
    if (!hasNext && releases.length < 100) {
      return { pages: page, releases: [...seen.values()] };
    }
  }
  throw new Error('GitHub release inventory exceeds pagination budget');
}

export function assertNoReleaseConflict(records, tag, title = 'Codex Bridge ' + tag) {
  assert(!records.some(record => record.tag_name === tag || record.name === tag || record.name === title),
    'Conflicting GitHub release or draft');
}

export async function checkReleaseInventory(version, token, request = fetch) {
  parts(version);
  const { pages, releases } = await readReleaseInventory(token, request);
  assertNoReleaseConflict(releases, 'v' + version);
  return { installationScoped: true, pages, releases: releases.length, drafts: releases.filter(r => r.draft).length };
}

export function inventoryProof(env) {
  const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, GITHUB_REF: ref,
    GITHUB_REPOSITORY: repo, COMMIT: commit, TAG_OBJECT: tagObject, VERSION: version, FREEZE_DIGEST: digest } = env;
  parts(version);
  if (env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
    checkRecoveryWorkflow(env, repository);
    assert(version === releaseRecovery.version && commit === releaseRecovery.commit && tagObject === releaseRecovery.tagObject ||
      version === releaseWaiver.version && commit === releaseWaiver.commit && env.RELEASE_WAIVER === 'true',
      'Unexpected recovery proof scope');
  } else {
    assert(repo === repository && ref === 'refs/tags/v' + version, 'Unexpected release proof scope');
  }
  const fields = [run, attempt, commit, tagObject, digest];
  const formats = [/^[1-9][0-9]*$/, /^[1-9][0-9]*$/, hex, hex, /^[a-f0-9]{64}$/];
  assert(fields.every((field, i) => typeof field === 'string' && field.match(formats[i])?.[0] === field),
    'Incomplete release attempt or artifact scope');
  return [run, attempt, commit, tagObject, version, digest].join(':');
}

async function proveInventory(env) {
  const proof = inventoryProof(env);
  assert(env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted' &&
    env.GITHUB_WORKFLOW_REF === repository + '/.github/workflows/publish.yml@' + env.GITHUB_REF,
  'Expected the canonical GitHub-hosted publishing workflow');
  const expectedCheckout = env.GITHUB_EVENT_NAME === 'workflow_dispatch' ? env.GITHUB_SHA : env.COMMIT;
  assert.equal(run('git', ['rev-parse', 'HEAD'], process.cwd()), expectedCheckout, 'Unexpected inventory checkout');
  const inventory = await checkReleaseInventory(env.VERSION, env.GH_TOKEN);
  console.log(JSON.stringify(inventory));
  await appendFile(env.GITHUB_OUTPUT, 'proof=' + proof + '\n');
}

export function checkPackFiles(pack, version) {
  assert.equal(pack.name, packageName);
  assert.equal(pack.version, version);
  assert.equal(pack.filename, archiveStem + '-' + version + '.tgz');
  assert(Array.isArray(pack.files), 'Missing npm pack file list');
  const files = pack.files.map(file => file.path);
  assert.equal(new Set(files.map(file => file.toLowerCase())).size, files.length, 'Duplicate archive path');
  for (const file of files) {
    assert(!/[:\\\x00-\x1f]/.test(file) &&
      file.split('/').every(part => part && !/[. ]$/.test(part)), 'Unsafe archive path');
    assert(!/(^|\/)(?:\.env(?:\.[^/]+)?|\.git|config(?:\.local)?\.json|tunnel\.local\.json|bridge-token)(?:\/|$)/i.test(file),
      'Private file in archive');
    assert(!/\.(?:exe|dll|node|msi|so|dylib|pem|pfx|key)$/i.test(file), 'Unexpected binary or key in archive');
  }
  const ownFiles = files.filter(file => !file.startsWith('node_modules/')).sort();
  assert.deepEqual(ownFiles, [...packageFiles, 'package-integrity.json'].sort());
}

export function checkInstalledIdentity(identity, commit) {
  assert(hex.test(commit) && identity.sourceBase === commit && identity.state === 'package-match' &&
    identity.dependencies === 'match' && identity.packageFiles === 'match' &&
    identity.source === 'unverified' && identity.commit === null, 'Installed artifact identity did not match');
}

export function checkPackBytes(pack, bytes) {
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  assert(pack.size === bytes.length && pack.integrity === integrity, 'Tarball bytes differ from npm pack metadata');
}

function run(executable, args, cwd, env = process.env) {
  return execFileSync(executable, args, { cwd, env, encoding: 'utf8', timeout: 180_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }).trim();
}

const git = (...args) => run('git', args, process.cwd());

async function checkVersionAvailable(version, token) {
  const [npm] = await Promise.all([
    fetch(registryPackage, { headers: { accept: 'application/vnd.npm.install-v1+json' }, redirect: 'error', signal: AbortSignal.timeout(20_000) }),
    checkGitHubReleaseGuard(version, token)
  ]);
  checkRegistry(npm.status, npm.ok ? await npm.json() : null, version);
}

function checkSource(commit, version) {
  checkPackage(JSON.parse(git('show', commit + ':package.json')), JSON.parse(git('show', commit + ':package-lock.json')), version);
}

function checkDispatchCheckout(env) {
  assert.equal(git('rev-parse', 'HEAD'), env.GITHUB_SHA, 'Unexpected publication workflow checkout');
  assert.equal(git('rev-parse', 'refs/remotes/release/main'), env.GITHUB_SHA, 'Publication main changed after dispatch');
}

async function createWaiverTag(env) {
  checkRecoveryWorkflow(env, repository);
  assert((await readJson(env.GITHUB_EVENT_PATH)).inputs?.tag === 'v' + releaseWaiver.version && env.GITHUB_RUN_ATTEMPT === '1',
    'Expected the initial publication of the pinned v1.2.10 waiver');
  git('fetch', '--no-tags', origin + '.git', 'refs/heads/main:refs/remotes/release/main');
  checkDispatchCheckout(env);
  git('merge-base', '--is-ancestor', releaseWaiver.commit, env.GITHUB_SHA);
  const files = git('diff', '--no-renames', '--name-only', '-z', releaseWaiver.commit, env.GITHUB_SHA).split('\0');
  const controllerFiles = new Set(['', '.github/workflows/publish.yml', 'scripts/release-recovery.mjs',
    'scripts/release-package.mjs', 'scripts/release-regression.mjs', 'scripts/audit-release.mjs',
    'tests/release-package.test.mjs', 'tests/release-regression.test.mjs']);
  assert(files.every(file => controllerFiles.has(file)), 'Product or package input changed after the frozen waiver candidate');
  checkSource(releaseWaiver.commit, releaseWaiver.version);
  assert(!git('ls-remote', origin + '.git', releaseWaiver.ref), 'The waiver tag already exists; reconcile before continuing');
  await checkVersionAvailable(releaseWaiver.version, env.GH_TOKEN);
  await checkReleaseInventory(releaseWaiver.version, env.GH_TOKEN);
  const { releaseEvidence } = await import('./release-regression.mjs');
  const evidence = await releaseEvidence({ scope: { repositoryId: Number(env.GITHUB_REPOSITORY_ID), runId: Number(env.GITHUB_RUN_ID),
    attempt: 1, ref: releaseWaiver.ref, commit: releaseWaiver.commit }, token: env.GH_TOKEN, waiver: true });
  console.log(JSON.stringify(evidence));
  assert.equal(git('ls-remote', '--exit-code', origin + '.git', 'refs/heads/main'), env.GITHUB_SHA + '\trefs/heads/main',
    'Publication main changed during waiver verification');
  const create = (resource, body) => JSON.parse(execFileSync('gh', ['api', '--method', 'POST', 'repos/' + repository + '/git/' + resource,
    '--input', '-'], { input: JSON.stringify(body), encoding: 'utf8', timeout: 20000 }));
  const tag = create('tags', { tag: 'v' + releaseWaiver.version, message: waiverTagMessage, object: releaseWaiver.commit, type: 'commit',
    tagger: { name: 'github-actions[bot]', email: '41898282+github-actions[bot]@users.noreply.github.com', date: new Date().toISOString() } });
  assert(hex.test(tag.sha) && tag.object?.sha === releaseWaiver.commit && tag.object.type === 'commit', 'Unexpected annotated tag object');
  const ref = create('refs', { ref: releaseWaiver.ref, sha: tag.sha });
  assert(ref.ref === releaseWaiver.ref && ref.object?.sha === tag.sha && ref.object.type === 'tag', 'Unexpected created waiver tag');
  await appendFile(env.GITHUB_OUTPUT, 'tag_object=' + tag.sha + '\n');
}

async function guard() {
  const env = process.env;
  const event = await readJson(env.GITHUB_EVENT_PATH);
  const recovering = env.GITHUB_EVENT_NAME === 'workflow_dispatch';
  const waiver = recovering && event.inputs?.tag === 'v' + releaseWaiver.version;
  let version;
  if (recovering) {
    checkRecoveryWorkflow(env, repository);
    assert(waiver || event.inputs?.tag === 'v' + releaseRecovery.version, 'Unsupported manual publication');
    version = waiver ? releaseWaiver.version : releaseRecovery.version;
  } else {
    version = releaseVersion({ ref: env.GITHUB_REF, repo: env.GITHUB_REPOSITORY,
      event: env.GITHUB_EVENT_NAME, created: event.created, forced: event.forced, after: event.after },
    await readJson('package.json'), await readJson('package-lock.json'));
    assert.equal(event.ref, env.GITHUB_REF);
    assert.equal(event.deleted, false);
  }
  const tagRef = 'refs/tags/v' + version;
  git('fetch', '--no-tags', origin + '.git', 'refs/heads/main:refs/remotes/release/main', tagRef + ':' + tagRef);
  const commit = git('rev-parse', '--verify', tagRef + '^{commit}');
  const tagObject = git('rev-parse', '--verify', tagRef);
  if (recovering) {
    const expected = waiver ? releaseWaiver : releaseRecovery;
    assert(commit === expected.commit && tagObject === (waiver ? env.WAIVER_TAG_OBJECT : expected.tagObject), 'Manual tag or source changed');
    checkDispatchCheckout(env);
    checkSource(commit, version);
  } else {
    assert(hex.test(commit) && hex.test(tagObject) && [commit, tagObject].includes(event.after), 'Remote tag target differs from push event');
    assert.equal(git('rev-parse', 'HEAD'), commit);
  }
  git('merge-base', '--is-ancestor', commit, 'refs/remotes/release/main');
  await checkVersionAvailable(version, env.GH_TOKEN);
  await appendFile(env.GITHUB_OUTPUT, 'version=' + version + '\ncommit=' + commit + '\ntag_object=' + tagObject +
    '\nrecovery=' + String(recovering) + '\nwaiver=' + String(waiver) + '\n');
}

async function pack(stage, output, expectedVersion) {
  assert(process.platform === 'win32', 'Release packaging requires Windows shim verification');
  const repo = await realpath(process.cwd());
  const root = await realpath(process.env.RUNNER_TEMP);
  for (const dir of [stage, output]) {
    assert(path.isAbsolute(dir) && path.dirname(path.resolve(dir)).toLowerCase() === root.toLowerCase(),
      'The staging and artifact directories must be distinct children of RUNNER_TEMP');
    assert(path.relative(repo, dir).startsWith('..' + path.sep) || path.isAbsolute(path.relative(repo, dir)),
      'Release files must be outside the checkout');
  }
  assert.notEqual(path.resolve(stage).toLowerCase(), path.resolve(output).toLowerCase());
  assert.equal((await realpath(stage)).toLowerCase(), path.resolve(stage).toLowerCase(), 'Unexpected stage link');
  await mkdir(output);
  const commit = run('git', ['rev-parse', 'HEAD'], repo);
  const pkg = await readJson(path.join(stage, 'package.json'));
  const lockBytes = await readFile(path.join(repo, 'package-lock.json'));
  const shrinkwrap = await readFile(path.join(stage, 'npm-shrinkwrap.json'));
  assert.deepEqual(shrinkwrap, lockBytes);
  checkPackage(pkg, JSON.parse(shrinkwrap), expectedVersion);
  const sourceManifest = await readJson(path.join(stage, 'package-integrity.json'));
  assert.equal(sourceManifest.version, expectedVersion);
  assert.equal(sourceManifest.name, pkg.name);
  assert.equal(sourceManifest.sourceBase, commit);

  const scratch = path.join(output, '.verification');
  const prefix = path.join(scratch, 'prefix');
  const cache = path.join(scratch, 'empty-cache');
  const npmrc = path.join(scratch, 'empty-user.npmrc');
  const globalrc = path.join(scratch, 'empty-global.npmrc');
  for (const dir of [prefix, cache]) await mkdir(dir, { recursive: true });
  for (const file of [npmrc, globalrc]) await writeFile(file, '', { flag: 'wx' });
  const isolated = Object.fromEntries(Object.keys(process.env)
    .filter(key => /^(path|pathext|systemroot|windir|systemdrive|comspec|programfiles(?:\(x86\))?)$/i.test(key))
    .map(key => [key, process.env[key]]));
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'CODEX_HOME', 'CODEX_SQLITE_HOME']) {
    isolated[key] = path.join(scratch, key);
    await mkdir(isolated[key]);
  }
  const npm = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  const flags = ['--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--update-notifier=false',
    '--userconfig', npmrc, '--globalconfig', globalrc];
  const npmRun = (args, cwd) => run(process.execPath, [npm, ...args, ...flags], cwd, isolated);
  const [result] = JSON.parse(npmRun(['pack', '--json', '--pack-destination', output, '--cache', path.join(scratch, 'pack-cache')], stage));
  checkPackFiles(result, expectedVersion);
  const tarball = path.join(output, result.filename);
  const bytes = await readFile(tarball);
  checkPackBytes(result, bytes);
  const global = ['--global', '--prefix', prefix];
  assert.equal(npmRun(['prefix', ...global, '--cache', path.join(scratch, 'prefix-probe')], scratch).toLowerCase(), prefix.toLowerCase());
  assert.deepEqual(await readdir(cache), [], 'Expected an empty npm install cache');
  npmRun(['install', ...global, '--cache', cache, tarball], scratch);
  const installed = path.join(prefix, 'node_modules', pkg.name);
  const entry = path.join(installed, 'src/index.mjs');
  checkInstalledIdentity(JSON.parse(run(process.execPath, [entry, '--package-check'], scratch, isolated)), commit);
  assert.deepEqual(await readFile(path.join(installed, 'npm-shrinkwrap.json')), lockBytes);
  const wincmd = path.join(process.env.SystemRoot, 'System32/cmd.exe');
  for (const [command, args, shim] of [
    [wincmd, ['/d', '/c'], path.join(prefix, 'codex-bridge.cmd')],
    ['pwsh.exe', ['-NoProfile', '-File'], path.join(prefix, 'codex-bridge.ps1')]
  ]) {
    assert((await stat(shim)).isFile());
    assert.equal(run(command, [...args, shim, '--version'], scratch, isolated), expectedVersion);
    assert.match(run(command, [...args, shim, '--help'], scratch, isolated), /codex-bridge config edit/);
  }
  const changelog = (await readFile('CHANGELOG.md', 'utf8')).replaceAll('\r\n', '\n').split(/^## /m);
  const heading = expectedVersion === bootstrap ? bootstrap + ' (planned)' : expectedVersion;
  const matching = changelog.filter(section => section.split('\n', 1)[0] === heading);
  assert.equal(matching.length, 1, 'Expected one matching CHANGELOG version section');
  const changes = matching[0].slice(heading.length).trim();
  assert(changes, 'CHANGELOG entry is empty');
  const notes = '# Codex Bridge v' + expectedVersion + '\n\n' + changes +
    '\n\nInstall on Windows or Ubuntu:\n\n' +
    '\x60\x60\x60sh\nnpm install -g ' + packageName + '@' + expectedVersion + '\n\x60\x60\x60\n\n' +
    'An authorized private ChatGPT Connector and Tunnel are required.\n\n' +
    '[Windows guide](' + origin + '/blob/v' + expectedVersion + '/docs/en/windows-workspace.md) · ' +
    '[Ubuntu guide](' + origin + '/blob/v' + expectedVersion + '/docs/en/ubuntu-workspace.md)\n';
  await writeFile(path.join(output, 'release-notes.md'), notes, { flag: 'wx' });
  await writeFile(path.join(output, 'THIRD-PARTY-LICENSES.md'), await readFile('docs/release-licenses.md'), { flag: 'wx' });
  await writeFile(path.join(output, 'SHA256SUMS'), sha256(bytes) + '  ' + result.filename + '\n', { flag: 'wx' });
  const assets = [result.filename, 'SHA256SUMS', 'THIRD-PARTY-LICENSES.md', 'release-notes.md'];
  const checks = await Promise.all(assets.map(async name => sha256(await readFile(path.join(output, name))) + '  ' + name));
  const freeze = checks.join('\n') + '\n';
  await writeFile(path.join(output, 'verified.sha256'), freeze, { flag: 'wx' });
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, 'digest=' + sha256(freeze) + '\n');
  console.log(JSON.stringify({ version: expectedVersion, commit, files: result.files.length, bytes: bytes.length,
    sha256: sha256(bytes), windowsShims: 'match', installedPackage: 'package-match' }));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'guard' && args.length === 0) await guard();
  else if (mode === 'create-waiver-tag' && args.length === 0) await createWaiverTag(process.env);
  else if (mode === 'prove-inventory' && args.length === 0) await proveInventory(process.env);
  else if (mode === 'pack' && args.length === 3) await pack(...args);
  else throw new Error('Expected guard, prove-inventory, or pack <stage> <output> <version>');
}
