import assert from 'node:assert/strict';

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

export function checkRecoveryWorkflow(env, repository) {
  assert(env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_REF === 'refs/heads/main' &&
    env.GITHUB_REPOSITORY === repository && env.GITHUB_ACTIONS === 'true' &&
    env.RUNNER_ENVIRONMENT === 'github-hosted' && /^[a-f0-9]{40}$/u.test(env.GITHUB_SHA) &&
    env.GITHUB_WORKFLOW_REF === repository + '/.github/workflows/publish.yml@refs/heads/main',
  'Expected the canonical GitHub-hosted recovery or waiver workflow on main');
}
