# R2 implementation and acceptance evidence

Date: 2026-11-29 (UTC+08:00). Development baseline: `1dc273e3def5cfd36a4a733d1c8f83b0e0771b29`, [draft PR #1](https://github.com/devcodex-labs/codex-bridge/pull/1). The [R2 design](../Codex-Bridge-V1.0-R2-Final.md) defines acceptance. The project owner reassigned development to the current session after the baseline. Earlier role and test notes in PR #1 describe the work at their respective commits.

## Executed checks

| Check | Environment and result |
|---|---|
| `npm ci --ignore-scripts --no-audit --no-fund` | Linux, Node.js v24.22.3, npm 11.19.1. Exit 0. Official MCP SDK 1.32.2, Zod 4.6.7, Ajv 8.18.0, and transitive packages installed from the committed lockfile. |
| `npm test` | Exit 0, 3 passed. Actual temporary marker files written and read by the local process. |
| `npm run test:core` | Exit 0, 33 passed. Actual OS stdio with child fixtures, filesystem scope checks, and simulated native protocol and approvals. Windows path syntax checked in fixtures. |
| `npm run test:integration` | Exit 0, 5 passed. Actual SDK, loopback HTTP and Ajv. The CLI lifecycle test launches a fixture executable through the production entry point, verifies one child across two clients, and confirms shutdown. The fixture executable test runs on POSIX. |
| Native schema | `codex app-server generate-json-schema --out <scratch>` exited 0 with the actual Linux Codex CLI 0.172.0-alpha.2. Ajv loaded the generated request, response, notification, and approval schemas. Eleven methods and four request families were recognized. |
| Native startup | Actual Linux child did not complete initialization. Stdout ended, Bridge reported `native-eof`, and direct native process exit was 1. Native stderr initially reported SQLite code 14 in the managed profile. A separate native SQLite directory under scratch moved the database writes, after which the child still failed with `Read-only file system (os error 30)`. The target Windows native executable and owner profile were unavailable in this run. |
| Runtime-only binary | Checked the official Linux x64 v0.0.21 ZIP against `SHA256SUMS.txt`. Checksum OK. Executable reported `flavor=runtime`, commit `714f2d67844b660af25754f1d19b0360b346b13b`. The installed command help lists the HTTP binding, authentication and health flags used in README. This checks the released Linux asset, while private Windows binding awaits evidence. |
| Dependency audit | Baseline Ajv 8.17.1 matched [GHSA-2g4f-4pwh-qvx6](https://github.com/advisories/GHSA-2g4f-4pwh-qvx6). Upgraded to pinned 8.18.0. `npm audit --omit=dev --json` exited 0 and reported 0 known dependency advisories after the update. |

The source review covered loopback binding, Host and Origin checks, the token boundary, filtered child environment, method and parameter allowlists, canonical project paths, RPC and event limits, and approval correlation. Known secrets and sensitive structured values are filtered. Arbitrary command output or model text can contain values that filtering cannot recognize. G05 and G07 still require real Windows tests with the actual native policy and private connector.

The first [GitHub Actions regression](https://github.com/devcodex-labs/codex-bridge/actions/runs/46226137702) passed on Linux and found a Windows-only failure in the saved-Thread resume fixture. The follow-up canonicalizes the Windows fixture root and confirms saved-Thread identity with canonical directory comparisons on both native results. CI also runs the exact Codex CLI 0.172.0 Windows executable through the production startup and real SDK without starting a model Turn. Its logs record the native result.

The [Windows launcher](../../scripts/start-windows.ps1) adds no-config read-only startup, native Codex detection, and checksum-verified Runtime-only installation. The x64 and ARM64 ZIPs both matched the official v0.0.21 checksum list, and the launcher pins the executable digests from those ZIPs. The Windows CI native test locates the installed executable through the official npm shim and checks the new default workspace.

On 2026-11-29 the private ChatGPT connector reached the owner's Windows Bridge running Codex CLI 0.169.1 in `read-only` mode. The authorized directory's `thread/list` returned zero entries before the test and one after it. `thread/start` and `turn/start` succeeded and events arrived through `codex_receive`. The Turn invoked the owner's configured MCP tools and did not return the expected fixed reply. `turn/interrupt` succeeded and the event stream and `thread/read` both reported `interrupted`. A subsequent live `thread/read` confirmed the Thread was `idle`. See [Windows workspace configuration](../windows-workspace.md) for the directory and sandbox settings.

## Acceptance gates

The owner requested a local full-access option with `D:\Worker` as a separate session working directory. Regression on Linux passed 34 core, 5 integration and 3 marker tests. The core fixture verifies that the Bridge supplies the selected mode on thread start, resume and turn start, keeps the authorized session directory check, rejects a remote approval-policy override, and rejects a native sandbox mismatch. The generated Linux Codex 0.172.0-alpha.2 schemas accept all three emitted request shapes. The official Codex 0.169.1 protocol types also define the mode and policy discriminator used here.

The Linux native smoke tests were run separately with an isolated Codex profile and SQLite directory. Both modes completed genuine App Server initialization and returned their configured mode through the MCP status query. Both were blocked during `thread/start` by the same host restriction, `bwrap: loopback: Failed to create NETLINK_ROUTE socket: Operation not permitted`. Windows native acceptance still needs a complete Turn that writes and reads a disposable marker outside the session working directory, plus denial of the same directory as an unlisted session working directory.

| Gate | Status and evidence | Missing target evidence |
|---|---|---|
| G01 | Functional pass on the current private connection. Actual remote write, independent Windows disk read in the [cumulative G01 record](G01-G02.md), and a subsequent live read matched marker `7cc0e356-008e-4e8f-b704-95e6b61e50d8` at `2026-11-29 00:44:34.545 +08:00`. | Exact deployed POC revision and host-side tool annotation snapshot. The original G01 probe was a feasibility test. |
| G02 | Partial. Windows startup, the private connector, scoped listing and history reads verified against the owner's Codex 0.169.1. SDK/Ajv and the native RPC fixture cover schema and transport cases. | Observe real App Server requests and record their ID handling. |
| G03 | Partial. Actual Windows Thread creation, Turn start, events and history readback verified. | Record a normally completed Turn. Restart the Bridge and resume the same Thread without replay. |
| G04 | Fixture only. Two concurrent scoped Thread submissions. | Three actual Windows project Turns with overlapping native time intervals and matching changes. |
| G05 | Fixture only. Thread cursor isolation, stale epoch rejection, late RPC results, and pending approval scope. | Two actual Chat sessions with interleaved queries, results, events, and pending approvals over the private connector. |
| G06 | Fixture only. Bounded polls, repeated reads, gap/overflow, late results, and write deduplication. | A real Turn exceeding 120 seconds, a pause in Chat reads, subsequent recovery, and actual MCP failure behavior without replay. |
| G07 | Partial. Real interrupt verified by both event and history. Steer and approval cases exercised with fixtures. | Actual steer and separate approved, declined and cancelled native requests, including fail-closed human confirmation. |
| G08 | Partial. Private Windows connection is live. Loopback reconnect and owned child shutdown exercised with a fixture. | Keep an active Turn through a Runtime restart. Separately observe App Server death and Bridge shutdown, then test the new epoch and history/resume. |
| G09 | Bridge regression workflow added to PR #1. This workflow checks the Bridge's own changes. | An authorized low-risk change made through the live Bridge in a test project, with native test exit status, its actual commit, PR, CI and static review evidence. |

The merge gate remains open until the Windows and private ChatGPT evidence can be reviewed. GitHub Actions jobs, where available, run dependency and fixture regressions. Their success cannot establish a live Windows owner/Tunnel or ChatGPT session.
