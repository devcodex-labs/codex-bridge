# Contributing

## Local checks

Use Node.js 22.13 or later. On Windows use PowerShell 7.2 or later. The macOS launcher tests need a working `/usr/bin/cc` to compile a fixture and `/usr/bin/plutil` to check its service description. These test prerequisites do not apply to ordinary use. From the checkout, install from the committed lockfile and run the regression suites.

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

`npm test` runs the suites listed in [package.json](package.json), including G01 marker and MCP tests. For focused checks use `npm run test:core`, `npm run test:integration` or `npm run test:mcp`. Check top-level help with `node scripts/cli.mjs --help` from source or `codex-bridge --help` after installation. Subcommands reject `--help`.

The Windows CRLF packaging check is separate. Set `BRIDGE_TEST_BUNDLED_NODE_MODULES` to the absolute path of an existing lock-matched production `node_modules` directory, then run `node --test tests/windows-npm-package.test.mjs` on Windows. It tests the committed checkout and skips without those prerequisites.

The [regression workflow](.github/workflows/verify.yml) runs on pushes and pull requests to `main` on Ubuntu, Windows and macOS Intel. It runs `npm test` and separate native checks using the stable Codex CLI resolved once for the matrix. Run the [Apple Silicon workflow](.github/workflows/verify-apple-silicon.yml) manually for the same macOS checks on ARM64. It is separate from main CI and the release gate. Earlier Apple Silicon jobs remain visible as historical evidence. Report environment, passes, failures and skips. Use isolated configurations and synthetic data. [Support matrix](docs/support-matrix.md)

For onboarding acceptance, have someone new follow only the published guides to connect and diagnose one failure. Record the platform, build, local status, host readiness and original read-only output and completion separately. Keep private details out of the repository. Simulations cannot establish this result.

## Maintainer workflow

1. Work directly on `main`. Run `git status --short --branch` to confirm the branch and a clean worktree before editing. Keep commits focused and leave unrelated files unchanged.
2. Update the corresponding English and Chinese pages together when changing documented behavior. For user-visible changes, update [Unreleased](CHANGELOG.md#unreleased).
3. Run the relevant checks from [Local checks](#local-checks) and run `git diff --check`. Review the diff, record the results, then commit and push to `main` when authorized.
4. Check CI results for the exact pushed main commit when available. Do not block unrelated local work solely while CI is running; resolve failures relevant to the change before treating that commit as validated or proceeding through release gates.

## External contributions

External contributors can open a pull request targeting `main`. Include the change's scope, test results, limitations and any native compatibility impact.

Keep private `config.json` and legacy `config.local.json`, credentials, private identifiers, raw logs and local evidence out of Git. Share a redacted reproduction or summary through an authorized channel. Use synthetic paths and IDs in examples.

The repository source code is licensed under the [MIT License](LICENSE).

## npm releases

The GitHub-only `v1.0.0` release, tag and assets stay in place. The first public npm version, `@devcodex/codex-bridge@1.0.1`, is a one-time bootstrap. Use an account authorized to publish for the npm organization `devcodex`. The GitHub repository remains `devcodex-labs/codex-bridge`. For that historical bootstrap, the maintainer first approves the commit and frozen tarball, publishes that tarball interactively with their npm account and 2FA, then verifies install from the registry and compares its digest. npm requires an existing package before a trusted publisher can be configured. After separate release approval, create the `v1.0.1` GitHub release with that same tarball, checksum and [license notes](docs/release-licenses.md). The automatic workflow refuses versions through `1.0.1`; a later rerun cannot publish the bootstrap.

### Build and verify a tarball

From a checkout of the exact reviewed commit, confirm a clean worktree and use Git lock bytes (check out with `core.autocrlf=false`). Use Windows for the installed shim checks. Choose distinct new directories outside the checkout; the verification script uses direct children of `RUNNER_TEMP`.

```powershell
git clone -c core.autocrlf=false --branch main https://github.com/devcodex-labs/codex-bridge.git
cd codex-bridge
$commit = Read-Host 'Reviewed full commit SHA'
git switch --detach $commit
$env:RUNNER_TEMP = [System.IO.Directory]::CreateTempSubdirectory('bridge-release-').FullName
$stage = Join-Path $env:RUNNER_TEMP 'stage'
$output = Join-Path $env:RUNNER_TEMP 'artifact'
node scripts/prepare-package.mjs $stage
```

In the new stage, install locked production dependencies with `npm ci --omit=dev --ignore-scripts --no-audit --no-fund --registry https://registry.npmjs.org/`. Return to the checkout, read the reviewed version with `$version = (Get-Content -Raw package.json | ConvertFrom-Json).version`, then run `node scripts/release-package.mjs pack $stage $output $version`. It packs offline, verifies files, installs in an isolated prefix and cache, and checks both Windows shims and installed integrity. It emits `devcodex-codex-bridge-<version>.tgz`, the checksum, license notes and release body. Only these first three files are GitHub assets. The release notes go in the body; the internal checksums and verification prefix stay local.

### Enable GitHub Trusted Publishing

After registering `@devcodex/codex-bridge` and merging the workflow to GitHub, configure the trusted publisher under that npm package's settings.

首次发布使用 npm 组织 `devcodex` 的 `@devcodex/codex-bridge@1.0.1`。确认账号在该组织内有发布权限。首次发布成功且工作流合并后，在该 npm 包的设置中配置 Trusted Publishing，按下表填写 GitHub owner `devcodex-labs`、仓库 `codex-bridge`、工作流 `publish.yml` 和环境 `npm-release`。CLI 命令仍为 `codex-bridge`。

| Setting | Value |
| --- | --- |
| Provider | GitHub Actions |
| Organization | `devcodex-labs` |
| Repository | `codex-bridge` |
| Workflow filename | `publish.yml` |
| Environment | `npm-release` |
| Allowed publishing action | Direct `npm publish` |

Create the matching GitHub environment and limit deployment to approved stable release tags. Restrict creation, update and deletion of release tags to trusted maintainers. Require environment approval if desired. The workflow uses GitHub-hosted runners and a Node/npm pair meeting the npm minimum (Node 22.14 and npm 11.5.1). Only the npm job may request an OIDC token. No npm token is needed. Public OIDC publishing from this public repository requests provenance. Complete the first successful OIDC publish within two days of creating the trusted publisher configuration. This deadline applies to that new configuration; if it expires, recreate it before trying a new eligible release. [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) · [npm 2FA](https://docs.npmjs.com/requiring-2fa-for-package-publishing-and-settings-modification/)

After release approval, update the version in `package.json` and both root entries in `package-lock.json`, and add a matching version section to [CHANGELOG](CHANGELOG.md) in English. Packaging generates `npm-shrinkwrap.json` from that lockfile. Review and test the candidate, advance `main`, then push the separately approved annotated tag. The release runs Ubuntu core tests and Windows frozen-package installation checks. Its candidate CI gate checks the required jobs for the same main-push SHA and blocks known failures, unknown cancellations and unreadable evidence. Queued jobs and confirmed hosted runner outages appear in the evidence summary. Apple Silicon has a separate manual workflow outside this gate. [Release gates](docs/architecture.md#stable-package-releases)

The read-only inventory job uses `contents: write` for draft visibility and has no npm OIDC permission. The npm job verifies the same-attempt inventory proof and publishes the frozen package through OIDC. The GitHub job verifies the actual Registry bytes before using that same frozen package. [GitHub Release listing permissions](https://docs.github.com/en/rest/releases/releases#list-releases)

Use `node scripts/audit-release.mjs recover <run-id>` before retrying a failed release. Select the indicated job in the original run. Retry a pre-build failure when no frozen build exists. When npm was never written, rerun from **release-inventory** for a fresh proof. When the original npm write and exact bytes are established, continue the GitHub release. Reconcile an uncertain write or conflicting artifact read-only. [Recovery details](docs/architecture.md#stable-package-releases)

`audit-release.yml` independently checks npm and GitHub publication and reports the current CI evidence. Retry an audit failure in the audit workflow with the original publish run ID.

推送单独批准的 annotated tag 后，发布工作流运行 Ubuntu 核心测试和 Windows 冻结包安装检查。候选 SHA 的 main push CI 必检作业若有已知失败、未知取消或证据读取失败，发布写入会被拦截。排队和已确认的托管 runner 故障会在摘要中标出。Apple Silicon 通过独立工作流手动运行，不参与发布门禁。发布通过清单核对后，用 OIDC 发布 npm，再使用同一份冻结包创建 GitHub Release。失败时先用 `node scripts/audit-release.mjs recover <run-id>` 对账并按结果重试原 run 作业。审计失败只重试审计。 [发布门禁与恢复](docs/architecture.zh-CN.md#稳定版包发布)

Release notes use the exact version heading in CHANGELOG, leaving Unreleased out. Keep the Windows and Ubuntu install links until additional support is verified. The package manifest covers shipped documentation. After any documentation change, freeze and verify a fresh candidate including the unpacked files. The source runtime hash alone excludes Markdown.
