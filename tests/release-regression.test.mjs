import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkHostedRunner, platforms, releaseEvidence } from '../scripts/release-regression.mjs';
import { readWaiverAnnotation, releaseRecovery, releaseWaiver, waiverAnnotation, waiverScope } from '../scripts/release-recovery.mjs';
import { confirmRegressionCheckpoint, regressionRecord, verifyRegressionSnapshot } from '../scripts/release-evidence.mjs';

const repo = { id: 29, full_name: 'devcodex-labs/codex-bridge' };
const root = '/repos/' + repo.full_name;
const tag = 'v1.3.0';
const scope = { repositoryId: repo.id, runId: 300, attempt: 1, ref: 'refs/tags/' + tag, commit: 'a'.repeat(40) };
const mainSpec = { id: 1, path: '.github/workflows/verify.yml', branch: 'main', state: 'active' };
const publishSpec = { id: 2, path: '.github/workflows/publish.yml', branch: tag, state: 'active' };
const setup = ['Run actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803',
  'Run actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38', 'Verify hosted runner platform and checkout',
  'Run npm ci --ignore-scripts --no-audit --no-fund'];
const verifiedCodex = 'Verify resolved Codex CLI version';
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

function platformJob(source, platform, { conclusion = 'success', at = 10, started = at - 1, testFailed = false,
  resolvedCodex = false } = {}) {
  const index = platforms.indexOf(platform);
  const id = 100 * source.id + 10 * source.run_attempt + index;
  const testStep = index < 2 ? fullTest : macTest;
  const names = [...setup, testStep, smokes[index]];
  if (resolvedCodex) names.splice(3, 0, verifiedCodex);
  const steps = ['cancelled', 'skipped'].includes(conclusion) && !testFailed ? [] :
    names.map((name, number) => ({ name, number: number + 1, status: 'completed',
      conclusion: testFailed && name === testStep ? 'failure' : 'success' }));
  return { id, run_id: source.id, run_attempt: source.run_attempt, head_sha: source.head_sha,
    check_run_url: 'https://api.github.com' + root + '/check-runs/' + id,
    name: (source.workflow_id === mainSpec.id ? 'verify (' : 'verify / verify (') + platform + ')', labels: [platform],
    status: 'completed', conclusion, started_at: date(started), completed_at: date(at),
    runner_id: steps.length ? 74 : 0, runner_group_name: steps.length ? 'GitHub Actions' : '', steps };
}

function codexResolver(source, { conclusion = 'success', at = 8 } = {}) {
  const job = platformJob(source, platforms[0], { conclusion, at });
  const id = job.id + 7;
  return { ...job, id, check_run_url: 'https://api.github.com' + root + '/check-runs/' + id,
    name: (source.workflow_id === mainSpec.id ? '' : 'verify / ') + 'resolve-codex',
    steps: [setup[1], 'Resolve stable Codex CLI version'].map((name, index) => ({
      name, number: index + 1, status: 'completed', conclusion: index ? conclusion : 'success'
    })) };
}

function publicationJobs(source, selection, options) {
  const guard = platformJob(source, platforms[0]);
  return [{ ...guard, name: 'guard', id: guard.id + 9,
    check_run_url: 'https://api.github.com' + root + '/check-runs/' + (guard.id + 9) },
  ...selection.map(platform => platformJob(source, platform, options))];
}

function fixture({ main = [run(mainSpec)], publication = [run(publishSpec)], jobs = new Map(), change, authorizationBinding,
  ...overrides } = {}) {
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
    if (path.startsWith('/check-runs/')) {
      const response = change?.({ url, path });
      assert(response, 'unexpected check evidence request: ' + path);
      return response;
    }
    if (path === '/actions/workflows/verify.yml') body = mainSpec;
    else if (path === '/actions/workflows/publish.yml') body = publishSpec;
    else if (path === '/actions/workflows/1/runs' || path === '/actions/workflows/2/runs') {
      const isMain = path.includes('/1/');
      if (isMain) filteredMainReads++;
      assert.equal(url.searchParams.get('branch'), isMain ? 'main' : active.ref.slice('refs/tags/'.length));
      assert.equal(url.searchParams.get('head_sha'), isMain ? active.commit : null);
      assert.equal(url.searchParams.get('event'), 'push');
      key = 'workflow_runs';
      entries = summaries(isMain ? main : publication);
    } else if (path === '/actions/runs/' + releaseRecovery.runId + '/artifacts' || path === '/actions/runs/700/artifacts') {
      body = { total_count: 0, artifacts: [] };
    } else if (path === '/actions/workflows/authorize-release-waiver.yml') {
      body = { id: 3, path: '.github/workflows/authorize-release-waiver.yml', state: 'active' };
    } else if (path === '/actions/workflows/3/runs') {
      key = 'workflow_runs';
      entries = authorizationBinding ? [authorizationBinding] : [];
    } else if (path === '/actions/runs/777/attempts/1/jobs') {
      key = 'jobs';
      entries = [{ id: 778, name: 'Authorize Apple Silicon waiver', run_id: 777, run_attempt: 1,
        head_sha: active.commit, status: 'completed', conclusion: 'success', runner_id: 55, runner_group_name: 'GitHub Actions',
        steps: [{ name: 'Verify exact release authorization', status: 'completed', conclusion: 'success' }] }];
    } else if (/^\/actions\/runs\/\d+\/jobs$/u.test(path)) {
      const id = Number(path.split('/')[3]);
      assert.equal(url.searchParams.get('filter'), 'all');
      const rows = [...saved.values()].filter(item => item.id === id).flatMap(item =>
        jobs.get(item.id + ':' + item.run_attempt) ?? platforms.map(platform => platformJob(item, platform)));
      body = { total_count: rows.length, jobs: rows };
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

test('main accepts a shared Codex resolver and requires all original platform gates in order', async () => {
  const main = run(mainSpec);
  const resolver = codexResolver(main);
  const matrix = platforms.map(platform => platformJob(main, platform, { resolvedCodex: true }));
  const check = (rows = [resolver, ...matrix]) => fixture({ main: [main], publication: [],
    jobs: new Map([['100:1', rows]]) })({ preflight: true });
  assert.equal((await check([...matrix, resolver])).action, 'tag');
  const mutations = [
    rows => { rows[0].labels = ['windows-latest']; },
    rows => { rows[0].steps.pop(); },
    rows => { rows[0].steps[1].conclusion = 'skipped'; },
    rows => { rows[0].completed_at = date(10); },
    rows => { rows[0].head_sha = 'b'.repeat(40); },
    rows => { rows[1].steps.splice(3, 1); },
    rows => { [rows[1].steps[3].number, rows[1].steps[4].number] = [5, 4]; },
    rows => { rows[1].steps.at(-1).conclusion = 'skipped'; },
    rows => {
      const id = rows[0].id + 1;
      rows.push({ ...rows[0], id, check_run_url: 'https://api.github.com' + root + '/check-runs/' + id });
    },
    rows => { rows.pop(); }
  ];
  for (const mutate of mutations) {
    const rows = structuredClone([resolver, ...matrix]);
    mutate(rows);
    await assert.rejects(check(rows), /regression|Codex CLI version|GitHub Actions job/i);
  }
  await assert.rejects(check(matrix), /Missing original Codex CLI version resolver/);
});

test('failed Codex resolution provides no platform evidence and a full retry must pass all four', async () => {
  const first = run(mainSpec, { conclusion: 'failure' });
  const second = run(mainSpec, { run_attempt: 2 });
  const stopped = [codexResolver(first, { conclusion: 'failure' }),
    { ...platformJob(first, platforms[0], { conclusion: 'skipped' }), name: 'verify', labels: [] }];
  const check = (main, original, retry = []) => fixture({ main, publication: [],
    jobs: new Map([['100:1', original], ['100:2', retry]]) })({ preflight: true });
  assert.deepEqual((await check([first], stopped)).missing, platforms);
  await assert.rejects(check([first], [stopped[0], platformJob(first, platforms[0], { resolvedCodex: true })]),
    /ran without successful Codex CLI version resolution/);
  const retry = [codexResolver(second, { at: 18 }),
    ...platforms.map(platform => platformJob(second, platform, { at: 20, resolvedCodex: true }))];
  assert.deepEqual((await check([first, second], stopped, retry)).results.map(result => result.decision.attempt), [2, 2, 2, 2]);
  await assert.rejects(check([first, second], stopped, retry.slice(0, -1)), /regression matrix/);
  const previouslyPassed = { ...first, conclusion: 'success' };
  const failedRetry = { ...second, conclusion: 'failure' };
  const result = await check([previouslyPassed, failedRetry], [codexResolver(previouslyPassed),
    ...platforms.map(platform => platformJob(previouslyPassed, platform, { resolvedCodex: true }))],
  [codexResolver(failedRetry, { conclusion: 'failure', at: 18 })]);
  assert.deepEqual(result.missing, platforms);
  assert(result.results.every(item => item.state === 'unverified' && item.decision.attempt === 2));
});

test('a previous publishing run for the same version on another commit blocks before release', async () => {
  const previous = run(publishSpec, { id: 301, head_sha: 'b'.repeat(40), status: 'completed', conclusion: 'failure' });
  await assert.rejects(fixture({ publication: [previous] })({ preflight: true }), /publication history for a different candidate/);
  await assert.rejects(fixture({ publication: [previous, run(publishSpec)] })(), /publication history for a different candidate/);
});

test('a fresh complete matrix can restore a cancelled run without making the cancellation waiver evidence', async () => {
  const first = run(mainSpec, { conclusion: 'cancelled', updated_at: date(11) });
  const second = run(mainSpec, { run_attempt: 2 });
  const previous = platforms.map(platform => platformJob(first, platform, { conclusion: 'cancelled' }));
  const check = (runs, newer = []) => fixture({ main: runs, publication: [],
    jobs: new Map([['100:1', previous], ['100:2', newer]]) })({ preflight: true });
  const cancelled = await check([first]);
  assert.equal(cancelled.action, 'blocked');
  assert.equal(cancelled.infrastructure, undefined);
  const allPassed = platforms.map(platform => platformJob(second, platform, { at: 20 }));
  const restored = await check([first, second], allPassed);
  assert.equal(restored.action, 'tag');
  assert.deepEqual(restored.results.map(result => result.decision.attempt), [2, 2, 2, 2]);
  await assert.rejects(check([first, second], allPassed.slice(1)), /Partial retry lacks inherited passing/);
  const originalPasses = platforms.slice(0, -1).map(platform => platformJob(first, platform));
  const partial = await fixture({ main: [first, second], publication: [],
    jobs: new Map([['100:1', [...originalPasses, previous.at(-1)]], ['100:2', [allPassed.at(-1)]]]) })({ preflight: true });
  assert.equal(partial.action, 'tag');
  assert.deepEqual(partial.results.map(result => result.decision.attempt), [1, 1, 1, 2]);
  const cancelledRetry = { ...second, conclusion: 'cancelled', updated_at: date(21) };
  const third = run(mainSpec, { run_attempt: 3 });
  const restoredAfterRetry = await fixture({ main: [first, cancelledRetry, third], publication: [], jobs: new Map([
    ['100:1', [...originalPasses, previous.at(-1)]],
    ['100:2', [platformJob(cancelledRetry, platforms.at(-1), { at: 20, conclusion: 'cancelled' })]],
    ['100:3', [platformJob(third, platforms.at(-1), { at: 30 })]]
  ]) })({ preflight: true });
  assert.equal(restoredAfterRetry.action, 'tag');
  assert.deepEqual(restoredAfterRetry.results.map(result => result.decision.attempt), [1, 1, 1, 3]);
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
    const job = platformJob(row, platform, { conclusion: arm ? 'cancelled' : 'success', at: row.run_attempt * 10 });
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

test('candidate preflight replays #262 and merges a selective Apple Silicon retry by attempt', async () => {
  const arm = 'macos-15';
  const first = run(mainSpec, { conclusion: 'failure' });
  const second = run(mainSpec, { conclusion: 'success', run_attempt: 2 });
  const unavailable = source => ({ ...platformJob(source, arm, { conclusion: 'cancelled', at: source.run_attempt * 10 }),
    runner_name: '', runner_group_id: 0 });
  const jobs = new Map([['100:1', platforms.map(platform => platform === arm
    ? unavailable(first) : platformJob(first, platform))]]);
  const annotation = { annotation_level: 'failure', path: '.github',
    message: 'The job was not acquired by Runner of type hosted even after multiple attempts' };
  const checks = ({ url }) => {
    const match = /\/check-runs\/(\d+)(\/annotations)?$/u.exec(url.pathname);
    if (!match) return;
    return Response.json(match[2] ? [annotation] : { id: Number(match[1]), head_sha: scope.commit,
      check_suite: { id: first.check_suite_id }, app: { slug: 'github-actions' }, status: 'completed',
      conclusion: 'cancelled', output: { annotations_count: 1 } });
  };
  const preflight = (attempts, overrides = {}) => fixture({ main: attempts, publication: [], jobs, change: checks, ...overrides })({ preflight: true });
  const before = await preflight([first]);
  assert.equal(before.action, 'retry-job');
  assert.deepEqual(before.infrastructure, { run: first.id, attempts: [1], jobs: [unavailable(first).id] });
  await assert.rejects(fixture({ main: [first], jobs, change: checks })({ strict: true }), /retry only the original main job/);
  const earlierPass = run(mainSpec, { id: 99 });
  assert.equal((await preflight([earlierPass, first])).action, 'retry-job');
  await assert.rejects(fixture({ main: [earlierPass, first], jobs, change: checks })({ strict: true }),
    /retry only the original main job/);

  jobs.set('100:2', [platformJob(second, arm, { at: 20 })]);
  const passed = await preflight([first, second]);
  assert.equal(passed.action, 'tag');
  assert.deepEqual(passed.results.map(result => result.decision.attempt), [1, 1, 1, 2]);

  second.conclusion = 'failure';
  jobs.set('100:2', [unavailable(second)]);
  const twice = await preflight([first, second]);
  assert.equal(twice.action, 'authorization-required');
  assert.deepEqual(twice.infrastructure.attempts, [1, 2]);
  const marker = waiverAnnotation(scope.ref, scope.commit, first.id, twice.infrastructure.jobs, 777);
  const authorized = readWaiverAnnotation('Release\n\n' + marker + '\n', scope.ref, scope.commit);
  const binding = { ...run(mainSpec), id: 777, workflow_id: 3, path: '.github/workflows/authorize-release-waiver.yml',
    event: 'workflow_dispatch', created_at: date(21),
    display_title: 'Authorize Apple Silicon waiver ' + waiverScope(scope.ref, scope.commit, first.id, twice.infrastructure.jobs) };
  const gate = (options, authorizationBinding = binding) => fixture({ main: [first, second], jobs, change: checks, authorizationBinding })({
    planned: [], verifyResult: 'skipped', authorization: authorized, ...options
  });
  assert.equal((await gate()).waiver.state, 'not tested');
  await assert.rejects(gate({}, null), /one independent authorization/);
  await assert.rejects(gate({}, { ...binding, created_at: date(19) }), /does not match/);
  await assert.rejects(gate({ authorization: { ...authorized, authorizationRun: 778 } }), /does not match/);
  await assert.rejects(fixture({ main: [first, second], jobs, authorizationBinding: binding, change: context =>
    context.path === '/actions/workflows/3/runs' ? Response.json({ total_count: 2, workflow_runs: [binding, { ...binding, id: 779 }] }) :
      checks(context) })({ authorization: authorized }), /one independent authorization/);
  await assert.rejects(gate({ authorization: { ...authorized, jobs: [1, 2] } }), /exact two/);
  await assert.rejects(gate({ authorization: { ...authorized, commit: 'b'.repeat(40) } }), /scope mismatch/);
  assert.throws(() => readWaiverAnnotation(marker, 'refs/tags/v1.4.0', scope.commit), /does not match/);
  assert.throws(() => readWaiverAnnotation(marker + '\n' + marker, scope.ref, scope.commit), /repeated/);
  for (const change of [
    ({ url }) => url.pathname.endsWith('/annotations') ? Response.json([{ ...annotation, message: 'Cancelled by operator' }]) : checks({ url }),
    ({ url }) => url.pathname.endsWith('/annotations') ? Response.json([]) : checks({ url }),
    ({ url }) => url.pathname.endsWith('/annotations') ? new Response(null, { status: 503 }) : checks({ url })
  ]) {
    await assert.rejects(fixture({ main: [first, second], jobs, change })({ authorization: authorized }), /exact two|annotations|query failed/);
  }
  jobs.set('100:2', [platformJob(second, arm, { conclusion: 'failure', testFailed: true, at: 20 })]);
  assert.equal((await preflight([first, second])).action, 'blocked');
  await assert.rejects(gate(), /exact two/);
  jobs.set('100:2', [platformJob(second, arm, { started: 8, at: 20 })]);
  await assert.rejects(preflight([first, second]), /overlaps/);
  jobs.set('100:2', [platformJob(second, arm, { at: 20 })]);
  await assert.rejects(preflight([first, second]), /no corresponding or inherited failed job/);
  jobs.set('100:2', [unavailable(second), platformJob(second, 'windows-latest', { at: 20 })]);
  assert.equal((await preflight([first, second])).action, 'blocked');
  await assert.rejects(gate(), /exact two/);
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

test('a release supplemental retry inherits its original guard and unaffected platform results', async () => {
  const first = run(publishSpec, { status: 'completed', conclusion: 'failure' });
  const second = run(publishSpec, { run_attempt: 2 });
  const arm = platforms.at(-1);
  const initial = [codexResolver(first), ...publicationJobs(first, platforms.slice(0, -1), { resolvedCodex: true }),
    platformJob(first, arm, { conclusion: 'cancelled' })];
  const replacement = platformJob(second, arm, { at: 20, resolvedCodex: true });
  const check = (rows = initial, change) => fixture({ main: [], publication: [first, second], scope: { ...scope, attempt: 2 },
    jobs: new Map([['300:1', rows], ['300:2', [replacement]]]), change });
  const gate = { planned: platforms, verifyResult: 'success', strict: true };
  const records = new Map();
  const result = await check()({ ...gate, records });
  assert.deepEqual(result.results.map(item => item.decision.attempt), [1, 1, 1, 2]);
  assert(records.has('/actions/runs/300/jobs?filter=all&per_page=100#attempt-1'));
  assert(records.has('/actions/runs/300/jobs?filter=all&per_page=100#attempt-2'));
  await assert.rejects(check(initial.filter(job => job.name !== 'guard'))(gate), /original guard/);
  for (const omittedName of ['guard', 'verify / resolve-codex']) {
    await assert.rejects(check(initial, ({ path, body }) => {
      if (path !== '/actions/runs/300/jobs') return;
      const jobs = body.jobs.filter(job => job.name !== omittedName);
      return Response.json({ total_count: jobs.length, jobs });
    })(gate), /Targeted retry omitted/);
  }
  const earlierPasses = [codexResolver(first), ...publicationJobs(first, platforms, { resolvedCodex: true })];
  const laterFailure = platformJob(second, arm, { conclusion: 'failure', testFailed: true, at: 20 });
  const omitted = fixture({ main: [], publication: [first, second], scope: { ...scope, attempt: 2 },
    jobs: new Map([['300:1', earlierPasses], ['300:2', [laterFailure]]]),
    change: ({ path }) => path === '/actions/runs/300/attempts/2/jobs' ? Response.json({ total_count: 0, jobs: [] }) : undefined });
  await assert.rejects(omitted(gate), /Targeted retry omitted/);
});

test('a partial retry can inherit a genuine failure but a later exact pass must clear it', async () => {
  const [ubuntu, windows] = platforms;
  const first = run(mainSpec, { conclusion: 'failure' });
  const second = run(mainSpec, { run_attempt: 2, conclusion: 'failure' });
  const last = run(mainSpec, { run_attempt: 3, conclusion: 'success' });
  const jobs = new Map([
    ['100:1', platforms.map(platform => platformJob(first, platform, [ubuntu, windows].includes(platform)
      ? { conclusion: 'failure', testFailed: true } : {}))],
    ['100:2', [platformJob(second, windows, { at: 20 })]],
    ['100:3', [platformJob(last, ubuntu, { at: 30 })]]
  ]);
  const partial = await fixture({ main: [first, second], publication: [], jobs })({ preflight: true });
  assert.equal(partial.action, 'blocked');
  assert.deepEqual(partial.missing, [ubuntu]);
  const complete = await fixture({ main: [first, second, last], publication: [], jobs })({ preflight: true });
  assert.equal(complete.action, 'tag');
  assert.deepEqual(complete.results.map(result => result.decision.attempt), [3, 2, 1, 1]);
  await assert.rejects(fixture({ main: [first, second], publication: [], jobs, change: ({ path, body }) => {
    if (path !== '/actions/runs/100/jobs') return;
    const hidden = platformJob(second, ubuntu, { conclusion: 'failure', testFailed: true, at: 20 });
    return Response.json({ total_count: body.jobs.length + 1, jobs: [...body.jobs, hidden] });
  } })({ preflight: true }), /omitted, replaced or disagrees/);
  await assert.rejects(fixture({ main: [first, second], publication: [], jobs, change: ({ path, body }) => {
    if (path !== '/actions/runs/100/jobs') return;
    return Response.json({ ...body, jobs: body.jobs.map(job => job.run_attempt === 2 ? { ...job, conclusion: 'failure' } : job) });
  } })({ preflight: true }), /omitted, replaced or disagrees/);
  await assert.rejects(fixture({ main: [first, second], publication: [], jobs, change: ({ path, body }) => {
    if (path !== '/actions/runs/100/jobs') return;
    const remaining = body.jobs.filter(job => job.run_attempt !== 1 || !job.name.includes('macos-15-intel'));
    return Response.json({ total_count: remaining.length, jobs: remaining });
  } })({ preflight: true }), /omitted, replaced or disagrees/);
});

test('first hosted allocation failure on Windows selects only its original job and never grants a waiver', async () => {
  const first = run(mainSpec, { conclusion: 'failure' });
  const second = run(mainSpec, { conclusion: 'failure', run_attempt: 2 });
  const unavailable = source => ({ ...platformJob(source, 'windows-latest', { conclusion: 'cancelled', at: 10 * source.run_attempt }),
    runner_name: '', runner_group_id: 0 });
  const jobs = new Map([
    ['100:1', platforms.map(platform => platform === 'windows-latest' ? unavailable(first) : platformJob(first, platform))],
    ['100:2', [unavailable(second)]]
  ]);
  const change = ({ url }) => {
    const check = /\/check-runs\/(\d+)(\/annotations)?$/u.exec(url.pathname);
    if (!check) return;
    if (check[2]) return Response.json([{ annotation_level: 'failure', path: '.github',
      message: 'The job was not acquired by Runner of type hosted even after multiple attempts' }]);
    return Response.json({ id: Number(check[1]), head_sha: scope.commit, check_suite: { id: first.check_suite_id },
      app: { slug: 'github-actions' }, status: 'completed', conclusion: 'cancelled', output: { annotations_count: 1 } });
  };
  const preflight = attempts => fixture({ main: attempts, publication: [], jobs, change })({ preflight: true });
  const initial = await preflight([first]);
  assert.equal(initial.action, 'retry-job');
  assert.deepEqual(initial.infrastructure, { run: first.id, attempts: [1], jobs: [unavailable(first).id] });
  assert.equal((await preflight([first, second])).action, 'blocked');
});

test('a renewed full regression reuses the same frozen artifact without accepting a pending or waived attempt', async () => {
  const first = run(mainSpec);
  const second = run(mainSpec, { run_attempt: 2 });
  const original = { total_count: 4, jobs: platforms.map(platform => platformJob(first, platform)) };
  const retry = { total_count: 1, jobs: [platformJob(second, 'macos-15', { at: 20 })] };
  const path = '/actions/runs/100/attempts/1/jobs?per_page=20&page=1';
  const snapshot = { runId: String(scope.runId), commit: scope.commit, ref: scope.ref, repositoryId: repo.id,
    main: [[100, 1, 'completed', 'success']], records: [[path, regressionRecord(path, original)]] };
  const originalArtifact = { version: tag.slice(1), commit: scope.commit, runId: scope.runId, artifactId: 333,
    freezeDigest: 'b'.repeat(64) };
  const read = (latest = second, newest = retry) => async route => {
    if (route.startsWith('/actions/workflows/verify.yml/runs?')) return { total_count: 1, workflow_runs: [latest] };
    if (route === '/actions/workflows/verify.yml') return mainSpec;
    if (route === '/actions/runs/100/attempts/1') return first;
    if (route === '/actions/runs/100/attempts/2') return latest;
    if (route === path) return original;
    if (route === '/actions/runs/100/attempts/2/jobs?per_page=20&page=1') return newest;
    if (route === '/actions/runs/100/jobs?filter=all&per_page=100') return { total_count: original.jobs.length + newest.jobs.length,
      jobs: [...original.jobs, ...newest.jobs] };
    assert.fail('unexpected recovery read: ' + route);
  };
  let checkpoint;
  const renewed = await verifyRegressionSnapshot(snapshot, originalArtifact, read(), value => { checkpoint = value; });
  assert.equal(renewed.artifactId, '333');
  assert.equal(renewed.freezeDigest, originalArtifact.freezeDigest);
  assert.deepEqual(renewed.jobs.map(job => job[2]), [1, 1, 1, 2]);
  assert.ok(checkpoint.renewedRecords.some(([key]) => key.endsWith('#attempt-1')));
  assert.ok(checkpoint.renewedRecords.some(([key]) => key.endsWith('#attempt-2')));
  const all = '/actions/runs/100/jobs?filter=all&per_page=100';
  let canonicalReads = 0;
  const readCheckpoint = read();
  await confirmRegressionCheckpoint(checkpoint, originalArtifact, route => {
    if (route === all) canonicalReads++;
    return readCheckpoint(route);
  });
  assert.equal(canonicalReads, 1);
  await assert.rejects(confirmRegressionCheckpoint(checkpoint, originalArtifact, route => route === all ?
    { total_count: 5, jobs: [...original.jobs, { ...retry.jobs[0], conclusion: 'failure' }] } : read()(route)),
  /job or runner annotation changed/);
  await assert.rejects(confirmRegressionCheckpoint(checkpoint, originalArtifact, route => route === all ?
    { total_count: 4, jobs: [...original.jobs.filter(job => !job.name.includes('windows')), ...retry.jobs] } : read()(route)),
  /job or runner annotation changed/);
  await assert.rejects(confirmRegressionCheckpoint(checkpoint, originalArtifact, route =>
    route === '/actions/runs/100/attempts/2' ? { ...second, conclusion: 'cancelled' } : read()(route)),
  /job or runner annotation changed/);
  await assert.rejects(confirmRegressionCheckpoint(checkpoint, originalArtifact, route =>
    route === path ? { total_count: 3, jobs: original.jobs.slice(1) } : read()(route)),
  /job or runner annotation changed/);
  const beforeBuild = { version: tag.slice(1), commit: scope.commit, runId: scope.runId, beforeBuild: true };
  assert.equal((await verifyRegressionSnapshot(snapshot, beforeBuild, read())).beforeBuild, true);
  await assert.rejects(verifyRegressionSnapshot(snapshot, { ...beforeBuild, beforeBuild: false }, read()), /changed after the gate/);
  await assert.rejects(verifyRegressionSnapshot(snapshot, originalArtifact, read({ ...second, status: 'queued', conclusion: null })),
    /still running/);
  await assert.rejects(verifyRegressionSnapshot({ ...snapshot, noRenewal: true }, originalArtifact, read()), /changed after the gate/);
  await assert.rejects(verifyRegressionSnapshot(snapshot, originalArtifact, read(second, { total_count: 0, jobs: [] })),
    /matrix|incomplete/i);
  const retryRecord = all + '#attempt-2';
  const originalRows = { total_count: 5, jobs: [...original.jobs, ...retry.jobs] };
  const snapped = { ...snapshot, main: [[100, 2, 'completed', 'success']],
    records: [...snapshot.records, [retryRecord, regressionRecord(retryRecord, originalRows)]] };
  assert.equal(await verifyRegressionSnapshot(snapped, originalArtifact, read()), null);
  await assert.rejects(verifyRegressionSnapshot(snapped, originalArtifact, route => route === all ?
    { ...originalRows, jobs: [...original.jobs, { ...retry.jobs[0], conclusion: 'failure' }] } : read()(route)),
  /job or runner annotation changed/);
});

test('renewal retains a verified supplemental pass until a later failure invalidates it', async () => {
  const first = run(mainSpec, { conclusion: 'failure' });
  const second = run(mainSpec, { run_attempt: 2, conclusion: 'failure' });
  const pastPublication = run(publishSpec, { status: 'completed', conclusion: 'failure' });
  const mainJobs = { total_count: 4, jobs: platforms.map(platform => platformJob(first, platform,
    platform === 'windows-latest' ? { conclusion: 'failure', testFailed: true } : {})) };
  const supplemental = { total_count: 3, jobs: [codexResolver(pastPublication),
    ...publicationJobs(pastPublication, ['windows-latest'], { at: 20, resolvedCodex: true })] };
  const attempt = '/actions/runs/300/attempts/1', jobPath = attempt + '/jobs?per_page=20&page=1';
  const snapshot = { runId: String(scope.runId), commit: scope.commit, ref: scope.ref, repositoryId: repo.id,
    main: [[100, 1, 'completed', 'failure']],
    records: [[attempt, regressionRecord(attempt, pastPublication)], [jobPath, regressionRecord(jobPath, supplemental)]] };
  const binding = { version: tag.slice(1), commit: scope.commit, runId: scope.runId, artifactId: 333, freezeDigest: 'b'.repeat(64) };
  const read = later => async route => {
    if (route.startsWith('/actions/workflows/verify.yml/runs?')) return { total_count: 1, workflow_runs: [second] };
    if (route === '/actions/workflows/verify.yml') return mainSpec;
    if (route === '/actions/runs/100/attempts/1') return first;
    if (route === '/actions/runs/100/attempts/2') return second;
    if (route === '/actions/runs/100/attempts/1/jobs?per_page=20&page=1') return mainJobs;
    if (route === '/actions/runs/100/attempts/2/jobs?per_page=20&page=1') return { total_count: 1, jobs: [later] };
    if (route === '/actions/runs/100/jobs?filter=all&per_page=100') return { total_count: 5, jobs: [...mainJobs.jobs, later] };
    if (route === attempt) return pastPublication;
    if (route === jobPath) return supplemental;
    assert.fail('unexpected renewal route: ' + route);
  };
  const result = await verifyRegressionSnapshot(snapshot, binding, read(platformJob(second, 'macos-15', { at: 30 })));
  assert.deepEqual(result.jobs[1], ['windows-latest', pastPublication.id, 1, supplemental.jobs[2].id]);
  await assert.rejects(verifyRegressionSnapshot(snapshot, binding, read(platformJob(second, 'windows-latest',
    { conclusion: 'failure', testFailed: true, at: 30 }))), /current genuine passes/);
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
  const plan = await check({ strict: true });
  assert.deepEqual(plan.missing, [intel]);
  assert.equal(plan.results.at(-1).decision.attempt, 1);
  await assert.rejects(check({ strict: true, planned: [], verifyResult: 'skipped' }), /Supplemental regression jobs/);
  assert.deepEqual((await check({ strict: true, planned: [intel], verifyResult: 'success' })).missing, []);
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
  const authorization = yaml('authorize-release-waiver');
  assert.match(authorization, /workflow_dispatch:[\s\S]+refs\/heads\/main[\s\S]+release-regression\.mjs authorize/);
  assert.doesNotMatch(authorization, /: write|npm publish|gh release/);
  assert.match(verify, /fail-fast: false/);
  assert.ok(verify.includes(JSON.stringify(platforms)));
  assert.doesNotMatch(verify, /1\.2\.7|continue-on-error/);
  assert.match(verify, /Verify hosted runner platform and checkout[\s\S]+npm ci[\s\S]+npm test/);
  assert.match(verify, /  resolve-codex:[\s\S]+version: \$\{\{ steps\.latest\.outputs\.version \}\}/);
  assert.match(verify, /  verify:\n(?: +#[^\n]*\n)?    needs: resolve-codex\n    env:\n      CODEX_VERSION: \$\{\{ needs\.resolve-codex\.outputs\.version \}\}/);
  assert.equal(verify.match(/@openai\/codex@latest/g)?.length, 1);
  assert.deepEqual(verify.match(/@openai\/codex@\$(?:env:)?CODEX_VERSION/g), [
    '@openai/codex@$CODEX_VERSION', '@openai/codex@$env:CODEX_VERSION', '@openai/codex@$CODEX_VERSION'
  ]);
  for (const smoke of smokes) assert.ok(verify.includes(smoke), smoke);
  assert.match(publish, /regression-gate:\n    needs: \[guard, regression-plan, verify\][\s\S]+VERIFY_RESULT: \$\{\{ needs\.verify\.result \}\}/);
  assert.match(publish, /build:\n    needs: \[guard, regression-gate\]\n    if: [^\n]+\n    runs-on: \$\{\{ inputs\.tag == 'v1\.2\.12' && 'ubuntu-latest' \|\| 'windows-latest' \}\}/);
  const build = publish.split('\n  build:\n')[1].split(/\n  [\w-]+:\n/u)[0];
  for (const id of ['pack', 'upload']) assert.match(build, new RegExp('id: ' + id + "\\n +if: inputs\\.tag != 'v1\\.2\\.12'"));
  assert.match(build, /id: reuse\n +if: inputs\.tag == 'v1\.2\.12'[\s\S]+node scripts\/audit-release\.mjs reuse-frozen-build/);
  for (const job of ['regression-plan', 'regression-gate']) {
    const block = publish.split('\n  ' + job + ':\n')[1].split(/\n  [\w-]+:\n/u)[0];
    assert.match(block, /permissions:\n      actions: read\n      checks: read\n      contents: read/);
    assert.doesNotMatch(block, /: write|npm publish|gh release/);
  }
  for (const [index, [os, arch]] of [['linux', 'x64'], ['win32', 'x64'], ['darwin', 'x64'], ['darwin', 'arm64']].entries()) {
    assert.doesNotThrow(() => checkHostedRunner(platforms[index], 'github-hosted', os, arch));
    assert.throws(() => checkHostedRunner(platforms[index], 'self-hosted', os, arch));
    assert.throws(() => checkHostedRunner(platforms[index], 'github-hosted', os, arch === 'x64' ? 'arm64' : 'x64'));
  }
});
