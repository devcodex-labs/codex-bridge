import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { checkPackage, githubRequest, repository, verifyWaiverTag } from './release-package.mjs';
import { checkRecoveryWorkflow, localGitHubRead, readReleaseJobLog, receiptLines, releaseRecovery, releaseWaiver,
  waiverAnnotation, waiverScope } from './release-recovery.mjs';
import { checkHostedRunner, checkRun, inspectJobs, platforms, regressionRecord, summarize, timestamp, workflowId,
  frozenRecovery, mergeMainRegression, mergeRegressionJobs, passingGuard, verifyFrozenRecoveryExecution, verifyFrozenRecoveryOrigin,
  verifyRegressionSnapshot, verifyRetryInventory } from './release-evidence.mjs';
export { checkHostedRunner, platforms } from './release-evidence.mjs';

const verifyPath = '.github/workflows/verify.yml';
const publishPath = '.github/workflows/publish.yml';
const authorizationPath = '.github/workflows/authorize-release-waiver.yml';
const api = '/repos/' + repository;
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const arm = 'macos-15';
const commitId = value => typeof value === 'string' && /^[0-9a-f]{40}$/u.test(value);
function checkPlatforms(value) {
  assert(Array.isArray(value) && value.length <= platforms.length && new Set(value).size === value.length &&
    value.every(platform => platforms.includes(platform)), 'Invalid regression platform selection');
  return value;
}

async function pages(get, repositoryId, endpoint, key) {
  const size = 20;
  const entries = new Map();
  const scope = new URL(endpoint, 'https://api.github.com');
  const separator = endpoint.includes('?') ? '&' : '?';
  let total;
  for (let page = 1; page <= 5; page++) {
    const { body, link } = await get(endpoint + separator + 'per_page=' + size + '&page=' + page);
    total ??= body?.total_count;
    assert(Number.isInteger(total) && total >= 0 && total <= size * 5 && body?.total_count === total &&
      Array.isArray(body[key]) && body[key].length === Math.min(size, total - entries.size),
    'Incomplete or oversized GitHub Actions evidence page');
    for (const entry of body[key]) {
      assert(positiveId(entry?.id) && !entries.has(entry.id), 'Duplicate or invalid GitHub Actions evidence ID');
      entries.set(entry.id, entry);
    }
    const links = link === null ? [] : link.split(/,\s*(?=<)/u);
    const next = [];
    for (const item of links) {
      const match = /^<([^<>]+)>; rel="(first|prev|next|last)"$/u.exec(item);
      assert(match, 'Invalid GitHub Actions pagination link');
      if (match[2] === 'next') next.push(new URL(match[1]));
    }
    assert(next.length === (entries.size < total ? 1 : 0), 'Incomplete GitHub Actions pagination');
    if (!next.length) return [...entries.values()];
    const url = next[0];
    // GitHub may use the numeric repository route in links. Construct our own scoped requests.
    const numericPath = '/repositories/' + repositoryId + scope.pathname.slice(api.length);
    assert(url.origin === 'https://api.github.com' && !url.username && !url.password && !url.hash &&
      (url.pathname === scope.pathname || url.pathname === numericPath) &&
      url.searchParams.size === scope.searchParams.size + 2 &&
      [...scope.searchParams].every(([name, value]) => url.searchParams.get(name) === value) &&
      url.searchParams.get('page') === String(page + 1) && url.searchParams.get('per_page') === String(size),
    'Unexpected GitHub Actions pagination target');
  }
  assert.fail('GitHub Actions evidence exceeded the pagination budget');
}

export async function hostedRunnerUnavailable(read, run, job) {
  if (job.conclusion !== 'cancelled' || job.steps.length || job.runner_id !== 0 ||
    job.runner_name !== '' || job.runner_group_id !== 0 || job.runner_group_name !== '') return false;
  const endpoint = api + '/check-runs/' + job.id;
  const check = await read(endpoint);
  assert(check.id === job.id && check.head_sha === run.head_sha && check.check_suite?.id === run.check_suite_id &&
    check.app?.slug === 'github-actions' && check.status === 'completed' && check.conclusion === 'cancelled',
  'Cannot verify GitHub-hosted cancellation check identity');
  const count = check.output?.annotations_count;
  assert(Number.isSafeInteger(count) && count >= 0 && count <= 100, 'Unknown cancellation annotation count');
  const annotations = await read(endpoint + '/annotations?per_page=100');
  assert(Array.isArray(annotations) && annotations.length === count, 'Incomplete runner cancellation annotations');
  const failures = annotations.filter(annotation => annotation?.annotation_level === 'failure');
  return failures.length === 1 && failures[0].path === '.github' &&
    failures[0].message === 'The job was not acquired by Runner of type hosted even after multiple attempts';
}

async function verifyAuthorization(get, scope, authorization, evidenceTime) {
  const read = async endpoint => (await get(endpoint)).body;
  const workflow = workflowId(await read(api + '/actions/workflows/authorize-release-waiver.yml'), authorizationPath);
  const prefix = 'Authorize Apple Silicon waiver ';
  const version = scope.ref.slice('refs/tags/'.length);
  const title = prefix + waiverScope(scope.ref, scope.commit, authorization.run, authorization.jobs);
  const readBindings = async () => (await pages(get, scope.repositoryId, api + '/actions/workflows/' + workflow +
    '/runs?event=workflow_dispatch&branch=main&head_sha=' + scope.commit, 'workflow_runs'))
    .filter(run => run.display_title?.startsWith(prefix + version + ':'));
  const bindings = await readBindings();
  assert(bindings.length === 1, 'Expected one independent authorization for this release');
  const [run] = bindings;
  const sameRepo = repo => repo?.id === scope.repositoryId && repo?.full_name === repository;
  assert(run.id === authorization.authorizationRun && run.run_attempt === 1 && run.display_title === title &&
    run.workflow_id === workflow && run.path === authorizationPath && run.head_sha === scope.commit && run.head_branch === 'main' &&
    run.event === 'workflow_dispatch' && sameRepo(run.repository) && sameRepo(run.head_repository) &&
    run.status === 'completed' && run.conclusion === 'success' && timestamp(run.created_at) &&
    Date.parse(run.created_at) >= evidenceTime && run.actor?.type === 'User' &&
    positiveId(run.actor.id) && run.triggering_actor?.id === run.actor.id,
  'Independent authorization does not match this release, candidate and runner evidence');
  const jobs = await pages(get, scope.repositoryId, api + '/actions/runs/' + run.id + '/attempts/1/jobs', 'jobs');
  assert(jobs.length === 1 && jobs[0].name === 'Authorize Apple Silicon waiver' && jobs[0].run_id === run.id &&
    jobs[0].run_attempt === 1 && jobs[0].head_sha === scope.commit && jobs[0].status === 'completed' &&
    jobs[0].conclusion === 'success' && positiveId(jobs[0].runner_id) && jobs[0].runner_group_name === 'GitHub Actions' &&
    jobs[0].steps?.some(step => step.name === 'Verify exact release authorization' && step.status === 'completed' &&
      step.conclusion === 'success'), 'Missing independent hosted authorization result');
  const latest = await readBindings();
  assert(latest.length === 1 && latest[0].id === run.id && latest[0].run_attempt === 1 &&
    latest[0].status === 'completed' && latest[0].conclusion === 'success', 'Authorization changed during verification');
}

export async function releaseEvidence({ scope, token, request = fetch, planned, verifyResult, recovery = false, waiver = false,
  authorization, preflight = false, strict = false, records = new Map() }) {
  assert(commitId(scope.commit) && positiveId(scope.repositoryId) &&
    (preflight || positiveId(scope.runId) && positiveId(scope.attempt)) &&
    /^refs\/tags\/v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.test(scope.ref),
  'Invalid publication evidence scope');
  const scoped = preflight || strict || authorization;
  if (authorization) {
    assert(!waiver && !recovery && authorization.ref === scope.ref && authorization.commit === scope.commit &&
      JSON.stringify(authorization.attempts) === '[1,2]', 'Apple Silicon authorization scope mismatch');
    waiverAnnotation(scope.ref, scope.commit, authorization.run, authorization.jobs, authorization.authorizationRun);
  }
  if (recovery) {
    assert(['runId', 'attempt', 'ref', 'commit'].every(key => scope[key] === releaseRecovery[key]),
      'Unexpected original recovery run or source');
  }
  if (waiver) {
    assert(!recovery && scope.ref === releaseWaiver.ref && scope.commit === releaseWaiver.commit && scope.attempt === 1,
      'Unexpected v1.2.10 waiver scope');
  }
  const tag = scope.ref.slice('refs/tags/'.length);
  const get = async endpoint => {
    const response = await githubRequest(endpoint, token, request);
    assert.equal(response.status, 200, 'GitHub Actions evidence query failed');
    const body = await response.json();
    if (planned !== undefined) {
      const route = endpoint.slice(api.length);
      const digest = regressionRecord(route, body);
      if (digest) {
        assert(!records.has(route) || records.get(route) === digest, 'Regression evidence changed during verification');
        records.set(route, digest);
      }
    }
    return { body, link: response.headers.get('link') };
  };
  const read = async endpoint => (await get(endpoint)).body;
  const [mainWorkflow, publishWorkflow] = await Promise.all([read(api + '/actions/workflows/verify.yml'),
    read(api + '/actions/workflows/publish.yml')]);
  const sources = [
    { id: workflowId(mainWorkflow, verifyPath), path: verifyPath, branch: 'main' },
    { id: workflowId(publishWorkflow, publishPath), path: publishPath, branch: tag }
  ];
  assert(sources[0].id !== sources[1].id, 'Regression and publication workflow identities overlap');
  const list = async source => {
    const runs = await pages(get, scope.repositoryId, api + '/actions/workflows/' + source.id + '/runs?event=push&branch=' +
      source.branch + (source.path === verifyPath ? '&head_sha=' + scope.commit : ''), 'workflow_runs');
    assert(source.path === verifyPath || runs.every(run => run.head_sha === scope.commit),
      'Release tag already has publication history for a different candidate commit');
    for (const run of runs) checkRun(run, scope, source.id, source.path, source.branch);
    return runs;
  };
  const [mainRuns, publishRuns] = await Promise.all(sources.map(list));
  const attempts = [...mainRuns, ...publishRuns].reduce((total, run) => total + run.run_attempt, 0);
  assert(attempts <= 30, 'Candidate Actions evidence exceeded the attempt budget');
  const current = publishRuns.find(run => run.id === scope.runId);
  if (waiver) {
    assert(mainRuns.length === 1 && mainRuns[0].id === releaseWaiver.regressionRunId &&
      mainRuns[0].run_attempt === releaseWaiver.cancelledJobs.length && mainRuns[0].conclusion === 'failure' &&
      publishRuns.length <= 1 && publishRuns.every(run => run.run_attempt === 1 && run.status === 'completed' &&
        run.conclusion === 'cancelled'), 'Unexpected candidate CI or competing tag publication for the v1.2.10 waiver');
  } else if (recovery) {
    assert(mainRuns.some(run => run.id === releaseRecovery.regressionRunId) &&
      current?.run_attempt === scope.attempt && current.status === 'completed' && current.conclusion === 'success',
    'Original recovery regression or publication attempt is missing');
  } else if (preflight) {
    assert(!publishRuns.length, 'A tag publication already exists; inspect the original run');
    assert(mainRuns.length > 0, 'Candidate main regression has not appeared');
  } else {
    assert(current?.run_attempt === scope.attempt && ['in_progress', 'queued'].includes(current.status),
      'Original publication attempt is not active');
    if (scoped) assert(publishRuns.length === 1, 'Competing publication run for the candidate tag');
  }
  const observations = [];
  let currentJobs, currentAttemptJobs;
  for (const [index, runs] of [mainRuns, publishRuns].entries()) {
    const source = sources[index], main = index === 0;
    for (const summary of runs) {
      if (main || recovery || summary.id !== scope.runId) {
        assert(summary.status === 'completed', (main ? 'Candidate main regression' : 'Other candidate publication') +
          ' is ' + summary.status + '; check again after it finishes');
      }
      const inherited = new Map();
      let inheritedGuard = false;
      for (let attempt = 1; attempt <= summary.run_attempt; attempt++) {
        const original = !main && summary.id === scope.runId && attempt === scope.attempt;
        const active = original && !recovery;
        if (active && planned === undefined) continue;
        const path = api + '/actions/runs/' + summary.id + '/attempts/' + attempt;
        const run = await read(path);
        checkRun(run, scope, source.id, source.path, source.branch);
        assert(run.id === summary.id && run.run_attempt === attempt && run.check_suite_id === summary.check_suite_id &&
          (active ? run.status !== 'completed' : run.status === 'completed') &&
          (active || attempt !== summary.run_attempt || run.conclusion === summary.conclusion),
        'GitHub Actions attempt changed or does not match the listed run');
        const rows = await pages(get, scope.repositoryId, path + '/jobs', 'jobs');
        if (waiver && !main) {
          const readOnlyJobs = new Set(['guard', 'regression-plan']);
          assert(rows.length && new Set(rows.map(job => job.name)).size === rows.length && rows.every(job =>
            job.run_id === run.id && job.run_attempt === run.run_attempt && job.head_sha === scope.commit &&
            job.status === 'completed' && (readOnlyJobs.has(job.name) || ['cancelled', 'skipped'].includes(job.conclusion) &&
              Array.isArray(job.steps) && job.steps.length === 0)) &&
            (await read(api + '/actions/runs/' + run.id + '/artifacts')).total_count === 0,
          'The normal tag run did not conclusively stop before tests or publication');
          continue;
        }
        const jobs = inspectJobs(rows, run, scope, main, inheritedGuard);
        if (main) {
          if (scoped) {
            const retryEvidence = await verifyRetryInventory(run, rows, route => read(api + route), summary.run_attempt > 1);
            if (retryEvidence && planned !== undefined) records.set(...retryEvidence);
          }
          if (scoped && run.conclusion === 'failure') {
            for (const job of jobs.values()) {
              if (job.state === 'cancelled-without-runner' &&
                await hostedRunnerUnavailable(read, run, rows.find(item => item.id === job.job))) job.state = 'infrastructure';
            }
          }
          mergeMainRegression(run, jobs, inherited, scoped);
        } else {
          const hasGuard = rows.some(job => job.name === 'guard');
          if (scoped && summary.run_attempt > 1) {
            const retryEvidence = await verifyRetryInventory(run, rows, route => read(api + route), true);
            if (planned !== undefined) records.set(...retryEvidence);
          }
          if (hasGuard) inheritedGuard = passingGuard(rows);
          mergeRegressionJobs(jobs, inherited);
        }
        if (waiver) {
          const cancelled = rows.find(job => job.id === releaseWaiver.cancelledJobs[attempt - 1]);
          assert(main && jobs.get(releaseWaiver.platform)?.job === cancelled?.id && cancelled?.conclusion === 'cancelled' &&
            cancelled.steps.length === 0 && [...jobs.values()].filter(job => job.platform !== releaseWaiver.platform)
              .every(job => job.state === 'passed'), 'The waiver requires both exact pre-test cancellations and all other platform passes');
        }
        if (original) {
          currentJobs = new Map(inherited);
          currentAttemptJobs = jobs;
          if (recovery) {
            const states = new Map(rows.map(job => [job.name, job]));
            const completedAs = (names, conclusion) => names.every(name =>
              states.get(name)?.status === 'completed' && states.get(name)?.conclusion === conclusion);
            assert(completedAs(['guard', 'regression-plan', 'regression-gate'], 'success') &&
              completedAs(['verify', 'build', 'release-inventory', 'npm', 'release'], 'skipped') &&
              jobs.size === 0 && (await read(api + '/actions/runs/' + run.id + '/artifacts')).total_count === 0,
            'Original recovery attempt did not conclusively stop before publication');
          }
        }
        observations.push(...jobs.values());
      }
    }
  }
  // A retry or a new run during the read could introduce newer contradictory evidence.
  const identify = runs => runs.map(run => [run.id, run.run_attempt, run.status, run.conclusion]).sort((a, b) => a[0] - b[0]);
  const identity = runs => identify(runs.filter(run => recovery || waiver || run.id !== scope.runId));
  const latest = await Promise.all(sources.map(list));
  assert.deepEqual(identity(latest[0]), identity(mainRuns), 'Candidate main regression evidence changed during inspection');
  assert.deepEqual(identity(latest[1]), identity(publishRuns), 'Candidate publication evidence changed during inspection');
  const results = summarize(observations, !!scoped);
  const missing = results.filter(result => result.state !== 'passed').map(result => result.platform);
  let infrastructure, retry;
  if (scoped && missing.length === 1) {
    const platform = missing[0];
    const result = results.find(item => item.platform === platform);
    const latest = result.latest;
    if (result.state === 'infrastructure' && latest?.state === 'infrastructure' && latest.source === 'main' &&
      mainRuns.some(run => run.id === latest.run && run.run_attempt === latest.attempt) &&
      observations.filter(job => job.source === 'main' && job.platform === platform && job.state === 'infrastructure').length === 1) {
      retry = { run: latest.run, attempts: [latest.attempt], jobs: [latest.job] };
    }
  }
  if (scoped && missing.length === 1 && missing[0] === arm && mainRuns.length === 1) {
    const [main] = mainRuns;
    const history = observations.filter(job => job.platform === arm);
    const other = observations.filter(job => job.platform !== arm);
    if (main.run_attempt <= 2 && history.length === main.run_attempt &&
      history.every((job, index) => job.source === 'main' && job.state === 'infrastructure' && job.attempt === index + 1) &&
      other.length === platforms.length - 1 && other.every(job => job.source === 'main' && job.attempt === 1 && job.state === 'passed')) {
      infrastructure = { run: main.id, attempts: history.map(job => job.attempt), jobs: history.map(job => job.job) };
    }
  }
  if (authorization) {
    assert(infrastructure?.run === authorization.run && infrastructure.jobs.length === 2 &&
      infrastructure.jobs.every((id, index) => id === authorization.jobs[index]),
    'Apple Silicon waiver requires the exact two GitHub runner failures and all three other platforms passing');
    if (planned !== undefined) assert(checkPlatforms(planned).length === 0 && verifyResult === 'skipped',
      'Unexpected Apple Silicon waiver regression plan');
    await verifyAuthorization(get, scope, authorization, results.find(result => result.platform === arm).latest.time);
    const afterAuthorization = await Promise.all(sources.map(list));
    assert.deepEqual(afterAuthorization.map(identity), latest.map(identity), 'Regression evidence changed during authorization verification');
    return { commit: scope.commit, missing: [], results, main: identify(mainRuns),
      waiver: { platform: arm, state: 'not tested', ...infrastructure } };
  }
  if (preflight) return { commit: scope.commit, missing, results,
    action: !missing.length ? 'tag' : retry ? 'retry-job' :
      infrastructure?.jobs.length === 2 ? 'authorization-required' : 'blocked',
    ...((retry || infrastructure) && { infrastructure: retry || infrastructure }) };
  if (strict && (retry || infrastructure)) assert.fail(retry ?
    'Hosted runner unavailable: retry only the original main job ' + retry.jobs[0] :
    'Two Apple Silicon runner failures require independent authorization bound to the original tag');
  if (strict && results.some(result => missing.includes(result.platform) && result.latest?.state === 'infrastructure')) {
    assert.fail('Hosted runner allocation failure requires reconciliation of the original job');
  }
  if (strict && planned !== undefined) assert(!observations.some(job => ['failed', 'cancelled', 'cancelled-without-runner', 'unverified'].includes(job.state) &&
    !results.some(result => result.platform === job.platform && result.state === 'passed' && result.decision.started > job.time)),
  'A failed or unverified regression requires a verified later pass');
  if (waiver) {
    assert.deepEqual(missing, [releaseWaiver.platform], 'Unexpected waived or missing platform');
    if (planned !== undefined) {
      assert(checkPlatforms(planned).length === 0 && verifyResult === 'skipped', 'Unexpected supplemental waiver result');
    }
    return { commit: scope.commit, missing: [], results, main: identify(mainRuns), waiver: {
      platform: releaseWaiver.platform, state: 'not tested', run: releaseWaiver.regressionRunId, jobs: releaseWaiver.cancelledJobs
    } };
  }
  const latestCurrent = latest[1].find(run => run.id === scope.runId);
  checkRun(latestCurrent, scope, sources[1].id, publishPath, tag);
  assert(latestCurrent.run_attempt === scope.attempt && (latestCurrent.status === 'completed') === recovery,
    'Publication attempt changed during inspection');

  if (recovery) assert(!missing.length, 'Recovery requires all four original platform results');
  if (planned !== undefined) {
    checkPlatforms(planned);
    const supplemental = [...(currentJobs?.values() ?? [])].map(job => job.platform + ' ' + job.state).join(', ');
    assert(currentJobs && verifyResult === (planned.length ? 'success' : 'skipped') &&
      [...currentAttemptJobs.keys()].every(platform => planned.includes(platform)) &&
      planned.every(platform => currentJobs.get(platform)?.state === 'passed'),
    'Supplemental regression jobs do not match the plan or did not all pass' + (supplemental ? ' (' + supplemental + ')' : ''));
    assert(!missing.length, 'Required regression evidence missing or invalidated for ' + missing.join(', '));
  }
  return { commit: scope.commit, missing, results, main: identify(mainRuns) };
}

export async function frozenRegressionSnapshot(runId, workflowCommit, read, readLog) {
  const origin = await verifyFrozenRecoveryOrigin(read, readLog);
  const scope = frozenRecovery;
  await verifyFrozenRecoveryExecution({ ...scope, runId, workflowCommit }, read, origin, readLog);
  const prefix = 'Verified Bridge regression evidence v1 ';
  const lines = receiptLines(await readLog(scope.gateJob)).filter(line => line.startsWith(prefix));
  assert(lines.length === 1, 'Original frozen regression gate receipt is missing or repeated');
  const snapshot = JSON.parse(lines[0].slice(prefix.length));
  assert(snapshot.repositoryId === origin.repositoryId && !snapshot.authorization && !snapshot.noRenewal &&
    JSON.stringify(snapshot.main) === JSON.stringify([[scope.regressionRun, 1, 'completed', 'success']]),
  'Original frozen gate did not rely on the exact unwaived candidate CI');
  const renewal = await verifyRegressionSnapshot(snapshot, { ...scope, runId: String(scope.runId) }, read);
  assert(renewal === null && /^[1-9][0-9]*$/u.test(runId), 'Frozen recovery regression evidence changed');
  return { ...snapshot, runId, originalRunId: scope.runId, noRenewal: true };
}

async function main(command, env) {
  if (command === 'preflight' || command === 'authorize') {
    const local = command === 'preflight';
    const fields = local ? process.argv.slice(3) : env.WAIVER_SCOPE?.split(':') ?? [];
    const [target, commit] = fields;
    const version = local ? target : target?.slice(1);
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    assert(commitId(commit) && git('rev-parse', 'HEAD') === commit &&
      !git('--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'), 'Preflight requires the clean, exact candidate checkout');
    checkPackage(JSON.parse(git('show', 'HEAD:package.json')), JSON.parse(git('show', 'HEAD:package-lock.json')), version);
    const token = local ? 'local-gh' : env.GH_TOKEN, request = local ? localGitHubRead : fetch;
    if (!local) {
      assert(fields.length === 5 && env.WAIVER_SCOPE === waiverScope('refs/tags/v' + version, commit, Number(fields[2]),
        fields.slice(3).map(Number)) && env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted' &&
        env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_REPOSITORY === repository && env.GITHUB_REF === 'refs/heads/main' &&
        env.GITHUB_SHA === commit && env.GITHUB_RUN_ATTEMPT === '1' && /^[A-Za-z0-9-]+$/u.test(env.GITHUB_ACTOR ?? '') &&
        env.GITHUB_ACTOR === env.GITHUB_TRIGGERING_ACTOR &&
        env.GITHUB_WORKFLOW_REF === repository + '/' + authorizationPath + '@refs/heads/main',
      'Expected a new canonical maintainer authorization for the current candidate');
      const permission = await githubRequest(api + '/collaborators/' + encodeURIComponent(env.GITHUB_ACTOR) + '/permission', token);
      assert(permission.status === 200 && ['admin', 'maintain'].includes((await permission.json()).role_name),
        'Waiver authorization requires repository maintenance authority');
    }
    const response = await githubRequest(api, token, request);
    assert.equal(response.status, 200, 'Candidate repository query failed');
    const repo = await response.json();
    assert(repo.full_name === repository && positiveId(repo.id), 'Unexpected candidate repository');
    const result = await releaseEvidence({ scope: { repositoryId: repo.id, ref: 'refs/tags/v' + version, commit },
      token, request, preflight: true });
    if (!local) assert(result.action === 'authorization-required' &&
      env.WAIVER_SCOPE === waiverScope('refs/tags/v' + version, commit, result.infrastructure.run, result.infrastructure.jobs),
    'Waiver authorization lacks the two exact eligible candidate job records');
    console.log(JSON.stringify(result));
    if (result.action === 'blocked') process.exitCode = 1;
    return;
  }
  if (command === 'verify-waiver-tag') return verifyWaiverTag(env, releaseEvidence);
  const dispatch = env.GITHUB_EVENT_NAME === 'workflow_dispatch';
  const waiver = env.RELEASE_WAIVER === 'true';
  const recovery = dispatch && !waiver;
  const checkout = dispatch ? env.GITHUB_SHA : env.EXPECTED_COMMIT;
  assert(commitId(env.EXPECTED_COMMIT) && commitId(checkout) &&
    execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() === checkout,
  'Regression checkout does not match the expected commit');
  if (command === 'runner') return checkHostedRunner(env.EXPECTED_PLATFORM, env.RUNNER_ENVIRONMENT, process.platform, process.arch);
  assert(['plan', 'gate'].includes(command) && env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted' &&
    env.GITHUB_REPOSITORY === repository && (dispatch || env.GITHUB_EVENT_NAME === 'push') &&
    env.GITHUB_WORKFLOW_REF === repository + '/' + publishPath + '@' + env.GITHUB_REF,
  'Expected the canonical tag publication workflow');
  if (dispatch || waiver) checkRecoveryWorkflow(env, repository);
  if (dispatch && env.FROZEN_RECOVERY === 'true') {
    assert(!waiver && env.EXPECTED_COMMIT === frozenRecovery.commit && env.GITHUB_RUN_ATTEMPT === '1',
      'Unexpected original frozen regression scope');
    const read = async route => {
      const response = await githubRequest(api + route, env.GH_TOKEN);
      assert.equal(response.status, 200, 'Could not verify frozen regression evidence');
      return response.json();
    };
    const snapshot = await frozenRegressionSnapshot(env.GITHUB_RUN_ID, env.GITHUB_SHA, read, id => readReleaseJobLog(id, env.GH_TOKEN));
    if (command === 'plan') {
      await appendFile(env.GITHUB_OUTPUT, 'missing=[]\n');
    } else {
      assert(env.MISSING_PLATFORMS === '[]' && env.VERIFY_RESULT === 'skipped', 'Frozen recovery cannot run supplemental CI');
      const verifier = await readFile(new URL('./release-evidence.mjs', import.meta.url));
      console.log('Verified Bridge regression evidence v1 ' + JSON.stringify(snapshot));
      await appendFile(env.GITHUB_OUTPUT, 'snapshot=' + JSON.stringify(snapshot) + '\nverifier_sha256=' +
        createHash('sha256').update(verifier).digest('hex') + '\n');
    }
    return;
  }
  const scope = { repositoryId: Number(env.GITHUB_REPOSITORY_ID),
    runId: recovery ? releaseRecovery.runId : Number(env.GITHUB_RUN_ID),
    attempt: recovery ? releaseRecovery.attempt : Number(env.GITHUB_RUN_ATTEMPT),
    ref: waiver ? releaseWaiver.ref : recovery ? releaseRecovery.ref : env.GITHUB_REF, commit: env.EXPECTED_COMMIT };
  const options = command === 'gate' ? { planned: checkPlatforms(JSON.parse(env.MISSING_PLATFORMS)), verifyResult: env.VERIFY_RESULT } : {};
  const authorization = env.RELEASE_WAIVER_SCOPE ? JSON.parse(env.RELEASE_WAIVER_SCOPE) : undefined;
  const records = new Map();
  const result = await releaseEvidence({ scope, token: env.GH_TOKEN, recovery, waiver, authorization, records,
    strict: !dispatch, ...options });
  console.log(JSON.stringify(result));
  if (command === 'plan') await appendFile(env.GITHUB_OUTPUT, 'missing=' + JSON.stringify(result.missing) + '\n');
  if (command === 'gate') {
    const snapshot = JSON.stringify({ runId: env.GITHUB_RUN_ID, ref: scope.ref, commit: scope.commit,
      repositoryId: scope.repositoryId, main: result.main, records: [...records], ...(waiver && { noRenewal: true }),
      ...(authorization && { authorization: { id: authorization.authorizationRun,
        title: 'Authorize Apple Silicon waiver ' + waiverScope(scope.ref, scope.commit, authorization.run, authorization.jobs) } }) });
    console.log('Verified Bridge regression evidence v1 ' + snapshot);
    const verifier = await readFile(new URL('./release-evidence.mjs', import.meta.url));
    await appendFile(env.GITHUB_OUTPUT, 'snapshot=' + snapshot + '\nverifier_sha256=' +
      createHash('sha256').update(verifier).digest('hex') + '\n');
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await main(process.argv[2], process.env); } catch (error) {
    console.error('Release regression evidence blocked: ' + (error instanceof assert.AssertionError
      ? error.message : 'A required input or GitHub Actions read could not be verified'));
    process.exitCode = 1;
  }
}
