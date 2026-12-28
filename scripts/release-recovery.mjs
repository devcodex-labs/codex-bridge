import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { parseLocalGitHubResponse, readHostedJobLog, receiptLines } from './release-evidence.mjs';

const positiveId = value => Number.isSafeInteger(value) && value > 0;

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
