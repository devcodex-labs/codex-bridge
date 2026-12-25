import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { launcherArchitectures, launcherPlatforms, packageFiles } from '../src/deployment.mjs';
import { checkGitHubReleaseGuard, checkPackage, checkInstalledIdentity, checkPackBytes, checkPackFiles, checkRegistry, checkReleaseInventory, githubRequest, inventoryProof, releaseVersion } from '../scripts/release-package.mjs';
import { platforms } from '../src/launcher/platform/index.mjs';
import { runtimeSpec } from '../src/launcher/runtime.mjs';
import { auditArchive, auditRegistry, auditSource, checkFrozenFiles, checkTagRefs } from '../scripts/audit-release.mjs';
import { releaseRecovery, releaseWaiver } from '../scripts/release-recovery.mjs';

const readJson = name => JSON.parse(readFileSync(new URL('../' + name, import.meta.url)));
const release = '1.0.2';
const scopedName = '@devcodex/codex-bridge';
const pkg = { ...readJson('package.json'), version: release };
const lock = readJson('package-lock.json');
lock.version = release;
lock.packages[''].version = release;
const push = { ref: 'refs/tags/v' + release, repo: 'devcodex-labs/codex-bridge', event: 'push',
  created: true, forced: false, after: 'a'.repeat(40) };
const workflow = () => readFileSync(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const workflowJob = name => workflow().split('\n  ' + name + ':\n')[1]?.split(/\n  [\w-]+:\n/)[0];
function runBash(script, env) {
  const gitPath = process.platform === 'win32' ? execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim() : null;
  const bash = gitPath ? path.resolve(gitPath, '../../../bin/bash.exe') : 'bash';
  const platform = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|pathext|systemroot|windir|systemdrive|comspec|temp|tmp)$/i.test(key)));
  return spawnSync(bash, ['--noprofile', '--norc', '-c', script], { env: { ...platform, ...env }, encoding: 'utf8', timeout: 10_000 });
}

test('public stable release gate binds a new canonical tag to package and both lock versions', () => {
  assert.equal(releaseVersion(push, pkg, lock), release);
  for (const ref of ['refs/heads/main', 'refs/tags/v01.0.2', 'refs/tags/v1.0.2-beta',
    'refs/tags/v1.0.2+build', 'refs/tags/v1.0.2\n', 'refs/tags/v1.0.2$(x)', 'refs/tags/v1.0.1']) {
    assert.throws(() => releaseVersion({ ...push, ref }, pkg, lock), ref);
  }
  for (const invalid of [{ forced: true }, { created: false }, { repo: 'other/codex-bridge' }, { event: 'pull_request' }]) {
    assert.throws(() => releaseVersion({ ...push, ...invalid }, pkg, lock));
  }
  assert.throws(() => releaseVersion(push, { ...pkg, private: true }, lock));
  assert.throws(() => releaseVersion(push, { ...pkg, name: 'codex-bridge' }, lock));
  assert.throws(() => releaseVersion(push, { ...pkg, version: '1.0.3' }, lock));
  assert.throws(() => releaseVersion(push, pkg, { ...lock, version: '1.0.3' }));
  assert.throws(() => releaseVersion(push, pkg, { ...lock, packages: { '': { ...lock.packages[''], version: '1.0.3' } } }));
});

test('release launcher metadata must match actual adapters, runtime targets and supported Node syntax', () => {
  assert.deepEqual(Object.keys(platforms).sort(), [...launcherPlatforms].sort());
  for (const os of launcherPlatforms) {
    for (const arch of launcherArchitectures) assert.ok(runtimeSpec('.', os, arch).asset);
  }
  assert.doesNotThrow(() => checkPackage(pkg, lock, release));
  for (const [field, invalid] of [
    ['os', undefined], ['os', ['linux', 'darwin']], ['os', ['win32', 'linux', 'freebsd']],
    ['cpu', undefined], ['cpu', ['x64', 'ia32']], ['cpu', ['arm64', 'arm64']],
    ['engines', undefined], ['engines', { node: '>=22.12.0' }], ['engines', { node: '>=24.0.0' }],
    ['engines', { node: '>=22.13.0 <25.0.0' }]
  ]) {
    const badManifest = { ...pkg, [field]: invalid };
    const matchingLock = structuredClone(lock);
    if (field === 'engines') matchingLock.packages[''].engines = invalid;
    assert.throws(() => checkPackage(badManifest, matchingLock, release), new RegExp('Launcher package ' + field), field);
  }
});

test('registry gate distinguishes bootstrap, existing version, HTTP errors and a backward latest tag', () => {
  const packument = { name: scopedName, versions: { '1.0.1': { name: scopedName, version: '1.0.1' } }, 'dist-tags': { latest: '1.0.1' } };
  assert.doesNotThrow(() => checkRegistry(200, packument, release));
  for (const status of [404, 429, 500]) assert.throws(() => checkRegistry(status, null, release));
  assert.throws(() => checkRegistry(200, { ...packument, versions: {} }, release));
  assert.throws(() => checkRegistry(200, { ...packument, name: 'codex-bridge' }, release));
  assert.throws(() => checkRegistry(200, { ...packument, versions: { '1.0.1': { name: 'codex-bridge', version: '1.0.1' } } }, release));
  assert.throws(() => checkRegistry(200, { ...packument, versions: { ...packument.versions, [release]: {} } }, release));
  assert.throws(() => checkRegistry(200, { ...packument, 'dist-tags': { latest: '1.0.3' } }, release));
});

test('authenticated release inventory checks installation scope and paginates canonical URLs', async () => {
  const api = 'https://api.github.com/repos/devcodex-labs/codex-bridge';
  const installationApi = 'https://api.github.com/installation/repositories?per_page=100';
  const repo = { id: 15, full_name: 'devcodex-labs/codex-bridge', visibility: 'public' };
  const installation = { total_count: 1, repositories: [repo] };
  const old = { id: 1, tag_name: 'v1.0.0', name: 'Codex Bridge v1.0.0', draft: false, prerelease: false };
  const next = '<https://api.github.com/repositories/15/releases?per_page=100&page=2>; rel="next"';
  async function run(results, repository = repo, installed = [installation]) {
    const responses = [[repository], installed, ...results];
    const seen = [];
    await checkReleaseInventory(release, 'fixture', async (url, options) => {
      assert(url === api || url === installationApi || url.startsWith(api + '/releases?per_page=100&page='));
      assert.equal(options.headers.authorization, 'Bearer fixture');
      assert.equal(options.redirect, 'error');
      assert.equal(options.method, 'GET');
      seen.push(url);
      const [body, status = 200, link] = responses.shift() ?? [];
      return Response.json(body, { status, headers: link ? { link } : {} });
    });
    return seen;
  }
  assert.deepEqual(await run([[[old], 200, next], [[]]]),
    [api, installationApi, api + '/releases?per_page=100&page=1', api + '/releases?per_page=100&page=2']);
  await assert.doesNotReject(run([[[]]], { ...repo, permissions: { push: false } }));
  await assert.rejects(run([], { ...repo, full_name: 'other/codex-bridge' }), /public release repository/);
  await assert.rejects(run([], repo, [null, 403]), /inventory query failed/);
  await assert.rejects(run([], repo, [{ ...installation, total_count: 2 }]), /installation credential/);
  await assert.rejects(run([], repo, [{ total_count: 1, repositories: [{ ...repo, id: 9 }] }]), /installation credential/);
  await assert.rejects(run([[[old], 200, next],
    [[{ ...old, id: 2, tag_name: 'v' + release, draft: true }]]]), /Conflicting/);
  await assert.rejects(run([[[{ ...old, name: 'Codex Bridge v' + release, draft: true }]]]), /Conflicting/);
  await assert.rejects(run([[[old], 200, next], [[old]]]), /overlapping/);
  await assert.rejects(run([[[old], 200, next.replace('api.github.com', 'example.invalid')]]), /pagination target/);
  await assert.rejects(run([[[old], 200, next.replace('page=2', 'page=3')]]), /pagination target/);
  await assert.rejects(run([[[old], 200, next], [null, 403]]), /inventory query failed/);
  await assert.rejects(run([[{ releases: [old] }]]), /Invalid GitHub release page/);
});

test('archive and installed artifact checks fail closed on altered metadata, paths or bytes', () => {
  const bytes = Buffer.from('fixture');
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  const pack = { name: scopedName, version: release, filename: 'devcodex-codex-bridge-' + release + '.tgz', size: bytes.length,
    integrity, files: [...packageFiles, 'package-integrity.json', 'node_modules/ajv/LICENSE'].map(path => ({ path })) };
  assert.doesNotThrow(() => checkPackFiles(pack, release));
  assert.doesNotThrow(() => checkPackBytes(pack, bytes));
  assert.throws(() => checkPackBytes(pack, Buffer.from('changed')));
  assert.throws(() => checkPackFiles({ ...pack, filename: 'other.tgz' }, release));
  assert.throws(() => checkPackFiles({ ...pack, filename: 'codex-bridge-' + release + '.tgz' }, release));
  for (const path of ['README.md', 'readme.md', 'config.json', 'tests/smoke.js', '../foo', 'node_modules/a/../../foo', 'node_modules/a/tool.exe']) {
    assert.throws(() => checkPackFiles({ ...pack, files: [...pack.files, { path }] }, release), path);
  }
  const identity = { sourceBase: push.after, source: 'unverified', commit: null,
    state: 'package-match', dependencies: 'match', packageFiles: 'match' };
  assert.doesNotThrow(() => checkInstalledIdentity(identity, push.after));
  assert.throws(() => checkInstalledIdentity(identity, 'b'.repeat(40)));
  assert.throws(() => checkInstalledIdentity({ ...identity, dependencies: 'mismatch' }, push.after));
});

test('release workflow retains stable tag pushes and grants write privileges in separate jobs', () => {
  const yaml = workflow();
  assert.match(yaml, /^on:\n  push:\n    tags: \['v\*\.\*\.\*'\]\n  workflow_dispatch:[\s\S]+options: \['v1\.2\.9', 'v1\.2\.10'\]\n\npermissions:\n  contents: read$/m);
  assert.match(yaml, /cancel-in-progress: false/);
  const npm = yaml.slice(yaml.indexOf('\n  npm:\n'), yaml.indexOf('\n  release:\n'));
  const releaseJob = yaml.slice(yaml.indexOf('\n  release:\n'));
  assert.match(npm, /environment: npm-release\n    permissions:\n      contents: read\n      id-token: write/);
  assert.match(npm, /needs: \[guard, build, release-inventory\]/);
  const inventory = yaml.slice(yaml.indexOf('\n  release-inventory:\n'), yaml.indexOf('\n  npm:\n'));
  assert.match(inventory, /permissions:\n      .*\n      contents: write/);
  assert.match(inventory, /proof: \$\{\{ steps.inventory.outputs.proof \}\}[\s\S]+prove-inventory/);
  assert.doesNotMatch(inventory, /id-token:|npm publish|gh release/);
  assert.doesNotMatch(npm, /contents: write|GH_TOKEN/);
  assert.match(npm, /npm publish "\.\/devcodex-codex-bridge-\$VERSION\.tgz" --ignore-scripts/);
  assert.match(releaseJob, /needs: \[guard, build, npm\][\s\S]+permissions:\n      contents: write/);
  assert.equal((yaml.match(/id-token: write/g) ?? []).length, 1);
  assert.equal((yaml.match(/contents: write/g) ?? []).length, 2);
  const tag = workflowJob('waiver-tag');
  assert.match(tag, /workflow_dispatch.*refs\/heads\/main.*v1\.2\.10.*devcodex-labs\/codex-bridge/);
  assert.match(tag, /contents: read[\s\S]+verify-waiver-tag/);
  assert.doesNotMatch(tag, /id-token:|contents: write|npm publish|gh release/);
  assert.match(workflowJob('guard'), /needs: waiver-tag[\s\S]+needs\.waiver-tag\.result == 'success'/);
  assert.doesNotMatch(npm + releaseJob, /actions\/checkout|--clobber|NPM_TOKEN|NODE_AUTH_TOKEN/);
  for (const job of [npm, releaseJob]) assert.match(job, /sha256sum --check --strict verified\.sha256/);
});

test('only an authorized tag job can admit the one-time manual publication', () => {
  const condition = workflowJob('guard').match(/^    if: \$\{\{ (.+) \}\}$/m)[1].replace(/needs\.waiver-tag/g, "needs['waiver-tag']");
  const gate = (event_name, tag, result, cancelled = false) => runInNewContext(condition, {
    github: { event_name }, inputs: { tag }, needs: { 'waiver-tag': { result } }, cancelled: () => cancelled
  });
  assert(gate('push', undefined, 'skipped'));
  assert(gate('workflow_dispatch', 'v1.2.9', 'skipped'));
  assert(gate('workflow_dispatch', 'v1.2.10', 'success'));
  assert(!gate('workflow_dispatch', 'v1.2.10', 'skipped'));
  assert(!gate('workflow_dispatch', 'v1.2.10', 'failure'));
  assert(!gate('workflow_dispatch', 'v1.2.10', 'success', true));
  assert(!gate('workflow_dispatch', 'v1.2.11', 'success'));
  assert(!gate('push', undefined, 'success'));
});

test('actual publication conditions distinguish reused and fresh regression from failed or missing evidence', () => {
  const canRun = (name, needs, cancelled = false) => {
    const condition = workflowJob(name)?.match(/^    if: \$\{\{ (.+) \}\}$/m)?.[1];
    assert.ok(condition, name + ' must override implicit dependency-chain success');
    return runInNewContext(condition.replace(/needs\.([\w-]+)/g, "needs['$1']"), {
      needs, cancelled: () => cancelled, always: () => true
    }, { timeout: 500 });
  };
  const state = result => ({ result });
  const success = state('success');
  for (const verify of ['skipped', 'success']) {
    assert(canRun('regression-gate', { guard: success, 'regression-plan': success, verify: state(verify) }));
    // The regression script separately validates SKIP only for an empty, verified matrix.
    const chain = {
      build: { guard: success, 'regression-gate': success },
      'release-inventory': { guard: success, build: success },
      npm: { guard: success, build: success, 'release-inventory': success },
      release: { guard: success, build: success, npm: success }
    };
    for (const [job, needs] of Object.entries(chain)) {
      assert(canRun(job, needs), job);
      assert(!canRun(job, needs, true), job + ' cancelled workflow');
      for (const need of Object.keys(needs)) {
        for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
          assert(!canRun(job, { ...needs, [need]: state(result) }), job + ' / ' + need + ' / ' + result);
        }
      }
    }
  }
  assert(!canRun('regression-gate', { guard: success, 'regression-plan': state('failure'), verify: state('skipped') }));
  assert.match(workflowJob('build'), /Verify frozen artifact identity[\s\S]+ARTIFACT_ID[\s\S]+FREEZE_DIGEST[\s\S]+throw/);
});

test('actual terminal publication check fails when a required job did not produce success', {
  skip: process.platform !== 'linux' && 'The publication check runs on Ubuntu with jq'
}, () => {
  const block = workflowJob('publication-gate');
  const names = block.match(/^    needs: \[(.+)\]$/m)[1].split(', ');
  const script = block.split('        run: |\n')[1].replace(/^ {10}/gm, '');
  assert.deepEqual(names, ['guard', 'regression-gate', 'build', 'release-inventory', 'npm', 'release']);
  const results = Object.fromEntries(names.map(name => [name, { result: 'success' }]));
  assert.equal(runBash(script, { PUBLICATION_RESULTS: JSON.stringify(results) }).status, 0);
  for (const name of names) {
    for (const result of ['failure', 'skipped', 'cancelled']) {
      const check = runBash(script, { PUBLICATION_RESULTS: JSON.stringify({ ...results, [name]: { result } }) });
      assert.equal(check.status, 1, name + ' / ' + result);
    }
  }
  assert.equal(runBash(script, { PUBLICATION_RESULTS: '{}' }).status, 1);
});

test('guard authenticates canonical GitHub reads and requires a definite 404', async () => {
  const api = 'https://api.github.com/repos/' + push.repo;
  async function guard(status, repository = push.repo) {
    const seen = [];
    await checkGitHubReleaseGuard(release, 'fixture-token', async (url, options) => {
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.authorization, 'Bearer fixture-token');
      seen.push(url);
      return url === api ? Response.json({ full_name: repository, visibility: 'public' }) : new Response(null, { status });
    });
    assert.deepEqual(seen, [api + '/releases/tags/v' + release, api]);
  }
  await guard(404);
  for (const status of [200, 302, 403, 429, 500]) {
    await assert.rejects(guard(status), error => error.message.includes('HTTP ' + status) &&
      !error.message.includes('fixture-token'));
  }
  await assert.rejects(guard(404, 'other/repo'), /canonical public repository/);
  for (const url of ['https://registry.npmjs.org/path', 'http://api.github.com/', 'https://user@api.github.com/']) {
    assert.throws(() => githubRequest(url, 'fixture-token', () => assert.fail('unexpected request')), /destination/);
  }
});

test('GitHub Release follows npm success without Registry reads and audit has read-only permissions', () => {
  const yaml = workflow();
  const guard = yaml.slice(yaml.indexOf('\n  guard:\n'), yaml.indexOf('\n  verify:\n'));
  const releaseJob = yaml.slice(yaml.indexOf('\n  release:\n'));
  const audit = readFileSync(new URL('../.github/workflows/audit-release.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  assert.match(guard, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(releaseJob, /needs: \[guard, build, npm\]/);
  assert.doesNotMatch(releaseJob, /registry\.npmjs\.org|registry_get|npm publish|if:.*always/);
  assert.match(releaseJob, /git ls-remote[\s\S]+verify_release[\s\S]+gh release create[\s\S]+verify_release "\$draft" true[\s\S]+gh api --method PATCH "repos\/\$repo\/releases\/\$draft_id"/);
  assert.match(releaseJob, /existing draft requires manual reconciliation[\s\S]+verify_release.+false\n.+Existing GitHub Release matches/);
  assert.match(releaseJob, /\.state == "uploaded" and \.size == \$size and \.digest == \$digest/);
  assert.match(audit, /workflow_run:\n    workflows: \['Publish stable release'\]\n    types: \[completed\]/);
  assert.match(audit, /workflow_dispatch:[\s\S]+run_id:/);
  assert.match(audit, /permissions:\n  actions: read\n  contents: read/);
  assert.match(audit, /github\.ref == 'refs\/heads\/main'[\s\S]+ref: \$\{\{ github\.workflow_sha \}\}\n          persist-credentials: false/);
  assert.doesNotMatch(audit, /: write|npm publish|gh release|pull_request_target/);
  for (const script of yaml.matchAll(/shell: bash\n(?:[^\n]*\n)*?        run: \|\n((?: {10}[^\n]*\n)+)/g)) {
    const workspace = process.platform === 'win32'
      ? path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../../bin/bash.exe')
      : 'bash';
    const result = spawnSync(workspace, ['-n'], { input: script[1].replace(/^ {10}/gm, ''), encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }
});

test('audit binds the completed canonical tag run and original artifact to the successful npm attempt', async () => {
  const tag = 'v' + release;
  const env = { GITHUB_REPOSITORY: push.repo, GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_run',
    RELEASE_RUN_ID: '123', EXPECTED_ATTEMPT: '2', EXPECTED_RELEASE_SHA: push.after };
  const run = { id: 123, repository: { id: 1, full_name: push.repo }, head_repository: { id: 1 },
    path: '.github/workflows/publish.yml', event: 'push', status: 'completed', head_branch: tag,
    head_sha: push.after, run_attempt: 2 };
  const build = { name: 'build', status: 'completed', conclusion: 'success',
    started_at: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:05:00Z' };
  const npm = { name: 'npm', status: 'completed', conclusion: 'success' };
  const artifact = { id: 234, name: 'verified-release', digest: 'sha256:' + 'a'.repeat(64), size_in_bytes: 123,
    expired: false, created_at: '2026-01-01T00:04:00Z', expires_at: '2099-01-01T00:00:00Z',
    workflow_run: { id: run.id, repository_id: 1, head_repository_id: 1, head_branch: tag, head_sha: push.after } };
  const listed = { id: artifact.id, digest: artifact.digest };
  const replies = {
    '/actions/runs/123': run,
    '/actions/runs/123/attempts/2/jobs?per_page=100': { total_count: 0, jobs: [] },
    '/actions/runs/123/attempts/1/jobs?per_page=100': { total_count: 2, jobs: [build, npm] },
    '/actions/runs/123/artifacts?name=verified-release&per_page=100': { total_count: 1, artifacts: [listed] },
    '/actions/artifacts/234': artifact
  };
  const check = (overrides = {}, event = env) => auditSource(event, async route => {
    assert(Object.hasOwn(replies, route), 'Unknown fixture route');
    return overrides[route] ?? replies[route];
  });
  assert.deepEqual(await check(), { runId: '123', runAttempt: 2, publishAttempt: 1, tag, commit: push.after, artifact });
  await check({}, { ...env, GITHUB_EVENT_NAME: 'workflow_dispatch', EXPECTED_ATTEMPT: undefined });
  await assert.rejects(check({}, { ...env, RELEASE_RUN_ID: '../other' }), /numeric release run ID/);
  await assert.rejects(check({}, { ...env, EXPECTED_ATTEMPT: '1' }), /stale/);
  for (const change of [{ event: 'pull_request' }, { head_branch: 'main' }, { head_repository: { id: 2 } }, { path: 'other.yml' }]) {
    await assert.rejects(check({ '/actions/runs/123': { ...run, ...change } }), /canonical stable tag/);
  }
  await assert.rejects(check({ '/actions/runs/123/attempts/2/jobs?per_page=100':
    { total_count: 1, jobs: [{ ...npm, conclusion: 'failure' }] } }), /successful npm job/);
  await assert.rejects(check({ '/actions/runs/123/artifacts?name=verified-release&per_page=100':
    { total_count: 2, artifacts: [listed, listed] } }), /one original/);
  for (const change of [{ expired: true }, { digest: 'sha256:' + 'b'.repeat(64) },
    { created_at: '2026-01-01T00:06:00Z' }, { workflow_run: { ...artifact.workflow_run, head_sha: 'b'.repeat(40) } }]) {
    await assert.rejects(check({ '/actions/artifacts/234': { ...artifact, ...change } }), /successful publishing attempt/);
  }
  const object = 'e'.repeat(40);
  const refs = object + '\t' + push.ref + '\n' + push.after + '\t' + push.ref + '^{}\n';
  assert.equal(checkTagRefs(refs, tag, push.after), object);
  assert.throws(() => checkTagRefs(refs, tag, object), /publication commit/);
});

test('recovery audit distinguishes the workflow commit from the original frozen tag', async () => {
  const controller = 'c'.repeat(40);
  const env = { GITHUB_REPOSITORY: push.repo, GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_run',
    RELEASE_RUN_ID: '567', EXPECTED_ATTEMPT: '1', EXPECTED_RELEASE_SHA: controller };
  const run = { id: 567, repository: { id: 1, full_name: push.repo }, head_repository: { id: 1 },
    path: '.github/workflows/publish.yml', event: 'workflow_dispatch', status: 'completed', conclusion: 'success',
    head_branch: 'main', head_sha: controller, run_attempt: 1 };
  const names = ['guard', 'regression-gate', 'build', 'npm', 'release', 'publication-gate'];
  const jobs = names.map(name => ({ name, status: 'completed', conclusion: 'success',
    started_at: '2026-12-24T15:00:00Z', completed_at: '2026-12-24T15:10:00Z' }));
  const artifact = { id: 234, name: 'verified-release', digest: 'sha256:' + 'a'.repeat(64), expired: false,
    size_in_bytes: 123, created_at: '2026-12-24T15:05:00Z', expires_at: '2099-01-01T00:00:00Z',
    workflow_run: { id: run.id, repository_id: 1, head_repository_id: 1, head_branch: 'main', head_sha: controller } };
  const replies = {
    '/actions/runs/567': run,
    '/actions/runs/567/attempts/1/jobs?per_page=100': { total_count: jobs.length, jobs },
    '/actions/runs/567/artifacts?name=verified-release&per_page=100': { total_count: 1, artifacts: [artifact] },
    '/actions/artifacts/234': artifact
  };
  const check = (overrides = {}) => auditSource(env, async route => {
    assert(Object.hasOwn(replies, route), route);
    return overrides[route] ?? replies[route];
  });
  assert.deepEqual(await check(), { runId: '567', runAttempt: 1, publishAttempt: 1, tag: 'v1.2.9',
    commit: releaseRecovery.commit, workflowCommit: controller, artifact });
  assert.deepEqual(await check({ '/actions/runs/567/attempts/1/jobs?per_page=100': { total_count: jobs.length + 1,
    jobs: [...jobs, { name: 'waiver-tag', status: 'completed', conclusion: 'success' }] } }),
  { runId: '567', runAttempt: 1, publishAttempt: 1, tag: 'v1.2.10', commit: releaseWaiver.commit,
    workflowCommit: controller, waiver: true, artifact });
  await assert.rejects(check({ '/actions/runs/567': { ...run, head_branch: 'other' } }), /canonical stable tag/);
  await assert.rejects(check({ '/actions/runs/567/attempts/1/jobs?per_page=100': { total_count: jobs.length - 1,
    jobs: jobs.filter(job => job.name !== 'publication-gate') } }), /recovery publication gates/);
  await assert.rejects(check({ '/actions/artifacts/234': { ...artifact, workflow_run: {
    ...artifact.workflow_run, head_sha: releaseRecovery.commit
  } } }), /successful publishing attempt/);
});

test('audit downloads without forwarding credentials and verifies the exact frozen files', async () => {
  const bytes = Buffer.from('frozen archive');
  const hash = data => createHash('sha256').update(data).digest('hex');
  const artifact = { id: 234, size_in_bytes: bytes.length, digest: 'sha256:' + hash(bytes) };
  const run = (location, returned = bytes) => auditArchive(artifact, 'fixture-token', async (url, options) => {
    if (url === 'https://api.github.com/repos/' + push.repo + '/actions/artifacts/234/zip') {
      assert.equal(options.headers.authorization, 'Bearer fixture-token');
      assert.equal(options.redirect, 'manual');
      return new Response(null, { status: 302, headers: { location } });
    }
    assert.equal(url, location);
    assert.equal(options.headers, undefined);
    assert.equal(options.redirect, 'error');
    return new Response(returned);
  });
  const location = 'https://fixtures.blob.core.windows.net/frozen?signature=fixture';
  assert.deepEqual(await run(location), bytes);
  await assert.rejects(run('https://example.invalid/frozen'), /storage destination/);
  await assert.rejects(run(location, Buffer.from('forged archive')), /digest mismatch/);

  const tag = 'v' + release;
  const tarball = 'devcodex-codex-bridge-' + release + '.tgz';
  const files = new Map([[tarball, bytes], ['SHA256SUMS', Buffer.from(hash(bytes) + '  ' + tarball + '\n')],
    ['THIRD-PARTY-LICENSES.md', Buffer.from('licenses')], ['release-notes.md', Buffer.from('notes')]]);
  const freeze = [...files].map(([name, data]) => hash(data) + '  ' + name).join('\n') + '\n';
  files.set('verified.sha256', Buffer.from(freeze));
  assert.deepEqual(checkFrozenFiles(tag, files), { tarballBytes: bytes, freezeDigest: hash(freeze) });
  files.set('release-notes.md', Buffer.from('changed'));
  assert.throws(() => checkFrozenFiles(tag, files), /checksum mismatch/);
});

test('audit retries transient public Registry reads within bounds and refuses unexpected metadata or bytes', async () => {
  const frozen = Buffer.from('frozen bytes');
  const root = 'https://registry.npmjs.org/';
  const metadata = root + '@devcodex%2fcodex-bridge/' + release;
  const tarball = root + scopedName + '/-/codex-bridge-' + release + '.tgz';
  const integrity = 'sha512-' + createHash('sha512').update(frozen).digest('base64');
  const pkg = { name: scopedName, version: release, dist: { tarball, integrity } };
  const run = (responses, seen = [], waits = []) => auditRegistry(release, frozen, async (url, options) => {
    assert([metadata, tarball].includes(url));
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers, undefined);
    seen.push(url);
    assert(responses.length);
    const value = responses.shift();
    return typeof value === 'number' ? new Response(null, { status: value })
      : Buffer.isBuffer(value) ? new Response(value) : Response.json(value);
  }, async ms => { waits.push(ms); });
  const seen = [], waits = [];
  assert.deepEqual(await run([404, 429, pkg, 503, frozen], seen, waits), {
    bytes: frozen.length, sha256: createHash('sha256').update(frozen).digest('hex'), integrity
  });
  assert.deepEqual(seen, [metadata, metadata, metadata, tarball, tarball]);
  assert.deepEqual(waits, [2000, 4000, 2000]);
  await assert.rejects(run([404, 404, 404, 404, 404]), /verification pending/);
  for (const status of [302, 401, 403, 506]) await assert.rejects(run([status]), /Unexpected npm registry HTTP status/);
  for (const changed of [{ ...pkg, name: 'private-output-from-npm' },
    { ...pkg, dist: { ...pkg.dist, tarball: 'https://example.invalid/frozen' } }]) {
    await assert.rejects(run([changed]), error => /metadata does not match/.test(error.message) &&
      !error.message.includes('private-output-from-npm'));
  }
  await assert.rejects(run([pkg, Buffer.from('forged bytes')]), /Tarball bytes differ/);
});

test('GitHub latest decision follows stable SemVer and refuses an unrelated latest record', t => {
  const latestCheck = workflow().match(/^ {10}latest=\$\(node [^\n]+ <<'NODE'\n([\s\S]+?)^ {10}NODE$/m)?.[1];
  assert.ok(latestCheck, 'Production latest decision must be present');
  const dir = mkdtempSync(path.join(tmpdir(), 'bridge-github-latest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const current = { id: 1, tag_name: 'v1.0.1', draft: false, prerelease: false };
  const newer = { id: 2, tag_name: 'v1.0.10', draft: false, prerelease: false };
  for (const [pages, latest, expected] of [
    [[[current]], current, 'true'],
    [[[current], [newer]], current, 'false'],
    [[[current, { ...newer, draft: true }]], current, 'true'],
    [[[current, { ...newer, prerelease: true }]], current, 'true'],
    [[[current]], newer, null]
  ]) {
    writeFileSync(path.join(dir, 'github-releases.json'), JSON.stringify(pages));
    writeFileSync(path.join(dir, 'github-latest.json'), JSON.stringify(latest));
    const result = spawnSync(process.execPath, ['--input-type=module', '-', release, dir], {
      input: latestCheck, encoding: 'utf8', timeout: 10_000
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected === null ? 1 : 0, result.stderr);
    if (expected !== null) assert.equal(result.stdout.trim(), expected);
  }
});

test('GitHub Release retries only an empty inventory match and publishes the verified draft ID', {
  skip: process.platform !== 'linux' && 'The Release job runs on Ubuntu with GNU tools and jq'
}, async t => {
  const job = workflowJob('release');
  const body = job?.split('        run: |\n')[1]?.replace(/^ {10}/gm, '');
  assert.ok(body, 'Missing GitHub Release job script');
  const repo = push.repo;
  const tag = 'v' + release;
  const title = 'Codex Bridge ' + tag;
  const tarball = 'devcodex-codex-bridge-' + release + '.tgz';
  const draftUrl = 'https://github.com/' + repo + '/releases/tag/untagged-draft';
  const notes = 'English release notes\n';
  const hash = data => createHash('sha256').update(data).digest('hex');
  const files = { [tarball]: 'frozen bytes', SHA256SUMS: hash('frozen bytes') + '  ' + tarball + '\n',
    'THIRD-PARTY-LICENSES.md': 'licenses', 'release-notes.md': notes };
  const manifest = Object.entries(files).map(([name, data]) => hash(data) + '  ' + name + '\n').join('');
  const assets = [tarball, 'SHA256SUMS', 'THIRD-PARTY-LICENSES.md'].map(name => ({
    name, state: 'uploaded', size: Buffer.byteLength(files[name]), digest: 'sha256:' + hash(files[name])
  }));
  const old = { id: 1, tag_name: 'v1.0.1', name: null, draft: false, prerelease: false };
  const draft = { ...old, id: 2, tag_name: tag, name: title, draft: true, html_url: draftUrl, body: notes, assets };
  const empty = [[old]];
  const inventory = entry => [[old], [entry]];
  const found = inventory(draft);
  const published = inventory({ ...draft, draft: false });
  const changedAsset = changes => inventory({ ...draft, assets: [{ ...assets[0], ...changes }, ...assets.slice(1)] });
  const script = String.raw`
    cd "$RUNNER_TEMP" || exit 1
    git() {
      [[ "$*" == "ls-remote --exit-code https://github.com/$FIXTURE_REPO.git $FIXTURE_REF $FIXTURE_REF^{}" ]] || return 90
      echo refs >> calls
      printf '%s\t%s\n%s\t%s^{}\n' "$TAG_OBJECT" "$FIXTURE_REF" "$COMMIT" "$FIXTURE_REF"
    }
    gh() {
      case "$*" in
        "api --paginate --slurp repos/$FIXTURE_REPO/releases?per_page=100") echo initial >> calls; cat initial.json ;;
        "api repos/$FIXTURE_REPO/releases/latest") echo latest >> calls; cat latest.json ;;
        "release create $FIXTURE_TAG --repo $FIXTURE_REPO --verify-tag --draft --title Codex Bridge $FIXTURE_TAG --notes-file release-notes.md $FIXTURE_TARBALL SHA256SUMS THIRD-PARTY-LICENSES.md")
          echo create >> calls; printf '%s\n' "$FIXTURE_DRAFT_URL" ;;
        "api --method GET --paginate --slurp repos/$FIXTURE_REPO/releases?per_page=100")
          echo read >> calls
          local attempt
          attempt=$(grep -c '^read$' calls)
          if [[ -f "inventory.$attempt.json" ]]; then cat "inventory.$attempt.json"; else printf '[[]]\n'; return 22; fi ;;
        "api --method PATCH repos/$FIXTURE_REPO/releases/2 --field draft=false --raw-field tag_name=$FIXTURE_TAG --raw-field make_latest=$FIXTURE_LATEST --jq .html_url")
          echo publish >> calls ;;
        *) echo unexpected >> calls; return 91 ;;
      esac
    }
    sleep() { echo "sleep $*" >> calls; }
  ` + body;
  const retry = ['read', 'sleep 2'];
  const publish = ['read', 'refs', 'publish'];
  const newer = { ...old, id: 3, tag_name: 'v1.0.10' };
  for (const [label, replies, actions, error, initial = empty, latest = 'true'] of [
    ['zero to one', [empty, found], [...retry, ...publish]],
    ['visible immediately with a newer stable release', [found], publish, undefined, [[old], [newer]], 'false'],
    ['still missing after five reads', Array(5).fill(empty), [...retry, ...retry, ...retry, ...retry, 'read'], /five inventory checks/],
    ['duplicate tag or title', [empty, [[draft], [{ ...draft, id: 3, tag_name: 'v1.0.0' }]]], [...retry, 'read'], /Multiple GitHub Releases/],
    ['API failure even with valid stdout', [null], ['read'], undefined],
    ['invalid JSON', ['[broken'], ['read'], /parse error/],
    ['multiple JSON documents', ['[[]]\n[[]]'], ['read'], /Invalid GitHub release pages/],
    ['invalid page shape', [[{ releases: [] }]], ['read'], /Invalid GitHub release pages/],
    ['invalid release record', [[[{}]]], ['read'], /Invalid or overlapping GitHub release records/],
    ['different draft URL', [inventory({ ...draft, html_url: draftUrl + '-different' })], ['read'], /newly created draft/],
    ['release stopped being a draft', [published], ['read']],
    ['changed notes', [inventory({ ...draft, body: 'Changed notes' })], ['read']],
    ['wrong asset size', [changedAsset({ size: 0 })], ['read']],
    ['wrong asset digest', [changedAsset({ digest: 'sha256:' + '0'.repeat(64) })], ['read']],
    ['preexisting draft requires manual reconciliation', [], [], /existing draft requires manual reconciliation/, found],
    ['matching published release is checked read-only', [], [], /Existing GitHub Release matches/, published]
  ]) {
    await t.test(label, subtest => {
      const dir = mkdtempSync(path.join(tmpdir(), 'bridge-github-release-'));
      subtest.after(() => rmSync(dir, { recursive: true, force: true }));
      for (const [name, data] of Object.entries({ ...files, 'verified.sha256': manifest,
        'initial.json': JSON.stringify(initial), 'latest.json': JSON.stringify(old) })) {
        writeFileSync(path.join(dir, name), data);
      }
      replies.forEach((reply, index) => {
        if (reply !== null) writeFileSync(path.join(dir, 'inventory.' + (index + 1) + '.json'),
          typeof reply === 'string' ? reply : JSON.stringify(reply));
      });
      const result = runBash(script, { RUNNER_TEMP: dir, VERSION: release, COMMIT: push.after,
        TAG_OBJECT: 'b'.repeat(40), FREEZE_DIGEST: hash(manifest), FIXTURE_REPO: repo, FIXTURE_REF: push.ref,
        FIXTURE_TAG: tag, FIXTURE_TARBALL: tarball, FIXTURE_DRAFT_URL: draftUrl, FIXTURE_LATEST: latest });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      const before = replies.length ? ['refs', 'initial', 'latest', 'create'] : ['refs', 'initial'];
      assert.deepEqual(readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n'), [...before, ...actions], result.stderr);
      assert.equal(result.status === 0, actions.includes('publish') || initial === published, result.stderr);
      if (error) assert.match(result.stderr + result.stdout, error);
    });
  }
});

test('actual npm workflow gate only reaches the publish stub with fresh, scoped inventory proof', () => {
  const yaml = workflow();
  const gate = yaml.match(/^ {10}expected_proof=[\s\S]+?^ {10}npm publish [^\n]+/m)?.[0];
  assert(gate, 'Missing shell proof check and npm command');
  const script = 'set -euo pipefail\nregistry=https://registry.npmjs.org\nref="refs/tags/v$VERSION"\nnpm() { printf "%s %s\\n" "$1" "$2"; }\n' +
    gate.replace(/^ {10}/gm, '');
  const scope = {
    GITHUB_REPOSITORY: push.repo, GITHUB_REF: push.ref, GITHUB_EVENT_NAME: 'push', RECOVERY: 'false',
    GITHUB_RUN_ID: '87364', GITHUB_RUN_ATTEMPT: '4',
    COMMIT: 'a'.repeat(40), TAG_OBJECT: 'b'.repeat(40), VERSION: release, FREEZE_DIGEST: 'c'.repeat(64)
  };
  const fresh = inventoryProof(scope);
  assert.throws(() => inventoryProof({ ...scope, GITHUB_RUN_ATTEMPT: undefined }));
  assert.throws(() => inventoryProof({ ...scope, GITHUB_REF: 'refs/tags/v1.0.3' }));
  for (const [label, proof, current] of [
    ['fresh', fresh, scope],
    ['missing', undefined, scope],
    ['previous attempt', fresh, { ...scope, GITHUB_RUN_ATTEMPT: '5' }],
    ['another run', fresh, { ...scope, GITHUB_RUN_ID: '87365' }],
    ['other commit', fresh, { ...scope, COMMIT: 'd'.repeat(40) }],
    ['other tag', fresh, { ...scope, TAG_OBJECT: 'e'.repeat(40) }],
    ['other version', fresh, { ...scope, VERSION: '1.0.3', GITHUB_REF: 'refs/tags/v1.0.3' }],
    ['other ref', fresh, { ...scope, GITHUB_REF: 'refs/tags/v1.0.3' }],
    ['other artifact', fresh, { ...scope, FREEZE_DIGEST: 'f'.repeat(64) }]
  ]) {
    const env = proof === undefined ? current : { ...current, INVENTORY_PROOF: proof };
    const result = runBash(script, env);
    assert.ifError(result.error);
    assert.equal(result.status, label === 'fresh' ? 0 : 1, label + ': ' + result.stderr);
    if (label === 'fresh') assert.equal(result.stdout.trim(), 'publish ./devcodex-codex-bridge-1.0.2.tgz');
    else assert.doesNotMatch(result.stdout, /^publish /m, label);
  }
  const recovery = { ...scope, GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch', RECOVERY: 'true',
    GITHUB_SHA: 'd'.repeat(40), GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted',
    GITHUB_WORKFLOW_REF: push.repo + '/.github/workflows/publish.yml@refs/heads/main',
    VERSION: releaseRecovery.version, COMMIT: releaseRecovery.commit, TAG_OBJECT: releaseRecovery.tagObject };
  const recoveryProof = inventoryProof(recovery);
  const result = runBash(script, { ...recovery, INVENTORY_PROOF: recoveryProof });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'publish ./devcodex-codex-bridge-1.2.9.tgz');
  const waived = { ...recovery, RELEASE_WAIVER: 'true', VERSION: releaseWaiver.version, COMMIT: releaseWaiver.commit };
  assert.equal(runBash(script, { ...waived, INVENTORY_PROOF: inventoryProof(waived) }).stdout.trim(),
    'publish ./devcodex-codex-bridge-1.2.10.tgz');
  assert.throws(() => inventoryProof({ ...waived, RELEASE_WAIVER: 'false' }), /recovery proof scope/);
  assert.throws(() => inventoryProof({ ...waived, COMMIT: push.after }), /recovery proof scope/);
  for (const change of [{ GITHUB_REF: push.ref }, { COMMIT: push.after }, { TAG_OBJECT: 'f'.repeat(40) },
    { VERSION: release }, { GITHUB_WORKFLOW_REF: 'other/repo/.github/workflows/publish.yml@refs/heads/main' }]) {
    assert.throws(() => inventoryProof({ ...recovery, ...change }), /recovery/);
  }
  for (const change of [{ GITHUB_REF: push.ref }, { RECOVERY: 'false' }, { VERSION: release }]) {
    const rejected = runBash(script, { ...recovery, ...change, INVENTORY_PROOF: recoveryProof });
    assert.equal(rejected.status, 1);
    assert.doesNotMatch(rejected.stdout, /^publish /m);
  }
});

test('npm and Release download frozen files directly into their working directory', () => {
  const yaml = workflow();
  for (const job of ['npm', 'release']) {
    const block = yaml.split('\n  ' + job + ':\n')[1]?.split(/\n  [\w-]+:\n/)[0];
    assert.ok(block, job);
    const download = block.match(/uses: actions\/download-artifact@[^\n]+\n +with:\n((?: {10}[^\n]+\n)+)/);
    assert.ok(download, job);
    assert.match(download[1], /^ +artifact-ids: \$\{\{ needs\.build\.outputs\.artifact_id \}\}$/m);
    assert.match(download[1], /^ +merge-multiple: true$/m);
    const directory = download[1].match(/^ +path: (.+)$/m)?.[1];
    assert.match(directory, /^\$\{\{ runner\.temp \}\}\/release$/);
    assert.equal(block.match(/^ +working-directory: (.+)$/m)?.[1], directory);
  }
});

test('changelog and release notes use English and link both supported launchers', () => {
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const changes = changelog.split('\n## 1.0.2\n')[1]?.split('\n## ')[0];
  assert.ok(changes?.trim());
  assert.doesNotMatch(changes, /\p{Script=Han}/u);
  const current = changelog.split('\n## 1.0.3\n')[1]?.split('\n## ')[0];
  assert.match(current, /Refresh Progress/);
  assert.doesNotMatch(changelog, /\p{Script=Han}/u);
  const version = readJson('package.json').version;
  const entries = changelog.split(/^## /m).filter(section => section.split('\n', 1)[0] === version);
  assert.equal(entries.length, 1);
  assert.match(entries[0].slice(version.length), /[A-Za-z]/);
  const script = readFileSync(new URL('../scripts/release-package.mjs', import.meta.url), 'utf8');
  const boilerplate = script.split('const notes = ')[1]?.split('await writeFile')[0];
  assert.match(boilerplate, /Install on Windows or Ubuntu:/);
  assert.match(boilerplate, /windows-workspace\.md/);
  assert.match(boilerplate, /ubuntu-workspace\.md/);
  assert.doesNotMatch(boilerplate, /\p{Script=Han}/u);
});
