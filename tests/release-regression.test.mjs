import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { candidateCI, checkHostedRunner, platforms, renderCandidateCI, requiredSetup, targets } from '../scripts/release-regression.mjs';

const commit = 'a'.repeat(40);
const repository = { id: 42, full_name: 'devcodex-labs/codex-bridge' };
const api = 'https://api.github.com/repos/' + repository.full_name;
const workflow = { id: 99, path: '.github/workflows/verify.yml', state: 'active' };
const owner = { id: 42, type: 'User' };
const resolver = 'resolve-codex';
const time = second => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

function run(id = 100, changes = {}) {
  return { id, run_attempt: 1, workflow_id: workflow.id, path: workflow.path, head_sha: commit,
    event: 'push', head_branch: 'main', repository, head_repository: repository, actor: owner, triggering_actor: owner,
    status: 'completed', conclusion: 'success', check_suite_id: id + 100, referenced_workflows: [], ...changes };
}

function job(row, platform, options = {}) {
  const { attempt = 1, start = platform === resolver ? 0 : 5, end = platform === resolver ? 4 : 10,
    status = 'completed', conclusion = status === 'completed' ? 'success' : null, assigned = true,
    failure, changes = {} } = options;
  const id = row.id * 1000 + attempt * 10 + (platform === resolver ? 0 : platforms.indexOf(platform) + 1);
  const steps = platform === resolver ? [requiredSetup[1], 'Resolve stable Codex CLI version'] :
    [...requiredSetup.slice(0, 3), 'Verify resolved Codex CLI version', requiredSetup[3], ...targets[platform].slice(2)];
  return { id, check_run_url: api + '/check-runs/' + id, run_id: row.id, run_attempt: attempt, head_sha: commit,
    name: platform === resolver ? resolver : 'verify (' + platform + ')', status, conclusion,
    started_at: time(start), completed_at: status === 'completed' ? time(end) : null,
    labels: [platform === resolver ? 'ubuntu-latest' : platform],
    runner_id: assigned ? 73 : 0, runner_group_id: assigned ? 3 : 0,
    runner_name: assigned ? 'GitHub Actions 7' : '', runner_group_name: assigned ? 'GitHub Actions' : '',
    steps: assigned ? steps.map((name, i) => ({ name, number: i + 1, status: 'completed',
      conclusion: name === failure ? 'failure' : 'success' })) : [], ...changes };
}

function complete(row, options) {
  return [job(row, resolver), ...platforms.map(platform => job(row, platform, options?.[platform]))];
}

function fixture(runs, jobs = [], options = {}) {
  const calls = [];
  const get = async (href, init) => {
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.authorization, 'Bearer fixture');
    calls.push(href);
    if (href === api + '/actions/workflows/verify.yml') return Response.json(workflow);
    if (href === api + '/actions/workflows/99/runs?event=push&branch=main&head_sha=' + commit + '&per_page=20&page=1') {
      if (options.runRead) return options.runRead(calls);
      return Response.json({ total_count: runs.length, workflow_runs: runs });
    }
    for (const row of runs) {
      if (href === api + '/actions/runs/' + row.id + '/jobs?filter=all&per_page=20&page=1') {
        const selected = jobs.filter(job => job.run_id === row.id);
        return options.jobsRead?.(selected) ?? Response.json({ total_count: selected.length, jobs: selected });
      }
    }
    for (const row of jobs) {
      const observed = options.annotations?.get(row.id);
      if (href === row.check_run_url) return Response.json({
        id: row.id, head_sha: row.head_sha, check_suite: { id: runs.find(run => run.id === row.run_id).check_suite_id },
        app: { slug: 'github-actions' }, status: row.status, conclusion: row.conclusion,
        output: { annotations_count: observed?.length ?? 0 }, ...options.check
      });
      if (href === row.check_run_url + '/annotations?per_page=100') return Response.json(observed ?? []);
    }
    assert.fail('Unexpected request ' + href);
  };
  return { calls, read: () => candidateCI({ commit, repositoryId: repository.id, token: 'fixture', request: get }) };
}

const rowState = (result, name) => result.rows.find(row => row.name === name).state;
const arm = 'macos-15';
const hosted = { annotation_level: 'failure', path: '.github',
  message: 'The job was not acquired by Runner of type hosted even after multiple attempts' };

test('release observes only the exact main-push CI and requires real smoke evidence for a platform pass', async () => {
  const row = run();
  const { read, calls } = fixture([row], complete(row));
  const result = await read();
  assert.equal(result.blocked, false);
  assert.equal(result.rows.filter(row => row.state === 'passed').length, 5);
  assert.match(renderCandidateCI(result), /Job\]\(https:\/\/github.com\/devcodex-labs\/codex-bridge\/actions\/runs\/100\/job\//);
  assert.equal(calls.length, 4);
  const jobs = complete(row);
  jobs[4].steps.at(-1).conclusion = 'skipped';
  await assert.rejects(fixture([row], jobs).read(), /lacks complete hosted runner/);
});

test('missing or queued platforms are visible without blocking or passing', async () => {
  const missing = await fixture([]).read();
  assert.equal(missing.blocked, false);
  assert(missing.rows.every(row => row.state.includes('untested')));
  const row = run(100, { status: 'in_progress', conclusion: null });
  const result = await fixture([row], complete(row, { [arm]: { status: 'queued', assigned: false } })).read();
  assert.equal(result.blocked, false);
  assert.equal(rowState(result, arm), 'in progress');
  assert.match(renderCandidateCI(result), /macos-15 \| in progress \| \[Job\]/);
  const noJobs = await fixture([row]).read();
  assert(noJobs.rows.every(row => row.state === 'in progress'));
});

test('only verified hosted allocation failure means untested after cancellation', async () => {
  const row = run(100, { conclusion: 'failure' });
  const jobs = complete(row, { [arm]: { conclusion: 'cancelled', assigned: false } });
  const annotations = new Map([[jobs[4].id, [hosted, { annotation_level: 'notice', message: 'capacity' }]]]);
  const result = await fixture([row], jobs, { annotations }).read();
  assert.equal(result.blocked, false);
  assert.equal(rowState(result, arm), 'untested (hosted runner unavailable)');
  assert.match(renderCandidateCI(result), /macos-15 \| untested .*\[Job\]/);
  assert.equal((await fixture([row], jobs).read()).blocked, true);
  await assert.rejects(fixture([row], jobs, { annotations, check: { app: { slug: 'untrusted' } } }).read(), /cancellation check identity/);
  await assert.rejects(fixture([row], jobs, { annotations, check: { output: { annotations_count: 3 } } }).read(), /Incomplete runner/);
  const assigned = complete(row, { [arm]: { conclusion: 'cancelled' } });
  assert.equal(rowState(await fixture([row], assigned, { annotations }).read(), arm), 'unverified');
});

test('a resolver failure blocks all release writes even with a skipped matrix placeholder', async () => {
  const row = run(100, { conclusion: 'failure' });
  const failed = job(row, resolver, { conclusion: 'failure', failure: 'Resolve stable Codex CLI version' });
  const skipped = job(row, arm, { conclusion: 'skipped', assigned: false, changes: { name: 'verify', labels: [] } });
  const result = await fixture([row], [failed, skipped]).read();
  assert.equal(result.blocked, true);
  assert.equal(rowState(result, resolver), 'failed');
  assert(platforms.every(platform => rowState(result, platform).includes('untested')));
});

test('queued and infrastructure-only retries cannot conceal a real test failure', async () => {
  const row = run(100, { run_attempt: 2, status: 'in_progress', conclusion: null });
  const failed = complete(row, { [arm]: { conclusion: 'cancelled', failure: targets[arm][3] } });
  const queued = job(row, arm, { attempt: 2, status: 'queued', assigned: false, start: 20 });
  let result = await fixture([row], [...failed, queued]).read();
  assert.equal(rowState(result, arm), 'failed');
  assert.equal(result.rows.at(-1).attempt, 1);
  const finished = { ...row, status: 'completed', conclusion: 'failure' };
  const infra = job(finished, arm, { attempt: 2, conclusion: 'cancelled', assigned: false, start: 20, end: 21 });
  result = await fixture([finished], [...failed, infra], { annotations: new Map([[infra.id, [hosted]]]) }).read();
  assert.equal(rowState(result, arm), 'failed');
  const passed = { ...finished, conclusion: 'success' };
  const rerun = job(passed, arm, { attempt: 2, start: 20, end: 25 });
  result = await fixture([passed], [...failed, rerun]).read();
  assert.equal(result.blocked, false);
  assert.equal(result.rows.at(-1).attempt, 2);
});

test('a pass that overlaps a real failure cannot clear it, and a later real failure blocks', async () => {
  const broken = run(100, { conclusion: 'failure' });
  const good = run(101);
  const failed = complete(broken, { [arm]: { conclusion: 'failure', end: 20, failure: targets[arm][2] } });
  assert.equal((await fixture([broken, good], [...failed, ...complete(good)]).read()).blocked, true);
  assert.equal((await fixture([broken, good], [...failed, ...complete(good, { [arm]: { start: 21, end: 22 } })]).read()).blocked, false);
});

test('rejects forged scope, truncated history, contradictory success and changing run inventory', async () => {
  const row = run();
  for (const changes of [{ event: 'pull_request' }, { head_branch: 'dev' }, { head_sha: 'b'.repeat(40) },
    { workflow_id: 999 }, { head_repository: { ...repository, id: 999 } }, { referenced_workflows: [{}] }]) {
    const changed = { ...row, ...changes };
    await assert.rejects(fixture([changed], complete(changed)).read(), /does not match|Unexpected reused/);
  }
  const jobs = complete(row);
  await assert.rejects(fixture([row], jobs.slice(0, -1)).read(), /incomplete job evidence/);
  await assert.rejects(fixture([row], [...jobs, jobs[4]]).read(), /Duplicate/);
  await assert.rejects(fixture([row], jobs, { jobsRead: list => Response.json({ total_count: 6, jobs: list }) }).read(), /Incomplete/);
  await assert.rejects(fixture([row], jobs, { jobsRead: () => new Response(null, { status: 503 }) }).read(), /could not be read/);
  await assert.rejects(fixture([row], jobs, { runRead: calls => Response.json({ total_count: 1,
    workflow_runs: [{ ...row, run_attempt: calls.length > 2 ? 2 : 1 }] }) }).read(), /changed while being read/);
});

test('daily CI retains all four runner architectures and original test and smoke commands', () => {
  for (const [platform, [os, arch]] of Object.entries(targets)) {
    checkHostedRunner(platform, 'github-hosted', os, arch);
    assert.throws(() => checkHostedRunner(platform, 'self-hosted', os, arch), /architecture/);
    assert.throws(() => checkHostedRunner(platform, 'github-hosted', os, arch === 'x64' ? 'arm64' : 'x64'), /architecture/);
  }
  const ci = readFileSync(new URL('../.github/workflows/verify.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  assert.match(ci, /push:\n    branches: \[main\]\n  pull_request:\n    branches: \[main\]/);
  assert.match(ci, /os: \[ubuntu-latest, windows-latest, macos-15-intel, macos-15\]/);
  assert.equal((ci.match(/npm view @openai\/codex@latest/g) ?? []).length, 1);
  assert.match(ci, /needs: resolve-codex[\s\S]+CODEX_VERSION: \$\{\{ needs.resolve-codex.outputs.version \}\}/);
  assert.match(ci, /fail-fast: false/);
  assert.match(ci, /run: npm test/);
  assert.match(ci, /installed Codex non-experimental schema/g);
  assert.match(ci, /npm run doctor/);
  assert.doesNotMatch(ci, /workflow_call|continue-on-error/);
});
