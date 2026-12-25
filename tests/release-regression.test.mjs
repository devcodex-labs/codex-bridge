import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkHostedRunner, platforms, releaseEvidence } from '../scripts/release-regression.mjs';
import { releaseRecovery, releaseWaiver } from '../scripts/release-recovery.mjs';

const repo = { id: 29, full_name: 'devcodex-labs/codex-bridge' };
const root = '/repos/' + repo.full_name;
const tag = 'v1.3.0';
const scope = { repositoryId: repo.id, runId: 300, attempt: 1, ref: 'refs/tags/' + tag, commit: 'a'.repeat(40) };
const mainSpec = { id: 1, path: '.github/workflows/verify.yml', branch: 'main', state: 'active' };
const publishSpec = { id: 2, path: '.github/workflows/publish.yml', branch: tag, state: 'active' };
const setup = ['Run actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803',
  'Run actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38', 'Verify hosted runner platform and checkout',
  'Run npm ci --ignore-scripts --no-audit --no-fund'];
const fullTest = 'Run npm test', macTest = 'macOS launcher regression and native launchd smoke';
const smokes = ['Ubuntu native App Server smoke', 'Windows native App Server smoke',
  'macOS native Codex and Tunnel Runtime smoke', 'macOS native Codex and Tunnel Runtime smoke'];
const runner = { id: 61, type: 'User' };
const date = minute => new Date(Date.UTC(2026, 11, 24, 12, minute)).toISOString();

function run(spec, overrides = {}) {
  const id = spec === mainSpec ? 100 : scope.runId;
  return { id, workflow_id: spec.id, path: spec.path, head_branch: spec.branch, head_sha: scope.commit, run_attempt: 1,
    check_suite_id: id + 20, event: 'push', repository: repo, head_repository: repo, actor: runner, triggering_actor: runner,
    status: spec === mainSpec ? 'completed' : 'in_progress', conclusion: spec === mainSpec ? 'success' : null,
    referenced_workflows: spec === mainSpec ? [] :
      [{ path: repo.full_name + '/' + mainSpec.path + '@' + scope.commit, ref: scope.ref, sha: scope.commit }],
    ...overrides };
}

function platformJob(source, platform, { conclusion = 'success', at = 10, started = at - 1, testFailed = false } = {}) {
  const index = platforms.indexOf(platform);
  const id = 100 * source.id + 10 * source.run_attempt + index;
  const names = [...setup, index < 2 ? fullTest : macTest, smokes[index]];
  const steps = ['cancelled', 'skipped'].includes(conclusion) && !testFailed ? [] :
    names.map((name, number) => ({ name, number: number + 1, status: 'completed',
      conclusion: testFailed && name === names[4] ? 'failure' : 'success' }));
  return { id, run_id: source.id, run_attempt: source.run_attempt, head_sha: source.head_sha,
    check_run_url: 'https://api.github.com' + root + '/check-runs/' + id,
    name: (source.workflow_id === mainSpec.id ? 'verify (' : 'verify / verify (') + platform + ')', labels: [platform],
    status: 'completed', conclusion, started_at: date(started), completed_at: date(at),
    runner_id: steps.length ? 74 : 0, runner_group_name: steps.length ? 'GitHub Actions' : '', steps };
}

function publicationJobs(source, selection, options) {
  const guard = platformJob(source, platforms[0]);
  return [{ ...guard, name: 'guard', id: guard.id + 9,
    check_run_url: 'https://api.github.com' + root + '/check-runs/' + (guard.id + 9) },
  ...selection.map(platform => platformJob(source, platform, options))];
}

function fixture({ main = [run(mainSpec)], publication = [run(publishSpec)], jobs = new Map(), change, ...overrides } = {}) {
  const saved = new Map();
  for (const item of [...main, ...publication]) saved.set(item.id + ':' + item.run_attempt, item);
  const active = overrides.scope ?? scope;
  const summaries = items => [...new Map(items.map(item => [item.id, item])).values()];
  let filteredMainReads = 0;
  return options => releaseEvidence({ scope: active, token: 'fixture', request: async (raw, requestOptions) => {
    const url = new URL(raw);
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(requestOptions.method, 'GET');
    assert.equal(requestOptions.redirect, 'error');
    assert.equal(requestOptions.headers.authorization, 'Bearer fixture');
    const path = url.pathname.slice(root.length);
    assert(url.pathname.startsWith(root + '/'));
    let body, key, entries;
    if (path === '/actions/workflows/verify.yml') body = mainSpec;
    else if (path === '/actions/workflows/publish.yml') body = publishSpec;
    else if (path === '/actions/workflows/1/runs' || path === '/actions/workflows/2/runs') {
      const isMain = path.includes('/1/');
      if (isMain) filteredMainReads++;
      assert.equal(url.searchParams.get('branch'), isMain ? 'main' : active.ref.slice('refs/tags/'.length));
      assert.equal(url.searchParams.get('head_sha'), active.commit);
      assert.equal(url.searchParams.get('event'), 'push');
      key = 'workflow_runs';
      entries = summaries(isMain ? main : publication);
    } else if (path === '/actions/runs/' + releaseRecovery.runId + '/artifacts' || path === '/actions/runs/700/artifacts') {
      body = { total_count: 0, artifacts: [] };
    } else {
      const [, id, attempt, list] = /^\/actions\/runs\/(\d+)\/attempts\/(\d+)(\/jobs)?$/u.exec(path) ?? [];
      body = saved.get(id + ':' + attempt);
      assert(body, 'unexpected attempt query: ' + path);
      if (list) {
        key = 'jobs';
        entries = jobs.get(id + ':' + attempt) ??
          (body.workflow_id === mainSpec.id ? platforms.map(platform => platformJob(body, platform)) : publicationJobs(body, []));
      }
    }
    let link;
    if (key) {
      const page = Number(url.searchParams.get('page')), size = Number(url.searchParams.get('per_page'));
      body = { total_count: entries.length, [key]: entries.slice((page - 1) * size, page * size) };
      if (page * size < entries.length) {
        const next = new URL(url);
        next.searchParams.set('page', String(page + 1));
        link = '<' + next.href + '>; rel="next"';
      }
    }
    return change?.({ url, path, body: structuredClone(body), link, filteredMainReads }) ??
      Response.json(body, { headers: link ? { link } : {} });
  }, ...options });
}

test('same-candidate main push evidence covers the four platforms with no supplemental matrix', async () => {
  const current = run(publishSpec);
  const placeholder = platformJob(current, platforms[0], { conclusion: 'skipped' });
  const waiverId = placeholder.id + 8;
  const jobs = new Map([['300:1', [{ ...placeholder, name: 'verify' }, {
    ...placeholder, name: 'waiver-tag', id: waiverId, check_run_url: 'https://api.github.com' + root + '/check-runs/' + waiverId
  }, ...publicationJobs(current, [])]]]);
  const check = fixture({ jobs });
  const planned = await check();
  assert.deepEqual(planned.missing, []);
  assert(planned.results.every(result => result.state === 'passed' && result.decision.source === 'main'));
  assert.deepEqual((await check({ planned: [], verifyResult: 'skipped' })).missing, []);
  await assert.rejects(check({ planned: [], verifyResult: 'success' }), /Supplemental/);
});

test('pinned recovery reuses verified main evidence only after the original run proves no publication', async () => {
  const recoveryScope = { ...scope, runId: releaseRecovery.runId, ref: releaseRecovery.ref, commit: releaseRecovery.commit };
  const stable = run(mainSpec, { id: releaseRecovery.regressionRunId, head_sha: recoveryScope.commit });
  const original = run(publishSpec, { id: recoveryScope.runId, head_sha: recoveryScope.commit,
    head_branch: 'v' + releaseRecovery.version, status: 'completed', conclusion: 'success', referenced_workflows: [] });
  const originals = ['guard', 'regression-plan', 'regression-gate', 'verify', 'build', 'release-inventory', 'npm', 'release']
    .map((name, index) => {
      const row = platformJob(original, platforms[0], { conclusion: index < 3 ? 'success' : 'skipped' });
      const id = row.id + index;
      return { ...row, id, name, check_run_url: 'https://api.github.com' + root + '/check-runs/' + id };
    });
  const create = ({ rows = originals, mainJobs, change, ...extra } = {}) => {
    const jobs = new Map([[original.id + ':1', rows]]);
    if (mainJobs) jobs.set(stable.id + ':1', mainJobs);
    return fixture({ main: [stable], publication: [original], scope: recoveryScope, jobs, change, ...extra });
  };
  const options = { recovery: true, planned: [], verifyResult: 'skipped' };
  assert.deepEqual((await create()(options)).missing, []);
  await assert.rejects(create()({ ...options, verifyResult: 'success' }), /Supplemental/);
  await assert.rejects(create({ scope: { ...recoveryScope, commit: 'e'.repeat(40) } })(options), /Unexpected original recovery/);
  await assert.rejects(create({ rows: originals.map(job => job.name === 'npm' ? { ...job, conclusion: 'success' } : job) })(options),
    /did not conclusively stop/);
  await assert.rejects(create({ change: ({ path }) => path.endsWith('/artifacts') ? Response.json({ total_count: 1 }) : undefined })(options),
    /did not conclusively stop/);
  await assert.rejects(create({ main: [{ ...stable, conclusion: 'failure' }],
    mainJobs: platforms.map((platform, index) => platformJob(stable, platform, index === 3 ? { conclusion: 'cancelled' } : {}))
  })(options), /all four original platform results/);
});

test('v1.2.10 alone can waive the two pinned cancellations before any test step', async () => {
  const frozen = { ...scope, commit: releaseWaiver.commit, ref: releaseWaiver.ref };
  const attempts = [1, 2].map(run_attempt => run(mainSpec, { id: releaseWaiver.regressionRunId,
    head_sha: frozen.commit, run_attempt, conclusion: 'failure' }));
  const getJobs = (row, bad) => platforms.map(platform => {
    const arm = platform === releaseWaiver.platform;
    const job = platformJob(row, platform, { conclusion: arm ? 'cancelled' : 'success' });
    const id = arm ? releaseWaiver.cancelledJobs[row.run_attempt - 1] : job.id;
    return bad({ ...job, id, check_run_url: 'https://api.github.com' + root + '/check-runs/' + id }, platform);
  });
  const verify = (bad = job => job, overrides = {}) => fixture({
    publication: [], main: attempts, scope: frozen, jobs: new Map(attempts.map(row => [row.id + ':' + row.run_attempt, getJobs(row, bad)])),
    ...overrides
  });
  const gate = { waiver: true, planned: [], verifyResult: 'skipped' };
  const accepted = await verify()(gate);
  assert.deepEqual(accepted.missing, []);
  assert.equal(accepted.waiver.state, 'not tested');
  assert.equal(accepted.results.find(row => row.platform === releaseWaiver.platform).state, 'cancelled-without-runner');
  await assert.rejects(verify()({ ...gate, waiver: false }), /not active/);
  await assert.rejects(verify()({ ...gate, verifyResult: 'success' }), /supplemental waiver/);
  await assert.rejects(verify(undefined, { scope: { ...frozen, commit: 'd'.repeat(40) } })(gate), /waiver scope/);
  await assert.rejects(verify(undefined, { scope: { ...frozen, ref: scope.ref } })(gate), /waiver scope/);
  await assert.rejects(verify(undefined, { main: attempts.slice(0, 1) })(gate), /competing tag publication/);
  await assert.rejects(verify((job, platform) => platform === releaseWaiver.platform ? { ...job,
    steps: [{ name: macTest, status: 'completed', conclusion: 'failure', number: 1 }] } : job)(gate), /pre-test cancellations/);
  await assert.rejects(verify((job, platform) => platform === 'windows-latest' ? { ...job, conclusion: 'failure' } : job)(gate),
    /other platform passes/);
  const automatic = run(publishSpec, { id: 700, head_branch: 'v1.2.10', head_sha: frozen.commit,
    status: 'completed', conclusion: 'cancelled' });
  const noWrite = [{ name: 'guard', conclusion: 'success' }, { name: 'npm', conclusion: 'skipped', steps: [] }]
    .map((job, index) => ({ ...job, id: 800 + index, run_id: automatic.id, run_attempt: 1, head_sha: frozen.commit,
      status: 'completed' }));
  const withTagRun = (rows, overrides = {}) => fixture({ main: attempts, publication: [automatic], scope: frozen,
    jobs: new Map([...attempts.map(row => [row.id + ':' + row.run_attempt, getJobs(row, job => job)]), ['700:1', rows]]),
    ...overrides });
  assert.equal((await withTagRun(noWrite)(gate)).waiver.state, 'not tested');
  await assert.rejects(withTagRun([noWrite[0], { ...noWrite[1], conclusion: 'cancelled', steps: [{ name: 'publish' }] }])(gate),
    /stop before tests or publication/);
  await assert.rejects(withTagRun(noWrite, { change: ({ path }) => path === '/actions/runs/700/artifacts'
    ? Response.json({ total_count: 1 }) : undefined })(gate), /stop before tests or publication/);
});

test('a cancelled runner leaves only its platform to supplement with real release evidence', async () => {
  const initial = run(mainSpec, { conclusion: 'failure' });
  const current = run(publishSpec);
  const arm = 'macos-15';
  const mainJobs = platforms.map(platform => platformJob(initial, platform,
    platform === arm ? { conclusion: 'cancelled' } : undefined));
  const check = fixture({ main: [initial],
    jobs: new Map([['100:1', mainJobs], ['300:1', publicationJobs(current, [arm], { at: 20 })]]) });
  const plan = await check();
  assert.deepEqual(plan.missing, [arm]);
  assert.equal(plan.results.at(-1).state, 'cancelled-without-runner');
  const gate = await check({ planned: plan.missing, verifyResult: 'success' });
  assert.deepEqual(gate.missing, []);
  assert.equal(gate.results.at(-1).decision.source, 'publish');
  assert(gate.results.slice(0, -1).every(result => result.decision.source === 'main'));
  for (const verifyResult of ['failure', 'skipped', 'cancelled', undefined]) {
    await assert.rejects(check({ planned: [arm], verifyResult }), /Supplemental/);
  }
});

test('absent main evidence requires all four actual jobs and cannot pass via an empty or partial selection', async () => {
  const current = run(publishSpec);
  const check = fixture({ main: [], jobs: new Map([['300:1', publicationJobs(current, platforms)]]) });
  assert.deepEqual((await check()).missing, platforms);
  assert.deepEqual((await check({ planned: platforms, verifyResult: 'success' })).missing, []);
  await assert.rejects(check({ planned: [], verifyResult: 'skipped' }), /Supplemental/);
  await assert.rejects(fixture({ main: [] })({ planned: [], verifyResult: 'skipped' }), /Required regression evidence/);
  for (const planned of [[platforms[0]], [platforms[0], platforms[0]], ['other-runner']]) {
    await assert.rejects(check({ planned, verifyResult: 'success' }), /Supplemental|Invalid regression platform/);
  }
  const partial = fixture({ main: [], jobs: new Map([['300:1', publicationJobs(current, platforms.slice(1))]]) });
  await assert.rejects(partial({ planned: platforms, verifyResult: 'success' }), /Supplemental/);
});

test('a real later failure invalidates older and overlapping passes, even after a cancellation', async () => {
  const old = run(mainSpec);
  const failed = run(mainSpec, { id: 102, conclusion: 'failure' });
  const cancelled = run(mainSpec, { id: 103, conclusion: 'cancelled' });
  const current = run(publishSpec);
  const windows = 'windows-latest';
  const jobs = new Map([
    ['100:1', platforms.map(platform => platformJob(old, platform, { started: 5, at: 25 }))],
    ['102:1', platforms.map(platform => platformJob(failed, platform, platform === windows
      ? { conclusion: 'failure', testFailed: true, at: 20 } : { at: 20 }))],
    ['103:1', [platformJob(cancelled, windows, { conclusion: 'cancelled', at: 30 })]],
    ['300:1', publicationJobs(current, [windows], { started: 31, at: 34 })]
  ]);
  const check = fixture({ main: [old, failed, cancelled], jobs });
  const plan = await check();
  assert.deepEqual(plan.missing, [windows]);
  const result = plan.results[1];
  assert.equal(result.decision.state, 'failed');
  assert.deepEqual(result.decision.failedSteps, [fullTest]);
  assert.equal(result.latest.state, 'cancelled-without-runner');
  assert.deepEqual((await check({ planned: [windows], verifyResult: 'success' })).missing, []);
});

test('earlier publication attempts can supply real passes or invalidate old main evidence', async () => {
  const arm = 'macos-15';
  const intel = 'macos-15-intel';
  const main = run(mainSpec, { conclusion: 'failure' });
  const before = run(publishSpec, { status: 'completed', conclusion: 'failure' });
  const current = run(publishSpec, { run_attempt: 2 });
  const jobs = new Map([
    ['100:1', platforms.map(platform => platformJob(main, platform, platform === arm ? { conclusion: 'cancelled' } : {}))],
    ['300:1', [...publicationJobs(before, [arm], { at: 20 }), platformJob(before, intel,
      { at: 20, conclusion: 'failure', testFailed: true })]],
    ['300:2', publicationJobs(current, [intel], { at: 25 })]
  ]);
  const check = fixture({ main: [main], publication: [before, current], jobs, scope: { ...scope, attempt: 2 } });
  const plan = await check();
  assert.deepEqual(plan.missing, [intel]);
  assert.equal(plan.results.at(-1).decision.attempt, 1);
  assert.deepEqual((await check({ planned: [intel], verifyResult: 'success' })).missing, []);
});

test('failed steps matter even on cancelled jobs and a normal cancellation can preserve a valid pass', async () => {
  const previous = run(mainSpec);
  const cancelled = run(mainSpec, { id: 101, conclusion: 'cancelled' });
  const [ubuntu, windows] = platforms;
  const check = fixture({ main: [previous, cancelled], jobs: new Map([['101:1', [
    platformJob(cancelled, ubuntu, { conclusion: 'cancelled', at: 20 }),
    platformJob(cancelled, windows, { conclusion: 'cancelled', testFailed: true, at: 20 })
  ]]]) });
  const plan = await check();
  assert.deepEqual(plan.missing, [windows]);
  assert.equal(plan.results[0].latest.state, 'cancelled-without-runner');
  assert.equal(plan.results[1].decision.state, 'failed');
});

test('rejects old commits, PRs, manual runs, wrong workflow IDs and invalid push principals', async () => {
  for (const mutation of [{ head_sha: 'b'.repeat(40) }, { event: 'pull_request' }, { event: 'workflow_dispatch' },
    { workflow_id: 2 }, { path: publishSpec.path }, { head_branch: 'other' }, { repository: { ...repo, id: 44 } },
    { head_repository: { ...repo, full_name: 'other/bridge' } }, { actor: null }, { triggering_actor: { id: 0, type: 'User' } }]) {
    await assert.rejects(fixture({ main: [run(mainSpec, mutation)] })(), /does not match/, JSON.stringify(mutation));
  }
  const queued = run(mainSpec, { status: 'queued', conclusion: null });
  await assert.rejects(fixture({ main: [queued] })(), /main regression is queued/);
});

test('rejects unknown source, incomplete attempt, forged jobs, duplicate jobs and skipped required steps', async () => {
  for (const change of [
    ({ path, body }) => path === '/actions/workflows/verify.yml' ? Response.json({ ...body, path: publishSpec.path }) : undefined,
    ({ path, body }) => path === '/actions/runs/100/attempts/1' ? Response.json({ ...body, run_attempt: 2 }) : undefined,
    ({ path, body }) => path === '/actions/runs/100/attempts/1' ? Response.json({ ...body, referenced_workflows: [{ path: 'other' }] }) : undefined
  ]) await assert.rejects(fixture({ change })(), /identity|attempt|main regression matrix/);

  const main = run(mainSpec);
  const current = run(publishSpec);
  const normal = platforms.map(platform => platformJob(main, platform));
  for (const change of [job => { job.head_sha = 'b'.repeat(40); }, job => { job.run_id = 7; },
    job => { job.run_attempt = 2; }, job => { job.check_run_url = 'https://example.test/checks/1'; },
    job => { job.labels = ['windows-latest']; }, job => { job.runner_id = 0; },
    job => { job.runner_group_name = 'self-hosted'; }, job => { job.steps.pop(); },
    job => { job.steps.at(-1).conclusion = 'skipped'; }, job => { job.steps[2].conclusion = 'skipped'; },
    job => { job.steps.push(job.steps.at(-1)); }, job => { job.status = 'in_progress'; }]) {
    const altered = structuredClone(normal);
    change(altered[0]);
    await assert.rejects(fixture({ jobs: new Map([['100:1', altered]]) })(), /regression|GitHub Actions job/i);
  }
  await assert.rejects(fixture({ jobs: new Map([['100:1', normal.slice(1)]]) })(), /main regression matrix/);
  await assert.rejects(fixture({ jobs: new Map([['100:1', [normal[0], ...normal]]]) })(), /Duplicate/);
  const wrongRef = { ...current, referenced_workflows: [{ ...current.referenced_workflows[0], sha: 'b'.repeat(40) }] };
  await assert.rejects(fixture({ main: [], publication: [wrongRef],
    jobs: new Map([['300:1', publicationJobs(wrongRef, platforms)]]) })({ planned: platforms, verifyResult: 'success' }),
  /same-commit reusable workflow/);
});

test('failed, malformed, truncated, redirected and overlapping Actions pages fail closed', async () => {
  for (const status of [302, 403, 429, 500]) {
    await assert.rejects(fixture({ change: ({ path }) => path.endsWith('/1/runs') ? new Response(null, { status }) : undefined })(),
      /query failed/);
  }
  const main = Array.from({ length: 21 }, (_, index) => run(mainSpec, { id: 100 + index }));
  assert.deepEqual((await fixture({ main })()).missing, []);
  const numeric = ({ body, link }) => Response.json(body,
    { headers: { link: link.replace(root, '/repositories/' + repo.id) } });
  assert.deepEqual((await fixture({ main, change: details => details.path.endsWith('/1/runs') && details.link ?
    numeric(details) : undefined })()).missing, []);
  for (const change of [
    ({ body }) => Response.json({ ...body, total_count: 1000 }),
    ({ body }) => Response.json({ ...body, workflow_runs: body.workflow_runs.slice(1) }),
    ({ body }) => Response.json(body),
    ({ body, link }) => Response.json(body, { headers: { link: link.replace('api.github.com', 'example.test') } }),
    ({ body, link }) => Response.json(body, { headers: { link: link.replace(root, '/repositories/99') } }),
    ({ body, link }) => Response.json(body, { headers: { link: link.replace('page=2', 'page=3') } })
  ]) {
    await assert.rejects(fixture({ main, change: details => details.path.endsWith('/1/runs') &&
      details.url.searchParams.get('page') === '1' ? change(details) : undefined })(), /page|pagination/);
  }
  await assert.rejects(fixture({ main, change: ({ url, path, body }) => path.endsWith('/1/runs') &&
    url.searchParams.get('page') === '2' ? Response.json({ ...body, workflow_runs: [main[0]] }) : undefined })(), /Duplicate/);
  await assert.rejects(fixture({ change: ({ path, body, filteredMainReads }) => path.endsWith('/1/runs') &&
    filteredMainReads === 2 ? Response.json({ ...body, workflow_runs: [run(mainSpec, { run_attempt: 2 })] }) : undefined })(),
  /changed during inspection/);
});

test('workflow wiring preserves hosted architecture, the four-platform default and the build barrier', () => {
  const yaml = name => readFileSync(new URL('../.github/workflows/' + name + '.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const verify = yaml('verify'), publish = yaml('publish');
  assert.match(verify, /fail-fast: false/);
  assert.ok(verify.includes(JSON.stringify(platforms)));
  assert.doesNotMatch(verify, /1\.2\.7|continue-on-error/);
  assert.match(verify, /Verify hosted runner platform and checkout[\s\S]+npm ci[\s\S]+npm test/);
  for (const smoke of smokes) assert.ok(verify.includes(smoke), smoke);
  assert.match(publish, /regression-gate:\n    needs: \[guard, regression-plan, verify\][\s\S]+VERIFY_RESULT: \$\{\{ needs\.verify\.result \}\}/);
  assert.match(publish, /build:\n    needs: \[guard, regression-gate\]\n    if: [^\n]+\n    runs-on: windows-latest/);
  for (const job of ['regression-plan', 'regression-gate']) {
    const block = publish.split('\n  ' + job + ':\n')[1].split(/\n  [\w-]+:\n/u)[0];
    assert.match(block, /permissions:\n      actions: read\n      contents: read/);
    assert.doesNotMatch(block, /: write|npm publish|gh release/);
  }
  for (const [index, [os, arch]] of [['linux', 'x64'], ['win32', 'x64'], ['darwin', 'x64'], ['darwin', 'arm64']].entries()) {
    assert.doesNotThrow(() => checkHostedRunner(platforms[index], 'github-hosted', os, arch));
    assert.throws(() => checkHostedRunner(platforms[index], 'self-hosted', os, arch));
    assert.throws(() => checkHostedRunner(platforms[index], 'github-hosted', os, arch === 'x64' ? 'arm64' : 'x64'));
  }
});
