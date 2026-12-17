# Contributing

## Local checks

Use Node.js 22.13 or later. On Windows use PowerShell 7.2 or later. The macOS launcher tests need a working `/usr/bin/cc` to compile a fixture and `/usr/bin/plutil` to check its service description. These test prerequisites do not apply to ordinary use. From the checkout, install from the committed lockfile and run the regression suites.

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

`npm test` runs the suites listed in [package.json](package.json), including G01 marker and MCP tests. For focused checks use `npm run test:core`, `npm run test:integration` or `npm run test:mcp`. Check top-level help with `node scripts/cli.mjs --help` from source or `codex-bridge --help` after installation. Subcommands reject `--help`.

The Windows CRLF packaging check is separate. Set `BRIDGE_TEST_BUNDLED_NODE_MODULES` to the absolute path of an existing lock-matched production `node_modules` directory, then run `node --test tests/windows-npm-package.test.mjs` on Windows. It tests the committed checkout and skips without those prerequisites.

The [regression workflow](.github/workflows/verify.yml) runs on pushes and pull requests to `main` and supports reuse by the release workflow. Ubuntu, Windows, macOS Intel and macOS Apple Silicon run `npm test` and separate pinned native checks. Report environment, passes, failures and skips. Use isolated configurations and synthetic data. [Support matrix](docs/support-matrix.md)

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

After release approval, update the version in `package.json` and both root entries in `package-lock.json`, and add a matching version section to [CHANGELOG](CHANGELOG.md) in English. Keep all changelog entries and GitHub release notes in English. Packaging generates `npm-shrinkwrap.json` from that lockfile. After static review and passing local checks, advance `main`, verify CI on the candidate commit and push only the approved stable tag. The tag workflow verifies ancestry and the tag target, runs the four regression targets, freezes a Windows-verified tarball, checks the release inventory, publishes through npm OIDC and then writes the GitHub Release. Manual Windows, WSL and ChatGPT runtime acceptance is reported separately from the automated release gates.

npm publishing first requires a complete authenticated Release inventory, including drafts. The separate `contents: write` job makes only GET requests and has no npm or OIDC privileges. It requires the canonical GitHub-hosted workflow and a GitHub App installation credential scoped to this repository. An actual hosted runner with these permissions verified draft visibility and conflict detection against a temporary draft. Authentication, scope, pagination or conflict failures stop npm publishing. Its proof binds the workflow run, attempt, version, tag object, commit and frozen bundle digest. After an inventory or npm failure, reconcile publication first. Only a confirmed unpublished version can restart the full workflow. Rerunning just the failed npm job cannot reuse an earlier inventory. [GitHub Release listing permissions](https://docs.github.com/en/rest/releases/releases#list-releases)

[publish.yml](.github/workflows/publish.yml) checks the frozen files again and uses the same assets for GitHub. It checks existing stable GitHub releases when deciding Latest. A matching completed release can be verified read-only. Reconcile conflicting drafts manually. If only the GitHub job failed, verify the original tag, run and assets before rerunning only that job with approval. Never replay an uncertain publish, replace assets or move a tag.

[audit-release.yml](.github/workflows/audit-release.yml) runs separately after the publish workflow completes. It requires evidence of successful build and npm jobs and checks registry metadata and tarball bytes against the frozen artifact. Registry visibility can lag. Use the original publish run ID for a manual audit. An audit failure does not authorize republishing.

发布工作流先发布 npm，再用同一份冻结产物创建 GitHub Release。独立审计在工作流结束后核对 registry 元数据与包字节，可用原发布 run ID 再查。结果不明时先对账。只有 GitHub 步骤失败时，核对原标签、产物和草稿，获授权后仅重跑对应作业。

Release notes use the exact version heading in CHANGELOG, leaving Unreleased out. Keep the Windows and Ubuntu install links until additional support is verified. The package manifest covers shipped documentation. After any documentation change, freeze and verify a fresh candidate including the unpacked files. The source runtime hash alone excludes Markdown.
