import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { packageFiles } from '../src/deployment.mjs';
import { checkInstalledIdentity, checkPackBytes, checkPackFiles, checkRegistry, checkReleaseInventory, inventoryProof, releaseVersion } from '../scripts/release-package.mjs';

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

test('release workflow is tag-only and grants write privileges in separate jobs', () => {
  const yaml = workflow();
  assert.match(yaml, /^on:\n  push:\n    tags: \['v\*\.\*\.\*'\]\n\npermissions:\n  contents: read$/m);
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
  assert.doesNotMatch(npm + releaseJob, /actions\/checkout|--clobber|NPM_TOKEN|NODE_AUTH_TOKEN/);
  for (const job of [npm, releaseJob]) assert.match(job, /sha256sum --check --strict verified\.sha256/);
});

test('release workflow uses encoded scoped metadata URLs and only the canonical registry tarball', t => {
  const yaml = workflow();
  const packageName = yaml.match(/^  BRIDGE_NPM_PACKAGE: '([^']+)'$/m)?.[1];
  assert.equal(packageName, scopedName);
  const registry = 'https://registry.npmjs.org';
  const url = registry + '/@devcodex/codex-bridge/-/codex-bridge-1.0.2.tgz';
  const snippets = [...yaml.matchAll(/^ {10}(packument=.+|expected_url=.+)$/gm)].map(m => m[1]);
  assert.equal(snippets.length, 3);
  for (const snippet of snippets.slice(0, 2)) {
    const paths = runBash(`set -eu\nregistry=${registry}\n${snippet}\n${snippets[2]}\nprintf '%s\\n' "$packument/$VERSION" "$expected_url"`,
      { BRIDGE_NPM_PACKAGE: packageName, VERSION: release });
    assert.ifError(paths.error);
    assert.equal(paths.status, 0, paths.stderr);
    assert.deepEqual(paths.stdout.trim().split(/\r?\n/), [registry + '/@devcodex%2fcodex-bridge/1.0.2', url]);
  }
  for (const suffix of ['1.0.1', '$VERSION', 'latest']) assert(yaml.includes(`"$packument/${suffix}"`));
  assert.match(yaml, /release-artifact\/devcodex-codex-bridge-\$\{\{ needs.guard.outputs.version \}\}\.tgz/);
  assert.match(yaml, /gh release create[\s\S]+--notes-file release-notes\.md "\$tarball"/);
  const registryCheck = yaml.match(/"\$scratch\/registry\.json" "\$VERSION" "\$integrity" "\$expected_url" <<'NODE'\n([\s\S]+?)^ {10}NODE$/m)?.[1];
  assert(registryCheck);
  const dir = mkdtempSync(path.join(tmpdir(), 'bridge-registry-metadata-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = path.join(dir, 'registry.json');
  const integrity = 'sha512-fixture';
  const pkg = { name: packageName, version: release, dist: { tarball: url, integrity } };
  for (const [entry, status] of [[pkg, 0], [{ ...pkg, name: 'codex-bridge' }, 1], [{ ...pkg, version: '1.0.3' }, 1],
    [{ ...pkg, dist: { ...pkg.dist, tarball: registry + '/codex-bridge/-/codex-bridge-1.0.2.tgz' } }, 1],
    [{ ...pkg, dist: { ...pkg.dist, tarball: url.replace('registry.npmjs.org', 'example.invalid') } }, 1],
    [{ ...pkg, dist: { ...pkg.dist, integrity: 'sha512-other' } }, 1], ['private-output-not-json', 1]]) {
    writeFileSync(fixture, typeof entry === 'string' ? entry : JSON.stringify(entry));
    const result = spawnSync(process.execPath, ['--input-type=module', '-', fixture, release, integrity, url], {
      input: registryCheck, env: { ...process.env, BRIDGE_NPM_PACKAGE: packageName }, encoding: 'utf8', timeout: 10_000
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    assert.doesNotMatch(result.stderr, /private-output-not-json/);
  }
});

test('release registry reads retry bounded transient failures and preserve the frozen tarball gate', t => {
  const yaml = workflow();
  const helper = yaml.match(/^ {10}registry_get\(\) \{[\s\S]+?^ {10}\}$/m)?.[0];
  const tarballGate = yaml.match(/^ {10}registry_get tarball .+\n[\s\S]+?^ {10}fi$/m)?.[0];
  assert.ok(helper && tarballGate, 'Production registry retry and tarball verification must be present');
  const dir = mkdtempSync(path.join(tmpdir(), 'bridge-registry-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archive = 'frozen bytes';
  const run = (sequences, { budget = 300, payload = archive, verifyTarball = false } = {}) => {
    writeFileSync(path.join(dir, 'responses'), sequences.join('\n') + '\n');
    writeFileSync(path.join(dir, 'payload'), payload);
    writeFileSync(path.join(dir, 'calls'), '');
    const result = runBash(`set -euo pipefail
cd "$FIXTURE"
scratch=.
curl() {
  local status rc output='' count
  count=$(wc -l < calls)
  printf '%s\\n' "$*" >> calls
  read -r status rc <<< "$(sed -n "$((count + 1))p" responses)"
  while (($#)); do
    if [[ "$1" == --output ]]; then output=$2; shift; fi
    shift
  done
  [[ -f "$output" && ! -s "$output" ]] || return 99
  cat payload > "$output"
  printf '%s' "$status"
  return "$rc"
}
sleep() { SECONDS=$((SECONDS + $1)); }
registry_deadline=$((SECONDS + ${budget}))
${helper.replace(/^ {10}/gm, '')}
size=${archive.length}
${verifyTarball ? tarballGate.replace(/^ {10}/gm, '') :
    'registry_get version-metadata "$expected_url" registry.json 1048576 20'}
printf 'verified\\n'
`, { FIXTURE: dir, expected_url: 'https://registry.npmjs.org/fixed-package',
      sha256: createHash('sha256').update(archive).digest('hex'),
      integrity: 'sha512-' + createHash('sha512').update(archive).digest('base64') });
    assert.ifError(result.error);
    return { ...result, calls: readFileSync(path.join(dir, 'calls'), 'utf8').trim().split(/\r?\n/) };
  };
  const success = run(['404 22', '429 22', '503 22', '000 28', '200 0']);
  assert.equal(success.status, 0, success.stderr);
  assert.equal(success.calls.length, 5);
  assert.match(success.stderr, /phase=version-metadata attempt=5\/7 http=200 curl=0 elapsed=\d+s/);
  for (const call of success.calls) {
    assert.match(call, /^-q --silent --fail --proto =https --max-redirs 0 /);
    assert.match(call, /--max-filesize 1048576 .*https:\/\/registry\.npmjs\.org\/fixed-package$/);
  }
  const exhausted = run(Array(7).fill('404 22'));
  assert.equal(exhausted.status, 1, exhausted.stderr);
  assert.equal(exhausted.calls.length, 7);
  assert.match(exhausted.stderr, /retry budget exhausted after 7 attempts/);
  const deadline = run(['404 22', '404 22', '200 0'], { budget: 10 });
  assert.equal(deadline.status, 1, deadline.stderr);
  assert.equal(deadline.calls.length, 2);
  assert.match(deadline.calls[0], /--max-time (?:[6-9]|10) /);
  assert.match(deadline.calls[1], /--max-time [1-5] /);
  for (const status of ['401 22', '403 22', '301 0', '505 22', '506 22', '508 22', '510 22', '000 60', '000 1', '200 18', '200 63']) {
    const refused = run([status, '200 0']);
    assert.equal(refused.status, 1, status + ': ' + refused.stderr);
    assert.equal(refused.calls.length, 1, status);
    assert.doesNotMatch(refused.stderr, /retry budget exhausted/);
  }
  for (const [payload, status] of [[archive, 0], ['frozen byte!', 1], ['short', 1]]) {
    const check = run(['404 22', '200 0', '200 0'], { payload, verifyTarball: true });
    assert.equal(check.status, status, check.stderr);
    assert.equal(check.calls.length, 2);
    assert.match(check.calls[1], /--max-filesize 12 /);
    if (status) assert.match(check.stderr, /tarball does not match the frozen size or digest/);
  }
});

test('latest registry identity failures stop the release check without logging metadata', t => {
  const latestCheck = workflow().match(/^ {10}latest=\$\(node [^\n]+ <<'NODE'\n([\s\S]+?)^ {10}NODE$/m)?.[1];
  assert.ok(latestCheck, 'Production latest decision must be present');
  const dir = mkdtempSync(path.join(tmpdir(), 'bridge-registry-latest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const current = { id: 1, tag_name: 'v1.0.1', draft: false, prerelease: false };
  writeFileSync(path.join(dir, 'github-latest.json'), JSON.stringify(current));
  writeFileSync(path.join(dir, 'github-releases.json'), JSON.stringify([[current]]));
  for (const [metadata, status] of [[{ name: scopedName, version: release }, 0],
    [{ name: 'private-output-from-npm', version: release }, 1],
    [{ name: scopedName, version: { unexpected: 'private-output-from-npm' } }, 1]]) {
    writeFileSync(path.join(dir, 'npm-latest.json'), JSON.stringify(metadata));
    const result = spawnSync(process.execPath, ['--input-type=module', '-', release, dir], {
      input: latestCheck, env: { ...process.env, BRIDGE_NPM_PACKAGE: scopedName }, encoding: 'utf8', timeout: 10_000
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    if (status === 0) assert.equal(result.stdout.trim(), 'true');
    else assert.match(result.stderr, /invalid package identity or version/);
    assert.doesNotMatch(result.stderr, /private-output-from-npm/);
  }
});

test('actual npm workflow gate only reaches the publish stub with fresh, scoped inventory proof', () => {
  const yaml = workflow();
  const gate = yaml.match(/^ {10}expected_proof=[\s\S]+?^ {10}npm publish [^\n]+/m)?.[0];
  assert(gate, 'Missing shell proof check and npm command');
  const script = 'set -euo pipefail\nregistry=https://registry.npmjs.org\nref="refs/tags/v$VERSION"\nnpm() { printf "%s %s\\n" "$1" "$2"; }\n' +
    gate.replace(/^ {10}/gm, '');
  const scope = {
    GITHUB_REPOSITORY: push.repo, GITHUB_REF: push.ref, GITHUB_RUN_ID: '87364', GITHUB_RUN_ATTEMPT: '4',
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

test('stable release notes retain historical language and describe both supported launchers', () => {
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const changes = changelog.split('\n## 1.0.2\n')[1]?.split('\n## ')[0];
  assert.ok(changes?.trim());
  assert.doesNotMatch(changes, /\p{Script=Han}/u);
  const current = changelog.split('\n## 1.0.3\n')[1]?.split('\n## ')[0];
  assert.match(current, /Refresh Progress/);
  assert.match(current, /刷新进度/);
  const script = readFileSync(new URL('../scripts/release-package.mjs', import.meta.url), 'utf8');
  const boilerplate = script.split('const notes = ')[1]?.split('await writeFile')[0];
  assert.match(boilerplate, /Install on Windows or Ubuntu:/);
  assert.match(boilerplate, /windows-workspace\.md/);
  assert.match(boilerplate, /ubuntu-workspace\.md/);
  assert.doesNotMatch(boilerplate, /\p{Script=Han}/u);
});
