import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { launcherArchitectures, launcherPlatforms, packageFiles } from '../src/deployment.mjs';
import { checkGitHubReleaseGuard, checkPackage, checkInstalledIdentity, checkPackBytes, checkPackFiles, checkRegistryAvailability,
  checkReleaseInventory, githubRequest, inventoryProof, publicationContext, releaseVersion } from '../scripts/release-package.mjs';
import { platforms } from '../src/launcher/platform/index.mjs';
import { runtimeSpec } from '../src/launcher/runtime.mjs';
import { auditArchive, auditGitHubOutcome, auditRegistry, auditSource, checkFrozenFiles, checkTagRefs, currentRegistry,
  publicationRecovery } from '../scripts/audit-release.mjs';
import { parseLocalGitHubResponse } from '../scripts/release-recovery.mjs';
import { assessPublicationWrites, assertReleaseResume, readHostedJobLog, verifiedReleaseOrigin,
  verifyPublicationHistory } from '../scripts/release-evidence.mjs';
import { checkInventoryProof, makeLatest, npmDecision, publishGitHub, publishNpm } from '../scripts/release-write.mjs';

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

test('registry gate reads only the candidate, bootstrap, and latest dist-tag and fails closed', async () => {
  const names = new Map([
    ['https://registry.npmjs.org/@devcodex%2fcodex-bridge/' + release, 'target'],
    ['https://registry.npmjs.org/@devcodex%2fcodex-bridge/1.0.1', 'bootstrap'],
    ['https://registry.npmjs.org/-/package/@devcodex%2fcodex-bridge/dist-tags', 'tags']
  ]);
  const valid = { target: 404, bootstrap: { name: scopedName, version: '1.0.1' }, tags: { latest: '1.0.1' } };
  const run = async (fixtures, calls = []) => checkRegistryAvailability(release, async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert(names.has(url), 'Unexpected registry endpoint');
    const name = names.get(url);
    calls.push(name);
    const fixture = fixtures[name];
    return typeof fixture === 'number' ? new Response(null, { status: fixture }) :
      typeof fixture === 'string' ? new Response(fixture) : Response.json(fixture);
  });
  const seen = [];
  await run(valid, seen);
  assert.deepEqual(seen, ['target', 'bootstrap', 'tags']);
  for (const target of [302, 429, 500]) await assert.rejects(run({ ...valid, target }), /absence/);
  await assert.rejects(run({ ...valid, target: 200 }), /already exists/);
  await assert.rejects(run({ ...valid, bootstrap: 404 }), /Could not verify/);
  await assert.rejects(run({ ...valid, bootstrap: { name: 'wrong', version: '1.0.1' } }), /bootstrap version/);
  await assert.rejects(run({ ...valid, tags: { latest: '1.0.3' } }), /advance/);
  await assert.rejects(run({ ...valid, tags: '{"latest":"1.0.3","latest":"1.0.1"}' }), /duplicate/);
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
  }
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
  recoveryReads.length = 0;
  assert.equal(await currentRegistry(release, frozen, async url => {
    recoveryReads.push(url);
    return new Response(null, { status: 404 });
  }, async () => assert.fail('Version absence must be reported without waiting')), 'absent');
  assert.deepEqual(recoveryReads, [metadata]);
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

const tag = 'v' + release;
const tagObject = 'b'.repeat(40);
const fixtureFreeze = 'c'.repeat(64);
const runId = '123';
const artifactId = 456;
const scope = { runId, commit: push.after, tagObject, artifactId, freezeDigest: fixtureFreeze };
const timestamp = 1_800_000_000_000;

function publicationEnv(attempt = 1, changes = {}) {
  const env = { GITHUB_REPOSITORY: push.repo, GITHUB_REPOSITORY_ID: '42', GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: 'refs/tags/' + tag, GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: String(attempt), COMMIT: push.after,
    TAG_OBJECT: tagObject, FREEZE_DIGEST: fixtureFreeze, ARTIFACT_ID: String(artifactId), VERSION: release,
    RELEASE_DIR: '/fixtures/frozen', INVENTORY_CHECKED_AT: String(timestamp / 1000),
    NPM_ATTEMPTED: 'false', NPM_OWNED: 'false', ...changes };
  env.INVENTORY_PROOF = inventoryProof(env) + ':' + env.ARTIFACT_ID + ':' + env.INVENTORY_CHECKED_AT;
  return env;
}

test('only the npm job has OIDC, draft reads and GitHub writes have independent permissions', () => {
  assert.match(workflow(), /^on:\n  push:\n    tags: \['v\*\.\*\.\*'\]\n\npermissions:\n  contents: read/m);
  assert.match(workflow(), /cancel-in-progress: false/);
  assert.doesNotMatch(workflow(), /workflow_call|workflow_dispatch|uses: .\/\.github\/workflows\/verify|v1\.2\.(9|10|12)|continue-on-error/);
  assert.match(workflowJob('guard'), /release-package\.mjs guard[\s\S]+npm run test:core[\s\S]+release-regression\.mjs gate/);
  assert.match(workflowJob('build'), /needs: guard\n    runs-on: windows-latest[\s\S]+assert-unfrozen[\s\S]+git hash-object --no-filters package-lock.json[\s\S]+release-package\.mjs pack/);
  assert.match(workflowJob('release-inventory'), /contents: write[\s\S]+prove-inventory/);
  assert.doesNotMatch(workflowJob('release-inventory'), /id-token:|release-write\.mjs/);
  assert.match(workflowJob('npm'), /environment: npm-release[\s\S]+id-token: write[\s\S]+npm-check[\s\S]+if: steps.registry.outputs.publish == 'true'[\s\S]+npm-publish/);
  assert.doesNotMatch(workflowJob('npm'), /contents: write|NPM_TOKEN|NODE_AUTH_TOKEN/);
  assert.match(workflowJob('release'), /needs: \[guard, build, release-inventory, npm\][\s\S]+contents: write[\s\S]+github-release/);
  assert.match(workflowJob('publication-gate'), /all\(\.\[\]; \.result == "success"\)/);
  assert.equal((workflow().match(/id-token: write/g) ?? []).length, 1);
  for (const name of ['npm', 'release']) {
    const step = workflowJob(name);
    assert.match(step, /ref: \$\{\{ github.sha \}\}[\s\S]+persist-credentials: false/);
    assert.match(step, /artifact-ids: \$\{\{ needs.build.outputs.artifact_id \}\}[\s\S]+path: \$\{\{ runner.temp \}\}\/release/);
  }
  const audit = readFileSync(new URL('../.github/workflows/audit-release.yml', import.meta.url), 'utf8');
  assert.match(audit, /workflow_run:[\s\S]+workflows: \['Publish stable release'\][\s\S]+types: \[completed\]/);
  assert.match(audit, /workflow_dispatch:[\s\S]+run_id:/);
  assert.match(audit, /ref: \$\{\{ github.workflow_sha \}\}[\s\S]+audit-release\.mjs[\s\S]+release-regression\.mjs report/);
  assert.doesNotMatch(audit, /: write|release-write\.mjs|pull_request_target/);
});

test('npm writer reaches publication only after fresh same-attempt proof, CI, version and original tag checks', async () => {
  const cases = [
    ['happy', undefined, ['npm entered write']],
    ['stale', /expired/, ['npm no write']],
    ['proof', /same-attempt/, ['npm no write']],
    ['prior', /Earlier npm write/, ['npm no write']],
    ['cli', /trusted publishing support/, ['npm no write']],
    ['CI failure', /same-candidate regression failed/, ['npm no write']],
    ['registry transport', /network/, ['npm no write']],
    ['existing version', /appeared before/, ['npm version conflict', 'npm no write']],
    ['backward latest', /advance the npm latest/, ['npm version conflict', 'npm no write']],
    ['tag replaced', /tag changed/, ['npm tag conflict', 'npm no write']],
    ['expired during check', /expired/, ['npm no write']],
    ['lost response', /lost npm response/, ['npm entered write']]
  ];
  for (const [scenario, error, receipts] of cases) {
    const observed = [], calls = [];
    const env = publicationEnv(2, { GH_TOKEN: 'github-secret', NPM_TOKEN: 'npm-secret', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc' });
    if (scenario === 'proof') env.INVENTORY_PROOF = publicationEnv(1).INVENTORY_PROOF;
    if (scenario === 'prior') env.NPM_ATTEMPTED = 'true';
    const opts = {
      now: () => timestamp + (scenario === 'stale' || scenario === 'expired during check' && calls.includes('tag') ? 121_000 : 0),
      load: async () => ({ tarball: 'frozen.tgz', tarballBytes: Buffer.from('frozen') }),
      metadata: async url => url.endsWith('/1.0.1') ? { name: scopedName, version: '1.0.1' } :
        { latest: scenario === 'backward latest' ? '1.0.10' : '1.0.1' },
      ci: async () => { calls.push('CI'); if (scenario === 'CI failure') throw new Error('same-candidate regression failed'); },
      tag: async (_env, conflict) => {
        calls.push('tag');
        if (scenario === 'tag replaced') { conflict(); throw new Error('tag changed'); }
      },
      readRegistry: async (_env, bytes, _conflict, present) => {
        assert.equal(bytes.toString(), 'frozen');
        calls.push('registry');
        if (scenario === 'registry transport') throw new Error('network');
        if (scenario === 'existing version') present();
        return 'absent';
      },
      npmVersion: () => scenario === 'cli' ? '11.4.0' : '11.5.1',
      log: value => observed.push(value),
      publish: (args, { env: npm }) => {
        calls.push('write');
        assert.deepEqual(args, ['publish', './frozen.tgz', '--ignore-scripts', '--access', 'public', '--registry',
          'https://registry.npmjs.org/', '--provenance', '--fetch-retries=0']);
        assert.equal(npm.ACTIONS_ID_TOKEN_REQUEST_TOKEN, 'oidc');
        assert.equal(npm.GH_TOKEN, undefined);
        assert.equal(npm.NPM_TOKEN, undefined);
        if (scenario === 'lost response') throw new Error('lost npm response');
      }
    };
    if (error) await assert.rejects(publishNpm(env, opts), error, scenario);
    else await publishNpm(env, opts);
    assert.deepEqual(observed, receipts, scenario);
    assert.equal(calls.includes('write'), ['happy', 'lost response'].includes(scenario), scenario);
    if (calls.includes('write')) assert.deepEqual(calls, ['CI', 'registry', 'tag', 'write']);
  }
  assert.doesNotThrow(() => checkInventoryProof(publicationEnv(), timestamp + 120_000));
  assert.throws(() => checkInventoryProof(publicationEnv(), timestamp - 1), /expired/);
  assert.equal(npmDecision('absent', { attempted: false, owned: false }), 'publish');
  assert.equal(npmDecision('match', { attempted: true, owned: true }), 'reconciled');
  assert.throws(() => npmDecision('match', { attempted: false, owned: false }), /no matching original write/);
  assert.throws(() => npmDecision('absent', { attempted: true, owned: true }), /cannot be repeated/);
});

function logText(attempt, ...entries) {
  const binding = [runId, attempt, push.after, tagObject, artifactId, fixtureFreeze].join(':');
  return entries.map(entry => '2026-01-01T00:00:00.000Z Verified Bridge ' +
    (Array.isArray(entry) ? entry[0] + ' v1 ' + binding + ':' + entry[1] : entry + ' v1 ' + binding)).join('\n');
}

function job(name, attempt, conclusion, steps = []) {
  return { name, id: attempt * 10 + ['guard', 'build', 'release-inventory', 'npm', 'release', 'publication-gate'].indexOf(name),
    run_id: Number(runId), run_attempt: attempt, head_sha: push.after, status: 'completed', conclusion,
    runner_id: conclusion === 'skipped' ? 0 : 100,
    steps: steps.map(([name, conclusion], index) => ({ name, number: index + 1, status: 'completed', conclusion })) };
}

test('final publication gate fails for missing, skipped or unsuccessful jobs', { skip: process.platform !== 'linux' }, () => {
  const body = workflowJob('publication-gate').split('        run: |\n')[1].replace(/^ {10}/gmu, '');
  const jobs = ['guard', 'build', 'release-inventory', 'npm', 'release'];
  const successes = Object.fromEntries(jobs.map(name => [name, { result: 'success' }]));
  const execute = row => spawnSync('bash', ['--noprofile', '--norc', '-c', body], {
    env: { PATH: process.env.PATH, PUBLICATION_RESULTS: JSON.stringify(row) }, encoding: 'utf8', timeout: 5_000
  });
  assert.equal(execute(successes).status, 0);
  for (const name of jobs) {
    for (const result of ['failure', 'cancelled', 'skipped']) {
      assert.equal(execute({ ...successes, [name]: { result } }).status, 1, name + ' ' + result);
    }
  }
  assert.equal(execute({ ...successes, release: undefined }).status, 1);
});

const npmJob = (attempt, write = 'success', preflight = 'success', conclusion = write === 'failure' ? 'failure' : 'success') =>
  job('npm', attempt, conclusion, [['Verify frozen files and check npm publication', preflight], ['Publish through npm OIDC', write]]);
const releaseJob = (attempt, conclusion = 'failure') =>
  job('release', attempt, conclusion, [['Publish GitHub Release from the frozen build', conclusion]]);
const noRelease = attempt => job('release', attempt, 'skipped');
const npmWritten = logText(1, 'npm version absent', 'npm entered write');
const npmStandDown = logText(1, 'npm version absent', 'npm no write');

test('npm recovery binds original absence and entry receipt, reconciles exact bytes and rejects missing or contradicted records', async () => {
  const attempt = (jobs, entries) => assessPublicationWrites(jobs, scope, async id => entries[id]);
  const failed = npmJob(1, 'failure');
  const reconciled = npmJob(2, 'skipped');
  const entered = await attempt([[failed, noRelease(1)]], { [failed.id]: npmWritten });
  assert.equal(entered.npmOwned, true);
  assert.equal(entered.npmConfirmed, false);
  assert.equal(entered.npm, 'unknown');
  const success = await attempt([[failed, noRelease(1)], [reconciled, noRelease(2)]],
    { [failed.id]: npmWritten, [reconciled.id]: '2026-01-01T00:00:00.000Z Existing npm package matches' });
  assert.equal(success.npmConfirmed, true);
  assert.equal(success.npmAttempt, 1);
  const stoodDown = await attempt([[failed, noRelease(1)]], { [failed.id]: npmStandDown });
  assert.equal(stoodDown.npm, 'unexecuted');
  const missing = await attempt([[failed, noRelease(1)]], { [failed.id]: logText(1, 'npm version absent') });
  assert.equal(missing.npmOwned, false);
  assert.equal(missing.npmUnknown, true);
  await assert.rejects(attempt([[failed, noRelease(1)]], { [failed.id]: logText(1, 'npm entered write') }), /unscoped/);
  await assert.rejects(attempt([[failed, noRelease(1)]], { [failed.id]: npmStandDown + '\n' + logText(1, 'npm version conflict') }), /conflicting version/);
  await assert.rejects(attempt([[failed, noRelease(1)], [npmJob(2), noRelease(2)]],
    { [failed.id]: npmWritten, [npmJob(2).id]: logText(2, 'npm version absent', 'npm entered write') }), /Multiple/);
  const sparse = await attempt([[npmJob(1), noRelease(1)], [job('publication-gate', 2, 'success')]],
    { [npmJob(1).id]: npmWritten });
  assert.equal(sparse.npmUnknown, true);
  assert.throws(() => assertReleaseResume(sparse), /unresolved|Missing original/);
});

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const names = ['devcodex-codex-bridge-' + release + '.tgz', 'SHA256SUMS', 'THIRD-PARTY-LICENSES.md'];
const files = new Map([...names, 'release-notes.md'].map(name => [name, Buffer.from(name)]));
const notes = files.get('release-notes.md').toString('utf8');
const publicUrl = 'https://github.com/' + push.repo + '/releases/tag/' + tag;
const draftUrl = 'https://github.com/' + push.repo + '/releases/tag/untagged-fixture';
const latest = { id: 1, tag_name: 'v1.0.1', draft: false, prerelease: false };
const draft = { id: 2, tag_name: tag, name: 'Codex Bridge ' + tag, draft: true, prerelease: false,
  html_url: draftUrl, author: { login: 'github-actions[bot]' }, body: notes,
  assets: names.map(name => ({ name, size: files.get(name).length, digest: 'sha256:' + digest(files.get(name)), state: 'uploaded' })) };
const published = { ...draft, draft: false, html_url: publicUrl, published_at: '2026-01-01T00:00:00Z' };

function githubSimulation({
  existing, prior, reread, gateError, changedTag, conflictingDraft, lostPatch, invisible, inventoryError,
  registryError, newer, missingAfterCreate, current, patchResponse = published, checkRegistry
} = {}) {
  const calls = [];
  const originalNpm = npmJob(1);
  const previousRelease = releaseJob(1, 'failure');
  let target = existing, returnedAfterCreate = 0, gates = 0, created = false;
  const context = { scope, current: current ?? (prior ? [releaseJob(2)] : [originalNpm, releaseJob(1)]),
    prior: prior ? [[originalNpm, previousRelease]] : [] };
  const services = {
    list: async observe => {
      calls.push('inventory');
      const records = [latest];
      if (newer) records.push({ ...latest, id: 3, tag_name: 'v1.0.10' });
      if (target && (!created || returnedAfterCreate++ >= invisible || invisible === undefined) && !missingAfterCreate) {
        records.push(conflictingDraft && created ? { ...target, assets: [] } : target);
      }
      observe(records);
      if (inventoryError) throw new Error('incomplete inventory');
      return records;
    },
    read: async route => route === '/releases/latest' ? latest : reread ?? target,
    registryMatch: async options => {
      calls.push('registry');
      if (registryError) throw new Error('registry conflict');
      await checkRegistry?.(options);
    },
    verify: async () => {
      calls.push('tag');
      if (changedTag) throw new Error('tag changed');
    },
    gate: async () => {
      calls.push('CI');
      if (++gates === gateError) throw new Error('late CI failure');
    },
    create: async () => {
      calls.push('create');
      target = draft;
      created = true;
      return draftUrl;
    },
    patch: async (id, latest) => {
      calls.push(['patch', id, latest]);
      if (lostPatch) throw new Error('lost GitHub response');
      return patchResponse;
    },
    log: (name, id) => calls.push(id === undefined ? name : [name, id]),
    readLog: async id => id === originalNpm.id ? npmWritten : id === previousRelease.id && prior ?
      logText(1, ...prior) : assert.fail('Unexpected log read ' + id),
    pause: async () => { calls.push('inventory retry'); }
  };
  return { calls, run: () => publishGitHub(publicationEnv(prior ? 2 : 1), { files, notes }, context, services) };
}

function registryVisibility({ metadataAt = 0, tarballAt = 0, metadataStatus = 200, conflict = false, wrongBytes = false } = {}) {
  const frozen = files.get(names[0]);
  const metadata = 'https://registry.npmjs.org/@devcodex%2fcodex-bridge/' + release;
  const tarball = 'https://registry.npmjs.org/' + scopedName + '/-/codex-bridge-' + release + '.tgz';
  const integrity = conflict ? 'sha512-conflict' : 'sha512-' + createHash('sha512').update(frozen).digest('base64');
  const waits = [], checks = [];
  let elapsed = 0;
  const item = githubSimulation({ checkRegistry: async options => {
    checks.push(options?.waitForVisibility === true);
    await auditRegistry(release, frozen, async url => {
      assert([metadata, tarball].includes(url));
      if (url === metadata) {
        if (elapsed < metadataAt) return new Response(null, { status: 404 });
        if (metadataStatus !== 200) return new Response(null, { status: metadataStatus });
        return Response.json({ name: scopedName, version: release, dist: { tarball, integrity } });
      }
      if (elapsed < tarballAt) return new Response(null, { status: 404 });
      return new Response(wrongBytes ? Buffer.alloc(frozen.length) : frozen);
    }, async ms => {
      waits.push(ms);
      elapsed += ms;
    }, { ...options, now: () => elapsed });
  } });
  return { ...item, checks, waits };
}

test('only the first GitHub check after a confirmed npm write waits for version and tarball visibility', async () => {
  for (const metadataAt of [0, 310_000]) {
    const { run, checks, waits } = registryVisibility({ metadataAt, tarballAt: 550_000 });
    assert.deepEqual(await run(), { action: 'published', id: draft.id });
    assert.deepEqual(checks, [true, false, false]);
    assert.deepEqual(waits.slice(0, 5), [2000, 4000, 8000, 16000, 30000]);
    const elapsed = waits.reduce((total, wait) => total + wait, 0);
    assert(elapsed >= 550_000 && elapsed < 580_000);
  }
});

test('visibility timeout, other Registry errors and mismatches block GitHub writes', async () => {
  const cases = [
    [{ metadataAt: 600_000, tarballAt: Infinity }, /tarball retry budget exhausted/, 900_000],
    [{ metadataAt: Infinity }, /version metadata retry budget exhausted/, 900_000],
    [{ metadataStatus: 503 }, /version metadata retry budget exhausted/, 30_000],
    [{ metadataStatus: 403 }, /Unexpected npm registry HTTP status 403/, 0],
    [{ conflict: true }, /Registry metadata does not match/, 0],
    [{ wrongBytes: true }, /Tarball bytes differ/, 0]
  ];
  for (const [options, error, elapsed] of cases) {
    const { run, calls, checks, waits } = registryVisibility(options);
    await assert.rejects(run(), error);
    assert.deepEqual(checks, [true]);
    assert.equal(waits.reduce((total, wait) => total + wait, 0), elapsed);
    assert(calls.includes('release no write'));
    assert(calls.includes('release no patch'));
    assert(!calls.includes('create'));
    assert(!calls.some(entry => Array.isArray(entry) && entry[0] === 'patch'));
  }
});

test('GitHub writer uses the original npm bytes, waits for the new draft to appear, then checks and publishes its exact ID', async () => {
  const { run, calls } = githubSimulation({ invisible: 1, newer: true });
  assert.deepEqual(await run(), { action: 'published', id: draft.id });
  assert(calls.indexOf('registry') < calls.indexOf('create'));
  assert(calls.includes('inventory retry'));
  assert.deepEqual(calls.filter(item => Array.isArray(item) && item[0] === 'patch'), [['patch', draft.id, false]]);
  assert.deepEqual(calls.at(-1), ['release published', draft.id]);
  assert.equal(calls.filter(item => item === 'CI').length, 2);
  assert.throws(() => makeLatest([latest], { ...latest, id: 98 }, release), /does not match/);
});

test('GitHub failures forbid writing on unknown ownership, conflicts or late CI failures and never replay a PATCH', async () => {
  const cases = [
    [{ existing: draft }, /no unique receipt/, false],
    [{ existing: { ...draft, assets: [] } }, /conflicts/, false],
    [{ inventoryError: true }, /incomplete inventory/, false],
    [{ changedTag: true }, /tag changed/, false],
    [{ registryError: true }, /registry conflict/, false],
    [{ gateError: 1 }, /late CI failure/, false],
    [{ conflictingDraft: true }, /conflicts/, true],
    [{ missingAfterCreate: true }, /could not be identified/, true],
    [{ gateError: 2 }, /late CI failure/, true],
    [{ reread: { ...draft, body: 'changed' } }, /conflicts/, true],
    [{ existing: draft, prior: ['release entered create', ['draft', draft.id], ['release entered patch', draft.id]] },
      /publish request remains unresolved/, false],
    [{ existing: draft, prior: ['release entered create', 'release no patch'] }, /unique receipt|write remains unresolved/, false]
  ];
  for (const [options, error, created] of cases) {
    const item = githubSimulation(options);
    await assert.rejects(item.run(), error, JSON.stringify(options));
    assert.equal(item.calls.includes('create'), created);
    assert(!item.calls.some(entry => Array.isArray(entry) && entry[0] === 'patch'));
  }
  const trial = githubSimulation({ lostPatch: true });
  await assert.rejects(trial.run(), /lost GitHub response/);
  assert(trial.calls.some(entry => Array.isArray(entry) && entry[0] === 'release entered patch'));
  assert(!trial.calls.includes('release no patch'));
  const conflict = githubSimulation({ patchResponse: { ...published, id: 55 } });
  await assert.rejects(conflict.run(), /unexpected Release ID/);
  assert(conflict.calls.includes('release inventory conflict'));
  assert(!conflict.calls.some(entry => Array.isArray(entry) && entry[0] === 'release published'));
});

test('GitHub recovery resumes a verified original draft or reconciles an already published matching ID read-only', async () => {
  const prior = ['release entered create', ['draft', draft.id]];
  const resume = githubSimulation({ existing: draft, prior: [...prior, 'release no patch'] });
  assert.deepEqual(await resume.run(), { action: 'published', id: draft.id });
  assert(!resume.calls.includes('create'));
  const retry = githubSimulation({ existing: published, prior: [...prior, ['release entered patch', draft.id]] });
  assert.deepEqual(await retry.run(), { action: 'verified', id: draft.id });
  assert(retry.calls.includes('registry'));
  assert(!retry.calls.some(entry => entry === 'create' || Array.isArray(entry) && entry[0] === 'patch'));
  const wrongOrigin = githubSimulation({ existing: published, prior: [...prior, ['release entered patch', 77]] });
  await assert.rejects(wrongOrigin.run(), /does not identify/);
  const audit = await auditGitHubOutcome({ conclusion: 'failure' }, tag, files, notes, async () => published,
    id => verifiedReleaseOrigin([[releaseJob(1)]], scope, id,
      async () => logText(1, ...prior, ['release entered patch', draft.id])));
  assert.equal(audit.state, 'published');
  assert.deepEqual(audit.origin, { releaseId: draft.id, createdAttempt: 1, patchedAttempt: 1, reconciled: true });
});

test('recovery is scoped to the original job and audited separately after publication', () => {
  const jobs = new Map(['guard', 'build', 'release-inventory', 'npm', 'release'].map(name => [name, job(name, 1, 'success')]));
  const noWrites = { npm: 'unexecuted', create: 'unexecuted', publish: 'unexecuted' };
  const writing = { ...noWrites, npm: 'unknown', npmOwned: true };
  assert.deepEqual(publicationRecovery({ jobs, artifact: {}, registry: 'match', release: 'published', writes: writing }), { action: 'audit' });
  assert.deepEqual(publicationRecovery({ jobs, artifact: {}, registry: 'match', release: 'draft', writes: writing }),
    { action: 'resume-release', job: jobs.get('release').id });
  jobs.set('npm', npmJob(1, 'failure'));
  assert.equal(publicationRecovery({ jobs, artifact: {}, registry: 'match', release: 'absent', writes: writing }).action, 'resume-release-inventory');
  assert.throws(() => publicationRecovery({ jobs, artifact: {}, registry: 'absent', release: 'absent', writes: writing }), /reconciliation/);
  jobs.set('build', job('build', 1, 'failure'));
  assert.equal(publicationRecovery({ jobs, registry: 'absent', release: 'absent', writes: noWrites }).action, 'resume-build');
  assert.equal(checkTagRefs(tagObject + '\trefs/tags/' + tag + '\n' + push.after + '\trefs/tags/' + tag + '^{}', tag, push.after), tagObject);
});

function originalRunFixture(changes = {}) {
  const repo = { id: 42, full_name: push.repo };
  const workflow = { id: 99, path: '.github/workflows/publish.yml', state: 'active' };
  const run = { id: Number(runId), run_attempt: 1, head_branch: tag, head_sha: push.after,
    repository: repo, head_repository: repo, workflow_id: workflow.id, path: workflow.path,
    event: 'push', status: changes.status ?? 'completed', conclusion: 'success', ...changes.run };
  const start = '2026-01-01T00:00:00Z', end = '2026-01-01T00:02:00Z';
  const guard = job('guard', 1, 'success');
  const build = { ...job('build', 1, 'success'), started_at: start, completed_at: end };
  const jobs = [guard, build, job('release-inventory', 1, 'success'), npmJob(1), releaseJob(1, 'success')];
  const artifact = { id: artifactId, name: 'verified-release', size_in_bytes: 100, digest: 'sha256:' + fixtureFreeze,
    created_at: '2026-01-01T00:01:00Z', expires_at: '2099-01-01T00:00:00Z', expired: false,
    workflow_run: { id: Number(runId), repository_id: repo.id, head_repository_id: repo.id,
      head_branch: tag, head_sha: push.after }, ...changes.artifact };
  const base = '/actions/runs/' + runId;
  const get = async endpoint => {
    switch (endpoint) {
      case '/actions/workflows/publish.yml': return workflow;
      case base:
      case base + '/attempts/1': return run;
      case base + '/jobs?filter=all&per_page=100&page=1':
        return { total_count: jobs.length, jobs };
      case base + '/attempts/1/jobs?per_page=100': {
        const rows = changes.attemptJobs?.(jobs) ?? jobs;
        return { total_count: rows.length, jobs: rows };
      }
      case base + '/artifacts?name=verified-release&per_page=100':
        return { total_count: 1, artifacts: [changes.listed ?? artifact] };
      case '/actions/artifacts/' + artifactId: return artifact;
      default: assert.fail('Unexpected read ' + endpoint);
    }
  };
  return { get, readLog: async id => {
    assert.equal(id, guard.id);
    return '2026-01-01T00:00:00.000Z Verified Bridge guarded release v1 ' +
      [runId, push.after, tagObject, release].join(':');
  } };
}

test('original-run checks bind guard, candidate, artifact ID and digest and reject altered history', async () => {
  const active = originalRunFixture({ status: 'in_progress' });
  const context = await publicationContext(publicationEnv(), active.get, active.readLog);
  assert.deepEqual(context.scope, scope);
  await assert.rejects(publicationContext(publicationEnv(1, { ARTIFACT_ID: '986' }), active.get, active.readLog), /replaced/);
  await assert.rejects(publicationContext(publicationEnv(1, { TAG_OBJECT: 'd'.repeat(40) }), active.get, active.readLog), /guard/);
  const completed = originalRunFixture();
  assert.equal((await auditSource(runId, completed.get)).artifact.id, artifactId);
  const altered = originalRunFixture({ artifact: { created_at: '2025-12-31T00:00:00Z' } });
  await assert.rejects(auditSource(runId, altered.get), /does not belong/);
  const sparse = originalRunFixture({ attemptJobs: jobs => jobs.slice(0, -1) });
  await assert.rejects(verifyPublicationHistory(runId, push.after, 1, sparse.get), /disagrees/);
  const invalid = originalRunFixture({ run: { event: 'workflow_dispatch' } });
  await assert.rejects(auditSource(runId, invalid.get), /canonical stable tag/);
});
