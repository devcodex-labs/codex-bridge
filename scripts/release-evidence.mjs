import assert from 'node:assert/strict';

const positiveId = value => Number.isSafeInteger(value) && value > 0;
const shaPattern = /^[a-f0-9]{40}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
const repository = 'devcodex-labs/codex-bridge';
const repoApi = 'https://api.github.com/repos/' + repository;

export async function readHostedJobLog(id, token, request = fetch) {
  assert(positiveId(Number(id)) && String(Number(id)) === String(id) && typeof token === 'string' && token.trim(),
    'Invalid authenticated publication log request');
  const signal = AbortSignal.timeout(25_000);
  let response = await request(repoApi + '/actions/jobs/' + id + '/logs', {
    method: 'GET', redirect: 'manual', signal,
    headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' }
  });
  if (response.status === 302) {
    const location = response.headers.get('location');
    assert(URL.canParse(location ?? ''), 'Missing publication log storage destination');
    const url = new URL(location);
    assert(url.protocol === 'https:' && !url.username && !url.password && !url.hash && !url.port &&
      (url.hostname.endsWith('.blob.core.windows.net') || url.hostname.endsWith('.actions.githubusercontent.com')),
    'Unexpected publication log storage destination');
    response = await request(url.href, { method: 'GET', redirect: 'error', signal });
  }
  assert(response.status === 200 && response.body, 'Publication log could not be read');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    assert(size <= 8 * 1024 * 1024, 'Publication log exceeds the size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function matchesReleaseTag(release, tag) {
  return release.tag_name === tag || release.name === tag || release.name === 'Codex Bridge ' + tag;
}

export function releaseInventory(observe = () => {}) {
  const records = new Map();
  return {
    get records() { return [...records.values()]; },
    add(page) {
      assert(Array.isArray(page), 'Invalid GitHub release page');
      const valid = page.filter(release => release && positiveId(release.id) &&
        typeof release.tag_name === 'string' && release.tag_name.length > 0 &&
        (release.name === null || typeof release.name === 'string') &&
        typeof release.draft === 'boolean' && typeof release.prerelease === 'boolean');
      // A malformed or overlapping page cannot prove absence. Its valid rows
      // can still show a conflict that would be hidden by a later empty page.
      observe(valid);
      assert(page.length <= 100, 'Invalid GitHub release page');
      assert(valid.length === page.length, 'Invalid GitHub release record');
      for (const release of valid) {
        assert(!records.has(release.id), 'Invalid or overlapping GitHub release page');
        records.set(release.id, release);
      }
    }
  };
}

export function releasePageBoundary(link, page, size, repoId, previous = { last: null, linked: false }) {
  const { last: previousLast, linked } = previous;
  assert((previousLast === null || positiveId(previousLast)) && typeof linked === 'boolean',
    'Invalid preceding release pagination evidence');
  assert(link === null || /^<[^<>]+>; rel="(?:first|prev|next|last)"(?:,\s*<[^<>]+>; rel="(?:first|prev|next|last)")*$/u.test(link),
    'Invalid GitHub release pagination header');
  const relations = new Map();
  for (const [, target, relation] of (link ?? '').matchAll(/<([^<>]+)>; rel="(first|prev|next|last)"/gu)) {
    assert(!relations.has(relation), 'Ambiguous GitHub release pagination');
    const url = new URL(target);
    const number = Number(url.searchParams.get('page'));
    assert(url.origin === 'https://api.github.com' && !url.username && !url.password && !url.hash &&
      ['/repos/' + repository + '/releases', '/repositories/' + repoId + '/releases'].includes(url.pathname) &&
      [...url.searchParams.keys()].sort().join(',') === 'page,per_page' && url.searchParams.get('per_page') === '100' &&
      positiveId(number) && url.searchParams.get('page') === String(number) &&
      (relation === 'next' ? number === page + 1 : relation === 'prev' ? number === page - 1 :
        relation === 'first' ? number === 1 : number >= page - Number(size === 0)),
    'Unexpected GitHub release pagination target');
    relations.set(relation, number);
  }
  const next = relations.get('next'), declaredLast = relations.get('last');
  const last = declaredLast ?? previousLast;
  assert(size > 0 || (!linked && next === undefined), 'Empty GitHub release page contradicts a next link');
  assert((previousLast === null || declaredLast === undefined || previousLast === declaredLast) &&
    (last === null || (next === undefined ? page <= last + Number(size === 0) : next <= last)) &&
    (declaredLast === undefined || next !== undefined || declaredLast <= page || size === 100) &&
    (last === null || page > last || size > 0),
    'Contradictory GitHub release pagination');
  // Read canonical pages in sequence. A full page or a previously declared
  // later page still needs another read when the current response omits Link.
  return { next: next !== undefined || size === 100 || (last !== null && page < last), last, linked: next !== undefined };
}

export function parseLocalGitHubResponse(bytes) {
  const crlf = bytes.indexOf('\r\n\r\n');
  const lf = bytes.indexOf('\n\n');
  const windows = crlf >= 0 && (lf < 0 || crlf < lf);
  const separator = windows ? crlf : lf;
  const header = bytes.subarray(0, separator).toString('utf8').split(/\r?\n/u);
  assert(separator > 0 && /^HTTP\/\S+ 200(?: |$)/u.test(header.shift()), 'Unverified GitHub response');
  const headers = new Headers(header.map(line => {
    const colon = line.indexOf(':');
    assert(colon > 0, 'Malformed GitHub response header');
    return [line.slice(0, colon), line.slice(colon + 1).trim()];
  }));
  return new Response(bytes.subarray(separator + (windows ? 4 : 2)), { headers });
}

export async function verifyPublicationHistory(runId, commit, count, read, knownAttempts) {
  assert(positiveId(Number(runId)) && shaPattern.test(commit) && Number.isSafeInteger(count) && count >= 0 && count <= 10,
    'Invalid publication job history scope');
  if (!count) return [];
  const base = '/actions/runs/' + runId;
  const relevant = new Set(['guard', 'build', 'release-inventory', 'npm', 'release', 'publication-gate']);
  const canonicalJobs = [], ids = new Set();
  let total;
  for (let page = 1; page <= 5; page++) {
    const data = await read(base + '/jobs?filter=all&per_page=100&page=' + page);
    total ??= data.total_count;
    assert(Number.isSafeInteger(total) && total >= 0 && total <= 500 && data.total_count === total &&
      Array.isArray(data.jobs) && data.jobs.length === Math.min(100, total - canonicalJobs.length),
    'Incomplete canonical publication job history');
    for (const job of data.jobs) {
      assert(positiveId(job.id) && !ids.has(job.id) && job.run_id === Number(runId) && job.head_sha === commit &&
        positiveId(job.run_attempt), 'Unverified canonical publication job identity');
      ids.add(job.id);
      canonicalJobs.push(job);
    }
    if (canonicalJobs.length === total) break;
  }
  const attempts = [];
  let buildSucceeded = false;
  for (let attempt = 1; attempt <= count; attempt++) {
    const data = knownAttempts?.[attempt - 1] ?? await read(base + '/attempts/' + attempt + '/jobs?per_page=100');
    assert(Array.isArray(data.jobs) && data.jobs.length === data.total_count && data.total_count <= 100,
      'Incomplete attempt publication job history');
    const rows = data.jobs.filter(job => relevant.has(job.name));
    assert(rows.every(job => job.status === 'completed') && new Set(rows.map(job => job.name)).size === rows.length,
      'Publication job history is ambiguous or incomplete');
    assert.deepEqual(jobEvidence(rows), jobEvidence(canonicalJobs.filter(job => job.run_attempt === attempt && relevant.has(job.name))),
      'Publication job history disagrees with canonical evidence');
    const build = rows.find(job => job.name === 'build');
    if (build) buildSucceeded = build.conclusion === 'success';
    const needsInventory = buildSucceeded && (build || rows.some(job => job.name === 'npm' && job.conclusion === 'skipped'));
    assert(!needsInventory || rows.some(job => job.name === 'release-inventory'),
      'Successful publishing attempt has no required release inventory job evidence');
    attempts.push({ total_count: rows.length, jobs: rows });
  }
  return attempts;
}

export function receiptLines(log) {
  return log.split('\n').filter(line => /^\d{4}-\d{2}-\d{2}T/u.test(line))
    .map(line => line.replace(/^[^ ]+ |\r$/gu, ''));
}

export function npmWriteMayHaveRun(job) {
  assert(job.status === 'completed' && Array.isArray(job.steps), 'Invalid npm step history');
  const writes = job.steps.filter(step => step.name === 'Publish through npm OIDC');
  const preflight = job.steps.filter(step => step.name === 'Verify frozen files and check npm publication');
  assert(writes.length <= 1 && preflight.length <= 1, 'Ambiguous npm write step');
  if (job.conclusion === 'success') {
    assert(preflight[0]?.status === 'completed' && preflight[0].conclusion === 'success' &&
      writes[0]?.status === 'completed' && ['success', 'skipped'].includes(writes[0].conclusion),
    'Successful npm job lacks consistent verification and publication steps');
    // A successful reconciliation also observed the version and bars a new write if it disappears.
    return true;
  }
  if (job.conclusion === 'skipped') {
    assert((job.runner_id == null || job.runner_id === 0) &&
      [...writes, ...preflight].every(step => step.status === 'completed' && step.conclusion === 'skipped'),
      'Skipped npm job contradicts its write step');
    return false;
  }
  if (preflight[0]?.status === 'completed' && preflight[0].conclusion === 'success' &&
    writes[0]?.status === 'completed' && writes[0].conclusion === 'skipped') return true;
  // Missing evidence consumes the attempt unless the prerequisite definitively failed.
  return writes.length ? writes[0].status !== 'completed' || writes[0].conclusion !== 'skipped' :
    preflight[0]?.status !== 'completed' || preflight[0].conclusion !== 'failure';
}

const blockedPrerequisite = job => job?.status === 'completed' &&
  ['skipped', 'failure', 'cancelled'].includes(job.conclusion);
const neverAssigned = job => (job.runner_id === null || job.runner_id === 0) &&
  Array.isArray(job.steps) && job.steps.length === 0;
const npmPrerequisite = jobs => ['release-inventory', 'build', 'guard']
  .map(name => jobs.find(job => job.name === name)).find(Boolean);

export function assertNpmRegistryClear(lines) {
  assert(!lines.some(line => /^Verified Bridge npm (version|tag) conflict v1 /u.test(line)),
    'An earlier npm job observed a conflicting version');
  assert(!lines.some(line => line.startsWith('Verified Bridge npm version present v1 ')),
    'An earlier npm job observed an existing version without confirmed ownership');
}

export function npmJobEvidence(job, lines, binding, priorWrite) {
  const possibleWrite = npmWriteMayHaveRun(job);
  assert(lines.length, 'Original npm job log is empty or unverifiable');
  assertNpmRegistryClear(lines);
  const preflight = job.steps.find(step => step.name === 'Verify frozen files and check npm publication');
  const writeStep = job.steps.find(step => step.name === 'Publish through npm OIDC' && step.status === 'completed');
  const interrupted = preflight ? preflight.status !== 'completed' || !['success', 'skipped'].includes(preflight.conclusion) :
    !possibleWrite;
  const observations = lines.filter(line => /^Verified Bridge npm version (absent|unavailable|not-checked) v1 /u.test(line));
  const originalAbsence = observations[0] === 'Verified Bridge npm version absent v1 ' + binding;
  const unavailable = observations[0] === 'Verified Bridge npm version unavailable v1 ' + binding;
  const notChecked = observations[0] === 'Verified Bridge npm version not-checked v1 ' + binding;
  assert(observations.length <= 1 && (!observations.length || originalAbsence || unavailable || notChecked),
    'Original npm Registry observation conflicts with the publication');
  if (notChecked) assert(preflight?.status === 'completed' && preflight.conclusion === 'failure' &&
    writeStep?.conclusion === 'skipped' && !possibleWrite, 'Original npm local preflight conflicts with its write step');
  if (interrupted) {
    const stoppedBeforeCheck = preflight?.status === 'completed' && preflight.conclusion === 'skipped' &&
      writeStep?.conclusion === 'skipped';
    assert(stoppedBeforeCheck && !observations.length || observations.length === 1 && (originalAbsence || !possibleWrite && (unavailable || notChecked)) ||
      observations.length === 0 && priorWrite === true, 'Earlier npm Registry check provides no conclusive version evidence');
  }
  const wrote = 'Verified Bridge npm entered write v1 ';
  const none = 'Verified Bridge npm no write v1 ';
  const receipts = lines.filter(line => line.startsWith(wrote) || line.startsWith(none));
  const confirmedWrite = writeStep?.conclusion === 'success';
  const entered = receipts[0] === wrote + binding;
  const stoodDown = receipts[0] === none + binding;
  assert(receipts.length <= 1 && (!receipts.length || entered && possibleWrite && writeStep?.conclusion !== 'skipped' ||
    stoodDown && job.conclusion !== 'success' && !confirmedWrite), 'Original npm write receipt conflicts with the frozen publication');
  assert(!confirmedWrite || entered, 'Successful original npm write lacks its receipt');
  if (originalAbsence && writeStep?.conclusion === 'skipped') {
    assert(job.conclusion !== 'success', 'Successful npm reconciliation contradicts an absent version receipt');
  }
  const mayHaveWritten = possibleWrite && !stoodDown && !(originalAbsence && writeStep?.conclusion === 'skipped');
  const reconciled = job.conclusion === 'success' && writeStep?.conclusion === 'skipped';
  return { entered, originalAbsence, confirmedWrite, mayHaveWritten, reconciled,
    unrecoverable: mayHaveWritten && !entered && !reconciled };
}

async function npmAttemptEvidence(jobs, scope, readLog) {
  const npm = jobs.filter(job => job.name === 'npm');
  assert(npm.length <= 1, 'Ambiguous npm job history');
  const [job] = npm;
  if (!job || !scope || !readLog || job.conclusion === 'skipped') {
    const releaseOnly = jobs.some(row => row.name === 'release' && row.conclusion !== 'skipped') &&
      !jobs.some(row => ['guard', 'build', 'release-inventory'].includes(row.name)) && scope?.npmSucceeded;
    const mayHaveWritten = job ? !neverAssigned(job) && npmWriteMayHaveRun(job) :
      !releaseOnly && !blockedPrerequisite(npmPrerequisite(jobs));
    return { mayHaveWritten, unresolvedWrite: mayHaveWritten };
  }
  if (neverAssigned(job) && job.conclusion !== 'success') return { mayHaveWritten: false, unresolvedWrite: false };
  assert(positiveId(job.id), 'Missing original npm job identity');
  const binding = [scope.runId, job.run_attempt, scope.commit, scope.tagObject, scope.artifactId, scope.freezeDigest].join(':');
  return npmJobEvidence(job, receiptLines(await readLog(job.id)), binding, scope.priorWrite);
}

export async function checkPriorGuard(jobs, readLog) {
  const guards = jobs.filter(job => job.name === 'guard' && !['success', 'skipped'].includes(job.conclusion));
  assert(guards.length <= 1, 'Ambiguous earlier publication guard');
  const [job] = guards;
  if (!job || neverAssigned(job)) return;
  assert(job.status === 'completed' && Number.isSafeInteger(job.id) && job.id > 0, 'Unverified earlier publication guard');
  const lines = receiptLines(await readLog(job.id));
  assert(lines.length && !lines.some(line => line.startsWith('Verified Bridge guard publication conflict v1 ')),
    'Earlier publication guard is unverified or observed a conflict');
}

export async function checkPriorInventory(jobs, readLog) {
  const inventories = jobs.filter(job => job.name === 'release-inventory');
  assert(inventories.length <= 1, 'Ambiguous earlier release inventory job');
  const [job] = inventories;
  if (!job || neverAssigned(job)) return;
  assert(job.status === 'completed' && Number.isSafeInteger(job.id) && job.id > 0, 'Unverified earlier release inventory job');
  const lines = receiptLines(await readLog(job.id));
  assert(lines.length && !lines.some(line => line.startsWith('Verified Bridge inventory conflict v1 ')),
    'Earlier release inventory is unverified or observed a conflicting GitHub Release');
}

function assertReleaseConflictFree(lines) {
  for (const [kind, object] of [['npm', 'npm package'], ['tag', 'tag'], ['inventory', 'GitHub Release']]) {
    assert(!lines.some(line => line.startsWith('Verified Bridge release ' + kind + ' conflict v1 ')),
      'An earlier GitHub Release job observed a conflicting ' + object);
  }
}

const observedPublicRelease = 'Verified Bridge release observed public v1 ';

async function releaseAttempt(job, scope, draftId, readLog) {
  if (!job.id) return { create: 'unknown', publish: 'unknown', reason: 'Missing original Release job evidence' };
  const writes = job.steps?.filter(step => step.name === 'Publish GitHub Release from the frozen build') ?? [];
  assert(writes.length <= 1, 'Ambiguous original GitHub Release write step');
  const skipped = writes[0]?.status === 'completed' && writes[0].conclusion === 'skipped';
  if (job.conclusion === 'skipped' || neverAssigned(job) && job.conclusion !== 'success') {
    assert((job.runner_id == null || job.runner_id === 0) && (!writes.length || skipped),
      'Skipped GitHub Release job contradicts its original execution records');
    return {};
  }
  assert(positiveId(scope.artifactId) && digestPattern.test(scope.freezeDigest) && positiveId(job.id),
    'Cannot establish original GitHub Release write scope');
  assert(skipped || job.npmSucceeded, 'Missing successful original npm job for the Release');
  const binding = [scope.runId, job.run_attempt, scope.commit, scope.tagObject, scope.artifactId, scope.freezeDigest].join(':');
  return releaseWriteState(receiptLines(await readLog(job.id)), binding, draftId, skipped);
}

function releaseWriteState(log, binding, draftId, skipped) {
  const receipt = (label, suffix = '') => 'Verified Bridge ' + label + ' v1 ' + binding + suffix;
  const lines = log.filter(line => line.startsWith(observedPublicRelease) ||
    /^Verified Bridge (draft|release (?:no (?:write|patch)|entered (?:create|patch)|(?:npm|tag|inventory) conflict|unverified draft|published)) v1 /u.test(line));
  assertReleaseConflictFree(lines);
  if (skipped) {
    assert(log.length && !lines.length, 'Skipped GitHub Release write step contradicts its receipt or has no verified log');
    return {};
  }
  if (lines.some(line => line.startsWith(observedPublicRelease))) {
    return { create: 'unknown', publish: 'unknown', reason: 'Earlier observed public Release requires reconciliation' };
  }
  const noWrite = receipt('release no write'), noPatch = receipt('release no patch');
  if (lines.length === 2 && lines[0] === noWrite && lines[1] === noPatch) return {};
  const enteredCreate = receipt('release entered create'), enteredPatch = receipt('release entered patch', ':' + draftId);
  if (lines.length === 2 && lines[0] === enteredCreate && lines[1] === noPatch) {
    return { create: 'unknown', reason: 'An earlier GitHub Release write remains unresolved' };
  }
  if (lines.length === 2 && lines[0] === enteredPatch && lines[1] === noWrite) {
    return { publish: 'unknown', reason: 'An earlier GitHub Release publish request remains unresolved' };
  }
  if (lines.some(line => line.startsWith('Verified Bridge release unverified draft v1 '))) {
    if (draftId !== undefined && lines.length === 3 && lines[0] === receipt('release unverified draft', ':' + draftId) &&
        lines[1] === noWrite && lines[2] === noPatch) return {};
    return { create: 'unknown', publish: 'unknown', reason: 'An earlier GitHub draft has unverified provenance' };
  }
  if (draftId !== undefined && lines[0] === enteredCreate &&
      lines[1] === receipt('draft', ':' + draftId)) {
    return { create: 'matched', publish: lines.length === 3 && lines[2] === noPatch ? undefined : 'unknown' };
  }
  return { create: 'unknown', publish: 'unknown', reason: draftId === undefined ?
    'An earlier GitHub Release write remains unresolved' : 'An earlier GitHub Release publish request remains unresolved or receipts conflict' };
}

function mergeReleaseAttempt(history, result) {
  const create = history.create === 'unknown' || result.create === 'unknown' ? 'unknown' :
    result.create ?? history.create;
  if (history.create === 'matched' && result.create === 'matched') {
    return { create: 'unknown', publish: 'unknown', reason: 'Existing draft has no unique receipt from the original release job' };
  }
  return { create, publish: result.publish ?? history.publish, reason: history.reason ?? result.reason };
}

export async function assessPublicationWrites(attempts, scope, readLog, draftId, { currentRelease = false } = {}) {
  let history = { npm: 'unexecuted', create: 'unexecuted', publish: 'unexecuted' };
  let npmSucceeded = false, npmEntered = false, npmOwned = false, npmConfirmed = false, npmUnknown = false, npmAttempt;
  for (const [index, jobs] of attempts.entries()) {
    const activeRelease = currentRelease && index === attempts.length - 1;
    await checkPriorGuard(jobs, readLog);
    await checkPriorInventory(jobs, readLog);
    const npm = jobs.find(job => job.name === 'npm');
    const npmEvidence = await npmAttemptEvidence(jobs, { ...scope, npmSucceeded, priorWrite: npmEntered }, async id => {
      try { return await readLog(id); }
      catch { throw new Error('Original npm job log could not be verified'); }
    });
    if (npmEvidence.entered) {
      assert(!npmEntered && npmEvidence.originalAbsence, 'Multiple or unscoped original npm write receipts');
      npmEntered = true;
      npmOwned = true;
      npmAttempt = npm.run_attempt;
      npmConfirmed = npmEvidence.confirmedWrite;
    }
    if (npmEvidence.reconciled) {
      assert(npmOwned && !npmUnknown, 'npm reconciliation has no original write');
      npmConfirmed = true;
    }
    npmUnknown ||= !!(npmEvidence.unrecoverable ?? npmEvidence.unresolvedWrite);
    if (npm && npm.conclusion !== 'skipped') npmSucceeded = npm.conclusion === 'success';
    if (activeRelease) continue;
    const release = jobs.find(job => job.name === 'release');
    // Only an observed failed prerequisite can prove a missing dependent job
    // could not write. Sparse attempt and all-jobs responses cannot prove what
    // a retry selected, even when both responses agree.
    const stopped = blockedPrerequisite(npm ?? npmPrerequisite(jobs));
    const result = release ? await releaseAttempt({ ...release, npmSucceeded }, scope, draftId, readLog) :
      stopped ? {} : await releaseAttempt({}, scope, draftId, readLog);
    history = { ...mergeReleaseAttempt(history, result), npm: npmEvidence.mayHaveWritten ? 'unknown' : history.npm };
  }
  return { ...history, npmEntered, npmOwned: npmOwned && !npmUnknown, npmConfirmed: npmConfirmed && !npmUnknown,
    npmUnknown, npmAttempt };
}

export function assertReleaseResume(history, draftId) {
  if (draftId === undefined) assert(history.create === 'unexecuted' && history.publish === 'unexecuted',
    history.reason ?? 'An earlier GitHub Release write remains unresolved');
  else {
    assert(history.create === 'matched', history.reason ?? 'Existing draft has no unique receipt from the original release job');
    assert(history.publish === 'unexecuted', history.reason ?? 'An earlier GitHub Release publish request remains unresolved or receipts conflict');
  }
}

export async function verifiedReleaseOrigin(attempts, scope, releaseId, readLog) {
  assert(positiveId(releaseId), 'Invalid published GitHub Release ID');
  let createdAttempt, publishedAttempt, patchedAttempt, logsComplete = true;
  for (const jobs of attempts) {
    await checkPriorGuard(jobs, readLog);
    await checkPriorInventory(jobs, readLog);
    const job = jobs.find(row => row.name === 'release');
    if (!job) {
      if (!blockedPrerequisite(jobs.find(row => row.name === 'npm') ?? npmPrerequisite(jobs))) logsComplete = false;
      continue;
    }
    const write = job.steps?.filter(step => step.name === 'Publish GitHub Release from the frozen build') ?? [];
    assert(write.length <= 1, 'Ambiguous GitHub Release audit step');
    if (job.conclusion === 'skipped' || neverAssigned(job) && job.conclusion !== 'success') {
      assert((job.runner_id ?? 0) === 0 && write.every(step => step.status === 'completed' && step.conclusion === 'skipped'),
        'Skipped Release job contradicts its audit evidence');
      continue;
    }
    const binding = [scope.runId, job.run_attempt, scope.commit, scope.tagObject, scope.artifactId, scope.freezeDigest].join(':');
    const lines = receiptLines(await readLog(job.id));
    if (!lines.length) logsComplete = false;
    assertReleaseConflictFree(lines);
    const draft = lines.filter(line => line.startsWith('Verified Bridge draft v1 '));
    const published = lines.filter(line => line.startsWith('Verified Bridge release published v1 '));
    const observed = lines.filter(line => line.startsWith(observedPublicRelease));
    assert(!observed.length || observed.length === 1 && observed[0] === observedPublicRelease + binding + ':' + releaseId &&
      !draft.length && !published.length, 'Earlier observed public Release conflicts with the published Release');
    const patch = lines.filter(line => line.startsWith('Verified Bridge release entered patch v1 '));
    if (patch.length) {
      assert(!patchedAttempt && patch.length === 1 && patch[0] ===
        'Verified Bridge release entered patch v1 ' + binding + ':' + releaseId &&
        write.length === 1 && write[0].conclusion !== 'skipped',
      'Original GitHub publication attempt does not identify the published Release');
      patchedAttempt = job.run_attempt;
    }
    if (draft.length && patch.length) assert(lines.indexOf(draft[0]) < lines.indexOf(patch[0]),
      'GitHub PATCH precedes the original draft receipt');
    if (!published.length && !patch.length) {
      const skipped = write[0]?.status === 'completed' && write[0].conclusion === 'skipped';
      const result = releaseWriteState(lines.filter(line => !line.startsWith(observedPublicRelease)), binding, releaseId, skipped);
      if (result.create === 'unknown' || result.publish === 'unknown') logsComplete = false;
    }
    if (!draft.length && !published.length) continue;
    assert(write.length === 1 && write[0].status === 'completed' && write[0].conclusion !== 'skipped',
    'A Release receipt conflicts with its job evidence');
    if (draft.length) {
      const marker = 'Verified Bridge release entered create v1 ' + binding;
      assert(!createdAttempt && draft.length === 1 && draft[0] === 'Verified Bridge draft v1 ' + binding + ':' + releaseId &&
        lines.indexOf(marker) >= 0 && lines.indexOf(marker) < lines.indexOf(draft[0]),
      'Original GitHub draft receipt does not identify the published Release');
      createdAttempt = job.run_attempt;
    }
    if (published.length) {
      const marker = 'Verified Bridge release entered patch v1 ' + binding + ':' + releaseId;
      assert(createdAttempt && !publishedAttempt && published.length === 1 &&
        published[0] === 'Verified Bridge release published v1 ' + binding + ':' + releaseId &&
        lines.indexOf(marker) >= 0 && lines.indexOf(marker) < lines.indexOf(published[0]) &&
        (!draft.length || lines.indexOf(draft[0]) < lines.indexOf(marker)),
      'Original GitHub publication receipt does not identify the published Release');
      publishedAttempt = job.run_attempt;
    }
  }
  if (logsComplete && createdAttempt && patchedAttempt && createdAttempt <= patchedAttempt) {
    return publishedAttempt ? { releaseId, createdAttempt, publishedAttempt } :
      { releaseId, createdAttempt, patchedAttempt, reconciled: true };
  }
}

function jobEvidence(jobs) {
  return jobs.map(job => ({
    id: job.id, name: job.name, status: job.status, conclusion: job.conclusion, run_id: job.run_id, run_attempt: job.run_attempt,
    head_sha: job.head_sha, check_run_url: job.check_run_url, labels: job.labels, started_at: job.started_at,
    completed_at: job.completed_at, steps: job.steps?.map(step => ({
      name: step.name, number: step.number, status: step.status, conclusion: step.conclusion
    })), runner_id: job.runner_id, runner_name: job.runner_name,
    runner_group_id: job.runner_group_id, runner_group_name: job.runner_group_name
  })).sort((a, b) => a.id - b.id);
}
