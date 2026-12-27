import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { launcherArchitectures, launcherPlatforms, packageFiles } from '../src/deployment.mjs';
import { checkGitHubReleaseGuard, checkPackage, checkInstalledIdentity, checkPackBytes, checkPackFiles, checkPriorGuard, checkRegistry, checkReleaseInventory,
  githubRequest, inventoryProof, npmAttemptMayHaveWritten, previousNpmWrites, publicationInventoryEvidence, releaseVersion } from '../scripts/release-package.mjs';
import { platforms } from '../src/launcher/platform/index.mjs';
import { runtimeSpec } from '../src/launcher/runtime.mjs';
import { assertGuardedTag, auditArchive, auditGitHubOutcome, auditNpmPublication, auditRegistry, auditSource, auditWriteAttempt, checkFrozenFiles, checkReleaseWriteHistory, checkTagRefs, currentRegistry,
  inspectFrozenWrites, publicationRecovery } from '../scripts/audit-release.mjs';
import { parseLocalGitHubResponse, releaseRecovery, releaseWaiver } from '../scripts/release-recovery.mjs';
import { assessPublicationWrites, assertNpmPublicationOrigin, assertReleaseResume, confirmRegressionCheckpoint, frozenNpmOrigin, frozenRecovery,
  observedReleasePages, readHostedJobLog, regressionRecord, verifiedReleaseOrigin, verifyFrozenRecoveryExecution,
  verifyFrozenRecoveryOrigin, verifyPublicationHistory, verifyRegressionSnapshot } from '../scripts/release-evidence.mjs';

const readJson = name => JSON.parse(readFileSync(new URL('../' + name, import.meta.url)));
const registryFields = () => workflow().match(/^ {2}BRIDGE_NPM_UNIQUE_FIELDS: \|\n((?: {4}[^\n]+\n)+)/m)?.[1];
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
  return spawnSync(bash, ['--noprofile', '--norc', '-c', script], {
    env: { ...platform, FROZEN_RECOVERY: 'false', ...env }, encoding: 'utf8', timeout: 10_000
  });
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
  assert.deepEqual(await run([[[old], 200, next], [[{ ...old, id: 3 }]]]),
    [api, installationApi, api + '/releases?per_page=100&page=1', api + '/releases?per_page=100&page=2']);
  await assert.doesNotReject(run([[[]]], { ...repo, permissions: { push: false } }));
  await assert.rejects(run([], { ...repo, full_name: 'other/codex-bridge' }), /public release repository/);
  await assert.rejects(run([], repo, [null, 403]), /inventory query failed/);
  await assert.rejects(run([], repo, [{ ...installation, total_count: 2 }]), /installation credential/);
  await assert.rejects(run([], repo, [{ total_count: 1, repositories: [{ ...repo, id: 9 }] }]), /installation credential/);
  await assert.rejects(run([[[old], 200, next],
    [[{ ...old, id: 2, tag_name: 'v' + release, draft: true }]]]), /Conflicting/);
  await assert.rejects(run([[[{ ...old, id: 2, tag_name: 'v' + release, draft: true }], 200, next], [null, 503]]),
    error => error.code === 'BRIDGE_RELEASE_INVENTORY_CONFLICT' && error.releaseId === 2);
  await assert.rejects(run([[[{ ...old, name: 'Codex Bridge v' + release, draft: true }]]]), /Conflicting/);
  await assert.rejects(run([[[old], 200, next], [[old]]]), /overlapping/);
  const target = { ...old, id: 2, tag_name: 'v' + release, draft: true };
  const finalPage = next.replace('page=2', 'page=3').replace('rel="next"', 'rel="last"');
  const fullPage = Array.from({ length: 100 }, (_, index) => ({ ...old, id: index + 10 }));
  assert.deepEqual(await run([[fullPage], [[]]]),
    [api, installationApi, api + '/releases?per_page=100&page=1', api + '/releases?per_page=100&page=2']);
  await assert.rejects(run([[[old], 200, next], [[]]]), /Empty GitHub release page.*link/);
  await assert.rejects(run([[fullPage, 200, next + ', ' + finalPage], [[old]], [[target]]]),
    error => error.code === 'BRIDGE_RELEASE_INVENTORY_CONFLICT' && error.releaseId === 2);
  await assert.rejects(run([[fullPage, 200, next + ', ' + finalPage], [[old]], [[]]]), /Contradictory.*pagination/);
  await assert.rejects(run([[[...fullPage, target]]]),
    error => error.code === 'BRIDGE_RELEASE_INVENTORY_CONFLICT' && error.releaseId === 2);
  for (const page of [[old, target], [target, old]]) {
    await assert.rejects(run([[[old], 200, next], [page]]),
      error => error.code === 'BRIDGE_RELEASE_INVENTORY_CONFLICT' && error.releaseId === 2);
    assert.deepEqual(observedReleasePages([JSON.stringify([old]), JSON.stringify(page)].join('\n'), 'v' + release),
      { complete: false, matches: [target] });
  }
  const attachment = { name: 'SHA256SUMS', state: 'uploaded', size: 12, digest: 'sha256:' + 'a'.repeat(64) };
  const publicRow = { ...target, draft: false, assets: [attachment] };
  const readOverlap = row => observedReleasePages([JSON.stringify([publicRow]), JSON.stringify([row])].join('\n'), 'v' + release);
  assert.deepEqual(readOverlap({ ...publicRow, assets: [{ ...attachment, download_count: 1 }] }),
    { complete: false, matches: [publicRow] });
  const changed = { ...publicRow, assets: [{ ...attachment, size: 13 }] };
  assert.deepEqual(readOverlap(changed), { complete: false, matches: [publicRow, changed] });
  const movedTarget = { ...publicRow, tag_name: 'v1.0.1', name: 'Codex Bridge v1.0.1' };
  for (const rows of [[publicRow, movedTarget], [movedTarget, publicRow]]) {
    assert.deepEqual(observedReleasePages(rows.map(row => JSON.stringify([row])).join('\n'), 'v' + release),
      { complete: false, matches: rows });
  }
  assert.deepEqual(observedReleasePages(JSON.stringify([old]) + '\n{', 'v' + release), { complete: false, matches: [] });
  await assert.rejects(run([[[old], 200, next.replace('api.github.com', 'example.invalid')]]), /pagination target/);
  await assert.rejects(run([[[old], 200, next.replace('page=2', 'page=3')]]), /pagination target/);
  const contradictory = next.replace('rel="next"', 'rel="last"');
  await assert.rejects(run([[[old], 200, contradictory]]), /Contradictory.*pagination/);
  await assert.rejects(run([[[target], 200, contradictory]]),
    error => error.code === 'BRIDGE_RELEASE_INVENTORY_CONFLICT' && error.releaseId === 2);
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
  assert.match(yaml, /^on:\n  push:\n    tags: \['v\*\.\*\.\*'\]\n  workflow_dispatch:[\s\S]+options: \['v1\.2\.9', 'v1\.2\.10', 'v1\.2\.12'\]\n\npermissions:\n  contents: read$/m);
  assert.match(yaml, /cancel-in-progress: false/);
  const npm = yaml.slice(yaml.indexOf('\n  npm:\n'), yaml.indexOf('\n  release:\n'));
  const releaseJob = yaml.slice(yaml.indexOf('\n  release:\n'));
  assert.match(npm, /environment: npm-release\n    permissions:\n      actions: read\n      checks: read\n      contents: read\n      id-token: write/);
  assert.match(npm, /needs: \[guard, regression-gate, build, release-inventory\]/);
  const inventory = yaml.slice(yaml.indexOf('\n  release-inventory:\n'), yaml.indexOf('\n  npm:\n'));
  assert.match(inventory, /permissions:\n      .*\n      contents: write/);
  assert.match(inventory, /checks: read/);
  assert.match(inventory, /proof: \$\{\{ steps.inventory.outputs.proof \}\}[\s\S]+prove-inventory/);
  assert.doesNotMatch(inventory, /id-token:|npm publish|gh release/);
  const build = workflowJob('build');
  assert.match(build, /permissions:\n      actions: read\n      checks: read\n      contents: read/);
  assert.doesNotMatch(build, /contents: write|id-token: write/);
  assert.match(build, /Recheck regression evidence before packaging[\s\S]+BRIDGE_REGRESSION_TOKEN: \$\{\{ github\.token \}\}/);
  assert.doesNotMatch(npm, /contents: write|GH_TOKEN/);
  assert.match(npm, /npm publish "\.\/devcodex-codex-bridge-\$VERSION\.tgz" --ignore-scripts/);
  assert.match(releaseJob, /needs: \[guard, regression-gate, build, release-inventory, npm\][\s\S]+permissions:\n      contents: write/);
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
  assert(gate('workflow_dispatch', 'v1.2.12', 'skipped'));
  assert(!gate('workflow_dispatch', 'v1.2.12', 'success'));
  assert(!gate('workflow_dispatch', 'v1.2.12', 'skipped', true));
  assert(!gate('workflow_dispatch', 'v1.2.10', 'skipped'));
  assert(!gate('workflow_dispatch', 'v1.2.10', 'failure'));
  assert(!gate('workflow_dispatch', 'v1.2.10', 'success', true));
  assert(!gate('workflow_dispatch', 'v1.2.11', 'success'));
  assert(!gate('push', undefined, 'success'));
});

test('actual publication conditions distinguish reused and fresh regression from failed or missing evidence', () => {
  const canRun = (name, needs, cancelled = false, tag) => {
    const condition = workflowJob(name)?.match(/^    if: \$\{\{ (.+) \}\}$/m)?.[1];
    assert.ok(condition, name + ' must override implicit dependency-chain success');
    return runInNewContext(condition.replace(/needs\.([\w-]+)/g, "needs['$1']"), {
      needs, inputs: { tag }, cancelled: () => cancelled, always: () => true
    }, { timeout: 500 });
  };
  const state = result => ({ result });
  const success = state('success');
  for (const verify of ['skipped', 'success']) {
    assert(canRun('regression-gate', { guard: success, 'regression-plan': success, verify: state(verify) }));
    // The regression script separately validates SKIP only for an empty, verified matrix.
    const chain = {
      build: { guard: success, 'regression-gate': success },
      'release-inventory': { guard: success, 'regression-gate': success, build: success },
      npm: { guard: success, 'regression-gate': success, build: success, 'release-inventory': success },
      release: { guard: success, 'regression-gate': success, build: success, 'release-inventory': success, npm: success }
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
    for (const tag of ['v1.2.9', 'v1.2.10', 'v1.2.12']) {
      const githubOnly = tag === 'v1.2.12';
      assert.equal(canRun('npm', chain.npm, false, tag), !githubOnly);
      assert.equal(canRun('release', chain.release, false, tag), !githubOnly);
      assert.equal(canRun('release', { ...chain.release, npm: state('skipped') }, false, tag), githubOnly);
      assert(!canRun('release', { ...chain.release, npm: state('skipped'), 'release-inventory': state('failure') }, false, tag));
    }
  }
  assert(!canRun('regression-gate', { guard: success, 'regression-plan': state('failure'), verify: state('skipped') }));
  assert.match(workflowJob('build'), /Verify frozen artifact identity[\s\S]+ARTIFACT_ID[\s\S]+FREEZE_DIGEST[\s\S]+throw/);
  assert.match(workflowJob('build'), /Recheck regression evidence before packaging[\s\S]+BEFORE_BUILD: 'true'[\s\S]+node \$verifier[\s\S]+id: pack/);
});

test('actual terminal publication check fails when a required job did not produce success', {
  skip: process.platform !== 'linux' && 'The publication check runs on Ubuntu with jq'
}, () => {
  const block = workflowJob('publication-gate');
  const names = block.match(/^    needs: \[(.+)\]$/m)[1].split(', ');
  const script = block.split('        run: |\n')[1].replace(/^ {10}/gm, '');
  assert.deepEqual(names, ['guard', 'regression-gate', 'build', 'release-inventory', 'npm', 'release']);
  const results = Object.fromEntries(names.map(name => [name, { result: 'success' }]));
  assert.match(block, /inputs.tag == 'v1\.2\.12' && 'skipped' \|\| 'success'/);
  for (const expectedNpm of ['success', 'skipped']) {
    const expected = { ...results, npm: { result: expectedNpm } };
    const gate = outcomes => runBash(script, {
      NPM_RESULT: expectedNpm, PUBLICATION_RESULTS: JSON.stringify(outcomes)
    }).status;
    assert.equal(gate(expected), 0);
    for (const name of names) {
      for (const result of ['success', 'failure', 'skipped', 'cancelled']) {
        if (result !== expected[name].result) assert.equal(gate({ ...expected, [name]: { result } }), 1, name + ' / ' + result);
      }
    }
    assert.equal(gate({}), 1);
  }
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
  await assert.rejects(checkGitHubReleaseGuard(release, 'fixture-token', async url => {
    if (url === api) throw new Error('Repository information transport failed');
    return new Response(null, { status: 200 });
  }), error => error.code === 'BRIDGE_GUARD_PUBLICATION_CONFLICT');
  for (const url of ['https://registry.npmjs.org/path', 'http://api.github.com/', 'https://user@api.github.com/']) {
    assert.throws(() => githubRequest(url, 'fixture-token', () => assert.fail('unexpected request')), /destination/);
  }
});

test('local GitHub CLI reads preserve HTTP headers and bytes for either line ending', async () => {
  const bytes = Buffer.from([0x50, 0x4b, 0x0a, 0x0a, 0xfc, 0x00]);
  for (const ending of ['\r\n', '\n']) {
    const response = parseLocalGitHubResponse(Buffer.concat([
      Buffer.from(['HTTP/2.0 200 OK', 'Content-Type: application/zip', '', ''].join(ending)), bytes
    ]));
    assert.equal(response.headers.get('content-type'), 'application/zip');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  assert.throws(() => parseLocalGitHubResponse(Buffer.from('HTTP/2.0 404 Not Found\r\n\r\n{}')), /Unverified GitHub response/);
});

test('GitHub Release follows npm success and rechecks Registry during recovery; audit is read-only', () => {
  const yaml = workflow();
  const guard = yaml.slice(yaml.indexOf('\n  guard:\n'), yaml.indexOf('\n  verify:\n'));
  const releaseJob = yaml.slice(yaml.indexOf('\n  release:\n'));
  const audit = readFileSync(new URL('../.github/workflows/audit-release.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  assert.match(guard, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(releaseJob, /needs: \[guard, regression-gate, build, release-inventory, npm\]/);
  assert.doesNotMatch(releaseJob, /npm publish|if:.*always/);
  assert.match(releaseJob, /verify_release_registry\(\) \{[\s\S]+registry\.npmjs\.org[\s\S]+dist\.integrity[\s\S]+cmp --/);
  assert.match(releaseJob, /scan_release_inventory precreate\n +verify_release_registry[\s\S]+gh release create/);
  assert.match(releaseJob, /scan_release_inventory final[\s\S]+verify_release_registry[\s\S]+gh api --method PATCH/);
  assert.match(releaseJob, /git ls-remote[\s\S]+verify_release[\s\S]+gh release create[\s\S]+verify_release "\$draft" true[\s\S]+gh api --method PATCH "repos\/\$repo\/releases\/\$draft_id"/);
  assert.match(releaseJob, /verify_release.+false \|\| release_inventory_conflict\n.+Existing GitHub Release matches[\s\S]+verify_release "\$existing" true \|\| release_inventory_conflict\n[^\n]+draft_under_review=[^\n]+\n.+verify_prior_release/);
  assert.match(releaseJob, /\.state == "uploaded" and \.size == \$size and \.digest == \$digest/);
  assert.match(audit, /workflow_run:\n    workflows: \['Publish stable release'\]\n    types: \[completed\]/);
  assert.match(audit, /workflow_dispatch:[\s\S]+run_id:/);
  assert.match(audit, /permissions:\n  actions: read\n  contents: read/);
  const auditScript = readFileSync(new URL('../scripts/audit-release.mjs', import.meta.url), 'utf8');
  assert.match(auditScript, /: modern\s*\? await auditNpmPublication\(source, scope, attempts, readLog\)/);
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

test('independent npm audit keeps an unproved middle attempt despite matching original receipts', async () => {
  const scope = { runId: '55', commit: push.after, tagObject: 'b'.repeat(40), artifactId: 57, freezeDigest: 'c'.repeat(64) };
  const binding = attempt => [scope.runId, attempt, scope.commit, scope.tagObject, scope.artifactId, scope.freezeDigest].join(':');
  const npmReceipt = 'Verified Bridge npm entered write v1 ' + binding(1);
  const source = { ...scope, artifact: { id: scope.artifactId }, possibleWrites: [
    { attempt: 1, outcome: 'confirmed', marker: npmReceipt }
  ] };
  const step = (name, conclusion) => ({ name, status: 'completed', conclusion });
  const npm = (attempt, conclusion) => ({
    id: 10 + attempt, run_attempt: attempt, name: 'npm', status: 'completed', conclusion: 'success',
    steps: [step('Verify frozen files and check npm publication', 'success'), step('Publish through npm OIDC', conclusion)]
  });
  const release = (attempt, conclusion) => ({
    id: 20 + attempt, run_attempt: attempt, name: 'release', status: 'completed', conclusion,
    steps: [step('Publish GitHub Release from the frozen build', conclusion)]
  });
  const logs = new Map([
    [11, [npmReceipt]],
    [12, ['Registry bytes matched']],
    [13, ['Registry bytes matched']],
    [21, ['release entered create', 'draft', 'release entered patch', 'release published'].map(kind =>
      'Verified Bridge ' + kind + ' v1 ' + binding(1) + (['draft', 'release published'].includes(kind) ? ':2' : ''))],
    [22, ['Verified Bridge release no write v1 ' + binding(2), 'Verified Bridge release no patch v1 ' + binding(2)]]
  ]);
  const readLog = async id => logs.get(id).map(line => '2026-01-01T00:00:00Z ' + line).join('\n');
  const audit = attempts => auditNpmPublication(source, scope, attempts, readLog);
  const atFirst = [npm(1, 'success'), release(1, 'success')], atThird = [npm(3, 'skipped'), release(3, 'skipped')];
  assert.deepEqual(await audit([atFirst, [release(2, 'success')], atThird]),
    { attempt: 1, outcome: 'unconfirmed', unresolved: true });
  assert.deepEqual(await audit([atFirst, [npm(2, 'skipped'), release(2, 'success')], atThird]),
    { attempt: 1, outcome: 'confirmed', unresolved: false });
});

test('audit binds the completed canonical tag run and original artifact to the successful npm attempt', async () => {
  const tag = 'v' + release;
  const env = { GITHUB_REPOSITORY: push.repo, GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_run',
    RELEASE_RUN_ID: '123', EXPECTED_ATTEMPT: '2', EXPECTED_RELEASE_SHA: push.after };
  const run = { id: 123, repository: { id: 1, full_name: push.repo }, head_repository: { id: 1 },
    path: '.github/workflows/publish.yml', event: 'push', status: 'completed', head_branch: tag,
    head_sha: push.after, run_attempt: 2 };
  const build = { name: 'build', id: 500, run_id: 123, run_attempt: 1, head_sha: push.after, status: 'completed', conclusion: 'success',
    started_at: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:05:00Z' };
  const npm = { name: 'npm', id: 501, run_id: 123, run_attempt: 1, head_sha: push.after, status: 'completed', conclusion: 'success',
    steps: [{ name: 'Verify frozen files and publish through npm OIDC', status: 'completed', conclusion: 'success' }] };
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
  const check = (overrides = {}, event = env, readLog) => auditSource(event, async route => {
    assert(Object.hasOwn(replies, route), 'Unknown fixture route');
    return overrides[route] ?? replies[route];
  }, readLog);
  assert.deepEqual(await check(), { runId: '123', runAttempt: 2, publishAttempt: 1, tag, commit: push.after, artifact });
  assert.deepEqual(await check({
    '/actions/runs/123/attempts/2/jobs?per_page=100': { total_count: 2, jobs: [
      { ...npm, id: 503, run_attempt: 2, conclusion: 'skipped', steps: [] },
      { name: 'publication-gate', id: 504, run_attempt: 2, status: 'completed', conclusion: 'failure' }
    ] }
  }), { runId: '123', runAttempt: 2, publishAttempt: 1, tag, commit: push.after, artifact });
  assert.deepEqual(await check({
    '/actions/runs/123/attempts/2/jobs?per_page=100': { total_count: 1, jobs: [npm] },
    '/actions/runs/123/attempts/1/jobs?per_page=100': { total_count: 1, jobs: [build] }
  }), { runId: '123', runAttempt: 2, publishAttempt: 2, buildAttempt: 1, tag, commit: push.after, artifact });
  assert.deepEqual(await check({ '/actions/runs/123/attempts/1/jobs?per_page=100':
    { total_count: 2, jobs: [build, { ...npm, steps: [] }] } }), { runId: '123', runAttempt: 2,
    publishOutcome: 'unconfirmed', buildAttempt: 1, tag, commit: push.after, artifact });
  const npmStep = conclusion => ({ name: 'Publish through npm OIDC', status: 'completed', conclusion });
  const modernNpm = { ...npm, steps: [{ name: 'Verify frozen files and check npm publication', status: 'completed', conclusion: 'success' },
    npmStep('success')] };
  const pendingProof = await check({
    '/actions/runs/123/attempts/2/jobs?per_page=100': { total_count: 1, jobs: [{ ...npm, steps: [npmStep('skipped')] }] },
    '/actions/runs/123/attempts/1/jobs?per_page=100': { total_count: 2, jobs: [build, { ...npm, id: 501, run_id: 123,
      run_attempt: 1, head_sha: push.after, conclusion: 'failure', steps: [npmStep('failure')] }] }
  }, env, async id => {
    assert.equal(id, 501);
    return '2026-01-01T00:00:00Z Verified Bridge npm entered write v1 123:1:' + push.after + ':' +
      'b'.repeat(40) + ':234:' + 'c'.repeat(64);
  });
  assert.equal(pendingProof.publishAttempt, undefined);
  assert.equal(pendingProof.reconciliationAttempt, 2);
  assert.equal(pendingProof.publishOutcome, 'unconfirmed');
  assert.deepEqual(auditWriteAttempt(pendingProof, 'b'.repeat(40), 'c'.repeat(64)), { attempt: 1, outcome: 'unconfirmed' });
  assert.throws(() => auditWriteAttempt(pendingProof, 'd'.repeat(40), 'c'.repeat(64)), /receipt conflicts/);
  assert.throws(() => auditWriteAttempt(pendingProof, 'b'.repeat(40), 'd'.repeat(64)), /receipt conflicts/);
  assert.throws(() => auditWriteAttempt({ ...pendingProof, artifact: { ...artifact, id: 999 } }, 'b'.repeat(40), 'c'.repeat(64)),
    /receipt conflicts/);
  const [send] = pendingProof.possibleWrites;
  const noSend = { ...send, marker: send.marker.replace('entered write', 'no write') };
  const checkReceipts = (...possibleWrites) => auditWriteAttempt({ ...pendingProof, possibleWrites }, 'b'.repeat(40), 'c'.repeat(64));
  assert.equal(checkReceipts(noSend), undefined);
  assert.throws(() => checkReceipts(send, noSend), /receipt conflicts/);
  assert.throws(() => checkReceipts({ ...noSend, marker: noSend.marker.replace(':234:', ':999:') }), /receipt conflicts/);
  const noMatchingReceipt = await check({
    '/actions/runs/123/attempts/2/jobs?per_page=100': { total_count: 1, jobs: [{ ...npm, steps: [npmStep('skipped')] }] },
    '/actions/runs/123/attempts/1/jobs?per_page=100': { total_count: 2, jobs: [build,
      { ...npm, id: 501, run_id: 123, run_attempt: 1, head_sha: push.after, conclusion: 'cancelled', steps: [npmStep('success')] }] }
  }, env, async () => '2026-01-01T00:00:00Z Verified Bridge npm entered write v1 123:1:' + push.after + ':' + 'b'.repeat(40) +
    ':999:' + 'c'.repeat(64));
  assert.throws(() => auditWriteAttempt(noMatchingReceipt, 'b'.repeat(40), 'c'.repeat(64)), /receipt conflicts/);
  const newTag = 'v1.2.12';
  const afterFailedPreflight = {
    '/actions/runs/123': { ...run, head_branch: newTag, conclusion: 'failure' },
    '/actions/runs/123/attempts/2/jobs?per_page=100': { total_count: 1, jobs: [
      { ...modernNpm, id: 503, run_attempt: 2, conclusion: 'failure', steps: [
        { ...modernNpm.steps[0], conclusion: 'failure' }, npmStep('skipped')
      ] }
    ] },
    '/actions/runs/123/attempts/1/jobs?per_page=100': { total_count: 2, jobs: [build, modernNpm] },
    '/actions/artifacts/234': { ...artifact, workflow_run: { ...artifact.workflow_run, head_branch: newTag } }
  };
  const failedPreflightLog = (id, observed = 'unavailable', outcome = 'c'.repeat(64)) =>
    '2026-01-01T00:00:00Z Verified Bridge npm ' + (id === 503 ? 'version ' + observed + ' v1 123:2:' : 'entered write v1 123:1:') +
    push.after + ':' + 'b'.repeat(40) + ':234:' + (id === 503 ? outcome : 'c'.repeat(64));
  const audited = await check(afterFailedPreflight, env, failedPreflightLog);
  assert.deepEqual(auditWriteAttempt(audited, 'b'.repeat(40), 'c'.repeat(64)), { attempt: 1, outcome: 'confirmed' });
  const localFailure = await check(afterFailedPreflight, env, id => failedPreflightLog(id, 'not-checked'));
  assert.deepEqual(auditWriteAttempt(localFailure, 'b'.repeat(40), 'c'.repeat(64)), { attempt: 1, outcome: 'confirmed' });
  assert.throws(() => auditWriteAttempt(localFailure, 'b'.repeat(40), 'd'.repeat(64)), /receipt conflicts/);
  const wrongStep = structuredClone(afterFailedPreflight);
  wrongStep['/actions/runs/123/attempts/2/jobs?per_page=100'].jobs[0].steps[1].conclusion = 'failure';
  await assert.rejects(check(wrongStep, env, id => failedPreflightLog(id, 'not-checked')), /local preflight/);
  const checkAfterReconciliation = async (laterFailure, readLog) =>
    auditSource({ ...env, EXPECTED_ATTEMPT: '3' }, async route => {
      if (route === '/actions/runs/123') return { ...afterFailedPreflight[route], run_attempt: 3, conclusion: 'success' };
      if (route === '/actions/runs/123/attempts/3/jobs?per_page=100') return { total_count: 1, jobs: [{
        ...modernNpm, id: 505, run_attempt: 3, steps: [modernNpm.steps[0], npmStep('skipped')]
      }] };
      return laterFailure[route] ?? replies[route];
    }, readLog);
  const afterReconciliation = await checkAfterReconciliation(afterFailedPreflight, async id =>
    id === 505 ? '2026-01-01T00:00:00Z Registry bytes matched' : failedPreflightLog(id, 'not-checked', 'd'.repeat(64)));
  assert.throws(() => auditWriteAttempt(afterReconciliation, 'b'.repeat(40), 'c'.repeat(64)), /receipt conflicts/);
  const unknownWrite = structuredClone(afterFailedPreflight);
  unknownWrite['/actions/runs/123/attempts/2/jobs?per_page=100'].jobs[0].steps =
    [modernNpm.steps[0], npmStep('failure')];
  await assert.rejects(checkAfterReconciliation(unknownWrite, async id =>
    id === 501 ? failedPreflightLog(id) : '2026-01-01T00:00:00Z No verified receipt'), /verified no-write receipt/);
  const beforePreflight = structuredClone(afterFailedPreflight);
  beforePreflight['/actions/runs/123/attempts/2/jobs?per_page=100'].jobs[0].steps[0].conclusion = 'skipped';
  const auditedEarlier = await check(beforePreflight, env, id => id === 503 ?
    '2026-01-01T00:00:00Z Downloading the frozen artifact failed' : failedPreflightLog(id));
  assert.deepEqual(auditWriteAttempt(auditedEarlier, 'b'.repeat(40), 'c'.repeat(64)), { attempt: 1, outcome: 'confirmed' });
  await assert.rejects(check(afterFailedPreflight, env, id => failedPreflightLog(id, 'present')), /observed an existing/);
  const mismatched = await check(afterFailedPreflight, env, id => failedPreflightLog(id, 'unavailable', 'd'.repeat(64)));
  assert.throws(() => auditWriteAttempt(mismatched, 'b'.repeat(40), 'c'.repeat(64)), /receipt conflicts/);
  await assert.rejects(check({
    '/actions/runs/123': { ...run, head_branch: newTag },
    '/actions/runs/123/attempts/1/jobs?per_page=100': { total_count: 2, jobs: [build, { ...npm, steps: [] }] },
    '/actions/artifacts/234': { ...artifact, workflow_run: { ...artifact.workflow_run, head_branch: newTag } }
  }), /lacks its recorded publication step/);
  await assert.rejects(check({
    '/actions/runs/123': { ...run, head_branch: newTag },
    '/actions/artifacts/234': { ...artifact, workflow_run: { ...artifact.workflow_run, head_branch: newTag } }
  }), /lacks its recorded publication step/);
  for (const wrong of [{ head_sha: 'd'.repeat(40) }, { run_id: 999 }, { run_attempt: 2 }]) {
    await assert.rejects(check({
      '/actions/runs/123': { ...run, head_branch: newTag },
      '/actions/runs/123/attempts/1/jobs?per_page=100': { total_count: 2, jobs: [build, { ...npm, ...wrong }] },
      '/actions/artifacts/234': { ...artifact, workflow_run: { ...artifact.workflow_run, head_branch: newTag } }
    }), /Unexpected npm job identity/);
    await assert.rejects(check({
      '/actions/runs/123': { ...run, head_branch: newTag },
      '/actions/runs/123/attempts/1/jobs?per_page=100': { total_count: 2, jobs: [{ ...build, ...wrong }, modernNpm] },
      '/actions/artifacts/234': { ...artifact, workflow_run: { ...artifact.workflow_run, head_branch: newTag } }
    }), /Unexpected frozen build identity/);
  }
  await assert.rejects(check({
    '/actions/runs/123': { ...run, head_branch: newTag },
    '/actions/runs/123/attempts/1/jobs?per_page=100': { total_count: 2, jobs: [build, modernNpm] },
    '/actions/artifacts/234': { ...artifact, workflow_run: { ...artifact.workflow_run, head_branch: newTag } }
  }, env, async () => ''), /Successful original npm write lacks its receipt/);
  const laterGuard = await check({
    '/actions/runs/123': { ...run, head_branch: newTag },
    '/actions/runs/123/attempts/2/jobs?per_page=100': { total_count: 1, jobs: [
      { name: 'guard', id: 502, run_id: 123, run_attempt: 2, head_sha: push.after, status: 'completed', conclusion: 'success' }
    ] },
    '/actions/runs/123/attempts/1/jobs?per_page=100': { total_count: 3, jobs: [build, modernNpm,
      { name: 'guard', run_id: 123, run_attempt: 1, head_sha: push.after, status: 'completed', conclusion: 'success' }
    ] },
    '/actions/artifacts/234': { ...artifact, workflow_run: { ...artifact.workflow_run, head_branch: newTag } }
  });
  assert.equal(laterGuard.requiresGuard, true);
  assert.equal(laterGuard.guardJobId, undefined);
  const missingOriginalGuard = await check({
    '/actions/runs/123': { ...run, head_branch: newTag },
    '/actions/runs/123/attempts/2/jobs?per_page=100': { total_count: 1, jobs: [
      { name: 'guard', id: 502, run_id: 123, run_attempt: 2, head_sha: push.after, status: 'completed', conclusion: 'success' }
    ] },
    '/actions/runs/123/attempts/1/jobs?per_page=100': { total_count: 2, jobs: [build, modernNpm] },
    '/actions/artifacts/234': { ...artifact, workflow_run: { ...artifact.workflow_run, head_branch: newTag } }
  });
  assert.equal(missingOriginalGuard.guardJobId, undefined);
  const directlyPublished = await check({
    '/actions/runs/123/attempts/1/jobs?per_page=100': { total_count: 3, jobs: [build, { ...npm, id: 501,
      run_id: 123, run_attempt: 1, head_sha: push.after, steps: [npmStep('success')] },
    { name: 'guard', id: 502, run_id: 123, run_attempt: 1, head_sha: push.after, status: 'completed', conclusion: 'success' }] }
  }, env, async () => '2026-01-01T00:00:00Z Verified Bridge npm entered write v1 123:1:' + push.after + ':' + 'b'.repeat(40) +
    ':234:' + 'c'.repeat(64));
  assert.equal(directlyPublished.publishAttempt, undefined);
  assert.equal(directlyPublished.requiresGuard, true);
  assert.equal(directlyPublished.guardJobId, 502);
  assert.deepEqual(auditWriteAttempt(directlyPublished, 'b'.repeat(40), 'c'.repeat(64)), { attempt: 1, outcome: 'confirmed' });
  assert.throws(() => auditWriteAttempt(directlyPublished, 'b'.repeat(40), 'd'.repeat(64)), /receipt conflicts/);
  const noWriteReceipt = await check({
    '/actions/runs/123/attempts/2/jobs?per_page=100': { total_count: 2, jobs: [build,
      { ...npm, steps: [npmStep('skipped')] }] },
    '/actions/runs/123/attempts/1/jobs?per_page=100': { total_count: 1, jobs: [{ ...build, conclusion: 'failure' }] }
  });
  assert.equal(noWriteReceipt.buildAttempt, 2);
  assert.equal(noWriteReceipt.publishOutcome, 'unconfirmed');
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

test('publication recovery selects the original unfinished gate and rejects uncertain writes or artifacts', () => {
  const jobs = (...pairs) => new Map([['guard', 'success'], ['regression-gate', 'success'], ...pairs]
    .map(([name, conclusion], index) => [name, { id: index + 1, conclusion, status: 'completed' }]));
  const base = { status: 'completed', registry: 'absent', release: 'absent', priorWrite: false };
  assert.deepEqual(publicationRecovery({ ...base, status: 'in_progress' }), { action: 'wait' });
  // v1.2.9: the successful gate stands, and the original skipped build is the resume point.
  assert.deepEqual(publicationRecovery({ ...base, jobs: jobs(['build', 'skipped']) }), { action: 'resume-build', job: 3 });
  assert.throws(() => publicationRecovery({ ...base, firstBuild: { id: 500 }, jobs: jobs(['build', 'failure']) }),
    /Missing or conflicting frozen release artifact/);
  const built = { ...base, artifact: { id: 876 }, jobs: jobs(['build', 'success'], ['release-inventory', 'failure']) };
  assert.deepEqual(publicationRecovery(built), { action: 'resume-inventory', job: 4 });
  assert.throws(() => publicationRecovery({ ...built, firstBuild: { id: 500 }, jobs: jobs(['build', 'failure'], ['release-inventory', 'skipped']) }),
    /latest build dependency did not succeed/);
  assert.throws(() => publicationRecovery({ ...built, priorWrite: true }), /requires reconciliation/);
  assert.throws(() => publicationRecovery({ ...built, artifact: undefined }), /frozen release artifact/);
  assert.throws(() => publicationRecovery({ ...built, registry: 'unknown' }), /Unverified npm/);
  assert.throws(() => publicationRecovery({ ...built, release: 'draft' }), /requires reconciliation/);
  assert.deepEqual(publicationRecovery({ ...built, registry: 'match', priorWrite: true }), { action: 'resume-inventory', job: 4 });
  const published = { ...built, registry: 'match', priorWrite: true,
    jobs: jobs(['build', 'success'], ['npm', 'success'], ['release', 'failure']) };
  assert.deepEqual(publicationRecovery(published), { action: 'resume-release', job: 5 });
  assert.deepEqual(publicationRecovery({ ...published, release: 'draft' }), { action: 'resume-release', job: 5 });
  assert.deepEqual(publicationRecovery({ ...published, release: 'match' }), { action: 'verify' });
  assert.deepEqual(publicationRecovery({ ...published, release: 'match', firstBuild: { id: 500 },
    jobs: jobs(['build', 'failure'], ['npm', 'success']) }), { action: 'verify' });
  assert.throws(() => publicationRecovery({ ...published, release: 'conflict' }), /Unverified GitHub/);
});

test('publication recovery rejects an annotated tag replaced with another object at the same commit', () => {
  const identity = { runId: '55', commit: push.after, tagObject: 'b'.repeat(40), tag: 'v' + release };
  const receipt = '2026-01-01T00:00:00Z Verified Bridge guarded release v1 ' +
    [identity.runId, identity.commit, identity.tagObject, release].join(':');
  assert.doesNotThrow(() => assertGuardedTag(receipt, identity));
  assert.throws(() => assertGuardedTag(receipt, { ...identity, tagObject: 'c'.repeat(40) }), /did not verify this tag object/);
  assert.throws(() => assertGuardedTag(receipt + '\n' + receipt, identity), /did not verify this tag object/);
});

test('npm replay proof reads exact prior attempt and treats unknown or started writes as consumed', async () => {
  const env = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: push.ref, GITHUB_REPOSITORY: push.repo,
    GITHUB_REPOSITORY_ID: '42', GITHUB_RUN_ID: '55', GITHUB_RUN_ATTEMPT: '2',
    COMMIT: push.after, TAG_OBJECT: 'b'.repeat(40), VERSION: release, FREEZE_DIGEST: 'c'.repeat(64) };
  const repo = { id: 42, full_name: push.repo };
  const run = { id: 55, run_attempt: 1, head_sha: push.after, head_branch: 'v' + release,
    event: 'push', path: '.github/workflows/publish.yml', status: 'completed', repository: repo, head_repository: repo };
  const job = { name: 'npm', run_id: 55, run_attempt: 1, head_sha: push.after, status: 'completed', conclusion: 'failure' };
  const check = (steps, overrides = {}, scope = run) => previousNpmWrites(env, async route => {
    if (route === '/actions/runs/55/attempts/1') return scope;
    assert.equal(route, '/actions/runs/55/attempts/1/jobs?per_page=100');
    return { total_count: 1, jobs: [{ ...job, steps, ...overrides }] };
  });
  const write = conclusion => ({ name: 'Publish through npm OIDC', status: 'completed', conclusion });
  const preflight = conclusion => ({ name: 'Verify frozen files and check npm publication', status: 'completed', conclusion });
  assert.equal(await check([write('skipped')]), false);
  assert.equal(await check([{ name: 'Verify frozen files and check npm publication', status: 'completed', conclusion: 'failure' }]), false);
  assert.equal(await check([write('failure')]), true);
  assert.equal(await check([write('success')]), true);
  assert.equal(await check([]), true);
  assert.equal(await check([], { conclusion: 'skipped' }), false);
  await assert.rejects(check([preflight('failure')], { conclusion: 'success' }), /lacks consistent verification/);
  assert.equal(await check([preflight('success'), write('skipped')], { conclusion: 'success' }), true);
  await assert.rejects(check([write('success')], { conclusion: 'skipped' }), /Skipped npm job contradicts its write step/);
  await assert.rejects(check([write('skipped')], { run_attempt: 2 }), /invalid earlier npm job/i);
  await assert.rejects(check([write('skipped')], {}, { ...run, head_sha: 'e'.repeat(40) }), /earlier publishing attempt/);
  await assert.rejects(previousNpmWrites(env, async () => { throw new Error('network'); }), /network/);
});

test('inventory refuses a replaced, ambiguous or expired artifact after an earlier successful build', async () => {
  const env = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: push.ref, GITHUB_REPOSITORY: push.repo,
    GITHUB_REPOSITORY_ID: '42', GITHUB_RUN_ID: '55', GITHUB_RUN_ATTEMPT: '2',
    COMMIT: push.after, TAG_OBJECT: 'b'.repeat(40), VERSION: release, FREEZE_DIGEST: 'c'.repeat(64), ARTIFACT_ID: '91' };
  const repo = { id: 42, full_name: push.repo };
  const run = { id: 55, run_attempt: 1, head_sha: push.after, head_branch: 'v' + release,
    event: 'push', path: '.github/workflows/publish.yml', status: 'completed', repository: repo, head_repository: repo };
  const build = { name: 'build', run_id: 55, run_attempt: 1, head_sha: push.after, status: 'completed', conclusion: 'success',
    started_at: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:05:00Z' };
  const guard = { ...build, id: 90, name: 'guard' };
  const guardReceipt = '2026-01-01T00:00:00Z Verified Bridge guarded release v1 ' +
    [env.GITHUB_RUN_ID, env.COMMIT, env.TAG_OBJECT, env.VERSION].join(':');
  const artifact = { id: 91, name: 'verified-release', digest: 'sha256:' + 'a'.repeat(64), size_in_bytes: 90,
    expired: false, created_at: '2026-01-01T00:04:00Z', expires_at: '2099-01-01T00:00:00Z',
    workflow_run: { id: run.id, repository_id: repo.id, head_repository_id: repo.id, head_branch: run.head_branch, head_sha: push.after } };
  const replies = {
    '/actions/runs/55/attempts/1': run, '/actions/runs/55/attempts/2': { ...run, run_attempt: 2, status: 'in_progress' },
    '/actions/runs/55/attempts/1/jobs?per_page=100': { total_count: 2, jobs: [build, { ...build,
      name: 'release-inventory', conclusion: 'skipped' }] },
    '/actions/runs/55/attempts/2/jobs?per_page=100': { total_count: 0, jobs: [] },
    '/actions/runs/55/artifacts?name=verified-release&per_page=100': { total_count: 1, artifacts: [artifact] },
    '/actions/artifacts/91': artifact
  };
  const includedJobs = reply => {
    const jobs = [...reply.jobs, guard];
    if (jobs.some(job => job.name === 'npm') && !jobs.some(job => job.name === 'release-inventory')) {
      jobs.push({ ...build, id: 95, name: 'release-inventory', conclusion: 'skipped' });
    }
    return { total_count: jobs.length, jobs: jobs.map((job, index) => ({ ...job, id: job.id ?? 120 + index })) };
  };
  const check = (overrides = {}, input = env, readLog) => publicationInventoryEvidence(input, async route => {
    const original = '/actions/runs/55/attempts/1/jobs?per_page=100';
    if (route === '/actions/runs/55/jobs?filter=all&per_page=100&page=1') {
      const reply = overrides[route] ?? overrides[original] ?? replies[original];
      return includedJobs(reply);
    }
    assert(Object.hasOwn(replies, route));
    const reply = overrides[route] ?? replies[route];
    return route === original ? includedJobs(reply) : reply;
  }, id => id === guard.id ? guardReceipt : readLog(id));
  assert.deepEqual(await check(), { artifact, npmAttempted: false, npmConfirmed: false });
  await assert.rejects(check({}, { ...env, TAG_OBJECT: 'd'.repeat(40) }), /Original publication guard did not verify this tag object/);
  await assert.rejects(check({ '/actions/runs/55/attempts/1/jobs?per_page=100':
    { total_count: 1, jobs: [build] } }), /no required release inventory job evidence/);
  const binding = [55, 1, env.COMMIT, env.TAG_OBJECT, 91, env.FREEZE_DIGEST].join(':');
  const priorInventory = (conclusion = 'success') => ({ '/actions/runs/55/attempts/1/jobs?per_page=100':
    { total_count: 2, jobs: [build, { ...build, id: 93, name: 'release-inventory', conclusion }] } });
  assert.deepEqual(await check(priorInventory(), env, async () => '2026-01-01T00:00:00Z Inventory verified'),
    { artifact, npmAttempted: true, npmConfirmed: false });
  const earlierInventory = { ...build, id: 150, name: 'release-inventory' };
  const laterSkipped = { ...build, id: 152, run_attempt: 2, name: 'npm', conclusion: 'skipped' };
  await assert.rejects(verifyPublicationHistory('55', push.after, 2, async route => {
    assert.equal(route, '/actions/runs/55/jobs?filter=all&per_page=100&page=1');
    return { total_count: 3, jobs: [{ ...build, id: 149 }, earlierInventory, laterSkipped] };
  }, [{ total_count: 2, jobs: [{ ...build, id: 149 }, earlierInventory] }, { total_count: 1, jobs: [laterSkipped] }]),
  /no required release inventory job evidence/);
  await assert.rejects(check(priorInventory('failure'), env, async () =>
    '2026-01-01T00:00:00Z Verified Bridge inventory conflict v1 ' + binding + ':73'), /observed a conflicting GitHub Release/);
  await assert.rejects(check({ '/actions/runs/55/attempts/1/jobs?per_page=100': { total_count: 1, jobs: [build] },
    '/actions/runs/55/jobs?filter=all&per_page=100&page=1': { total_count: 2,
      jobs: [build, { ...build, id: 93, name: 'release-inventory', conclusion: 'failure' }] } }),
  /disagrees with canonical evidence/);
  await assert.rejects(checkPriorGuard([{ ...guard, conclusion: 'failure' }], async () =>
    '2026-01-01T00:00:00Z Verified Bridge guard publication conflict v1 55:1:' + env.COMMIT + ':' + env.TAG_OBJECT + ':' + env.VERSION),
  /Earlier publication guard is unverified or observed a conflict/);
  const failedWrite = { '/actions/runs/55/attempts/1/jobs?per_page=100': { total_count: 2, jobs: [build, {
    ...build, id: 92, name: 'npm', conclusion: 'failure',
    steps: [{ name: 'Publish through npm OIDC', status: 'completed', conclusion: 'failure' }]
  }] } };
  const knownNoWrite = '2026-01-01T00:00:00Z Verified Bridge npm no write v1 ' + binding + '\n';
  assert.deepEqual(await check(failedWrite, env, async id => {
    assert.equal(id, 92);
    return knownNoWrite;
  }), { artifact, npmAttempted: false, npmConfirmed: false });
  await assert.rejects(check(failedWrite, env, async () => knownNoWrite +
    '2026-01-01T00:00:00Z Verified Bridge npm entered write v1 ' + binding), /receipt conflicts/);
  await assert.rejects(check(failedWrite, env, async () => { throw new Error('Original npm job log request failed'); }), /log could not be verified/);
  const jobsWithStatus = (jobConclusion, stepConclusion) => ({ '/actions/runs/55/attempts/1/jobs?per_page=100': {
    total_count: 2, jobs: [build, { ...failedWrite['/actions/runs/55/attempts/1/jobs?per_page=100'].jobs[1],
      conclusion: jobConclusion, steps: [{ name: 'Publish through npm OIDC', status: 'completed', conclusion: stepConclusion }] }]
  } });
  await assert.rejects(check(jobsWithStatus('skipped', 'success'), env, async () => ''), /Skipped npm job contradicts its write step/);
  const registryUnavailable = '2026-01-01T00:00:00Z Target version could not be verified (HTTP 503)';
  await assert.rejects(check(jobsWithStatus('failure', 'skipped'), env, async () => registryUnavailable), /no conclusive version evidence/);
  await assert.rejects(check(jobsWithStatus('failure', 'skipped'), env, async () =>
    '2026-01-01T00:00:00Z Verified Bridge npm version conflict v1 ' + binding), /observed a conflicting version/);
  await assert.rejects(check(jobsWithStatus('failure', 'skipped'), env, async () =>
    '2026-01-01T00:00:00Z Verified Bridge npm version absent v1 ' + binding + '\n' +
    '2026-01-01T00:00:00Z Verified Bridge npm entered write v1 ' + binding), /write receipt conflicts/);
  const skippedSteps = jobsWithStatus('failure', 'skipped');
  skippedSteps['/actions/runs/55/attempts/1/jobs?per_page=100'].jobs[1].steps.unshift({
    name: 'Verify frozen files and check npm publication', status: 'completed', conclusion: 'skipped' });
  await assert.rejects(check(skippedSteps, env, async () => ''), /empty or unverifiable/);
  await assert.rejects(check(skippedSteps, env, async () => '2026-01-01T00:00:00Z Verified Bridge npm entered write v1 ' + binding),
    /write receipt conflicts/);
  const absentButSkipped = jobsWithStatus('cancelled', 'skipped');
  absentButSkipped['/actions/runs/55/attempts/1/jobs?per_page=100'].jobs[1].steps.unshift({
    name: 'Verify frozen files and check npm publication', status: 'completed', conclusion: 'success' });
  assert.deepEqual(await check(absentButSkipped, env, async () => '2026-01-01T00:00:00Z Verified Bridge npm version absent v1 ' + binding),
    { artifact, npmAttempted: false, npmConfirmed: false });
  await assert.rejects(check(jobsWithStatus('failure', 'success'), env, async () => registryUnavailable), /Successful original npm write lacks its receipt/);
  const interrupted = jobsWithStatus('failure', 'skipped')['/actions/runs/55/attempts/1/jobs?per_page=100'].jobs[1];
  interrupted.steps.unshift({ name: 'Verify frozen files and check npm publication', status: 'completed', conclusion: 'failure' });
  const earlier = { ...interrupted, steps: [{ name: 'Publish through npm OIDC', status: 'completed', conclusion: 'failure' }] };
  const resumeScope = { runId: '55', commit: env.COMMIT, tagObject: env.TAG_OBJECT, artifactId: 91, freezeDigest: env.FREEZE_DIGEST };
  const priorWrite = await npmAttemptMayHaveWritten([earlier], resumeScope, async () =>
    '2026-01-01T00:00:00Z Verified Bridge npm entered write v1 ' + binding);
  assert.equal(priorWrite, true);
  assert.equal(await npmAttemptMayHaveWritten([interrupted], { ...resumeScope, priorWrite }, async () => registryUnavailable), false);
  await assert.rejects(npmAttemptMayHaveWritten([interrupted], { ...resumeScope, priorWrite }, async () =>
    '2026-01-01T00:00:00Z Verified Bridge npm version conflict v1 ' + binding), /observed a conflicting version/);
  await assert.rejects(check(failedWrite, env, async () => '2026-01-01T00:00:00Z Verified Bridge npm entered write v1 ' +
    binding.replace(':91:', ':999:')), /receipt conflicts/);
  await assert.rejects(check({}, { ...env, ARTIFACT_ID: '92' }), /replaced/);
  await assert.rejects(check({ '/actions/artifacts/91': { ...artifact, expired: true } }), /successful publishing attempt/);
  await assert.rejects(check({ '/actions/artifacts/91': { ...artifact, created_at: '2026-01-01T01:00:00Z' } }), /successful publishing attempt/);
  await assert.rejects(check({ '/actions/runs/55/artifacts?name=verified-release&per_page=100':
    { total_count: 2, artifacts: [artifact, { ...artifact, id: 92 }] } }), /one original/);
});

test('recovery suggestion requires a scoped original draft receipt or known absence of a write', async () => {
  const identity = { runId: '55', commit: push.after, tagObject: 'b'.repeat(40) };
  const freeze = 'c'.repeat(64), artifact = { id: 57 };
  const jobs = [{ id: 56, run_attempt: 1, conclusion: 'failure', npmSucceeded: true }];
  const binding = [55, 1, push.after, identity.tagObject, artifact.id, freeze].join(':');
  const line = '2026-01-01T00:00:00Z ';
  const check = (draft, log) => checkReleaseWriteHistory(jobs, identity, artifact, freeze, draft, async id => {
    assert.equal(id, 56);
    return log;
  });
  const noPatch = line + 'Verified Bridge release no patch v1 ' + binding + '\n';
  const noWrite = line + 'Verified Bridge release no write v1 ' + binding + '\n';
  const enteredCreate = line + 'Verified Bridge release entered create v1 ' + binding + '\n';
  const draft = line + 'Verified Bridge draft v1 ' + binding + ':2\n';
  await check(2, enteredCreate + draft + noPatch);
  await check(undefined, noWrite + noPatch);
  await assert.rejects(check(undefined, line + 'Verified Bridge release npm conflict v1 ' + binding + '\n' + noWrite + noPatch),
    /observed a conflicting npm package/);
  await assert.rejects(check(2, enteredCreate + draft + line + 'Verified Bridge release tag conflict v1 ' + binding + '\n' + noPatch),
    /observed a conflicting tag/);
  await assert.rejects(check(undefined, line + 'Verified Bridge release inventory conflict v1 ' + binding + '\n' + noWrite + noPatch),
    /observed a conflicting GitHub Release/);
  await assert.rejects(check(undefined, line + 'Verified Bridge release unverified draft v1 ' + binding + ':2\n' + noWrite + noPatch),
    /draft has unverified provenance/);
  await assert.rejects(check(2, noWrite + draft + noPatch), /receipts conflict/);
  await assert.rejects(check(2, line + 'Verified Bridge draft v1 ' + binding + ':3\n' + noPatch), /receipts conflict/);
  await assert.rejects(check(2, line + 'Verified Bridge draft v1 ' + binding + ':2\n' +
    line + 'Verified Bridge draft v1 ' + binding + ':2\n' + noPatch), /receipts conflict/);
  await assert.rejects(check(2, line + 'Verified Bridge draft v1 ' + binding + ':2\n'), /publish request remains unresolved/);
  await assert.rejects(check(undefined, ''), /earlier GitHub Release write remains unresolved/);
  await assert.rejects(checkReleaseWriteHistory([{ ...jobs[0], npmSucceeded: false }], identity, artifact, freeze, 2,
    () => assert.fail('Missing original npm evidence must stop before reading the draft receipt')), /Missing successful original npm job/);
  const skippedRelease = { ...jobs[0], id: 58, run_attempt: 2, steps: [{ name: 'Publish GitHub Release from the frozen build',
    status: 'completed', conclusion: 'skipped' }] };
  await checkReleaseWriteHistory([...jobs, skippedRelease], identity, artifact, freeze, 2,
    id => id === 56 ? enteredCreate + draft + noPatch : line + 'Artifact download failed');
  await assert.rejects(checkReleaseWriteHistory([...jobs, skippedRelease], identity, artifact, freeze, 2,
    id => id === 56 ? enteredCreate + draft + noPatch :
      line + 'Verified Bridge release entered patch v1 ' + binding.replace('55:1:', '55:2:')), /contradicts its receipt/);
});

test('local publication receipts distinguish each uncertain write and require positive retry evidence', async () => {
  const scope = { runId: '55', commit: push.after, tagObject: 'b'.repeat(40), artifactId: 57, freezeDigest: 'c'.repeat(64) };
  const job = (attempt, id, name, conclusion, steps = []) => ({
    name, id, run_attempt: attempt, status: 'completed', conclusion, steps
  });
  const npm = job(1, 91, 'npm', 'success', [
    { name: 'Verify frozen files and check npm publication', status: 'completed', conclusion: 'success' },
    { name: 'Publish through npm OIDC', status: 'completed', conclusion: 'success' }
  ]);
  const releaseJob = job(1, 92, 'release', 'failure');
  const binding = [55, 1, scope.commit, scope.tagObject, scope.artifactId, scope.freezeDigest].join(':');
  const log = (...events) => events.map(event => '2026-01-01T00:00:01Z Verified Bridge ' + event + '\n').join('');
  const npmLog = log('npm entered write v1 ' + binding);
  const withoutPatch = 'release no patch v1 ' + binding;
  const create = 'release entered create v1 ' + binding;
  const draft = 'draft v1 ' + binding + ':58';
  const assess = (releaseLog, draftId, later = []) => assessPublicationWrites([[npm, releaseJob], ...later], scope,
    id => id === npm.id ? npmLog : releaseLog, draftId);
  const lostCreate = await assess(log(create, withoutPatch));
  assert.deepEqual([lostCreate.npm, lostCreate.create, lostCreate.publish, lostCreate.npmEntered],
    ['unknown', 'unknown', 'unexecuted', true]);
  assert.throws(() => assertReleaseResume(lostCreate), /write remains unresolved/);
  const lostPublish = await assess(log(create, draft, 'release entered patch v1 ' + binding), 58);
  assert.deepEqual([lostPublish.create, lostPublish.publish], ['matched', 'unknown']);
  assert.throws(() => assertReleaseResume(lostPublish, 58), /publish request remains unresolved/);
  const matchedDraft = await assess(log(create, draft, withoutPatch), 58);
  assert.doesNotThrow(() => assertReleaseResume(matchedDraft, 58));

  const gate = [job(2, 101, 'publication-gate', 'failure')];
  const skipped = [...gate, job(2, 102, 'npm', 'skipped'), job(2, 103, 'release', 'skipped')];
  const missingScope = await assess(log(create, draft, withoutPatch), 58, [gate]);
  assert.deepEqual([missingScope.create, missingScope.publish], ['unknown', 'unknown']);
  assert.throws(() => assertReleaseResume(missingScope, 58), /Missing original Release job evidence/);
  const positiveEvidence = await assess(log(create, draft, withoutPatch), 58, [skipped]);
  assert.deepEqual(positiveEvidence, matchedDraft);
  assert.deepEqual(await assess(log(create, draft, 'release entered patch v1 ' + binding), 58, [skipped]), lostPublish);
  const stopped = [[job(1, 90, 'release-inventory', 'failure'), job(1, 91, 'npm', 'skipped'), job(1, 92, 'release', 'skipped')]];
  const noWrite = async rows => assessPublicationWrites(rows, scope, () => '2026-01-01T00:00:01Z Registry unavailable');
  assert.equal((await noWrite([...stopped, skipped])).npm, 'unexecuted');
  assert.equal((await noWrite([...stopped, gate])).npm, 'unknown');
  const unknownNpm = job(2, 104, 'npm', 'failure', [npm.steps[0], { ...npm.steps[1], conclusion: 'failure' }]);
  const reconciledNpm = job(3, 107, 'npm', 'success', [npm.steps[0], { ...npm.steps[1], conclusion: 'skipped' }]);
  const previouslyPublished = await assessPublicationWrites([
    [npm, job(1, 105, 'release', 'skipped')],
    [unknownNpm, job(2, 106, 'release', 'skipped')],
    [reconciledNpm, job(3, 108, 'release', 'skipped')]
  ], scope, id => id === npm.id ? npmLog : '2026-01-01T00:00:01Z Registry check finished');
  assert.equal(previouslyPublished.npmConfirmed, true);
  assert.equal(previouslyPublished.npmUnresolved, true);
  assert.throws(() => assertNpmPublicationOrigin(previouslyPublished), /Earlier npm write remains unresolved/);
});

test('recovery rechecks the current candidate CI and authorizer against the original gate snapshot', async () => {
  const identity = { version: release, commit: push.after, runId: '55' };
  const ref = push.ref, main = { id: 100, run_attempt: 2, status: 'completed', conclusion: 'failure',
    event: 'push', head_branch: 'main', head_sha: push.after };
  const authorization = { id: 200, title: 'Authorize Apple Silicon waiver v' + release + ':scope' };
  const auth = { ...main, id: 200, run_attempt: 1, event: 'workflow_dispatch', display_title: authorization.title, conclusion: 'success' };
  const jobPath = '/actions/runs/100/attempts/2/jobs?per_page=20&page=1';
  const attemptPath = '/actions/runs/100/attempts/2';
  const annotationPath = '/check-runs/800/annotations?per_page=100';
  const jobs = { total_count: 1, jobs: [{ id: 800, name: 'verify (macos-15)', status: 'completed', conclusion: 'cancelled' }] };
  const annotations = [{ annotation_level: 'failure', path: '.github', message: 'hosted runner was not acquired' }];
  const attempt = { ...main, referenced_workflows: [{ path: push.repo + '/.github/workflows/verify.yml@' + push.after, sha: push.after }] };
  const snapshot = { runId: '55', commit: push.after, ref, main: [[100, 2, 'completed', 'failure']], authorization,
    records: [[attemptPath, regressionRecord(attemptPath, attempt)], [jobPath, regressionRecord(jobPath, jobs)],
      [annotationPath, regressionRecord(annotationPath, annotations)]] };
  const check = (regression = [main], authorizer = [auth], receipt = snapshot, scopedJobs = jobs, messages = annotations,
    attemptEvidence = attempt) =>
    verifyRegressionSnapshot(receipt, identity, async endpoint => {
    if (endpoint === attemptPath) return attemptEvidence;
    if (endpoint === jobPath) return scopedJobs;
    if (endpoint === annotationPath) return messages;
    const rows = endpoint.includes('/verify.yml/') ? regression : authorizer;
    return { total_count: rows.length, workflow_runs: rows };
  });
  await check();
  await assert.rejects(check([{ ...main, run_attempt: 3 }]), /changed after the gate/);
  await assert.rejects(check([]), /changed after the gate/);
  await assert.rejects(check([main], [{ ...auth, run_attempt: 2 }]), /authorization changed/);
  await assert.rejects(check([main], [auth, { ...auth, id: 201 }]), /authorization changed/);
  await assert.rejects(check([main], [auth], { ...snapshot, runId: '56' }), /Missing original regression/);
  await assert.rejects(check([main], [auth], snapshot, { total_count: 0, jobs: [] }), /job or runner annotation changed/);
  await assert.rejects(check([main], [auth], snapshot, jobs, []), /job or runner annotation changed/);
  await assert.rejects(check([main], [auth], snapshot, jobs, annotations, { ...attempt, referenced_workflows: [] }),
    /job or runner annotation changed/);
  let authorizationReads = 0;
  await assert.rejects(verifyRegressionSnapshot(snapshot, identity, async endpoint => {
    if (endpoint === attemptPath) return attempt;
    if (endpoint === jobPath) return jobs;
    if (endpoint === annotationPath) return annotations;
    if (endpoint.includes('/authorize-release-waiver.yml/')) {
      authorizationReads++;
      return { total_count: 1, workflow_runs: [auth] };
    }
    return { total_count: 1, workflow_runs: [authorizationReads === 2 ? { ...main, run_attempt: 3 } : main] };
  }), /changed during verification/);
  await assert.rejects(confirmRegressionCheckpoint(snapshot, identity, async endpoint => {
    if (endpoint === attemptPath) return attempt;
    if (endpoint === jobPath) return jobs;
    if (endpoint === annotationPath) return annotations;
    return endpoint.includes('/authorize-release-waiver.yml/') ? { total_count: 1, workflow_runs: [auth] } :
      { total_count: 1, workflow_runs: [{ ...main, run_attempt: 3 }] };
  }), /changed before publication/);
});

test('failed workflow audit still verifies a GitHub Release already published by its original PATCH', async () => {
  const tag = 'v' + release;
  const names = ['devcodex-codex-bridge-' + release + '.tgz', 'SHA256SUMS', 'THIRD-PARTY-LICENSES.md'];
  const files = new Map(names.map(name => [name, Buffer.from(name)]));
  const notes = 'Frozen notes';
  const entry = { id: 45, name: 'Codex Bridge ' + tag, tag_name: tag, draft: false, prerelease: false, body: notes,
    html_url: 'https://github.com/' + push.repo + '/releases/tag/' + tag, published_at: '2026-01-01T00:00:00Z',
    assets: names.map(name => ({ name, state: 'uploaded', size: files.get(name).length,
      digest: 'sha256:' + createHash('sha256').update(files.get(name)).digest('hex') })) };
  const run = { conclusion: 'failure' };
  const result = await auditGitHubOutcome(run, tag, files, notes, async route => {
    assert.equal(route, '/releases/tags/' + tag);
    return entry;
  });
  assert.deepEqual(result, { state: 'published', url: entry.html_url, assets: names });
  const scope = { runId: '55', commit: push.after, tagObject: 'b'.repeat(40), artifactId: 57, freezeDigest: 'c'.repeat(64) };
  const binding = [55, 1, scope.commit, scope.tagObject, scope.artifactId, scope.freezeDigest].join(':');
  const releaseJob = { name: 'release', id: 77, run_attempt: 1, conclusion: 'failure', steps: [
    { name: 'Publish GitHub Release from the frozen build', status: 'completed', conclusion: 'failure' }
  ] };
  const evidence = (...events) => events.map(event => '2026-01-01T00:00:00Z Verified Bridge ' + event).join('\n');
  const read = async events => auditGitHubOutcome(run, tag, files, notes, async () => entry,
    id => verifiedReleaseOrigin([[releaseJob]], scope, id, () => evidence(...events)));
  const events = ['release entered create v1 ' + binding, 'draft v1 ' + binding + ':45', 'release entered patch v1 ' + binding];
  assert.equal((await read([])).state, 'matched-unattributed');
  assert.equal((await read(events)).state, 'matched-unattributed');
  assert.deepEqual(await read([...events, 'release published v1 ' + binding + ':45']),
    { ...result, origin: { releaseId: 45, createdAttempt: 1, publishedAttempt: 1 } });
  const later = { ...releaseJob, id: 78, run_attempt: 2 };
  assert.equal((await read(['release observed public v1 ' + binding + ':45'])).state, 'matched-unattributed');
  const laterBinding = binding.replace('55:1:', '55:2:');
  const seenLater = releaseId => verifiedReleaseOrigin([[releaseJob], [later]], scope, 45, jobId => jobId === 77 ?
    evidence(...events, 'release published v1 ' + binding + ':45') :
    evidence('release observed public v1 ' + laterBinding + ':' + releaseId,
      'release no write v1 ' + laterBinding, 'release no patch v1 ' + laterBinding));
  assert.deepEqual(await seenLater(45), { releaseId: 45, createdAttempt: 1, publishedAttempt: 1 });
  await assert.rejects(seenLater(46), /Earlier observed public Release conflicts/);
  assert.equal(await verifiedReleaseOrigin([[releaseJob], [later]], scope, 45, jobId => jobId === 77 ?
    evidence(...events, 'release published v1 ' + binding + ':45') :
    evidence('release entered patch v1 ' + laterBinding, 'release no write v1 ' + laterBinding)), undefined);
  const inventory = { ...later, name: 'release-inventory', status: 'completed' };
  const guard = { ...later, name: 'guard', status: 'completed' };
  for (const log of ['guard publication conflict v1 ' + binding.replace('55:1:', '55:2:'), '']) {
    await assert.rejects(auditGitHubOutcome(run, tag, files, notes, async () => entry, id =>
      verifiedReleaseOrigin([[releaseJob], [guard]], scope, id, jobId => jobId === 77 ?
        evidence(...events, 'release published v1 ' + binding + ':45') : log && evidence(log))),
    /Earlier publication guard is unverified or observed a conflict/);
  }
  for (const [log, diagnostic] of [
    ['inventory conflict v1 ' + binding.replace('55:1:', '55:2:'), /observed a conflicting GitHub Release/],
    ['', /Earlier release inventory is unverified/]
  ]) {
    await assert.rejects(auditGitHubOutcome(run, tag, files, notes, async () => entry, id =>
      verifiedReleaseOrigin([[releaseJob], [inventory]], scope, id, jobId => jobId === 77 ?
        evidence(...events, 'release published v1 ' + binding + ':45') : log && evidence(log))), diagnostic);
  }
  assert.equal((await auditGitHubOutcome(run, tag, files, notes, async () => entry, id =>
    verifiedReleaseOrigin([[releaseJob], [later]], scope, id, jobId => jobId === 77 ?
      evidence(...events, 'release published v1 ' + binding + ':45') : ''))).state, 'matched-unattributed');
  await assert.rejects(auditGitHubOutcome(run, tag, files, notes, async () => entry, id =>
    verifiedReleaseOrigin([[releaseJob], [later]], scope, id, jobId => jobId === 77 ?
      evidence(...events, 'release published v1 ' + binding + ':45') :
      evidence('release inventory conflict v1 ' + binding.replace('55:1:', '55:2:')))),
  /observed a conflicting GitHub Release/);
  await assert.rejects(read([...events, 'release published v1 ' + binding + ':46']), /does not identify/);
  assert.deepEqual(await auditGitHubOutcome(run, tag, files, notes, async () => null), { state: 'absent' });
  await assert.rejects(auditGitHubOutcome(run, tag, files, notes, async () => ({ ...entry, assets: [] })), /conflicts/);
  await assert.rejects(auditGitHubOutcome({ conclusion: 'success' }, tag, files, notes, async () => null), /no verified GitHub Release/);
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
    ...(name === 'npm' && { steps: [{ name: 'Verify frozen files and publish through npm OIDC', status: 'completed', conclusion: 'success' }] }),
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

test('hosted job log reads keep control bytes private and do not forward API credentials', async () => {
  const bytes = Buffer.from('2026-12-27T13:53:25Z \x1b[33mrunner banner\x1b[0m\n');
  const endpoint = 'https://api.github.com/repos/' + push.repo + '/actions/jobs/123/logs';
  const stored = 'https://fixture.blob.core.windows.net/log?signature=fixture';
  const request = (location = stored, content = bytes) => async (url, options) => {
    if (url === endpoint) {
      assert.equal(options.headers.authorization, 'Bearer fixture-token');
      assert.equal(options.redirect, 'manual');
      return new Response(null, { status: 302, headers: { location } });
    }
    assert.equal(url, stored);
    assert.equal(options.headers, undefined);
    assert.equal(options.redirect, 'error');
    return new Response(content);
  };
  assert.deepEqual(await readHostedJobLog(123, 'fixture-token', request()), bytes);
  await assert.rejects(readHostedJobLog(123, 'fixture-token', request('https://invalid.example/log')), /storage destination/);
  await assert.rejects(readHostedJobLog(123, 'fixture-token', request(stored, Buffer.alloc(8 * 1024 * 1024 + 1))), /size limit/);
  await assert.rejects(readHostedJobLog('123/logs', 'fixture-token', request()), /Invalid authenticated/);
});

test('frozen v1.2.12 recovery binds exact original inputs, the unwritten dispatch, and a single successor', async t => {
  const source = frozenRecovery;
  const controller = 'c'.repeat(40), actor = { id: 845, login: 'fixture-maintainer', type: 'User' };
  const repo = { id: 23, full_name: push.repo }, path = '.github/workflows/publish.yml';
  const workflow = { id: 654, path, state: 'active' };
  const identity = { repository: repo, head_repository: repo, path, workflow_id: workflow.id, status: 'completed' };
  const original = { ...identity, id: source.runId, event: 'push', head_branch: source.tag, head_sha: source.commit,
    run_attempt: 2, conclusion: 'failure' };
  const dispatch = { ...identity, id: 52148999999, event: 'workflow_dispatch', head_branch: 'main', head_sha: controller,
    run_attempt: 1, display_title: source.title, actor, triggering_actor: actor, status: 'in_progress',
    created_at: '2026-12-27T18:30:00Z' };
  const historicalActor = { id: 175696301, type: 'User' };
  const historical = { ...dispatch, id: 52143915698, head_sha: '3dfdb63320e5389a4289c72968881970097951b6',
    actor: historicalActor, triggering_actor: historicalActor, status: 'completed', conclusion: 'failure',
    created_at: '2026-12-27T17:18:38Z', updated_at: '2026-12-27T17:20:18Z' };
  const publishedNpm = { ...historical, id: frozenNpmOrigin.runId, head_sha: frozenNpmOrigin.workflowCommit,
    created_at: '2026-12-27T17:55:05Z', updated_at: '2026-12-27T17:58:29Z' };
  const job = (name, id, run, attempt, conclusion, steps = []) => ({ name, id, run_id: run.id, run_attempt: attempt,
    head_sha: run.head_sha, status: 'completed', conclusion, steps,
    runner_id: conclusion === 'skipped' ? 0 : 12, started_at: '2026-12-27T13:53:00Z', completed_at: '2026-12-27T13:55:00Z' });
  const oldJobs = attempt => [
    ['guard', source.guardJob, 'success'], ['regression-gate', source.gateJob, 'success'], ['build', source.buildJob, 'success'],
    ['release-inventory', 161158484412, 'failure'], ['npm', 161158583870, 'skipped'],
    ['release', 161158584049, 'skipped'], ['publication-gate', 161158582423, 'failure']
  ].map(([name, id, conclusion]) => job(name, id + (attempt - 1) * 1000000, original, attempt, conclusion));
  const pages = jobs => ({ total_count: jobs.length, jobs });
  const failedJobs = [
    ['guard', 161239010945, 'success'], ['waiver-tag', 161239012018, 'skipped'],
    ['regression-plan', 161239128971, 'success'], ['regression-gate', 161239290854, 'success'],
    ['verify', 161239293102, 'skipped'], ['build', 161239460126, 'failure'],
    ['publication-gate', 161239600934, 'failure'], ['release-inventory', 161239601518, 'skipped'],
    ['npm', 161239602313, 'skipped'], ['release', 161239602500, 'skipped']
  ].map(([name, id, conclusion]) => job(name, id, historical, 1, conclusion, name === 'build' ? [
    { name: 'Verify original frozen artifact', status: 'completed', conclusion: 'failure' }
  ] : []));
  const passed = name => ({ name, status: 'completed', conclusion: 'success' });
  const npmJobs = [
    ['guard', 161253250723, 'success'], ['waiver-tag', 161253293042, 'skipped'],
    ['regression-plan', 161253364343, 'success'], ['regression-gate', 161253526087, 'success'],
    ['verify', 161253527853, 'skipped'], ['build', 161253708798, 'success'],
    ['release-inventory', 161253849954, 'success'], ['npm', frozenNpmOrigin.jobId, 'success'],
    ['release', 161254292607, 'failure'], ['publication-gate', 161254462603, 'failure']
  ].map(([name, id, conclusion]) => job(name, id, publishedNpm, 1, conclusion, name === 'npm' ? [
    passed('Verify frozen files and check npm publication'), passed('Publish through npm OIDC')
  ] : name === 'release' ? [{ ...passed('Publish GitHub Release from the frozen build'), conclusion: 'failure' }] : []));
  const runs = (...workflow_runs) => ({ total_count: workflow_runs.length, workflow_runs });
  const artifact = { id: source.artifactId, name: 'verified-release', digest: source.archiveDigest, expired: false, size_in_bytes: 4200,
    created_at: '2026-12-27T13:54:00Z', expires_at: '2099-12-27T13:54:00Z',
    workflow_run: { id: source.runId, repository_id: repo.id, head_repository_id: repo.id, head_branch: source.tag, head_sha: source.commit } };
  const originRoute = '/actions/runs/' + source.runId;
  const dispatchRoute = '/actions/runs/' + dispatch.id;
  const failedRoute = '/actions/runs/' + historical.id;
  const npmRoute = '/actions/runs/' + publishedNpm.id;
  const listRoute = '/actions/workflows/publish.yml/runs?event=workflow_dispatch&branch=main&per_page=100';
  const logs = new Map();
  const line = value => '2026-12-27T13:54:00Z ' + value + '\n';
  logs.set(source.guardJob, line('\x1b[33mrunner banner\x1b[0m') + line('Verified Bridge guarded release v1 ' +
    [source.runId, source.commit, source.tagObject, source.version].join(':')));
  for (const attempt of [1, 2]) logs.set(oldJobs(attempt)[3].id, line('Read failed'));
  logs.set(161239460126, line('Warning: Detected unsettled top-level await at ' +
    'file:///home/runner/work/codex-bridge/codex-bridge/scripts/release-package.mjs:559') +
    line('##[error]Process completed with exit code 13.'));
  logs.set(161239010945, line('Verified Bridge guarded release v1 ' +
    [historical.id, source.commit, source.tagObject, source.version].join(':')));
  const npmBinding = [publishedNpm.id, 1, source.commit, source.tagObject, source.artifactId, source.freezeDigest].join(':');
  logs.set(161253250723, line('Verified Bridge guarded release v1 ' +
    [publishedNpm.id, source.commit, source.tagObject, source.version].join(':')));
  logs.set(161253849954, line('Inventory verified'));
  logs.set(frozenNpmOrigin.jobId, line('Verified Bridge npm entered write v1 ' + npmBinding));
  logs.set(161254292607, line('Verified Bridge release no write v1 ' + npmBinding) +
    line('Verified Bridge release no patch v1 ' + npmBinding));
  const replies = {
    '/actions/workflows/publish.yml': workflow, [originRoute]: original,
    [originRoute + '/attempts/1']: { ...original, run_attempt: 1 }, [originRoute + '/attempts/2']: original,
    [originRoute + '/jobs?filter=all&per_page=100&page=1']: pages([...oldJobs(1), ...oldJobs(2)]),
    [originRoute + '/attempts/1/jobs?per_page=100']: pages(oldJobs(1)),
    [originRoute + '/attempts/2/jobs?per_page=100']: pages(oldJobs(2)),
    ['/actions/workflows/publish.yml/runs?event=push&branch=' + source.tag + '&per_page=100']: runs(original),
    [originRoute + '/artifacts?name=verified-release&per_page=100']: { total_count: 1, artifacts: [artifact] },
    ['/actions/artifacts/' + artifact.id]: artifact,
    ['/git/ref/tags/' + source.tag]: { ref: 'refs/tags/' + source.tag, object: { type: 'tag', sha: source.tagObject } },
    ['/git/tags/' + source.tagObject]: { sha: source.tagObject, tag: source.tag, object: { type: 'commit', sha: source.commit } },
    [dispatchRoute]: dispatch, [listRoute]: runs(dispatch, publishedNpm, historical),
    [npmRoute]: publishedNpm, [npmRoute + '/attempts/1']: { ...publishedNpm, updated_at: '2026-12-27T17:58:30Z' },
    [npmRoute + '/attempts/1/jobs?per_page=100']: pages(npmJobs),
    [npmRoute + '/jobs?filter=all&per_page=100&page=1']: pages(npmJobs),
    [npmRoute + '/artifacts?per_page=100']: { total_count: 0, artifacts: [] },
    [failedRoute]: historical, [failedRoute + '/attempts/1']: historical,
    [failedRoute + '/attempts/1/jobs?per_page=100']: pages(failedJobs),
    [failedRoute + '/jobs?filter=all&per_page=100&page=1']: pages(failedJobs),
    [failedRoute + '/artifacts?per_page=100']: { total_count: 0, artifacts: [] },
    '/git/ref/heads/main': { ref: 'refs/heads/main', object: { type: 'commit', sha: controller } },
    '/collaborators/fixture-maintainer/permission': { role_name: 'maintain', user: actor }
  };
  const read = (changes = {}) => async route => {
    assert(Object.hasOwn(replies, route) || Object.hasOwn(changes, route), route);
    return structuredClone(changes[route] ?? replies[route]);
  };
  const readLog = id => {
    assert(logs.has(id), 'Unexpected fixture log access');
    return logs.get(id);
  };
  const origin = await verifyFrozenRecoveryOrigin(read(), readLog);
  assert.deepEqual(origin.artifact, artifact);
  const retriedJobs = oldJobs(2).filter(row => !['guard', 'build', 'regression-gate'].includes(row.name));
  assert.deepEqual(await verifyFrozenRecoveryOrigin(read({
    [originRoute + '/attempts/2/jobs?per_page=100']: pages(retriedJobs),
    [originRoute + '/jobs?filter=all&per_page=100&page=1']: pages([...oldJobs(1), ...retriedJobs])
  }), readLog), origin);
  const rebuilt = oldJobs(2).map(row => row.name === 'build' ? { ...row, started_at: '2026-12-27T13:56:00Z' } : row);
  await assert.rejects(verifyFrozenRecoveryOrigin(read({
    [originRoute + '/attempts/2/jobs?per_page=100']: pages(rebuilt),
    [originRoute + '/jobs?filter=all&per_page=100&page=1']: pages([...oldJobs(1), ...rebuilt])
  }), readLog), /prerequisite was not reused/);
  const scope = { ...source, runId: dispatch.id, workflowCommit: controller };
  assert.deepEqual(await verifyFrozenRecoveryExecution(scope, read(), origin, readLog), dispatch);
  for (const [changes, expected] of [
    [{ [originRoute]: { ...original, run_attempt: 3 } }, /run changed/],
    [{ ['/actions/artifacts/' + artifact.id]: { ...artifact, digest: 'sha256:' + '0'.repeat(64) } }, /artifact changed/],
    [{ ['/git/ref/tags/' + source.tag]: { ref: 'refs/tags/' + source.tag, object: { type: 'tag', sha: '0'.repeat(40) } } }, /tag changed/],
    [{ [originRoute + '/attempts/2/jobs?per_page=100']: pages(oldJobs(2).filter(row => row.name !== 'npm')) }, /canonical evidence/]
  ]) await assert.rejects(verifyFrozenRecoveryOrigin(read(changes), readLog), expected);
  await assert.rejects(verifyFrozenRecoveryOrigin(read(), id => id === oldJobs(2)[3].id
    ? line('Verified Bridge inventory conflict v1 fixture') : readLog(id)), /conflicting GitHub Release/);
  for (const [changes, expected] of [
    [{ [dispatchRoute]: { ...dispatch, run_attempt: 2 } }, /retried/],
    [{ [listRoute]: runs(dispatch) }, /duplicated/],
    [{ [listRoute]: runs(dispatch, historical) }, /duplicated/],
    [{ [listRoute]: runs(dispatch, publishedNpm, historical, { ...dispatch, id: dispatch.id + 1 }) }, /duplicated/],
    [{ [listRoute]: runs(dispatch, publishedNpm, { ...historical, run_attempt: 2 }) }, /unwritten recovery attempt changed/],
    [{ [npmRoute + '/attempts/1']: { ...publishedNpm, run_attempt: 2 } }, /npm publication dispatch changed/],
    [{ [npmRoute + '/attempts/1/jobs?per_page=100']: pages(npmJobs.map(row => row.name === 'npm' ?
      { ...row, id: row.id + 1 } : row)) }, /npm publication job history changed/],
    [{ [failedRoute + '/attempts/1']: { ...historical, actor, triggering_actor: actor } }, /unwritten recovery attempt changed/],
    [{ [failedRoute + '/attempts/1/jobs?per_page=100']: pages(failedJobs.filter(row => row.name !== 'npm')) }, /job history changed/],
    [{ [failedRoute + '/attempts/1/jobs?per_page=100']: pages(failedJobs.map(row => row.name === 'release' ?
      { ...row, runner_id: 12, conclusion: 'success' } : row)) }, /job history changed/],
    [{ [failedRoute + '/jobs?filter=all&per_page=100&page=1']: pages([...failedJobs,
      { ...failedJobs[0], id: dispatch.id + 2, run_attempt: 2 }]) }, /complete jobs inventory/],
    [{ [failedRoute + '/jobs?filter=all&per_page=100&page=1']: pages([...failedJobs,
      { ...failedJobs[0], id: dispatch.id + 2, name: 'unexpected-job' }]) }, /complete jobs inventory/],
    [{ [dispatchRoute]: { ...dispatch, created_at: historical.created_at } }, /timing or identity disagrees/],
    [{ [failedRoute]: { ...historical, updated_at: '2026-12-27T17:31:00Z' } }, /result changed/],
    [{ [failedRoute + '/artifacts?per_page=100']: { total_count: 1, artifacts: [artifact] } }, /result changed/],
    [{ '/collaborators/fixture-maintainer/permission': { role_name: 'write', user: actor } }, /maintenance authority/],
    [{ '/git/ref/heads/main': { ref: 'refs/heads/main', object: { type: 'commit', sha: 'd'.repeat(40) } } }, /no longer the remote main/]
  ]) await assert.rejects(verifyFrozenRecoveryExecution(scope, read(changes), origin, readLog), expected);
  await assert.rejects(verifyFrozenRecoveryExecution({ ...scope, freezeDigest: '0'.repeat(64) }, read(), origin, readLog), /execution binding/);
  await assert.rejects(verifyFrozenRecoveryExecution(scope, read(), origin,
    id => id === 161239460126 ? line('Failed for another reason') : readLog(id)), /failure receipt changed/);
  await assert.rejects(verifyFrozenRecoveryExecution(scope, read(), origin,
    id => id === frozenNpmOrigin.jobId ? line('Verified Bridge npm entered write v1 ' + npmBinding.replace(source.freezeDigest, '0'.repeat(64))) :
      readLog(id)), /Original npm write receipt conflicts/);
  await assert.rejects(verifyFrozenRecoveryExecution(scope, read(), origin,
    id => id === 161254292607 ? line('Verified Bridge release entered create v1 ' + npmBinding) +
      line('Verified Bridge release no patch v1 ' + npmBinding) : readLog(id)), /earlier GitHub Release write remains unresolved/);
  const pastScope = { ...source, runId: historical.id, workflowCommit: historical.head_sha };
  await assert.rejects(verifyFrozenRecoveryExecution(pastScope, read(), origin, readLog), /duplicated, retried or unverified/);
  assert.deepEqual(await verifyFrozenRecoveryExecution(pastScope, read(), origin, readLog, false), historical);
  assert.deepEqual(await verifyFrozenRecoveryExecution(pastScope, read({ [listRoute]: runs(historical) }), origin, readLog, false), historical);
  const npmScope = { ...source, runId: publishedNpm.id, workflowCommit: publishedNpm.head_sha };
  await assert.rejects(verifyFrozenRecoveryExecution(npmScope, read({ [listRoute]: runs(historical) }),
    origin, readLog, false), /duplicated, retried or unverified/);

  await t.test('audit verifies the original artifact and the controller write separately', async () => {
    const completed = { ...dispatch, status: 'completed', conclusion: 'success' };
    const names = ['guard', 'regression-plan', 'regression-gate', 'build', 'release-inventory', 'npm', 'release', 'publication-gate'];
    const actual = names.map((name, index) => job(name, 510 + index, completed, 1, name === 'npm' ? 'skipped' : 'success',
      name === 'build' ? [passed('Verify original frozen artifact')] : []));
    const binding = [dispatch.id, 1, source.commit, source.tagObject, source.artifactId, source.freezeDigest].join(':');
    logs.set(actual.find(row => row.name === 'guard').id, line('Verified Bridge guarded release v1 ' +
      [dispatch.id, source.commit, source.tagObject, source.version].join(':')));
    logs.set(actual.find(row => row.name === 'release-inventory').id, line('Inventory verified'));
    const auditEnv = { GITHUB_REPOSITORY: push.repo, GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_run',
      RELEASE_RUN_ID: String(dispatch.id), EXPECTED_ATTEMPT: '1', EXPECTED_RELEASE_SHA: controller };
    const completedRoute = { [dispatchRoute]: completed, [listRoute]: runs(completed, publishedNpm, historical) };
    const currentJobsRoute = dispatchRoute + '/attempts/1/jobs?per_page=100';
    const check = await auditSource(auditEnv, read({ ...completedRoute, [currentJobsRoute]: pages(actual) }), readLog);
    assert.equal(check.workflowCommit, controller);
    assert.equal(check.commit, source.commit);
    assert.deepEqual(check.artifact, artifact);
    assert.deepEqual(check.npmOrigin, frozenNpmOrigin);
    assert.equal(auditWriteAttempt(check, source.tagObject, source.freezeDigest), undefined);
    await assert.rejects(auditSource(auditEnv, read({ ...completedRoute, [currentJobsRoute]: pages(actual.map(row =>
      row.name === 'npm' ? { ...row, conclusion: 'success', runner_id: 12 } : row)) }), readLog), /requires npm to be skipped/);
    const failed = { ...completed, conclusion: 'failure' };
    const partialJobs = actual.map(row => ['release', 'publication-gate'].includes(row.name) ? { ...row, conclusion: 'failure' } : row);
    const readPartial = read({ [dispatchRoute]: failed, [listRoute]: runs(failed, publishedNpm, historical),
      [dispatchRoute + '/attempts/1/jobs?per_page=100']: pages(partialJobs),
      [dispatchRoute + '/jobs?filter=all&per_page=100&page=1']: pages(partialJobs) });
    const partial = await auditSource(auditEnv, readPartial, readLog);
    assert.equal(partial.partial, true);
    const releaseJob = actual.find(row => row.name === 'release');
    logs.set(releaseJob.id, line('Verified Bridge release no write v1 ' + binding) + line('Verified Bridge release no patch v1 ' + binding));
    const checkPartial = () => inspectFrozenWrites(partial, { freezeDigest: source.freezeDigest }, '', readPartial, readLog,
      async () => ({ draftsVisible: false }), async () => 'match');
    const reconciled = await checkPartial();
    assert.equal(reconciled.action, 'reconcile');
    assert.equal(reconciled.registry, 'match');
    assert.deepEqual(reconciled.github, { state: 'public-absent' });
    assert.deepEqual(reconciled.writes, { npm: 'confirmed', create: 'unexecuted', publish: 'unexecuted' });
    logs.set(releaseJob.id, line('Verified Bridge release entered create v1 ' + binding) + line('Verified Bridge release no patch v1 ' + binding));
    assert.deepEqual((await checkPartial()).writes, { npm: 'confirmed', create: 'unknown', publish: 'unexecuted' });
    logs.set(releaseJob.id, line('Verified Bridge release inventory conflict v1 ' + binding));
    assert.deepEqual((await checkPartial()).writes, { npm: 'confirmed', create: 'unknown', publish: 'unknown' });
  });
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
  const recoveryReads = [];
  await assert.rejects(currentRegistry(release, frozen, async url => {
    recoveryReads.push(url);
    return Response.json({ ...pkg, dist: { ...pkg.dist, integrity: 'sha512-conflict' } });
  }), /Registry metadata does not match/);
  assert.deepEqual(recoveryReads, [metadata]);
  await assert.rejects(currentRegistry(release, frozen, async url => {
    assert.equal(url, metadata);
    return new Response(JSON.stringify(pkg).replace('"integrity":', '"integrity":"sha512-conflict","integrity":'));
  }), /metadata contains a duplicate field/);
  recoveryReads.length = 0;
  assert.equal(await currentRegistry(release, frozen, async url => {
    recoveryReads.push(url);
    return url === metadata ? Response.json(pkg) : new Response(frozen);
  }), 'match');
  assert.deepEqual(recoveryReads, [metadata, tarball]);
});

test('GitHub latest decision follows stable SemVer and refuses an unrelated latest record', t => {
  const latestCheck = workflow().match(/^ {12}node --input-type=module - "\$VERSION" "\$scratch" <<'NODE'\n([\s\S]+?)^ {10}NODE$/m)?.[1];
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
  const evidenceUrl = new URL('../scripts/release-evidence.mjs', import.meta.url).href;
  const verifier = 'import {appendFileSync, copyFileSync, existsSync, readFileSync} from "node:fs"; const confirm = process.argv[2] === "confirm"; ' +
    'import {inspectReleaseInventoryPage, observedReleasePages, verifyReleaseReplay} from ' + JSON.stringify(evidenceUrl) + '; ' +
    'if (process.argv[2] === "publication-history") process.exit(0); ' +
    'if (process.argv[2] === "release-inventory-page") { console.log(JSON.stringify(await inspectReleaseInventoryPage(readFileSync(process.argv[3]), Number(process.argv[4]), 42, JSON.parse(process.argv[5])))); process.exit(0); } ' +
    'if (process.argv[2] === "release-inventory") { console.log(JSON.stringify(observedReleasePages(readFileSync(process.argv[3], "utf8"), "v" + process.env.VERSION))); process.exit(0); } ' +
    'if (process.argv[2] === "release-replay") { try { await verifyReleaseReplay(process.argv[3], process.env, process.argv[4]); } catch (e) { console.error(e.message); process.exit(1); } process.exit(0); } ' +
    'if (process.argv[2] === "frozen-release") { appendFileSync("calls", "github-only\\n"); ' +
    'if (process.env.REGISTRY_FIXTURE === "frozen-blocked" || process.env.REGISTRY_FIXTURE === "frozen-changed" && readFileSync("calls", "utf8").includes("create\\n")) process.exit(1); process.exit(0); } ' +
    'const confirmRuns = process.argv[2] === "confirm-runs"; ' +
    'appendFileSync("calls", confirm ? "regression-confirm\\n" : confirmRuns ? "regression-runs\\n" : "regression\\n"); ' +
    'if (confirmRuns && existsSync("ci-changed")) process.exit(1); ' +
    'if (confirm && process.env.REGISTRY_FIXTURE === "draft-race") copyFileSync("changed-draft.json", "final-draft.json"); ' +
    'if (confirm && process.env.REGISTRY_FIXTURE === "newer-during-confirm") copyFileSync("newer-inventory.json", "final-inventory.json"); ' +
    'if (confirm && process.env.REGISTRY_FIXTURE === "precreate-conflict") copyFileSync("conflicting-inventory.json", "precreate-inventory.json"); ' +
    'if (confirm && process.env.REGISTRY_FIXTURE === "stale-gate") process.exit(1);\n';
  const assets = [tarball, 'SHA256SUMS', 'THIRD-PARTY-LICENSES.md'].map(name => ({
    name, state: 'uploaded', size: Buffer.byteLength(files[name]), digest: 'sha256:' + hash(files[name])
  }));
  const old = { id: 1, tag_name: 'v1.0.1', name: null, draft: false, prerelease: false };
  const draft = { ...old, id: 2, tag_name: tag, name: title, draft: true, html_url: draftUrl, body: notes,
    author: { login: 'github-actions[bot]' }, assets };
  const empty = [[old]];
  const inventory = entry => [[old], [entry]];
  const found = inventory(draft);
  const published = inventory({ ...draft, draft: false });
  const changedAsset = changes => inventory({ ...draft, assets: [{ ...assets[0], ...changes }, ...assets.slice(1)] });
  const script = String.raw`
    cd "$RUNNER_TEMP" || exit 1
    curl() {
      local out='' url=''
      while (($#)); do
        url=$1
        if [[ "$1" == --output ]]; then out=$2; shift; fi
        shift
      done
      [[ "$REGISTRY_FIXTURE" != unavailable ]] || return 22
      if [[ "$url" == https://raw.githubusercontent.com/*/scripts/release-evidence.mjs ]]; then cp frozen-verifier.mjs "$out"
      elif [[ "$url" == *.tgz ]]; then
        if [[ "$REGISTRY_FIXTURE" == draft-change-during-registry ]] && grep -qx draft-check calls; then
          cp changed-draft.json final-draft.json
        fi
        if [[ "$REGISTRY_FIXTURE" == oversized-tarball ]]; then echo 200; return 63; fi
        if [[ "$REGISTRY_FIXTURE" == wrong-bytes ]]; then printf changed > "$out"; else cp "$FIXTURE_TARBALL" "$out"; fi
        echo 200
      else
        if [[ -f registry-disappeared ]]; then echo 404; return 22; fi
        local hash
        hash=$(openssl dgst -sha512 -binary "$FIXTURE_TARBALL" | openssl base64 -A)
        if [[ "$REGISTRY_FIXTURE" == wrong-integrity ]]; then hash=conflict; fi
        if [[ "$REGISTRY_FIXTURE" == multiple-metadata ]]; then printf '{"dist":{"integrity":"conflict"}}\n' > "$out"; else : > "$out"; fi
        jq -cn --arg url "https://registry.npmjs.org/$BRIDGE_NPM_PACKAGE/-/codex-bridge-$VERSION.tgz" \
          --arg name "$BRIDGE_NPM_PACKAGE" --arg version "$VERSION" --arg integrity "sha512-$hash" \
          '{name:$name,version:$version,dist:{tarball:$url,integrity:$integrity}}' >> "$out"
        if [[ "$REGISTRY_FIXTURE" == duplicate-metadata ]]; then sed -i 's/"integrity":/"integrity":"conflict","integrity":/' "$out"; fi
        if [[ "$REGISTRY_FIXTURE" == object-duplicate-metadata ]]; then sed -i 's/"integrity":/"integrity":{"bad":1},"integrity":/' "$out"; fi
        if [[ "$REGISTRY_FIXTURE" == unrelated-duplicate-metadata ]]; then sed -i 's/"integrity":/"shasum":"a","shasum":"b","integrity":/' "$out"; fi
        if [[ "$REGISTRY_FIXTURE" == non-json-metadata ]]; then sed -i 's/"integrity":/"invalid":NaN,"integrity":/' "$out"; fi
        if [[ "$REGISTRY_FIXTURE" == metadata-redirect ]]; then echo 302; else echo 200; fi
      fi
    }
    git() {
      [[ "$*" == "ls-remote --exit-code https://github.com/$FIXTURE_REPO.git $FIXTURE_REF $FIXTURE_REF^{}" ]] || return 90
      echo refs >> calls
      [[ "$REGISTRY_FIXTURE" != tag-unavailable ]] || return 4
      if [[ -f moved-tag ]]; then printf '%s\t%s\n' "$TAG_OBJECT" "$FIXTURE_REF"; return 0; fi
      printf '%s\t%s\n%s\t%s^{}\n' "$TAG_OBJECT" "$FIXTURE_REF" "$COMMIT" "$FIXTURE_REF"
      if [[ -f failed-ref-query ]]; then return 128; fi
    }
    fixture_inventory_page() {
      local page=$1 records pages file stage link=''
      if [[ "$page" == 1 ]]; then
        if ! grep -qx initial calls; then
          stage=initial; file=initial.json
        elif [[ "$(grep -E '^(create|regression-confirm)$' calls | tail -n 1)" == create ]]; then
          stage=read
          file="inventory.$(( $(grep -c '^read$' calls) + 1 )).json"
        else
          stage=final-inventory
          if [[ "$REGISTRY_FIXTURE" == tag-moved-inventory ]]; then touch moved-tag; fi
          if [[ "$REGISTRY_FIXTURE" == tag-query-failed-inventory ]]; then touch failed-ref-query; fi
          if [[ "$REGISTRY_FIXTURE" == registry-disappeared ]]; then touch registry-disappeared; fi
          if [[ "$REGISTRY_FIXTURE" == ci-changed-inventory ]]; then touch ci-changed; fi
          if [[ "$INITIAL_EMPTY" == true ]] && ! grep -qx create calls; then
            file=precreate-inventory.json
          else
            file=final-inventory.json
          fi
        fi
        echo "$stage" >> calls
        printf '%s %s\n' "$stage" "$file" > inventory-scan
      else
        read -r stage file < inventory-scan
      fi
      if [[ "$stage" == initial && "$page" == 2 ]] && jq -e '.[0] | length == 100' initial.json >/dev/null; then
        echo next-page >> calls
        if [[ "$REGISTRY_FIXTURE" == short-linked-page || "$REGISTRY_FIXTURE" == remembered-last ]]; then
          file=short-inventory.json
          if [[ "$REGISTRY_FIXTURE" == short-linked-page ]]; then
            link='link: <https://api.github.com/repositories/42/releases?per_page=100&page=3>; rel="next"'
          fi
        else
          file=conflicting-inventory.json
        fi
        page=1
      elif [[ "$stage" == initial && "$page" == 2 && "$REGISTRY_FIXTURE" == linked-empty ]]; then
        echo next-page >> calls
        printf 'HTTP/2 200 OK\r\n\r\n[]\n'
        return 0
      elif [[ "$stage" == initial && "$page" == 3 && ( "$REGISTRY_FIXTURE" == short-linked-page || "$REGISTRY_FIXTURE" == remembered-last ) ]]; then
        echo third-page >> calls
        file=conflicting-inventory.json; page=1
      fi
      [[ -f "$file" ]] || { printf 'HTTP/2 503 Service Unavailable\r\n\r\n{}\n'; return 22; }
      pages=$(jq -ser 'select(length == 1) | .[0] | length' "$file") ||
        { printf 'HTTP/2 200 OK\r\n\r\nnull\n'; return 22; }
      records=$(jq -c --argjson i "$((page - 1))" '.[$i] // []' "$file") || return 22
      if ((page < pages)); then
        link="link: <https://api.github.com/repositories/42/releases?per_page=100&page=$((page + 1))>; rel=\"next\""
      fi
      if [[ "$stage" == initial && "$file" == initial.json && "$REGISTRY_FIXTURE" == remembered-last ]]; then
        link='link: <https://api.github.com/repositories/42/releases?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/42/releases?per_page=100&page=3>; rel="last"'
      elif [[ "$stage" == initial && "$file" == initial.json && "$REGISTRY_FIXTURE" == linked-empty ]]; then
        link='link: <https://api.github.com/repositories/42/releases?per_page=100&page=2>; rel="next"'
      fi
      printf 'HTTP/2 200 OK\r\n'
      if [[ -n "$link" ]]; then printf '%s\r\n' "$link"; fi
      printf '\r\n%s\n' "$records"
      if ((page == pages)) && [[ "$stage" == initial && "$REGISTRY_FIXTURE" == initial-transport-conflict ||
            "$stage" == final-inventory && ( "$REGISTRY_FIXTURE" == precreate-transport-conflict ||
            "$REGISTRY_FIXTURE" == final-transport-conflict ) ]]; then return 22; fi
      return 0
    }
    gh() {
      case "$*" in
        "api --method GET --include --header Cache-Control: no-cache repos/$FIXTURE_REPO/releases?per_page=100&page="*)
          fixture_inventory_page "$(printf '%s' "$*" | sed 's/.*page=//')" ;;
        "api --method GET --header Cache-Control: no-cache repos/$FIXTURE_REPO/releases/2")
          echo draft-check >> calls; cat final-draft.json ;;
        "api repos/$FIXTURE_REPO/releases/latest") echo latest >> calls; cat latest.json ;;
        "release create $FIXTURE_TAG --repo $FIXTURE_REPO --verify-tag --draft --title Codex Bridge $FIXTURE_TAG --notes-file release-notes.md $FIXTURE_TARBALL SHA256SUMS THIRD-PARTY-LICENSES.md")
          echo create >> calls; printf '%s\n' "$FIXTURE_DRAFT_URL" ;;
        "api --method GET --header Cache-Control: no-cache --jq @json repos/$FIXTURE_REPO/releases?per_page=100&page=2")
          echo next-page >> calls
          if [[ "$REGISTRY_FIXTURE" == short-linked-page ]]; then jq -c '.[]' short-inventory.json
          else jq -c '.[]' conflicting-inventory.json; fi ;;
        "api --method PATCH repos/$FIXTURE_REPO/releases/2 --field draft=false --raw-field tag_name=$FIXTURE_TAG --raw-field make_latest=$FIXTURE_LATEST")
          echo publish >> calls
          jq '.draft = false' final-draft.json ;;
        "api repos/$FIXTURE_REPO/actions/runs/55/attempts/$GITHUB_RUN_ATTEMPT/jobs?per_page=100&page=1")
          echo current-npm > current-npm-calls
          if [[ "$GITHUB_RUN_ATTEMPT" == 1 || "$RECEIPT" == skipped || "$RECEIPT" == reconciled || "$RECEIPT" == middle-npm-unknown ]]; then
            jq -n --arg sha "$COMMIT" --argjson attempt "$GITHUB_RUN_ATTEMPT" --arg state "$RECEIPT" '
              {total_count:1,jobs:[{name:"npm",id:62,run_id:55,run_attempt:$attempt,head_sha:$sha,status:"completed",
                conclusion:"success",steps:[
                  {name:"Verify frozen files and check npm publication",status:"completed",conclusion:"success"},
                  {name:"Publish through npm OIDC",status:"completed",
                    conclusion:(if $state == "reconciled" or $state == "middle-npm-unknown" then "skipped" else "success" end)}]}]}'
          else
            printf '{"total_count":0,"jobs":[]}\n'
          fi ;;
        "api repos/$FIXTURE_REPO/actions/jobs/62/logs")
          echo current-npm-receipt >> current-npm-calls
          if [[ "$REGISTRY_FIXTURE" == current-npm-receipt-missing || "$RECEIPT" == reconciled || "$RECEIPT" == middle-npm-unknown ]]; then
            printf '2026-01-01T00:00:00Z Registry check finished\n'
          else
            printf '2026-01-01T00:00:00Z Verified Bridge npm entered write v1 55:%s:%s:%s:57:%s\n' "$GITHUB_RUN_ATTEMPT" "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST"
          fi ;;
        "api repos/$FIXTURE_REPO/actions/runs/55/attempts/1/jobs?per_page=100")
          echo original >> calls
          if [[ "$RECEIPT" == missing ]]; then printf '{"total_count":0,"jobs":[]}' ; return 0; fi
          jq -n --arg sha "$COMMIT" --arg state "$RECEIPT" '
            [{name:"release",id:(if ($state | startswith("inherited")) then 54 else 56 end),run_id:55,run_attempt:1,head_sha:$sha,status:"completed",
            conclusion:(if ($state | startswith("inherited")) or $state == "npm-missing-empty" or $state == "middle-npm-unknown" then "skipped"
              elif $state == "public-lost" then "success" else "failure" end),
            steps:(if $state == "skipped" then [{name:"Publish GitHub Release from the frozen build",status:"completed",conclusion:"skipped"}] else [] end)}]
            + (if $state == "npm-missing" or $state == "npm-missing-empty" then [] else [{name:"npm",id:58,run_id:55,run_attempt:1,head_sha:$sha,
              status:"completed",conclusion:"success",steps:([{name:"Verify frozen files and check npm publication",status:"completed",conclusion:"success"}]
                + (if $state == "npm-step-missing" then [] else [{name:"Publish through npm OIDC",status:"completed",conclusion:"success"}] end))}
              | if $state == "skipped" then .conclusion = "skipped" | .steps = [] else . end] end)
            + (if $state == "inventory-job-conflict" then [{name:"release-inventory",id:60,run_id:55,run_attempt:1,head_sha:$sha,
              status:"completed",conclusion:"failure"}] else [] end)
            + (if $state == "original-guard-conflict" then [{name:"guard",id:61,run_id:55,run_attempt:1,head_sha:$sha,
              status:"completed",conclusion:"failure"}] else [] end)
            | {total_count:length,jobs:.}' ;;
        "api repos/$FIXTURE_REPO/actions/jobs/61/logs")
          echo guard-receipt >> calls
          printf '2026-01-01T00:00:00Z Verified Bridge guard publication conflict v1 55:1:%s:%s:%s\n' "$COMMIT" "$TAG_OBJECT" "$VERSION" ;;
        "api repos/$FIXTURE_REPO/actions/jobs/60/logs")
          echo inventory-receipt >> calls
          printf '2026-01-01T00:00:00Z Verified Bridge inventory conflict v1 55:1:%s:%s:57:%s:2\n' "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST" ;;
        "api repos/$FIXTURE_REPO/actions/runs/55/attempts/2/jobs?per_page=100")
          echo inherited >> calls
          if [[ "$RECEIPT" == middle-npm-unknown ]]; then
            jq -n --arg sha "$COMMIT" '
              {total_count:2,jobs:[
                {name:"npm",id:63,run_id:55,run_attempt:2,head_sha:$sha,status:"completed",conclusion:"failure",
                  steps:[{name:"Verify frozen files and check npm publication",status:"completed",conclusion:"success"},
                    {name:"Publish through npm OIDC",status:"completed",conclusion:"failure"}]},
                {name:"release",id:64,run_id:55,run_attempt:2,head_sha:$sha,status:"completed",conclusion:"skipped",steps:[]}
              ]}'
            return
          fi
          if [[ "$RECEIPT" == inherited ]]; then
            jq -n --arg sha "$COMMIT" '{total_count:2,jobs:[
              {name:"npm",id:65,run_id:55,run_attempt:2,head_sha:$sha,status:"completed",conclusion:"success",
                steps:[{name:"Verify frozen files and check npm publication",status:"completed",conclusion:"success"},
                  {name:"Publish through npm OIDC",status:"completed",conclusion:"skipped"}]},
              {name:"release",id:56,run_id:55,run_attempt:2,head_sha:$sha,status:"completed",conclusion:"failure",steps:[]}
            ]}'
            return
          fi
          if [[ "$RECEIPT" == gate-only ]]; then
            jq -n --arg sha "$COMMIT" '{total_count:1,jobs:[{name:"publication-gate",id:56,run_id:55,run_attempt:2,
              head_sha:$sha,status:"completed",conclusion:"failure",steps:[]}]}'
            return
          fi
          jq -n --arg sha "$COMMIT" --arg state "$RECEIPT" '{total_count:1,jobs:[{name:"release",
            id:(if $state == "skipped-patch" then 59 else 56 end),run_id:55,run_attempt:2,
            head_sha:$sha,status:"completed",conclusion:"failure",steps:(if $state == "skipped-patch" then
            [{name:"Publish GitHub Release from the frozen build",status:"completed",conclusion:"skipped"}] else [] end)}]}' ;;
        "api repos/$FIXTURE_REPO/actions/jobs/59/logs")
          echo skipped-patch-receipt >> calls
          printf '2026-01-01T00:00:00Z Verified Bridge release entered patch v1 55:2:%s:%s:57:%s\n' "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST" ;;
        "api repos/$FIXTURE_REPO/actions/jobs/63/logs")
          echo middle-npm-receipt >> calls
          printf '2026-01-01T00:00:00Z npm exited before the write boundary could be checked\n' ;;
        "api repos/$FIXTURE_REPO/actions/jobs/65/logs")
          echo reconciled-npm-receipt >> calls
          printf '2026-01-01T00:00:00Z Existing npm package matches the frozen artifact.\n' ;;
        "api repos/$FIXTURE_REPO/actions/jobs/58/logs")
          echo npm-receipt >> calls
          case "$RECEIPT" in
            npm-log-failure) return 22 ;;
            npm-receipt-missing) printf '2026-01-01T00:00:00Z Setup finished\n' ;;
            npm-conflict) printf '2026-01-01T00:00:00Z Verified Bridge npm entered write v1 55:1:%s:%s:999:%s\n' "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST" ;;
            npm-package-conflict) printf '2026-01-01T00:00:00Z Verified Bridge npm version conflict v1 55:1:%s:%s:57:%s\n' "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST" ;;
            npm-no-write) printf '2026-01-01T00:00:00Z Verified Bridge npm no write v1 55:1:%s:%s:57:%s\n' "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST" ;;
            *) printf '2026-01-01T00:00:00Z Verified Bridge npm entered write v1 55:1:%s:%s:57:%s\n' "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST" ;;
          esac ;;
        "api repos/$FIXTURE_REPO/actions/jobs/56/logs")
          echo receipt >> calls
          local receipt_attempt=1
          if [[ "$RECEIPT" == inherited* ]]; then receipt_attempt=2; fi
          case "$RECEIPT" in
            yes|patch-unknown|draft-conflict|inherited|inherited-unproved|reconciled|skipped-patch|release-tag-conflict|gate-only)
              printf '2026-01-01T00:00:00Z Verified Bridge release entered create v1 55:%s:%s:%s:57:%s\n' "$receipt_attempt" "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST"
              printf '2026-01-01T00:00:00Z Verified Bridge draft v1 55:%s:%s:%s:57:%s:2\n' "$receipt_attempt" "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST"
              if [[ "$RECEIPT" == release-tag-conflict ]]; then printf '2026-01-01T00:00:00Z Verified Bridge release tag conflict v1 55:1:%s:%s:57:%s\n' "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST"; fi
              if [[ "$RECEIPT" != patch-unknown ]]; then printf '2026-01-01T00:00:00Z Verified Bridge release no patch v1 55:%s:%s:%s:57:%s\n' "$receipt_attempt" "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST"; fi
              if [[ "$RECEIPT" == draft-conflict ]]; then printf '2026-01-01T00:00:00Z Verified Bridge release no write v1 55:1:%s:%s:57:%s\n' "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST"; fi ;;
            no-release-write|public-lost)
              if [[ "$RECEIPT" == public-lost ]]; then
                printf '2026-01-01T00:00:00Z Verified Bridge release observed public v1 55:1:%s:%s:57:%s:2\n' "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST"
              fi
              printf '2026-01-01T00:00:00Z Verified Bridge release no write v1 55:1:%s:%s:57:%s\n' "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST"
              printf '2026-01-01T00:00:00Z Verified Bridge release no patch v1 55:1:%s:%s:57:%s\n' "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST" ;;
            skipped) printf '2026-01-01T00:00:00Z Artifact download failed\n' ;;
            release-package-conflict|release-inventory-conflict|unverified-draft)
              local conflict_kind='npm conflict'
              if [[ "$RECEIPT" == release-inventory-conflict ]]; then conflict_kind='inventory conflict'; fi
              if [[ "$RECEIPT" == unverified-draft ]]; then
                printf '2026-01-01T00:00:00Z Verified Bridge release unverified draft v1 55:1:%s:%s:57:%s:2\n' "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST"
                printf '2026-01-01T00:00:00Z Verified Bridge release no write v1 55:1:%s:%s:57:%s\n' "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST"
                printf '2026-01-01T00:00:00Z Verified Bridge release no patch v1 55:1:%s:%s:57:%s\n' "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST"
                return 0
              fi
              for kind in "$conflict_kind" 'no write' 'no patch'; do
                printf '2026-01-01T00:00:00Z Verified Bridge release %s v1 55:1:%s:%s:57:%s\n' "$kind" "$COMMIT" "$TAG_OBJECT" "$FREEZE_DIGEST"
              done ;;
          esac ;;
        "api repos/$FIXTURE_REPO/releases/2") echo draft-check >> calls; cat final-draft.json ;;
        "api --method GET --header Cache-Control: no-cache --paginate --jq @json repos/$FIXTURE_REPO/releases?per_page=100")
          if ! grep -qx initial calls; then
            echo initial >> calls
            jq -c '.[]' initial.json
            if [[ "$REGISTRY_FIXTURE" == initial-transport-conflict ]]; then return 22; fi
          elif [[ "$(grep -E '^(create|regression-confirm)$' calls | tail -n 1)" == create ]]; then
            echo read >> calls
            local attempt
            attempt=$(grep -c '^read$' calls)
            [[ -f "inventory.$attempt.json" ]] || { printf '[]\n'; return 22; }
            jq -sce 'select(length == 1) | .[0][]' "inventory.$attempt.json"
          else
            echo final-inventory >> calls
            if [[ "$REGISTRY_FIXTURE" == tag-moved-inventory ]]; then touch moved-tag; fi
            if [[ "$REGISTRY_FIXTURE" == tag-query-failed-inventory ]]; then touch failed-ref-query; fi
            if [[ "$REGISTRY_FIXTURE" == registry-disappeared ]]; then touch registry-disappeared; fi
            if [[ "$REGISTRY_FIXTURE" == ci-changed-inventory ]]; then touch ci-changed; fi
            if [[ "$INITIAL_EMPTY" == true ]] && ! grep -qx create calls; then
              jq -c '.[]' precreate-inventory.json
            else
              jq -c '.[]' final-inventory.json
            fi
            if [[ "$REGISTRY_FIXTURE" == precreate-transport-conflict || "$REGISTRY_FIXTURE" == final-transport-conflict ]]; then return 22; fi
          fi ;;
        *) echo unexpected >> calls; return 91 ;;
      esac
    }
    node() {
      if [[ "$#" -ge 2 && "$2" == job-log ]]; then
        gh "api" "repos/$FIXTURE_REPO/actions/jobs/$4/logs" > "$3"
      else
        command node "$@"
      fi
    }
    sleep() { echo "sleep $*" >> calls; }
  ` + body;
  const retry = ['read', 'sleep 2'];
  const verifyDraft = ['regression-confirm', 'final-inventory', 'latest', 'draft-check'];
  const writeTarget = ['regression-runs', 'refs'];
  const publish = ['read', ...verifyDraft, ...writeTarget, 'draft-check', 'publish'];
  const newer = { ...old, id: 3, tag_name: 'v1.0.10' };
  for (const [label, replies, actions, error, initial = empty, latest = 'true', receipt, registryFixture = 'match'] of [
    ['zero to one', [empty, found], [...retry, ...publish]],
    ['GitHub-only recovery rechecks the proven npm source at both writes', [found],
      ['read', ...verifyDraft, 'github-only', ...writeTarget, 'draft-check', 'publish'],
      undefined, empty, 'true', undefined, 'frozen-match'],
    ['GitHub-only recovery stops before creation with unverified history', [], ['regression', 'regression-confirm', 'github-only'],
      /Verified Bridge release no write v1/, empty, 'true', undefined, 'frozen-blocked'],
    ['GitHub-only recovery stops before PATCH if the original evidence changes', [found],
      ['read', ...verifyDraft, 'github-only'], /Verified Bridge release no patch v1/, empty, 'true', undefined, 'frozen-changed'],
    ['the frozen dispatch cannot adopt an existing public Release', [], [], /Verified Bridge release inventory conflict/,
      published, 'true', undefined, 'frozen-public-conflict'],
    ['visible immediately with a newer stable release', [found], publish, undefined, [[old], [newer]], 'false'],
    ['still missing after five reads', Array(5).fill(empty), [...retry, ...retry, ...retry, ...retry, 'read'], /five inventory checks/],
    ['duplicate tag or title', [empty, [[draft], [{ ...draft, id: 3, tag_name: 'v1.0.0' }]]], [...retry, 'read'], /Verified Bridge release inventory conflict/],
    ['API failure even with valid stdout', [null], ['read'], undefined],
    ['invalid JSON', ['[broken'], ['read'], /parse error/],
    ['multiple JSON documents returned as a corrupt page', ['[[]]\n[[]]'], ['read'], /GitHub Release inventory is incomplete/],
    ['invalid page shape', [[{ releases: [] }]], ['read'], /GitHub Release inventory is incomplete/],
    ['invalid release record', [[[{}]]], ['read'], /GitHub Release inventory is incomplete/],
    ['different draft URL', [inventory({ ...draft, html_url: draftUrl + '-different' })], ['read'], /Verified Bridge release inventory conflict/],
    ['release stopped being a draft', [published], ['read']],
    ['changed notes', [inventory({ ...draft, body: 'Changed notes' })], ['read']],
    ['wrong asset size', [changedAsset({ size: 0 })], ['read']],
    ['wrong asset digest', [changedAsset({ digest: 'sha256:' + '0'.repeat(64) })], ['read']],
    ['preexisting draft has no prior attempt on a first run', [], [], /no unique receipt/, found],
    ['early tag read failure proves no GitHub write', [], [], /Verified Bridge release no write v1/, empty, 'true', undefined, 'tag-unavailable'],
    ['matching preexisting draft can continue from its original receipt', [], ['original', 'npm-receipt', 'receipt', 'regression', ...verifyDraft, ...writeTarget, 'draft-check', 'publish'], undefined, found, 'true', 'yes'],
    ['matching draft can inherit an earlier successful npm job', [],
      ['original', 'inherited', 'npm-receipt', 'reconciled-npm-receipt', 'receipt', 'regression', ...verifyDraft, ...writeTarget, 'draft-check', 'publish'],
      undefined, found, 'true', 'inherited'],
    ['a prior release job without npm scope cannot establish a safe middle attempt', [],
      ['original', 'inherited', 'npm-receipt', 'receipt'], /Earlier npm write remains unresolved/,
      found, 'true', 'inherited-unproved'],
    ['gate-only listings do not establish a retry scope', [], ['original', 'inherited', 'npm-receipt', 'receipt'], /Missing original Release job evidence/, found, 'true', 'gate-only'],
    ['a newer release published during final confirmation remains latest', [], ['original', 'npm-receipt', 'receipt', 'regression', ...verifyDraft, ...writeTarget, 'draft-check', 'publish'], undefined, found, 'false', 'yes', 'newer-during-confirm'],
    ['matching preexisting draft without receipt fails closed', [], ['original', 'npm-receipt', 'receipt'], /publish request remains unresolved/, found, 'true', 'no'],
    ['confirmed draft cannot repeat an unknown PATCH', [], ['original', 'npm-receipt', 'receipt'], /publish request remains unresolved/, found, 'true', 'patch-unknown'],
    ['incompatible draft and no-write receipts block publication', [], ['original', 'npm-receipt', 'receipt'], /receipts conflict/, found, 'true', 'draft-conflict'],
    ['a later skipped step cannot hide an unknown PATCH on the draft', [], ['original', 'inherited', 'npm-receipt', 'receipt', 'skipped-patch-receipt'],
      /contradicts its receipt/, found, 'true', 'skipped-patch'],
    ['missing Release job does not prove it was skipped', [], ['original'], /Missing original Release job evidence/, found, 'true', 'missing'],
    ['conflicting earlier npm receipt blocks draft publication', [], ['original', 'npm-receipt', 'receipt'],
      /Original npm write receipt conflicts/, found, 'true', 'npm-conflict'],
    ['earlier npm package conflict blocks draft creation even after a matching Registry read', [], ['original', 'npm-receipt', 'receipt'],
      /observed a conflicting version/, empty, 'true', 'npm-package-conflict'],
    ['earlier npm package conflict blocks PATCH even after a matching Registry read', [], ['original', 'npm-receipt', 'receipt'],
      /observed a conflicting version/, found, 'true', 'npm-package-conflict'],
    ['earlier Release Registry conflict blocks creation after a matching Registry read', [], ['original', 'npm-receipt', 'receipt'],
      /observed a conflicting npm package/, empty, 'true', 'release-package-conflict'],
    ['earlier Release Registry conflict blocks PATCH after a matching Registry read', [], ['original', 'npm-receipt', 'receipt'],
      /observed a conflicting npm package/, found, 'true', 'release-package-conflict'],
    ['earlier Release tag conflict blocks PATCH even after the reference was restored', [], ['original', 'npm-receipt', 'receipt'],
      /observed a conflicting tag/, found, 'true', 'release-tag-conflict'],
    ['a known Release conflict remains blocked even when a later inventory is empty', [], ['original', 'npm-receipt', 'receipt'],
      /observed a conflicting GitHub Release/, empty, 'true', 'release-inventory-conflict'],
    ['a known public Release cannot be recreated when a later inventory is empty', [], ['original', 'npm-receipt', 'receipt'],
      /Earlier observed public Release requires reconciliation/, empty, 'true', 'public-lost'],
    ['an inventory job conflict blocks creation when the conflicting draft is no longer listed', [], ['original', 'inventory-receipt', 'npm-receipt', 'receipt'],
      /observed a conflicting GitHub Release/, empty, 'true', 'inventory-job-conflict'],
    ['an original guard conflict blocks creation when the conflict is no longer visible', [], ['original', 'guard-receipt', 'npm-receipt', 'receipt'],
      /publication guard is unverified or observed a conflict/, empty, 'true', 'original-guard-conflict'],
    ['an unresolved earlier draft cannot be replaced after an empty inventory', [], ['original', 'npm-receipt', 'receipt'],
      /draft has unverified provenance/, empty, 'true', 'unverified-draft'],
    ['earlier npm log request failure blocks draft publication', [], ['original', 'npm-receipt', 'receipt'],
      /Original npm job log could not be verified/, found, 'true', 'npm-log-failure'],
    ['earlier successful npm write without its receipt blocks draft publication', [], ['original', 'npm-receipt', 'receipt'],
      /Successful original npm write lacks its receipt/, found, 'true', 'npm-receipt-missing'],
    ['earlier successful npm job without its write step blocks draft publication', [], ['original', 'npm-receipt', 'receipt'],
      /lacks consistent verification and publication steps/, found, 'true', 'npm-step-missing'],
    ['missing earlier npm job blocks draft publication', [], ['original', 'receipt'], /Missing successful original npm job/, found, 'true', 'npm-missing'],
    ['inherited npm success without an original job cannot create a draft', [], ['original'],
      /Matching npm bytes have no confirmed original write/, empty, 'true', 'npm-missing-empty'],
    ['current npm success still requires the current write receipt', [], [],
      /Successful original npm write lacks its receipt/, empty, 'true', undefined, 'current-npm-receipt-missing'],
    ['current npm reconciliation retains the confirmed original npm receipt', [],
      ['original', 'npm-receipt', 'receipt', 'regression', ...verifyDraft, ...writeTarget, 'draft-check', 'publish'],
      undefined, found, 'true', 'reconciled'],
    ['current npm reconciliation does not erase a prior uncertain write', [],
      ['original', 'inherited', 'npm-receipt', 'middle-npm-receipt'],
      /Earlier npm write remains unresolved/, empty, 'true', 'middle-npm-unknown'],
    ['no-write receipt contradicts a successful npm write step', [], ['original', 'npm-receipt', 'receipt'], /Original npm write receipt conflicts/, found, 'true', 'npm-no-write'],
    ['empty inventory cannot repeat an unresolved draft write', [], ['original', 'npm-receipt', 'receipt'], /earlier GitHub Release write remains unresolved/, empty, 'true', 'no'],
    ['explicitly skipped release write can be resumed', [found], publish, undefined, empty, 'true', 'skipped'],
    ['resume draft checks Registry availability before modifying GitHub', [], [], undefined, found, 'true', 'yes', 'unavailable'],
    ['resume draft checks Registry bytes before modifying GitHub', [], [], /Verified Bridge release npm conflict v1/, found, 'true', 'yes', 'wrong-bytes'],
    ['resume draft records a Registry integrity conflict', [], [], /Verified Bridge release npm conflict v1/, found, 'true', 'yes', 'wrong-integrity'],
    ['one matching object cannot hide earlier conflicting Registry metadata before PATCH', [], [], /Verified Bridge release npm conflict v1/, found, 'true', 'yes', 'multiple-metadata'],
    ['one matching object cannot hide earlier conflicting Registry metadata before draft creation', [], [], /Verified Bridge release npm conflict v1/, empty, 'true', 'yes', 'multiple-metadata'],
    ['duplicate metadata fields block PATCH', [], [], /Verified Bridge release npm conflict v1/, found, 'true', 'yes', 'duplicate-metadata'],
    ['an object-valued duplicate metadata field blocks PATCH', [], [], /Verified Bridge release npm conflict v1/, found, 'true', 'yes', 'object-duplicate-metadata'],
    ['a repeated ancillary npm metadata field also blocks PATCH', [], [], /Verified Bridge release npm conflict v1/, found, 'true', 'yes', 'unrelated-duplicate-metadata'],
    ['bare NaN in Registry metadata blocks PATCH', [], [], /Verified Bridge release npm conflict v1/, found, 'true', 'yes', 'non-json-metadata'],
    ['a redirect with otherwise matching metadata blocks draft publication', [], [], undefined, found, 'true', 'yes', 'metadata-redirect'],
    ['resume draft records a package beyond the actual transport size limit', [], [], /Verified Bridge release npm conflict v1/, found, 'true', 'yes', 'oversized-tarball'],
    ['resume draft refuses changes to gated regression evidence', [], ['original', 'npm-receipt', 'receipt', 'regression', 'regression-confirm'], undefined, found, 'true', 'yes', 'stale-gate'],
    ['draft changed before PATCH', [], ['original', 'npm-receipt', 'receipt', 'regression', ...verifyDraft], undefined, found, 'true', 'yes', 'changed-before-patch'],
    ['an asset lost during final regression confirmation blocks PATCH', [], ['original', 'npm-receipt', 'receipt', 'regression', ...verifyDraft], undefined, found, 'true', 'yes', 'draft-race'],
    ['tag moved while reading the release inventory blocks PATCH', [], ['original', 'npm-receipt', 'receipt', 'regression', ...verifyDraft, ...writeTarget], /Verified Bridge release tag conflict v1/, found, 'true', 'yes', 'tag-moved-inventory'],
    ['tag moved while reading the release inventory blocks creation', [], ['regression', 'regression-confirm', 'final-inventory', ...writeTarget], undefined, empty, 'true', undefined, 'tag-moved-inventory'],
    ['matching tag output with a failed command blocks PATCH', [], ['original', 'npm-receipt', 'receipt', 'regression', ...verifyDraft, ...writeTarget], undefined, found, 'true', 'yes', 'tag-query-failed-inventory'],
    ['matching tag output with a failed command blocks creation', [], ['regression', 'regression-confirm', 'final-inventory', ...writeTarget], undefined, empty, 'true', undefined, 'tag-query-failed-inventory'],
    ['CI changed while reading the release inventory blocks PATCH', [], ['original', 'npm-receipt', 'receipt', 'regression', ...verifyDraft, 'regression-runs'], undefined, found, 'true', 'yes', 'ci-changed-inventory'],
    ['CI changed while reading the release inventory blocks creation', [], ['regression', 'regression-confirm', 'final-inventory', 'regression-runs'], undefined, empty, 'true', undefined, 'ci-changed-inventory'],
    ['another draft appeared before PATCH', [], ['original', 'npm-receipt', 'receipt', 'regression', 'regression-confirm', 'final-inventory'],
      undefined, found, 'true', 'yes', 'late-conflict'],
    ['an incomplete final inventory draft cannot be replaced by a matching detail before PATCH', [],
      ['original', 'npm-receipt', 'receipt', 'regression', 'regression-confirm', 'final-inventory'],
      /Verified Bridge release inventory conflict v1/, found, 'true', 'yes', 'inconsistent-inventory'],
    ['another draft appeared during confirmation before creation', [], ['regression', 'regression-confirm', 'final-inventory'],
      /conflicting release appeared/, empty, 'true', undefined, 'precreate-conflict'],
    ['an observed draft conflict survives a later page transport failure', [], ['regression', 'regression-confirm', 'final-inventory'],
      /Verified Bridge release inventory conflict v1/, empty, 'true', undefined, 'precreate-transport-conflict'],
    ['initial conflict survives a later page transport failure', [], [],
      /Verified Bridge release inventory conflict v1/, inventory({ ...draft, body: 'conflict' }), 'true', undefined, 'initial-transport-conflict'],
    ['a full initial page without a next link requires an explicit second read', [], ['next-page'],
      /Verified Bridge release inventory conflict v1/, [Array.from({ length: 100 }, (_, index) => ({ ...old, id: 10 + index }))]],
    ['a short fallback page with a next link requires a third read', [], ['next-page', 'third-page'],
      /Verified Bridge release inventory conflict v1/, [Array.from({ length: 100 }, (_, index) => ({ ...old, id: 10 + index }))],
      'true', undefined, 'short-linked-page'],
    ['an earlier last-page link survives a short later page without Link', [], ['next-page', 'third-page'],
      /Verified Bridge release inventory conflict v1/, [Array.from({ length: 100 }, (_, index) => ({ ...old, id: 10 + index }))],
      'true', undefined, 'remembered-last'],
    ['an empty explicitly linked page cannot prove absence', [], ['next-page'],
      /GitHub Release inventory is incomplete/, empty, 'true', undefined, 'linked-empty'],
    ['an attachment lost during the last Registry download blocks PATCH', [],
      ['original', 'npm-receipt', 'receipt', 'regression', ...verifyDraft, ...writeTarget, 'draft-check'],
      /Verified Bridge release inventory conflict v1/, found, 'true', 'yes', 'draft-change-during-registry'],
    ['Registry disappears before draft creation', [], ['original', 'npm-receipt', 'receipt', 'regression', 'regression-confirm', 'final-inventory'],
      /Verified Bridge release npm conflict v1/, empty, 'true', 'no-release-write', 'registry-disappeared'],
    ['Registry disappears before draft publication', [], ['original', 'npm-receipt', 'receipt', 'regression', ...verifyDraft],
      /Verified Bridge release npm conflict v1/, found, 'true', 'yes', 'registry-disappeared'],
    ['initial conflict survives an unrelated overlapping row', [], [],
      /Verified Bridge release inventory conflict v1/, [[old], [old, { ...draft, body: 'conflict' }]]],
    ['final conflict survives a later page transport failure', [],
      ['original', 'npm-receipt', 'receipt', 'regression', 'regression-confirm', 'final-inventory'],
      /Verified Bridge release inventory conflict v1/, found, 'true', 'yes', 'final-transport-conflict'],
    ['incomplete inventory alone cannot establish absence', [], [],
      /GitHub Release inventory is incomplete/, empty, 'true', undefined, 'initial-transport-conflict'],
    ['preexisting draft from another author fails closed', [], [], undefined, inventory({ ...draft, author: { login: 'other' } })],
    ['preexisting draft with CRLF notes fails closed', [], [], undefined, inventory({ ...draft, body: notes.replaceAll('\n', '\r\n') })],
    ['preexisting draft with a different final newline fails closed', [], [], undefined, inventory({ ...draft, body: notes.trimEnd() })],
    ['preexisting draft with incomplete uploads fails closed', [], [], undefined, inventory({ ...draft, assets: assets.slice(1) })],
    ['matching published release is recorded for future reconciliation without a write', [], [],
      /Verified Bridge release observed public v1 55:1:[^\n]+:2\nExisting GitHub Release matches/, published],
    ['the same public row across pages records its identity and fails only the incomplete inventory', [], [],
      /Verified Bridge release observed public v1 55:1:[^\n]+:2\nGitHub Release inventory is incomplete/,
      [...published, [published[1][0]]]],
    ['a changed duplicate public row retains both observations and records a conflict', [], [],
      /Verified Bridge release inventory conflict v1/, [...published, [{ ...published[1][0], body: 'changed' }]]],
    ['the original public ID moved to another version in a later page', [], [],
      /Verified Bridge release inventory conflict v1/,
      [...published, [{ ...published[1][0], tag_name: 'v1.0.1', name: 'Codex Bridge v1.0.1' }]]]
  ]) {
    await t.test(label, subtest => {
      const dir = mkdtempSync(path.join(tmpdir(), 'bridge-github-release-'));
      subtest.after(() => rmSync(dir, { recursive: true, force: true }));
      for (const [name, data] of Object.entries({ ...files, 'verified.sha256': manifest, 'frozen-verifier.mjs': verifier,
        'final-draft.json': JSON.stringify(registryFixture === 'changed-before-patch' ? { ...draft, assets: assets.slice(1) } : draft),
        'changed-draft.json': JSON.stringify({ ...draft, assets: assets.slice(1) }),
        'final-inventory.json': JSON.stringify(registryFixture === 'late-conflict' ? [[old, draft, { ...draft, id: 3 }]] :
          ['inconsistent-inventory', 'final-transport-conflict'].includes(registryFixture) ? inventory({ ...draft, assets: assets.slice(1) }) :
            [...found, ...initial.flat().filter(entry => entry.id !== old.id && entry.id !== draft.id).map(entry => [entry])]),
        'newer-inventory.json': JSON.stringify([...found, [newer]]),
        'precreate-inventory.json': JSON.stringify(registryFixture === 'precreate-transport-conflict' ? found : empty),
        'conflicting-inventory.json': JSON.stringify([[old, { ...draft, id: 3, tag_name: 'v1.0.3' }]]),
        'short-inventory.json': JSON.stringify([Array.from({ length: 99 }, (_, index) => ({ ...old, id: index + 200 }))]),
        'initial.json': JSON.stringify(initial), 'latest.json': JSON.stringify(old) })) {
        writeFileSync(path.join(dir, name), data);
      }
      replies.forEach((reply, index) => {
        if (reply !== null) writeFileSync(path.join(dir, 'inventory.' + (index + 1) + '.json'),
          typeof reply === 'string' ? reply : JSON.stringify(reply));
      });
      const result = runBash(script, { RUNNER_TEMP: dir, VERSION: release, COMMIT: push.after,
        TAG_OBJECT: 'b'.repeat(40), FREEZE_DIGEST: hash(manifest), FIXTURE_REPO: repo, FIXTURE_REF: push.ref,
        FIXTURE_TAG: tag, FIXTURE_TARBALL: tarball, FIXTURE_DRAFT_URL: draftUrl, FIXTURE_LATEST: latest,
        GITHUB_RUN_ID: '55', GITHUB_RUN_ATTEMPT: ['inherited', 'inherited-unproved', 'skipped-patch', 'gate-only', 'middle-npm-unknown'].includes(receipt)
          ? '3' : receipt ? '2' : '1',
        GITHUB_SHA: push.after, ARTIFACT_ID: '57', GITHUB_REPOSITORY_ID: '42',
        REGRESSION_SNAPSHOT: JSON.stringify({ runId: '55', ref: push.ref, commit: push.after, main: [[100, 2, 'completed', 'success']] }),
        EVIDENCE_SCRIPT_SHA256: hash(verifier),
        BRIDGE_NPM_PACKAGE: scopedName, BRIDGE_NPM_UNIQUE_FIELDS: registryFields(), REGISTRY_FIXTURE: registryFixture,
        INITIAL_EMPTY: String(!initial.flat().some(entry => entry.tag_name === tag)),
        FROZEN_RECOVERY: String(registryFixture.startsWith('frozen-')),
        RECEIPT: receipt ?? '' });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      const before = ['unavailable', 'wrong-bytes', 'wrong-integrity', 'multiple-metadata', 'duplicate-metadata', 'object-duplicate-metadata', 'unrelated-duplicate-metadata', 'non-json-metadata', 'metadata-redirect',
        'oversized-tarball', 'tag-unavailable'].includes(registryFixture) ? ['refs'] :
        replies.length ? ['refs', 'initial', ...(receipt === 'skipped' ? ['original', 'receipt'] : []), 'regression', 'regression-confirm',
          'final-inventory', ...writeTarget, 'create'] :
          ['refs', 'initial'];
      if (replies.length && registryFixture.startsWith('frozen-')) before.splice(before.indexOf('final-inventory'), 0, 'github-only');
      assert.deepEqual(readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n'), [...before, ...actions], result.stderr);
      if (registryFixture.startsWith('frozen-')) {
        assert.equal(existsSync(path.join(dir, 'current-npm-calls')), false);
      } else if (actions.includes('publish') || receipt === 'npm-missing-empty' || registryFixture === 'current-npm-receipt-missing') {
        assert.deepEqual(readFileSync(path.join(dir, 'current-npm-calls'), 'utf8').trim().split('\n'),
          ['current-npm', ...(!receipt || receipt === 'skipped' || receipt === 'reconciled' ? ['current-npm-receipt'] : [])]);
      }
      assert.equal(result.status === 0, actions.includes('publish') || initial === published && registryFixture !== 'frozen-public-conflict',
        result.stderr);
      if (error) assert.match(result.stderr + result.stdout, error);
      if (label.startsWith('the same public row')) assert.doesNotMatch(result.stdout, /Verified Bridge release inventory conflict v1/);
    });
  }
});

test('actual npm workflow gate only reaches the publish stub with fresh, scoped inventory proof', {
  skip: process.platform !== 'linux' && 'The npm job runs on Ubuntu with GNU tools and jq'
}, async t => {
  const gate = workflowJob('npm').match(/^ {10}registry_receipt\(\) \{[\s\S]+?(?=^      - name: Publish through npm OIDC)/m)?.[0];
  const upload = workflowJob('npm').split('      - name: Publish through npm OIDC\n')[1]?.split('        run: |\n')[1];
  assert(gate && upload, 'Missing shell proof check or npm command');
  const dir = mkdtempSync(path.join(tmpdir(), 'bridge-npm-reconcile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const frozen = Buffer.from('frozen release');
  const verifier = 'import {existsSync, writeFileSync} from "node:fs"; ' +
    'if (!process.env.BRIDGE_REGRESSION_TOKEN) process.exit(2); ' +
    'if (process.argv[2] === "frozen-origin") { writeFileSync("frozen-origin", "checked"); if (process.env.PROOF_FIXTURE === "frozen-conflict") process.exit(1); } ' +
    'if (process.argv[2] === "confirm" && process.env.PROOF_FIXTURE === "tag-moved-at-confirm") writeFileSync("tag-moved", ""); ' +
    'if (process.argv[2] === "confirm-runs" && process.env.PROOF_FIXTURE === "stale-after-final-registry" && existsSync("final-registry")) process.exit(1); ' +
    'if (process.env.PROOF_FIXTURE === "stale-gate" || (process.env.PROOF_FIXTURE === "stale-after-registry" && existsSync("final-query"))) process.exit(1);\n';
  const tarball = path.join(dir, 'devcodex-codex-bridge-' + release + '.tgz');
  writeFileSync(tarball, frozen);
  writeFileSync(path.join(dir, 'verifier.mjs'), verifier);
  const output = path.join(dir, 'output');
  const stub = String.raw`
    set -euo pipefail
    cd "$RUNNER_TEMP"
    : > "$GITHUB_OUTPUT"
    rm -f final-query final-registry tag-moved frozen-origin
    registry=https://registry.npmjs.org
    ref="refs/tags/v$VERSION"
    sha256sum() {
      if [[ "$*" == '--check --strict' ]]; then
        local line
        IFS= read -r line
        if [[ "$line" == *'  verified.sha256' ]]; then return 0; fi
        { printf '%s\n' "$line"; cat; } | command sha256sum "$@"
        return
      fi
      if [[ "$*" == '--check --strict verified.sha256' ]]; then
        [[ "$PROOF_FIXTURE" != manifest-io ]]
        return
      fi
      command sha256sum "$@"
    }
    npm() {
      if [[ "$1" == --version ]]; then echo 11.6.0
      else
        [[ ! -v BRIDGE_REGRESSION_TOKEN ]] || return 89
        [[ "$FROZEN_RECOVERY" == false || -f frozen-origin ]] || return 90
        printf '%s %s\n' "$1" "$2"
      fi
    }
    git() {
      local ref="refs/tags/v$VERSION"
      [[ "$*" == "ls-remote --exit-code https://github.com/devcodex-labs/codex-bridge.git $ref $ref^{}" ]] || return 11
      if [[ "$PROOF_FIXTURE" == tag-transport ]]; then return 128; fi
      if [[ "$PROOF_FIXTURE" == tag-absent ]]; then return 2; fi
      if [[ "$PROOF_FIXTURE" == changed-tag || -f tag-moved ]]; then
        printf '%s\t%s\n%s\t%s^{}\n' "$TAG_OBJECT" "$ref" "$TAG_OBJECT" "$ref"
      else
        printf '%s\t%s\n%s\t%s^{}\n' "$TAG_OBJECT" "$ref" "$COMMIT" "$ref"
      fi
    }
    curl() {
      local out='' url=''
      while (($#)); do
        url=$1
        if [[ "$1" == --output ]]; then out=$2; shift; fi
        shift
      done
      case "$url" in
        */1.0.1)
          if [[ "$PROOF_FIXTURE" == bootstrap-503 ]]; then return 22; fi
          jq -cn --arg package "$BRIDGE_NPM_PACKAGE" '{name:$package,version:"1.0.1"}' ;;
        */dist-tags)
          if [[ "$PROOF_FIXTURE" == interrupted-dist-tags ]]; then
            jq -cn --arg latest "$VERSION" '{latest:$latest}' > "$out"; echo 200; return 18
          fi
          if [[ "$PROOF_FIXTURE" == duplicate-dist-tags ]]; then
            printf '{"latest":{"untrusted":true},"latest":"%s"}\n' "$NPM_LATEST" > "$out"
          else jq -cn --arg latest "$NPM_LATEST" '{latest:$latest}' > "$out"; fi
          if [[ "$PROOF_FIXTURE" == redirected-dist-tags ]]; then echo 302; else echo 200; fi ;;
        https://raw.githubusercontent.com/*/scripts/release-evidence.mjs) cp verifier.mjs "$out" ;;
        *.tgz)
          if [[ "$PROOF_FIXTURE" == oversized-tarball ]]; then echo 200; return 63; fi
          printf '%s' "$DOWNLOADED" > "$out"; echo 200 ;;
        *)
          if [[ "$out" == /dev/null ]]; then
            if [[ -f final-query ]]; then touch final-registry; fi
            touch final-query
            if [[ "$PROOF_FIXTURE" == interrupted-200 ]]; then echo 200; return 18; fi
          fi
          if [[ "$REGISTRY_STATUS" == 200 && "$out" != /dev/null ]]; then printf '%s' "$METADATA" > "$out"; fi
          echo "$REGISTRY_STATUS" ;;
      esac
    }
  `;
  const script = stub + gate.replace(/^ {10}/gm, '') + '\nif grep -qx "publish=true" "$GITHUB_OUTPUT"; then\n' +
    upload.replace(/^ {10}/gm, '') + '\nfi\n';
  const scope = {
    GITHUB_REPOSITORY: push.repo, GITHUB_REF: push.ref, GITHUB_EVENT_NAME: 'push', RECOVERY: 'false',
    GITHUB_RUN_ID: '87364', GITHUB_RUN_ATTEMPT: '4',
    GITHUB_SHA: push.after, EVIDENCE_SCRIPT_SHA256: createHash('sha256').update(verifier).digest('hex'),
    ARTIFACT_ID: '57',
    COMMIT: 'a'.repeat(40), TAG_OBJECT: 'b'.repeat(40), VERSION: release, FREEZE_DIGEST: 'c'.repeat(64),
    NPM_ATTEMPTED: 'false', NPM_CONFIRMED: 'false', BRIDGE_NPM_PACKAGE: scopedName, BRIDGE_NPM_UNIQUE_FIELDS: registryFields(),
    RUNNER_TEMP: dir, GITHUB_OUTPUT: output, BRIDGE_REGRESSION_TOKEN: 'fixture-read-only',
    REGISTRY_STATUS: '404', NPM_LATEST: '1.0.1', PROOF_FIXTURE: 'normal',
    INVENTORY_CHECKED_AT: String(Math.floor(Date.now() / 1000))
  };
  const timedProof = env => inventoryProof(env) + ':' + env.ARTIFACT_ID + ':' + env.INVENTORY_CHECKED_AT;
  const fresh = timedProof(scope);
  const manifestFailure = runBash(script, { ...scope, INVENTORY_PROOF: fresh, PROOF_FIXTURE: 'manifest-io' });
  assert.equal(manifestFailure.status, 1);
  assert.match(manifestFailure.stdout, /^Verified Bridge npm version not-checked v1 87364:4:/m);
  assert.doesNotMatch(manifestFailure.stdout, /^publish /m);
  const verification = { name: 'Verify frozen files and check npm publication', status: 'completed', conclusion: 'success' };
  const earlier = { name: 'npm', status: 'completed', conclusion: 'success' };
  await assert.rejects(npmAttemptMayHaveWritten([{ ...earlier, steps: [{ ...verification, conclusion: 'failure' }] }]),
    /lacks consistent verification/);
  const withheld = runBash(script, { ...scope, INVENTORY_PROOF: '' });
  assert.equal(withheld.status, 1);
  assert.match(withheld.stdout, /^Verified Bridge npm version unavailable v1 /m);
  assert.doesNotMatch(withheld.stdout, /^publish /m);
  const observed = await npmAttemptMayHaveWritten([{ ...earlier, steps: [verification,
    { name: 'Publish through npm OIDC', status: 'completed', conclusion: 'skipped' }] }]);
  const disappeared = runBash(script, { ...scope, INVENTORY_PROOF: fresh, NPM_ATTEMPTED: String(observed) });
  assert.equal(disappeared.status, 1);
  assert.doesNotMatch(disappeared.stdout, /^publish /m);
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
    ['other inventory timestamp', fresh, { ...scope, INVENTORY_CHECKED_AT: String(Number(scope.INVENTORY_CHECKED_AT) + 1) }],
    ['other artifact ID', fresh, { ...scope, ARTIFACT_ID: '58' }],
    ['other artifact digest', fresh, { ...scope, FREEZE_DIGEST: 'f'.repeat(64) }]
  ]) {
    const env = proof === undefined ? current : { ...current, INVENTORY_PROOF: proof };
    const result = runBash(script, env);
    assert.ifError(result.error);
    assert.equal(result.status, label === 'fresh' ? 0 : 1, label + ': ' + result.stderr);
    if (label === 'fresh') assert.match(result.stdout.trim(), /publish \.\/devcodex-codex-bridge-1\.0\.2\.tgz$/);
    else assert.doesNotMatch(result.stdout, /^publish /m, label);
  }
  const recovery = { ...scope, GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch', RECOVERY: 'true',
    GITHUB_SHA: 'd'.repeat(40), GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted',
    GITHUB_WORKFLOW_REF: push.repo + '/.github/workflows/publish.yml@refs/heads/main',
    VERSION: releaseRecovery.version, COMMIT: releaseRecovery.commit, TAG_OBJECT: releaseRecovery.tagObject };
  const recoveryProof = timedProof(recovery);
  const result = runBash(script, { ...recovery, INVENTORY_PROOF: recoveryProof });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout.trim(), /publish \.\/devcodex-codex-bridge-1\.2\.9\.tgz$/);
  const frozenDispatch = { ...recovery, VERSION: frozenRecovery.version, COMMIT: frozenRecovery.commit,
    TAG_OBJECT: frozenRecovery.tagObject, ARTIFACT_ID: String(frozenRecovery.artifactId),
    FREEZE_DIGEST: frozenRecovery.freezeDigest, GITHUB_RUN_ATTEMPT: '1', FROZEN_RECOVERY: 'true' };
  const frozenProof = inventoryProof(frozenDispatch) + ':' + frozenDispatch.ARTIFACT_ID + ':' + frozenDispatch.INVENTORY_CHECKED_AT;
  const approvedFrozen = runBash(script, { ...frozenDispatch, INVENTORY_PROOF: frozenProof });
  assert.equal(approvedFrozen.status, 0, approvedFrozen.stderr);
  assert.match(approvedFrozen.stdout, /^publish \.\/devcodex-codex-bridge-1\.2\.12\.tgz$/m);
  const lostOrigin = runBash(script, { ...frozenDispatch, INVENTORY_PROOF: frozenProof, PROOF_FIXTURE: 'frozen-conflict' });
  assert.equal(lostOrigin.status, 1, lostOrigin.stderr);
  assert.doesNotMatch(lostOrigin.stdout, /^publish |npm entered write/m);
  assert.throws(() => inventoryProof({ ...frozenDispatch, GITHUB_RUN_ATTEMPT: '2' }), /recovery proof scope/);
  const waived = { ...recovery, RELEASE_WAIVER: 'true', VERSION: releaseWaiver.version, COMMIT: releaseWaiver.commit };
  assert.match(runBash(script, { ...waived, INVENTORY_PROOF: timedProof(waived) }).stdout.trim(),
    /publish \.\/devcodex-codex-bridge-1\.2\.10\.tgz$/);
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
  const metadata = { name: scopedName, version: release, dist: {
    tarball: 'https://registry.npmjs.org/' + scopedName + '/-/codex-bridge-' + release + '.tgz',
    integrity: 'sha512-' + createHash('sha512').update(frozen).digest('base64') } };
  const existing = { ...scope, INVENTORY_PROOF: fresh, NPM_ATTEMPTED: 'true', NPM_CONFIRMED: 'true', REGISTRY_STATUS: '200',
    METADATA: JSON.stringify(metadata), DOWNLOADED: frozen.toString() };
  const conflict = runBash(script, { ...existing, NPM_ATTEMPTED: 'false', NPM_CONFIRMED: 'false' });
  assert.equal(conflict.status, 1);
  assert.doesNotMatch(conflict.stdout, /^publish /m);
  assert.match(conflict.stdout, /^Verified Bridge npm version present v1 /m);
  const conflictLine = 'Verified Bridge npm version conflict v1 ' +
    [scope.GITHUB_RUN_ID, scope.GITHUB_RUN_ATTEMPT, scope.COMMIT, scope.TAG_OBJECT, scope.ARTIFACT_ID, scope.FREEZE_DIGEST].join(':');
  const origin = { runId: scope.GITHUB_RUN_ID, commit: scope.COMMIT, tagObject: scope.TAG_OBJECT,
    artifactId: scope.ARTIFACT_ID, freezeDigest: scope.FREEZE_DIGEST };
  const writeStep = conclusion => ({ name: 'Publish through npm OIDC', status: 'completed', conclusion });
  await assert.rejects(npmAttemptMayHaveWritten([{ ...earlier, id: 5, run_attempt: 4, conclusion: 'failure',
    steps: [{ ...verification, conclusion: 'failure' }, writeStep('skipped')] }], origin,
  async () => '2026-01-01T00:00:00Z ' + conflict.stdout.split('\n').find(line => line.startsWith('Verified Bridge npm version present '))),
  /observed an existing/);
  for (const data of [{ METADATA: JSON.stringify({ ...metadata, dist: { ...metadata.dist, integrity: 'different' } }) },
    { METADATA: JSON.stringify({ ...metadata, dist: { ...metadata.dist, integrity: 'different' } }) + '\n' + JSON.stringify(metadata) },
    { METADATA: JSON.stringify(metadata).replace('"integrity":', '"integrity":"conflict","integrity":') },
    { METADATA: JSON.stringify(metadata).replace('"integrity":', '"integrity":{"bad":1},"integrity":') },
    { METADATA: JSON.stringify(metadata).replace('"integrity":', '"shasum":"a","shasum":"b","integrity":') },
    { METADATA: JSON.stringify(metadata).replace('"integrity":', '"invalid":NaN,"integrity":') },
    { DOWNLOADED: 'different bytes' }, { PROOF_FIXTURE: 'oversized-tarball' }]) {
    const conflictingPackage = runBash(script, { ...existing, ...data });
    assert.equal(conflictingPackage.status, 1);
    assert(conflictingPackage.stdout.includes(conflictLine));
    assert.doesNotMatch(conflictingPackage.stdout, /^publish /m);
  }
  const registryOffline = runBash(script, { ...scope, INVENTORY_PROOF: fresh, REGISTRY_STATUS: '503' });
  assert.equal(registryOffline.status, 1);
  assert.doesNotMatch(registryOffline.stdout, /^publish /m);
  const unavailableReceipt = registryOffline.stdout.split('\n').find(line => line.startsWith('Verified Bridge npm version unavailable v1 '));
  assert.ok(unavailableReceipt);
  const bootstrapOffline = runBash(script, { ...scope, INVENTORY_PROOF: fresh, PROOF_FIXTURE: 'bootstrap-503' });
  assert.equal(bootstrapOffline.status, 1);
  assert(bootstrapOffline.stdout.includes(unavailableReceipt));
  assert.doesNotMatch(bootstrapOffline.stdout, /^publish /m);
  const tagUnavailable = runBash(script, { ...scope, INVENTORY_PROOF: fresh, PROOF_FIXTURE: 'tag-transport' });
  assert.equal(tagUnavailable.status, 1);
  assert(tagUnavailable.stdout.includes(unavailableReceipt));
  assert.doesNotMatch(tagUnavailable.stdout, /^publish /m);
  const tagMissing = runBash(script, { ...scope, INVENTORY_PROOF: fresh, PROOF_FIXTURE: 'tag-absent' });
  assert.equal(tagMissing.status, 1);
  assert.match(tagMissing.stdout, /^Verified Bridge npm tag conflict v1 /m);
  assert.doesNotMatch(tagMissing.stdout, /^publish /m);
  const replay = await npmAttemptMayHaveWritten([{ ...earlier, id: 5, run_attempt: 4, conclusion: 'failure',
    steps: [{ ...verification, conclusion: 'failure' }, writeStep('skipped')] }], origin, async () => '2026-01-01T00:00:00Z ' + unavailableReceipt);
  const registryRecovered = runBash(script, { ...scope, INVENTORY_PROOF: fresh, NPM_ATTEMPTED: String(replay) });
  assert.equal(registryRecovered.status, 0, registryRecovered.stderr);
  assert.match(registryRecovered.stdout, /^publish /m);
  const latestConflict = runBash(script, { ...scope, INVENTORY_PROOF: fresh, NPM_LATEST: release });
  assert.equal(latestConflict.status, 1);
  assert.doesNotMatch(latestConflict.stdout, /^publish /m);
  assert(latestConflict.stdout.includes(conflictLine));
  const interrupted = runBash(script, { ...scope, INVENTORY_PROOF: fresh, PROOF_FIXTURE: 'interrupted-200' });
  assert.equal(interrupted.status, 1);
  assert.doesNotMatch(interrupted.stdout, /^publish /m);
  assert(interrupted.stdout.includes(conflictLine));
  const interruptedDistTags = runBash(script, { ...scope, INVENTORY_PROOF: fresh, PROOF_FIXTURE: 'interrupted-dist-tags' });
  assert.equal(interruptedDistTags.status, 1);
  assert.doesNotMatch(interruptedDistTags.stdout, /^publish /m);
  assert(interruptedDistTags.stdout.includes(conflictLine));
  for (const mode of ['redirected-dist-tags', 'duplicate-dist-tags']) {
    const result = runBash(script, { ...scope, INVENTORY_PROOF: fresh, PROOF_FIXTURE: mode });
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout, /^publish /m);
  }
  for (const [conclusion, steps] of [
    ['failure', [{ ...verification, conclusion: 'failure' }, writeStep('skipped')]],
    ['cancelled', [{ ...verification, conclusion: 'cancelled' }, writeStep('skipped')]],
    ['failure', [verification, writeStep('failure')]]
  ]) {
    await assert.rejects(npmAttemptMayHaveWritten([{ ...earlier, id: 5, run_attempt: 4, conclusion, steps }], origin,
      async () => '2026-01-01T00:00:00Z ' + conflictLine), /observed a conflicting version/);
    const afterConflict = runBash(script, { ...scope, REGISTRY_STATUS: '404', INVENTORY_PROOF: '' });
    assert.equal(afterConflict.status, 1);
    assert.doesNotMatch(afterConflict.stdout, /^publish /m);
  }
  const matched = runBash(script, existing);
  assert.equal(matched.status, 0, matched.stderr);
  assert.match(matched.stdout, /matches the frozen artifact/);
  assert.doesNotMatch(matched.stdout, /^publish /m);
  const stale = runBash(script, { ...scope, INVENTORY_PROOF: fresh, PROOF_FIXTURE: 'stale-gate' });
  assert.equal(stale.status, 1, stale.stderr);
  assert.doesNotMatch(stale.stdout, /^publish /m);
  const changedAfterQuery = runBash(script, { ...scope, INVENTORY_PROOF: fresh, PROOF_FIXTURE: 'stale-after-registry' });
  assert.equal(changedAfterQuery.status, 1, changedAfterQuery.stderr);
  assert.match(changedAfterQuery.stdout, /Verified Bridge npm no write v1/);
  assert.doesNotMatch(changedAfterQuery.stdout, /^publish /m);
  const changedDuringFinalQuery = runBash(script, { ...scope, INVENTORY_PROOF: fresh, PROOF_FIXTURE: 'stale-after-final-registry' });
  assert.equal(changedDuringFinalQuery.status, 1, changedDuringFinalQuery.stderr);
  assert.doesNotMatch(changedDuringFinalQuery.stdout, /^publish /m);
  const replacedVerifier = runBash(script, { ...scope, INVENTORY_PROOF: fresh, EVIDENCE_SCRIPT_SHA256: 'd'.repeat(64) });
  assert.equal(replacedVerifier.status, 1);
  assert.doesNotMatch(replacedVerifier.stdout, /^publish /m);
  const moved = runBash(script, { ...scope, INVENTORY_PROOF: fresh, PROOF_FIXTURE: 'changed-tag' });
  assert.equal(moved.status, 1);
  assert.match(moved.stdout, /Verified Bridge npm tag conflict v1/);
  assert.doesNotMatch(moved.stdout, /^publish /m);
  const movedDuringConfirmation = runBash(script, { ...scope, INVENTORY_PROOF: fresh, PROOF_FIXTURE: 'tag-moved-at-confirm' });
  assert.equal(movedDuringConfirmation.status, 1);
  assert.match(movedDuringConfirmation.stdout, /Verified Bridge npm tag conflict v1/);
  assert.match(movedDuringConfirmation.stdout, /Verified Bridge npm no write v1/);
  assert.doesNotMatch(movedDuringConfirmation.stdout, /^publish /m);
  for (const offset of [-121, 3600]) {
    const delayed = { ...scope, INVENTORY_CHECKED_AT: String(Number(scope.INVENTORY_CHECKED_AT) + offset) };
    const checked = runBash(script, { ...delayed, INVENTORY_PROOF: timedProof(delayed) });
    assert.equal(checked.status, 1, checked.stderr);
    assert.match(checked.stdout, /inventory proof expired/);
    assert.match(checked.stdout, /Verified Bridge npm no write v1/);
    assert.doesNotMatch(checked.stdout, /^publish /m);
  }
  for (const latest of [release, '1.0.3', 'invalid', '1.0.1\n']) {
    const obsolete = runBash(script, { ...scope, INVENTORY_PROOF: fresh, NPM_LATEST: latest });
    assert.equal(obsolete.status, 1);
    assert.match(obsolete.stdout, /Verified Bridge npm no write v1/);
    assert.doesNotMatch(obsolete.stdout, /^publish /m);
  }
  for (const overrides of [{ REGISTRY_STATUS: '404' }, { REGISTRY_STATUS: '503' }, { DOWNLOADED: 'changed' },
    { METADATA: JSON.stringify({ ...metadata, version: '1.0.3' }) }, { NPM_ATTEMPTED: 'false' }]) {
    const checked = runBash(script, { ...existing, ...overrides });
    assert.equal(checked.status, 1);
    assert.doesNotMatch(checked.stdout, /^publish /m);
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
