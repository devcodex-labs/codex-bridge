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

export function checkRecoveryWorkflow(env, repository) {
  assert(env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_REF === 'refs/heads/main' &&
    env.GITHUB_REPOSITORY === repository && env.GITHUB_ACTIONS === 'true' &&
    env.RUNNER_ENVIRONMENT === 'github-hosted' && /^[a-f0-9]{40}$/u.test(env.GITHUB_SHA) &&
    env.GITHUB_WORKFLOW_REF === repository + '/.github/workflows/publish.yml@refs/heads/main',
  'Expected the canonical GitHub-hosted v1.2.9 recovery workflow on main');
}
