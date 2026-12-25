import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, unlink, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { checkPackBytes, githubRequest, packageName, registry, registryPackage, repository } from './release-package.mjs';
import { releaseRecovery, releaseWaiver, waiverTagMessage } from './release-recovery.mjs';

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

export async function auditSource(env, get) {
  const runId = env.RELEASE_RUN_ID;
  assert(env.GITHUB_REPOSITORY === repository && env.GITHUB_REF === 'refs/heads/main' &&
    valid(idPattern, runId) && ['workflow_run', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME),
  'Expected a canonical audit event and numeric release run ID');
  const run = await get('/actions/runs/' + runId);
  const recovery = run.event === 'workflow_dispatch' && run.head_branch === 'main' && run.conclusion === 'success';
  assert(String(run.id) === runId && run.repository?.full_name === repository &&
    Number.isSafeInteger(run.repository.id) && run.head_repository?.id === run.repository.id &&
    run.path === '.github/workflows/publish.yml' && run.status === 'completed' &&
    (recovery || run.event === 'push' && valid(stableTag, run.head_branch)) && valid(shaPattern, run.head_sha) &&
    Number.isSafeInteger(run.run_attempt) && run.run_attempt >= 1,
  'Run is not a completed canonical stable tag publication');
  if (env.GITHUB_EVENT_NAME === 'workflow_run') {
    assert(String(run.run_attempt) === env.EXPECTED_ATTEMPT && run.head_sha === env.EXPECTED_RELEASE_SHA,
      'Workflow completion event is stale or does not match the release run');
  }

  // A release-only rerun can reuse the previous build and npm job.
  let build, publishAttempt, waiver = false;
  for (let attempt = run.run_attempt; attempt >= Math.max(1, run.run_attempt - 9); attempt--) {
    const { jobs, total_count: total } = await get('/actions/runs/' + runId + '/attempts/' + attempt + '/jobs?per_page=100');
    assert(Array.isArray(jobs) && jobs.length === total && total <= 100, 'Release job inventory is incomplete');
    if (recovery && attempt === run.run_attempt) {
      assert(['guard', 'regression-gate', 'release', 'publication-gate'].every(name =>
        jobs.filter(job => job.name === name && job.status === 'completed' && job.conclusion === 'success').length === 1),
      'Recovery audit requires the completed recovery publication gates');
      const tagJobs = jobs.filter(job => job.name === 'waiver-tag');
      assert(tagJobs.length <= 1 && tagJobs.every(job => job.status === 'completed' && ['success', 'skipped'].includes(job.conclusion)),
        'Unexpected waiver tag job');
      waiver = tagJobs[0]?.conclusion === 'success';
      if (waiver) assert(attempt === 1, 'Expected the initial waived publication');
    }
    const npm = jobs.filter(job => job.name === 'npm');
    if (!npm.length) continue;
    const builds = jobs.filter(job => job.name === 'build');
    assert(npm.length === 1 && npm[0].status === 'completed' && npm[0].conclusion === 'success',
      'No successful npm job in the publishing attempt');
    assert(builds.length === 1 && builds[0].status === 'completed' && builds[0].conclusion === 'success',
      'No successful frozen build in the publishing attempt');
    [build] = builds;
    publishAttempt = attempt;
    break;
  }
  assert(build, 'Publishing attempt not found within the audit lookup budget');
  const listing = await get('/actions/runs/' + runId + '/artifacts?name=verified-release&per_page=100');
  assert(listing.total_count === 1 && listing.artifacts?.length === 1, 'Expected one original frozen release artifact');
  const [listed] = listing.artifacts;
  assert(valid(idPattern, String(listed.id)), 'Invalid original artifact ID');
  const artifact = await get('/actions/artifacts/' + listed.id);
  const source = artifact.workflow_run;
  const created = Date.parse(artifact.created_at);
  assert(artifact.id === listed.id && artifact.digest === listed.digest && artifact.name === 'verified-release' &&
    artifact.expired === false && Date.parse(artifact.expires_at) > Date.now() &&
    valid(/^sha256:[0-9a-f]{64}$/, artifact.digest) && Number.isSafeInteger(artifact.size_in_bytes) &&
    artifact.size_in_bytes > 0 && artifact.size_in_bytes <= maxArchive &&
    String(source?.id) === runId && source.repository_id === run.repository.id &&
    source.head_repository_id === run.repository.id && source.head_branch === run.head_branch &&
    source.head_sha === run.head_sha && created >= Date.parse(build.started_at) && created <= Date.parse(build.completed_at),
  'Frozen artifact does not belong to the successful publishing attempt');
  const sourceRelease = waiver ? releaseWaiver : recovery ? releaseRecovery : null;
  return { runId, runAttempt: run.run_attempt, publishAttempt, tag: sourceRelease ? 'v' + sourceRelease.version : run.head_branch,
    commit: sourceRelease?.commit ?? run.head_sha, ...(recovery && { workflowCommit: run.head_sha }), ...(waiver && { waiver }), artifact };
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

async function registryRead(phase, url, limit, request, pause) {
  let status;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const response = await request(url, { redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(25_000) });
      status = response.status;
      if (status === 200) return await limitedBytes(response, limit);
      await response.body?.cancel();
      assert([404, 429, 500, 502, 503, 504].includes(status), 'Unexpected npm registry HTTP status ' + status);
    } catch (error) {
      if (!['TimeoutError', 'AbortError'].includes(error?.name) &&
        !['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']
          .includes(error?.cause?.code ?? error?.code)) throw error;
      status = 'transport error';
    }
    console.log('npm audit ' + phase + ' attempt ' + attempt + '/5: ' + status);
    if (attempt < 5) await pause(2000 * 2 ** (attempt - 1));
  }
  throw new Error('Registry verification pending: ' + phase + ' retry budget exhausted (' + status + ')');
}

export async function auditRegistry(version, frozen, request = fetch, pause = sleep) {
  assert(valid(stableTag, 'v' + version), 'Invalid audit version');
  const url = registry + '/' + packageName + '/-/codex-bridge-' + version + '.tgz';
  const metadata = json(await registryRead('version metadata', registryPackage + '/' + version, maxMetadata, request, pause),
    'Invalid registry version metadata JSON');
  const sha256 = hash(frozen), integrity = 'sha512-' + hash(frozen, 'sha512', 'base64');
  assert(metadata?.name === packageName && metadata.version === version &&
    metadata.dist?.tarball === url && metadata.dist.integrity === integrity,
  'Registry metadata does not match the frozen tarball');
  const downloaded = await registryRead('tarball', url, frozen.length, request, pause);
  checkPackBytes({ size: frozen.length, integrity }, downloaded);
  assert(hash(downloaded) === sha256 && downloaded.equals(frozen), 'Registry bytes differ from the frozen tarball');
  return { bytes: downloaded.length, sha256, integrity };
}

async function main(env) {
  const get = async resource => {
    const response = await githubRequest(repoPath + resource, env.GH_TOKEN);
    assert(response.ok, 'GitHub audit metadata request failed (HTTP ' + response.status + ')');
    return json(await limitedBytes(response, 4 * maxMetadata), 'Invalid GitHub audit metadata JSON');
  };
  const { artifact, tag, commit, workflowCommit, waiver, runId, runAttempt, publishAttempt } = await auditSource(env, get);
  const tagRef = 'refs/tags/' + tag;
  const readTag = () => checkTagRefs(execFileSync('git', ['ls-remote', '--exit-code',
    'https://github.com/' + repository + '.git', tagRef, tagRef + '^{}'],
  { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] }), tag, commit);
  const tagObject = readTag();
  if (waiver) {
    const annotated = await get('/git/tags/' + tagObject);
    assert(annotated.sha === tagObject && annotated.tag === tag && annotated.object?.sha === commit &&
      annotated.object.type === 'commit' && annotated.message?.trimEnd() === waiverTagMessage,
    'Waiver annotation does not match the frozen tag');
  } else if (workflowCommit) assert.equal(tagObject, releaseRecovery.tagObject, 'Original recovery tag object changed');
  const dir = await mkdtemp(path.join(env.RUNNER_TEMP, 'bridge-npm-audit-'));
  const zip = path.join(dir, 'artifact.zip');
  try {
    await writeFile(zip, await auditArchive(artifact, env.GH_TOKEN), { flag: 'wx' });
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
    const result = await auditRegistry(version, tarballBytes);
    assert(readTag() === tagObject, 'Release tag changed during the audit');
    console.log(JSON.stringify({ version, runId, runAttempt, publishAttempt, commit, workflowCommit, waiver, tagObject, artifactId: artifact.id,
      archiveDigest: artifact.digest, freezeDigest, ...result }));
  } finally {
    await unlink(zip).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(dir);
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try { await main(process.env); } catch (error) {
    // Never print HTTP responses, signed URLs, child output, or token-bearing options.
    console.error('npm audit failed: ' + (error.code === 'ERR_ASSERTION' ||
      /^(?:Registry verification pending:|Invalid (?:GitHub|registry|frozen) |GitHub audit metadata request failed)/.test(error.message)
      ? error.message : 'A required read or artifact check could not be completed'));
    process.exitCode = 1;
  }
}
