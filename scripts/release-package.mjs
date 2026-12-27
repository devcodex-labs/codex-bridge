import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkLauncherDeclaration, packageFiles } from '../src/deployment.mjs';
import { assertGuardedTag, checkRecoveryWorkflow, readReleaseJobLog, readWaiverAnnotation, receiptLines, releaseRecovery, releaseWaiver,
  waiverTagMessage } from './release-recovery.mjs';
import { assessPublicationWrites, frozenRecovery, matchesReleaseTag, npmAttemptMayHaveWritten, releaseInventory, releasePageBoundary,
  verifyFrozenRecoveryExecution, verifyFrozenRecoveryOrigin, verifyPublicationHistory, verifyRegressionSnapshot } from './release-evidence.mjs';
export { checkPriorGuard, checkPriorInventory, npmAttemptMayHaveWritten, npmWriteMayHaveRun } from './release-evidence.mjs';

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
  if (Object.hasOwn(packument.versions, version)) throw publicationConflict('npm version already exists; inspect the existing release manually');
  if (!isNewer(version, packument['dist-tags']?.latest)) throw publicationConflict('Release must advance the npm latest version');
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

export async function readReleaseInventory(token, request = fetch, onPage) {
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
  const inventory = releaseInventory(onPage);
  let boundary;
  for (let page = 1; page <= 100; page++) {
    const response = await get(api + '/releases?per_page=100&page=' + page);
    const releases = await response.json();
    inventory.add(releases);
    boundary = releasePageBoundary(response.headers.get('link'), page, releases.length, repo.id, boundary);
    if (!boundary.next) {
      return { pages: page, releases: inventory.records.map(release => ({ id: release.id,
        tag_name: release.tag_name, name: release.name, draft: release.draft,
        assetCount: Array.isArray(release.assets) ? release.assets.length : null })) };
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

const frozenDispatch = env => env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.VERSION === frozenRecovery.version;
const hostedRead = token => async route => {
  const response = await githubRequest('/repos/' + repository + route, token);
  assert.equal(response.status, 200, 'Publication evidence could not be read');
  return response.json();
};

async function verifyFrozenDispatch(env, get, readLog) {
  checkRecoveryWorkflow(env, repository);
  assert(env.GITHUB_RUN_ATTEMPT === '1' && env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA &&
    env.GITHUB_ACTOR === env.GITHUB_TRIGGERING_ACTOR, 'Expected the initial authorized main recovery dispatch');
  const origin = await verifyFrozenRecoveryOrigin(get, readLog);
  await verifyFrozenRecoveryExecution({ runId: env.GITHUB_RUN_ID, workflowCommit: env.GITHUB_SHA,
    version: env.VERSION, commit: env.COMMIT, tagObject: env.TAG_OBJECT,
    artifactId: env.ARTIFACT_ID, freezeDigest: env.FREEZE_DIGEST }, get, origin);
  return origin.artifact;
}

export function inventoryProof(env) {
  const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, GITHUB_REF: ref,
    GITHUB_REPOSITORY: repo, COMMIT: commit, TAG_OBJECT: tagObject, VERSION: version, FREEZE_DIGEST: digest } = env;
  parts(version);
  if (env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
    checkRecoveryWorkflow(env, repository);
    assert(version === releaseRecovery.version && commit === releaseRecovery.commit && tagObject === releaseRecovery.tagObject ||
      version === frozenRecovery.version && commit === frozenRecovery.commit && tagObject === frozenRecovery.tagObject &&
        digest === frozenRecovery.freezeDigest && env.ARTIFACT_ID === String(frozenRecovery.artifactId) && attempt === '1' ||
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

async function publicationAttempts(env, get, includeCurrent) {
  const [id, attempt, , , version] = inventoryProof(env).split(':');
  const count = Number(attempt);
  assert(Number.isSafeInteger(count) && count <= 10, 'Release attempt history exceeds the lookup budget');
  const workflowSha = env.GITHUB_EVENT_NAME === 'workflow_dispatch' ? env.GITHUB_SHA : env.COMMIT;
  const branch = env.GITHUB_EVENT_NAME === 'workflow_dispatch' ? 'main' : 'v' + version;
  const sameRepo = repo => repo?.full_name === repository && repo.id === Number(env.GITHUB_REPOSITORY_ID);
  const attempts = [];
  for (let index = 1; index < count + Number(includeCurrent); index++) {
    const base = '/actions/runs/' + id + '/attempts/' + index;
    const run = await get(base);
    assert(run.id === Number(id) && run.run_attempt === index && run.head_sha === workflowSha && run.head_branch === branch &&
      run.event === env.GITHUB_EVENT_NAME && run.path === '.github/workflows/publish.yml' &&
      run.status === (index === count ? 'in_progress' : 'completed') &&
      sameRepo(run.repository) && sameRepo(run.head_repository), 'Unexpected earlier publishing attempt');
    const { total_count: total, jobs } = await get(base + '/jobs?per_page=100');
    assert(Array.isArray(jobs) && jobs.length === total && total <= 100, 'Incomplete earlier publication jobs');
    const relevant = jobs.filter(job => ['guard', 'regression-gate', 'build', 'release-inventory', 'npm', 'release', 'publication-gate'].includes(job.name));
    assert(new Set(relevant.map(job => job.name)).size === relevant.length &&
      relevant.every(job => job.run_id === run.id && job.run_attempt === index && job.head_sha === workflowSha),
    'Ambiguous or invalid earlier npm job or build evidence');
    attempts.push({ run, jobs: relevant });
  }
  return attempts;
}

export async function previousNpmWrites(env, get) {
  for (const attempt of await publicationAttempts(env, get, false)) {
    if (await npmAttemptMayHaveWritten(attempt.jobs)) return true;
  }
  return false;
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

export async function publicationInventoryEvidence(env, get, readLog = id => readReleaseJobLog(id, env.GH_TOKEN)) {
  const attempts = await publicationAttempts(env, get, true);
  const prior = attempts.slice(0, -1);
  if (frozenDispatch(env)) {
    const artifact = await verifyFrozenDispatch(env, get, readLog);
    const guard = attempts[0].jobs.find(job => job.name === 'guard' && job.status === 'completed' && job.conclusion === 'success');
    assert(guard, 'Recovery controller guard has not passed');
    assertGuardedTag(await readLog(guard.id), { runId: env.GITHUB_RUN_ID, commit: env.COMMIT, tagObject: env.TAG_OBJECT, tag: frozenRecovery.tag });
    return { artifact, npmConfirmed: false, npmAttempted: false };
  }
  await verifyPublicationHistory(env.GITHUB_RUN_ID, attempts[0].run.head_sha, prior.length, get,
    prior.map(({ jobs }) => ({ jobs, total_count: jobs.length })));
  const first = attempts.find(attempt => attempt.jobs.some(job => job.name === 'build' && job.status === 'completed' &&
    job.conclusion === 'success'));
  assert(first && typeof env.ARTIFACT_ID === 'string', 'Missing original successful frozen build or artifact scope');
  const originalGuard = attempts.flatMap(attempt => attempt.jobs)
    .find(job => job.name === 'guard' && job.status === 'completed' && job.conclusion === 'success');
  assert(attempts[0].jobs.some(job => job.name === 'guard') && Number.isSafeInteger(originalGuard?.id) && originalGuard.id > 0 &&
    originalGuard.run_attempt <= first.run.run_attempt, 'Original publication guard is unverified');
  assertGuardedTag(await readLog(originalGuard.id), { runId: env.GITHUB_RUN_ID, commit: env.COMMIT, tagObject: env.TAG_OBJECT,
    tag: 'v' + env.VERSION });
  const artifact = await verifyFrozenArtifactBinding(first.run, first.jobs.find(job => job.name === 'build'), get, env.ARTIFACT_ID);
  const scope = { runId: env.GITHUB_RUN_ID, commit: env.COMMIT, tagObject: env.TAG_OBJECT,
    artifactId: artifact.id, freezeDigest: env.FREEZE_DIGEST };
  const writes = await assessPublicationWrites(prior.map(attempt => attempt.jobs), scope, readLog);
  return { artifact, npmConfirmed: writes.npmConfirmed && !writes.npmUnresolved,
    npmAttempted: [writes.npm, writes.create, writes.publish].some(state => state !== 'unexecuted') };
}

async function proveInventory(env) {
  const proof = inventoryProof(env);
  assert(env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted' &&
    env.GITHUB_WORKFLOW_REF === repository + '/.github/workflows/publish.yml@' + env.GITHUB_REF,
  'Expected the canonical GitHub-hosted publishing workflow');
  const expectedCheckout = env.GITHUB_EVENT_NAME === 'workflow_dispatch' ? env.GITHUB_SHA : env.COMMIT;
  assert.equal(run('git', ['rev-parse', 'HEAD'], process.cwd()), expectedCheckout, 'Unexpected inventory checkout');
  const get = async endpoint => {
    const response = await githubRequest('/repos/' + repository + endpoint, env.GH_TOKEN);
    assert.equal(response.status, 200, 'Earlier publication attempt could not be verified');
    return response.json();
  };
  const { npmAttempted, npmConfirmed, artifact } = await publicationInventoryEvidence(env, get);
  const renewal = await verifyRegressionSnapshot(JSON.parse(env.REGRESSION_SNAPSHOT), {
    version: env.VERSION, commit: env.COMMIT, runId: env.GITHUB_RUN_ID, artifactId: artifact.id, freezeDigest: env.FREEZE_DIGEST
  }, get);
  let inventory;
  try {
    inventory = await checkReleaseInventory(env.VERSION, env.GH_TOKEN);
  } catch (error) {
    if (error.code === 'BRIDGE_RELEASE_INVENTORY_CONFLICT') console.log('Verified Bridge inventory conflict v1 ' +
      [env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT, env.COMMIT, env.TAG_OBJECT, artifact.id, env.FREEZE_DIGEST, error.releaseId].join(':'));
    throw error;
  }
  const checkedAt = Math.floor(Date.now() / 1000);
  console.log(JSON.stringify({ ...inventory, ...(renewal && { renewal }) }));
  await appendFile(env.GITHUB_OUTPUT, 'proof=' + proof + ':' + artifact.id + ':' + checkedAt + '\nchecked_at=' + checkedAt +
    '\nnpm_attempted=' + npmAttempted + '\nnpm_confirmed=' + npmConfirmed + '\n');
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
  const npmCheck = async () => {
    const npm = await fetch(registryPackage, { headers: { accept: 'application/vnd.npm.install-v1+json' }, redirect: 'error',
      signal: AbortSignal.timeout(20_000) });
    checkRegistry(npm.status, npm.ok ? await npm.json() : null, version);
  };
  const results = await Promise.allSettled([
    npmCheck(),
    checkGitHubReleaseGuard(version, token)
  ]);
  const failures = results.filter(result => result.status === 'rejected');
  if (failures.length) throw (failures.find(result => result.reason?.code === 'BRIDGE_GUARD_PUBLICATION_CONFLICT') ?? failures[0]).reason;
}

function checkSource(commit, version) {
  checkPackage(JSON.parse(git('show', commit + ':package.json')), JSON.parse(git('show', commit + ':package-lock.json')), version);
}

function checkDispatchCheckout(env) {
  assert.equal(git('rev-parse', 'HEAD'), env.GITHUB_SHA, 'Unexpected publication workflow checkout');
  assert.equal(git('rev-parse', 'refs/remotes/release/main'), env.GITHUB_SHA, 'Publication main changed after dispatch');
}

export async function verifyWaiverTag(env, releaseEvidence) {
  checkRecoveryWorkflow(env, repository);
  assert((await readJson(env.GITHUB_EVENT_PATH)).inputs?.tag === 'v' + releaseWaiver.version && env.GITHUB_RUN_ATTEMPT === '1',
    'Expected the initial publication of the pinned v1.2.10 waiver');
  git('fetch', '--no-tags', origin + '.git', 'refs/heads/main:refs/remotes/release/main', releaseWaiver.ref + ':' + releaseWaiver.ref);
  checkDispatchCheckout(env);
  git('merge-base', '--is-ancestor', releaseWaiver.commit, env.GITHUB_SHA);
  const files = git('diff', '--no-renames', '--name-only', '-z', releaseWaiver.commit, env.GITHUB_SHA).split('\0');
  const controllerFiles = new Set(['', '.github/workflows/publish.yml', 'scripts/release-recovery.mjs',
    'scripts/release-package.mjs', 'scripts/release-regression.mjs', 'scripts/audit-release.mjs',
    'tests/release-package.test.mjs', 'tests/release-regression.test.mjs']);
  assert(files.every(file => controllerFiles.has(file)), 'Product or package input changed after the frozen waiver candidate');
  checkSource(releaseWaiver.commit, releaseWaiver.version);
  const tagObject = git('rev-parse', '--verify', releaseWaiver.ref + '^{tag}');
  assert.equal(git('rev-parse', '--verify', releaseWaiver.ref + '^{commit}'), releaseWaiver.commit, 'Unexpected waived tag source');
  assert.equal(git('for-each-ref', '--format=%(contents)', releaseWaiver.ref), waiverTagMessage, 'Unexpected waiver annotation');
  await checkVersionAvailable(releaseWaiver.version, env.GH_TOKEN);
  const evidence = await releaseEvidence({ scope: { repositoryId: Number(env.GITHUB_REPOSITORY_ID), runId: Number(env.GITHUB_RUN_ID),
    attempt: 1, ref: releaseWaiver.ref, commit: releaseWaiver.commit }, token: env.GH_TOKEN, waiver: true });
  console.log(JSON.stringify(evidence));
  assert.equal(git('ls-remote', '--exit-code', origin + '.git', 'refs/heads/main'), env.GITHUB_SHA + '\trefs/heads/main',
    'Publication main changed during waiver verification');
  assert.equal(git('ls-remote', '--exit-code', origin + '.git', releaseWaiver.ref, releaseWaiver.ref + '^{}'),
    tagObject + '\t' + releaseWaiver.ref + '\n' + releaseWaiver.commit + '\t' + releaseWaiver.ref + '^{}',
    'Waiver tag changed during verification');
  await appendFile(env.GITHUB_OUTPUT, 'tag_object=' + tagObject + '\n');
}

async function guard() {
  const env = process.env;
  const event = await readJson(env.GITHUB_EVENT_PATH);
  const recovering = env.GITHUB_EVENT_NAME === 'workflow_dispatch';
  const waiver = recovering && event.inputs?.tag === 'v' + releaseWaiver.version;
  const frozen = recovering && event.inputs?.tag === frozenRecovery.tag;
  let version;
  if (recovering) {
    checkRecoveryWorkflow(env, repository);
    assert(waiver || frozen || event.inputs?.tag === 'v' + releaseRecovery.version, 'Unsupported manual publication');
    version = waiver ? releaseWaiver.version : frozen ? frozenRecovery.version : releaseRecovery.version;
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
  assert(git('cat-file', '-p', tagObject).split('\n').slice(0, 3).join('\n') ===
    'object ' + commit + '\ntype commit\ntag v' + version, 'Annotated release tag must directly name the release commit');
  let authorization;
  if (recovering) {
    const expected = waiver ? releaseWaiver : frozen ? frozenRecovery : releaseRecovery;
    assert(commit === expected.commit && tagObject === (waiver ? env.WAIVER_TAG_OBJECT : expected.tagObject), 'Manual tag or source changed');
    checkDispatchCheckout(env);
    checkSource(commit, version);
    if (frozen) {
      assert(env.GITHUB_RUN_ATTEMPT === '1' && env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA &&
        env.GITHUB_ACTOR === env.GITHUB_TRIGGERING_ACTOR, 'Expected the initial authorized main recovery dispatch');
      const controllerFiles = new Set(['.github/workflows/publish.yml', 'scripts/release-recovery.mjs', 'scripts/release-evidence.mjs',
        'scripts/release-package.mjs', 'scripts/release-regression.mjs', 'scripts/audit-release.mjs',
        'tests/release-package.test.mjs', 'tests/release-regression.test.mjs']);
      assert(git('diff', '--no-renames', '--name-only', '-z', commit, env.GITHUB_SHA).split('\0')
        .filter(Boolean).every(file => controllerFiles.has(file)), 'Recovery controller changed outside its release-only scope');
    }
  } else {
    assert(hex.test(commit) && hex.test(tagObject) && tagObject !== commit &&
      git('cat-file', '-t', tagObject) === 'tag' && [commit, tagObject].includes(event.after),
    'Expected the original annotated remote tag and its push event');
    assert.equal(git('rev-parse', 'HEAD'), commit);
    authorization = readWaiverAnnotation(git('for-each-ref', '--format=%(contents)', tagRef), tagRef, commit);
  }
  git('merge-base', '--is-ancestor', commit, 'refs/remotes/release/main');
  assert(/^[1-9][0-9]*$/u.test(env.GITHUB_RUN_ID) && /^[1-9][0-9]*$/u.test(env.GITHUB_RUN_ATTEMPT), 'Invalid release guard run or attempt ID');
  try {
    await checkVersionAvailable(version, env.GH_TOKEN);
  } catch (error) {
    if (error.code === 'BRIDGE_GUARD_PUBLICATION_CONFLICT') console.log('Verified Bridge guard publication conflict v1 ' +
      [env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT, commit, tagObject, version].join(':'));
    throw error;
  }
  console.log('Verified Bridge guarded release v1 ' + [env.GITHUB_RUN_ID, commit, tagObject, version].join(':'));
  await appendFile(env.GITHUB_OUTPUT, 'version=' + version + '\ncommit=' + commit + '\ntag_object=' + tagObject +
    '\nrecovery=' + String(recovering) + '\nwaiver=' + String(waiver) + '\nwaiver_scope=' +
    (authorization ? JSON.stringify(authorization) : '') + '\n');
}

async function reuseFrozenBuild(env) {
  assert(frozenDispatch(env) && git('rev-parse', 'HEAD') === env.GITHUB_SHA, 'Unexpected recovery build checkout');
  const artifact = await verifyFrozenDispatch({ ...env, ARTIFACT_ID: String(frozenRecovery.artifactId),
    FREEZE_DIGEST: frozenRecovery.freezeDigest }, hostedRead(env.GH_TOKEN), id => readReleaseJobLog(id, env.GH_TOKEN));
  const { auditArchive, readFrozen } = await import('./audit-release.mjs');
  const frozen = await readFrozen(frozenRecovery.tag, frozenRecovery.commit, () => auditArchive(artifact, env.GH_TOKEN), env.RUNNER_TEMP);
  assert.equal(frozen.freezeDigest, frozenRecovery.freezeDigest, 'Original frozen file index changed');
  await appendFile(env.GITHUB_OUTPUT, 'artifact_id=' + artifact.id + '\ndigest=' + frozen.freezeDigest + '\n');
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
  try {
    if (mode === 'guard' && args.length === 0) await guard();
    else if (mode === 'prove-inventory' && args.length === 0) await proveInventory(process.env);
    else if (mode === 'reuse-frozen-build' && args.length === 0) await reuseFrozenBuild(process.env);
    else if (mode === 'pack' && args.length === 3) await pack(...args);
    else throw new Error('Expected guard, prove-inventory, reuse-frozen-build, or pack <stage> <output> <version>');
  } catch (error) {
    if (!['reuse-frozen-build', 'prove-inventory'].includes(mode)) throw error;
    // Network and subprocess diagnostics can contain private download locations or raw logs.
    console.error('Release package check failed: ' + (error instanceof assert.AssertionError
      ? error.message : 'A required operation could not be verified'));
    process.exitCode = 1;
  }
}
