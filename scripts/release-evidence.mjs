import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const positiveId = value => Number.isSafeInteger(value) && value > 0;
const shaPattern = /^[a-f0-9]{40}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
const repository = 'devcodex-labs/codex-bridge';
const repoApi = 'https://api.github.com/repos/' + repository;
export const frozenRecovery = Object.freeze({
  version: '1.2.12', tag: 'v1.2.12', title: 'Recover frozen v1.2.12',
  commit: '618988251ca58e472e393271f8968b01795424a8', tagObject: '7be91bef5794b30b63891d943c0321a48feeb5a2',
  runId: 52118572224, attempt: 2, guardJob: 161157876523, gateJob: 161158082979, buildJob: 161158192623,
  regressionRun: 52117646484, artifactId: 17979947217,
  archiveDigest: 'sha256:9357ade44706d60797e1029c9a7a23e11dde26802d78fa7196d35ac2fe79aad2',
  freezeDigest: 'bff2bc8963ff69bed68b117662eae35ba291a67280ed80f92eeb235eedf20dc9'
});
const failedFrozenDispatch = Object.freeze({
  id: 52143915698, sha: '3dfdb63320e5389a4289c72968881970097951b6', actor: 175696301
});
export const frozenNpmOrigin = Object.freeze({
  runId: 52148360054, attempt: 1, jobId: 161254038318,
  workflowCommit: '1edde62744b29b1ee98df8698776b4ef80815a73'
});

export async function readFrozenNpmLatest(request = fetch) {
  const response = await request('https://registry.npmjs.org/-/package/@devcodex%2fcodex-bridge/dist-tags', {
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000)
  });
  assert(response.status === 200, 'Could not read npm dist-tags');
  const { latest } = await response.json();
  assert(typeof latest === 'string' && /^[0-9][0-9A-Za-z.+-]{0,127}$/u.test(latest), 'Invalid npm latest version');
  return latest;
}

export async function assertFrozenNpmLatest() {
  assert(await readFrozenNpmLatest() === frozenRecovery.version, 'Frozen npm version is no longer latest');
}

export async function readHostedJobLog(id, token, request = fetch) {
  assert(positiveId(Number(id)) && String(Number(id)) === String(id) && typeof token === 'string' && token.trim(),
    'Invalid authenticated publication log request');
  const signal = AbortSignal.timeout(25_000);
  let response = await request(repoApi + '/actions/jobs/' + id + '/logs', {
    method: 'GET', redirect: 'manual', signal,
    headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' }
  });
  if (response.status === 302) {
    const location = response.headers.get('location');
    assert(URL.canParse(location ?? ''), 'Missing publication log storage destination');
    const url = new URL(location);
    assert(url.protocol === 'https:' && !url.username && !url.password && !url.hash && !url.port &&
      (url.hostname.endsWith('.blob.core.windows.net') || url.hostname.endsWith('.actions.githubusercontent.com')),
    'Unexpected publication log storage destination');
    response = await request(url.href, { method: 'GET', redirect: 'error', signal });
  }
  assert(response.status === 200 && response.body, 'Publication log could not be read');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    assert(size <= 8 * 1024 * 1024, 'Publication log exceeds the size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export async function verifyFrozenRecoveryOrigin(read, readLog) {
  const scope = frozenRecovery, base = '/actions/runs/' + scope.runId;
  const workflow = await read('/actions/workflows/publish.yml');
  const run = await read(base);
  const repositoryId = run.repository?.id;
  const matches = row => row.id === scope.runId && row.event === 'push' &&
    row.workflow_id === workflow.id && row.path === '.github/workflows/publish.yml' &&
    row.head_branch === scope.tag && row.head_sha === scope.commit &&
    row.repository?.id === repositoryId && row.repository?.full_name === repository &&
    row.head_repository?.id === repositoryId && row.status === 'completed' && row.conclusion === 'failure';
  assert(workflow.path === '.github/workflows/publish.yml' && workflow.state === 'active' &&
    positiveId(workflow.id) && positiveId(repositoryId) && matches(run) && run.run_attempt === scope.attempt,
  'Original frozen recovery run changed');
  const competing = await read('/actions/workflows/publish.yml/runs?event=push&branch=' + scope.tag + '&per_page=100');
  assert(competing.total_count === 1 && competing.workflow_runs?.length === 1 && matches(competing.workflow_runs[0]) &&
    competing.workflow_runs[0].run_attempt === scope.attempt, 'Competing original tag publication');
  for (let attempt = 1; attempt <= scope.attempt; attempt++) {
    const row = await read(base + '/attempts/' + attempt);
    assert(matches(row) && row.run_attempt === attempt, 'Original frozen recovery attempt changed');
  }
  const attempts = (await verifyPublicationHistory(scope.runId, scope.commit, scope.attempt, read)).map(row => row.jobs);
  const [first, retry] = attempts;
  const prerequisites = ['guard', 'regression-gate', 'build'];
  for (const jobs of attempts) {
    const expected = { 'release-inventory': 'failure', npm: 'skipped', release: 'skipped', 'publication-gate': 'failure' };
    assert(Object.entries(expected).every(([name, conclusion]) => jobs.some(job => job.name === name && job.conclusion === conclusion)),
      'Original publication did not stop at inventory before both writes');
  }
  for (const name of prerequisites) {
    const original = first.find(job => job.name === name);
    const inherited = retry.find(job => job.name === name);
    assert(original?.conclusion === 'success' && (!inherited || inherited.conclusion === 'success' &&
      inherited.started_at === original.started_at && inherited.completed_at === original.completed_at &&
      inherited.runner_id === original.runner_id), 'Original successful prerequisite was not reused');
  }
  const build = first.find(job => job.name === 'build');
  assert(build.id === scope.buildJob && first.some(job => job.id === scope.guardJob && job.name === 'guard') &&
    first.some(job => job.id === scope.gateJob && job.name === 'regression-gate'), 'Original frozen build, guard or gate identity changed');
  const receipts = receiptLines(await readLog(scope.guardJob)).filter(line => line.startsWith('Verified Bridge guarded release v1 '));
  assert(receipts.length === 1 && receipts[0] ===
    'Verified Bridge guarded release v1 ' + [scope.runId, scope.commit, scope.tagObject, scope.version].join(':'),
  'Original guarded tag receipt differs');
  const writes = await assessPublicationWrites(attempts, scope, readLog);
  assert([writes.npm, writes.create, writes.publish].every(state => state === 'unexecuted'),
    'Original release has an observed or unresolved write');
  const listing = await read(base + '/artifacts?name=verified-release&per_page=100');
  const artifact = await read('/actions/artifacts/' + scope.artifactId);
  const source = artifact.workflow_run;
  assert(listing.total_count === 1 && listing.artifacts?.length === 1 && listing.artifacts[0].id === scope.artifactId &&
    listing.artifacts[0].digest === scope.archiveDigest && artifact.id === scope.artifactId && artifact.name === 'verified-release' &&
    artifact.digest === scope.archiveDigest && artifact.expired === false && Date.parse(artifact.expires_at) > Date.now() &&
    positiveId(artifact.size_in_bytes) && artifact.size_in_bytes <= 64 * 1024 * 1024 &&
    source?.id === run.id && source.repository_id === repositoryId && source.head_repository_id === repositoryId &&
    source.head_branch === scope.tag && source.head_sha === scope.commit &&
    Date.parse(artifact.created_at) >= Date.parse(build.started_at) &&
    Date.parse(artifact.created_at) <= Date.parse(build.completed_at), 'Original frozen artifact changed');
  const ref = await read('/git/ref/tags/' + scope.tag);
  const tag = await read('/git/tags/' + scope.tagObject);
  assert(ref.ref === 'refs/tags/' + scope.tag && ref.object?.type === 'tag' && ref.object.sha === scope.tagObject &&
    tag.sha === scope.tagObject && tag.tag === scope.tag && tag.object?.type === 'commit' && tag.object.sha === scope.commit,
  'Original frozen release tag changed');
  const latest = await read(base);
  assert(matches(latest) && latest.run_attempt === scope.attempt, 'Original run changed during recovery verification');
  return { artifact, workflow, repositoryId };
}

async function verifyUnwrittenFrozenDispatch(row, read, readLog, canonical) {
  const past = failedFrozenDispatch;
  const base = '/actions/runs/' + past.id;
  const exact = run => canonical(run) && run.id === past.id && run.head_sha === past.sha &&
    run.actor.id === past.actor && run.status === 'completed' && run.conclusion === 'failure' &&
    run.created_at === row.created_at && run.updated_at === row.updated_at;
  assert(timestamp(row.created_at) && timestamp(row.updated_at) && Date.parse(row.created_at) <= Date.parse(row.updated_at),
    'Known unwritten recovery timestamps are invalid');
  assert(exact(row) && exact(await read(base + '/attempts/1')), 'Known unwritten recovery attempt changed');
  const expected = {
    guard: [161239010945, 'success'], 'waiver-tag': [161239012018, 'skipped'],
    'regression-plan': [161239128971, 'success'], 'regression-gate': [161239290854, 'success'],
    verify: [161239293102, 'skipped'], build: [161239460126, 'failure'],
    'publication-gate': [161239600934, 'failure'], 'release-inventory': [161239601518, 'skipped'],
    npm: [161239602313, 'skipped'], release: [161239602500, 'skipped']
  };
  const evidence = await read(base + '/attempts/1/jobs?per_page=100');
  assert(evidence.total_count === Object.keys(expected).length && evidence.jobs?.length === evidence.total_count &&
    new Set(evidence.jobs.map(job => job.name)).size === evidence.total_count &&
    evidence.jobs.every(job => {
      const binding = expected[job.name];
      return binding && job.id === binding[0] && job.conclusion === binding[1] && job.status === 'completed' &&
        job.run_id === past.id && job.run_attempt === 1 && job.head_sha === past.sha &&
        (job.conclusion === 'skipped' ? !job.runner_id && Array.isArray(job.steps) && job.steps.length === 0 : positiveId(job.runner_id));
    }), 'Known unwritten recovery job history changed');
  const all = await read(base + '/jobs?filter=all&per_page=100&page=1');
  assert(all.total_count === evidence.total_count && Array.isArray(all.jobs) && all.jobs.length === all.total_count &&
    JSON.stringify(jobEvidence(all.jobs)) === JSON.stringify(jobEvidence(evidence.jobs)),
  'Known unwritten recovery differs from the complete jobs inventory');
  const buildFailures = evidence.jobs.find(job => job.name === 'build').steps?.filter(step => step.conclusion === 'failure');
  assert(buildFailures?.length === 1 && buildFailures[0].name === 'Verify original frozen artifact' &&
    buildFailures[0].status === 'completed', 'Known frozen build failure changed');
  const log = receiptLines(await readLog(expected.build[0]));
  const warning = 'Warning: Detected unsettled top-level await at ' +
    'file:///home/runner/work/codex-bridge/codex-bridge/scripts/release-package.mjs:559';
  const exit = '##[error]Process completed with exit code 13.';
  assert(log.filter(line => line === warning).length === 1 && log.filter(line => line === exit).length === 1 &&
    log.indexOf(warning) < log.indexOf(exit), 'Known frozen build failure receipt changed');
  const guard = receiptLines(await readLog(expected.guard[0])).filter(line => line.startsWith('Verified Bridge guarded release v1 '));
  const source = frozenRecovery;
  assert(guard.length === 1 && guard[0] === 'Verified Bridge guarded release v1 ' +
    [past.id, source.commit, source.tagObject, source.version].join(':'), 'Known recovery guard receipt changed');
  const artifacts = await read(base + '/artifacts?per_page=100');
  assert(artifacts.total_count === 0 && artifacts.artifacts?.length === 0 && exact(await read(base)),
    'Known unwritten recovery result changed');
}

async function verifyFrozenNpmOrigin(row, read, readLog, canonical) {
  const { runId, attempt, jobId, workflowCommit } = frozenNpmOrigin;
  const base = '/actions/runs/' + runId;
  const exact = run => canonical(run) && run.id === runId && run.head_sha === workflowCommit &&
    run.actor.id === failedFrozenDispatch.actor && run.status === 'completed' && run.conclusion === 'failure' &&
    timestamp(run.created_at) && timestamp(run.updated_at) && run.created_at === row.created_at &&
    Date.parse(run.updated_at) >= Date.parse(run.created_at);
  const attemptRun = await read(base + '/attempts/1');
  assert(exact(row) && exact(attemptRun), 'Known npm publication dispatch changed');
  const expected = {
    guard: [161253250723, 'success'], 'waiver-tag': [161253293042, 'skipped'],
    'regression-plan': [161253364343, 'success'], 'regression-gate': [161253526087, 'success'],
    verify: [161253527853, 'skipped'], build: [161253708798, 'success'],
    'release-inventory': [161253849954, 'success'], npm: [jobId, 'success'],
    release: [161254292607, 'failure'], 'publication-gate': [161254462603, 'failure']
  };
  const evidence = await read(base + '/attempts/' + attempt + '/jobs?per_page=100');
  const { jobs, total_count: total } = evidence;
  assert(Array.isArray(jobs) && total === Object.keys(expected).length && jobs.length === total &&
    new Set(jobs.map(job => job.name)).size === total && jobs.every(job =>
      expected[job.name]?.[0] === job.id && expected[job.name][1] === job.conclusion && job.status === 'completed' &&
      job.run_id === runId && job.run_attempt === attempt && job.head_sha === workflowCommit &&
      (job.conclusion === 'skipped' ? !job.runner_id && job.steps.length === 0 : positiveId(job.runner_id))),
  'Known npm publication job history changed');
  const all = await read(base + '/jobs?filter=all&per_page=100&page=1');
  assert(all.total_count === total && Array.isArray(all.jobs) && all.jobs.length === total &&
    JSON.stringify(jobEvidence(all.jobs)) === JSON.stringify(jobEvidence(jobs)),
  'Known npm publication differs from the complete jobs inventory');
  const failures = jobs.find(job => job.name === 'release').steps?.filter(step => step.conclusion === 'failure');
  assert(failures?.length === 1 && failures[0].name === 'Publish GitHub Release from the frozen build' &&
    failures[0].status === 'completed', 'Known GitHub Release failure step changed');
  const binding = [runId, frozenRecovery.commit, frozenRecovery.tagObject, frozenRecovery.version].join(':');
  const guard = receiptLines(await readLog(expected.guard[0])).filter(line => line.startsWith('Verified Bridge guarded release v1 '));
  assert(guard.length === 1 && guard[0] === 'Verified Bridge guarded release v1 ' + binding, 'Known npm guard receipt changed');
  const history = await assessPublicationWrites([jobs], { ...frozenRecovery, runId }, readLog);
  assertNpmPublicationOrigin(history);
  assertReleaseResume(history);
  const artifacts = await read(base + '/artifacts?per_page=100');
  const latest = await read(base);
  assert(artifacts.total_count === 0 && artifacts.artifacts?.length === 0 && exact(latest) && latest.updated_at === row.updated_at,
    'Known npm publication result changed');
  return Math.max(Date.parse(latest.updated_at), Date.parse(attemptRun.updated_at));
}

export async function verifyFrozenRecoveryExecution(scope, read, origin, readLog, active = true) {
  const { runId, commit, tagObject, version, artifactId, freezeDigest, workflowCommit } = scope;
  assert(positiveId(Number(runId)) && shaPattern.test(workflowCommit) && workflowCommit !== frozenRecovery.commit &&
    commit === frozenRecovery.commit && tagObject === frozenRecovery.tagObject && version === frozenRecovery.version &&
    String(artifactId) === String(frozenRecovery.artifactId) && freezeDigest === frozenRecovery.freezeDigest,
  'Invalid frozen recovery execution binding');
  const route = '/actions/workflows/publish.yml/runs?event=workflow_dispatch&branch=main&per_page=100';
  const history = await read(route);
  assert(Array.isArray(history.workflow_runs) && history.total_count === history.workflow_runs.length &&
    history.total_count <= 100 && history.workflow_runs.every(run => typeof run.display_title === 'string'),
  'Incomplete frozen recovery dispatch history');
  const matches = history.workflow_runs.filter(run => run.display_title === frozenRecovery.title);
  const run = await read('/actions/runs/' + runId);
  const sameRepo = repo => repo?.id === origin.repositoryId && repo.full_name === repository;
  const canonical = row => row?.display_title === frozenRecovery.title && row.workflow_id === origin.workflow.id &&
    row.event === 'workflow_dispatch' && row.head_branch === 'main' && row.path === '.github/workflows/publish.yml' &&
    shaPattern.test(row.head_sha) && row.run_attempt === 1 && sameRepo(row.repository) && sameRepo(row.head_repository) &&
    row.actor?.type === 'User' && positiveId(row.actor.id) && row.triggering_actor?.id === row.actor.id;
  const past = matches.find(row => row.id === failedFrozenDispatch.id);
  const publishedNpm = matches.find(row => row.id === frozenNpmOrigin.runId);
  const next = matches.filter(row => row.id !== failedFrozenDispatch.id && row.id !== frozenNpmOrigin.runId);
  const historical = [failedFrozenDispatch.id, frozenNpmOrigin.runId].includes(run.id);
  const needsNpmHistory = next.length > 0 || run.id === frozenNpmOrigin.runId;
  assert(past && matches.length === next.length + 1 + Number(!!publishedNpm) && next.length <= 1 &&
    (!needsNpmHistory || publishedNpm) &&
    (!publishedNpm || Date.parse(publishedNpm.created_at) > Date.parse(past.updated_at)) &&
    next.every(row => canonical(row) && row.id > frozenNpmOrigin.runId && row.head_sha !== failedFrozenDispatch.sha &&
      row.head_sha !== frozenNpmOrigin.workflowCommit && row.head_sha !== frozenRecovery.commit &&
      Date.parse(row.created_at) > Date.parse(publishedNpm.updated_at)) &&
    run.id === Number(runId) && canonical(run) && run.head_sha === workflowCommit &&
    (historical ? !active && run.conclusion === 'failure' : next[0]?.id === run.id && next[0].head_sha === workflowCommit) &&
    (active ? run.status === 'in_progress' : run.status === 'completed' && conclusions.has(run.conclusion)),
  'Frozen recovery dispatch is duplicated, retried or unverified');
  await verifyUnwrittenFrozenDispatch(past, read, readLog, canonical);
  const npmCompleted = publishedNpm && await verifyFrozenNpmOrigin(publishedNpm, read, readLog, canonical);
  if (next.length) {
    const listed = next[0];
    const successor = historical ? await read('/actions/runs/' + listed.id) : run;
    assert(canonical(successor) && successor.id === listed.id && successor.head_sha === listed.head_sha &&
      successor.actor.id === listed.actor.id && timestamp(successor.created_at) && successor.created_at === listed.created_at &&
      Date.parse(successor.created_at) > npmCompleted,
    'Recovery successor timing or identity disagrees with its run record');
  }
  if (active) {
    const main = await read('/git/ref/heads/main');
    assert(main.ref === 'refs/heads/main' && main.object?.type === 'commit' && main.object.sha === workflowCommit,
      'Recovery controller is no longer the remote main');
    assert(typeof run.actor.login === 'string' && /^[A-Za-z0-9-]+$/u.test(run.actor.login), 'Invalid recovery maintainer identity');
    const permission = await read('/collaborators/' + run.actor.login + '/permission');
    assert(permission.user?.id === run.actor.id && ['admin', 'maintain'].includes(permission.role_name),
      'Frozen recovery requires repository maintenance authority');
  }
  return run;
}

export async function frozenReleaseOnlyJobs(run, read, required = []) {
  const { jobs, total_count: total } = await read('/actions/runs/' + run.id + '/attempts/1/jobs?per_page=100');
  assert(Array.isArray(jobs) && total === jobs.length && total <= 100 &&
    new Set(jobs.map(job => job.name)).size === total && jobs.every(job => positiveId(job.id) &&
      job.run_id === run.id && job.head_sha === run.head_sha && job.run_attempt === 1),
  'Incomplete GitHub-only recovery job history');
  const npm = jobs.find(job => job.name === 'npm');
  assert(npm?.status === 'completed' && npm.conclusion === 'skipped' && !npm.runner_id &&
    Array.isArray(npm.steps) && npm.steps.length === 0, 'GitHub-only recovery requires npm to be skipped');
  assert(required.every(name => jobs.some(job => job.name === name && job.status === 'completed' && job.conclusion === 'success')),
    'GitHub-only recovery did not pass the required publication gates');
  return jobs;
}
const verifyPath = '.github/workflows/verify.yml';
const recordPath = /^(?:\/actions\/runs\/\d+\/attempts\/\d+(?:\/jobs\?per_page=20&page=[1-5])?|\/check-runs\/\d+(?:\/annotations\?per_page=100)?)$/u;
const retryRecordPath = /^(\/actions\/runs\/\d+\/jobs\?filter=all&per_page=100)#attempt-([1-9]|10)$/u;
const codexResolver = 'resolve-codex';
const supplementalCodexResolver = 'verify / ' + codexResolver;
const resolvedCodexStep = 'Verify resolved Codex CLI version';
const evidenceJob = /^(?:verify \(|verify \/ verify \(|(?:verify \/ )?resolve-codex$|guard$|Authorize Apple Silicon waiver$)/u;

const targets = Object.freeze({
  'ubuntu-latest': ['linux', 'x64', 'Run npm test', 'Ubuntu native App Server smoke'],
  'windows-latest': ['win32', 'x64', 'Run npm test', 'Windows native App Server smoke'],
  'macos-15-intel': ['darwin', 'x64', 'macOS launcher regression and native launchd smoke', 'macOS native Codex and Tunnel Runtime smoke'],
  'macos-15': ['darwin', 'arm64', 'macOS launcher regression and native launchd smoke', 'macOS native Codex and Tunnel Runtime smoke']
});
export const platforms = Object.freeze(Object.keys(targets));
export const timestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value) &&
  Number.isFinite(Date.parse(value));
const conclusions = new Set(['success', 'failure', 'cancelled', 'skipped', 'timed_out', 'neutral', 'action_required', 'stale', 'startup_failure']);
const requiredSetup = ['Run actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803',
  'Run actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38', 'Verify hosted runner platform and checkout',
  'Run npm ci --ignore-scripts --no-audit --no-fund'];
const otherPublishJobs = new Set(['waiver-tag', 'guard', 'regression-plan', 'regression-gate', 'build', 'release-inventory', 'npm', 'release', 'publication-gate']);

export function matchesReleaseTag(release, tag) {
  return release.tag_name === tag || release.name === tag || release.name === 'Codex Bridge ' + tag;
}

export function releaseInventory(observe = () => {}) {
  const records = new Map();
  return {
    get records() { return [...records.values()]; },
    add(page) {
      assert(Array.isArray(page), 'Invalid GitHub release page');
      const valid = page.filter(release => release && positiveId(release.id) &&
        typeof release.tag_name === 'string' && release.tag_name.length > 0 &&
        (release.name === null || typeof release.name === 'string') &&
        typeof release.draft === 'boolean' && typeof release.prerelease === 'boolean');
      // A malformed or overlapping page cannot prove absence. Its valid rows
      // can still show a conflict that would be hidden by a later empty page.
      observe(valid);
      assert(page.length <= 100, 'Invalid GitHub release page');
      assert(valid.length === page.length, 'Invalid GitHub release record');
      for (const release of valid) {
        assert(!records.has(release.id), 'Invalid or overlapping GitHub release page');
        records.set(release.id, release);
      }
    }
  };
}

export function observedReleasePages(text, tag) {
  assert(/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(tag), 'Invalid release inventory tag');
  const matches = new Map();
  const pages = text.trimEnd().split('\n');
  let complete = pages.length <= 100;
  let lastPageSize;
  const observations = [];
  const inventory = releaseInventory(rows => observations.push(...rows));
  for (const line of pages.slice(0, 100)) {
    try {
      const page = JSON.parse(line);
      inventory.add(page);
      lastPageSize = page.length;
    } catch { complete = false; }
  }
  const targetIds = new Set(observations.filter(row => matchesReleaseTag(row, tag)).map(row => row.id));
  for (const row of observations) {
    if (!targetIds.has(row.id)) continue;
    // A row that moved away from the target still supplies evidence about
    // the same object. Identical publication facts need only one observation.
    const assets = Array.isArray(row.assets) ? row.assets.map(asset => JSON.stringify(
      [asset?.name, asset?.state, asset?.size, asset?.digest])).sort() : row.assets;
    const observation = JSON.stringify([row.id, row.tag_name, row.name, row.draft, row.prerelease, row.body,
      row.html_url, row.draft ? row.author?.login : undefined, assets]);
    if (!matches.has(observation)) matches.set(observation, row);
  }
  return { complete: complete && lastPageSize < 100, matches: [...matches.values()] };
}

export function releasePageBoundary(link, page, size, repoId, previous = { last: null, linked: false }) {
  const { last: previousLast, linked } = previous;
  assert((previousLast === null || positiveId(previousLast)) && typeof linked === 'boolean',
    'Invalid preceding release pagination evidence');
  assert(link === null || /^<[^<>]+>; rel="(?:first|prev|next|last)"(?:,\s*<[^<>]+>; rel="(?:first|prev|next|last)")*$/u.test(link),
    'Invalid GitHub release pagination header');
  const relations = new Map();
  for (const [, target, relation] of (link ?? '').matchAll(/<([^<>]+)>; rel="(first|prev|next|last)"/gu)) {
    assert(!relations.has(relation), 'Ambiguous GitHub release pagination');
    const url = new URL(target);
    const number = Number(url.searchParams.get('page'));
    assert(url.origin === 'https://api.github.com' && !url.username && !url.password && !url.hash &&
      ['/repos/' + repository + '/releases', '/repositories/' + repoId + '/releases'].includes(url.pathname) &&
      [...url.searchParams.keys()].sort().join(',') === 'page,per_page' && url.searchParams.get('per_page') === '100' &&
      positiveId(number) && url.searchParams.get('page') === String(number) &&
      (relation === 'next' ? number === page + 1 : relation === 'prev' ? number === page - 1 :
        relation === 'first' ? number === 1 : number >= page - Number(size === 0)),
    'Unexpected GitHub release pagination target');
    relations.set(relation, number);
  }
  const next = relations.get('next'), declaredLast = relations.get('last');
  const last = declaredLast ?? previousLast;
  assert(size > 0 || (!linked && next === undefined), 'Empty GitHub release page contradicts a next link');
  assert((previousLast === null || declaredLast === undefined || previousLast === declaredLast) &&
    (last === null || (next === undefined ? page <= last + Number(size === 0) : next <= last)) &&
    (declaredLast === undefined || next !== undefined || declaredLast <= page || size === 100) &&
    (last === null || page > last || size > 0),
    'Contradictory GitHub release pagination');
  // Read canonical pages in sequence. A full page or a previously declared
  // later page still needs another read when the current response omits Link.
  return { next: next !== undefined || size === 100 || (last !== null && page < last), last, linked: next !== undefined };
}

export function parseLocalGitHubResponse(bytes) {
  const crlf = bytes.indexOf('\r\n\r\n');
  const lf = bytes.indexOf('\n\n');
  const windows = crlf >= 0 && (lf < 0 || crlf < lf);
  const separator = windows ? crlf : lf;
  const header = bytes.subarray(0, separator).toString('utf8').split(/\r?\n/u);
  assert(separator > 0 && /^HTTP\/\S+ 200(?: |$)/u.test(header.shift()), 'Unverified GitHub response');
  const headers = new Headers(header.map(line => {
    const colon = line.indexOf(':');
    assert(colon > 0, 'Malformed GitHub response header');
    return [line.slice(0, colon), line.slice(colon + 1).trim()];
  }));
  return new Response(bytes.subarray(separator + (windows ? 4 : 2)), { headers });
}

export async function inspectReleaseInventoryPage(bytes, page, repoId, previous) {
  assert(positiveId(page) && page <= 100 && positiveId(repoId), 'Invalid release inventory page scope');
  const response = parseLocalGitHubResponse(bytes);
  const records = await response.json();
  if (!Array.isArray(records) || records.length > 100) return { records, next: null };
  try {
    return { records, ...releasePageBoundary(response.headers.get('link'), page, records.length, repoId, previous) };
  } catch {
    // Keep the body from the authenticated response for conflict inspection.
    return { records, next: null };
  }
}

export function checkHostedRunner(platform, environment, os, arch) {
  assert(Object.hasOwn(targets, platform) && environment === 'github-hosted' &&
    targets[platform][0] === os && targets[platform][1] === arch, 'Unexpected regression runner environment or architecture');
}

export function workflowId(workflow, path) {
  assert(positiveId(workflow?.id) && workflow.path === path && workflow.state === 'active',
    'Could not verify the active regression or publication workflow identity');
  return workflow.id;
}

export function checkRun(run, scope, workflow, path, branch) {
  const sameRepository = repo => repo?.id === scope.repositoryId && repo.full_name === repository;
  const principal = actor => positiveId(actor?.id) && ['User', 'Bot'].includes(actor.type);
  assert(positiveId(run?.id) && positiveId(run.run_attempt) && run.run_attempt <= 10 && positiveId(run.check_suite_id) &&
    run.workflow_id === workflow && run.path === path && run.event === 'push' &&
    run.head_branch === branch && run.head_sha === scope.commit &&
    sameRepository(run.repository) && sameRepository(run.head_repository) &&
    principal(run.actor) && principal(run.triggering_actor),
  'GitHub Actions run does not match the repository, workflow, push or candidate');
  if (run.status === 'completed') {
    assert(conclusions.has(run.conclusion), 'GitHub Actions run has an unknown conclusion');
  } else {
    assert(['queued', 'in_progress', 'requested', 'waiting', 'pending'].includes(run.status) && run.conclusion === null,
      'GitHub Actions run has an unknown status');
  }
}

export function inspectJobs(jobs, run, scope, main, inheritedGuard = false) {
  const byPlatform = new Map();
  const names = new Set();
  const resolver = jobs.find(job => job.name === (main ? codexResolver : supplementalCodexResolver));
  const resolutionBlocked = !!resolver && resolver.conclusion !== 'success';
  for (const job of jobs) {
    assert(typeof job.name === 'string' && !names.has(job.name) && job.run_id === run.id &&
      job.run_attempt === run.run_attempt && job.head_sha === scope.commit &&
      job.check_run_url === repoApi + '/check-runs/' + job.id,
    'Duplicate job or GitHub Actions job outside the run, attempt or candidate');
    names.add(job.name);
    if (!main && otherPublishJobs.has(job.name)) {
      if (job.name === 'waiver-tag') assert(job.status === 'completed' && job.conclusion === 'skipped', 'Waiver ran during ordinary publication');
      continue;
    }
    if ((!main && job.name === 'verify') || (resolutionBlocked && job.name === (main ? 'verify' : 'verify / verify'))) {
      assert(job.status === 'completed' && job.conclusion === 'skipped' && Array.isArray(job.steps) &&
        !job.steps.length && !positiveId(job.runner_id), 'Unexpected reusable workflow placeholder');
      continue;
    }
    const prefix = main ? 'verify (' : 'verify / verify (';
    const platform = platforms.find(name => job.name === prefix + name + ')');
    const isResolver = job === resolver;
    assert((platform || isResolver) && Array.isArray(job.labels), 'Unexpected regression job');
    const matchingLabel = job.labels.length === 1 && job.labels[0] === (isResolver ? 'ubuntu-latest' : platform);
    if (resolutionBlocked && platform) {
      assert((matchingLabel || !job.labels.length) && job.status === 'completed' && ['skipped', 'cancelled'].includes(job.conclusion) &&
        !positiveId(job.runner_id) && Array.isArray(job.steps) && !job.steps.length,
      'Platform job ran without successful Codex CLI version resolution');
      continue;
    }
    assert(matchingLabel, 'Unexpected regression runner label');
    assert(job.status === 'completed' && conclusions.has(job.conclusion) &&
      timestamp(job.started_at) && timestamp(job.completed_at) && Date.parse(job.started_at) <= Date.parse(job.completed_at) &&
      Array.isArray(job.steps), 'Regression job results are incomplete');
    const steps = new Map();
    const numbers = new Set();
    for (const step of job.steps) {
      assert(typeof step?.name === 'string' && !steps.has(step.name) && positiveId(step.number) && !numbers.has(step.number) &&
        (step.status === 'completed' ? conclusions.has(step.conclusion) :
          job.conclusion !== 'success' && ['pending', 'in_progress', 'queued'].includes(step.status) && step.conclusion === null),
      'Invalid or duplicate regression step evidence');
      steps.set(step.name, step);
      numbers.add(step.number);
    }
    assert(!steps.has(resolvedCodexStep) || resolver || run.run_attempt > 1,
      'Missing original Codex CLI version resolver');
    const required = isResolver ? [requiredSetup[1], 'Resolve stable Codex CLI version'] :
      [...requiredSetup.slice(0, 3), ...(resolver || steps.has(resolvedCodexStep) ? [resolvedCodexStep] : []),
        requiredSetup[3], ...targets[platform].slice(2)];
    const failedSteps = required.filter(name => steps.get(name)?.conclusion === 'failure');
    let state;
    if (job.conclusion === 'success') {
      assert(positiveId(job.runner_id) && job.runner_group_name === 'GitHub Actions' &&
        required.every((name, index) => steps.get(name)?.conclusion === 'success' &&
          (!index || steps.get(required[index - 1]).number < steps.get(name).number)),
      'Successful regression job lacks complete hosted runner, test or native smoke evidence');
      assert(![...steps.values()].some(step => ['failure', 'cancelled', 'timed_out'].includes(step.conclusion)),
        'Success contradicts regression step results');
      if (resolver && !isResolver) assert(Date.parse(resolver.completed_at) <= Date.parse(job.started_at),
        'Regression tests started before Codex CLI version resolution completed');
      state = 'passed';
    } else if (failedSteps.length) state = 'failed';
    else if (job.conclusion === 'cancelled') {
      state = (job.runner_id === 0 || job.runner_id === null) && !job.steps.length ? 'cancelled-without-runner' : 'cancelled';
    } else if (job.conclusion === 'skipped') state = 'skipped';
    else state = 'unverified';
    if (isResolver) continue;
    byPlatform.set(platform, { platform, state, conclusion: job.conclusion, failedSteps, source: main ? 'main' : 'publish',
      run: run.id, attempt: run.run_attempt, job: job.id, started: Date.parse(job.started_at), time: Date.parse(job.completed_at) });
  }
  if (main) {
    if (resolutionBlocked) {
      // A failed shared prerequisite blocks all four platforms in this attempt, even if GitHub lists only a skipped matrix placeholder.
      for (const platform of platforms) byPlatform.set(platform, { platform, state: 'unverified',
        conclusion: resolver.conclusion, failedSteps: [], source: 'main', run: run.id, attempt: run.run_attempt,
        job: resolver.id, started: Date.parse(resolver.started_at), time: Date.parse(resolver.completed_at) });
    }
    assert(Array.isArray(run.referenced_workflows) && !run.referenced_workflows.length &&
      (run.conclusion === 'cancelled' || (run.run_attempt > 1 && !resolver ? byPlatform.size > 0 : byPlatform.size === platforms.length)) &&
      (run.conclusion !== 'success' || [...byPlatform.values()].every(job => job.state === 'passed')),
    'Incomplete or contradictory main regression matrix');
  } else if (byPlatform.size || resolver) {
    const references = run.referenced_workflows;
    assert((jobs.some(job => job.name === 'guard') ? passingGuard(jobs) : inheritedGuard) &&
      Array.isArray(references) && references.length === 1 &&
      references[0]?.path === repository + '/' + verifyPath + '@' + scope.commit &&
      references[0].sha === scope.commit && references[0].ref === scope.ref,
    'Supplemental jobs lack the original guard or the same-commit reusable workflow');
  }
  return byPlatform;
}

export const passingGuard = jobs => jobs.some(job => job.name === 'guard' && job.status === 'completed' && job.conclusion === 'success');

export function summarize(observations, strict = false) {
  return platforms.map(platform => {
    const history = observations.filter(job => job.platform === platform)
      .sort((a, b) => b.time - a.time || b.attempt - a.attempt || b.job - a.job);
    // Cancellations and skips do not erase a real failure or an otherwise valid success.
    // A concurrent check that started before the failure is not a revalidation.
    const blocker = history.find(job => ['failed', 'unverified'].includes(job.state) ||
      strict && ['cancelled', 'cancelled-without-runner', 'infrastructure', 'skipped'].includes(job.state));
    const pass = history.find(job => job.state === 'passed' && (!blocker || job.started > blocker.time));
    const decision = pass ?? blocker ?? history[0];
    return { platform, state: decision?.state ?? 'missing', decision, latest: history[0] };
  });
}

export function mergeMainRegression(run, jobs, inherited, strict) {
  if (strict) {
    assert(['success', 'failure', 'cancelled'].includes(run.conclusion) &&
      (run.run_attempt === 1 ? jobs.size === platforms.length : jobs.size > 0),
    'Unknown cancellation or incomplete main regression attempt');
    if (run.conclusion === 'cancelled') {
      const ended = timestamp(run.updated_at) ? Date.parse(run.updated_at) : Math.max(...[...jobs.values()].map(job => job.time));
      assert([...jobs.values()].some(job => job.state !== 'passed'), 'Cancelled main regression has no unfinished platform');
      for (const job of jobs.values()) {
        if (job.state === 'passed') continue;
        if (job.state !== 'failed') job.state = 'cancelled';
        job.time = Math.max(job.time, ended);
      }
    }
  }
  mergeRegressionJobs(jobs, inherited);
  if (run.conclusion === 'success') assert(inherited.size === platforms.length &&
    [...inherited.values()].every(job => job.state === 'passed'), 'Partial retry lacks inherited passing matrix evidence');
  if (strict && run.conclusion === 'failure') assert([...inherited.values()].some(job => job.state !== 'passed'),
    'Failed regression attempt has no corresponding or inherited failed job evidence');
}

export function mergeRegressionJobs(jobs, inherited) {
  for (const [platform, job] of jobs) {
    const previous = inherited.get(platform);
    assert(!previous || (previous.job !== job.job && previous.time <= job.started), 'A regression retry overlaps or reuses its earlier job');
    inherited.set(platform, job);
  }
}

export async function verifyRetryInventory(run, rows, read, retried = run.run_attempt > 1) {
  if (!retried) return;
  const route = '/actions/runs/' + run.id + '/jobs?filter=all&per_page=100';
  const key = route + '#attempt-' + run.run_attempt;
  const all = await read(route);
  const canonicalJobs = retryJobs(all, run.id, run.run_attempt);
  assert.deepEqual(canonicalJobs, jobEvidence(rows.filter(job => evidenceJob.test(job.name))),
    'Targeted retry omitted, replaced or disagrees about a job');
  return [key, regressionRecord(key, all)];
}

export async function verifyPublicationHistory(runId, commit, count, read, knownAttempts) {
  assert(positiveId(Number(runId)) && shaPattern.test(commit) && Number.isSafeInteger(count) && count >= 0 && count <= 10,
    'Invalid publication job history scope');
  if (!count) return [];
  const base = '/actions/runs/' + runId;
  const relevant = new Set(['guard', 'regression-gate', 'build', 'release-inventory', 'npm', 'release', 'publication-gate']);
  const canonicalJobs = [], ids = new Set();
  let total;
  for (let page = 1; page <= 5; page++) {
    const data = await read(base + '/jobs?filter=all&per_page=100&page=' + page);
    total ??= data.total_count;
    assert(Number.isSafeInteger(total) && total >= 0 && total <= 500 && data.total_count === total &&
      Array.isArray(data.jobs) && data.jobs.length === Math.min(100, total - canonicalJobs.length),
    'Incomplete canonical publication job history');
    for (const job of data.jobs) {
      assert(positiveId(job.id) && !ids.has(job.id) && job.run_id === Number(runId) && job.head_sha === commit &&
        positiveId(job.run_attempt), 'Unverified canonical publication job identity');
      ids.add(job.id);
      canonicalJobs.push(job);
    }
    if (canonicalJobs.length === total) break;
  }
  const attempts = [];
  let buildSucceeded = false;
  for (let attempt = 1; attempt <= count; attempt++) {
    const data = knownAttempts?.[attempt - 1] ?? await read(base + '/attempts/' + attempt + '/jobs?per_page=100');
    assert(Array.isArray(data.jobs) && data.jobs.length === data.total_count && data.total_count <= 100,
      'Incomplete attempt publication job history');
    const rows = data.jobs.filter(job => relevant.has(job.name));
    assert(rows.every(job => job.status === 'completed') && new Set(rows.map(job => job.name)).size === rows.length,
      'Publication job history is ambiguous or incomplete');
    assert.deepEqual(jobEvidence(rows), jobEvidence(canonicalJobs.filter(job => job.run_attempt === attempt && relevant.has(job.name))),
      'Publication job history disagrees with canonical evidence');
    const build = rows.find(job => job.name === 'build');
    if (build) buildSucceeded = build.conclusion === 'success';
    const needsInventory = buildSucceeded && (build || rows.some(job => job.name === 'npm' && job.conclusion === 'skipped'));
    assert(!needsInventory || rows.some(job => job.name === 'release-inventory'),
      'Successful publishing attempt has no required release inventory job evidence');
    attempts.push({ total_count: rows.length, jobs: rows });
  }
  return attempts;
}

export function receiptLines(log) {
  return log.split('\n').filter(line => /^\d{4}-\d{2}-\d{2}T/u.test(line))
    .map(line => line.replace(/^[^ ]+ |\r$/gu, ''));
}

export function npmWriteMayHaveRun(job) {
  assert(job.status === 'completed' && Array.isArray(job.steps), 'Invalid npm step history');
  const writes = job.steps.filter(step => step.name === 'Publish through npm OIDC');
  const preflight = job.steps.filter(step => step.name === 'Verify frozen files and check npm publication');
  assert(writes.length <= 1 && preflight.length <= 1, 'Ambiguous npm write step');
  if (job.conclusion === 'success') {
    const legacy = !writes.length && !preflight.length && job.steps.some(step =>
      step.name === 'Verify frozen files and publish through npm OIDC' && step.status === 'completed' && step.conclusion === 'success');
    assert(legacy || preflight[0]?.status === 'completed' && preflight[0].conclusion === 'success' &&
      writes[0]?.status === 'completed' && ['success', 'skipped'].includes(writes[0].conclusion),
    'Successful npm job lacks consistent verification and publication steps');
    // A successful reconciliation also observed the version and bars a new write if it disappears.
    return true;
  }
  if (job.conclusion === 'skipped') {
    assert((job.runner_id == null || job.runner_id === 0) &&
      [...writes, ...preflight].every(step => step.status === 'completed' && step.conclusion === 'skipped'),
      'Skipped npm job contradicts its write step');
    return false;
  }
  if (preflight[0]?.status === 'completed' && preflight[0].conclusion === 'success' &&
    writes[0]?.status === 'completed' && writes[0].conclusion === 'skipped') return true;
  // Missing evidence consumes the attempt unless the prerequisite definitively failed.
  return writes.length ? writes[0].status !== 'completed' || writes[0].conclusion !== 'skipped' :
    preflight[0]?.status !== 'completed' || preflight[0].conclusion !== 'failure';
}

const blockedPrerequisite = job => job?.status === 'completed' &&
  ['skipped', 'failure', 'cancelled'].includes(job.conclusion);
const npmPrerequisite = jobs => ['release-inventory', 'build', 'regression-gate', 'guard']
  .map(name => jobs.find(job => job.name === name)).find(Boolean);

export function assertNpmRegistryClear(lines) {
  assert(!lines.some(line => /^Verified Bridge npm (version|tag) conflict v1 /u.test(line)),
    'An earlier npm job observed a conflicting version');
  assert(!lines.some(line => line.startsWith('Verified Bridge npm version present v1 ')),
    'An earlier npm job observed an existing version without confirmed ownership');
}

export function npmJobEvidence(job, lines, binding, priorWrite) {
  const possibleWrite = npmWriteMayHaveRun(job);
  assert(lines.length, 'Original npm job log is empty or unverifiable');
  assertNpmRegistryClear(lines);
  const preflight = job.steps.find(step => step.name === 'Verify frozen files and check npm publication');
  const writeStep = job.steps.find(step => step.name === 'Publish through npm OIDC' && step.status === 'completed');
  const interrupted = preflight ? preflight.status !== 'completed' || !['success', 'skipped'].includes(preflight.conclusion) :
    !possibleWrite;
  const observations = lines.filter(line => /^Verified Bridge npm version (absent|unavailable|not-checked) v1 /u.test(line));
  const originalAbsence = observations[0] === 'Verified Bridge npm version absent v1 ' + binding;
  const unavailable = observations[0] === 'Verified Bridge npm version unavailable v1 ' + binding;
  const notChecked = observations[0] === 'Verified Bridge npm version not-checked v1 ' + binding;
  assert(observations.length <= 1 && (!observations.length || originalAbsence || unavailable || notChecked),
    'Original npm Registry observation conflicts with the publication');
  if (notChecked) assert(preflight?.status === 'completed' && preflight.conclusion === 'failure' &&
    writeStep?.conclusion === 'skipped' && !possibleWrite, 'Original npm local preflight conflicts with its write step');
  if (interrupted) {
    assert(observations.length === 1 && (originalAbsence || !possibleWrite && (unavailable || notChecked)) ||
      observations.length === 0 && priorWrite === true, 'Earlier npm Registry check provides no conclusive version evidence');
  }
  const wrote = 'Verified Bridge npm entered write v1 ';
  const none = 'Verified Bridge npm no write v1 ';
  const receipts = lines.filter(line => line.startsWith(wrote) || line.startsWith(none));
  const confirmedWrite = writeStep?.conclusion === 'success';
  const entered = receipts[0] === wrote + binding;
  const stoodDown = receipts[0] === none + binding;
  assert(receipts.length <= 1 && (!receipts.length || entered && possibleWrite && writeStep?.conclusion !== 'skipped' ||
    stoodDown && job.conclusion !== 'success' && !confirmedWrite), 'Original npm write receipt conflicts with the frozen publication');
  assert(!confirmedWrite || entered, 'Successful original npm write lacks its receipt');
  if (originalAbsence && writeStep?.conclusion === 'skipped') {
    assert(job.conclusion !== 'success', 'Successful npm reconciliation contradicts an absent version receipt');
  }
  const mayHaveWritten = possibleWrite && !stoodDown && !(originalAbsence && writeStep?.conclusion === 'skipped');
  const reconciled = job.conclusion === 'success' && writeStep?.conclusion === 'skipped';
  return { entered, confirmedWrite, mayHaveWritten, unresolvedWrite: mayHaveWritten && !confirmedWrite && !reconciled };
}

async function npmAttemptEvidence(jobs, scope, readLog) {
  const npm = jobs.filter(job => job.name === 'npm');
  assert(npm.length <= 1, 'Ambiguous npm job history');
  const [job] = npm;
  if (!job || !scope || !readLog || job.conclusion === 'skipped') {
    const mayHaveWritten = job ? npmWriteMayHaveRun(job) : !blockedPrerequisite(npmPrerequisite(jobs));
    return { mayHaveWritten, unresolvedWrite: mayHaveWritten };
  }
  assert(positiveId(job.id), 'Missing original npm job identity');
  const binding = [scope.runId, job.run_attempt, scope.commit, scope.tagObject, scope.artifactId, scope.freezeDigest].join(':');
  return npmJobEvidence(job, receiptLines(await readLog(job.id)), binding, scope.priorWrite);
}

export async function npmAttemptMayHaveWritten(jobs, scope, readLog, onEntered) {
  const evidence = await npmAttemptEvidence(jobs, scope, readLog);
  if (evidence.entered) onEntered?.(evidence.confirmedWrite);
  return evidence.mayHaveWritten;
}

export async function checkPriorGuard(jobs, readLog) {
  const guards = jobs.filter(job => job.name === 'guard' && !['success', 'skipped'].includes(job.conclusion));
  assert(guards.length <= 1, 'Ambiguous earlier publication guard');
  const [job] = guards;
  if (!job) return;
  assert(job.status === 'completed' && Number.isSafeInteger(job.id) && job.id > 0, 'Unverified earlier publication guard');
  const lines = receiptLines(await readLog(job.id));
  assert(lines.length && !lines.some(line => line.startsWith('Verified Bridge guard publication conflict v1 ')),
    'Earlier publication guard is unverified or observed a conflict');
}

export async function checkPriorInventory(jobs, readLog) {
  const inventories = jobs.filter(job => job.name === 'release-inventory');
  assert(inventories.length <= 1, 'Ambiguous earlier release inventory job');
  const [job] = inventories;
  if (!job || job.conclusion === 'skipped' && (job.runner_id == null || job.runner_id === 0)) return;
  assert(job.status === 'completed' && Number.isSafeInteger(job.id) && job.id > 0, 'Unverified earlier release inventory job');
  const lines = receiptLines(await readLog(job.id));
  assert(lines.length && !lines.some(line => line.startsWith('Verified Bridge inventory conflict v1 ')),
    'Earlier release inventory is unverified or observed a conflicting GitHub Release');
}

function assertReleaseConflictFree(lines) {
  for (const [kind, object] of [['npm', 'npm package'], ['tag', 'tag'], ['inventory', 'GitHub Release']]) {
    assert(!lines.some(line => line.startsWith('Verified Bridge release ' + kind + ' conflict v1 ')),
      'An earlier GitHub Release job observed a conflicting ' + object);
  }
}

const observedPublicRelease = 'Verified Bridge release observed public v1 ';

async function releaseAttempt(job, scope, draftId, readLog) {
  if (!job.id) return { create: 'unknown', publish: 'unknown', reason: 'Missing original Release job evidence' };
  const writes = job.steps?.filter(step => step.name === 'Publish GitHub Release from the frozen build') ?? [];
  assert(writes.length <= 1, 'Ambiguous original GitHub Release write step');
  const skipped = writes[0]?.status === 'completed' && writes[0].conclusion === 'skipped';
  if (job.conclusion === 'skipped') {
    assert((job.runner_id == null || job.runner_id === 0) && (!writes.length || skipped),
      'Skipped GitHub Release job contradicts its original execution records');
    return {};
  }
  assert(positiveId(scope.artifactId) && digestPattern.test(scope.freezeDigest) && positiveId(job.id),
    'Cannot establish original GitHub Release write scope');
  assert(skipped || job.npmSucceeded, 'Missing successful original npm job for the Release');
  const binding = [scope.runId, job.run_attempt, scope.commit, scope.tagObject, scope.artifactId, scope.freezeDigest].join(':');
  return releaseWriteState(receiptLines(await readLog(job.id)), binding, draftId, skipped);
}

function releaseWriteState(log, binding, draftId, skipped) {
  const receipt = (label, suffix = '') => 'Verified Bridge ' + label + ' v1 ' + binding + suffix;
  const lines = log.filter(line => line.startsWith(observedPublicRelease) ||
    /^Verified Bridge (draft|release (?:no (?:write|patch)|entered (?:create|patch)|(?:npm|tag|inventory) conflict|unverified draft|published)) v1 /u.test(line));
  assertReleaseConflictFree(lines);
  if (skipped) {
    assert(log.length && !lines.length, 'Skipped GitHub Release write step contradicts its receipt or has no verified log');
    return {};
  }
  if (lines.some(line => line.startsWith(observedPublicRelease))) {
    return { create: 'unknown', publish: 'unknown', reason: 'Earlier observed public Release requires reconciliation' };
  }
  const noWrite = receipt('release no write'), noPatch = receipt('release no patch');
  if (lines.length === 2 && lines[0] === noWrite && lines[1] === noPatch) return {};
  const enteredCreate = receipt('release entered create'), enteredPatch = receipt('release entered patch');
  if (lines.length === 2 && lines[0] === enteredCreate && lines[1] === noPatch) {
    return { create: 'unknown', reason: 'An earlier GitHub Release write remains unresolved' };
  }
  if (lines.length === 2 && lines[0] === enteredPatch && lines[1] === noWrite) {
    return { publish: 'unknown', reason: 'An earlier GitHub Release publish request remains unresolved' };
  }
  if (lines.some(line => line.startsWith('Verified Bridge release unverified draft v1 '))) {
    if (draftId !== undefined && lines.length === 3 && lines[0] === receipt('release unverified draft', ':' + draftId) &&
        lines[1] === noWrite && lines[2] === noPatch) return {};
    return { create: 'unknown', publish: 'unknown', reason: 'An earlier GitHub draft has unverified provenance' };
  }
  if (draftId !== undefined && lines[0] === enteredCreate &&
      lines[1] === receipt('draft', ':' + draftId)) {
    return { create: 'matched', publish: lines.length === 3 && lines[2] === noPatch ? undefined : 'unknown' };
  }
  return { create: 'unknown', publish: 'unknown', reason: draftId === undefined ?
    'An earlier GitHub Release write remains unresolved' : 'An earlier GitHub Release publish request remains unresolved or receipts conflict' };
}

function mergeReleaseAttempt(history, result) {
  const create = history.create === 'unknown' || result.create === 'unknown' ? 'unknown' :
    result.create ?? history.create;
  if (history.create === 'matched' && result.create === 'matched') {
    return { create: 'unknown', publish: 'unknown', reason: 'Existing draft has no unique receipt from the original release job' };
  }
  return { create, publish: result.publish ?? history.publish, reason: history.reason ?? result.reason };
}

export async function assessPublicationWrites(attempts, scope, readLog, draftId, confirmedExternalNpm = false) {
  let history = { npm: 'unexecuted', create: 'unexecuted', publish: 'unexecuted' };
  let npmSucceeded = false, enteredNpm = false, confirmedNpm = false, unresolvedNpm = false;
  for (const jobs of attempts) {
    await checkPriorGuard(jobs, readLog);
    await checkPriorInventory(jobs, readLog);
    const npm = jobs.find(job => job.name === 'npm');
    npmSucceeded = npm ? npm.conclusion === 'success' : npmSucceeded;
    const npmEvidence = await npmAttemptEvidence(jobs, { ...scope, priorWrite: history.npm !== 'unexecuted' }, async id => {
      try { return await readLog(id); }
      catch { throw new Error('Original npm job log could not be verified'); }
    });
    if (npmEvidence.entered) {
      assert(!enteredNpm, 'Multiple original npm write receipts conflict');
      enteredNpm = true;
      confirmedNpm = npmEvidence.confirmedWrite;
    }
    unresolvedNpm ||= npmEvidence.unresolvedWrite;
    const release = jobs.find(job => job.name === 'release');
    // Only an observed failed prerequisite can prove a missing dependent job
    // could not write. Sparse attempt and all-jobs responses cannot prove what
    // a retry selected, even when both responses agree.
    const stopped = blockedPrerequisite(npm ?? npmPrerequisite(jobs));
    const result = release ? await releaseAttempt({ ...release, npmSucceeded: npmSucceeded || confirmedExternalNpm }, scope, draftId, readLog) :
      stopped ? {} : await releaseAttempt({}, scope, draftId, readLog);
    history = { ...mergeReleaseAttempt(history, result), npm: npmEvidence.mayHaveWritten ? 'unknown' : history.npm };
  }
  return { ...history, npmEntered: enteredNpm, npmConfirmed: confirmedNpm, npmUnresolved: unresolvedNpm };
}

export function assertNpmPublicationOrigin({ npmConfirmed, npmUnresolved }) {
  assert(npmConfirmed, 'Matching npm bytes have no confirmed original write');
  assert(!npmUnresolved, 'Earlier npm write remains unresolved');
}

export function assertReleaseResume(history, draftId) {
  if (draftId === undefined) assert(history.create === 'unexecuted' && history.publish === 'unexecuted',
    history.reason ?? 'An earlier GitHub Release write remains unresolved');
  else {
    assert(history.create === 'matched', history.reason ?? 'Existing draft has no unique receipt from the original release job');
    assert(history.publish === 'unexecuted', history.reason ?? 'An earlier GitHub Release publish request remains unresolved or receipts conflict');
  }
}

export async function checkReleaseWriteHistory(jobs, identity, artifact, freezeDigest, draftId, readLog) {
  if (draftId !== undefined) assert(positiveId(draftId), 'Invalid resumed draft identity');
  const scope = { ...identity, artifactId: artifact?.id, freezeDigest };
  let history = { create: 'unexecuted', publish: 'unexecuted' };
  for (const job of jobs) history = mergeReleaseAttempt(history, await releaseAttempt(job, scope, draftId, readLog));
  assertReleaseResume(history, draftId);
}

export async function verifiedReleaseOrigin(attempts, scope, releaseId, readLog) {
  assert(positiveId(releaseId), 'Invalid published GitHub Release ID');
  let createdAttempt, publishedAttempt, logsComplete = true;
  for (const jobs of attempts) {
    await checkPriorGuard(jobs, readLog);
    await checkPriorInventory(jobs, readLog);
    const job = jobs.find(row => row.name === 'release');
    if (!job) {
      if (!blockedPrerequisite(jobs.find(row => row.name === 'npm') ?? npmPrerequisite(jobs))) logsComplete = false;
      continue;
    }
    const write = job.steps?.filter(step => step.name === 'Publish GitHub Release from the frozen build') ?? [];
    assert(write.length <= 1, 'Ambiguous GitHub Release audit step');
    if (job.conclusion === 'skipped') {
      assert((job.runner_id ?? 0) === 0 && write.every(step => step.status === 'completed' && step.conclusion === 'skipped'),
        'Skipped Release job contradicts its audit evidence');
      continue;
    }
    const binding = [scope.runId, job.run_attempt, scope.commit, scope.tagObject, scope.artifactId, scope.freezeDigest].join(':');
    const lines = receiptLines(await readLog(job.id));
    if (!lines.length) logsComplete = false;
    assertReleaseConflictFree(lines);
    const draft = lines.filter(line => line.startsWith('Verified Bridge draft v1 '));
    const published = lines.filter(line => line.startsWith('Verified Bridge release published v1 '));
    const observed = lines.filter(line => line.startsWith(observedPublicRelease));
    assert(!observed.length || observed.length === 1 && observed[0] === observedPublicRelease + binding + ':' + releaseId &&
      !draft.length && !published.length, 'Earlier observed public Release conflicts with the published Release');
    if (!published.length) {
      const skipped = write[0]?.status === 'completed' && write[0].conclusion === 'skipped';
      const result = releaseWriteState(lines.filter(line => !line.startsWith(observedPublicRelease)), binding, releaseId, skipped);
      if (result.create === 'unknown' || result.publish === 'unknown') logsComplete = false;
    }
    if (!draft.length && !published.length) continue;
    assert(write.length === 1 && write[0].status === 'completed' && write[0].conclusion !== 'skipped',
    'A Release receipt conflicts with its job evidence');
    if (draft.length) {
      const marker = 'Verified Bridge release entered create v1 ' + binding;
      assert(!createdAttempt && draft.length === 1 && draft[0] === 'Verified Bridge draft v1 ' + binding + ':' + releaseId &&
        lines.indexOf(marker) >= 0 && lines.indexOf(marker) < lines.indexOf(draft[0]),
      'Original GitHub draft receipt does not identify the published Release');
      createdAttempt = job.run_attempt;
    }
    if (published.length) {
      const marker = 'Verified Bridge release entered patch v1 ' + binding;
      assert(createdAttempt && !publishedAttempt && published.length === 1 &&
        published[0] === 'Verified Bridge release published v1 ' + binding + ':' + releaseId &&
        lines.indexOf(marker) >= 0 && lines.indexOf(marker) < lines.indexOf(published[0]) &&
        (!draft.length || lines.indexOf(draft[0]) < lines.indexOf(marker)),
      'Original GitHub publication receipt does not identify the published Release');
      publishedAttempt = job.run_attempt;
    }
  }
  if (logsComplete && publishedAttempt) return { releaseId, createdAttempt, publishedAttempt };
}

export async function verifyReleaseReplay(file, env, draft) {
  const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt, COMMIT: commit,
    TAG_OBJECT: tagObject, ARTIFACT_ID: artifactId, FREEZE_DIGEST: freezeDigest, GITHUB_SHA: workflow } = env;
  assert(positiveId(Number(runId)) && positiveId(Number(artifactId)) && shaPattern.test(commit) &&
    shaPattern.test(tagObject) && shaPattern.test(workflow) && digestPattern.test(freezeDigest) &&
    /^(?:[1-9]|10)$/u.test(attempt), 'Invalid frozen publication scope');
  const draftId = draft === 'absent' ? undefined : Number(draft);
  assert(draftId === undefined || positiveId(draftId), 'Invalid original draft ID');
  const data = (await readFile(file, 'utf8')).trim();
  const attempts = data ? data.split('\n').map(line => JSON.parse(line)) : [];
  assert(attempts.length === Number(attempt) - 1, 'Incomplete original publication attempts');
  const rows = attempts.map(({ jobs, total_count }, index) => {
    assert(Array.isArray(jobs) && jobs.length === total_count && jobs.length <= 100,
      'Incomplete original publication jobs');
    const relevant = jobs.filter(job => ['guard', 'regression-gate', 'build', 'release-inventory', 'npm', 'release'].includes(job.name));
    assert(new Set(relevant.map(job => job.name)).size === relevant.length && relevant.every(job =>
      positiveId(job.id) && job.run_id === Number(runId) && job.run_attempt === index + 1 &&
      job.head_sha === workflow && job.status === 'completed'), 'Unexpected original publication job evidence');
    return relevant;
  });
  const scope = { runId, commit, tagObject, artifactId: Number(artifactId), freezeDigest };
  const readLog = id => readFile(join(dirname(file), 'job-' + id + '.log'), 'utf8');
  const history = await assessPublicationWrites(rows, scope, readLog, draftId);
  assertReleaseResume(history, draftId);
  const current = JSON.parse(await readFile(join(dirname(file), 'current-npm.json'), 'utf8'));
  assert(Array.isArray(current.jobs) && current.jobs.length === current.total_count && current.jobs.length <= 100,
    'Incomplete current publication jobs');
  const jobs = current.jobs.filter(job => job.name === 'npm');
  assert(jobs.every(job => positiveId(job.id) && job.run_id === Number(runId) &&
    job.run_attempt === Number(attempt) && job.head_sha === workflow && job.status === 'completed' &&
    job.conclusion === 'success'), 'Unexpected current npm job evidence');
  let { npmConfirmed, npmUnresolved } = history;
  if (jobs.length) {
    const evidence = await npmAttemptEvidence(jobs, { ...scope, priorWrite: history.npm !== 'unexecuted' }, readLog);
    if (evidence.entered) {
      assert(!history.npmEntered, 'Multiple original npm write receipts conflict');
      npmConfirmed = evidence.confirmedWrite;
    }
    npmUnresolved ||= evidence.unresolvedWrite;
  }
  assertNpmPublicationOrigin({ npmConfirmed, npmUnresolved });
}

const runIdentity = runs => runs.map(run => [run.id, run.run_attempt, run.status, run.conclusion]).sort((a, b) => a[0] - b[0]);

function originalSupplementalEvidence(records, scope) {
  const attempts = new Map(), matrices = new Map();
  for (const [route, body] of records) {
    if (/^\/actions\/runs\/\d+\/attempts\/\d+$/u.test(route)) attempts.set(route, body);
    const jobs = /^(\/actions\/runs\/\d+\/attempts\/\d+)\/jobs\?/u.exec(route);
    if (!jobs) continue;
    const relevant = body.jobs.filter(job => job.name === 'guard' || job.name === supplementalCodexResolver ||
      job.name.startsWith('verify / verify ('));
    if (!matrices.has(jobs[1])) matrices.set(jobs[1], []);
    matrices.get(jobs[1]).push(...relevant);
  }
  const observations = [], guards = new Map();
  for (const [route, jobs] of matrices) {
    const run = attempts.get(route);
    if (run?.path !== '.github/workflows/publish.yml' && !jobs.some(job => job.name === supplementalCodexResolver ||
      job.name.startsWith('verify / verify ('))) continue;
    assert(run, 'Missing original supplemental regression attempt');
    checkRun(run, scope, run.workflow_id, '.github/workflows/publish.yml', scope.ref.slice('refs/tags/'.length));
    observations.push(...inspectJobs(jobs, run, scope, false, guards.get(run.id)).values());
    if (jobs.some(job => job.name === 'guard')) guards.set(run.id, passingGuard(jobs));
  }
  return observations;
}

async function renewMainRegression(snapshot, current, scope, read, records, responses) {
  const frozen = /^[1-9]\d*$/u.test(String(scope.artifactId ?? '')) && digestPattern.test(scope.freezeDigest ?? '');
  assert(!snapshot.authorization && !snapshot.noRenewal && positiveId(snapshot.repositoryId) &&
    (frozen || scope.beforeBuild === true && scope.artifactId === undefined && scope.freezeDigest === undefined) && current.length > 0 &&
    snapshot.main.every(([id, attempt]) => current.some(run => run.id === id && run.run_attempt >= attempt)),
  'Candidate regression evidence changed after the gate');
  const workflow = workflowId(await read('/actions/workflows/verify.yml'), verifyPath);
  const evidenceScope = { ...scope, repositoryId: snapshot.repositoryId, ref: snapshot.ref };
  const observations = originalSupplementalEvidence(records, evidenceScope);
  const renewedRecords = [];
  assert(current.reduce((count, run) => count + run.run_attempt, 0) <= 30, 'Renewed regression evidence exceeds the lookup budget');
  for (const summary of current) {
    checkRun(summary, evidenceScope, workflow, verifyPath, 'main');
    assert(summary.status === 'completed', 'Renewed candidate regression is still running');
    const inherited = new Map();
    for (let attempt = 1; attempt <= summary.run_attempt; attempt++) {
      const path = '/actions/runs/' + summary.id + '/attempts/' + attempt;
      const run = await read(path);
      checkRun(run, evidenceScope, workflow, verifyPath, 'main');
      assert(run.id === summary.id && run.run_attempt === attempt && run.check_suite_id === summary.check_suite_id &&
        run.status === 'completed' && (attempt < summary.run_attempt || run.conclusion === summary.conclusion),
      'Renewed regression attempt does not match its canonical run');
      const jobsPath = path + '/jobs?per_page=20&page=1';
      const page = await read(jobsPath);
      assert(Array.isArray(page.jobs) && page.jobs.length === page.total_count && page.total_count <= 20 &&
        new Set(page.jobs.map(job => job.id)).size === page.jobs.length && page.jobs.every(job => positiveId(job.id)),
      'Incomplete renewed regression job inventory');
      const jobs = inspectJobs(page.jobs, run, evidenceScope, true);
      const retry = await verifyRetryInventory(run, page.jobs, route => readEvidenceDocument(route, read, responses), summary.run_attempt > 1);
      const priorAttempt = snapshot.main.find(([id]) => id === run.id)?.[1] ?? 0;
      if (attempt > priorAttempt) {
        renewedRecords.push([path, regressionRecord(path, run)], [jobsPath, regressionRecord(jobsPath, page)]);
      }
      if (retry && !snapshot.records.some(([key]) => key === retry[0])) renewedRecords.push(retry);
      mergeMainRegression(run, jobs, inherited, true);
      observations.push(...jobs.values());
    }
  }
  const results = summarize(observations, true);
  assert(results.every(result => result.state === 'passed'), 'Renewed regression requires current genuine passes for all four platforms');
  return { runId: String(scope.runId), commit: scope.commit,
    ...(frozen ? { artifactId: String(scope.artifactId), freezeDigest: scope.freezeDigest } : { beforeBuild: true }),
    jobs: results.map(result => [result.platform, result.decision.run, result.decision.attempt, result.decision.job]), renewedRecords };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

function jobEvidence(jobs) {
  return jobs.map(job => ({
    id: job.id, name: job.name, status: job.status, conclusion: job.conclusion, run_id: job.run_id, run_attempt: job.run_attempt,
    head_sha: job.head_sha, check_run_url: job.check_run_url, labels: job.labels, started_at: job.started_at,
    completed_at: job.completed_at, steps: job.steps?.map(step => ({
      name: step.name, number: step.number, status: step.status, conclusion: step.conclusion
    })), runner_id: job.runner_id, runner_name: job.runner_name,
    runner_group_id: job.runner_group_id, runner_group_name: job.runner_group_name
  })).sort((a, b) => a.id - b.id);
}

function retryJobs(all, run, attempt) {
  assert(Array.isArray(all.jobs) && all.jobs.length === all.total_count && all.total_count <= 100 &&
    new Set(all.jobs.map(job => job.id)).size === all.jobs.length && all.jobs.every(job =>
      positiveId(job.id) && job.run_id === run && shaPattern.test(job.head_sha) && positiveId(job.run_attempt)),
  'Incomplete canonical job inventory for targeted main retry');
  return jobEvidence(all.jobs.filter(job => job.run_attempt === attempt && evidenceJob.test(job.name)));
}

export function regressionRecord(path, body) {
  const retry = retryRecordPath.exec(path);
  if (!retry && !recordPath.test(path)) return null;
  let data = body;
  if (retry) {
    data = retryJobs(body, Number(retry[1].split('/')[3]), Number(retry[2]));
  } else if (path.includes('/jobs?')) {
    assert(Array.isArray(body?.jobs) && Number.isSafeInteger(body.total_count) && body.jobs.length <= 20 &&
      body.jobs.every(job => positiveId(job?.id) && typeof job.name === 'string') &&
      new Set(body.jobs.map(job => job.id)).size === body.jobs.length, 'Invalid regression job evidence');
    data = jobEvidence(body.jobs.filter(job => evidenceJob.test(job.name)));
    if (!data.length) return null;
  } else if (path.includes('/annotations?')) {
    assert(Array.isArray(body), 'Invalid GitHub runner annotations');
    data = body.map(annotation => [annotation.annotation_level, annotation.path, annotation.message]);
  } else if (path.startsWith('/actions/')) {
    // The current publication attempt can finish after the original read.
    // Its workflow, source and referenced reusable workflow cannot change.
    assert(Array.isArray(body?.referenced_workflows), 'Missing released attempt workflow references');
    data = [body.id, body.run_attempt, body.check_suite_id, body.workflow_id, body.path, body.event, body.head_branch,
      body.head_sha, body.repository?.id, body.head_repository?.id, body.referenced_workflows,
      ...(body.path === verifyPath ? [body.status, body.conclusion, body.conclusion === 'cancelled' ? body.updated_at : null] : [])];
  } else {
    data = [body.id, body.head_sha, body.check_suite?.id, body.app?.slug, body.status, body.conclusion, body.output?.annotations_count];
  }
  return createHash('sha256').update(JSON.stringify(canonical(data))).digest('hex');
}

function runEvidenceReaders(snapshot, scope, read) {
  const { version, commit, runId } = scope;
  assert(snapshot?.commit === commit && shaPattern.test(commit) && snapshot.ref === 'refs/tags/v' + version &&
    /^\d+\.\d+\.\d+$/u.test(version) && snapshot.runId === String(runId) && /^\d+$/u.test(String(runId)) &&
    Array.isArray(snapshot.main), 'Missing original regression gate evidence for this publication');
  const runs = async (workflow, event) => {
    const page = await read('/actions/workflows/' + workflow + '/runs?event=' + event +
      '&branch=main&head_sha=' + commit + '&per_page=100');
    assert(Array.isArray(page.workflow_runs) && page.workflow_runs.length === page.total_count && page.total_count <= 100 &&
      page.workflow_runs.every(run => positiveId(run.id) && run.event === event && run.head_branch === 'main' && run.head_sha === commit) &&
      new Set(page.workflow_runs.map(run => run.id)).size === page.workflow_runs.length,
    'Incomplete current candidate workflow evidence');
    return page.workflow_runs;
  };
  const verifyAuthorization = async () => {
    if (snapshot.authorization) {
      const prefix = 'Authorize Apple Silicon waiver v' + version + ':';
      const authorized = (await runs('authorize-release-waiver.yml', 'workflow_dispatch'))
        .filter(run => run.display_title?.startsWith(prefix));
      assert(authorized.length === 1 && authorized[0].id === snapshot.authorization.id && authorized[0].run_attempt === 1 &&
        authorized[0].display_title === snapshot.authorization.title && authorized[0].status === 'completed' &&
        authorized[0].conclusion === 'success', 'Independent waiver authorization changed after the gate');
    }
  };
  return { verifyAuthorization, readMain: () => runs('verify.yml', 'push') };
}

export async function confirmRegressionCheckpoint(snapshot, scope, read) {
  const readers = runEvidenceReaders(snapshot, scope, read);
  const responses = new Map();
  await readEvidenceRecords(snapshot.records, read, responses);
  await readEvidenceRecords(snapshot.renewedRecords ?? [], read, responses);
  await compareRegressionRuns(snapshot, readers);
}

export async function confirmRegressionRuns(snapshot, scope, read) {
  await compareRegressionRuns(snapshot, runEvidenceReaders(snapshot, scope, read));
}

async function compareRegressionRuns(snapshot, { verifyAuthorization, readMain }) {
  await verifyAuthorization();
  assert.deepEqual(runIdentity(await readMain()), snapshot.main, 'Candidate regression evidence changed before publication');
}

async function readEvidenceRecords(sealed, read, responses = new Map()) {
  assert(Array.isArray(sealed) && sealed.length <= 100 &&
    new Set(sealed.map(record => record[0])).size === sealed.length &&
    sealed.every(record => Array.isArray(record) && record.length === 2 &&
      (recordPath.test(record[0]) || retryRecordPath.test(record[0])) &&
      digestPattern.test(record[1])), 'Missing original regression gate evidence for this publication');
  const records = [];
  for (const [route, expected] of sealed) {
    const body = await readEvidenceDocument(retryRecordPath.exec(route)?.[1] ?? route, read, responses);
    assert(regressionRecord(route, body) === expected, 'Regression job or runner annotation changed after the gate');
    records.push([route, body]);
  }
  return records;
}

async function readEvidenceDocument(route, read, responses) {
  if (!responses.has(route)) responses.set(route, await read(route));
  return responses.get(route);
}

export async function verifyRegressionSnapshot(snapshot, scope, read, retained) {
  const { verifyAuthorization, readMain } = runEvidenceReaders(snapshot, scope, read);
  assert(snapshot.records?.length > 0, 'Missing original regression gate evidence for this publication');
  await verifyAuthorization();
  const main = await readMain();
  const responses = new Map();
  const records = await readEvidenceRecords(snapshot.records, read, responses);
  const renewal = JSON.stringify(runIdentity(main)) === JSON.stringify(snapshot.main) ? null :
    await renewMainRegression(snapshot, main, scope, read, records, responses);
  await verifyAuthorization();
  const verified = runIdentity(await readMain());
  assert.deepEqual(verified, runIdentity(main),
    'Candidate regression evidence changed during verification');
  if (retained) await retained({ ...snapshot, main: verified, renewedRecords: renewal?.renewedRecords ?? [] });
  return renewal;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const { VERSION, COMMIT, GITHUB_RUN_ID, REGRESSION_SNAPSHOT, ARTIFACT_ID, FREEZE_DIGEST, BEFORE_BUILD,
      GH_TOKEN, BRIDGE_REGRESSION_TOKEN } = process.env;
    const token = BRIDGE_REGRESSION_TOKEN || GH_TOKEN;
    const scope = { version: VERSION, commit: COMMIT, runId: GITHUB_RUN_ID, artifactId: ARTIFACT_ID,
      freezeDigest: FREEZE_DIGEST, beforeBuild: BEFORE_BUILD === 'true' && process.platform === 'win32' };
    const read = async route => {
        const response = await fetch(repoApi + route, { headers: { accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28', ...(token && { Authorization: 'Bearer ' + token }) },
          method: 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
        assert.equal(response.status, 200, 'Current public release evidence could not be read');
        return response.json();
    };
    const [mode, checkpoint, argument, previousPage] = process.argv.slice(2);
    if (mode === 'job-log') {
      const bytes = await readHostedJobLog(argument, token);
      await writeFile(checkpoint, bytes, { flag: 'wx', mode: 0o600 });
    } else if (mode === 'frozen-origin' || mode === 'frozen-release') {
      const readLog = async id => (await readHostedJobLog(id, token)).toString('utf8');
      const origin = await verifyFrozenRecoveryOrigin(read, readLog);
      assert(process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && process.env.GITHUB_REF === 'refs/heads/main' &&
        process.env.GITHUB_RUN_ATTEMPT === '1', 'Frozen recovery is only available on the first trusted main dispatch');
      const run = await verifyFrozenRecoveryExecution({ ...scope, tagObject: process.env.TAG_OBJECT, workflowCommit: process.env.GITHUB_SHA },
        read, origin, readLog);
      if (mode === 'frozen-release') {
        await frozenReleaseOnlyJobs(run, read, ['guard', 'regression-gate', 'build', 'release-inventory']);
        await assertFrozenNpmLatest();
      }
    } else if (mode === 'release-inventory') {
      console.log(JSON.stringify(observedReleasePages(await readFile(checkpoint, 'utf8'), 'v' + VERSION)));
    } else if (mode === 'release-inventory-page') {
      console.log(JSON.stringify(await inspectReleaseInventoryPage(await readFile(checkpoint),
        Number(argument), Number(process.env.GITHUB_REPOSITORY_ID), JSON.parse(previousPage))));
    } else if (mode === 'release-replay') {
      try { await verifyReleaseReplay(checkpoint, process.env, argument); }
      catch (error) {
        if (error.code) throw error;
        console.error(error.message);
        process.exitCode = 1;
      }
    } else if (mode === 'publication-history') {
      const count = Number(process.env.GITHUB_RUN_ATTEMPT) - 1;
      const attempts = (await readFile(checkpoint, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
      assert(attempts.length === count, 'Incomplete original publication attempts');
      await verifyPublicationHistory(GITHUB_RUN_ID, process.env.GITHUB_SHA, count, read, attempts);
    } else if (mode === 'confirm' || mode === 'confirm-runs') {
      const snapshot = JSON.parse(await readFile(checkpoint, 'utf8'));
      const confirm = mode === 'confirm' ? confirmRegressionCheckpoint : confirmRegressionRuns;
      await confirm(snapshot, scope, read);
    } else {
      assert(mode === undefined || mode === 'checkpoint');
      const retained = mode === 'checkpoint' ? value => writeFile(checkpoint, JSON.stringify(value), { flag: 'wx', mode: 0o600 }) : undefined;
      const renewal = await verifyRegressionSnapshot(JSON.parse(REGRESSION_SNAPSHOT), scope, read, retained);
      if (renewal) console.log('Verified renewed regression evidence ' + JSON.stringify(renewal));
    }
  } catch {
    console.error('Publication blocked: original or renewed regression evidence could not be verified');
    process.exitCode = 1;
  }
}
