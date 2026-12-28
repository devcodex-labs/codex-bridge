import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkLauncherDeclaration, packageFiles } from '../src/deployment.mjs';
import { assertGuardedTag, readReleaseJobLog } from './release-recovery.mjs';
import { assessPublicationWrites, matchesReleaseTag, releaseInventory, releasePageBoundary,
  verifyPublicationHistory } from './release-evidence.mjs';

const repository = 'devcodex-labs/codex-bridge';
const origin = 'https://github.com/' + repository;
const registry = 'https://registry.npmjs.org';
const packageName = '@devcodex/codex-bridge';
const archiveStem = packageName.slice(1).replace('/', '-');
const escapedPackage = packageName.replace('/', '%2f');
const registryPackage = registry + '/' + escapedPackage;
const registryTags = registry + '/-/package/' + escapedPackage + '/dist-tags';
const bootstrap = '1.0.1';
const hex = /^[0-9a-f]{40}$/;
const stable = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
export { repository, registry, packageName, registryPackage, registryTags };

export function githubRequest(resource, token, request = fetch, redirect = 'error') {
  const url = new URL(resource, 'https://api.github.com');
  assert(url.origin === 'https://api.github.com' && !url.username && !url.password && !url.hash,
    'Unexpected GitHub API destination');
  assert(typeof token === 'string' && token.trim() && ['error', 'manual'].includes(redirect),
    'Missing or invalid GitHub request credentials');
  return request(url.href, {
    method: 'GET',
    headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28', 'cache-control': 'no-cache' },
    redirect, signal: AbortSignal.timeout(20_000)
  });
}

function parts(version) {
  const match = typeof version === 'string' && version.match(stable);
  assert(match && match[0] === version, 'Expected a stable SemVer version');
  return match.slice(1).map(BigInt);
}

export function isNewer(version, previous) {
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

export function parseRegistryJSON(response) {
  let value;
  try { value = JSON.parse(response); } catch { assert.fail('Invalid registry metadata JSON'); }
  const containers = [];
  for (const [token] of response.toString('utf8').matchAll(/"(?:\\[\s\S]|[^"\\])*"(?:\s*:)?|[{}\[\]]/gu)) {
    if (token === '{' || token === '[') containers.push(token === '{' ? new Set() : null);
    else if (token === '}' || token === ']') containers.pop();
    else if (token.endsWith(':')) {
      const name = JSON.parse(token.slice(0, -1));
      const keys = containers.at(-1);
      assert(keys && !keys.has(name), 'Invalid registry metadata contains a duplicate field');
      keys.add(name);
    }
  }
  return value;
}

export async function registryJSON(url, request = fetch) {
  const response = await request(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20_000) });
  assert.equal(response.status, 200, 'Could not verify the npm Registry');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    assert(size <= 1024 * 1024, 'npm Registry metadata exceeds the size limit');
    chunks.push(chunk);
  }
  return parseRegistryJSON(Buffer.concat(chunks, size));
}

export async function checkRegistryAvailability(version, request = fetch) {
  parts(version);
  const target = await request(registryPackage + '/' + version, {
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20_000)
  });
  await target.body?.cancel();
  if (target.status === 200) throw publicationConflict('npm version already exists; inspect the existing release');
  assert.equal(target.status, 404, 'npm version absence could not be verified');
  const [registered, tags] = await Promise.all([
    registryJSON(registryPackage + '/' + bootstrap, request), registryJSON(registryTags, request)
  ]);
  assert(registered?.name === packageName && registered.version === bootstrap, 'Cannot verify the registered bootstrap version');
  if (!isNewer(version, tags?.latest)) throw publicationConflict('Release must advance the npm latest version');
}

function publicationConflict(message) {
  return Object.assign(new Error(message), { code: 'BRIDGE_GUARD_PUBLICATION_CONFLICT' });
}

export async function checkGitHubReleaseGuard(version, token, request = fetch) {
  parts(version);
  const resource = '/repos/' + repository;
  const [releaseResult, repoResult] = await Promise.allSettled([
    githubRequest(resource + '/releases/tags/v' + version, token, request),
    githubRequest(resource, token, request)
  ]);
  if (releaseResult.status === 'rejected') throw releaseResult.reason;
  const release = releaseResult.value;
  if (release.status === 200) throw publicationConflict('GitHub Release already exists (HTTP 200)');
  assert(release.status === 404,
    'GitHub Release already exists or its absence could not be verified (HTTP ' + release.status + ')');
  if (repoResult.status === 'rejected') throw repoResult.reason;
  const repoInfo = repoResult.value;
  assert(repoInfo.ok, 'GitHub repository visibility could not be verified');
  const repo = await repoInfo.json();
  assert(repo.full_name === repository && repo.visibility === 'public', 'Expected the canonical public repository');
}

export async function readReleaseInventory(token, request = fetch, onPage, { local = false } = {}) {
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
  if (local) assert(repo.permissions?.push === true, 'Draft visibility could not be verified for the recovery operator');
  else {
    const accessResponse = await get('https://api.github.com/installation/repositories?per_page=100');
    const access = await accessResponse.json();
    assert(access?.total_count === 1 && Array.isArray(access.repositories) &&
      access.repositories.length === 1 && access.repositories[0]?.id === repo.id &&
      access.repositories[0]?.full_name === repository && accessResponse.headers.get('link') === null,
    'Cannot verify the repository-scoped GitHub installation credential; npm publish is blocked');
  }
  const inventory = releaseInventory(onPage);
  let boundary;
  for (let page = 1; page <= 100; page++) {
    const response = await get(api + '/releases?per_page=100&page=' + page);
    const releases = await response.json();
    inventory.add(releases);
    boundary = releasePageBoundary(response.headers.get('link'), page, releases.length, repo.id, boundary);
    if (!boundary.next) {
      return { pages: page, releases: inventory.records };
    }
  }
  throw new Error('GitHub release inventory exceeds pagination budget');
}

export function assertNoReleaseConflict(records, tag, title = 'Codex Bridge ' + tag) {
  const conflict = records.find(record => matchesReleaseTag(record, tag) || record.name === title);
  if (conflict) throw Object.assign(new Error('Conflicting GitHub release or draft'),
    { code: 'BRIDGE_RELEASE_INVENTORY_CONFLICT', releaseId: conflict.id });
}

export async function checkReleaseInventory(version, token, request = fetch) {
  parts(version);
  const { pages, releases } = await readReleaseInventory(token, request, page => assertNoReleaseConflict(page, 'v' + version));
  return { installationScoped: true, pages, releases: releases.length, drafts: releases.filter(r => r.draft).length };
}

function publicationScope(env) {
  const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, GITHUB_REF: ref,
    GITHUB_REPOSITORY: repo, COMMIT: commit, TAG_OBJECT: tagObject, VERSION: version } = env;
  parts(version);
  assert(env.GITHUB_EVENT_NAME === 'push' && repo === repository && ref === 'refs/tags/v' + version,
    'Unexpected release proof scope');
  const fields = [run, attempt, commit, tagObject];
  const formats = [/^[1-9][0-9]*$/, /^(?:[1-9]|10)$/, hex, hex];
  assert(fields.every((field, i) => typeof field === 'string' && field.match(formats[i])?.[0] === field),
    'Incomplete original release attempt scope');
  return { run, attempt, commit, tagObject, version };
}

export function inventoryProof(env) {
  const { run, attempt, commit, tagObject, version } = publicationScope(env);
  assert(typeof env.FREEZE_DIGEST === 'string' && /^[a-f0-9]{64}$/u.test(env.FREEZE_DIGEST),
    'Incomplete frozen artifact scope');
  return [run, attempt, commit, tagObject, version, env.FREEZE_DIGEST].join(':');
}

async function publicationAttempts(env, get, includeCurrent) {
  const { run: id, attempt, version } = publicationScope(env);
  const count = Number(attempt);
  assert(Number.isSafeInteger(Number(id)), 'Invalid original release run ID');
  const workflowSha = env.COMMIT, branch = 'v' + version;
  const sameRepo = repo => repo?.full_name === repository && repo.id === Number(env.GITHUB_REPOSITORY_ID);
  const workflow = await get('/actions/workflows/publish.yml');
  assert(Number.isSafeInteger(workflow.id) && workflow.id > 0 && workflow.state === 'active' &&
    workflow.path === '.github/workflows/publish.yml', 'Unverified publication workflow');
  const attempts = [];
  for (let index = 1; index < count + Number(includeCurrent); index++) {
    const base = '/actions/runs/' + id + '/attempts/' + index;
    const run = await get(base);
    assert(run.id === Number(id) && run.run_attempt === index && run.head_sha === workflowSha && run.head_branch === branch &&
      run.event === 'push' && run.path === workflow.path && run.workflow_id === workflow.id &&
      run.status === (index === count ? 'in_progress' : 'completed') &&
      sameRepo(run.repository) && sameRepo(run.head_repository), 'Unexpected earlier publishing attempt');
    const { total_count: total, jobs } = await get(base + '/jobs?per_page=100');
    assert(Array.isArray(jobs) && jobs.length === total && total <= 100, 'Incomplete earlier publication jobs');
    const relevant = jobs.filter(job => ['guard', 'build', 'release-inventory', 'npm', 'release', 'publication-gate'].includes(job.name));
    assert(new Set(relevant.map(job => job.name)).size === relevant.length &&
      relevant.every(job => Number.isSafeInteger(job.id) && job.id > 0 && job.run_id === run.id && job.run_attempt === index && job.head_sha === workflowSha),
    'Ambiguous or invalid earlier npm job or build evidence');
    attempts.push({ run, jobs: relevant });
  }
  return attempts;
}

export async function verifyFrozenArtifactBinding(run, build, get, expectedId) {
  const runId = run.id;
  const listing = await get('/actions/runs/' + runId + '/artifacts?name=verified-release&per_page=100');
  assert(listing.total_count === 1 && listing.artifacts?.length === 1, 'Expected one original frozen release artifact');
  const [listed] = listing.artifacts;
  assert(Number.isSafeInteger(listed.id) && listed.id > 0 && (expectedId === undefined || String(listed.id) === expectedId),
    'Invalid or replaced original artifact ID');
  const artifact = await get('/actions/artifacts/' + listed.id);
  const source = artifact.workflow_run;
  const created = Date.parse(artifact.created_at);
  assert(artifact.id === listed.id && artifact.digest === listed.digest && artifact.name === 'verified-release' &&
    artifact.expired === false && Date.parse(artifact.expires_at) > Date.now() &&
    typeof artifact.digest === 'string' && /^sha256:[0-9a-f]{64}$/u.test(artifact.digest) &&
    Number.isSafeInteger(artifact.size_in_bytes) && artifact.size_in_bytes > 0 && artifact.size_in_bytes <= 64 * 1024 * 1024 &&
    source?.id === runId && source.repository_id === run.repository.id && source.head_repository_id === run.repository.id &&
    source.head_branch === run.head_branch && source.head_sha === run.head_sha &&
    created >= Date.parse(build.started_at) && created <= Date.parse(build.completed_at),
  'Frozen artifact does not belong to the successful publishing attempt');
  return artifact;
}

export async function publicationContext(env, get, readLog = id => readReleaseJobLog(id, env.GH_TOKEN)) {
  const attempts = await publicationAttempts(env, get, true);
  const prior = attempts.slice(0, -1);
  await verifyPublicationHistory(env.GITHUB_RUN_ID, env.COMMIT, prior.length, get,
    prior.map(({ jobs }) => ({ jobs, total_count: jobs.length })));
  const jobs = attempts.flatMap(attempt => attempt.jobs);
  const originalBuilds = jobs.filter(job => job.name === 'build' && job.status === 'completed' && job.conclusion === 'success');
  const guard = jobs.find(job => job.name === 'guard' && job.status === 'completed' && job.conclusion === 'success');
  assert(originalBuilds.length === 1 && guard && guard.run_attempt <= originalBuilds[0].run_attempt,
    'Missing or ambiguous successful original guard and frozen build');
  const [build] = originalBuilds;
  assertGuardedTag(await readLog(guard.id), { runId: env.GITHUB_RUN_ID, commit: env.COMMIT, tagObject: env.TAG_OBJECT,
    tag: 'v' + env.VERSION });
  const artifact = await verifyFrozenArtifactBinding(attempts[build.run_attempt - 1].run, build, get, env.ARTIFACT_ID);
  const scope = { runId: env.GITHUB_RUN_ID, commit: env.COMMIT, tagObject: env.TAG_OBJECT,
    artifactId: artifact.id, freezeDigest: env.FREEZE_DIGEST };
  return { artifact, scope, prior: prior.map(attempt => attempt.jobs), current: attempts.at(-1).jobs };
}

export function publicationReader(token) {
  return async endpoint => {
    const response = await githubRequest('/repos/' + repository + endpoint, token);
    assert.equal(response.status, 200, 'Original publication run could not be verified');
    return response.json();
  };
}

async function proveInventory(env) {
  const proof = inventoryProof(env);
  assertPublishJob(env);
  const { artifact, scope, prior } = await publicationContext(env, publicationReader(env.GH_TOKEN));
  const writes = await assessPublicationWrites(prior, scope, id => readReleaseJobLog(id, env.GH_TOKEN));
  const npmAttempted = [writes.npm, writes.create, writes.publish].some(state => state !== 'unexecuted');
  const npmOwned = writes.npmOwned;
  let inventory;
  try {
    inventory = await checkReleaseInventory(env.VERSION, env.GH_TOKEN);
  } catch (error) {
    if (error.code === 'BRIDGE_RELEASE_INVENTORY_CONFLICT') console.log('Verified Bridge inventory conflict v1 ' +
      [env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT, env.COMMIT, env.TAG_OBJECT, artifact.id, env.FREEZE_DIGEST, error.releaseId].join(':'));
    throw error;
  }
  const checkedAt = Math.floor(Date.now() / 1000);
  console.log(JSON.stringify(inventory));
  await appendFile(env.GITHUB_OUTPUT, 'proof=' + proof + ':' + artifact.id + ':' + checkedAt + '\nchecked_at=' + checkedAt +
    '\nnpm_attempted=' + npmAttempted + '\nnpm_owned=' + npmOwned + '\n');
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
  const results = await Promise.allSettled([
    checkRegistryAvailability(version),
    checkGitHubReleaseGuard(version, token)
  ]);
  const failures = results.filter(result => result.status === 'rejected');
  if (failures.length) throw (failures.find(result => result.reason?.code === 'BRIDGE_GUARD_PUBLICATION_CONFLICT') ?? failures[0]).reason;
}

export function assertPublishJob(env) {
  assert(env.GITHUB_REPOSITORY === repository && env.GITHUB_EVENT_NAME === 'push' &&
    env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted' &&
    env.GITHUB_WORKFLOW_REF === repository + '/.github/workflows/publish.yml@' + env.GITHUB_REF &&
    env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA && env.COMMIT === env.GITHUB_SHA &&
    hex.test(env.COMMIT) && git('rev-parse', 'HEAD') === env.COMMIT,
  'Expected the canonical GitHub-hosted tag workflow and candidate checkout');
}

async function guard(env) {
  const event = await readJson(env.GITHUB_EVENT_PATH);
  const version = releaseVersion({ ref: env.GITHUB_REF, repo: env.GITHUB_REPOSITORY,
    event: env.GITHUB_EVENT_NAME, created: event.created, forced: event.forced, after: event.after },
  await readJson('package.json'), await readJson('package-lock.json'));
  assert.equal(event.ref, env.GITHUB_REF);
  assert.equal(event.deleted, false);
  const tagRef = 'refs/tags/v' + version;
  git('fetch', '--no-tags', origin + '.git', 'refs/heads/main:refs/remotes/release/main', tagRef + ':' + tagRef);
  const commit = git('rev-parse', '--verify', tagRef + '^{commit}');
  const tagObject = git('rev-parse', '--verify', tagRef + '^{tag}');
  assertPublishJob({ ...env, COMMIT: commit });
  assert(git('cat-file', '-p', tagObject).split('\n').slice(0, 3).join('\n') ===
    'object ' + commit + '\ntype commit\ntag v' + version &&
    [commit, tagObject].includes(event.after), 'Expected the original annotated remote tag and its push event');
  git('merge-base', '--is-ancestor', commit, 'refs/remotes/release/main');
  const get = publicationReader(env.GH_TOKEN);
  const workflow = await get('/actions/workflows/publish.yml');
  assert(workflow.path === '.github/workflows/publish.yml' && workflow.state === 'active' &&
    Number.isSafeInteger(workflow.id) && workflow.id > 0, 'Unverified publication workflow');
  const { total_count: count, workflow_runs: runs } = await get('/actions/workflows/' + workflow.id +
    '/runs?event=push&branch=v' + version + '&per_page=2');
  assert(count === 1 && runs?.length === 1 && String(runs[0].id) === env.GITHUB_RUN_ID &&
    runs[0].head_sha === commit && runs[0].head_branch === 'v' + version && runs[0].event === 'push' &&
    runs[0].workflow_id === workflow.id && runs[0].path === workflow.path &&
    [runs[0].repository, runs[0].head_repository].every(repo => repo?.full_name === repository &&
      repo.id === Number(env.GITHUB_REPOSITORY_ID)), 'Tag must use its unique original publish run');
  try {
    await checkVersionAvailable(version, env.GH_TOKEN);
  } catch (error) {
    if (error.code === 'BRIDGE_GUARD_PUBLICATION_CONFLICT') console.log('Verified Bridge guard publication conflict v1 ' +
      [env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT, commit, tagObject, version].join(':'));
    throw error;
  }
  console.log('Verified Bridge guarded release v1 ' + [env.GITHUB_RUN_ID, commit, tagObject, version].join(':'));
  await appendFile(env.GITHUB_OUTPUT, 'version=' + version + '\ncommit=' + commit + '\ntag_object=' + tagObject + '\n');
}

async function assertUnfrozen(env) {
  assertPublishJob(env);
  const get = publicationReader(env.GH_TOKEN);
  const attempts = await publicationAttempts(env, get, false);
  const listing = await get('/actions/runs/' + env.GITHUB_RUN_ID + '/artifacts?name=verified-release&per_page=2');
  assert(listing.total_count === 0 && listing.artifacts?.length === 0 &&
    !attempts.some(attempt => attempt.jobs.some(job => job.name === 'build' && job.conclusion === 'success')),
  'Frozen build already exists or is unavailable; resume its downstream jobs in the original run');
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
    '[Ubuntu guide](' + origin + '/blob/v' + expectedVersion + '/docs/en/ubuntu-workspace.md)\n' +
    (process.env.GITHUB_ACTIONS === 'true' && /^[1-9][0-9]*$/u.test(process.env.GITHUB_RUN_ID) ?
      '\n[Publication checks and candidate CI evidence](' + origin + '/actions/runs/' + process.env.GITHUB_RUN_ID + ')\n' : '');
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
  try {
    if (mode === 'guard' && args.length === 0) await guard(process.env);
    else if (mode === 'prove-inventory' && args.length === 0) await proveInventory(process.env);
    else if (mode === 'assert-unfrozen' && args.length === 0) await assertUnfrozen(process.env);
    else if (mode === 'pack' && args.length === 3) await pack(...args);
    else throw new Error('Expected guard, assert-unfrozen, prove-inventory, or pack <stage> <output> <version>');
  } catch (error) {
    // Keep command output and private download locations out of the workflow log.
    if (mode === 'pack') throw error;
    console.error('Release package check failed: ' + (error instanceof assert.AssertionError
      ? error.message : 'A required operation could not be verified'));
    process.exitCode = 1;
  }
}
