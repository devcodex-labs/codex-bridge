# Contributing

## Local checks

Use Node.js 22.13 or later. On Windows use PowerShell 7.2 or later. From the checkout, install from the committed lockfile and run the regression suites.

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

`npm test` runs all maintained Node suites once, including G01 marker and MCP. Use `npm run test:core`, `npm run test:integration` and `npm run test:mcp` for focused checks. Real native App Server checks are opt-in. Windows CI runs the PowerShell launcher checks and pinned native smoke separately.

On Windows, also verify the actual npm launcher entry and run the isolated launcher fixture.

```powershell
npm.cmd run start -- --help
pwsh -NoLogo -NoProfile -File ./tests/windows-startup.test.ps1
```

The [regression workflow](.github/workflows/verify.yml) runs on pushes to `develop` and `main` and on pull requests targeting `main`. It runs both Windows and Ubuntu. Windows also runs isolated native smoke against a fixed Codex executable. Report the environment and pass, fail and skip counts. A fixture or skipped native case cannot establish live support. Use an owned isolated process for native or tunnel reproduction, with separate local configuration and synthetic test data. [Support matrix](docs/support-matrix.md)

## Maintainer workflow

1. Work directly on `develop`. Keep commits focused and leave unrelated files unchanged.
2. Update the corresponding English and Chinese pages together when changing documented behavior. For user-visible changes, update [Unreleased](CHANGELOG.md#unreleased).
3. Run `npm test` and `git diff --check`. Review the diff, record the results, then commit and push to `develop`.
4. Verify that the Windows and Ubuntu jobs succeeded for the exact pushed `develop` SHA and that it descends from the current remote `main`. Advance `main` to that SHA with a normal fast-forward push and check the resulting `main` CI.

## External contributions

External contributors can open a pull request targeting `main`. Include the change's scope, test results, limitations and any native compatibility impact. Maintainer changes follow the direct `develop` workflow above.

Keep private `config.json` and legacy `config.local.json`, credentials, private identifiers, raw logs and local evidence out of Git. Share a redacted reproduction or summary through an authorized channel. Use synthetic paths and IDs in examples.

The repository source code is licensed under the [MIT License](LICENSE). The npm package remains private. Use GitHub Releases for owner-approved product releases, with the release tag tied to a verified commit.
