# Support matrix

[简体中文](support-matrix.zh-CN.md) · [README](../README.md) · [Architecture](architecture.md)

<a name="stable"></a>

## Stable release 1.1.2

[Release notes](../CHANGELOG.md#112) · [Source candidate](#candidate) · [Historical evidence](#history)

The published launcher targets Windows and Ubuntu. It includes `restart`, scoped progress and read-only refresh. Check the installed version and running build separately. New ChatGPT connections, Android refresh, human approvals and end-to-end Ubuntu operation still need verification.

<a name="candidate"></a>

## v1.2.0 launcher candidate

| Build | Scope | Evidence | Acceptance |
| --- | --- | --- | --- |
| v1.2.0 candidate | macOS Intel and Apple Silicon launcher | Ubuntu simulation and upstream artifact verification | Native macOS and host acceptance UNVERIFIED |
| v1.2.0 candidate | npm global CLI update | Ubuntu fixtures and isolated official rollback-package staging | Windows and macOS native update UNVERIFIED |
| Source candidate | First edit with read-only defaults and restart ownership checks | Isolated launcher tests | Verify on the target installation |
| Source candidate | Task handoffs, turn steps and optional overall progress | Local storage, SDK and simulated card tests | Live delivery, interaction order and native step events pending. Only one session advances a task. |

The version field still reads 1.1.2. The four regression targets are Ubuntu, Windows and both macOS architectures. Workflow coverage alone cannot establish native support.

<a name="history"></a>

## Historical evidence

“Native verified” means a measured native configuration or smoke test. “CI only” denotes workflow regression coverage. The startup launcher pin, a schema probe and a fixture each have narrower scope than end-to-end deployment.

**Historical 1.1.0 source candidate.** Earlier acceptance below applies to the recorded builds. The supplied push CI run [48250586418](https://github.com/devcodex-labs/codex-bridge/actions/runs/48250586418) on `108324be7efa1d8dea1f39c2f07bb5422126db74` recorded Windows job `148119693622` at 348 passed, 3 failed, 13 skipped and Ubuntu job `148119694084` at 342 passed, 4 failed, 18 skipped. That run precedes the test-contract fixes. Package installation, Ubuntu end-to-end operation, real-host message delivery and native approval remain pending for 1.1.0. Chrome loopback diagnostics do not establish profile identity or real MCP operation.

| Environment or capability | Evidence status | Scope and limits |
| --- | --- | --- |
| Windows 11, Node.js 22.13.0, Codex CLI 0.169.1 | Native verified | Installed native App Server and generated schema, scoped Thread operations and isolated smoke. Historical private-connector observations apply to the tested deployment. Real human approval through a ChatGPT host remains unverified. |
| Windows, Codex CLI 0.172.0 | Native smoke | Isolated startup and policy/Thread RPC checks. Windows CI pins this executable for four smoke cases without starting a model Turn. |
| Windows, Node.js 24.22.2, Codex CLI 0.173.0 (R10) | Isolated local acceptance | Earlier Windows candidates passed offline global install and both shims. The unpacked candidate ran from a read-only installation tree with a synthetic loopback model. Isolated npm uninstall removed the package and shims and retained synthetic user data. These trials do not establish a global run of the latest package, real older-version upgrade, cross-machine support or fresh Connector binding. |
| Task settings and Plan/Default discovery | Generated schema, fixtures and native smoke | Verified native preset discovery. The fixed 0.172.0 CI smoke makes no model Turn. Native collaboration mode and Plan questions are separate from agent `update_plan`. |
| Native Plan questions (H04) | Measured ChatGPT host round trip | Selected marker A in a native `item/tool/requestUserInput` question. `serverRequest/resolved` followed, and the same Turn returned `H04-ANSWER-A` and completed. This covers the tested host and scenario. iOS, Android and other modes remain unverified. |
| Windows and Ubuntu GitHub runners, Node.js 22.16.0 | CI verified | Maintained Node suites via `npm test`, including the G01 marker and MCP suites. Windows adds launcher and pinned native smoke. Ubuntu CI alone does not establish Linux native end-to-end support. |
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

Evidence is available in the [workflow](https://github.com/devcodex-labs/codex-bridge/blob/main/.github/workflows/verify.yml), [native smoke tests](https://github.com/devcodex-labs/codex-bridge/blob/main/tests/startup.test.mjs), [historical Windows checks](https://github.com/devcodex-labs/codex-bridge/blob/main/docs/evidence/R2-verification.md) and [Windows approval notes](en/windows-workspace.md#local-validation-and-real-host-acceptance).

Codex Bridge is available from [npm](https://www.npmjs.com/package/@devcodex/codex-bridge) and [GitHub Releases](https://github.com/devcodex-labs/codex-bridge/releases). Features marked unverified have not yet been verified end to end.
