# Codex Bridge

[简体中文](README.zh-CN.md) · [Windows configuration](docs/en/windows-workspace.md) · [Architecture](docs/architecture.md) · [Support matrix](docs/support-matrix.md)

## Collaborate across ChatGPT and local Codex

Codex Bridge connects ChatGPT Chat and local Codex for collaborative software development. Use ChatGPT Chat to clarify requirements, discuss architecture, challenge proposals, plan work, review changes and make decisions. Local Codex works in the real repository, edits code, and runs commands, tests, builds and Git. Bridge routes scoped requests to Codex and carries progress, events, results, approvals and recovery information back to ChatGPT.

One trusted local operator and a shared private ChatGPT connector define the trust boundary. Codex App Server and the operating system handle execution, native approvals, the filesystem sandbox and network enforcement. Bridge pins and verifies native policy. It does not provide a second Agent Loop, execution engine, task manager or OS sandbox. [Architecture](docs/architecture.md)

## Quick Start on Windows 11

1. **Install an approved build.** Use PowerShell 7.2+, Node.js 22.13+ with npm, and a locally installed and signed-in Codex CLI. Choose a [pinned Git checkout](#start-the-bridge-on-windows-11) (requires Git on PATH) or an [approved offline tarball](#install-an-approved-offline-package-windows). The npm package remains private and unpublished.
2. **Choose your configuration.** With no explicit file and no user config, Bridge uses `%LOCALAPPDATA%\CodexBridge\workspace` with `read-only`, `on-request`, reviewer `user`, and reasoning effort `high` for new Threads. The advanced [config.example.json](config.example.json) instead uses `danger-full-access`, `on-request`, reviewer `auto_review`, and `high`. It gives Codex the local user's filesystem and network permissions. Set existing absolute directories in `allowedRoots`, which checks the exact canonical Thread `cwd`. Use `xhigh` only as an explicit override where supported. Installed `config edit` creates the advanced template if missing and preserves existing files. Review and save the chosen policy before starting.
3. **Start locally.** Use the matching command below. If you selected a file explicitly, keep the same `--config` path for editing, starting, configuring and diagnosing. Enter your existing Tunnel ID and Runtime Key only at the local prompt. Configure can start Bridge and Tunnel.
4. **Connect through the existing authorized private ChatGPT Connector.** You need its private Tunnel already provisioned. Bridge cannot provision either. Run the matching doctor command, then ask ChatGPT to call `bridge/status` and check `ready: true`. Installation, package identity, and live host connectivity are separate checks.
5. **Try a read-only task.** Ask ChatGPT to start a Codex task in the exact authorized workspace shown by Bridge and run `Write-Output 'BRIDGE-HELLO'`. Check that the Turn completes and returns the marker.

| Install method | Start and diagnose | Configure |
| --- | --- | --- |
| Fixed source checkout | `npm run start`, `npm run doctor` | Edit the chosen JSON file locally. Use `npm run start:configure` for Tunnel credentials. |
| Approved offline package | `codex-bridge start`, `codex-bridge doctor` | `codex-bridge config edit` for JSON, `codex-bridge configure` for Tunnel credentials. |

## Start the Bridge on Windows 11

Use Git on PATH, PowerShell 7.2 or later, Node.js 22.13 or later with npm, and a locally installed Codex CLI with your existing login. Start with an existing authorized private ChatGPT Tunnel and connector. This repository does not provision them. Use the [support matrix](docs/support-matrix.md) for verified combinations and evidence limits.

Install from a Git checkout pinned to an approved full commit SHA or a published release tag. GitHub's automatic source archives omit Git metadata, so they cannot provide a verified build identity for the Windows doctor.

```powershell
git clone --no-checkout https://github.com/devcodex-labs/codex-bridge.git
Set-Location codex-bridge
$bridgeRef = Read-Host 'Approved full commit SHA or published release tag'
git switch --detach $bridgeRef
git rev-parse HEAD
```

After checkout succeeds, confirm that the reported commit matches the approved build. Then run this command from the checkout.

```powershell
npm run start
```

The launcher installs the locked npm dependencies when needed, verifies and caches the pinned official Tunnel Runtime-only v0.0.21 binary, generates a private loopback token, and opens a separate console for the Bridge. An existing private connection was exercised. Fresh binding remains unverified. The Bridge finds the installed native Codex from PATH or the Windows npm installation, generates schemas from the same executable, and starts its own stdio App Server.

- **Connect once:** enter the existing **ChatGPT Tunnel ID** and **Tunnel Runtime Key**. The launcher masks the key and saves it with Windows DPAPI in `%LOCALAPPDATA%\CodexBridge\instances\<instance-id>\tunnel.local.json` after the launched Runtime completes a verified control-plane poll. Later launches reuse it. Use `npm run start:configure` to enter a replacement. Failed verification preserves the saved credentials. Environment-supplied credentials apply to the current launch.
- **Default workspace** uses `%LOCALAPPDATA%\CodexBridge\workspace` in `read-only` mode and listens on `127.0.0.1:8765`. No configuration file is needed.
- **Your own repositories:** `config.example.json` is an advanced template. Replace the `allowedRoots` placeholder with an existing absolute directory. Set `tempArtifactsDir` to an absolute local path or remove it. The template enables `danger-full-access`, which lets Codex use your Windows account's filesystem and network permissions. `allowedRoots` limits the exact session `cwd`. Copy the edited template to `%LOCALAPPDATA%\CodexBridge\config.json`, or keep a personal `config.json` in the checkout and select it with `npm run start -- --config .\config.json`. A legacy `config.local.json` can also be selected with `--config`. With no explicit selection and no file at the default path, Bridge uses `%LOCALAPPDATA%\CodexBridge\workspace` in `read-only` mode. [Configuration template](config.example.json) · [Windows configuration](docs/en/windows-workspace.md)
- **Temporary deliverables** can share a suggested destination. Set `tempArtifactsDir` once in the selected Bridge configuration, for example to `C:/path/to/artifacts`. Successful `thread/start`, `thread/read`, and `thread/resume` RPC envelopes expose the Thread's stable path as `artifactDirectory`, alongside the native `result`. [Windows artifact paths](docs/en/windows-workspace.md#choose-an-artifact-destination)
- **Tunnel restart** uses Ctrl+C in the launcher window, then the same command in that PowerShell session. The launcher can reuse the live Bridge and its loopback token. To stop the Bridge itself, press Ctrl+C in its separate window.
- **Approvals** default to `approvalPolicy: "on-request"` and `approvalsReviewer: "user"`. Both the Windows launcher and the manual entry point reject the retired `--web-approvals` option. Set policy in the selected Bridge configuration. Codex native automatic review of eligible requests uses `approvalsReviewer: "auto_review"` with `approvalPolicy: "on-request"`. [Windows configuration guide](docs/en/windows-workspace.md#configure-approvals-network-access-and-new-thread-models)
- **Browser approvals** directly display a bounded preview in English or Simplified Chinese. The card shows operation locations, eligible network targets, file paths and change types, and supported non-sensitive form fields. Allowing a request requires independent confirmation in the local Bridge console. Additional permissions and URL authorization offer refusal only. [Setup and acceptance](docs/en/windows-workspace.md#handle-approvals-in-chatgpt)

When the Runtime is ready, refresh the existing private ChatGPT connector. Bridge exposes `codex_query`, `codex_call`, `codex_receive`, and `codex_respond`. Chat clients can use `codex_progress_read` to read Turn facts and optionally `codex_progress_card` to display them. With browser approvals enabled, open `codex_approval_card` for the preview and available decisions. Choose Approve once to request confirmation in the local Bridge console. Bridge forwards acceptance only after local confirmation and a fresh validation. After updating Bridge, refresh the ChatGPT plugin and verify `codex_approval_card`, `codex_approval_read`, and `ui://codex-bridge/approval-v4.html`.

The loopback token authenticates the Runtime to the Bridge. The private connector controls remote access. For manual operation, use `node src/index.mjs [local-configuration.json]` with a local `CODEX_BRIDGE_TOKEN` and run the Runtime separately. [Official Runtime-only binary](https://github.com/openai/tunnel-client/releases/tag/v0.0.21)

Bridge starts Codex with an allowlist of environment variables for paths, home and temporary directories, locale, and native Codex directories. The control-plane key, Bridge token, and model API keys are excluded. Tool setups that depend on arbitrary variables from the launch shell can therefore behave differently in the owned App Server.

A Bridge approval handle is available for up to 120 seconds. If the request is still open when the handle expires, Bridge attempts to refuse it. Codex can resolve the request earlier. Terminal confirmation waits for up to 20 seconds or the remaining handle lifetime, whichever is shorter. The browser card waits up to 25 seconds for each host tool call. If the browser times out after sending a decision, the submission outcome is unknown. Query the request or native state before taking further action. These waits apply to approvals and UI calls, leaving the Turn to run according to native Codex behavior.

Run `npm run doctor` for source or `codex-bridge doctor` for the offline package in a second Windows terminal to check the installed Codex CLI, the running Bridge, and local Tunnel Runtime readiness. The Bridge check shows the loaded default model and reasoning effort. Doctor exits with 0 when all checks pass and 1 for a failed check or a deployment identity warning. The end-to-end connection is verified by calling `bridge/status` from ChatGPT.

For a local config in the checkout, keep the same explicit path:

```powershell
npm run start -- --config .\config.json
npm run doctor -- --config .\config.json
```

## Advanced reference

### Call and observe

1. Call `codex_query` with `{"method":"bridge/status"}` and record readiness, Codex version, epoch, and methods. Discovery and status do not create a Thread.
2. Call `codex_call` with the current `expectedEpoch`, a fresh `requestKey`, `method: "thread/start"`, and `params: {cwd: "<authorized directory>"}`. For an already loaded Thread, retrieve its metadata with `codex_query`, `method: "thread/read"`, and `params: {threadId: "<native Thread ID>", includeTurns: false}`. Use the native Thread ID and a new key for `turn/start`. When a task needs a temporary file, use the destination specified by the user or include the returned `artifactDirectory` in the task itself, for example “Save the report as `<artifactDirectory>\report.md` and verify it exists.” Existing sandbox and approval settings govern writes.
3. Read `codex_receive` with the epoch, explicit Thread ID, and its cursor. For a pending RPC, supply its `rpcId` instead. Check the actual native terminal event and status. For long Turns, use the same Thread ID and cursor in a later Chat turn. Each receive waits at most 30 seconds.
4. On a gap, truncation, or unknown outcome, use scoped native history to reconcile. The request-key retention applies to one epoch. Avoid replaying an unknown or expired write. Previously unseen Threads require installed native account-scoping fields for history and resume.
5. For an active Turn, `turn/steer` requires its expected ID and `turn/interrupt` requires its explicit ID. `codex_respond` takes a pending Thread-bound handle and a native decision. Check the native event or final Turn state after the reply.
6. In an isolated acceptance run, confirm that an owned native disconnect temporarily reports `ready: false` and then publishes a fresh epoch on the same listener. Query native history before explicitly resuming an idle Thread. Record the old and new epochs, close confirmation, and recovery status.

The Bridge uses one native process across multiple Threads and retains bounded communication records. See the [acceptance record](https://github.com/devcodex-labs/codex-bridge/blob/main/docs/evidence/R2-verification.md) for the Windows, concurrency, approval, and restart evidence.

### Choose a model, reasoning effort and mode

In ChatGPT Chat, query `model/list` with the current epoch before dispatching a task to local Codex. Use each returned model's `supportedReasoningEfforts` to choose a valid pair. `includeHidden` defaults to `false`. Paginate with `cursor` and `limit` when needed. Model availability is reported by native Codex.

Set `model` and `effort` in `turn/start.params` for ordinary execution. Omit them to inherit the Thread's current settings. An override applies to the new Turn and becomes a default for later Turns in that Thread. `turn/steer` accepts neither override. The local `defaultModel` and `defaultReasoningEffort` preferences still apply to new Threads.

If `bridge/status.methods` includes `collaborationMode/list`, query it with empty parameters for Codex's Plan and Default presets. Plan is a collaboration mode. Pair a model from `model/list` with a supported effort, using the native preset as a guide. For example, dispatch `turn/start` with these `params`, a current epoch and a new request key, then follow the native events and result with `codex_receive`.

```json
{
  "threadId": "<native-thread-id>",
  "input": [{ "type": "text", "text": "Inspect the repository and propose a test plan." }],
  "collaborationMode": {
    "mode": "plan",
    "settings": { "model": "<selected-model>", "reasoning_effort": "<supported-effort>" }
  }
}
```

The inner wire key is `reasoning_effort`. Bridge supplies `developer_instructions: null` for Codex's built-in instructions. A top-level `model` or `effort` can fill a missing nested value. Duplicate values must match. Bridge sends only the normalized `collaborationMode` when a mode is supplied because native Codex gives that object precedence. Use explicit `mode: "default"` to leave Plan. With no mode field, native Codex uses the Thread's current mode. Plan leaves the existing sandbox and approval policy in force.

### Optional Chrome MCP

Native Codex can use `chrome_dedicated` for ordinary browser work and `chrome_headless` for explicitly isolated work that needs no human interaction. The Windows doctor reads the local Codex MCP inventory and checks matching local entries. Native tool discovery and browser health require separate verification. Use the local configuration preview and conflict checks before explicitly registering an entry. [Windows Chrome MCP setup and diagnostics](docs/en/windows-workspace.md#optional-chrome-mcp)

### Collaboration and Goal metadata

The MCP initialization response offers advisory instructions on capability selection and collaboration between the host, Codex and Bridge. Host handling remains pending verification.

When `bridge/status` lists `thread/goal/get`, use `codex_query` with the current epoch and an admitted `threadId` to read native Goal status, budget and usage metadata. Bridge omits objective text. Goal is persistent Thread state with its own lifecycle. Goal mutations and native Review dispatch are unavailable through Bridge. The isolated native POC verified paused Goal metadata and cleanup. Real Goal and Review execution remain pending verification.

### Answer native Plan questions

The H04 ChatGPT test answered a native question and completed in the same Turn. See the [support matrix](docs/support-matrix.md) for the measured result and client limits.

When `bridge/status.result.userInput` is `true`, `codex_receive` can return an `item/tool/requestUserInput` entry in `pendingRequests` for a verified Turn. Present its questions and options to the person. Wait for an explicit answer to every question. Never guess their choice, select a recommendation automatically, or ask for credentials. Use the separate native approval flow when authorization is required.

Use the same `epoch`, `threadId` and `requestHandle` in `codex_respond`. For a question with ID `path` and a selected option labeled `Tests`, send `result: {"answers":{"path":{"answers":["Tests"]}}}`. Keep every question ID and option label exact. Optional notes use a second string `"user_note: <text>"`. When `isOther` is true, Codex's extra choice is `"None of the above"`, with an optional note. A question without options takes one `"user_note: <text>"` entry. Bridge refuses secret questions, recognizable credentials, and text it cannot send unchanged. Never enter credentials in these answers.

To cancel, send only `error: {"code":-32000,"message":"Cancelled by user"}`. A verified blocking question has `expiresAt: null` and waits for an answer, cancellation, native resolution, Turn end or loss of its verified scope or connection. Non-blocking questions and questions awaiting a verified Turn receipt have a two-minute Bridge limit. Expiry returns a native error. It does not send an empty answer or reproduce Codex TUI’s countdown. The bounded queue holds up to eight questions within its sixteen slots. After reconnecting, check the pending list in the current epoch. A new epoch invalidates the old handle. Reconcile an unknown reply before proceeding.

The scoped `bridge/userInputUnavailable` event reports a reason such as `unsafeQuestion`, `capacity` or `expired`. Explain the reason to the person and check the native Turn state before continuing. The event carries no question or answer text. Credential filtering is best effort. [Architecture](docs/architecture.md#threads-events-and-approval)

### Follow a Turn in Chat

After a successful `turn/start`, or once native history has identified a Turn in an admitted Thread, optionally open `codex_progress_card` with its exact `epoch`, `threadId` and `turnId`. Use the native `result.turn.id` from `turn/start` or its finalized RPC receipt. Opening and refreshing are read-only. The card fixes those IDs on open and verifies the Turn from native evidence. When evidence is pending or on a later event page, the card shows an unknown status and can continue with a manual refresh. Chat and Work can keep using `codex_receive` directly.

The optional `components` array selects and orders distinct IDs: `status`, `stage`, `plan`, `completed`, `next`, `waiting`, `verification`, and `updated`. The default is `status`, `waiting`, `updated`, `plan`. The components draw from the same scoped facts. Only a current native plan can supply a current stage. Verification shows an observed native command exit code when available. Acceptance remains unconfirmed. The card retains its scope and layout during refresh, including its 60-second cadence while the active document reports itself visible.

`codex_progress_read` returns facts without opening a card. Answer in text when that suffices, when the host cannot display the resource, or when the host cannot reuse an open card across messages. Host iframe visibility and cross-message reuse depend on the client and still need live verification.

For follow-up reads, pass the `cursor` and signed `continuation` from the same `codex_progress_card` or `codex_progress_read` response for that Turn. Event cursors from `codex_receive` are rejected. If the pair is unavailable or expired, a fresh read takes only the Turn scope and evaluates the evidence still available. `planPartial: true` marks a partial list even when the plan is current. A partial plan cannot establish a unique stage or the full set of completed or pending steps.

The card retains the last verified native plan after completion, failure or interruption and keeps each step's reported status. Only a complete, trustworthy plan shows completed steps out of the total and a bar based on step count. Partial or outdated lists are labeled. The full plan component takes precedence over duplicate completed and pending lists.

The card shows the absolute and relative time of the last successful check. After more than 120 seconds without a successful check, an active card warns that its snapshot may be outdated. Terminal cards continue to show the age of the last check. Local display time adds no MCP calls. For an active Turn, `elapsedMsAtRead` is an optional Bridge-clock estimate from the native Turn start in Unix seconds. The card advances it with its local monotonic clock while evidence is current. If the start is missing, contradictory or ahead of the Bridge clock, the running estimate is unavailable. A known terminal `durationMs` stays fixed. Visible, nonterminal cards refresh every 60 seconds and support manual refresh. Waiting reasons require verified evidence, and unresolved or conflicting terminal states remain uncertain. The measured ChatGPT progress and timing result was accepted on the fixed build. See the [support matrix](docs/support-matrix.md) for the native-plan and client timing limits. [Architecture](docs/architecture.md#read-only-chat-progress)

### Tools and status

| Tool | Use |
| --- | --- |
| `codex_query` | Read `bridge/status` or a scoped native query. The status needs no epoch. Native reads use the returned `expectedEpoch`. |
| `codex_call` | Dispatch an allowed native write with `expectedEpoch`, `requestKey`, `method` and `params`. |
| `codex_receive` | With `epoch`, choose either `threadId` and optional event `cursor`, or `rpcId`. `waitMs` accepts 0–30,000. Polling never starts or cancels a Turn. |
| `codex_respond` | Reply with `epoch`, `threadId`, `requestHandle` and one native result or error. Acceptance requires independent local human confirmation. |
| `codex_progress_card` | Optionally open a scoped read-only card with an ordered component selection. |
| `codex_progress_read` | Read scoped facts for a text response or refresh an open card. |
| `codex_approval_card` | Open a pending request with a bounded preview. `codex_approval_read` refreshes it, and `codex_approval_submit` requires independent local confirmation for Allow. |

`bridge/status` reports readiness, epoch, methods, installed Codex and Bridge versions, deployment identity, and native recovery. For method discovery use the status from the running process. The supported native subset is also described in the [architecture](docs/architecture.md).

### Trust boundary and public diagnostics

One trusted local operator owns the Bridge and its shared private connector. All Chats on the connector share that trust boundary. Thread IDs, Turn IDs and event cursors route work within the connection. The allowed roots select exact canonical Thread working directories. Codex enforces the task sandbox. Read-only limits task writes, workspace-write uses the native workspace policy and configured network flag, and full access uses the local user's filesystem permissions and network access. Bridge pins the local policy on starts and resumes and rejects mismatching native receipts. Windows network enforcement depends on the native sandbox implementation. In the isolated 0.169.1 `unelevated` check, the controlled loopback endpoint was reachable with the network flag both on and off. [Native Windows sandbox guidance](https://learn.chatgpt.com/docs/windows/windows-sandbox)

Historical discovery uses native `currentAccountOnly` plus the exact cwd. Before exposing an unfamiliar Thread, Bridge verifies its ID against that list in one ID-filtered lookup when available, or up to ten pages of 100 on older native schemas. Native default filters may omit archived or non-interactive history. `thread/loaded/list` intersects native loaded IDs with the current Bridge admissions. Bridge keeps the current epoch when the installed schema supports `account/updated.reason=workspaceRoutingReady` and an internal `account/read` snapshot confirms ChatGPT `authMode`, matching `planType` and a nonempty `userId`. The `userId` must match any previously verified identity in this epoch. The read leaves token refresh disabled and has a five-second verification budget. Other or unverifiable account updates retire the scoped generation, invalidate cursors, cached reads and approvals, and allow the owned App Server to recover on a new epoch. Previously dispatched writes require local reconciliation. Account discovery and authentication remain with native Codex. Account management, configuration writes, delete/archive, direct shell and filesystem RPCs are outside the tool allowlist.

Tool results are scoped projections. Public events and history omit approval payloads, patches, MCP calls' inputs and outputs, and selected command fields. Commands' output and other agent text can still be visible. Secret filtering is best effort. The approval preview is readable by an authenticated MCP caller. Raw commands, patches, permission profiles, URL payloads and form defaults stay out of the card. Form selections use opaque IDs scoped to the current request, preview and field. The server resolves these IDs and validates the native reply. Credential-like or ambiguous labels leave only refusal options. Both reply tools recheck the admitted canonical working directory after local confirmation and immediately before the native write. Host UI metadata and a card click do not establish independent human authorization. In-card independent authorization remains unverified. A question reply is a separate RPC from an approval. When native Guardian is enabled, Codex can retain that reply as verified-answer evidence for automated review. Bridge cannot attest that the person authored a remote reply. The trusted operator is responsible for the source of remote replies on the shared private connector. Codex determines how Guardian uses that evidence.

Read the envelope `state` and its safe error code. `requestRejected` identifies a local rejected request and `scopeRejected` identifies a stale or unauthorized scope. `rpcBusy`, `nativeBusy` and `threadCapacity` identify capacity limits. A native RPC failure uses `category: "nativeError"` with a safe numeric code when the scope is verified. `stage: "preflight"` marks a Thread lookup failure before dispatch of the requested operation. Unverified Thread lookups share one response with no native code so the caller cannot distinguish an absent Thread from an inaccessible one using the error fields. An authorized `thread/list` preserves its safe native error code and RPC ID. A successful empty list returns an empty result. `nativeResponseInvalid` and `bridgeError` are fixed diagnostics for unverifiable read responses and unexpected Bridge exceptions, respectively. A `pending`, `unknown` or `truncated` outcome has its own reconciliation path. A forwarded approval means the reply was written to native Codex. Check native events or history for the action outcome. [Windows trust and diagnostics guide](docs/en/windows-workspace.md#trust-boundary-and-safe-diagnostics)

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

The first formal release target is `v1.0.0`, via GitHub Releases. The internal `1.0.0` identifies the current unpublished candidate. The npm package is private. Bridge uses the package version in `package.json` for the MCP server, the native initialize client, and `bridge/status.bridgeVersion`. `codexVersion` is the installed CLI version pinned at startup. The legacy `version` field is a deprecated alias for `codexVersion`. The MCP Apps protocol and approval card URI keep their own versions.

`bridge/status.build` reports the startup checkout's base commit when Git can verify it, the SHA-256 of the observed deployment, and the dependency metadata check. `clean` means the scoped source and index match that commit with Git line endings accounted for, and the direct installed package versions match the lockfile. The scope covers runtime JavaScript, the approval HTML, launchers, and the package and lock files. Other project files, local settings and credentials are outside this scope. `dirty`, `mismatch`, and `unknown` identify changed scoped source, incompatible package metadata, and incomplete evidence such as missing Git. The hash and commit describe the observed startup files. The check covers direct dependency versions and does not attest dependency code, the operating system, or the entire running process.

Bridge checks this deployment around runtime loading and pins the approval HTML before opening the listener. An enabled card that cannot be loaded fails startup. An already running Bridge keeps its captured identity and card across checkout changes. On Windows, the launcher and `npm run doctor` compare the authenticated running status to the checkout and the configured executable. They show both identities and warn if either is dirty, unknown, or different. Doctor returns nonzero for those warnings, even when the listener and Tunnel are reachable. An existing authenticated Bridge is left running and its dependencies are left alone. Arrange updates and any needed restart manually.

`nativeIdentity` contains the SHA-256 of the canonical native executable and of the generated schema inputs actually loaded by Bridge. Bridge checks the executable around schema generation and before and after native initialization. Recovery can publish a new epoch only with the same executable identity and valid initialization under the pinned schema. A changed, missing, or unverifiable executable stops recovery with a fixed diagnostic. Inspect the intended local installation before restarting Bridge manually, then reconcile unknown writes before acting. The checks guard ordinary update and replacement races at the verification points. They do not provide OS-level attestation against a replacement that changes back between observations. No automatic upgrade or write replay is performed.

## Troubleshooting

Run `npm run doctor` for source or `codex-bridge doctor` for the offline package on Windows, then call `bridge/status` from the private connector. Recheck the native executable and local policy if the process reports a mismatch, the native schema lacks a capability, or a writable session is refused. Keep the old request key for reconciliation when an outcome is unknown. For a new epoch, read history under the new scope before explicitly resuming eligible work. [Windows diagnostics](docs/en/windows-workspace.md#startup-diagnostics)

## Stop and uninstall

Stop the launcher and Bridge with Ctrl+C in their own terminals when it is safe to interrupt local work. A Tunnel-only stop leaves Bridge running. To remove a source checkout, first retain any local configuration and output you need outside it, then remove the checkout and its dependency directory. The launcher cache and saved Windows credentials are local to this user under `%LOCALAPPDATA%CodexBridge`; remove only the Bridge-owned items you intend to discard. Preserve the workspace and artifact files unless you want to remove that data too. The installed Codex CLI, Codex home and upstream private connector are managed separately. [Windows removal details](docs/en/windows-workspace.md#upgrade-and-remove)

## Tests and maintenance

Use Node.js 22.13 or later. From the checkout, run:

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

`npm test` runs all maintained Node suites once, including G01 marker and MCP. Use `npm run test:core`, `npm run test:integration` and `npm run test:mcp` for focused checks. Real native App Server checks are opt-in. Windows CI runs the PowerShell launcher checks and pinned native smoke separately.

On Windows, also run the launcher checks described in [CONTRIBUTING](https://github.com/devcodex-labs/codex-bridge/blob/main/CONTRIBUTING.md). GitHub CI covers Windows and Ubuntu. Scope and native test evidence are in the [support matrix](docs/support-matrix.md). Follow [SECURITY](https://github.com/devcodex-labs/codex-bridge/blob/main/SECURITY.md) for private vulnerability disclosure and [CHANGELOG](https://github.com/devcodex-labs/codex-bridge/blob/main/CHANGELOG.md) for unreleased changes.

## Maintainer-only G01 POC

The [G01 marker probe](https://github.com/devcodex-labs/codex-bridge/blob/main/docs/maintainers/g01-poc.md) is a historical feasibility procedure. The probe is separate from Bridge and does not establish real ChatGPT host or Runtime-only deployment acceptance.

## License

Codex Bridge source code is licensed under the [MIT License](LICENSE).

The official [Tunnel Runtime-only binary](https://github.com/openai/tunnel-client/releases/tag/v0.0.21) is a separate upstream download and retains its [Apache-2.0 license](https://www.apache.org/licenses/LICENSE-2.0).


## Install an approved offline package (Windows)

Obtain the tarball, version and expected SHA-256 from the official owner-approved distribution record. Use an approved fixed source checkout if no such artifact is available. Check the checksum before installing and compare the reported version with that record. The filename below assumes you already have the approved local file.

```powershell
Get-FileHash -Algorithm SHA256 .\codex-bridge-1.0.0.tgz
# Proceed only after comparing the hash with the approved record.
npm install --global --offline --ignore-scripts .\codex-bridge-1.0.0.tgz
codex-bridge --version
```

For an explicit config, use the same file throughout, for example:

```powershell
codex-bridge config edit --config .\bridge-config.json
codex-bridge start --config .\bridge-config.json
# In a second PowerShell, from the same directory:
codex-bridge doctor --config .\bridge-config.json
```

`config edit` opens Notepad without overwriting an existing file. Without `--config`, it targets `%LOCALAPPDATA%\CodexBridge\config.json`. Review the advanced template before using a newly created file. `codex-bridge configure` is equivalent to `codex-bridge start --configure` and can start both processes. [Package identity and upgrade guidance](docs/en/windows-workspace.md#npm-package-candidate-windows-first)
