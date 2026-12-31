import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { checkPackage, githubRequest, repository } from './release-package.mjs';
import { localGitHubRead } from './release-recovery.mjs';

const verifyPath = '.github/workflows/verify.yml';
const api = '/repos/' + repository;
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const commitId = value => typeof value === 'string' && /^[0-9a-f]{40}$/u.test(value);
const resolverName = 'resolve-codex';
const optionalPlatform = 'macos-15';
const versionStep = 'Verify resolved Codex CLI version';
const active = new Set(['queued', 'in_progress', 'requested', 'waiting', 'pending']);

export const targets = Object.freeze({
  'ubuntu-latest': ['linux', 'x64', 'Run npm test', 'Ubuntu native App Server smoke'],
  'windows-latest': ['win32', 'x64', 'Run npm test', 'Windows native App Server smoke'],
  'macos-15-intel': ['darwin', 'x64', 'macOS launcher regression and native launchd smoke', 'macOS native Codex and Tunnel Runtime smoke'],
  'macos-15': ['darwin', 'arm64', 'macOS launcher regression and native launchd smoke', 'macOS native Codex and Tunnel Runtime smoke']
});
export const platforms = Object.freeze(Object.keys(targets).filter(name => name !== optionalPlatform));
export const timestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value) &&
  Number.isFinite(Date.parse(value));
const conclusions = new Set(['success', 'failure', 'cancelled', 'skipped', 'timed_out', 'neutral', 'action_required', 'stale', 'startup_failure']);
export const requiredSetup = ['Run actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803',
  'Run actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38', 'Verify hosted runner platform and checkout',
  'Run npm ci --ignore-scripts --no-audit --no-fund'];
export function checkHostedRunner(platform, environment, os, arch) {
  assert(Object.hasOwn(targets, platform) && environment === 'github-hosted' &&
    targets[platform][0] === os && targets[platform][1] === arch, 'Unexpected regression runner environment or architecture');
}

export function workflowId(workflow, path) {
  assert(positiveId(workflow?.id) && workflow.path === path && workflow.state === 'active',
    'Could not verify the active regression workflow identity');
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
  if (!['cancelled', 'failure', 'startup_failure'].includes(job.conclusion) || job.steps.length ||
    !unassigned(job)) return false;
  const endpoint = api + '/check-runs/' + job.id;
  const check = await read(endpoint);
  assert(check.id === job.id && check.head_sha === run.head_sha && check.check_suite?.id === run.check_suite_id &&
    check.app?.slug === 'github-actions' && check.status === 'completed' && check.conclusion === job.conclusion,
  'Cannot verify GitHub-hosted cancellation check identity');
  const count = check.output?.annotations_count;
  assert(Number.isSafeInteger(count) && count >= 0 && count <= 100, 'Unknown cancellation annotation count');
  const annotations = await read(endpoint + '/annotations?per_page=100');
  assert(Array.isArray(annotations) && annotations.length === count, 'Incomplete runner cancellation annotations');
  const failures = annotations.filter(annotation => annotation?.annotation_level === 'failure');
  return failures.length === 1 && failures[0].path === '.github' &&
    failures[0].message === 'The job was not acquired by Runner of type hosted even after multiple attempts';
}

function unassigned(job) {
  return [null, 0].includes(job.runner_id) && [null, ''].includes(job.runner_name) &&
    [null, 0].includes(job.runner_group_id) && [null, ''].includes(job.runner_group_name);
}

function requiredSteps(platform) {
  return platform === resolverName ? [requiredSetup[1], 'Resolve stable Codex CLI version'] :
    [...requiredSetup.slice(0, 3), versionStep, requiredSetup[3], ...targets[platform].slice(2)];
}

async function inspectJob(read, run, job) {
  const resolver = job.name === resolverName;
  const platform = resolver ? resolverName : Object.keys(targets).find(name => job.name === 'verify (' + name + ')');
  const omitted = job.status === 'completed' && job.conclusion === 'skipped';
  const placeholder = omitted && job.name === 'verify';
  assert(platform || placeholder, 'Unexpected regression job');
  const label = resolver ? 'ubuntu-latest' : platform;
  assert(job.run_id === run.id && job.head_sha === run.head_sha &&
    positiveId(job.run_attempt) && job.run_attempt <= run.run_attempt &&
    job.check_run_url === 'https://api.github.com' + api + '/check-runs/' + job.id &&
    Array.isArray(job.labels) && (job.labels.length === 1 && job.labels[0] === label ||
      (omitted || job.status === 'queued') && !job.labels.length) &&
    Array.isArray(job.steps), 'Invalid regression job scope or runner label');
  assert(job.status === 'completed' ? conclusions.has(job.conclusion) &&
    timestamp(job.started_at) && timestamp(job.completed_at) && Date.parse(job.started_at) <= Date.parse(job.completed_at) :
    active.has(job.status) && job.conclusion === null && job.completed_at === null &&
    (job.started_at === null || timestamp(job.started_at)), 'Incomplete regression job status');
  if (omitted) assert(unassigned(job) && !job.steps.length && !resolver, 'Skipped regression job has execution evidence');
  assert(!unassigned(job) || !job.steps.length, 'Regression steps lack a runner assignment');
  const steps = new Map();
  const numbers = new Set();
  for (const step of job.steps) {
    assert(typeof step?.name === 'string' && !steps.has(step.name) && positiveId(step.number) && !numbers.has(step.number) &&
      (step.status === 'completed' ? conclusions.has(step.conclusion) :
        ['pending', 'in_progress', 'queued'].includes(step.status) && step.conclusion === null),
    'Invalid or duplicate regression step evidence');
    steps.set(step.name, step);
    numbers.add(step.number);
  }
  const failed = [...steps.values()].some(step => ['failure', 'timed_out', 'startup_failure'].includes(step.conclusion));
  let state;
  if (job.conclusion === 'success') {
    assert(positiveId(job.runner_id) && job.runner_group_name === 'GitHub Actions' &&
      requiredSteps(platform).every((name, index, required) => steps.get(name)?.conclusion === 'success' &&
        (!index || steps.get(required[index - 1]).number < steps.get(name).number)) &&
      !failed && [...steps.values()].every(step => step.status === 'completed' && step.conclusion !== 'cancelled'),
    'Successful regression job lacks complete hosted runner, test or native smoke evidence');
    state = 'passed';
  } else if (omitted) state = 'skipped';
  else if (failed) state = 'failed';
  else if (job.status !== 'completed') state = 'in progress';
  else if (platform !== optionalPlatform && await hostedRunnerUnavailable(read, run, job)) state = 'untested (hosted runner unavailable)';
  else if (['failure', 'timed_out', 'startup_failure'].includes(job.conclusion)) state = 'failed';
  else state = 'unverified';
  return { platform, state, run: run.id, attempt: job.run_attempt, job: job.id,
    started: Date.parse(job.started_at), ended: Date.parse(job.completed_at) };
}

function effectiveResult(results) {
  const sorted = results.toSorted((a, b) =>
    b.run - a.run || b.attempt - a.attempt || (b.job ?? 0) - (a.job ?? 0));
  const blockers = sorted.filter(job => ['failed', 'unverified'].includes(job.state) &&
    !sorted.some(pass => pass.state === 'passed' && pass.started > job.ended &&
      (pass.run !== job.run || pass.attempt > job.attempt)));
  return blockers[0] ?? sorted[0];
}

export async function candidateCI({ commit, repositoryId, token, request = fetch }) {
  assert(commitId(commit) && positiveId(repositoryId), 'Invalid candidate CI scope');
  const get = async endpoint => {
    const response = await githubRequest(endpoint, token, request);
    assert.equal(response.status, 200, 'Candidate CI evidence could not be read');
    return { body: await response.json(), link: response.headers.get('link') };
  };
  const read = async endpoint => (await get(endpoint)).body;
  const workflow = workflowId(await read(api + '/actions/workflows/verify.yml'), verifyPath);
  const scope = { commit, repositoryId };
  const listRuns = () => pages(get, repositoryId, api + '/actions/workflows/' + workflow +
    '/runs?event=push&branch=main&head_sha=' + commit, 'workflow_runs');
  const runs = await listRuns();
  const observations = new Map([resolverName, ...platforms].map(name => [name, []]));
  const historicalAppleSilicon = [];
  for (const run of runs) {
    checkRun(run, scope, workflow, verifyPath, 'main');
    assert(Array.isArray(run.referenced_workflows) && !run.referenced_workflows.length, 'Unexpected reused regression workflow');
    const jobs = await pages(get, repositoryId, api + '/actions/runs/' + run.id + '/jobs?filter=all', 'jobs');
    const results = new Map();
    for (const job of jobs) {
      const result = await inspectJob(read, run, job);
      const key = job.run_attempt + '/' + job.name;
      assert(!results.has(key), 'Duplicate regression job in the same attempt');
      results.set(key, result);
    }
    const ordered = [...results.values()].sort((a, b) => a.attempt - b.attempt);
    const byPlatform = new Map();
    let resolver;
    for (const attempt of new Set(ordered.map(job => job.attempt))) {
      const current = ordered.filter(job => job.attempt === attempt);
      assert(attempt === 1 || resolver, 'Missing original regression attempt');
      resolver = current.find(job => job.platform === resolverName) ?? resolver;
      assert(resolver, 'Missing shared Codex CLI resolver');
      if (resolver.attempt === attempt) {
        byPlatform.clear();
        observations.get(resolverName).push(resolver);
      }
      for (const job of current.filter(job => job.platform !== resolverName)) {
        if (job.state === 'skipped') {
          assert(resolver.state !== 'passed', 'Skipped regression job contradicts successful CLI resolution');
          continue;
        }
        assert(resolver.state === 'passed' && (job.state === 'in progress' || job.started >= resolver.ended),
          'Regression job ran without prior successful Codex CLI resolution');
        byPlatform.set(job.platform, job);
        if (job.platform === optionalPlatform) historicalAppleSilicon.push(job);
        else observations.get(job.platform).push(job);
      }
    }
    if (run.status === 'completed') {
      assert(resolver && (resolver.state === 'passed' ? platforms.every(platform => byPlatform.has(platform)) :
        resolver.state !== 'in progress'), 'Completed regression run has incomplete job evidence');
      const states = [resolver, ...byPlatform.values()].map(job => job.state);
      assert(!states.includes('in progress') &&
        (run.conclusion === 'success' ? states.every(state => state === 'passed') : states.some(state => state !== 'passed')),
      'Regression run conclusion contradicts its jobs');
    } else if (!resolver) {
      assert(!jobs.length && run.run_attempt === 1, 'Active regression run lost original job evidence');
      for (const entries of observations.values()) entries.push({ state: 'in progress', run: run.id, attempt: 1 });
    }
    if (resolver) for (const platform of platforms) {
      if (!byPlatform.has(platform)) observations.get(platform).push({ run: run.id, attempt: resolver.attempt,
        job: resolver.id, state: resolver.state === 'passed' || resolver.state === 'in progress'
          ? 'in progress' : 'untested (CLI resolution unavailable)' });
      else if (run.status !== 'completed' && !ordered.some(job => job.attempt === run.run_attempt)) {
        observations.get(platform).push({ state: 'in progress', run: run.id, attempt: run.run_attempt });
      }
    }
  }
  // Reject a changing run inventory, including a rerun starting during this read.
  const identity = rows => rows.map(run => [run.id, run.run_attempt, run.status, run.conclusion]).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(identity(await listRuns()), identity(runs), 'Candidate CI changed while being read; check again');
  const rows = [...observations].map(([name, entries]) => ({
    name, ...(effectiveResult(entries) ?? { state: 'untested (no main-push evidence)' })
  }));
  const blocked = rows.some(row => ['failed', 'unverified'].includes(row.state));
  if (historicalAppleSilicon.length) {
    rows.push({ name: optionalPlatform + ' (historical, advisory)', ...effectiveResult(historicalAppleSilicon) });
  }
  return { commit, rows, blocked };
}

export function renderCandidateCI(result) {
  const base = 'https://github.com/' + repository + '/actions';
  const link = base + '/workflows/verify.yml?query=branch%3Amain+event%3Apush';
  return ['### Candidate CI at ' + result.commit, '',
    '| Check | Observed state | Evidence |', '| --- | --- | --- |',
    ...result.rows.map(row => '| ' + row.name + ' | ' + row.state + ' | ' +
      (row.job ? '[Job](' + base + '/runs/' + row.run + '/job/' + row.job + ')' :
        row.run ? '[Run](' + base + '/runs/' + row.run + ')' : '[Main CI](' + link + ')') + ' |'), ''].join('\n');
}

export async function recordCandidateCI({ commit, repositoryId, token, summaryFile, request = fetch }) {
  let result;
  try {
    result = await candidateCI({ commit, repositoryId, token, request });
  } catch (error) {
    const message = 'Candidate CI could not be verified: ' + (error instanceof assert.AssertionError
      ? error.message : 'A required GitHub Actions read failed');
    if (summaryFile) await appendFile(summaryFile, message + '\n');
    assert.fail(message);
  }
  const summary = renderCandidateCI(result);
  console.log(summary);
  if (summaryFile) await appendFile(summaryFile, summary + '\n');
  return result;
}

async function main([command, version, commitArg], env) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (command === 'runner') {
    assert(commitId(env.EXPECTED_COMMIT) && git('rev-parse', 'HEAD') === env.EXPECTED_COMMIT,
      'Regression checkout does not match the expected commit');
    return checkHostedRunner(env.EXPECTED_PLATFORM, env.RUNNER_ENVIRONMENT, process.platform, process.arch);
  }
  const local = command === 'preflight';
  assert(local || ['gate', 'report'].includes(command), 'Expected runner, preflight, gate or report');
  const commit = local ? commitArg : env.EXPECTED_COMMIT;
  assert(commitId(commit), 'Invalid candidate commit');
  if (local) {
    assert(git('rev-parse', 'HEAD') === commit && !git('--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'),
      'Preflight requires the clean, exact candidate checkout');
    checkPackage(JSON.parse(git('show', 'HEAD:package.json')), JSON.parse(git('show', 'HEAD:package-lock.json')), version);
  } else assert(env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted' &&
    env.GITHUB_REPOSITORY === repository && (command !== 'gate' || env.GITHUB_SHA === commit &&
      env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_WORKFLOW_REF === repository + '/.github/workflows/publish.yml@' + env.GITHUB_REF),
  'Unexpected candidate CI caller');
  const token = local ? 'local-gh' : env.GH_TOKEN, request = local ? localGitHubRead : fetch;
  let repositoryId = Number(env.GITHUB_REPOSITORY_ID);
  if (local) {
    const repo = await (await githubRequest(api, token, request)).json();
    assert(repo.full_name === repository && positiveId(repo.id), 'Unexpected candidate repository');
    repositoryId = repo.id;
  }
  let result;
  try {
    result = await recordCandidateCI({ commit, repositoryId, token, request, summaryFile: env.GITHUB_STEP_SUMMARY });
  } catch (error) {
    if (command !== 'report' || !(error instanceof assert.AssertionError)) throw error;
    console.log('::warning::Candidate CI evidence could not be verified at audit time.');
    return;
  }
  if (result.blocked) {
    if (command === 'report') console.log('::warning::Candidate CI recorded a failure or an unverified terminal result.');
    else process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await main(process.argv.slice(2), process.env); } catch (error) {
    const message = 'Candidate CI could not be verified: ' + (error instanceof assert.AssertionError
      ? error.message : 'A required GitHub Actions read failed');
    console.error(message);
    process.exitCode = 1;
  }
}
