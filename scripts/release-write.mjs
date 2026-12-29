import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { auditRegistry, checkFrozenFiles, checkGitHubRelease, currentRegistry, readTagObject } from './audit-release.mjs';
import { assessPublicationWrites, assertReleaseResume, matchesReleaseTag, verifiedReleaseOrigin } from './release-evidence.mjs';
import { assertPublishJob, githubRequest, inventoryProof, isNewer, packageName, publicationContext, publicationReader,
  readReleaseInventory, registry, registryJSON, registryPackage, registryTags, repository } from './release-package.mjs';
import { readReleaseJobLog } from './release-recovery.mjs';
import { recordCandidateCI } from './release-regression.mjs';

const api = '/repos/' + repository;
const number = value => typeof value === 'string' && /^[1-9][0-9]*$/u.test(value) && Number.isSafeInteger(Number(value));
const repoUrl = 'https://github.com/' + repository;

async function frozenFiles(env) {
  inventoryProof(env);
  assert(number(env.ARTIFACT_ID) && path.isAbsolute(env.RELEASE_DIR), 'Invalid frozen artifact scope');
  const tarball = 'devcodex-codex-bridge-' + env.VERSION + '.tgz';
  const assets = [tarball, 'SHA256SUMS', 'THIRD-PARTY-LICENSES.md'];
  const names = [...assets, 'release-notes.md', 'verified.sha256'];
  assert.deepEqual((await readdir(env.RELEASE_DIR)).sort(), names.toSorted(), 'Unexpected frozen release files');
  const files = new Map(await Promise.all(names.map(async name => [name, await readFile(path.join(env.RELEASE_DIR, name))])));
  const frozen = checkFrozenFiles('v' + env.VERSION, files);
  assert.equal(frozen.freezeDigest, env.FREEZE_DIGEST, 'Frozen artifact digest changed');
  return { ...frozen, files, tarball, assets, notes: files.get('release-notes.md').toString('utf8') };
}

function receipt(env, label, id) {
  const fields = [env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT, env.COMMIT, env.TAG_OBJECT, env.ARTIFACT_ID, env.FREEZE_DIGEST];
  if (id !== undefined) fields.push(id);
  console.log('Verified Bridge ' + label + ' v1 ' + fields.join(':'));
}

export function checkInventoryProof(env, now = Date.now()) {
  const { ARTIFACT_ID: artifact, INVENTORY_CHECKED_AT: checked } = env;
  assert(number(artifact) && number(checked) && env.INVENTORY_PROOF === inventoryProof(env) + ':' + artifact + ':' + checked,
    'Required same-attempt release inventory is missing; resume from inventory');
  const age = Math.floor(now / 1000) - Number(checked);
  assert(age >= 0 && age <= 120, 'GitHub Release inventory proof expired; resume from inventory');
  assert(['true', 'false'].includes(env.NPM_ATTEMPTED) && (env.NPM_OWNED === 'false' ||
    env.NPM_OWNED === 'true' && env.NPM_ATTEMPTED === 'true'), 'Invalid npm attempt proof');
}

export function npmDecision(registryState, { attempted, owned }) {
  if (registryState === 'match') {
    assert(owned, 'npm version has no matching original write receipt');
    return 'reconciled';
  }
  assert(registryState === 'absent' && !attempted && !owned,
    'Prior npm write remains unresolved; publication cannot be repeated');
  return 'publish';
}

async function verifyTag(env, onConflict) {
  const tag = 'v' + env.VERSION;
  let actual;
  try {
    actual = readTagObject(tag, env.COMMIT);
  } catch (error) {
    if (error instanceof assert.AssertionError || error.status === 2) onConflict();
    throw error;
  }
  if (actual !== env.TAG_OBJECT) onConflict();
  assert.equal(actual, env.TAG_OBJECT, 'Original annotated release tag changed');
}

async function registryState(env, tarballBytes, onConflict, onPresent, waitForVisibility = false) {
  try {
    if (waitForVisibility) {
      await auditRegistry(env.VERSION, tarballBytes, undefined, undefined, { waitForVisibility });
      return 'match';
    }
    return await currentRegistry(env.VERSION, tarballBytes, undefined, undefined, onPresent);
  } catch (error) {
    if (error instanceof assert.AssertionError &&
      /^(?:Invalid registry|Registry (?:metadata|bytes)|Tarball bytes|Download exceeds)/u.test(error.message)) onConflict();
    throw error;
  }
}

async function checkCI(env) {
  const result = await recordCandidateCI({ commit: env.COMMIT, repositoryId: Number(env.GITHUB_REPOSITORY_ID),
    token: env.GH_TOKEN, summaryFile: env.GITHUB_STEP_SUMMARY });
  assert(!result.blocked, 'Candidate CI has a known failure or unverified terminal state');
}

async function checkNpm(env) {
  let state = 'not-checked';
  try {
    const { tarballBytes } = await frozenFiles(env);
    state = 'unavailable';
    checkInventoryProof(env);
    await verifyTag(env, () => receipt(env, 'npm tag conflict'));
    state = await registryState(env, tarballBytes, () => receipt(env, 'npm version conflict'), () => {
      if (env.NPM_OWNED !== 'true') state = 'present';
    });
    if (state === 'match') {
      if (env.NPM_OWNED !== 'true') {
        state = 'present';
        npmDecision('match', { owned: false });
      }
      // The exact original tarball is public. Only the GitHub job needs a write.
      console.log('Existing npm package matches the original frozen artifact.');
      return;
    }
    npmDecision(state, { attempted: env.NPM_ATTEMPTED === 'true', owned: env.NPM_OWNED === 'true' });
    await appendFile(env.GITHUB_OUTPUT, 'publish=true\n');
  } finally {
    if (state !== 'match') receipt(env, 'npm version ' + state);
  }
}

export async function publishNpm(env, {
  load = frozenFiles, metadata = registryJSON, ci = checkCI, tag = verifyTag, readRegistry = registryState,
  npmVersion = () => execFileSync('npm', ['--version'], { encoding: 'utf8', timeout: 20_000 }).trim(),
  publish = (args, options) => execFileSync('npm', args, options), log = label => receipt(env, label),
  now = Date.now
} = {}) {
  let entered = false;
  try {
    checkInventoryProof(env, now());
    assert(env.NPM_ATTEMPTED === 'false', 'Earlier npm write is unresolved');
    const frozen = await load(env);
    const bootstrap = await metadata(registryPackage + '/1.0.1');
    assert(bootstrap.name === packageName && bootstrap.version === '1.0.1', 'Cannot verify the registered bootstrap version');
    const clientVersion = npmVersion();
    assert(clientVersion === '11.5.1' || isNewer(clientVersion, '11.5.1'), 'npm client lacks trusted publishing support');
    await ci(env);
    const tags = await metadata(registryTags);
    if (!isNewer(env.VERSION, tags.latest)) {
      log('npm version conflict');
      assert.fail('Release must advance the npm latest version');
    }
    const state = await readRegistry(env, frozen.tarballBytes, () => log('npm version conflict'), () => {
      log('npm version conflict');
      assert.fail('npm version appeared before publication');
    });
    assert.equal(state, 'absent', 'npm version appeared before publication');
    await tag(env, () => log('npm tag conflict'));
    checkInventoryProof(env, now());
    // The npm child receives OIDC through Actions but no GitHub API credential.
    const { GH_TOKEN, GITHUB_TOKEN, NODE_AUTH_TOKEN, NPM_TOKEN, ...publishEnv } = env;
    entered = true;
    log('npm entered write');
    publish(['publish', './' + frozen.tarball, '--ignore-scripts', '--access', 'public',
      '--registry', registry + '/', '--provenance', '--fetch-retries=0'], {
      cwd: env.RELEASE_DIR, env: publishEnv, timeout: 180_000, stdio: ['ignore', 'ignore', 'pipe']
    });
  } finally {
    if (!entered) log('npm no write');
  }
}

export function makeLatest(records, latest, version) {
  const stable = records.filter(row => !row.draft && !row.prerelease);
  assert(latest.draft === false && latest.prerelease === false &&
    stable.some(row => row.id === latest.id && row.tag_name === latest.tag_name),
  'GitHub latest Release does not match the verified inventory');
  return !stable.map(row => {
    assert(row.tag_name.startsWith('v'), 'Expected a stable GitHub Release tag');
    return isNewer(row.tag_name.slice(1), version);
  }).includes(true);
}

export async function publishGitHub(env, frozen, context, services) {
  const { list, read, registryMatch, verify, gate, create, patch, log, readLog, pause } = services;
  const tag = 'v' + env.VERSION;
  const { prior, current, scope } = context;
  const observedJob = current.find(job => job.name === 'npm');
  assert(!observedJob || observedJob.status === 'completed' && observedJob.conclusion === 'success',
    'Current GitHub job has no successful npm dependency');
  const attempts = [...prior, current];
  const checkEntry = (entry, draft) => checkGitHubRelease(entry, tag, frozen.files, frozen.notes, draft);
  let created = false, patched = false, draftUnderReview;
  async function inventory() {
    try {
      const records = await list(rows => {
        for (const row of rows.filter(item => matchesReleaseTag(item, tag))) {
          if (row.draft) draftUnderReview = row.id;
          checkEntry(row, row.draft);
        }
      });
      const matches = records.filter(row => matchesReleaseTag(row, tag));
      assert(matches.length <= 1, 'Conflicting release inventory');
      draftUnderReview = undefined;
      return { records, entry: matches[0] };
    } catch (error) {
      if (error instanceof assert.AssertionError && /conflict|differs|canonical release/u.test(error.message)) log('release inventory conflict');
      throw error;
    }
  }
  try {
    const initial = await inventory();
    let draft = initial.entry;
    const writes = await assessPublicationWrites(attempts, scope, readLog, draft?.draft ? draft.id : undefined,
      { currentRelease: true });
    assert(writes.npmConfirmed, 'Original npm job requires reconciliation');
    await registryMatch({ waitForVisibility: true });
    await verify();
    if (draft && !draft.draft) {
      assert(await verifiedReleaseOrigin(prior, scope, draft.id, readLog),
        'Existing public Release has no verified original publication attempt');
      log('release observed public', draft.id);
      return { action: 'verified', id: draft.id };
    }
    assertReleaseResume(writes, draft?.id);
    if (!draft) {
      const beforeCreate = await inventory();
      if (beforeCreate.entry) {
        log('release inventory conflict');
        assert.fail('A Release appeared before draft creation');
      }
      await registryMatch();
      await gate();
      await verify();
      created = true;
      log('release entered create');
      const url = await create();
      assert(/^https:\/\/github\.com\/devcodex-labs\/codex-bridge\/releases\/tag\/untagged-[A-Za-z0-9-]+$/u.test(url),
        'GitHub did not return the new draft URL');
      for (let attempt = 1; attempt <= 5; attempt++) {
        ({ entry: draft } = await inventory());
        if (draft) break;
        if (attempt < 5) await pause();
      }
      if (!draft?.draft || draft.html_url !== url) {
        if (draft) log('release inventory conflict');
        assert.fail('New draft could not be identified in GitHub inventory');
      }
      log('draft', draft.id);
    }
    const draftId = draft.id;
    const checkDraft = entry => {
      try {
        assert.equal(entry?.id, draftId, 'GitHub draft ID changed');
        checkEntry(entry, true);
      } catch (error) {
        log('release inventory conflict');
        throw error;
      }
    };
    const final = await inventory();
    checkDraft(final.entry);
    const latest = makeLatest(final.records, await read('/releases/latest'), env.VERSION);
    await registryMatch();
    await gate();
    await verify();
    checkDraft(await read('/releases/' + draftId));
    patched = true;
    log('release entered patch', draftId);
    const publicRelease = await patch(draftId, latest);
    try {
      assert.equal(publicRelease?.id, draftId, 'Publication returned an unexpected Release ID');
      checkEntry(publicRelease, false);
    } catch (error) {
      log('release inventory conflict');
      throw error;
    }
    log('release published', draftId);
    return { action: 'published', id: draftId };
  } finally {
    if (draftUnderReview !== undefined) log('release unverified draft', draftUnderReview);
    if (!created) log('release no write');
    if (!patched) log('release no patch');
  }
}

async function release(env) {
  const get = publicationReader(env.GH_TOKEN);
  const readLog = id => readReleaseJobLog(id, env.GH_TOKEN);
  const log = (label, id) => receipt(env, label, id);
  let frozen, context;
  try {
    frozen = await frozenFiles(env);
    context = await publicationContext(env, get, readLog);
  } catch (error) {
    log('release no write');
    log('release no patch');
    throw error;
  }
  const tag = 'v' + env.VERSION;
  const gh = args => execFileSync('gh', args, { cwd: env.RELEASE_DIR, env,
    encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const result = await publishGitHub(env, frozen, context, {
    list: async observe => (await readReleaseInventory(env.GH_TOKEN, fetch, observe)).releases,
    read: get,
    registryMatch: async ({ waitForVisibility } = {}) => {
      const state = await registryState(env, frozen.tarballBytes, () => log('release npm conflict'), undefined, waitForVisibility);
      if (state === 'absent') await auditRegistry(env.VERSION, frozen.tarballBytes);
    },
    verify: () => verifyTag(env, () => log('release tag conflict')),
    gate: () => checkCI(env),
    create: () => gh(['release', 'create', tag, '--repo', repository, '--verify-tag', '--draft', '--title',
      'Codex Bridge ' + tag, '--notes-file', 'release-notes.md', ...frozen.assets]),
    patch: (id, latest) => JSON.parse(gh(['api', '--method', 'PATCH', api + '/releases/' + id, '--field', 'draft=false',
      '--raw-field', 'tag_name=' + tag, '--raw-field', 'make_latest=' + latest])),
    log, readLog, pause: () => new Promise(resolve => setTimeout(resolve, 2000))
  });
  console.log(JSON.stringify({ ...result, url: repoUrl + '/releases/tag/' + tag }));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    assert(process.argv.length === 3, 'Expected one release step');
    assert(process.env.RUNNER_TEMP && path.isAbsolute(process.env.RUNNER_TEMP), 'Expected the hosted runner temporary directory');
    const env = { ...process.env, RELEASE_DIR: path.join(process.env.RUNNER_TEMP, 'release') };
    assertPublishJob(env);
    const steps = new Map([['npm-check', checkNpm], ['npm-publish', publishNpm], ['github-release', release]]);
    const step = steps.get(process.argv[2]);
    assert(step, 'Unknown release step');
    await step(env);
  } catch (error) {
    console.error('Release step failed: ' + (error instanceof assert.AssertionError ? error.message :
      'A required command, read or write could not be verified'));
    process.exitCode = 1;
  }
}
