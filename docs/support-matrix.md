# Support matrix

[简体中文](support-matrix.zh-CN.md) · [README](../README.md) · [Architecture](architecture.md)

<a name="stable"></a>
<a name="stable-release-120"></a>

## What do I have installed?

The core requires Node.js 22.13.0 or later, npm and a native Codex CLI signed in on the device. Windows also requires PowerShell 7.2 or later. Check the [Windows](en/windows-workspace.md), [Ubuntu](en/ubuntu-workspace.md) and [macOS preview](en/macos-workspace.md) guides for platform requirements.

| Check | What it tells you |
| --- | --- |
| [npm package](https://www.npmjs.com/package/@devcodex/codex-bridge) | Check the registry with `npm view @devcodex/codex-bridge dist-tags.latest`. For a legacy 1.1.2 installation on Windows or Ubuntu, if the selected file is missing, `config edit` writes an advanced template with `danger-full-access` before the editor opens. Even quitting without saving leaves that file in place. Skip editing for the first check or create a new file containing only `{}` first. Preserve existing files. |
| [Source manifest](../package.json) and [change notes](../CHANGELOG.md#128) | The current source creates `{}` for a missing file on first edit. It includes restart ownership checks, a global CLI updater and a macOS preview. Confirm publication separately in npm, [tags](https://github.com/devcodex-labs/codex-bridge/tags) and [GitHub Releases](https://github.com/devcodex-labs/codex-bridge/releases). |
| Installed CLI and running service | `codex-bridge --version` identifies the installed package. Check `status` and `doctor` through the original launcher. Compare the device, epoch and build reported by `bridge/status` with your intended target. A running service may still use an earlier build. Verify tool availability and the [read-only task](../README.md#first-task) separately. |

[Platform and host verification](#candidate) · [Browser tasks](#browser) · [Upgrade and recovery](#maintenance) · [Historical evidence](#history)

<a name="candidate"></a>

## Platform and host verification

| Build | Scope | Evidence | Acceptance |
| --- | --- | --- | --- |
| 1.2.0 source | macOS Intel and Apple Silicon launcher preview | Native launchd, Codex and Tunnel Runtime smoke passed on both architectures in [CI 49754760119](https://github.com/devcodex-labs/codex-bridge/actions/runs/49754760119) | Real host acceptance pending |
| 1.2.0 source | npm global CLI update | Ubuntu fixtures and isolated official rollback-package staging | Windows and macOS native update UNVERIFIED |
| 1.2.0 source | First edit with read-only defaults and restart ownership checks | Isolated launcher tests | Verify on the target installation |
| 1.2.0 source | Task handoffs, turn steps and optional overall progress and v2 report requests | Local storage, SDK and simulated card tests | Live delivery, interaction order and native step events pending. Only one session advances a task. |

The four regression targets are Ubuntu, Windows and both macOS architectures. Workflow coverage alone cannot establish native support.

Desktop Web checks for 1.2.7 observed a combined four-task report. In two cross-epoch checks of old cards, one attempt failed for an undetermined reason. The successful result became visible after a page refresh. Delivery, association and page updates depend on the host and must be verified separately. Card interruption can require a second confirmation. A native recoverable process may continue after a Turn is interrupted. Mobile Web, native Android and actual host token use were outside these checks.

### What to expect in ChatGPT

| Capability | Limits |
| --- | --- |
| Multiple sessions and devices | Each device uses a separate Tunnel, native history and working tree. The host supplies authorized text to each session and checks the same changes on both devices. Optional handoff records bind requirements and evidence to a specific revision. No automatic transfer of memory, files or Threads. |
| Progress and recovery | Check the original Turn and pending requests. When steps are absent, use verified activity. Cards can include overall progress from the host. Releasing idle sessions is optional. The threshold is advisory. |
| Cards and reports | In 1.2.7, a visible card schedules regular progress reads every 30 seconds on supported clients. Eligible v18 panels can request a read-only report after verified completion, with each panel scoped separately. A report cannot start another Turn. |
| Approvals and deployment | Some requests require a local human confirmation. A remote card alone cannot grant it. Confirm live approvals and end-to-end Ubuntu operation in the intended environment. |
| Page takeover | Page takeover, sign-in handoff and mobile takeover are deferred for 1.2.0. |

<a name="browser"></a>

## Browser tasks

**Optional owner takeover status on Linux.** When a maintainer has already configured a matching local gateway for this device and Bridge instance, the Bridge launch environment can set `CODEX_BRIDGE_BROWSER_TAKEOVER_ORIGIN` to that gateway's HTTPS origin without a trailing slash. Restart the intended instance and refresh its Connector tools. `codex_browser_takeover_status` reads the fixed entry and session status. The owner opens the link and authenticates if prompted. Without the setting, the tool is absent. If the gateway cannot be verified, the tool reports unavailable. npm does not install the gateway, provision HTTPS, or expose browser controls. The local Test prototypes remain outside the package.

**Managed Dedicated Chrome on Windows.** Start with a fresh dedicated profile or explicitly adopt a verified existing dedicated profile. Ordinary sessions can share its tabs and site data. After closing Chrome or reconnecting, list the pages again and verify the tab and document. Matching URLs alone cannot establish continuity.

[Windows managed Dedicated setup](en/windows-workspace.md#optional-managed-dedicated-chrome-on-windows)

For a browser task on your device, register Chrome DevTools MCP on the same machine or container, under the same OS account and `CODEX_HOME` as the Codex CLI that Bridge uses. Codex selects and calls the browser tools. Choose `chrome_dedicated` for a visible, separate profile and `chrome_headless` for an explicitly requested isolated session without human interaction. Pause for the user to sign in on an authorized visible surface. Never paste credentials into chat.

1. Run `codex mcp list --json` in that environment. If the browser entry is already present, review and reuse it. `codex mcp add` replaces an entry with the same name.
2. On Ubuntu, register `chrome_headless` for an isolated task with no manual interaction. Run this from a terminal with the browser, Node.js and the same `codex` executable on `PATH`. For Windows and a visible browser with a dedicated profile, see the [Chrome MCP setup guide](en/windows-workspace.md#optional-chrome-mcp).

   ```bash
   chrome=$(command -v google-chrome || command -v chromium || command -v chrome-headless-shell)
   node_bin=$(command -v node)
   mcp_dir="$HOME/.local/share/CodexBridge/chrome-mcp"
   npm install --prefix "$mcp_dir" --ignore-scripts chrome-devtools-mcp@1.14.0
   mcp_entry=$(realpath "$mcp_dir/node_modules/.bin/chrome-devtools-mcp")
   codex mcp add --env CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1 chrome_headless -- \
     "$node_bin" "$mcp_entry" "--executablePath=$chrome" \
     --headless --isolated --no-usage-statistics --no-performance-crux
   codex mcp list --json
   ```

3. Restart your existing Bridge instance with the same configuration. For a foreground instance, stop it in its original terminal and start it again. In a new ChatGPT task, ask “Use `chrome_headless` to open `https://example.com/`, take a snapshot, and report the page title.” The target must be reachable from the browser's environment. Use `chrome_dedicated` for ordinary browser work when you have a graphical session and a dedicated profile configured.

`codex mcp list` confirms registration. To verify operation, check that the dispatched Codex task called the Chrome MCP tools and returned information from the page. In an isolated Ubuntu test through Bridge 1.0.4's local MCP endpoint, Codex CLI 0.172.0-alpha.2 used Chrome DevTools MCP 1.14.0 and Chrome for Testing Headless Shell 158.0.8127.91 to launch the browser, navigate to a local test page, click a button and read the updated result. The root container test started Chrome with a temporary profile and its browser sandbox disabled. For regular use, run Chrome under a user that can start it with its sandbox enabled. Visible desktop interaction and real-site sign-in require separate verification.

<a name="maintenance"></a>

## Upgrades, recovery and removal

**Restart checks.** On legacy installations such as 1.1.2, confirm the original launcher and registration yourself before stopping. If uncertain, leave the instance running.

Compare `runId` before and after restart. The restart result reports `runChanged`. Check the verified running build `runningBuildSha256` against your intended build. A null value means evidence is unavailable. The on-disk version alone cannot identify a running build. When `bridge` is ready, check `config` for a match with the effective startup snapshot, including build and native executable. Check local `bridge` and `tunnel` separately from `controlPlane`. Even a connected Tunnel does not verify host access.

Keep the same Node executable and data directory. Before stopping a running service, `restart` verifies its ownership and the manual launch target. On Windows it checks the current worker and, for a login start, the scheduled task. A failed preflight leaves the old service alone. If stopping is uncertain or startup fails after shutdown, check `status` and `logs`. Resolve the cause and verify the instance is stopped before starting it again. Never assume rollback or replay interrupted tasks.

Linux and macOS require a verifiable manual registration even for a login start. If only the login service was ever registered, use the original launcher and configuration to check `status` and `autostart status`. Only after confirming ownership, resolving pending work and allowing for downtime, use that launcher to `stop`, confirm the instance has stopped, then `start` to create the manual registration. If ownership is unclear, leave the service running and investigate the registration.

<a name="candidate-update"></a>

<a name="cli-update-in-120"></a>

### CLI update

`codex-bridge update` (alias `--update`) was introduced in 1.2.0. `codex-bridge update --check` reads the official npm latest version without changing the installation or any running instance. To roll back from 1.2.8 on a compatible installation, `codex-bridge update --version 1.2.7` selects the previous release. A downgrade requires confirmation in a local terminal. Interactive start may report an available version.

Self-update verifies the target package's operating system, architecture, and Node.js compatibility before opening the installation for changes. Older audited Windows or Linux packages are eligible where their launchers support the current machine. For example, the official 1.1.0 package is ineligible on macOS.

Use the verified global npm shim in a private, writable prefix. Finish pending tasks and approvals, stop the affected instances, and temporarily disable login startup for that installation. A verified idle login registration for a separate npm installation can stay enabled. A login registration for the target installation binds to its old build. Enable it again after the update if you want to keep login startup. A Linux instance that has only run in the foreground can update without a user service manager when its process state and lack of managed registration can be verified.

On Windows, the updater reads the npm `.cmd`, PowerShell and shell shims without running them. All three must point to this installation’s `@devcodex/codex-bridge` CLI relative to their own directory. An unrecognized launcher, a target in another prefix or a mismatch with the staged shims blocks the update. Check which npm installation owns the command before retrying.

When a verified global installation requires manual maintenance, `update` can print a command for a compatible official target. The command uses absolute Node and npm paths, the actual prefix and an exact version. Copy it into a POSIX shell or Windows PowerShell as indicated. Coordinate with all affected accounts, finish their pending tasks and approvals, stop the instances normally, and temporarily disable login startup for the target installation if enabled. Keep competing operations out of the maintenance window. Afterward, verify the installed CLI through its usual shim and restore login startup and running instances as intended. If evidence is incomplete, the message identifies the check that blocked the command. Source checkouts use Git.

The updater stages the verified official archive with npm lifecycle scripts disabled. When it reports `update-rolled-back`, it has verified the previous CLI and shims. After an interrupted run, keep any reported staging and journal paths together until recovery is verified. If it reports `update-recovery-required`, keep the reported journal and backup. With all affected instances stopped, inspect `PREFIX/.codex-bridge-update/transaction.json`. Use the journal to check whether the current package or backup contains the previous version. If necessary, move an incomplete package aside and restore the recorded backup to `packageRoot`. Move any saved shims to their recorded locations if those locations are empty, then run the prefix CLI with `--version`. If a verified previous package or its shims cannot be restored, reinstall the recorded stable version using the command below.

Replace `YOUR_PREFIX` and `PREVIOUS_VERSION` with the recorded prefix and version.

```sh
npm install --global --prefix "YOUR_PREFIX" --ignore-scripts --registry https://registry.npmjs.org/ @devcodex/codex-bridge@PREVIOUS_VERSION
```

Remove the journal after you verify the correct prefix, stable version and CLI. Keep the Bridge data directory.

<a name="npm-upgrade"></a>

### Upgrade or remove the installed package

After confirming that 1.2.8 is available from the official registry, use the commands below on a supported installation. To roll back to 1.2.7, repeat the stop and verification steps with `npm install -g @devcodex/codex-bridge@1.2.7` and the compatible configuration.

Record the current version, back up your configuration and reconcile work across chats. For the default background instance, run one line at a time. Disable login startup if enabled. Before replacing the package, use the original launcher and configuration to verify and stop the old instance. If shutdown is unconfirmed or ownership is uncertain, pause and check status and logs. After an unsuccessful upgrade, verify the installed version and restore the previous verified package and compatible configuration before starting.

```powershell
codex-bridge autostart disable
codex-bridge stop
codex-bridge status
npm install -g @devcodex/codex-bridge@1.2.8
codex-bridge --version
codex-bridge start
codex-bridge doctor
```

After starting, verify the running build with local status. Use the tool actually discovered on the updated plugin to check `bridge/status` for the new instance and `ready: true`, then repeat the read-only output check. Rediscover the Connector’s tools. The retired `codex_query`, `codex_call` and `codex_receive` names are unavailable in 1.2.7. Clients with pinned names must migrate to the dedicated tools and their published input schemas. If you use an explicit configuration, append its `--config` path to instance commands only, never to `--version`. Re-enable auto-start with `codex-bridge autostart enable` if desired. When switching from a source checkout, disable and stop the old instance using `npm run autostart -- disable` and `npm run stop` from that checkout, with its original configuration, before starting the installed CLI.

To uninstall an npm installation:

```powershell
codex-bridge autostart disable
codex-bridge stop
npm uninstall -g @devcodex/codex-bridge
```

Preserve the Bridge data directory (`%LOCALAPPDATA%\CodexBridge` on Windows or `~/.local/share/CodexBridge` on Ubuntu) and any separately selected config, project or artifact directories you want to retain. Codex CLI, Codex history and the private Connector have their own lifecycle. [Windows upgrade and removal guide](en/windows-workspace.md#upgrade-and-remove) If removal fails, check the npm prefix and remaining login registrations. Keep the data directory intact.

<a name="rollback"></a>

### Historical 1.1.0 upgrade and rollback example

Use this example only for the versions shown. For other versions, check the [support matrix](#stable) and [current upgrade instructions](#npm-upgrade).

1. Record the working installation, config path and device identity, and back up the configuration. Across all Chats sharing that Bridge, confirm that no RPC is in flight or approval is pending. Reconcile unknown writes against native receipts or history before stopping. Disable auto-start if enabled. Stop the instance with `codex-bridge stop` and its original `--config` if applicable, or use Ctrl+C in its original foreground terminal.
2. Install the verified package for the intended version. The historical npm command for 1.1.0 is `npm install -g @devcodex/codex-bridge@1.1.0`. Keep the existing configuration and saved Tunnel credentials. If `threadReleaseThreshold` is omitted, the release suggestion defaults to 32 and Bridge leaves the config file untouched.
3. Start with the existing configuration. Check `codex-bridge --version` and `codex-bridge status`. Use `codex_query` with `bridge/status` to verify `bridgeVersion`, the package build and manifest `sourceBase` against the intended artifact, the same `deviceId`, and the new `epoch`. Refresh the host's tool list and reopen cards for the new epoch.
4. To roll back, repeat the same checks and stop procedure. Reinstall the verified 1.0.6 package, for example with `npm install -g @devcodex/codex-bridge@1.0.6` from the trusted registry. Restore the backed-up configuration or remove `threadReleaseThreshold` if it was added, since 1.0.6 rejects unknown config fields. Preserve the Task Registry, native Codex history, saved Tunnel credentials and user data. Start with the compatible config and repeat the identity checks. Keep the existing Connector and credentials.

<a name="history"></a>

## Historical evidence

“Native verified” means a measured native configuration or smoke test. “CI only” denotes workflow regression coverage. The startup launcher pin, a schema probe and a fixture each have narrower scope than end-to-end deployment.

**Historical 1.1.0 source candidate.** Earlier acceptance below applies to the recorded builds. The supplied push CI run [48250586418](https://github.com/devcodex-labs/codex-bridge/actions/runs/48250586418) on `108324be7efa1d8dea1f39c2f07bb5422126db74` recorded Windows job `148119693622` at 348 passed, 3 failed, 13 skipped and Ubuntu job `148119694084` at 342 passed, 4 failed, 18 skipped. That run precedes the test-contract fixes. Package installation, Ubuntu end-to-end operation, real-host message delivery and native approval remain pending for 1.1.0. Chrome loopback diagnostics do not establish profile identity or real MCP operation.

| Environment or capability | Evidence status | Scope and limits |
| --- | --- | --- |
| Windows 11, Node.js 22.13.0, Codex CLI 0.169.1 | Native verified | Installed native App Server and generated schema, scoped Thread operations and isolated smoke. Historical private-connector observations apply to the tested deployment. Real human approval through a ChatGPT host remains unverified. |
| Windows, Codex CLI 0.172.0 | Native smoke | Four historical smoke cases covered isolated startup and policy/Thread RPC checks without starting a model Turn. |
| Windows, Node.js 24.22.2, Codex CLI 0.173.0 (R10) | Isolated local acceptance | Earlier Windows candidates passed offline global install and both shims. The unpacked candidate ran from a read-only installation tree with a synthetic loopback model. Isolated npm uninstall removed the package and shims and retained synthetic user data. These trials do not establish a global run of the latest package, real older-version upgrade, cross-machine support or fresh Connector binding. |
| Task settings and Plan/Default discovery | Generated schema, fixtures and native smoke | Verified native preset discovery. The CI smoke makes no model Turn. Native collaboration mode and Plan questions are separate from agent `update_plan`. |
| Native Plan questions (H04) | Measured ChatGPT host round trip | Selected marker A in a native `item/tool/requestUserInput` question. `serverRequest/resolved` followed, and the same Turn returned `H04-ANSWER-A` and completed. This covers the tested host and scenario. iOS, Android and other modes remain unverified. |
| Windows and Ubuntu GitHub runners, Node.js 22.16.0 | CI verified | Maintained Node suites via `npm test`, including the G01 marker and MCP suites. Ubuntu CI alone does not establish Linux native end-to-end support. |
| Managed Windows lifecycle (historical and isolated probes) | Isolated Windows process evidence | Exercises the real CLI, background process ownership and loopback readiness with synthetic Bridge and Tunnel backends after the calling console exits. Closing the isolated confirmation window grants no approval and leaves tasks available. Connector continuity and real host-originated approval still require acceptance. |
| Ubuntu 22.04/24.04 x64 and arm64 | Implementation candidate, host acceptance pending | The common CLI includes Ubuntu systemd user-service support. Target Ubuntu installation, linger, last SSH logout, live task, self-start and Connector still need verification. Other operating systems are outside this candidate. |
| Windows sign-in networking | Pinned Runtime loopback and isolated Windows checks | Local readiness and fresh successful control-plane polling are independent. A controlled transport interruption outlasted 90 seconds and the same Runtime recovered after connectivity returned, without restarting Bridge. Live VPN, restricted-network and human notice acceptance for this version remain unverified. |
| Official Tunnel Runtime-only v0.0.21 | Fixed runtime and existing private connection verified | Launcher integrity and readiness checks were measured, and the tested ChatGPT flow used an existing authorized connection. Fresh Connector binding and pending-approval continuation after a Tunnel-only interruption are deferred. |
| Chat progress (H03/H03-P) | Accepted on fixed build `cdcbe3919b7c3a6febc7cdeff2776b6d86099339` | The real ChatGPT card showed completion and stable repeated native duration `158498 ms`. This does not establish all automatic timer paths or client variants. Live `update_plan` events remain unverified. The separate probe stopped at initialization with zero Turns. V4-R03 is deferred. |
| Card interactions | Windows fixtures, SDK and iframe simulation | Scoped refresh, legacy status, late terminal evidence, pending requests, item pairing across pages and empty reads, bounded fallback and explicit plan clearing. Live placement, reuse, delivery and confirmation receipts require per-host checks. |
| Managed Dedicated Chrome request recovery | Inherited from main `480ba876e4924fee8e5188d1fbb3ee559b3e9440` | Windows opt-in managed profile. Inventory, Doctor and actual requests are separate evidence. Re-list pages after close/reconnect. Check uncertain sent actions read-only. The encoded stdio message limit is 8 MiB. Candidate host and deployment acceptance are pending. |
| Windows MCP 0.9.0 (N04) | One native launch and model routing scenario verified | The model selected native `App` with `launch_executable` for a synthetic WinForms app. Window ownership was verified. The app exited on its own in 8.898 seconds with exit 0. In-window operations and general automatic routing are deferred. |
| Native approval and local TTY (H05/H07) | Positive human approval deferred | A harmless command completed with exit 0 under `danger-full-access` / `on-request` / `auto_review` and generated zero human approval requests. This leaves the positive request and independent local TTY case open together. Remote independent in-card approval (R08-B) remains blocked. |
| Dedicated browser login handoff (H06/N06) | Deferred | The running profile attached at fixed port 9222 was not established. None of the 33 inspected tools provides a dynamic endpoint override. Same-profile live login and continuation were not exercised. |
| Windows sandbox flags, Bridge contract (R20-B1) | Verified for the tested native versions | Bridge pins local start/resume policy and validates native receipts. Workspace network settings are passed via the installed schema. A native writable-session mismatch fails admission. |
| Windows sandbox enforcement (R20-B2) | Platform dependency; partial native evidence | With Windows unelevated, controlled loopback was reachable at both network flag values in isolated checks. External HTTPS/DNS/TCP and the elevated backend were not verified. Loopback and proxy observations give no external isolation guarantee. |
| Key issuance, revocation and rotation (R20-C) | External operational responsibility | The Windows launcher can replace saved local credentials. No online rotation contract or isolated upstream identity rotation was verified. |

The core requires Node.js 22.13.0 or later and a local Codex CLI. Use npm to install the locked dependencies. PowerShell 7.2+ is a requirement of the [Windows launcher](en/windows-workspace.md#startup-and-tunnel-credentials). See the [Ubuntu guide](en/ubuntu-workspace.md) for the candidate requirements and acceptance limits. Confirm additional versions and architectures with the installed schema and targeted tests.

The source workflow runs the full Node suite and isolated native smoke on Ubuntu, Windows and macOS Intel. Apple Silicon runs the same macOS checks in the [manual workflow](https://github.com/devcodex-labs/codex-bridge/actions/workflows/verify-apple-silicon.yml) outside the release gate. CI resolves npm’s stable `@openai/codex@latest` once before the matrix. Each platform installs that exact version, checks it with doctor and records it in the job log. Selective platform reruns reuse the successful resolver output. A full rerun resolves `latest` again for the whole matrix. Evidence is available in the [workflow](https://github.com/devcodex-labs/codex-bridge/blob/main/.github/workflows/verify.yml), [native smoke tests](https://github.com/devcodex-labs/codex-bridge/blob/main/tests/startup.test.mjs), [historical Windows checks](https://github.com/devcodex-labs/codex-bridge/blob/main/docs/evidence/R2-verification.md) and [Windows approval notes](en/windows-workspace.md#local-validation-and-real-host-acceptance).

Codex Bridge is available from [npm](https://www.npmjs.com/package/@devcodex/codex-bridge) and [GitHub Releases](https://github.com/devcodex-labs/codex-bridge/releases). Features marked unverified have not yet been verified end to end.
