import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { parseLocalGitHubResponse, readHostedJobLog, receiptLines } from './release-evidence.mjs';

// This recovery applies only to the first, unpublished v1.2.9 tag attempt.
export const releaseRecovery = Object.freeze({
  version: '1.2.9',
  ref: 'refs/tags/v1.2.9',
  commit: 'a9db07d19f01db2de18c8dab7ba993facf12f00e',
  tagObject: '5eea3a4f43cec359e734bfd866751057d97366ad',
  runId: 51612816938,
  regressionRunId: 51610652468,
  attempt: 1
});

export const releaseWaiver = Object.freeze({
  version: '1.2.10',
  ref: 'refs/tags/v1.2.10',
  commit: '535861960c2ffc716668994b3532b04c59046d83',
  platform: 'macos-15',
  regressionRunId: 51716419928,
  cancelledJobs: Object.freeze([159872464948, 159879252123])
});

export const waiverTagMessage = 'Codex Bridge v1.2.10\n\nApple Silicon (macos-15) was not tested for this release. ' +
  'The one-time exception covers pre-test cancellations in GitHub Actions run 51716419928 (jobs 159872464948 and 159879252123).';

const waiverPrefix = 'Codex-Bridge-Apple-Silicon-Waiver-V1: ';
const positiveId = value => Number.isSafeInteger(value) && value > 0;

export function waiverScope(ref, commit, run, jobs) {
  assert(/^refs\/tags\/v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.test(ref) &&
    /^[a-f0-9]{40}$/u.test(commit) && positiveId(run) && Array.isArray(jobs) && jobs.length === 2 &&
    jobs.every(positiveId) && jobs[0] !== jobs[1], 'Invalid scoped Apple Silicon waiver authorization');
  return [ref.slice('refs/tags/'.length), commit, run, ...jobs].join(':');
}

export function waiverAnnotation(ref, commit, run, jobs, authorizationRun) {
  waiverScope(ref, commit, run, jobs);
  assert(positiveId(authorizationRun), 'Missing independent Apple Silicon authorization run');
  return waiverPrefix + JSON.stringify({ ref, commit, run, attempts: [1, 2], jobs, authorizationRun });
}

export function readWaiverAnnotation(message, ref, commit) {
  const lines = message.trimEnd().split('\n');
  const markers = lines.filter(line => line.includes('Codex-Bridge-Apple-Silicon-Waiver'));
  if (!markers.length) return null;
  assert(markers.length === 1 && markers[0].startsWith(waiverPrefix), 'Invalid or repeated Apple Silicon waiver annotation');
  let data;
  try { data = JSON.parse(markers[0].slice(waiverPrefix.length)); } catch { assert.fail('Invalid Apple Silicon waiver annotation'); }
  assert(data && markers[0] === waiverAnnotation(ref, commit, data.run, data.jobs, data.authorizationRun),
    'Waiver authorization does not match the candidate, tag and exact attempt scope');
  return data;
}

export function waiverReleaseNotes(version, run) {
  assert(/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.test(version) && positiveId(run));
  return '\n### Release verification\n\nApple Silicon was not tested for v' + version +
    '. The one-time exception covers two pre-test cancellations in [CI ' + run +
    '](https://github.com/devcodex-labs/codex-bridge/actions/runs/' + run +
    '). Ubuntu, Windows and macOS Intel passed for the released source.\n';
}

// Use the existing gh authentication without exporting or inspecting it.
export async function localGitHubRead(resource) {
  const url = new URL(resource, 'https://api.github.com');
  assert(url.origin === 'https://api.github.com' && !url.username && !url.password && !url.hash);
  const bytes = execFileSync('gh', ['api', '--method', 'GET', '--include', url.pathname + url.search], {
    timeout: 30_000, maxBuffer: (/\/actions\/artifacts\/\d+\/zip$/u.test(url.pathname) ? 65 : 8) * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return parseLocalGitHubResponse(bytes);
}

export function readReleaseJobLog(id, token) {
  assert(positiveId(id), 'Invalid original publication job ID');
  if (token !== undefined) return readHostedJobLog(id, token).then(bytes => bytes.toString('utf8'));
  return execFileSync('gh', ['api', '--method', 'GET', 'repos/devcodex-labs/codex-bridge/actions/jobs/' + id + '/logs'], {
    timeout: 25_000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
  });
}

export { parseLocalGitHubResponse, receiptLines } from './release-evidence.mjs';

export function assertGuardedTag(log, { runId, commit, tagObject, tag }) {
  const prefix = 'Verified Bridge guarded release v1 ';
  const receipts = receiptLines(log).filter(line => line.startsWith(prefix));
  assert(receipts.length === 1 && receipts[0] === prefix + [runId, commit, tagObject, tag.slice(1)].join(':'),
    'Original publication guard did not verify this tag object');
}

export function checkRecoveryWorkflow(env, repository) {
  assert(env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_REF === 'refs/heads/main' &&
    env.GITHUB_REPOSITORY === repository && env.GITHUB_ACTIONS === 'true' &&
    env.RUNNER_ENVIRONMENT === 'github-hosted' && /^[a-f0-9]{40}$/u.test(env.GITHUB_SHA) &&
    env.GITHUB_WORKFLOW_REF === repository + '/.github/workflows/publish.yml@refs/heads/main',
  'Expected the canonical GitHub-hosted recovery or waiver workflow on main');
}
