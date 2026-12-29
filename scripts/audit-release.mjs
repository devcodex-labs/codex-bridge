import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, unlink, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { checkPackBytes, githubRequest, packageName, parseRegistryJSON, readReleaseInventory, registry, registryPackage, repository,
  verifyFrozenArtifactBinding } from './release-package.mjs';
import { assertGuardedTag, localGitHubRead, readReleaseJobLog } from './release-recovery.mjs';
import { assessPublicationWrites, assertReleaseResume, matchesReleaseTag,
  verifiedReleaseOrigin, verifyPublicationHistory } from './release-evidence.mjs';

const idPattern = /^[1-9][0-9]{0,15}$/;
const shaPattern = /^[0-9a-f]{40}$/;
const stableTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const valid = (pattern, value) => typeof value === 'string' && value.match(pattern)?.[0] === value;
const hash = (bytes, algorithm = 'sha256', encoding = 'hex') => createHash(algorithm).update(bytes).digest(encoding);
const repoPath = '/repos/' + repository;
const maxArchive = 64 * 1024 * 1024;
const maxMetadata = 1024 * 1024;

function json(bytes, message) {
  try { return JSON.parse(bytes); } catch { throw new Error(message); }
}

async function limitedBytes(response, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    assert(size <= limit, 'Download exceeds the expected size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function checkTagRefs(refs, tag, commit) {
  const lines = refs.trim().split(/\r?\n/);
  const rows = new Map(lines.map(row => {
    const [sha, ref] = row.split('\t');
    return [ref, sha];
  }));
  const ref = 'refs/tags/' + tag;
  const object = rows.get(ref);
  assert(lines.length === 2 && lines.every(line => /^[0-9a-f]{40}\t[^\s]+$/.test(line)) &&
    rows.size === 2 && valid(shaPattern, object) && rows.get(ref + '^{}') === commit,
    'Annotated release tag does not point to the publication commit');
  return object;
}

export async function auditArchive(artifact, token, request = fetch) {
  assert(valid(idPattern, String(artifact.id)), 'Invalid artifact ID');
  let response = await githubRequest(repoPath + '/actions/artifacts/' + artifact.id + '/zip', token, request, 'manual');
  if (response.status === 302) {
    const url = new URL(response.headers.get('location'));
    assert(url.protocol === 'https:' && !url.username && !url.password && !url.hash && !url.port &&
      (url.hostname.endsWith('.blob.core.windows.net') || url.hostname.endsWith('.actions.githubusercontent.com')),
    'Unexpected GitHub artifact storage destination');
    // The signed download URL needs no GitHub Authorization header.
    response = await request(url.href, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
  }
  assert(response.status === 200, 'Frozen artifact download failed');
  const bytes = await limitedBytes(response, artifact.size_in_bytes);
  assert(bytes.length === artifact.size_in_bytes && 'sha256:' + hash(bytes) === artifact.digest,
    'Frozen artifact archive size or digest mismatch');
  return bytes;
}

export function checkFrozenFiles(tag, files) {
  const tarball = 'devcodex-codex-bridge-' + tag.slice(1) + '.tgz';
  const names = [tarball, 'SHA256SUMS', 'THIRD-PARTY-LICENSES.md', 'release-notes.md'];
  assert([...names, 'verified.sha256'].every(name => Buffer.isBuffer(files.get(name))), 'Frozen release file is missing');
  const freeze = names.map(name => hash(files.get(name)) + '  ' + name).join('\n') + '\n';
  const tarballBytes = files.get(tarball);
  assert(files.get('verified.sha256').equals(Buffer.from(freeze)) &&
    files.get('SHA256SUMS').equals(Buffer.from(hash(tarballBytes) + '  ' + tarball + '\n')),
  'Frozen file or published checksum mismatch');
  return { tarballBytes, freezeDigest: hash(freeze) };
}

async function registryRead(phase, url, limit, request, pause, remaining) {
  let status, attempts = 0, missing = 0;
  for (;;) {
    const timeout = Math.floor(Math.min(25_000, remaining?.() ?? Infinity));
    if (timeout <= 0) break;
    try {
      const response = await request(url, { redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(timeout) });
      status = response.status;
      if (status === 200) {
        const bytes = await limitedBytes(response, limit);
        if (remaining && remaining() <= 0) throw new Error('Registry verification pending: ' + phase + ' visibility deadline exceeded');
        return bytes;
      }
      await response.body?.cancel();
      assert([404, 429, 500, 502, 503, 504].includes(status), 'Unexpected npm registry HTTP status ' + status);
    } catch (error) {
      if (!['TimeoutError', 'AbortError'].includes(error?.name) &&
        !['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']
          .includes(error?.cause?.code ?? error?.code)) throw error;
      status = 'transport error';
    }
    const waitingForVisibility = remaining && status === 404;
    const attempt = waitingForVisibility ? ++missing : ++attempts;
    const label = waitingForVisibility ? ' visibility read ' + attempt : ' attempt ' + attempt + '/5';
    console.log('npm audit ' + phase + label + ': ' + status);
    if (!waitingForVisibility && attempt === 5) break;
    const delay = Math.min(30_000, 2000 * 2 ** Math.min(4, attempt - 1), remaining?.() ?? Infinity);
    if (delay <= 0) break;
    await pause(delay);
  }
  throw new Error('Registry verification pending: ' + phase + ' retry budget exhausted (' + status + ')');
}

export async function auditRegistry(version, frozen, request = fetch, pause = sleep, {
  waitForVisibility = false, now = () => performance.now()
} = {}) {
  assert(valid(stableTag, 'v' + version), 'Invalid audit version');
  let remaining;
  if (waitForVisibility) {
    const deadline = now() + 15 * 60_000;
    remaining = () => deadline - now();
  }
  const metadata = await registryRead('version metadata', registryPackage + '/' + version, maxMetadata, request, pause, remaining);
  return await verifyRegistryTarball(version, frozen, metadata, request, pause, remaining);
}

async function verifyRegistryTarball(version, frozen, response, request, pause, remaining) {
  const url = registry + '/' + packageName + '/-/codex-bridge-' + version + '.tgz';
  const metadata = parseRegistryJSON(response);
  const sha256 = hash(frozen), integrity = 'sha512-' + hash(frozen, 'sha512', 'base64');
  assert(metadata?.name === packageName && metadata.version === version &&
    metadata.dist?.tarball === url && metadata.dist.integrity === integrity,
  'Registry metadata does not match the frozen tarball');
  const downloaded = await registryRead('tarball', url, frozen.length, request, pause, remaining);
  checkPackBytes({ size: frozen.length, integrity }, downloaded);
  assert(hash(downloaded) === sha256 && downloaded.equals(frozen), 'Registry bytes differ from the frozen tarball');
  return { bytes: downloaded.length, sha256, integrity };
}

export function readTagObject(tag, commit) {
  const tagRef = 'refs/tags/' + tag;
  return checkTagRefs(execFileSync('git', ['ls-remote', '--exit-code',
    'https://github.com/' + repository + '.git', tagRef, tagRef + '^{}'],
  { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] }), tag, commit);
}

export async function readFrozen(tag, commit, archive, scratch) {
  const dir = await mkdtemp(path.join(scratch, 'bridge-npm-audit-'));
  const zip = path.join(dir, 'artifact.zip');
  try {
    await writeFile(zip, await archive(), { flag: 'wx' });
    const expected = ['devcodex-codex-bridge-' + tag.slice(1) + '.tgz', 'SHA256SUMS',
      'THIRD-PARTY-LICENSES.md', 'release-notes.md', 'verified.sha256'];
    const run = (tool, args, options = {}) => execFileSync(tool, args, {
      timeout: 20000, maxBuffer: maxArchive, stdio: ['pipe', 'pipe', 'pipe'], ...options
    });
    const members = run('unzip', ['-Z1', zip], { encoding: 'utf8' }).trimEnd().split('\n');
    assert(members.length === expected.length && new Set(members).size === expected.length &&
      expected.every(name => members.includes(name)), 'Unsafe or unexpected artifact archive members');
    const files = new Map(expected.map(name => [name, run('unzip', ['-p', zip, name])]));
    const { tarballBytes, freezeDigest } = checkFrozenFiles(tag, files);
    const member = name => json(run('tar', ['-xzOf', '-', name], { maxBuffer: maxMetadata, input: tarballBytes }),
      'Invalid frozen package metadata JSON');
    const manifest = member('package/package-integrity.json'), pkg = member('package/package.json');
    const version = tag.slice(1);
    assert(manifest.name === packageName && manifest.version === version && manifest.sourceBase === commit &&
      pkg.name === packageName && pkg.version === version, 'Frozen package identity differs from the publication');
    return { files, tarballBytes, freezeDigest };
  } finally {
    await unlink(zip).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(dir);
  }
}

export function checkGitHubRelease(entry, tag, files, notes, draft = false) {
  assert(entry?.tag_name === tag && entry.name === 'Codex Bridge ' + tag && entry.draft === draft &&
    entry.prerelease === false && (!draft || entry.author?.login === 'github-actions[bot]') &&
    entry.body === notes &&
    Array.isArray(entry.assets) && entry.assets.length === 3, 'GitHub Release conflicts with the frozen notes or assets');
  const assets = ['devcodex-codex-bridge-' + tag.slice(1) + '.tgz', 'SHA256SUMS', 'THIRD-PARTY-LICENSES.md'];
  for (const name of assets) {
    const bytes = files.get(name);
    assert(entry.assets.filter(asset => asset.name === name && asset.state === 'uploaded' &&
      asset.size === bytes.length && asset.digest === 'sha256:' + hash(bytes)).length === 1,
    'GitHub Release asset differs from the frozen artifact');
  }
  if (!draft) assert(entry.html_url === 'https://github.com/' + repository + '/releases/tag/' + tag &&
    !!entry.published_at, 'GitHub Release is not the public canonical release');
  return { url: entry.html_url, assets };
}

export async function auditGitHubOutcome(run, tag, files, notes, read, attribute) {
  const actual = await read('/releases/tags/' + tag);
  if (actual === null) {
    assert(run.conclusion !== 'success', 'Successful workflow has no verified GitHub Release');
    return { state: 'absent' };
  }
  const matched = checkGitHubRelease(actual, tag, files, notes);
  const origin = attribute && await attribute(actual.id);
  return { state: attribute && !origin ? 'matched-unattributed' : 'published', ...matched, ...(origin && { origin }) };
}

export async function currentRegistry(version, tarballBytes, request = fetch, pause = sleep, onPresent = () => {}) {
  assert(valid(stableTag, 'v' + version), 'Invalid audit version');
  const response = await request(registryPackage + '/' + version, {
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20_000)
  });
  if (response.status !== 200 || !tarballBytes) await response.body?.cancel();
  if (response.status === 404) return 'absent';
  assert(response.status === 200, 'Cannot establish the npm version status');
  onPresent();
  assert(tarballBytes, 'Cannot reconcile the npm version with the original artifact');
  const metadata = await limitedBytes(response, maxMetadata);
  await verifyRegistryTarball(version, tarballBytes, metadata, request, pause);
  return 'match';
}

export async function auditSource(runId, get) {
  assert(valid(idPattern, runId), 'Expected a numeric original release run ID');
  const run = await get('/actions/runs/' + runId);
  const workflow = await get('/actions/workflows/publish.yml');
  assert(String(run.id) === runId && run.repository?.full_name === repository &&
    Number.isSafeInteger(run.repository.id) && run.head_repository?.id === run.repository.id &&
    run.head_repository.full_name === repository && workflow.path === '.github/workflows/publish.yml' &&
    workflow.id === run.workflow_id && run.path === workflow.path && run.event === 'push' &&
    valid(stableTag, run.head_branch) && valid(shaPattern, run.head_sha) &&
    Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0 && run.run_attempt <= 10,
  'Run is not an original canonical stable tag publication');
  if (run.status !== 'completed') return { run };
  const attempts = (await verifyPublicationHistory(runId, run.head_sha, run.run_attempt, get)).map(attempt => attempt.jobs);
  const jobs = new Map(attempts.flat().map(job => [job.name, job]));
  const builds = attempts.flat().filter(job => job.name === 'build' && job.conclusion === 'success');
  const guard = attempts.flat().find(job => job.name === 'guard' && job.conclusion === 'success');
  assert(builds.length <= 1 && (!builds.length || guard && guard.run_attempt <= builds[0].run_attempt),
    'Original build or guard is ambiguous');
  let artifact;
  if (builds.length) artifact = await verifyFrozenArtifactBinding(run, builds[0], get);
  else {
    const listing = await get('/actions/runs/' + runId + '/artifacts?name=verified-release&per_page=100');
    assert(listing.total_count === 0 && listing.artifacts?.length === 0,
      'A frozen artifact exists without a successful original build; reconcile before retrying');
  }
  return { run, attempts, jobs, guard, artifact };
}

export function publicationRecovery({ jobs, artifact, registry, release, writes }) {
  if (registry === 'match' && release === 'published') return { action: 'audit' };
  if (registry === 'absent') {
    assert(release === 'absent' && writes.npm === 'unexecuted' &&
      writes.create === 'unexecuted' && writes.publish === 'unexecuted', 'Earlier publication requires reconciliation');
  } else {
    assert(registry === 'match' && artifact && writes.npmOwned && ['absent', 'draft'].includes(release),
      'Original package or Release could not be reconciled');
  }
  const passed = name => jobs.get(name)?.conclusion === 'success';
  const name = !passed('guard') ? 'guard' : !artifact ? 'build' :
    registry === 'match' && passed('npm') ? 'release' : 'release-inventory';
  const job = jobs.get(name);
  assert(job && positiveJob(job.id) && job.status === 'completed', 'Cannot identify the original job to resume');
  return { action: 'resume-' + name, job: job.id };
}

const positiveJob = id => Number.isSafeInteger(id) && id > 0;

async function inspect(env, runId, local) {
  if (!local) assert(env.GITHUB_REPOSITORY === repository && env.GITHUB_REF === 'refs/heads/main' &&
    ['workflow_run', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME), 'Unexpected audit event');
  const token = local ? 'local-gh' : env.GH_TOKEN;
  const request = local ? (url, options) => new URL(url).origin === 'https://api.github.com'
    ? localGitHubRead(url) : fetch(url, options) : fetch;
  const get = async route => {
    const response = await githubRequest(repoPath + route, token, request);
    assert.equal(response.status, 200, 'GitHub audit metadata request failed (HTTP ' + response.status + ')');
    return json(await limitedBytes(response, 4 * maxMetadata), 'Invalid GitHub audit metadata JSON');
  };
  const logs = new Map();
  const readLog = id => {
    if (!logs.has(id)) logs.set(id, readReleaseJobLog(id, local ? undefined : token));
    return logs.get(id);
  };
  const { run, attempts, jobs, artifact, guard } = await auditSource(runId, get);
  if (run.status !== 'completed') {
    assert(local, 'Publication run is not completed');
    return { runId, action: 'wait' };
  }
  if (!local) {
    if (env.GITHUB_EVENT_NAME === 'workflow_run') assert(String(run.run_attempt) === env.EXPECTED_ATTEMPT &&
      run.head_sha === env.EXPECTED_RELEASE_SHA, 'Requested publication attempt has changed');
    if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, 'commit=' + run.head_sha + '\n');
  }
  const tag = run.head_branch, commit = run.head_sha, version = tag.slice(1);
  const tagObject = readTagObject(tag, commit);
  const scope = { runId, commit, tagObject, artifactId: artifact?.id };
  if (guard) assertGuardedTag(await readLog(guard.id), { ...scope, tag });
  const frozen = artifact && await readFrozen(tag, commit, () => auditArchive(artifact, token, request), env.RUNNER_TEMP ?? '/tmp');
  scope.freezeDigest = frozen?.freezeDigest;
  const notes = frozen?.files.get('release-notes.md').toString('utf8');
  let registry, publicResult, entry;
  if (local) {
    const { releases } = await readReleaseInventory(token, request, rows => {
      for (const row of rows.filter(row => matchesReleaseTag(row, tag))) {
        assert(frozen, 'Release exists without the original frozen artifact');
        checkGitHubRelease(row, tag, frozen.files, notes, row.draft);
      }
    }, { local: true });
    const matches = releases.filter(row => matchesReleaseTag(row, tag));
    assert(matches.length <= 1, 'Conflicting release inventory');
    [entry] = matches;
    registry = await currentRegistry(version, frozen?.tarballBytes);
  } else {
    assert(frozen, 'Publication did not produce an auditable frozen artifact');
    const readPublic = async route => {
      const response = await githubRequest(repoPath + route, token, request);
      if (response.status === 404) return null;
      assert.equal(response.status, 200, 'GitHub Release could not be read for the audit');
      entry = json(await limitedBytes(response, 4 * maxMetadata), 'Invalid GitHub release metadata JSON');
      return entry;
    };
    publicResult = await auditGitHubOutcome(run, tag, frozen.files, notes, readPublic,
      id => verifiedReleaseOrigin(attempts, scope, id, readLog));
    registry = await currentRegistry(version, frozen.tarballBytes);
    if (registry === 'absent' && run.conclusion === 'success') {
      await auditRegistry(version, frozen.tarballBytes);
      registry = 'match';
    }
  }
  const draftsId = entry?.draft ? entry.id : undefined;
  const writes = await assessPublicationWrites(attempts, scope, readLog, draftsId);
  if (local) {
    publicResult = !entry ? { state: 'absent' } : entry.draft ? { state: 'draft', id: entry.id } :
      { state: 'matched-unattributed', ...checkGitHubRelease(entry, tag, frozen.files, notes) };
    if (entry && !entry.draft) {
      const origin = await verifiedReleaseOrigin(attempts, scope, entry.id, readLog);
      if (origin) publicResult = { ...publicResult, state: 'published', origin };
    }
  }
  const latest = await get('/actions/runs/' + runId);
  assert(latest.run_attempt === run.run_attempt && latest.status === run.status && latest.head_sha === commit &&
    readTagObject(tag, commit) === tagObject, 'Publication changed during audit');
  const details = { ...scope, version, runAttempt: run.run_attempt, archiveDigest: artifact?.digest,
    registry, github: publicResult, npmAttempt: writes.npmAttempt, npmState: writes.npmConfirmed ? 'confirmed' :
      writes.npmOwned && registry === 'match' ? 'reconciled' : writes.npm,
    workflowConclusion: run.conclusion };
  if (!local) return { ...details, verified: registry === 'match' && writes.npmOwned && publicResult.state === 'published' };
  try {
    if (publicResult.state !== 'published') assertReleaseResume(writes, draftsId);
    return { ...details, ...publicationRecovery({ jobs, artifact, registry, release: publicResult.state, writes }) };
  } catch (error) {
    if (!(error instanceof assert.AssertionError)) throw error;
    return { ...details, action: 'reconcile', reason: error.message };
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [mode, runId, ...extra] = process.argv.slice(2);
  try {
    assert(mode === undefined || mode === 'recover' && runId && !extra.length, 'Unexpected audit command');
    const local = mode === 'recover';
    const result = await inspect(process.env, local ? runId : process.env.RELEASE_RUN_ID, local);
    console.log(JSON.stringify(result));
    if (!local && !result.verified) process.exitCode = 1;
  } catch (error) {
    console.error('Release inspection failed: ' + (error instanceof assert.AssertionError ? error.message :
      'A required read or artifact check could not be completed'));
    process.exitCode = 1;
  }
}
