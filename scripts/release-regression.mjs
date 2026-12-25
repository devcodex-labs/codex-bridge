import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { githubRequest, repository, verifyWaiverTag } from './release-package.mjs';
import { checkRecoveryWorkflow, releaseRecovery, releaseWaiver } from './release-recovery.mjs';

const targets = Object.freeze({
  'ubuntu-latest': ['linux', 'x64', 'Run npm test', 'Ubuntu native App Server smoke'],
  'windows-latest': ['win32', 'x64', 'Run npm test', 'Windows native App Server smoke'],
  'macos-15-intel': ['darwin', 'x64', 'macOS launcher regression and native launchd smoke', 'macOS native Codex and Tunnel Runtime smoke'],
  'macos-15': ['darwin', 'arm64', 'macOS launcher regression and native launchd smoke', 'macOS native Codex and Tunnel Runtime smoke']
});
export const platforms = Object.freeze(Object.keys(targets));
const verifyPath = '.github/workflows/verify.yml';
const publishPath = '.github/workflows/publish.yml';
const api = '/repos/' + repository;
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const commitId = value => typeof value === 'string' && /^[0-9a-f]{40}$/u.test(value);
const timestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value) &&
  Number.isFinite(Date.parse(value));
const conclusions = new Set(['success', 'failure', 'cancelled', 'skipped', 'timed_out', 'neutral', 'action_required', 'stale', 'startup_failure']);
const requiredSetup = ['Run actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803',
  'Run actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38', 'Verify hosted runner platform and checkout',
  'Run npm ci --ignore-scripts --no-audit --no-fund'];
const otherPublishJobs = new Set(['waiver-tag', 'guard', 'regression-plan', 'regression-gate', 'build', 'release-inventory', 'npm', 'release', 'publication-gate']);

function checkPlatforms(value) {
  assert(Array.isArray(value) && value.length <= platforms.length && new Set(value).size === value.length &&
    value.every(platform => platforms.includes(platform)), 'Invalid regression platform selection');
  return value;
}

export function checkHostedRunner(platform, environment, os, arch) {
  assert(Object.hasOwn(targets, platform) && environment === 'github-hosted' &&
    targets[platform][0] === os && targets[platform][1] === arch, 'Unexpected regression runner environment or architecture');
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

function workflowId(workflow, path) {
  assert(positiveId(workflow?.id) && workflow.path === path && workflow.state === 'active',
    'Could not verify the active regression or publication workflow identity');
  return workflow.id;
}

function checkRun(run, scope, workflow, path, branch) {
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

function inspectJobs(jobs, run, scope, main) {
  const byPlatform = new Map();
  const names = new Set();
  for (const job of jobs) {
    assert(typeof job.name === 'string' && !names.has(job.name) && job.run_id === run.id &&
      job.run_attempt === run.run_attempt && job.head_sha === scope.commit &&
      job.check_run_url === 'https://api.github.com' + api + '/check-runs/' + job.id,
    'Duplicate job or GitHub Actions job outside the run, attempt or candidate');
    names.add(job.name);
    if (!main && otherPublishJobs.has(job.name)) {
      if (job.name === 'waiver-tag') assert(job.status === 'completed' && job.conclusion === 'skipped', 'Waiver ran during ordinary publication');
      continue;
    }
    if (!main && job.name === 'verify') {
      assert(job.status === 'completed' && job.conclusion === 'skipped' && Array.isArray(job.steps) &&
        !job.steps.length && !positiveId(job.runner_id), 'Unexpected reusable workflow placeholder');
      continue;
    }
    const prefix = main ? 'verify (' : 'verify / verify (';
    const platform = platforms.find(name => job.name === prefix + name + ')');
    assert(platform && !byPlatform.has(platform) && Array.isArray(job.labels) &&
      job.labels.length === 1 && job.labels[0] === platform, 'Unexpected or duplicate regression platform job');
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
    const required = [...requiredSetup, ...targets[platform].slice(2)];
    const failedSteps = required.filter(name => steps.get(name)?.conclusion === 'failure');
    let state;
    if (job.conclusion === 'success') {
      assert(positiveId(job.runner_id) && job.runner_group_name === 'GitHub Actions' &&
        required.every((name, index) => steps.get(name)?.conclusion === 'success' &&
          (!index || steps.get(required[index - 1]).number < steps.get(name).number)),
      'Successful regression job lacks complete hosted runner, test or native smoke evidence');
      assert(![...steps.values()].some(step => ['failure', 'cancelled', 'timed_out'].includes(step.conclusion)),
        'Success contradicts regression step results');
      state = 'passed';
    } else if (failedSteps.length) state = 'failed';
    else if (job.conclusion === 'cancelled') {
      state = (job.runner_id === 0 || job.runner_id === null) && !job.steps.length ? 'cancelled-without-runner' : 'cancelled';
    } else if (job.conclusion === 'skipped') state = 'skipped';
    else state = 'unverified';
    byPlatform.set(platform, { platform, state, conclusion: job.conclusion, failedSteps, source: main ? 'main' : 'publish',
      run: run.id, attempt: run.run_attempt, job: job.id, started: Date.parse(job.started_at), time: Date.parse(job.completed_at) });
  }
  if (main) {
    assert(Array.isArray(run.referenced_workflows) && !run.referenced_workflows.length &&
      (run.conclusion === 'cancelled' || byPlatform.size === platforms.length) &&
      (run.conclusion !== 'success' || [...byPlatform.values()].every(job => job.state === 'passed')),
    'Incomplete or contradictory main regression matrix');
  } else if (byPlatform.size) {
    const references = run.referenced_workflows;
    assert(jobs.some(job => job.name === 'guard' && job.status === 'completed' && job.conclusion === 'success') &&
      Array.isArray(references) && references.length === 1 &&
      references[0]?.path === repository + '/' + verifyPath + '@' + scope.commit &&
      references[0].sha === scope.commit && references[0].ref === scope.ref,
    'Supplemental jobs lack the original guard or the same-commit reusable workflow');
  }
  return byPlatform;
}

function summarize(observations) {
  return platforms.map(platform => {
    const history = observations.filter(job => job.platform === platform)
      .sort((a, b) => b.time - a.time || b.attempt - a.attempt || b.job - a.job);
    // Cancellations and skips do not erase a real failure or an otherwise valid success.
    // A concurrent check that started before the failure is not a revalidation.
    const blocker = history.find(job => ['failed', 'unverified'].includes(job.state));
    const pass = history.find(job => job.state === 'passed' && (!blocker || job.started > blocker.time));
    const decision = pass ?? blocker ?? history[0];
    return { platform, state: decision?.state ?? 'missing', decision, latest: history[0] };
  });
}

export async function releaseEvidence({ scope, token, request = fetch, planned, verifyResult, recovery = false, waiver = false }) {
  assert(commitId(scope.commit) && positiveId(scope.repositoryId) && positiveId(scope.runId) &&
    positiveId(scope.attempt) && /^refs\/tags\/v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.test(scope.ref),
  'Invalid publication evidence scope');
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
    return { body: await response.json(), link: response.headers.get('link') };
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
      source.branch + '&head_sha=' + scope.commit, 'workflow_runs');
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
  } else {
    assert(current?.run_attempt === scope.attempt && ['in_progress', 'queued'].includes(current.status),
      'Original publication attempt is not active');
  }
  const observations = [];
  let currentJobs;
  for (const [index, runs] of [mainRuns, publishRuns].entries()) {
    const source = sources[index], main = index === 0;
    for (const summary of runs) {
      if (main || recovery || summary.id !== scope.runId) {
        assert(summary.status === 'completed', (main ? 'Candidate main regression' : 'Other candidate publication') +
          ' is ' + summary.status + '; check again after it finishes');
      }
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
        const jobs = inspectJobs(rows, run, scope, main);
        if (waiver) {
          const cancelled = rows.find(job => job.id === releaseWaiver.cancelledJobs[attempt - 1]);
          assert(main && jobs.get(releaseWaiver.platform)?.job === cancelled?.id && cancelled?.conclusion === 'cancelled' &&
            cancelled.steps.length === 0 && [...jobs.values()].filter(job => job.platform !== releaseWaiver.platform)
              .every(job => job.state === 'passed'), 'The waiver requires both exact pre-test cancellations and all other platform passes');
        }
        if (original) {
          currentJobs = jobs;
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
  const identity = runs => runs.filter(run => recovery || waiver || run.id !== scope.runId)
    .map(run => [run.id, run.run_attempt, run.status, run.conclusion]).sort((a, b) => a[0] - b[0]);
  const latest = await Promise.all(sources.map(list));
  assert.deepEqual(identity(latest[0]), identity(mainRuns), 'Candidate main regression evidence changed during inspection');
  assert.deepEqual(identity(latest[1]), identity(publishRuns), 'Candidate publication evidence changed during inspection');
  const results = summarize(observations);
  const missing = results.filter(result => result.state !== 'passed').map(result => result.platform);
  if (waiver) {
    assert.deepEqual(missing, [releaseWaiver.platform], 'Unexpected waived or missing platform');
    if (planned !== undefined) {
      assert(checkPlatforms(planned).length === 0 && verifyResult === 'skipped', 'Unexpected supplemental waiver result');
    }
    return { commit: scope.commit, missing: [], results, waiver: {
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
      currentJobs.size === planned.length && planned.every(platform => currentJobs.get(platform)?.state === 'passed'),
    'Supplemental regression jobs do not match the plan or did not all pass' + (supplemental ? ' (' + supplemental + ')' : ''));
    assert(!missing.length, 'Required regression evidence missing or invalidated for ' + missing.join(', '));
  }
  return { commit: scope.commit, missing, results };
}

async function main(command, env) {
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
  const scope = { repositoryId: Number(env.GITHUB_REPOSITORY_ID),
    runId: recovery ? releaseRecovery.runId : Number(env.GITHUB_RUN_ID),
    attempt: recovery ? releaseRecovery.attempt : Number(env.GITHUB_RUN_ATTEMPT),
    ref: waiver ? releaseWaiver.ref : recovery ? releaseRecovery.ref : env.GITHUB_REF, commit: env.EXPECTED_COMMIT };
  const options = command === 'gate' ? { planned: checkPlatforms(JSON.parse(env.MISSING_PLATFORMS)), verifyResult: env.VERIFY_RESULT } : {};
  const result = await releaseEvidence({ scope, token: env.GH_TOKEN, recovery, waiver, ...options });
  console.log(JSON.stringify(result));
  if (command === 'plan') await appendFile(env.GITHUB_OUTPUT, 'missing=' + JSON.stringify(result.missing) + '\n');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await main(process.argv[2], process.env); } catch (error) {
    console.error('Release regression evidence blocked: ' + (error instanceof assert.AssertionError
      ? error.message : 'A required input or GitHub Actions read could not be verified'));
    process.exitCode = 1;
  }
}
