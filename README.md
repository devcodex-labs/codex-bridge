# Codex Bridge

Lightweight MCP ↔ Codex App Server communication adapter. [R2](docs/Codex-Bridge-V1.0-R2-Final.md) defines the architecture and acceptance gates. See the [G01–G09 evidence](docs/evidence/R2-verification.md) for the measured coverage.

## Start the Bridge on Windows 11

Use PowerShell 7.2 or later, Node.js 22.13 or later, and a locally installed Codex CLI with your existing login. If the previous G01 probe and Tunnel are still running, stop them in their own windows before reusing that Tunnel.

From the checked-out repository, run this command.

```powershell
npm run start
```

The launcher installs the locked npm dependencies when needed, verifies and caches official Tunnel Runtime-only v0.0.21, generates a private loopback token, and opens a separate console for the Bridge. The Bridge finds the installed native Codex from PATH or the Windows npm installation, generates schemas from the same executable, and starts its own stdio App Server.

- **Connect once:** enter the existing **ChatGPT Tunnel ID** and **Tunnel Runtime Key**. The launcher masks the input and saves the key with Windows DPAPI in `%LOCALAPPDATA%\CodexBridge\tunnel.local.json`. Later launches reuse it. Run `npm run start:configure` to replace the saved credentials. Environment-supplied credentials apply to the current launch. The Runtime receives the key through its environment.
- **Default workspace** uses `%LOCALAPPDATA%\CodexBridge\workspace` in `read-only` mode and listens on `127.0.0.1:8765`. No configuration file is needed.
- **Your own repositories:** use `config.example.json` as a template for `config.local.json`. The example uses the default read-only workspace. Add `allowedRoots` with your own absolute paths when needed. Codex chooses the model and reasoning effort unless you set preferences for new Threads. Git ignores the local file so pulling updates preserves your settings. [Configuration template](config.example.json) · [Windows 工作目录与沙箱配置](docs/windows-workspace.md)
- **Temporary deliverables** can share a default root. Set `tempArtifactsDir` once in `config.local.json`, for example to `D:/CodexBridge/temp-artifacts`. Successful `thread/start`, `thread/read`, and `thread/resume` RPC envelopes expose the Thread's stable path as `artifactDirectory`, alongside the native `result`. [Windows artifact paths](docs/windows-workspace.md#指定任务产物的位置)
- **Tunnel restart** uses Ctrl+C in the launcher window, then the same command in that PowerShell session. The launcher can reuse the live Bridge and its loopback token. To stop the Bridge itself, press Ctrl+C in its separate window.
- **Approvals** default to `approvalPolicy: "on-request"` and `approvalsReviewer: "user"`. Both the Windows launcher and the manual entry point reject the retired `--web-approvals` option. Set policy in `config.local.json`. Codex native automatic review of eligible requests uses `approvalsReviewer: "auto_review"` with `approvalPolicy: "on-request"`. [Windows configuration guide](docs/windows-workspace.md#配置审批联网和新会话模型)
- **Browser approvals** use one paired card for native command, file change, permission and MCP elicitation requests. One-time decisions cover eligible network requests and exact native file patches, including empty file additions and deletions. V1 permits refusal of additional permissions. Accepting an HTTPS URL requires an intact preview in the paired card. Form acceptance requires the same safe preview whether confirmed on the card or in the terminal. The isolated Windows native refusal round trip passed. Real ChatGPT host approval acceptance is deferred. [Browser approval setup and acceptance](docs/windows-workspace.md#在-chatgpt-会话里处理审批)

When the Runtime is ready, refresh the existing private ChatGPT connector. The model can use `codex_query`, `codex_call`, `codex_receive`, and `codex_respond`. With browser approvals enabled, the model also gets `codex_approval_card` to open a scoped approval card. The app alone gets `codex_approval_detail` and `codex_approval_submit`. A local pairing proof protects private previews and binds acceptance to the epoch, request, and preview digest. URL requests can be declined or cancelled through `codex_respond`. The Bridge enforces scoped native methods and refuses persistent or elevated grants.

The loopback token authenticates the Runtime to the Bridge. The private connector controls remote access. For manual operation, use `node src/index.mjs [local-configuration.json]` with a local `CODEX_BRIDGE_TOKEN` and run the Runtime separately. [Official Runtime-only binary](https://github.com/openai/tunnel-client/releases/tag/v0.0.21)

Bridge starts Codex with an allowlist of environment variables for paths, home and temporary directories, locale, and native Codex directories. The control-plane key, Bridge token, and model API keys are excluded. Tool setups that depend on arbitrary variables from the launch shell can therefore behave differently in the owned App Server.

A Bridge approval handle is available for up to 120 seconds. If the request is still open when the handle expires, Bridge attempts to refuse it. Codex can resolve the request earlier. Terminal confirmation waits for up to 20 seconds or the remaining handle lifetime, whichever is shorter. The browser card waits up to 25 seconds for each host tool call. If the browser times out after sending a decision, the submission outcome is unknown. Query the request or native state before taking further action. These waits apply to approvals and UI calls, leaving the Turn to run according to native Codex behavior.

Run `npm run doctor` in a second Windows terminal to check the installed Codex CLI, the running Bridge, and local Tunnel Runtime readiness. The Bridge check shows the loaded default model and reasoning effort. Doctor exits with 0 when all three checks pass and 1 when a check fails. The end-to-end connection is verified by calling `bridge/status` from ChatGPT.

### Call and observe

1. Call `codex_query` with `{"method":"bridge/status"}` and record readiness, Codex version, epoch, and methods. Discovery and status do not create a Thread.
2. Call `codex_call` with the current `expectedEpoch`, a fresh `requestKey`, `method: "thread/start"`, and `params: {cwd: "<authorized directory>"}`. For an already loaded Thread, retrieve its metadata with `codex_query`, `method: "thread/read"`, and `params: {threadId: "<native Thread ID>", includeTurns: false}`. Use the native Thread ID and a new key for `turn/start`. When a task needs a temporary file, use the destination specified by the user or include the returned `artifactDirectory` in the task itself, for example “Save the report as `<artifactDirectory>\report.md` and verify it exists.” Existing sandbox and approval settings govern writes.
3. Read `codex_receive` with the epoch, explicit Thread ID, and its cursor. For a pending RPC, supply its `rpcId` instead. Check the actual native terminal event and status. For long Turns, use the same Thread ID and cursor in a later Chat turn. Each receive waits at most 30 seconds.
4. On a gap, truncation, or unknown outcome, use scoped native history to reconcile. The request-key retention applies to one epoch. Avoid replaying an unknown or expired write. Previously unseen Threads require installed native account-scoping fields for history and resume.
5. For an active Turn, `turn/steer` requires its expected ID and `turn/interrupt` requires its explicit ID. `codex_respond` takes a pending Thread-bound handle and a native decision. Check the native event or final Turn state after the reply.
6. In an isolated acceptance run, confirm that an owned native disconnect temporarily reports `ready: false` and then publishes a fresh epoch on the same listener. Query native history before explicitly resuming an idle Thread. Record the old and new epochs, close confirmation, and recovery status.

The Bridge uses one native process across multiple Threads and retains bounded communication records. See the [acceptance record](docs/evidence/R2-verification.md) for the Windows, concurrency, approval, and restart evidence.

### Trust boundary and public diagnostics

One trusted local operator owns the Bridge and its shared private connector. All Chats on the connector share that trust boundary. Thread IDs, Turn IDs and event cursors route work within the connection. The allowed roots select exact canonical Thread working directories. Codex enforces the task sandbox. Read-only limits task writes, workspace-write uses the native workspace policy and configured network flag, and full access uses the local user's filesystem permissions and network access. Bridge pins the local policy on starts and resumes and rejects mismatching native receipts. Windows network enforcement depends on the native sandbox implementation. In the isolated 0.169.1 `unelevated` check, the controlled loopback endpoint was reachable with the network flag both on and off. [Native Windows sandbox guidance](https://learn.chatgpt.com/docs/windows/windows-sandbox)

Historical discovery uses native `currentAccountOnly` plus the exact cwd. Before exposing an unfamiliar Thread, Bridge verifies its ID against that list in one ID-filtered lookup when available, or up to ten pages of 100 on older native schemas. Native default filters may omit archived or non-interactive history. `thread/loaded/list` intersects native loaded IDs with the current Bridge admissions. Bridge keeps the current epoch when the installed schema supports `account/updated.reason=workspaceRoutingReady` and an internal `account/read` snapshot confirms ChatGPT `authMode`, matching `planType` and a nonempty `userId`. The `userId` must match any previously verified identity in this epoch. The read leaves token refresh disabled and has a five-second verification budget. Other or unverifiable account updates retire the scoped generation, invalidate cursors, cached reads and approvals, and allow the owned App Server to recover on a new epoch. Previously dispatched writes require local reconciliation. Account discovery and authentication remain with native Codex. Account management, configuration writes, delete/archive, direct shell and filesystem RPCs are outside the tool allowlist.

Tool results are scoped projections. Public events and history omit approval payloads, patches, MCP calls' inputs and outputs, and selected command fields. Commands' output and other agent text can still be visible. Secret filtering is best effort. Use paired approval details for the authorized preview and local Codex for information omitted from the public projection. App visibility is supplemented by the epoch, Thread, handle and HMAC checks. HMAC proves possession of the pairing key. An external URL click does not confirm authorization. Native requests outside the supported approvals, including `item/tool/requestUserInput`, have no remote reply tool.

Read the envelope `state` and its safe error code. `requestRejected` identifies a local rejected request and `scopeRejected` identifies a stale or unauthorized scope. `rpcBusy`, `nativeBusy` and `threadCapacity` identify capacity limits. A native RPC failure uses `category: "nativeError"` with a safe numeric code when the scope is verified. `stage: "preflight"` marks a Thread lookup failure before dispatch of the requested operation. Unverified Thread lookups share one response with no native code so the caller cannot distinguish an absent Thread from an inaccessible one using the error fields. An authorized `thread/list` preserves its safe native error code and RPC ID. A successful empty list returns an empty result. `nativeResponseInvalid` and `bridgeError` are fixed diagnostics for unverifiable read responses and unexpected Bridge exceptions, respectively. A `pending`, `unknown` or `truncated` outcome has its own reconciliation path. A forwarded approval means the reply was written to native Codex. Check native events or history for the action outcome. [Windows trust and diagnostics guide](docs/windows-workspace.md#信任边界与安全诊断)

### Native history and size limits

`thread/read` defaults to `includeTurns: false`. With explicit `includeTurns: true` it can return full history within the limits below. `thread/resume` requests `excludeTurns: true` when the installed native schema supports it. Use `thread/turns/list` for Turn IDs and status, then `thread/items/list` for a selected Turn. The Bridge requests `itemsView: "summary"` for Turn pages when supported. `"notLoaded"` returns Turns with empty `items`, and `"full"` requests all saved items in that page. Even a native summary can contain a long message.

For example, call `codex_query` with the current epoch and `method: "thread/turns/list"`, `params: {threadId: "<native Thread ID>", sortDirection: "asc", itemsView: "notLoaded", limit: 10}`. The installed schema controls support for `asc`, `desc`, and `itemsView`. On Codex CLI 0.169.1 and 0.172.0 the native defaults are descending for Turns and ascending for items. Pass an opaque native `nextCursor` into the next query with the same scope and direction. The Thread event cursor from `codex_receive` is separate and scoped to its Bridge epoch and Thread.

- **128 KiB RPC envelope.** The limit counts UTF-8 JSON bytes including `epoch`, `rpcId`, retention and any `artifactDirectory`. MCP carries the envelope as both JSON text and structured content. The HTTP body is larger and depends on JSON escaping.
- **Oversized history.** `state: "partial"` and `truncated: true` mean no result rows from that page were delivered. `recovery.params`, when present, repeats the input page position with a smaller limit or less detail. For the first page it omits `cursor`. If `recovery.changes` is present, apply those changes to the original request and reuse its exact scope and cursor. A single item can exceed the limit even at `limit: 1`. When no smaller query is available, use the local Codex session for the full content.
- **Oversized write receipt.** `state: "ok"` with `truncated: true` includes verified Thread or Turn identity and available native status, plus the RPC ID and configured artifact path. Use scoped history for details. `state: "unknown"` means the outcome could not be verified. Reconcile using native history or the local Codex session before taking another action. Same-key lookup remains stable within its epoch and retention window.
- **Events.** Each Thread retains up to 256 events and 256 KiB. A receive budgets 24 KiB for event entries. A truncated event is marked and sets `gap: true`. Key detail reports skipped deltas in `skipped`. Use `detail: "all"` from a saved event cursor when the relevant messages remain in the window.
- **4 MiB native frame.** The JSONL transport can reject a frame before its type, RPC ID, or scope can be verified. In that case the owned App Server disconnects and recovery publishes a new epoch if restart succeeds. Re-check `bridge/status` before reading again and reconcile any dispatched write with an unknown outcome. Metadata-only requests and native pages reduce how often history hits this limit.

### RPC capacity and recovery

- **Queries.** Up to 128 query records can coexist, including up to 64 pending queries. Terminal query results expire after 60 seconds. When the query store is full, it can reclaim a terminal result already returned to a caller. Pending and uncollected terminal results remain available until they finish or expire. If a query RPC ID expired, issue the scoped read again.
- **Writes.** Up to 256 keyed writes have independent capacity. Accepted keys keep their RPC ID and result through completion and for 30 minutes afterward, including received errors and unknown outcomes. A different payload conflicts and a new key at capacity returns `rpcBusy` before dispatch. An unsupported method or invalid outer request is rejected before admission. An accepted request that fails local scope or policy validation retains its error receipt for the same window. An expired key can be treated as new. Reconcile an unknown or expired write with scoped history or the local Codex session before taking another action.
- **Native capacity.** The shared pipe has a 256-request limit and an 8 MiB write-buffer limit. Bridge reads can use 192 request slots and 6 MiB. Writes and their metadata/account-scope preflights use a separate 64 slots and 2 MiB. Check `bridge/status` for `rpcCapacity` when a limit is reached. An abandoned dispatched request releases its local wait and keeps a minimal ID charged against native capacity until a matching reply or disconnect. An unsent queued frame is removed. An active pipe write remains charged until the callback or transport closure.
- **Local association.** The Bridge gives an accepted RPC 120 seconds to return a verifiable response, including its preflights. This allows four maximum receive windows and exceeds the controlled 17-second native delivery delay measured in G06. A receive wait can return `pending`. If all 64 waiters are busy, an accepted request returns its RPC ID immediately and can be polled with `waitMs: 0`. When the association expires, a read can be retried. An unsent write returns an error, while a dispatched write returns `unknown` with any verified reconciliation IDs. Late replies cannot update the expired receipt. This budget applies to RPC responses. A Turn with a received start receipt can continue running, with its existing event and approval handling.
- **Unconfirmed Thread admission.** A dispatched start or resume without a verified receipt keeps one place in the shared 32-Thread admission limit for that epoch. An unconfirmed resume fences that Thread ID. An unconfirmed start with unknown identity fences further resumes until the epoch ends. Use native history or the local Codex session to reconcile. Already admitted Threads continue to use their existing scope and event cursors.

### Release and resume a Thread

When the person explicitly asks to release an idle Thread, call `codex_call` with the current `expectedEpoch`, a fresh `requestKey`, `method: "thread/unsubscribe"` and `params: {threadId: "<native Thread ID>"}`. The installed native schema must support the method. It releases the subscription shared by all Chats on that Bridge connection. Closing a Chat or pausing polling does not release it. Active work, pending approvals, scoped RPCs and uncertain state block release.

- A successful receipt reports the native status in `result.status`. `unsubscribed` means this connection was removed from the subscription. `notSubscribed` means it was already absent. `notLoaded` means the runtime is absent. Each allows Bridge to reclaim the verified local admission and event window. Native history remains available through scoped reads. The native runtime can remain in `thread/loaded/list` until App Server unloads it.
- A native `thread/closed` notification carries a Thread ID only. During a release, `closeObserved: true` records a notification seen while the request was pending. The native RPC reply determines success. An `unknown` release keeps the slot and fences further writes to that Thread in the current epoch. Reconcile in the local Codex session or through scoped history, keeping the original key for receipt lookup.
- Use `thread/resume` with a fresh key to resume after a confirmed release. It rechecks the authorized account, directory and idle status. The new window requires a new event cursor. Old long polls, cursors and approval handles become stale. Thread IDs with no matching release history keep ordinary Thread-level events. A schema-valid MCP elicitation with no Turn ID can inherit the confirmed active Turn in that window.
- Bridge keeps 64 exact released IDs and a fixed 64 KiB summary of older releases for the native connection. A matching ID returns `eventScope: "turnOnly"` in resume and event receipts. `eventScopeReason` is `releasedThread` for an exact match or `possiblePastRelease` for a summary match. In that window, events and approvals need a verified Turn ID. The summary can conservatively match a previously unseen ID as it fills. Releases continue to free admission slots at capacity. The index resets on a new native connection. Elapsed time and `thread/closed` carry no proof that all earlier messages drained.


### Build identity and upgrades

Bridge uses the private package version in `package.json` for the MCP server, the native initialize client, and `bridge/status.bridgeVersion`. The current `0.0.0` identifies an unreleased development build. `codexVersion` is the installed CLI version pinned at startup. The legacy `version` field is a deprecated alias for `codexVersion`. The MCP Apps protocol, approval card, and proof format keep their own versions.

`bridge/status.build` reports the startup checkout's base commit when Git can verify it, the SHA-256 of the observed deployment, and the dependency metadata check. `clean` means the scoped source and index match that commit with Git line endings accounted for, and the direct installed package versions match the lockfile. The scope covers runtime JavaScript, the approval HTML, launchers, and the package and lock files. Other project files, local settings and credentials are outside this scope. `dirty`, `mismatch`, and `unknown` identify changed scoped source, incompatible package metadata, and incomplete evidence such as missing Git. The hash and commit describe the observed startup files. The check covers direct dependency versions and does not attest dependency code, the operating system, or the entire running process.

Bridge checks this deployment around runtime loading and pins the approval HTML before opening the listener. An enabled card that cannot be loaded fails startup. An already running Bridge keeps its captured identity and card across checkout changes. On Windows, the launcher and `npm run doctor` compare the authenticated running status to the checkout and the configured executable. They show both identities and warn if either is dirty, unknown, or different. Doctor returns nonzero for those warnings, even when the listener and Tunnel are reachable. An existing authenticated Bridge is left running and its dependencies are left alone. Arrange updates and any needed restart manually.

`nativeIdentity` contains the SHA-256 of the canonical native executable and of the generated schema inputs actually loaded by Bridge. Bridge checks the executable around schema generation and before and after native initialization. Recovery can publish a new epoch only with the same executable identity and valid initialization under the pinned schema. A changed, missing, or unverifiable executable stops recovery with a fixed diagnostic. Inspect the intended local installation before restarting Bridge manually, then reconcile unknown writes before acting. The checks guard ordinary update and replacement races at the verification points. They do not provide OS-level attestation against a replacement that changes back between observations. No automatic upgrade or write replay is performed.


## G01: local preparation (Windows PowerShell)

Use a trusted private connector that only the owner can access. The loopback token below authenticates the Tunnel Runtime to the local HTTP service, not the remote ChatGPT identity. Do not use a public/shared connector or bypass an account restriction. Start the probe only with the local owner's permission to create temporary test files.


### Optional single-terminal startup helper

For G01 only, the local owner can use the checked-in helper. Stop the previous embedded demo client first (Ctrl+C in its own terminal); then run from the repository root:

```powershell
.\scripts\g01-local.ps1 -TunnelClientPath '<verified official Windows executable>' -PreviousTunnelStopped
```

The helper installs the exact declared dependencies, runs the two test commands, starts the marker-only MCP service, checks a read-only initialization response, then runs the Tunnel Client in the foreground. It prompts for the existing Tunnel ID/key when absent and avoids passing the control-plane key to the marker process or npm. It does not download a Tunnel binary, stop an existing client, write a marker, change connector permissions, or start Codex. Prefer the official Runtime-only binary; the already verified Full Client can be used **only for this feasibility diagnostic**, without exposing its admin UI, if its installed version supports the documented HTTP flags. Runtime-only compatibility remains a separate formal deployment gate. Keep the terminal open and refresh the private connector. Return to Chat for the genuine authorized write and readback. If PowerShell blocks the script under local policy, use the manual commands below rather than bypassing the policy. Retain the generated lockfile and actual test output for Chat to review; do not merge.

The helper has been reviewed as source but not executed on Windows in this Chat environment; it is an optional convenience, not evidence of G01.

### Manual startup

From the checked-out `develop` branch, with Node.js 22.13+ and npm:

```powershell
node --version
npm --version
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run test:mcp
```

Use the committed `package-lock.json` for reproduction. Do not proceed to the remote test if dependency installation or the local MCP integration test fails.

Start the probe in its own local process:

```powershell
$env:G01_POC_TOKEN = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"
$env:G01_POC_PORT = '8765'
Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList 'poc/g01/server.mjs' -WorkingDirectory (Get-Location).Path -PassThru
```

Record the evidence directory printed by the new process locally. Keep it running. The server binds only `127.0.0.1`, has no shell/file-path tool, and creates at most ten random marker files in a fresh temporary directory. The token must not appear in Git, logs, screenshots or the Chat prompt.

Stop the previous embedded demo Tunnel client first. Use the verified official Runtime-only binary (not the Full Client admin UI). In the same parent PowerShell session, set the existing `CONTROL_PLANE_TUNNEL_ID` and `CONTROL_PLANE_API_KEY` privately if needed. Set `$runtime` to the actual installed `tunnel-client-runtime.exe` path, then run:

```powershell
& $runtime run `
  --control-plane.tunnel-id $env:CONTROL_PLANE_TUNNEL_ID `
  --mcp.server-url 'channel=main,url=http://127.0.0.1:8765/mcp' `
  --mcp.extra-headers 'X-G01-Token: env:G01_POC_TOKEN' `
  --mcp.discovery-extra-headers 'X-G01-Token: env:G01_POC_TOKEN' `
  --health.listen-addr 127.0.0.1:0
```

Check the binary's help and readiness at its reported local health address. Runtime-only compatibility and the installed version remain to be verified. Reuse the existing tunnel; do not run two clients on it. Refresh the private ChatGPT connector's tool definitions through the supported UI. Verify the actual metadata: `g01_write_marker` is a write tool (`readOnlyHint: false`); `g01_read_marker` is read-only. No authorization workarounds.

## Real ChatGPT acceptance

1. Ask the user to explicitly authorize one temporary marker write. Generate a fresh 32-character lowercase hexadecimal challenge.
2. From the actual Chat session call `g01_write_marker` with that challenge. Record the returned `id`, `challenge` and `createdAt`.
3. Call `g01_read_marker` with the returned ID. Compare the returned fields. Independently open the matching JSON file in the local evidence directory; verify its content matches both results. A successful local test alone is not G01.
4. Record the versions, tool annotations, actual tool calls, local file evidence and any authorization errors. Never record credentials. If the host hides, rejects or prohibits the write tool, G01 is BLOCKED; do not relabel it read-only or route a write through another tool.
5. Stop the probe and the temporary tunnel binding. After evidence has been recorded, the local owner may delete only the printed POC evidence directory and clear the POC token, then restore the original demo binding if needed.
