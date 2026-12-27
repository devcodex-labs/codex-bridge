import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, unlink, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { checkPackBytes, githubRequest, npmWriteMayHaveRun, packageName, readFrozenBuildSource, registry, registryPackage, repository,
  verifyFrozenArtifactBinding } from './release-package.mjs';
import { assertGuardedTag, localGitHubRead, readReleaseJobLog, readWaiverAnnotation, receiptLines, releaseRecovery, releaseWaiver,
  waiverReleaseNotes, waiverTagMessage } from './release-recovery.mjs';
export { assertGuardedTag } from './release-recovery.mjs';
import { assessPublicationWrites, assertNpmPublicationOrigin, assertNpmRegistryClear, assertReleaseResume, checkPriorGuard,
  checkPriorInventory, frozenNpmOrigin, frozenRecovery, frozenReleaseOnlyJobs, matchesReleaseTag, npmAttemptMayHaveWritten, npmJobEvidence, releaseInventory, releasePageBoundary,
  readFrozenNpmLatest, verifiedReleaseOrigin, verifyFrozenRecoveryExecution,
  verifyFrozenRecoveryOrigin, verifyPublicationHistory, verifyRegressionSnapshot } from './release-evidence.mjs';
export { checkReleaseWriteHistory } from './release-evidence.mjs';

const idPattern = /^[1-9][0-9]{0,15}$/;
const shaPattern = /^[0-9a-f]{40}$/;
const stableTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const valid = (pattern, value) => typeof value === 'string' && value.match(pattern)?.[0] === value;
const hash = (bytes, algorithm = 'sha256', encoding = 'hex') => createHash(algorithm).update(bytes).digest(encoding);
const repoPath = '/repos/' + repository;
const maxArchive = 64 * 1024 * 1024;
const maxMetadata = 1024 * 1024;

function historicalPublication(tag) {
  const current = tag.slice(1).split('.').map(BigInt);
  const last = [1n, 2n, 11n];
  const first = current.findIndex((value, i) => value !== last[i]);
  return first < 0 || current[first] < last[first];
}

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

async function frozenAuditSource(run, get, readLog) {
  const origin = await verifyFrozenRecoveryOrigin(get, readLog);
  const runId = String(run.id);
  await verifyFrozenRecoveryExecution({ ...frozenRecovery, runId, workflowCommit: run.head_sha }, get, origin, readLog, false);
  let githubOnly;
  if (run.id > frozenNpmOrigin.runId) {
    const success = run.conclusion === 'success';
    const jobs = await frozenReleaseOnlyJobs(run, get, success
      ? ['guard', 'regression-plan', 'regression-gate', 'build', 'release-inventory', 'release', 'publication-gate'] : []);
    const guard = jobs.find(job => job.name === 'guard');
    if (success) {
      const build = jobs.find(job => job.name === 'build');
      assert(build.steps?.some(step => step.name === 'Verify original frozen artifact' &&
        step.status === 'completed' && step.conclusion === 'success'), 'Recovery execution did not verify the original frozen build');
      assertGuardedTag(await readLog(guard.id), { ...frozenRecovery, runId });
    }
    githubOnly = { npmOrigin: frozenNpmOrigin, ...(success && { buildAttempt: 1, requiresGuard: true, guardJobId: guard.id }) };
  }
  return { runId, runAttempt: 1, tag: frozenRecovery.tag, commit: frozenRecovery.commit, workflowCommit: run.head_sha,
    frozen: true, artifact: origin.artifact, ...githubOnly };
}

export async function auditSource(env, get, readLog) {
  const runId = env.RELEASE_RUN_ID;
  assert(env.GITHUB_REPOSITORY === repository && env.GITHUB_REF === 'refs/heads/main' &&
    valid(idPattern, runId) && ['workflow_run', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME),
  'Expected a canonical audit event and numeric release run ID');
  const run = await get('/actions/runs/' + runId);
  const frozen = run.event === 'workflow_dispatch' && run.display_title === frozenRecovery.title;
  const recovery = run.event === 'workflow_dispatch' && run.head_branch === 'main' && (frozen || run.conclusion === 'success');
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
  let build, publishAttempt, waiver = false, buildAttempt, npmSuccess, reconciliationAttempt, publishOutcome;
  if (frozen && (run.conclusion !== 'success' || run.id > frozenNpmOrigin.runId)) {
    return { ...await frozenAuditSource(run, get, readLog), partial: run.conclusion !== 'success' };
  }
  const modernPublication = frozen || run.event === 'push' && !historicalPublication(run.head_branch);
  let requiresGuard = modernPublication, guardJobId, guardAttempt;
  const possibleWrites = [], unwritten = [];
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
      if (frozen) assert(!waiver && attempt === 1 && jobs.some(job => job.name === 'release-inventory' &&
        job.status === 'completed' && job.conclusion === 'success'), 'Frozen recovery publication did not pass inventory');
    }
    const guards = jobs.filter(job => job.name === 'guard' && job.status === 'completed' && job.conclusion === 'success');
    assert(guards.length <= 1, 'Ambiguous original publication guard');
    const [guard] = guards;
    if (guard) {
      guardAttempt = attempt;
      guardJobId = Number.isSafeInteger(guard.id) && guard.id > 0 && guard.run_id === run.id &&
        guard.run_attempt === attempt && guard.head_sha === run.head_sha ? guard.id : undefined;
    }
    const npm = jobs.filter(job => job.name === 'npm');
    const builds = jobs.filter(job => job.name === 'build');
    if (npm.length) {
      assert(npm.length === 1 && npm[0].status === 'completed', 'Incomplete npm job in the publishing attempt');
      const [job] = npm;
      const scopedJob = Number.isSafeInteger(job.id) && job.id > 0 && job.run_id === run.id &&
        job.run_attempt === attempt && job.head_sha === run.head_sha;
      assert(!modernPublication || scopedJob, 'Unexpected npm job identity in the publishing attempt');
      const write = job.steps?.filter(step => step.name === 'Publish through npm OIDC');
      if (modernPublication) {
        assert(job.conclusion !== 'success' || write?.length === 1, 'Successful npm job lacks its recorded publication step');
        npmWriteMayHaveRun(job);
      }
      if (job.conclusion === 'skipped') {
        assert((job.runner_id ?? 0) === 0 && (write ?? []).every(step =>
          step.status === 'completed' && step.conclusion === 'skipped'), 'Skipped npm job contradicts its audit evidence');
      }
      requiresGuard ||= !!write?.length || job.steps?.some(step => step.name === 'Verify frozen files and check npm publication') === true;
      assert(!write || write.length <= 1, 'Ambiguous npm publication step');
      const registryCheck = job.steps?.find(step => step.name === 'Verify frozen files and check npm publication');
      const failedNpm = modernPublication && !['skipped', 'success'].includes(job.conclusion);
      const interruptedRegistryCheck = modernPublication && !registryCheck && write?.[0]?.conclusion === 'skipped' ||
        registryCheck && (registryCheck.status !== 'completed' || !['success', 'skipped'].includes(registryCheck.conclusion));
      let lines;
      if ((failedNpm || write?.length && (write[0].conclusion !== 'skipped' || modernPublication && job.conclusion !== 'skipped') ||
        interruptedRegistryCheck) && readLog && scopedJob) {
        try {
          lines = receiptLines(await readLog(job.id));
          assertNpmRegistryClear(lines);
          const markers = lines.filter(line => /^Verified Bridge npm (no write|entered write) v1 /u.test(line));
          assert(write?.[0]?.conclusion !== 'skipped' || !markers.some(line => line.startsWith('Verified Bridge npm entered write v1 ')),
            'Skipped npm write step contradicts its original receipt');
          if (modernPublication && write?.[0]?.conclusion === 'success') {
            assert(markers.length === 1 && markers[0].startsWith('Verified Bridge npm entered write v1 '),
              'Successful original npm write lacks its receipt');
          }
          for (const marker of markers) possibleWrites.push({ attempt, marker,
            outcome: write?.[0]?.conclusion === 'success' ? 'confirmed' : 'unconfirmed' });
        } catch (error) {
          if (modernPublication) throw error;
        }
      }
      if (failedNpm) {
        assert(lines?.length, 'No successful npm job or verified no-write receipt in the publishing attempt');
        const bindings = new Set(lines.flatMap(line =>
          /^Verified Bridge npm (?:version (?:absent|unavailable|not-checked)|no write) v1 (\S+)$/u.exec(line)?.slice(1) ?? []));
        const [binding] = bindings;
        const skipped = step => step?.status === 'completed' && step.conclusion === 'skipped';
        const beforePreflight = !bindings.size && skipped(registryCheck) && skipped(write?.[0]);
        // Final tag and frozen artifact identity are checked in auditWriteAttempt.
        assert((beforePreflight || bindings.size === 1 && binding.startsWith([runId, attempt, run.head_sha, ''].join(':'))) &&
          !npmJobEvidence(job, lines, binding).mayHaveWritten,
        'No successful npm job or verified no-write receipt in the publishing attempt');
        if (binding) unwritten.push({ attempt, binding });
      } else if (!npmSuccess && job.conclusion !== 'skipped') {
        assert(job.conclusion === 'success', 'No successful npm job in the publishing attempt');
        npmSuccess = attempt;
        if (write?.[0]?.status === 'completed' && write[0].conclusion === 'skipped') reconciliationAttempt = attempt;
        else if (!requiresGuard && job.steps?.some(step => step.name === 'Verify frozen files and publish through npm OIDC' &&
            step.status === 'completed' && step.conclusion === 'success')) publishAttempt = attempt;
        else publishOutcome = 'unconfirmed';
      } else if (reconciliationAttempt && !publishAttempt && npmWriteMayHaveRun(job)) {
        publishOutcome = 'unconfirmed';
      }
    }
    if (builds.length && npmSuccess) {
      assert(builds.length === 1 && builds[0].status === 'completed', 'Incomplete frozen build evidence');
      if (builds[0].conclusion === 'success') {
        [build] = builds;
        assert(!modernPublication || Number.isSafeInteger(build.id) && build.id > 0 && build.run_id === run.id &&
          build.run_attempt === attempt && build.head_sha === run.head_sha, 'Unexpected frozen build identity in the publishing attempt');
        buildAttempt = attempt;
      }
    }
    if (build && publishAttempt) break;
  }
  assert(!requiresGuard || run.run_attempt <= 10, 'Original publication guard may be outside the audit lookup budget');
  assert(build, 'Publishing attempt not found within the audit lookup budget');
  let artifact;
  if (frozen) {
    assert(npmSuccess === 1 && buildAttempt === 1 && build.steps?.some(step => step.status === 'completed' &&
      step.name === 'Verify original frozen artifact' && step.conclusion === 'success'),
    'Recovery execution did not verify the original frozen build');
    artifact = (await frozenAuditSource(run, get, readLog)).artifact;
  } else artifact = await verifyFrozenArtifactBinding(run, build, get);
  const sourceRelease = frozen ? frozenRecovery : waiver ? releaseWaiver : recovery ? releaseRecovery : null;
  return { runId, runAttempt: run.run_attempt, ...(publishAttempt && { publishAttempt }),
    ...(reconciliationAttempt && { reconciliationAttempt }), ...((publishOutcome || reconciliationAttempt) &&
      { publishOutcome: publishOutcome ?? 'unconfirmed' }),
    ...(buildAttempt !== publishAttempt && { buildAttempt }), ...(possibleWrites.length && { possibleWrites }),
    ...(unwritten.length && { unwritten }),
    ...(requiresGuard && { requiresGuard, guardJobId: guardAttempt <= buildAttempt ? guardJobId : undefined }),
    ...(frozen && { frozen: true }), tag: sourceRelease ? 'v' + sourceRelease.version : run.head_branch,
    commit: sourceRelease?.commit ?? run.head_sha, ...(recovery && { workflowCommit: run.head_sha }), ...(waiver && { waiver }), artifact };
}

export function auditWriteAttempt(source, tagObject, freezeDigest) {
  const attempts = new Set(), writes = [];
  const bindingFor = attempt => [source.runId, attempt, source.commit, tagObject, source.artifact.id, freezeDigest].join(':');
  for (const receipt of source.unwritten ?? []) {
    assert(receipt.binding === bindingFor(receipt.attempt),
      'Original npm no-write receipt conflicts with the verified publication');
  }
  for (const receipt of source.possibleWrites ?? []) {
    const binding = bindingFor(receipt.attempt);
    const entered = receipt.marker === 'Verified Bridge npm entered write v1 ' + binding;
    const stoodDown = receipt.outcome !== 'confirmed' && receipt.marker === 'Verified Bridge npm no write v1 ' + binding;
    assert(!attempts.has(receipt.attempt) && (entered || stoodDown),
      'Original npm write receipt conflicts with the verified publication');
    attempts.add(receipt.attempt);
    if (entered) writes.push(receipt);
  }
  assert(writes.length <= 1, 'Multiple npm write receipts conflict with the verified publication');
  if (writes.length === 1) return { attempt: writes[0].attempt, outcome: writes[0].outcome };
  return source.publishAttempt ? { attempt: source.publishAttempt, outcome: 'confirmed' } : undefined;
}

export async function auditNpmPublication(source, scope, attempts, readLog) {
  const receipt = auditWriteAttempt(source, scope.tagObject, scope.freezeDigest);
  const history = await assessPublicationWrites(attempts, scope, readLog);
  const confirmed = receipt?.outcome === 'confirmed' && history.npmConfirmed && !history.npmUnresolved;
  return { ...receipt, outcome: confirmed ? 'confirmed' : 'unconfirmed', unresolved: history.npmUnresolved };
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
  const metadata = await registryRead('version metadata', registryPackage + '/' + version, maxMetadata, request, pause);
  return await verifyRegistryTarball(version, frozen, metadata, request, pause);
}

async function verifyRegistryTarball(version, frozen, response, request, pause) {
  const url = registry + '/' + packageName + '/-/codex-bridge-' + version + '.tgz';
  const metadata = json(response, 'Invalid registry version metadata JSON');
  const containers = [];
  for (const [token] of response.toString('utf8').matchAll(/"(?:\\[\s\S]|[^"\\])*"(?:\s*:)?|[{}\[\]]/gu)) {
    if (token === '{' || token === '[') containers.push(token === '{' ? new Set() : null);
    else if (token === '}' || token === ']') containers.pop();
    else if (token.endsWith(':')) {
      const name = JSON.parse(token.slice(0, -1));
      const keys = containers.at(-1);
      assert(keys && !keys.has(name), 'Invalid registry version metadata contains a duplicate field');
      keys.add(name);
    }
  }
  const sha256 = hash(frozen), integrity = 'sha512-' + hash(frozen, 'sha512', 'base64');
  assert(metadata?.name === packageName && metadata.version === version &&
    metadata.dist?.tarball === url && metadata.dist.integrity === integrity,
  'Registry metadata does not match the frozen tarball');
  const downloaded = await registryRead('tarball', url, frozen.length, request, pause);
  checkPackBytes({ size: frozen.length, integrity }, downloaded);
  assert(hash(downloaded) === sha256 && downloaded.equals(frozen), 'Registry bytes differ from the frozen tarball');
  return { bytes: downloaded.length, sha256, integrity };
}

function readTagObject(tag, commit) {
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
  const normalize = text => text.replaceAll('\r\n', '\n').replace(/\n+$/u, '');
  const bodyMatches = typeof entry?.body === 'string' && (draft || !historicalPublication(tag) ?
    entry.body === notes : normalize(entry.body) === normalize(notes));
  assert(entry?.tag_name === tag && entry.name === 'Codex Bridge ' + tag && entry.draft === draft &&
    entry.prerelease === false && (!draft || entry.author?.login === 'github-actions[bot]') &&
    bodyMatches &&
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

async function tagNotes(get, { tag, commit, tagObject, waiver, workflowCommit }, files) {
  const annotated = await get('/git/tags/' + tagObject);
  assert(annotated.sha === tagObject && annotated.tag === tag && annotated.object?.sha === commit &&
    annotated.object.type === 'commit' && typeof annotated.message === 'string', 'Release tag annotation differs from the frozen source');
  if (waiver) assert.equal(annotated.message.trimEnd(), waiverTagMessage, 'Historical waiver annotation changed');
  else if (workflowCommit) assert.equal(tagObject, (tag === frozenRecovery.tag ? frozenRecovery : releaseRecovery).tagObject,
    'Original recovery tag object changed');
  const authorization = readWaiverAnnotation(annotated.message, 'refs/tags/' + tag, commit);
  const waivedRun = waiver ? releaseWaiver.regressionRunId : authorization?.run;
  const notes = files.get('release-notes.md').toString('utf8') + (waivedRun ? waiverReleaseNotes(tag.slice(1), waivedRun) : '');
  return { notes, authorization };
}

export function publicationRecovery({ status, jobs, artifact, registry, release, priorWrite, firstBuild }) {
  if (status !== 'completed') return { action: 'wait' };
  const passed = name => jobs.get(name)?.conclusion === 'success';
  const canResume = name => {
    const job = jobs.get(name);
    assert(job && Number.isSafeInteger(job.id) && job.id > 0 && job.status === 'completed',
      'Cannot identify the original publication job to resume');
    return job.id;
  };
  assert(passed('guard') && passed('regression-gate'), 'Release guard or regression gate has not passed');
  if (!artifact) {
    assert(!firstBuild && !passed('build') && registry === 'absent' && release === 'absent' && !priorWrite &&
      !passed('release-inventory') && !passed('npm'), 'Missing or conflicting frozen release artifact');
    return { action: 'resume-build', job: canResume('build') };
  }
  assert(firstBuild || passed('build'), 'Original frozen build did not pass');
  if (registry === 'match' && release === 'match') return { action: 'verify' };
  assert(passed('build'), 'The latest build dependency did not succeed; the original frozen artifact requires reconciliation');
  if (registry === 'absent') {
    assert(release === 'absent' && !priorWrite && !passed('npm'), 'Earlier npm write or release requires reconciliation');
    return { action: 'resume-inventory', job: canResume('release-inventory') };
  }
  assert(registry === 'match', 'Unverified npm version');
  assert(['absent', 'draft'].includes(release), 'Unverified GitHub Release');
  if (passed('npm')) return { action: 'resume-release', job: canResume('release') };
  assert(priorWrite && release === 'absent', 'Incomplete npm publication evidence');
  return { action: 'resume-inventory', job: canResume('release-inventory') };
}

export async function currentRegistry(version, tarballBytes, request = fetch, pause = sleep) {
  assert(valid(stableTag, 'v' + version), 'Invalid audit version');
  const response = await request(registryPackage + '/' + version, {
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20_000)
  });
  if (response.status !== 200 || !tarballBytes) await response.body?.cancel();
  if (response.status === 404) return 'absent';
  assert(response.status === 200 && tarballBytes, 'Cannot reconcile the npm version with the original artifact');
  const metadata = await limitedBytes(response, maxMetadata);
  await verifyRegistryTarball(version, tarballBytes, metadata, request, pause);
  return 'match';
}

export async function inspectFrozenWrites(source, frozen, notes, get, readLog, findRelease, readRegistry = currentRegistry) {
  const { runId, workflowCommit, tag, commit, artifact } = source;
  const scope = { runId, commit, tagObject: frozenRecovery.tagObject, artifactId: artifact.id, freezeDigest: frozen.freezeDigest };
  assert(scope.freezeDigest === frozenRecovery.freezeDigest, 'Original frozen file index changed');
  const attempts = (await verifyPublicationHistory(runId, workflowCommit, 1, get)).map(attempt => attempt.jobs);
  const [registry, release] = await Promise.allSettled([
    readRegistry(frozenRecovery.version, frozen.tarballBytes), findRelease(tag)
  ]);
  let github = { state: 'unresolved' }, draftId;
  if (release.status === 'fulfilled') {
    const { entry, draftsVisible } = release.value;
    if (!entry) github = { state: draftsVisible ? 'absent' : 'public-absent' };
    else {
      try {
        const checked = checkGitHubRelease(entry, tag, frozen.files, notes, entry.draft);
        if (entry.draft) {
          draftId = entry.id;
          github = { state: 'draft', ...checked };
        } else {
          const owner = await verifiedReleaseOrigin(attempts, scope, entry.id, readLog);
          github = { state: owner ? 'published' : 'matched-unattributed', ...checked, ...(owner && { origin: owner }) };
        }
      } catch { github = { state: 'unresolved' }; }
    }
  }
  let writes = { npm: source.npmOrigin ? 'confirmed' : 'unknown', create: 'unknown', publish: 'unknown' };
  const checkGuard = async () => {
    const guard = attempts[0].find(job => job.name === 'guard' && job.conclusion === 'success');
    assert(guard, 'Recovery writes have no verified guard');
    assertGuardedTag(await readLog(guard.id), { ...scope, tag });
  };
  // A Release conflict must not erase an independently confirmed npm write.
  if (!source.npmOrigin) try {
    await checkPriorGuard(attempts[0], readLog);
    await checkPriorInventory(attempts[0], readLog);
    let confirmed = false;
    const possible = await npmAttemptMayHaveWritten(attempts[0], scope, readLog, wrote => { confirmed = wrote; });
    if (possible) await checkGuard();
    writes.npm = confirmed ? 'confirmed' : possible ? 'unknown' : 'unexecuted';
  } catch { /* Keep the npm result unresolved. */ }
  try {
    const history = await assessPublicationWrites(attempts, scope, readLog, draftId, !!source.npmOrigin);
    if ([history.create, history.publish].some(state => state !== 'unexecuted')) await checkGuard();
    writes = { ...writes, create: history.create, publish: history.publish };
    if (source.npmOrigin && github.state === 'published') writes = { ...writes, create: 'confirmed', publish: 'confirmed' };
  } catch { /* Keep the GitHub result unresolved. */ }
  const run = await get('/actions/runs/' + runId);
  assert(run.head_sha === workflowCommit && run.run_attempt === 1 && run.status === 'completed',
    'Frozen recovery execution changed during audit');
  return { ...scope, registry: registry.status === 'fulfilled' ? registry.value : 'unresolved', github, writes,
    ...(source.npmOrigin && { npmOrigin: source.npmOrigin }),
    archiveDigest: artifact.digest, workflowCommit, workflowConclusion: run.conclusion, action: 'reconcile' };
}

async function recover(runId, scratch) {
  assert(valid(idPattern, runId), 'Invalid original release run ID');
  const get = async resource => (await localGitHubRead(repoPath + resource)).json();
  const run = await get('/actions/runs/' + runId);
  if (run.event === 'workflow_dispatch' && run.display_title === frozenRecovery.title) {
    if (run.status !== 'completed') return { runId, tag: frozenRecovery.tag, action: 'wait' };
    const source = await frozenAuditSource(run, get, readReleaseJobLog);
    assert.equal(readTagObject(source.tag, source.commit), frozenRecovery.tagObject, 'Frozen recovery tag changed');
    const frozen = await readFrozen(source.tag, source.commit, () => auditArchive(source.artifact, 'local-gh', (url, options) =>
      new URL(url).origin === 'https://api.github.com' ? localGitHubRead(url) : fetch(url, options)), scratch);
    const { notes } = await tagNotes(get, { ...source, tagObject: frozenRecovery.tagObject }, frozen.files);
    const findRelease = async tag => {
      const repo = await get('');
      assert(repo.full_name === repository && repo.permissions?.push === true, 'Draft visibility could not be verified');
      const inventory = releaseInventory();
      let boundary;
      for (let page = 1; page <= 100; page++) {
        const response = await localGitHubRead(repoPath + '/releases?per_page=100&page=' + page);
        const rows = await response.json();
        inventory.add(rows);
        boundary = releasePageBoundary(response.headers.get('link'), page, rows.length, repo.id, boundary);
        if (!boundary.next) break;
        assert(page < 100, 'Release inventory exceeds the recovery lookup budget');
      }
      const matches = inventory.records.filter(entry => matchesReleaseTag(entry, tag));
      assert(matches.length <= 1, 'Conflicting frozen recovery Release inventory');
      return { entry: matches[0], draftsVisible: true };
    };
    const result = await inspectFrozenWrites(source, frozen, notes, get, readReleaseJobLog, findRelease);
    result.latest = await readFrozenNpmLatest().catch(() => null);
    if (result.workflowConclusion === 'success' && result.registry === 'match' && result.writes.npm === 'confirmed' &&
        result.github.state === 'published') result.action = 'verify';
    return result;
  }
  const workflow = await get('/actions/workflows/publish.yml');
  assert(String(run.id) === runId && run.event === 'push' && valid(stableTag, run.head_branch) &&
    valid(shaPattern, run.head_sha) && run.repository?.full_name === repository && Number.isSafeInteger(run.repository.id) &&
    run.head_repository?.id === run.repository.id && workflow.state === 'active' && run.path === workflow.path &&
    run.workflow_id === workflow.id && run.path === '.github/workflows/publish.yml' &&
    Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0 && run.run_attempt <= 10,
  'Invalid canonical publication recovery run');
  const tag = run.head_branch, version = tag.slice(1), commit = run.head_sha;
  const tagObject = readTagObject(tag, commit);
  const identity = { runId, attempt: run.run_attempt, tag, commit, tagObject };
  if (run.status !== 'completed') return { ...identity, action: 'wait' };
  const jobs = new Map();
  const publicationAttempts = [];
  let firstBuild, originalGuard;
  for (let attempt = 1; attempt <= run.run_attempt; attempt++) {
    const base = '/actions/runs/' + runId + '/attempts/' + attempt;
    const scope = await get(base);
    assert(scope.id === run.id && scope.run_attempt === attempt && scope.status === 'completed' &&
      scope.head_sha === commit && scope.head_branch === tag && scope.workflow_id === run.workflow_id &&
      scope.repository?.id === run.repository.id && scope.head_repository?.id === run.repository.id &&
      scope.event === 'push' && scope.path === run.path, 'Recovery attempt changed identity');
    const page = await get(base + '/jobs?per_page=100');
    assert(Array.isArray(page.jobs) && page.total_count === page.jobs.length && page.jobs.length <= 100,
      'Incomplete publication job inventory');
    const names = new Set();
    for (const job of page.jobs) {
      assert(job.run_id === run.id && job.run_attempt === attempt && job.head_sha === commit &&
        job.status === 'completed' && !names.has(job.name), 'Invalid or duplicate release job evidence');
      names.add(job.name);
      jobs.set(job.name, job);
      if (!firstBuild && job.name === 'build' && job.conclusion === 'success') firstBuild = job;
      if (!originalGuard && job.name === 'guard' && job.conclusion === 'success') originalGuard = job;
    }
    publicationAttempts.push(page);
  }
  assert(originalGuard && Number.isSafeInteger(originalGuard.id) && originalGuard.id > 0 &&
    (!firstBuild || originalGuard.run_attempt <= firstBuild.run_attempt), 'Original publication guard is unverified');
  assertGuardedTag(readReleaseJobLog(originalGuard.id), identity);
  const attempts = await verifyPublicationHistory(runId, commit, publicationAttempts.length, get, publicationAttempts);
  const listing = await get('/actions/runs/' + runId + '/artifacts?name=verified-release&per_page=100');
  assert(Array.isArray(listing.artifacts) && listing.total_count === listing.artifacts.length && listing.total_count <= 1,
    'Ambiguous frozen release artifact');
  let artifact, frozen, release = 'absent', draftId;
  if (listing.total_count) {
    assert(firstBuild, 'Cannot bind the existing artifact to a successful build');
    artifact = await verifyFrozenArtifactBinding(run, firstBuild, get);
    frozen = await readFrozen(tag, commit, () => auditArchive(artifact, 'local-gh', (url, options) =>
      new URL(url).origin === 'https://api.github.com' ? localGitHubRead(url) : fetch(url, options)), scratch);
  }
  const repo = await get('');
  assert(repo.id === run.repository.id && repo.full_name === repository && repo.permissions?.push === true,
    'Draft visibility could not be verified for the recovery operator');
  let existing;
  const notes = frozen && (await tagNotes(get, { tag, commit, tagObject }, frozen.files)).notes;
  const inventory = releaseInventory(records => {
    for (const item of records.filter(item => matchesReleaseTag(item, tag))) {
      assert(!existing && frozen, 'Conflicting release inventory or missing frozen artifact');
      checkGitHubRelease(item, tag, frozen.files, notes, item.draft);
      existing = item;
      release = item.draft ? 'draft' : 'match';
      if (item.draft) draftId = item.id;
    }
  });
  let boundary;
  for (let page = 1; page <= 100; page++) {
    const response = await localGitHubRead(repoPath + '/releases?per_page=100&page=' + page);
    const records = await response.json();
    inventory.add(records);
    boundary = releasePageBoundary(response.headers.get('link'), page, records.length, repo.id, boundary);
    if (!boundary.next) break;
    assert(page < 100, 'Release inventory exceeds the recovery lookup budget');
  }
  const registry = await currentRegistry(version, frozen?.tarballBytes);
  const scope = { ...identity, artifactId: artifact?.id, freezeDigest: frozen?.freezeDigest };
  const readLog = async id => (await localGitHubRead(repoPath + '/actions/jobs/' + id + '/logs')).text();
  const writes = await assessPublicationWrites(attempts.map(attempt => attempt.jobs), scope, readLog, draftId);
  const priorWrite = writes.npm !== 'unexecuted';
  let plan;
  if (registry === 'match' && release === 'match') {
    plan = publicationRecovery({ status: run.status, jobs, artifact, registry, release, priorWrite, firstBuild });
  } else {
    try {
      if (registry === 'match') assertNpmPublicationOrigin(writes);
      assertReleaseResume(writes, draftId);
      plan = publicationRecovery({ status: run.status, jobs, artifact, registry, release, priorWrite, firstBuild });
    } catch (error) {
      if (error.code !== 'ERR_ASSERTION') throw error;
      plan = { action: 'reconcile', reason: error.message, writes };
    }
  }
  let renewal;
  if (plan.action.startsWith('resume-')) {
    const gate = jobs.get('regression-gate');
    assert(gate?.conclusion === 'success' && Number.isSafeInteger(gate.id) && gate.id > 0, 'Original regression gate is unverified');
    const prefix = 'Verified Bridge regression evidence v1 ';
    const receipts = receiptLines(await readLog(gate.id)).filter(line => line.startsWith(prefix));
    assert(receipts.length === 1, 'Missing original regression gate snapshot');
    renewal = await verifyRegressionSnapshot(json(receipts[0].slice(prefix.length), 'Invalid original regression snapshot'),
      { version, commit, runId, artifactId: artifact?.id, freezeDigest: frozen?.freezeDigest,
        beforeBuild: plan.action === 'resume-build' }, get);
  }
  const latest = await get('/actions/runs/' + runId);
  assert(latest.run_attempt === run.run_attempt && latest.status === run.status && latest.head_sha === commit &&
    readTagObject(tag, commit) === tagObject, 'Release scope changed during recovery inspection');
  return { ...identity, registry, release, ...(artifact && { artifactId: artifact.id, freezeDigest: frozen.freezeDigest }),
    ...(renewal && { renewal }),
    ...plan };
}

async function main(env) {
  const get = async resource => {
    const response = await githubRequest(repoPath + resource, env.GH_TOKEN);
    assert(response.ok, 'GitHub audit metadata request failed (HTTP ' + response.status + ')');
    return json(await limitedBytes(response, 4 * maxMetadata), 'Invalid GitHub audit metadata JSON');
  };
  const logs = new Map();
  const readLog = id => {
    if (!logs.has(id)) logs.set(id, readReleaseJobLog(id, env.GH_TOKEN));
    return logs.get(id);
  };
  const source = await auditSource(env, get, readLog);
  const { artifact, tag, commit, workflowCommit, waiver, runId, runAttempt, buildAttempt,
    reconciliationAttempt, publishOutcome } = source;
  const tagObject = readTagObject(tag, commit);
  if (source.requiresGuard) {
    assert(Number.isSafeInteger(source.guardJobId) && source.guardJobId > 0, 'Original publication guard is unverified');
    assertGuardedTag(await readLog(source.guardJobId), { runId, tag, commit, tagObject });
  }
  const { files, tarballBytes, freezeDigest } = await readFrozen(tag, commit, () => auditArchive(artifact, env.GH_TOKEN), env.RUNNER_TEMP);
  if (source.frozen) assert.equal(freezeDigest, frozenRecovery.freezeDigest, 'Original frozen file index changed');
  const { authorization, notes } = await tagNotes(get, { ...source, tagObject }, files);
  if (source.partial) {
    const result = await inspectFrozenWrites(source, { files, tarballBytes, freezeDigest }, notes, get, readLog, async tag => {
      const response = await githubRequest(repoPath + '/releases/tags/' + tag, env.GH_TOKEN);
      if (response.status === 404) return { draftsVisible: false };
      assert.equal(response.status, 200, 'GitHub public Release could not be read');
      return { entry: json(await limitedBytes(response, 4 * maxMetadata), 'Invalid GitHub release metadata JSON'),
        draftsVisible: false };
    });
    assert(readTagObject(tag, commit) === tagObject, 'Release tag changed during the audit');
    console.log(JSON.stringify({ ...result, latest: await readFrozenNpmLatest().catch(() => null) }));
    process.exitCode = 1;
    return;
  }
  const version = tag.slice(1);
  const result = await auditRegistry(version, tarballBytes);
  const latest = source.npmOrigin ? await readFrozenNpmLatest().catch(() => null) : undefined;
  const run = await get('/actions/runs/' + runId);
  assert(run.head_sha === (workflowCommit ?? commit) && run.run_attempt === runAttempt && run.status === 'completed',
    'Publication run changed during the audit');
  const modern = !historicalPublication(tag);
  const scope = { runId, commit, tagObject, artifactId: artifact.id, freezeDigest };
  const attempts = modern
    ? (await verifyPublicationHistory(runId, workflowCommit ?? commit, runAttempt, get)).map(attempt => attempt.jobs)
    : [];
  const write = source.npmOrigin ? { outcome: 'confirmed' } : modern
    ? await auditNpmPublication(source, scope, attempts, readLog)
    : auditWriteAttempt(source, tagObject, freezeDigest);
  const attribute = modern ? id => verifiedReleaseOrigin(attempts, scope, id, readLog) : undefined;
  const github = await auditGitHubOutcome(run, tag, files, notes, async route => {
    const response = await githubRequest(repoPath + route, env.GH_TOKEN);
    if (response.status === 404) return null;
    assert(response.status === 200, 'GitHub Release could not be read for the audit');
    return json(await limitedBytes(response, 4 * maxMetadata), 'Invalid GitHub release metadata JSON');
  }, attribute);
  assert(readTagObject(tag, commit) === tagObject, 'Release tag changed during the audit');
  console.log(JSON.stringify({ version, runId, runAttempt, publishAttempt: write?.attempt, buildAttempt, reconciliationAttempt,
    publishOutcome: write?.outcome ?? publishOutcome, ...(write?.unresolved && { npmUnresolved: true }),
    ...(source.npmOrigin && { npmOrigin: source.npmOrigin, latest }),
    commit, workflowCommit,
    waiver: authorization ?? waiver, tagObject, artifactId: artifact.id, github, workflowConclusion: run.conclusion,
    archiveDigest: artifact.digest, freezeDigest, ...result }));
  if (modern && (write?.outcome !== 'confirmed' || github.state !== 'published')) {
    console.error('Audit requires reconciliation of the original publication writes');
    process.exitCode = 1;
  }
}

async function reuseFrozenBuild(env) {
  const artifact = await readFrozenBuildSource(env);
  const { freezeDigest } = await readFrozen(frozenRecovery.tag, frozenRecovery.commit,
    () => auditArchive(artifact, env.GH_TOKEN), env.RUNNER_TEMP);
  assert.equal(freezeDigest, frozenRecovery.freezeDigest, 'Original frozen file index changed');
  await appendFile(env.GITHUB_OUTPUT, 'artifact_id=' + artifact.id + '\ndigest=' + freezeDigest + '\n');
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [mode, ...args] = process.argv.slice(2);
  try {
    if (mode === 'recover' && args.length === 1) console.log(JSON.stringify(await recover(args[0], process.env.RUNNER_TEMP ?? '/tmp')));
    else if (mode === 'reuse-frozen-build' && !args.length) await reuseFrozenBuild(process.env);
    else if (mode === undefined) await main(process.env);
    else assert.fail('Unexpected release verification command or arguments');
  } catch (error) {
    // Never print HTTP responses, signed URLs, child output, or token-bearing options.
    const failure = mode === 'reuse-frozen-build' ? 'Frozen build verification failed: ' : 'npm audit failed: ';
    console.error(failure + (error.code === 'ERR_ASSERTION' ||
      /^(?:Registry verification pending:|Invalid (?:GitHub|registry|frozen) |GitHub audit metadata request failed)/.test(error.message)
      ? error.message : 'A required read or artifact check could not be completed'));
    process.exitCode = 1;
  }
}
