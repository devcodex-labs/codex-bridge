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

The Linux native smoke tests were run separately with an isolated Codex profile and SQLite directory. Both modes completed genuine App Server initialization and returned their configured mode through the MCP status query. Both were blocked during `thread/start` by the same host restriction, `bwrap: loopback: Failed to create NETLINK_ROUTE socket: Operation not permitted`.

The full-access Windows acceptance passed on the owner's private connector using Codex CLI 0.169.1 and the Bridge configuration at `2031718`. The session started in `D:\Worker` with native `dangerFullAccess` and model `gpt-6.2-sol`. Two completed Turns created and independently read `%TEMP%\codex-bridge-cross-dir-mx1ndud1-tcijxaqw.txt`. Both PowerShell command exit codes were 0. The readback matched the 42-byte marker `CODEX_BRIDGE_FULL_ACCESS_MX1NDUD1-TCIJXAQW` and SHA-256 `803d179a561aba2a23117c04e2899944b10e2d269dfa630b752f3ec4e7d77b16`. Separate `thread/start` and `thread/list` requests using the temporary directory as `cwd` were rejected. Session `01a226ac-d8f7-7e61-adc5-ebe43915e38f` recorded the write Turn `01a226ad-28ec-72d3-8ed4-c7a81243e114` and read Turn `01a226af-b181-7c42-b266-270892cee3e6`. This verifies file access under the full-access policy. DevCodex Profile initialization remains open.

The configuration update for `approvalPolicy`, `workspaceWrite.networkAccess`, and `defaultModel` passed 36 Linux core tests, 5 integration tests and 3 marker tests. The core tests use native protocol fixtures for request forwarding, model selection, response checking, and remote policy override rejection. The Linux integration run used actual MCP/HTTP and skipped four optional installed-native tests. The Windows CI smoke checks the actual App Server thread responses for both network settings and the explicitly configured approval and model values. A Windows Turn that executes a network request in both workspace modes remains a separate acceptance check.

The initial Windows configuration smoke runner received `readOnly` from Codex 0.172.0 when requesting `workspace-write` with either network setting. Bridge rejected both sessions as configured. The [native diagnostic run](https://github.com/devcodex-labs/codex-bridge/actions/runs/46249750005/job/141305048502) confirmed the native fallback. The Windows CI smoke now explicitly configures the supported `unelevated` Windows sandbox in an isolated Codex test profile.

The approval defaults update passed 37 core, 5 integration and 3 marker tests on Linux. Fixtures cover reviewer forwarding on Thread creation, resume and Turn start, rejection of remote overrides and of a native reviewer mismatch, and startup rejection for unsupported reviewer configurations. The optional smoke with the installed Linux Codex CLI 0.172.0-alpha.2 completed native initialization and reported the selected options through MCP. Actual Thread creation failed in all four cases with `bwrap: loopback: Failed to create NETLINK_ROUTE socket: Operation not permitted`. The Windows CI smoke uses stable 0.172.0 and checks the native Thread response with `on-request` and `auto_review`. The owner's private connector was verified separately on Windows after the Bridge restart.

On 2026-11-29 the private connector on Windows reported Codex CLI 0.169.1, `approvalPolicy: on-request` and `approvalsReviewer: auto_review` on the restarted Bridge. Native `thread/start` returned both configured values. In Thread `01a2278f-c7ed-7351-997e-0c7c09a667fb`, Turn `01a2278f-fe87-76c1-b1ec-ae5d01da0e1b` contained one completed PowerShell `Start-Process` execution for `https://example.com` with exit code 0. The Bridge showed no pending human approval during the test. The subsequent read-only Turn `01a22790-d5e5-75c2-8a9d-6b07f0a703d9` returned `chrome` for a window whose title matched `Example Domain`. The scoped rollout check found no structured review decision for the launch Turn. This verifies the browser launch with automatic review configured. Native review verdict telemetry and the manual approval cases remain open.

### Windows browser and desktop controls

The private Windows connector and Codex CLI 0.169.1 returned these live UI Automation results. Each successful command exited with code 0.

| Action | Observed result | Native Thread and Turn |
|---|---|---|
| Read and focus Google | A dedicated Chrome window showed host `google.com`, document `Google`, the `Search` combo box and public search buttons. The search box reported keyboard focus after `SetFocus`. | `01a22798-766b-7ab1-9a08-597e52b7e3dc` / `01a2279f-f5d1-7e62-824c-209d66ee6036` |
| Write, read back and clear Google search text | In a new, verified Google window, the initially empty search box read back `Codex Bridge UI Test` after `UIA.ValuePattern.SetValue` and an empty string after clearing. The test did not submit a search. A prior attempt stopped on an unidentified foreground page and did not enter text. | `01a22798-766b-7ab1-9a08-597e52b7e3dc` / `01a227a8-6169-7633-8222-7bb67f8a94e8` |
| Launch Grok from Start | Windows activated the installed `Grok` entry and returned a `Grok` window hosted by `msedge`. The test covered launch. | `01a227a4-8c4d-7030-be95-bd84dda672ad` / `01a227a7-8099-7422-84a2-1c49bed2db21` |
| Operate Windows Calculator | A new `CalculatorApp` window received `InvokePattern` calls for `2`, `+`, `3` and `=`. The actual `CalculatorResults` control read `显示为 5`. | `01a227a4-8c4d-7030-be95-bd84dda672ad` / `01a227aa-0a96-70d0-b16e-fd26d3b40a37` |

### Windows manual-approval startup probe

An isolated loopback Bridge using Windows Codex CLI 0.169.1, `read-only`, `on-request` and reviewer `user` timed out during the first App Server handshake at the 15-second Bridge limit. A direct native handshake subsequently completed in 13.501 seconds. The production-entry retry became ready and started a native Thread and Turn. Turn `01a227b7-0043-7391-bda6-543d7eaea851` completed with the model reporting `BLOCKED`. The Bridge returned no pending approval or resolution event, and the temporary marker did not exist. The test stopped its child processes and removed its temporary resources. This proves startup with the tested local settings on retry. The manual approval replies and native request ID evidence remain open.

### Windows temporary artifact handoff

The private Windows connector and Codex CLI 0.169.1 used `D:\Worker` as both sessions' working directory. The write Turn `01a227bc-53eb-73e1-b10e-b6d8ef945a99` in Thread `01a227bc-1024-76c0-b2d0-41dd4d150b61` created `D:\CodexBridge\temp-artifacts\verify-mx1xywqc\proof.txt` using `FileMode.CreateNew`. The read Turn `01a227bc-ff2e-75f1-9765-e638e9f3378e` in a separate Thread `01a227bc-cb42-79c2-aa76-c7ac0a943c98` independently read the content and calculated its SHA-256. Both PowerShell commands exited 0 and returned the same absolute path, 35-byte length and SHA-256 `b0d340877ed31ab1211eaf8771a4b8bf2716eb4f9295bc6f0f96b35a00d1e0df`. The content matched the expected marker. This check used an explicit output path under the already configured full-access policy.

The earlier automatic artifact path injection into `turn/start` has been retired. These historical runs record disk writes and readback. Current callers obtain the Thread's suggested path from the read-only `artifactDirectory` RPC field. [Current Windows artifact workflow](../windows-workspace.md#指定任务产物的位置)

On 2026-11-30 an isolated Windows Bridge and the installed Codex CLI 0.169.1 completed two Turns against a synthetic loopback model. Native `thread/read` and the saved rollout both recorded exactly one original user message per Turn in Thread `01a22cb2-9fe4-75b0-bdfe-94fdd2c1ef46`. The preview matched the first message. The Thread's artifact path matched across start, read and resume after an isolated restart. A second Thread returned a distinct path, and the configured artifact root remained absent. The Codex Desktop title awaits UI verification.

### Windows reconnect and saved Thread recovery

On 2026-11-29 the private connector started a single read-only Node.js command through Codex CLI 0.169.1. Its `BEGIN` and `END` markers were 210.010 seconds apart, both from PID 20664, and its exit code was 0. The controller stopped Tunnel PID 19316 at 19:34:18.549 +08:00 while the command was active. The local readiness probe observed an interruption. The normal launcher reused the running Bridge and Tunnel PID 21240 was ready at 19:34:41.940 +08:00. Bridge PID 21068 and App Server PID 22604 were unchanged, and the ChatGPT status query returned the original epoch.

ChatGPT paused reads from the target Thread during the interruption. After reconnect, the pre-restart cursor returned the command's completion and the same Turn's terminal event. Reading that cursor again returned identical event sequence numbers. Native history returned exactly one command item for the Turn. The Windows controller recorded the process and readiness observations in `tunnel-g08-9c5e6b91.json` in the local acceptance directory.

For the separate Bridge restart, all six loaded Threads were idle before the controller Turn started. ChatGPT observed an MCP internal error and a connection timeout during the interruption. The owner manually started the Bridge again. The connector then reported a new epoch and rejected the old cursor with `Stale epoch`. The local restart controller report was missing, so the Bridge and App Server stop/start PIDs and independent App Server crash behavior still require verification.

On Windows checkout `f709d34`, the current-account `thread/list` returned the saved test Thread after restart. Both Bridge `thread/read` and `thread/resume` rejected it. A separately owned diagnostic process using the same installed executable passed schema validation and returned the intended Thread and cwd from both native reads. The installed schema supports `currentAccountOnly` and omits `includedThreadIds`. The Bridge required both fields to verify an unknown Thread. The regression fix verifies the exact ID through at most ten account- and cwd-scoped native pages of 100 entries on these versions. The installed ID filter still takes a single request when supported. In the Linux regression the new pagination test failed before the fix and passed after it, including rejection of a foreign-account Thread. The complete suites passed 37 core, 5 integration and 3 marker tests, with 4 optional installed-native cases skipped in that environment.

After the owner restarted the Windows Bridge on `88551bf`, the new Bridge returned a fresh epoch and rejected an event read carrying the previous epoch. `thread/read` and `thread/items/list` returned the original completed Turn and a single successful 210-second command. The resumed session had status `notLoaded` before the call. Codex CLI 0.169.1 rejected `thread/resume` with native code `-32600` and `already has an active writer`. A second dedicated acceptance Thread also returned the native writer conflict. A Windows Restart Manager query identified a live `codex.exe` process using the original test Thread's lock file. The process start time matched, and its parent was `ChatGPT.exe`. The Bridge's current App Server had a different PID. This confirmed the history-read fix in the private connector. At that point, resume and a new Turn on the original Thread were pending writer release. The diagnosis used read-only process and file-use queries.

After a further owner-performed restart, the Windows Bridge on Codex CLI 0.169.1 returned a fresh epoch and rejected the previous epoch. `thread/read` returned the original test Thread `01a22711-040d-7471-8668-11c5ce6e4cae` as `notLoaded`. Its saved Turn `01a22712-0cee-7e02-ab5e-d05bd5a6532b` was completed and contained exactly one command execution, with matching BEGIN and END markers and exit code 0. Native `thread/resume` succeeded on that same Thread and returned it as `idle`. A distinct read-only Turn `01a22740-02ce-7793-9d19-efb08369fd1e` completed with the reply `CB_R2_RESUME_9c5e6b91`. Its native history contained only the user message and the assistant reply. A final read of the original Thread returned `idle` and exactly the two completed Turns.

### G01 Windows POC reconstruction and original disk readback

On 2026-11-30 (UTC+08:00), Windows checkout `cee320b6874a8c36c154550ce2ce13acd1a3fe05` ran the official MCP SDK client against the real POC on its own authenticated loopback port. Git reported no diff for `poc/g01/server.mjs` and `poc/g01/markers.mjs` from `9793bef0d17efb85762c4d5344202f16894c2d8b`. The SDK `tools/list` output included these annotation fields.

| Discovered tool | readOnlyHint | destructiveHint | idempotentHint | openWorldHint |
|---|---|---|---|---|
| `g01_write_marker` | false | false | false | false |
| `g01_read_marker` | true | Omitted | Omitted | false |

The local client called both tools. A separate filesystem read matched new marker `35c38dbd-ca33-4bc4-8461-fe5fb0e73afb` and the MCP read result. The probe removed its own marker directory after recording the result. Independently, the Windows disk still held original remote marker `7cc0e356-008e-4e8f-b704-95e6b61e50d8`. Its recorded challenge and timestamp `2026-11-28T16:44:34.545Z` matched the earlier live Chat and Tunnel evidence in [PR #1](https://github.com/devcodex-labs/codex-bridge/pull/1). The fresh annotation snapshot comes from the local MCP endpoint. Evidence of the exact original deployed checkout and the historical Chat-side annotation snapshot is unavailable.

### G02 Windows native schema and ID fidelity

The Windows diagnostic reused the production executable resolver, stdio `NativeConnection`, JSONL reader and Ajv loader on Node.js `v24.22.2`. The resolved `codex-cli 0.169.1` executable ran `app-server generate-json-schema` and then `app-server`. The generated `ClientRequest.json` SHA-256 was `e3e0ba22dec2b229df277fac2de7405c71a351cda248ff6e6bf3620fe5a7f70b`. The installed schema validated a real initialization and scoped `thread/list` reply. The response echoed request UUID `e5f7dcad-cf99-4cac-81b0-146cd803f675`. A nonexistent Thread query echoed its own UUID `9a5481c7-423c-4119-b71f-98bcbe9c5369` and returned code `-32600`.

The same isolated stdio connection received genuine Codex error replies to two deliberately nonexistent Thread queries with caller-supplied numeric IDs. The production JSONL reader preserved exact signed-64-bit boundary IDs `9223372036854775807` and `-9223372036854775808`, both with error code `-32600`. The live private connector independently rejected an unlisted Bridge method with `Method not allowed`. The Windows probe exited 0 with the evidence on Thread `01a2299f-f2ba-70c1-8d86-f5fc8baeb071`, Turn `01a229a0-a33b-7180-9553-3583ecb970cf`. This establishes real native client-request and response ID handling. App Server-initiated requests were subsequently measured in the G07 Windows approval round trip.

### G04 Windows project concurrency

A Windows test controller reused the deployed Bridge modules in a separate authenticated loopback instance with one native Codex CLI 0.169.1 App Server (PID `31604`). Its three exact authorized roots were `D:\Worker\agent-runtime`, `D:\Worker\runtime-memory` and `D:\Worker\capability-graph`. Native `thread/start` cwd and the command's PowerShell `Get-Location` agreed for each test. The controller used `Promise.all` to send three MCP `turn/start` calls. Each Turn recorded one native `item/completed` command with a project marker and UTC Unix millisecond timestamps around `Start-Sleep -Seconds 30`. All three commands exited 0.

| Project | Native Thread ID | Native Turn ID | BEGIN (Unix ms) | END (Unix ms) |
|---|---|---|---:|---:|
| agent-runtime | `01a227ee-1ef5-7582-9275-7bf120045887` | `01a227ee-5bd9-7ca0-a3b8-a5a282a4da06` | 1795966276759 | 1795966306785 |
| runtime-memory | `01a227ee-336f-7053-8edc-44556aa0d9ff` | `01a227ee-5bda-7382-b214-21c4594a0923` | 1795966273437 | 1795966303461 |
| capability-graph | `01a227ee-47b0-7c53-9a6c-3a3e4c2e89a8` | `01a227ee-5bda-7382-b214-21d212ee23ce` | 1795966278222 | 1795966308252 |

The common interval was 1795966278222 to 1795966303461, for 25,239 ms. The commands wrote separate `proof.json` files under their Thread directories in `D:\CodexBridge\temp-artifacts\thread-9db8e3e71eca904c0f9dcfc1`. The controller checked each file against native command output. A separate `Get-Content -Raw -LiteralPath` command on the owner's private connector independently returned all three JSON records with exit 0 (Turn `01a227f3-c5f8-7812-912d-9adc257594ba`). The project Git statuses matched before and after. The test controller closed the isolated listener and App Server. The test instance used `danger-full-access` and `approvalPolicy: never` and generated zero native approvals.

On the running private connector, with only `D:\Worker` configured as the exact root, `thread/list` accepted `D:\Worker` and returned `Request rejected by local scope or installed protocol` for each of the three project paths. The main Bridge configuration and running processes were left in place.

### G05 Windows Thread event and cursor isolation

One Chat session exercised two native Threads via the live private connector. Initial commands completed with exit 0 and with only their own `BRIDGE-ISOLATION-mx1zrckm-A` or `BRIDGE-ISOLATION-mx1zrckm-B` marker in the results. The two Thread cursors worked in their own scope and both cross-Thread cursor reads returned `Cursor scope mismatch`. A `thread/read` query with the preceding epoch returned `Stale epoch`. Querying B's native item history with A's Turn ID returned zero rows. The matching item histories each returned four rows.

| Test | Native Thread ID | Initial Turn ID | Delayed Turn ID | Delayed command timestamps (Unix ms) |
|---|---|---|---|---|
| A | `01a227ea-3826-7841-a0f7-d2333340ef67` | `01a227eb-025c-7cc0-a728-4c41a3b3980e` | `01a227ec-e9e7-75c0-9093-2a6b7f5b2888` | 1795966171892 to 1795966194127 |
| B | `01a227ea-140b-78e0-93af-daa2cae8544f` | `01a227eb-0a8b-7d03-bb8a-2e41e0e53dd1` | `01a227ec-e3a8-7983-ae42-4fed5201f711` | 1795966170986 to 1795966203216 |

Interleaved `thread/read` calls saw both delayed Turns active. Event reads saw each command start. Reading again from the saved cursors returned the intended `BRIDGE-LATE-mx1zrckm-A-END` and `BRIDGE-LATE-mx1zrckm-B-END` markers for the respective 22- and 32-second commands. Both exited 0 and each stream contained its own completed Turn and no foreign marker. There was no event gap. This exercised late Turn output on one user's connector. Real interleaving from two independent Chat sessions and native pending approval isolation remain unverified. The connector provides Thread scope within one OS user's environment.

A fresh live-connector run from the original Work conversation saved its cursor while Thread `01a229a1-a164-7c53-9a80-abdddbb0608e`, Turn `01a229a1-aabb-7091-8711-4547e70e8a88` was still running. Native history and a later `codex_receive` both returned the two A markers for run `mx2gum2p`. The PowerShell command ran 15389 ms and exited 0. The available cloud browser was signed out. The owner was given a single test prompt for an independent signed-in Chat to run the B Turn and attempt the cross-Thread cursor read. The owner confirmed that the separate Chat completed the B check. A new scoped follow-up on the live Bridge found B by its unique marker and independently checked both native histories. These reads and the cursor checks below ran from the original Work conversation. The original B tool transcript was not available here.

| Chat | Native Thread | Native Turn | PowerShell elapsed | Exit code |
|---|---|---|---:|---:|
| A | `01a229a1-a164-7c53-9a80-abdddbb0608e` | `01a229a1-aabb-7091-8711-4547e70e8a88` | 15389 ms | 0 |
| B | `01a229a5-4800-7961-ab60-3649b6f16e97` | `01a229a5-9212-79d3-b4e5-09874c3f429a` | 20259 ms | 0 |

Each native history contained exactly one command with its corresponding BEGIN and END marker. Follow-up event reads from a valid cursor returned only the corresponding Thread's marker and completed Turn. The A cursor used against B and a B cursor used against A both returned `Cursor scope mismatch`. A stale epoch returned `Stale epoch`. Using A's Turn ID to query B's item history returned zero rows. The two Windows commands were sequential. Native pending approval isolation and approval invalidation remain part of the final approval tests. These checks exercise scoped data within one user's private connection.

### G06 Windows event gap reconciliation

The live Windows connector on Codex CLI 0.169.1 ran one PowerShell command in Thread `01a227f7-1edc-7093-8101-98ecddb7714a`, Turn `01a227f7-c8d8-79a0-a0f8-cd4cbbb6cbdd`. It flushed 300 numbered lines using `[Console]::WriteLine`, `[Console]::Out.Flush()` and a 65 ms sleep per line. The first read saved a cursor at sequence 73. After the Turn finished, two identical reads from that cursor both returned `gap: true` and the available window 88–343. The event tail included a completed command at sequence 328 and the completed Turn at sequence 343.

Scoped `thread/turns/list` and `thread/items/list` independently recovered one completed Turn and one command. The command ran 23831 ms, exited 0 and stored all 300 lines in order, from `CB_G06_mx209qb3_001` to `CB_G06_mx209qb3_300`. This recovered the persisted command output after event eviction. Repeating the known completed `turn/start` with its original payload and key returned the same Turn and RPC `798f066b-aab4-476f-b978-c18b7bf35db6`. Changing the payload under the same key returned `Request key conflict`. The follow-up history still contained one Turn.

### G06 Windows late native RPC

A separate authenticated loopback Bridge on Windows reused the deployed transport and ran one real Codex CLI 0.169.1 App Server with Node.js 24.22.2. The controller paused delivery from the native child stdout for 17,013 ms. It supplied no protocol frames. This was a controlled delivery delay of a genuine response.

The first authenticated MCP `thread/start` call returned HTTP 200 and `pending` after 15,008 ms, with RPC ID `b378a97e-4a8a-409e-8b8b-078072ea8442`. Repeating the same key and payload reused the ID. The actual native `thread/start` dispatch count was one. Changing the payload under that key returned `Request key conflict`. After stdout resumed, `codex_receive` returned `ok` for native Thread `01a227ff-a51f-7551-8107-ed66aee2396a`. Repeating the read returned the same result. The G08 crash case below separately established the result of losing the native connection while an RPC was pending.

### G07 Windows native approval request and decision round trip

On 2026-11-30 (UTC+08:00), a Windows loopback diagnostic reused the production Bridge modules, the installed Codex CLI 0.169.1 and the normal signed-in model. The isolated workspace used `read-only`, `approvalPolicy: on-request` and `approvalsReviewer: user`. Model tool calls requested a single PowerShell `WriteAllText` to a disposable marker path. Four genuine `item/commandExecution/requestApproval` requests arrived from the native App Server. The diagnostic observed the native JSON-RPC IDs, the actual replies written by the production connection, and the native `serverRequest/resolved` notifications.

| Test | Native request ID | Thread | Turn | Recorded outcome |
|---|---:|---|---|---|
| decline | 1 | `01a229b7-0376-7e80-aa33-9f2a54cd632c` | `01a229b7-0c15-7762-b4ad-99decde44513` | Native `decline` reply and matching resolution |
| cancel | 0 | `01a229b7-0376-7e80-aa33-9f1ffc13ed24` | `01a229b7-0c17-7ce2-89d8-263c7aafce57` | Native `cancel` reply and matching resolution |
| expiry | 2 | `01a229b7-2562-75b2-a91d-6a9743a1671b` | `01a229b7-25ac-7960-8ab8-3f27b5dd1c33` | Bridge error reply after test expiry and matching resolution |
| disconnect | 3 | `01a229b7-5843-75e0-9b46-29ba9b47e412` | `01a229b7-5889-7832-95d8-a0647bd3f647` | Native pipe closed with the request pending |

While the first two requests were pending, two authenticated loopback reads each returned only the requested Thread's handle. A reply using the other Thread's handle returned `stale`. A reply with the wrong epoch returned `Stale epoch`. Decline and cancel each returned `forwarded` once and `alreadyResponded` on repeat. The expiry case shortened only the test instance's TTL to 6,000 ms, then observed an empty pending list and a stale late reply. The marker directory was empty after all four tests.

For the fourth request, the controller terminated only its owned App Server PID 21596. The old Bridge returned `Native connection not ready` for that handle. A new test App Server and epoch rejected the old epoch and returned `stale` for the old handle even with the new epoch. Both owned App Servers exited, and the temporary root was removed after final path validation. The live private Bridge was checked separately.

The PowerShell diagnostic exited 0 on live connector Thread `01a229b3-58a4-75a0-98a9-1cc7a598e40b`, Turn `01a229b5-dcf6-72f3-a651-15f579112ebe`; the actual results were read back from native command history. The separate targeted approval fixture run had 10 passed with exit 0; it covers missing local confirmation, duplicate forwarding and prohibited persistent grants. The Windows loopback round trip exercised decline, cancel, expiry and disconnect. A positive one-time approval still requires the owner's local console input. Two independent signed-in Chat conversations have yet to interleave pending approvals over the private Tunnel.

A second real Windows run requested approval for only `[Console]::WriteLine('R2-G07-no-human')`. The diagnostic checked the exact native argv. The connection had no interactive terminal or confirmation callback. Attempting `accept` returned `Local human confirmation required; decline or cancel instead`. The same request stayed pending and no approval reply was written. The diagnostic then cancelled it. The only native reply was `cancel` on numeric ID 0, with a matching resolution. The command history readback came from Turn `01a229bb-7176-7552-a032-c68979be3f11` and the controller exited 0. The live private Bridge remained ready at the original epoch with its original reviewer.

The Windows one-time approval runner passed `node --check` in the authorized temporary artifacts directory (staging Thread `01a229b8-c95c-7530-9078-58cfc2cd8793`, SHA-256 `2399b68d342f0b5efe66e8d106099ff65796b52bd9f6ec29140b2cbdfae29b5c`). It starts a dedicated production Bridge with interactive console input and verifies the resolved request, the command and an independent disk read after human approval. The successful operator run is pending.

### Browser confirmation protocol and default startup

An isolated HTTP test using the production Bridge transport negotiated `2025-11-25` when the client proposed `2026-07-28`. A request sent with the newer version returned HTTP 400, unsupported protocol version. A separate test with the MCP TypeScript server SDK 2.4.0 and a simulated client received `input_required` and returned `accept`, `decline`, and `cancel`. The server rejected requests whose client capabilities omitted form elicitation. The SDK documents that form replies originate from the client and require validation. No live private ChatGPT connection in this test established a trusted, request-specific user confirmation. Browser approval still requires the existing pairing proof.

An interactive Linux PTY test launched the production entry point without the legacy flag and queried authenticated `bridge/status` with a fixture App Server. Default `on-request` plus `user` enabled browser approvals, explicit `auto_review` enabled the browser channel while preserving the configured reviewer, and `never` disabled it. A simulated widget host verified that the HTML displays separate command and working-directory fields, reports its height, and signs both the accept and refusal paths with Web Crypto. The core test also covers missing or relative working directories and signed decisions that do not match the native request. The revised Windows launcher and ChatGPT rendering still require a live run.

### G08 Windows Bridge shutdown and App Server crash

The controller forked dedicated Node processes using the deployed Bridge modules and fresh authenticated IPv4 loopback listeners. All generations used the installed `codex.exe app-server`. The controller reused a temporary SQLite profile across generations. A private IPC stop invoked the production `connection.close()`, `http.close()` and `http.closeAllConnections()` calls. Earlier owner-run evidence covers the normal launcher and a live restart.

| Isolated generation | Bridge PID | App Server PID | Epoch | Final cleanup |
|---|---:|---:|---|---|
| 1 | 25852 | 25828 | `71eb37c7-f48f-4da9-9d84-d0ad9828e8fb` | Bridge exit 0, both PIDs gone, listener refused connections |
| 2 | 26864 | 10696 | `80417531-6ac4-43e1-ba10-659bf34304d4` | Bridge exit 0, both PIDs gone, listener refused connections |
| 3 | 29204 | 28272 | `d1e94cd1-ebf7-454d-884d-5290455f73aa` | Bridge exit 0, both PIDs gone, listener refused connections |

After one read-only `Write-Output` command completed, the first worker stopped and the second became ready. The new bridge rejected the old epoch and the old RPC ID. Native history returned Thread `01a227ff-a51f-7551-8107-ed66aee2396a` as `notLoaded` with the original completed Turn `01a227ff-e79d-7e90-b14c-bcf0eaf4de04`. `thread/resume` returned the same Thread as `idle`. New Turn `01a22800-5004-79c1-bb2b-91e4743e219c` ran a distinct `Write-Output` command. Both commands exited 0. Final history contained the original command once and the new command once.

In generation 2, the controller waited for native command start and output from PowerShell PID 9392 in Turn `01a22800-ac63-7a63-b69f-3afc4b2c3c33`. The actual command printed its marker and PID before sleeping for 45 seconds. At `2026-11-29T15:51:30.912Z` the controller terminated only owned App Server PID 10696. The Bridge remained alive, reported `ready: false` at the same epoch, and closed the native connection with `native-eof`. The active Thread read returned `Native connection closed`. The pending RPC `301160e1-ffa6-4f4a-86cd-f1e1b6318404` returned `unknown` on two reads. A later native operation returned `Native connection not ready`. The controller did not replay the RPC. Generation 3 returned the crash Thread `01a22800-9882-7fd2-a12c-d930469adbfe` as `notLoaded` and its Turn as `interrupted`. The command process also exited without a controller kill. The controller removed its test profile, schema and cwd.

The live Bridge, App Server and Tunnel process identities remained the same before, during and after the isolated crash. An independent private connector query after cleanup was ready at its original epoch. The Windows controller passed 33 checks, with zero native approval requests. The controller proof JSON remained under the Thread's configured temporary artifacts directory. A separate live Connector PowerShell read (Turn `01a22801-9f75-79b3-96cf-0fdea306a771`) returned the report with exit 0. Pending approval invalidation was subsequently measured in the G07 native disconnect and restart case.

### G09 Windows development and GitHub CI

The live Windows Bridge ran the user-approved `agent-runtime` work in an isolated worktree from `03b54a5bb716791d2e0b4d239a83d6a00039f3ed`. With Node.js 24.22.2 the baseline exited 0 for type checking and 1 for `npm test`: `node --test test` returned `MODULE_NOT_FOUND` before running the four test cases. Direct `node --test` discovered all four and exited 0. The change used automatic discovery in `package.json` and documented local checks in `README.md`. On Windows, `npm run typecheck` and `npm test` both exited 0 after the change, with four tests passing. The live Bridge logged the baseline and rerun and pushed `30d57b281cdb4673cea0550c5fd6ed29bdbb22aa`; the remote branch matched that SHA. The scoped run was Thread `01a227db-b999-7883-b996-f20d138f50b0`, with baseline Turn `01a227dc-2606-7743-a54a-2b26d14fd384` and fix Turn `01a227e1-d407-7211-bc05-89ec4cc75597`.

The remote static review confirmed one commit and only the two intended files. [Agent Runtime Draft PR #1](https://github.com/devcodex-labs/agent-runtime/pull/1) remained open at that commit. [CI run 46277985543](https://github.com/devcodex-labs/agent-runtime/actions/runs/46277985543) passed dependency installation, type checking, tests, build and pack dry run.

| Gate | Status and evidence | Missing target evidence |
|---|---|---|
| G01 | Functional pass on the private Chat connection. Original marker matched a fresh Windows disk read. Windows loopback reconstruction captured MCP annotations and an independent write/read/disk match from the unchanged POC files. | Historical deployed POC revision and original Chat-side tool annotation snapshot. |
| G02 | Passed. Windows Codex 0.169.1 validated the installed schema and handshake, returned native success and errors, preserved both signed-64-bit boundary IDs, and correlated actual App Server-initiated approval IDs with native replies and resolutions. | — |
| G03 | Passed on the owner's private Windows connector. After restart, the original Thread and its completed Turn were read from native history, the same Thread resumed, and a distinct read-only Turn completed. The original command appears once in native history. | — |
| G04 | Passed on Windows through an isolated loopback Bridge. Three authorized project Turns used one native App Server and overlapped for 25,239 ms. All three proof files matched their commands. | — |
| G05 | Turn output and cursors verified across two independent Chats. Actual pending approval scope was verified between two Threads through authenticated Windows loopback MCP. | Pending approval isolation when the two Chat conversations interleave calls through the live private Tunnel. |
| G06 | Passed. The private Windows connector completed the 210-second Turn once and reconciled an actual event gap from native history. A real native RPC returned pending and was recovered after a controlled delivery delay. | — |
| G07 | Partial. Windows interruption, steer, real native decline, cancel, expiry, duplicate and wrong-scope handling passed. A genuine read-only request tested failure without human confirmation and emitted no native acceptance. | Successful one-time acceptance with a real Windows operator confirmation. |
| G08 | Live Tunnel restart preserved active execution. Windows isolated process tests verified shutdown, resume, native crash, and pending approval invalidation across native disconnect and restart. | Survival and readback of an actual pending approval through a live Tunnel-only restart. |
| G09 | Passed on the live Windows Bridge. The `agent-runtime` change passed local checks, remote static review and the Draft PR CI. See the G09 evidence above. | — |

The merge gate remains open until the Windows and private ChatGPT evidence can be reviewed. GitHub Actions jobs, where available, run dependency and fixture regressions. Their success cannot establish a live Windows owner/Tunnel or ChatGPT session.

## P0/P1 evidence index and current acceptance scope

The fixed full-review baseline was commit `522fc01e78b0fb770b83e6f5d55d8bcf9de4e0e6`, tree `3b7a9f0b59263035d2eafda1154d01962c398646`, with base `1c2a5ed9592eb2f399b6bee514329286c3da8702`. The independent review covered 40 of 40 review points. Five targeted regressions passed and three additional in-memory probes reproduced CB-01 through CB-03. Baseline CI passed on Ubuntu (104 passed, 5 skipped) and Windows (107 passed, 6 skipped), including the Windows launcher and four native smoke cases. [Draft PR #1](https://github.com/devcodex-labs/codex-bridge/pull/1) · [Baseline CI](https://github.com/devcodex-labs/codex-bridge/actions/runs/46386300036)

The records below were collected with isolated Windows Codex CLI 0.169.1 and the fixed baseline. The filenames and digests identify the local redacted records. Public evidence consists of the summarized observations, source, and CI above. Private records, credentials, process identifiers, live epochs, and account data are omitted.

| Local redacted record | SHA-256 | Verified scope |
|---|---|---|
| `p1-native-recovery-evidence.json` | `5fbdf04b617c44755ef573cedd1f1ba26a342bdeba0f4da33415ac6d4b099148` | Owned native close before replacement, same HTTP listener, new epoch, and one unconfirmed write retained as `unknown` without replay. The initial isolated run had no signed-in account, so it did not verify marker Turns or saved history. |
| `p1-native-history-evidence.json` | `8a2651117c81c663c87706edd10d633b204ff14dd5ad81fda3484cdc4aa430da` | Signed-in isolated follow-up. History was readable after recovery, the saved Thread went from `notLoaded` to `idle` after explicit resume, and the two distinct markers appeared once each with zero extra executions. |
| `p1-native-approval-g07-evidence.json` | `268583cce48c7a9574c0ec616c16945c87d88f2eb52f77873a7c3d8f6755f0a0` | Genuine native requests in two scoped Threads, authenticated loopback card resource and scope checks, one native refusal round trip, duplicate handling, and stale approvals after recovery and same-Thread readmission. The other Thread still had its pending request when the first refusal was forwarded. |

The isolated recovery exercised the P0 unknown-outcome and no-replay guarantees together with P1 same-listener replacement. The earlier isolated crash evidence above records that the formal Bridge, native App Server, and Tunnel process identities and epoch stayed unchanged.

The owner deferred real ChatGPT host approval acceptance and the associated live G05, G07, and G08 checks. This leaves cross-Chat pending approval isolation over the private Tunnel, one-time positive approval in the real host, and a pending approval surviving a live Tunnel-only restart unaccepted. The isolated native refusal and stale-handle evidence remain valid for their measured scope.

The original G01 live write and independent disk readback remain verified. The original deployed SHA and Chat-side tool snapshot are unavailable. Actual outbound network behavior with the `workspace-write` switch on versus off, configuration equivalence when resuming a genuinely saved Thread, and formal control-plane key rotation still lack measured evidence.
