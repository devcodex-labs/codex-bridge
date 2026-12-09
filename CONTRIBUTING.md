# Contributing

## Local checks

Use Node.js 22.13 or later. On Windows use PowerShell 7.2 or later. From the checkout, install from the committed lockfile and run the regression suites.

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

`npm test` runs all maintained Node suites once, including G01 marker and MCP. Use `npm run test:core`, `npm run test:integration` and `npm run test:mcp` for focused checks. Real native App Server checks are opt-in. Windows CI runs the pinned native smoke separately.

On Windows, also verify the npm launcher entry with `npm.cmd run start -- --help`.

The [regression workflow](.github/workflows/verify.yml) runs on pushes to `main` and on pull requests targeting `main`. It runs both Windows and Ubuntu. Windows also runs isolated native smoke against a fixed Codex executable. Report the environment and pass, fail and skip counts. A fixture or skipped native case cannot establish live support. Use an owned isolated process for native or tunnel reproduction, with separate local configuration and synthetic test data. [Support matrix](docs/support-matrix.md)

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

The GitHub-only `v1.0.0` release, tag and assets stay in place. The first public npm version, `@devcodex/codex-bridge@1.0.1`, is a one-time bootstrap. Use an account authorized to publish for the npm organization `devcodex`. The GitHub repository remains `devcodex-labs/codex-bridge`. The maintainer first approves the commit and frozen tarball, publishes that tarball interactively with their npm account and 2FA, then verifies install from the registry and compares its digest. npm requires an existing package before a trusted publisher can be configured. After separate release approval, create the `v1.0.1` GitHub release with that same tarball, checksum and [license notes](docs/release-licenses.md). The automatic workflow refuses versions through `1.0.1`; a later rerun cannot publish the bootstrap.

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

In the new stage, install locked production dependencies with `npm ci --omit=dev --ignore-scripts --no-audit --no-fund --registry https://registry.npmjs.org/`. Return to the checkout, then run `node scripts/release-package.mjs pack $stage $output 1.0.1` (use the actual package version). It packs offline, verifies files, installs in an isolated prefix and cache, and checks both Windows shims and installed integrity. It emits `devcodex-codex-bridge-<version>.tgz`, the checksum, license notes and release body. Only these first three files are GitHub assets. The release notes go in the body; the internal checksums and verification prefix stay local.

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

Update the version in `package.json` and both root entries in `package-lock.json`, and add a matching version section to [CHANGELOG](CHANGELOG.md) in English and Chinese. Packaging generates `npm-shrinkwrap.json` from that lockfile. After static review and passing local checks, advance `main`, verify CI on the candidate commit and push only the approved stable tag. The tag workflow verifies ancestry and the tag target, runs the automated Windows and Ubuntu checks, builds and tests one release tarball, publishes it to npm through OIDC, compares registry integrity and creates the corresponding GitHub Release. Manual Windows, WSL and ChatGPT runtime acceptance is reported separately from the automated release gates.

npm publishing first requires a complete authenticated Release inventory, including drafts. The separate `contents: write` job makes only GET requests and has no npm or OIDC privileges. It requires the canonical GitHub-hosted workflow and a GitHub App installation credential scoped to this repository. An actual hosted runner with these permissions verified draft visibility and conflict detection against a temporary draft. Authentication, scope, pagination or conflict failures stop npm publishing. Its proof binds the workflow run, attempt, version, tag object, commit and frozen bundle digest. Rerun the entire workflow after an inventory or npm failure. Rerunning just the failed npm job cannot reuse an earlier inventory. [GitHub Release listing permissions](https://docs.github.com/en/rest/releases/releases#list-releases)

Before creating the GitHub release, the workflow checks that an anonymous download from npm matches the frozen tarball byte for byte by size and both digests. It reuses the Windows installation checks on those same bytes. At publication it checks npm latest and the existing stable GitHub releases. An older version can be completed without marking it Latest.

After npm publishing, registry reads share a five-minute retry window with at most seven attempts per request phase. Retries cover HTTP 404, 429, 500, 502, 503 and 504, plus selected transient connection errors. Authentication, redirect, protocol and integrity failures stop the release. Logs include the request phase, HTTP status, curl exit code, attempt and elapsed time. Publishing to npm and writing the GitHub release are single attempts.

npm 发布后，registry 读取共用五分钟重试窗口，每个请求阶段最多七次尝试。仅对 HTTP 404、429、500、502、503、504 及指定的瞬时连接错误重试。认证、重定向、协议和完整性错误会停止发布。日志记录请求阶段、HTTP 状态、curl 退出码、尝试次数和耗时。npm 发布与 GitHub Release 写入各自只执行一次。

npm and GitHub Releases are separate operations. An external maintainer can still change release state after the inventory, and the GitHub publication job checks again for conflicts. If publishing stops after one succeeds, check the workflow logs, registry version and dist integrity, tag and release state (including drafts) before acting. Use the same verified workflow artifact to complete missing GitHub work under separate approval. An existing npm version blocks automatic re-publication. Compare bytes before manually completing a partial release; never overwrite assets or move a tag.
