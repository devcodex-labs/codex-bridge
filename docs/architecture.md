# Architecture

[简体中文](architecture.zh-CN.md) · [README](../README.md) · [Support matrix](support-matrix.md)

## Run from source

After `npm ci` in the Git checkout, use `npm run start`. It provisions missing credentials interactively. Use `npm run config:edit` to edit configuration and `npm run configure` to rotate credentials for a stopped instance. The installed command and source scripts share the parser, instance selection and defaults. Use `npm run start -- --foreground` to run in the console. On Ubuntu, background operation uses systemd user services with linger. Windows uses a Job Object and a current-user login trigger. Each instance has a stable configuration selection, a startup snapshot and a separate run ID. [Ubuntu guide](en/ubuntu-workspace.md) · [Windows guide](en/windows-workspace.md)

## Collaborative development

```mermaid
flowchart LR
    User["Developer sets goals and makes decisions"] --> Chat["ChatGPT Chat clarifies, plans and reviews"]
    Chat -->|"Discover models and dispatch a scoped task"| Bridge["Codex Bridge"]
    Bridge -->|"Native Turn request"| Codex["Local Codex works in the repository"]
    Codex -->|"Events, approvals, test and build results"| Bridge
    Bridge -->|"Scoped progress, results and recovery"| Chat
    Chat -->|"Review changes and decide the next step"| User
```

## Communication path

```mermaid
flowchart LR
    Chat[ChatGPT and private connector] <-->|MCP| Tunnel[Tunnel Runtime]
    Tunnel <-->|Authenticated loopback HTTP| Bridge[Codex Bridge]
    Bridge <-->|Native JSON-RPC over stdio| Native[Owned Codex App Server]
    Native --> Execution[Codex tools and operating system]
```

The Windows launcher sets up an independent token between the Runtime and the Bridge loopback listener. The upstream private connector controls remote access. One trusted local operator owns the deployment. Chats on that connector share the same trust boundary. Thread IDs, Turn IDs, cursors and approval handles associate operations within the connection. They convey no independent Chat identity.

## Scope, policy and methods

Bridge authorizes a resolved `cwd` when it is a configured root or a descendant. It uses the native current-account history scope for unfamiliar Threads. The loaded list intersects native loaded IDs with current admissions. Bridge validates requests and replies with schemas generated from the installed executable. A method must be allowed by Bridge and supported by that schema. Account login and configuration, direct shell and filesystem operations, and history deletion or archive are outside this tool boundary.

The native read methods are `thread/list`, `thread/read`, `thread/loaded/list`, `thread/turns/list`, `thread/items/list`, `model/list` and, when supported, `collaborationMode/list` and `thread/goal/get`. The native write methods are `thread/start`, `thread/resume`, `thread/unsubscribe`, `turn/start`, `turn/steer` and `turn/interrupt`. Status and approval tools are Bridge operations. Use `bridge/status` for the subset available in the running instance.

When CLI help advertises `--experimental`, Bridge uses it to generate schemas. Older generators use the stable schema. Plan requires both the preset query and the mode on `turn/start`, and uses `initialize.params.capabilities.experimentalApi`. Bridge projects only public preset fields. Methods such as `thread/settings/update` and user-supplied developer instructions remain outside the boundary. Stable `turn/start.model` and `effort` work independently of Plan when supported by the native schema.

MCP initialization instructions are advisory and leave native Turn input intact. Goal metadata requires the installed read schema and a current admitted Thread. Schema-validated update and clear events are projected into that admission's event window. Events with ambiguous admission or Turn association are omitted. A Goal update with a null Turn ID supplies Thread metadata only. Goal mutations require verifiable user authorization, and native Review dispatch is gated on live execution evidence. Neither write path is available in this version.

R20-B1 covers Bridge's contract. It passes and pins supported local sandbox, approval and workspace network settings, verifies the native acknowledgements, and refuses a mismatching admission. Remote callers cannot change that policy. The configured `cwd` is the conversation's work directory; Codex controls what tools can access. R20-B2 covers Codex and the operating system. They implement the sandbox, native approval policy, Windows unelevated/elevated backends, filesystem boundaries, firewall and DNS/TCP/network enforcement. Model and tool execution live there as well. R20-C upstream key issuance and rotation remain external. Local launcher credential storage is a deployment convenience.

## Optional browser capability

Native Codex owns Chrome MCP tool discovery and execution. Bridge supplies advisory selection guidance for Dedicated and Headless and a local inventory check through the Windows doctor. Native MCP status and tool RPCs stay outside the public allowlist. The doctor checks fixed local entry metadata using `codex mcp list --json`, without starting a browser or inspecting a profile. Configuration, entry availability, native discovery and runtime health are separate facts. User-owned entries take precedence. [Local configuration preview](en/windows-workspace.md#optional-chrome-mcp)

## Threads, events and approval

The admitted Thread binds a directory and native state. Turns and items carry their own native identities. The Bridge exposes scoped events and history after projecting private approval payloads, patches, MCP arguments and results, and selected command metadata out of public output. Logged command output and model text may still expose sensitive content. Treat redaction as best effort.

An epoch- and Thread-bound event `cursor` reads one bounded window. A native paging `cursor` belongs to a native history query. Gaps and truncated results require reconciliation with scoped native history. Explicitly releasing an idle Thread affects every Chat sharing the subscription. Resuming rechecks scope and opens a new event window. A known or possible previously released ID can get a Turn-only window to avoid attaching late events or approvals to the wrong admission.

Approval handles bind the native request to its epoch, Thread and Turn. The approval card returns a bounded projection suitable for authenticated MCP callers. The local approval helper or foreground console receives the applicable native details, including the verified patch for file approval. The managed helper uses private child-process pipes and a one-time challenge. Allow requires independent local confirmation and revalidation before writing a single native reply. The preview digest binds the decision to the current native preview. A forwarded receipt confirms delivery to the native connection. Use native state for the execution outcome. [Windows approval procedure](en/windows-workspace.md#handle-approvals-in-chatgpt)

When a command approval names an execution environment, Bridge verifies it through the native read for the admitted Thread and active Turn. The native Thread must identify only the local environment, with its working directory and runtime root matching the admitted directory. The command's working directory must resolve inside that root. Bridge refreshes the evidence on acceptance and checks the canonical path again immediately before sending the native reply. Requests without an environment ID retain their existing approval rules.

Native `item/tool/requestUserInput` is separately advertised as `bridge/status.result.userInput` when the request and reply schemas are available. Bridge accepts this method without changing experimental capabilities. A question is visible only after a native Turn receipt verifies its explicit scope. The bounded queue reserves at least half its capacity for approvals. Verified blocking questions have no local deadline. A failed Turn receipt closes staged questions, and loss of the verified scope invalidates pending replies. Only a scoped `codex_receive` pending list carries question and option text. Approval tools cannot read or answer these requests, and the progress card excludes them from its approval count. `codex_respond` forwards each validated answer once and omits its text from the receipt. Native Guardian may retain the answer as review evidence. [Question reply format](#answer-native-plan-questions)

## Read-only Chat progress

For long or unknown-duration tasks, the host must show the standard `codex_progress_card` immediately after verified native `turn/start` acceptance, then return control to the user while the Turn runs. The receipt carries the original Thread, Turn and native status, with a scoped card hint when Bridge verifies the binding. Dispatch returns after native acceptance. If the receipt is pending, collect that receipt with a non-blocking read before opening the card. A host without MCP Apps can show a scoped text snapshot.

The top **Refresh Progress** button reads the exact epoch, Thread and Turn through `codex_progress_read`, using the card's own continuation. Event reads use `waitMs: 0` and history reads are bounded. Visible supported cards can start separate reads every 60 seconds. They hold no server request or stream open between checks. Hidden, terminal, closed and expired cards stop automatic refresh. A valid terminal card remains manually refreshable. An expired epoch or invalid checkpoint displays recovery guidance and cannot launch a new task.

The bottom **Refresh Progress** button uses `ui/message` when the host supports text messages and the card has a verified device and admission binding. It asks the host to verify the original device, epoch, Thread, Turn and admission generation, then report scoped read-only evidence in the conversation. Host acknowledgement confirms receipt of the request. Real-host message delivery still needs acceptance for this version.

The card shows the available verified plan, current stage, completed and next steps, pending approvals, and last successful check. With no verified stage, it indicates that stage information is pending. Terminal cards show verified elapsed time and observed command exit evidence when available. The host reports test results and final artifacts based on verified history or task results. A command exit code alone cannot establish them.

The progress resource is captured at startup and included in deployment identity. Opening and refreshing use the same scoped event and history reads as other Bridge clients. The card fixes the epoch, Thread and requested Turn once the Thread scope passes verification. It shows the Turn as unverified until native evidence is available. A read can scan up to three retained event pages. An event gap means evidence was lost or truncated, while hasMore marks an unread suffix. Verified current Turn and pending-request evidence can still establish status and waiting. A previously verified plan is marked potentially outdated if updates may have been missed. It renders the existing snapshot on open. The top refresh button and the 60-second timer share one scoped, read-only request path. The timer runs only for a visible, nonterminal card, and a return to visibility refreshes once if due. The fixed-build ChatGPT progress and terminal duration result was accepted. Automatic timer paths across clients and live `update_plan` events remain unverified. See the [support matrix](support-matrix.md). The host handshake pins the parent and origin, and teardown clears timers and the layout observer.

Each snapshot reads up to three event pages of 16 entries (24 KiB per page), up to two Turn history pages, and up to one page of final-result items. The card shows verified status, elapsed time when available, the last successful read, and up to eight actual plan steps. Raw events and result excerpts remain available only through the scoped read protocol. A terminal observation with unread event pages remains provisional. Scope mismatches stop refresh. The host call times out after 25 seconds.

The signed continuation can retain the scoped native running Turn start, in Unix seconds. The Bridge can project it as `elapsedMsAtRead` from its own clock. Missing, conflicting or future starts produce no estimate. The card measures time since receipt on its local monotonic clock, while the absolute last successful check uses the receipt's wall-clock time. A local display timer pauses while hidden, recomputes on visibility, and stops on close. It never sends requests. The 120-second freshness warning applies to active snapshots only. Terminal duration prefers the native `durationMs`, with the existing native timestamp difference as a fallback. A terminal card retains the last available native plan without changing step statuses. The step count and bar require a complete, current or terminal-verified plan with no stale or conflicting evidence.

Terminal progress pairs `durationMs` with `durationSource`. A native measurement (`native`) takes precedence over an estimate (`timestamps`) based on native start and end timestamps. The signed continuation preserves that distinction. A fallback can fill an absent duration but cannot replace a native measurement. A disagreement between native measurements for the same terminal outcome is carried forward as `conflictingDuration`. The card reports the disagreement and hides the number while keeping the verified terminal status.

Progress reads issue a cursor and signed continuation together, bound to the Turn scope and admission generation. The pair may carry terminal evidence and an original bounded history receipt. Progress reads reject event cursors from `codex_receive`. Each continuation is capped at 16 KiB and expires 30 minutes after it is issued. A refresh that returns a new pair starts a new 30-minute window for that pair. Refresh first polls a retained history receipt without waiting and can retry the original bounded read if that receipt is no longer retained. On expiration the card may retry once with only the Turn scope if it has observed no terminal evidence or conflict. Pending reads share the existing bounded ledger.

## Receipts and recovery

Writes have a per-epoch request key. While the key is retained, identical calls reuse the same RPC ID and result, and conflicting payloads fail. After a transport failure a dispatched write can become unknown. Reconcile before taking another action. Receive waits and write association budgets do not impose a Turn duration limit.

On an owned native disconnect, status remains available. Bridge waits for confirmed child close, then starts recovery with bounded retries. It verifies the pinned executable and schema before publishing a new epoch. Old cursors and approvals become stale. It does not replay writes, resume Threads automatically, or approve requests. Read new-epoch native history before explicitly resuming an eligible Thread.

A corroborated workspace-routing notification can retain scope if the installed schema supports it and the native account snapshot matches. Other or unverifiable account changes retire existing scope. See the [diagnostic contract](#trust-boundary-and-public-diagnostics) and [historical acceptance evidence](https://github.com/devcodex-labs/codex-bridge/blob/main/docs/evidence/R2-verification.md).

## Product scope

Bridge does not implement an OS sandbox, firewall, network filter, `elevated` helper, second execution engine, account or permissions system, Session Manager, task manager, workflow scheduler, Agent Loop, database, or independent background worker.

## Advanced reference

### Call and observe

1. Call `codex_query` with `{"method":"bridge/status"}` and record readiness, Codex version, epoch, and methods. Discovery and status do not create a Thread.
2. Look up the explicit task identity with `codex_task_registry` before dispatch. Follow the [task binding contract](#persistent-task-bindings). For an idle Thread use `turn/start` with a fresh request key. When a task needs a temporary file, pass the user's destination or the returned `artifactDirectory` in the task input. Existing sandbox and approval settings govern writes.
3. Short tasks may be synchronous. For long or unknown-duration work, dispatch asynchronously and show the [task progress card](#read-only-chat-progress) after native acceptance. For a pending RPC, read its original `rpcId` and epoch with `waitMs: 0`; wait for its verified Turn ID before opening the card. Use a bounded read or the card for later checks and use the exact Thread and Turn again.
4. On a gap, truncation, or unknown outcome, use scoped native history to reconcile. The request-key retention applies to one epoch. Avoid replaying an unknown or expired write. Previously unseen Threads require installed native account-scoping fields for history and resume.
5. For an active Turn, `turn/steer` requires its expected ID and `turn/interrupt` requires its explicit ID. `codex_respond` takes a pending Thread-bound handle and a native decision. Check the native event or final Turn state after the reply.
6. In an isolated acceptance run, confirm that an owned native disconnect temporarily reports `ready: false` and then publishes a fresh epoch on the same listener. Query native history before explicitly resuming an idle Thread. Record the old and new epochs, close confirmation, and recovery status.

The Bridge uses one native process across multiple Threads and retains bounded communication records. See the [acceptance record](https://github.com/devcodex-labs/codex-bridge/blob/main/docs/evidence/R2-verification.md) for the Windows, concurrency, approval, and restart evidence.

### Multi-device dispatch

Each device uses a separate Tunnel and connector. The Bridge derives `deviceId` from its configured Tunnel ID and reports it in `bridge/status`. It stays the same after restarting with the same Tunnel. The host maps these device IDs to the connectors it can access.

1. Call `codex_device_probe` on each configured connector. Use the same `projectId` and `taskKey` when routing a tracked task. A probe looks for the original Thread binding independently of the proposed directory. Provide a known absolute `cwd` for that device when applicable. Without one, the probe checks the single authorized directory observed in that project's active bindings, if available, or the first configured root. Represent an unreachable configured connector as `{ready:false}`.
2. Pass the observations and task identity to `codex_device_select`. For an existing task, use its bound device and Thread. Provide `boundDeviceId` and, when known, `boundThreadId` for the original binding. For a new task, an explicitly chosen eligible device, a single eligible device, or a unique verified project match resolves the selection. A `needsSelection` response gives the user candidates to choose from. If several devices report a binding for the same task, ask which binding is the original before using `boundDeviceId`. An unreachable owner, unknown binding state, or conflicting identities can block dispatch. For a genuinely new task with a user-chosen device, pass `newTask: true`, the task identity and `chosenDeviceId` without original binding hints. The target must be ready, authorize its directory and report `notFound`. Include offline or unknown observations from other connectors. They do not block this explicit route, but any known binding for the same task blocks creation, including one reported without a device ID. You can reuse the user’s device choice for other independently identified new tasks. A local lookup does not establish global absence. Reconcile unknown writes and keep historical tasks on their original device and Thread.
3. Use the selected connector, `expectedDeviceId`, and current `expectedEpoch` for dispatch. Pass the selected directory explicitly to `thread/start`. Keep task registry operations on the same device. After a stale epoch, probe that connector again. Reconcile an unknown write before another dispatch. The host serializes routing, creation and binding for the same task across its dispatchers.

The routing tools use observations supplied by the host. Each Bridge continues to validate its own directory, epoch and native Thread. Existing registry records without a device ID remain readable on their storage device. New bindings record the owning device.

### Persistent task bindings

The host assigns a stable, explicit `projectId` and `taskKey`. The registry stores that pair with the authorized canonical `cwd`, a native Thread UUID, an optional last Turn UUID, host task status, revision, UTC timestamps, and up to eight related historical Thread UUIDs. Task text, natural language similarity, cwd alone, and RPC `requestKey` do not identify tasks.

| Action on `codex_task_registry` | Arguments and result |
| --- | --- |
| `lookup` | Pass `projectId`, `taskKey` and `cwd`. A match returns `found` and its binding, including archived records. A different cwd for the pair returns `cwd-mismatch`. The same cwd and task key already bound under another project returns `project-mismatch`. An unauthorized cwd returns `cwd-not-authorized`. Only a successful lookup of an absent binding returns `notFound`. |
| `bind` | Pass the same identity and cwd, the current `expectedEpoch` and an admitted `threadId`. Optionally pass `lastTurnId`, `status` or `relatedThreadIds`. It writes revision 1 only if absent, returns the existing binding on the same Thread, and rejects a different Thread. |
| `update` | Pass the identity and cwd, the bound `threadId` and `expectedRevision`, plus `lastTurnId` and/or `status`. Valid task statuses are `idle`, `active`, `blocked` and `completed`. The revision increments on success. A stale revision or wrong Thread returns a conflict. |
| `archive` | Pass the identity and cwd, the bound `threadId` and `expectedRevision`. The binding and last Turn remain readable with status `archived`. Archive affects registry metadata only and does not permit a replacement Thread under that key. |

The host serializes lookup, creation and bind for each task across dispatchers. Only `lookup` returning `notFound` permits `thread/start` with the intended cwd. Bind only after a verified receipt in the current epoch. For an explicitly authorized historical binding, first confirm that existing Thread's identity and scope and ensure it is admitted. If a concurrent creation loses the bind, keep the winning mapping and report the extra Thread for reconciliation.

For `found`, read `thread/read` and `thread/turns/list` for the stored Thread. If it is `notLoaded`, attempt `thread/resume` once with a fresh RPC request key. A failed or unknown resume blocks dispatch until the host reconciles and reports it. Use a new `turn/start` on the same idle Thread or `turn/steer` with the verified `expectedTurnId` of the matching active Turn. A registry conflict, archive, busy error or storage error blocks automatic dispatch. Registry operations do not start, resume, interrupt, release or archive a native Thread. A binding supplies a routing hint and confers no native account or cwd authorization.

The Bridge stores up to 1,024 records, including archives, in `task-registry/bindings.json` under its per-user data root. A cross-process lock serializes changes, and an atomic replacement publishes each complete snapshot. On POSIX the directory and file are private. On Windows the registry inherits the user data directory ACL. The file stays outside the checkout and contains explicit identifiers and routing metadata. Keep credentials and other secrets out of registry arguments. There is no reservation across native creation and bind, and the registry does not coordinate independent machines or Windows and WSL data roots.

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

Native Codex can use `chrome_dedicated` for ordinary browser work and `chrome_headless` for explicitly isolated work that needs no human interaction. The Windows doctor reads the local Codex MCP inventory and checks matching local entries. Native tool discovery and browser health require separate verification. Use the local configuration preview and conflict checks before explicitly registering an entry. [Windows Chrome MCP setup and diagnostics](en/windows-workspace.md#optional-chrome-mcp)

### Collaboration and Goal metadata

The MCP initialization response offers advisory instructions on capability selection and collaboration between the host, Codex and Bridge. Host handling remains pending verification.

When `bridge/status` lists `thread/goal/get`, use `codex_query` with the current epoch and an admitted `threadId` to read native Goal status, budget and usage metadata. Bridge omits objective text. Goal is persistent Thread state with its own lifecycle. Goal mutations and native Review dispatch are unavailable through Bridge. The isolated native POC verified paused Goal metadata and cleanup. Real Goal and Review execution remain pending verification.

### Answer native Plan questions

The H04 ChatGPT test answered a native question and completed in the same Turn. See the [support matrix](support-matrix.md) for the measured result and client limits.

When `bridge/status.result.userInput` is `true`, `codex_receive` can return an `item/tool/requestUserInput` entry in `pendingRequests` for a verified Turn. Present its questions and options to the person. Wait for an explicit answer to every question. Never guess their choice, select a recommendation automatically, or ask for credentials. Use the separate native approval flow when authorization is required.

Use the same `epoch`, `threadId` and `requestHandle` in `codex_respond`. For a question with ID `path` and a selected option labeled `Tests`, send `result: {"answers":{"path":{"answers":["Tests"]}}}`. Keep every question ID and option label exact. Optional notes use a second string `"user_note: <text>"`. When `isOther` is true, Codex's extra choice is `"None of the above"`, with an optional note. A question without options takes one `"user_note: <text>"` entry. Bridge refuses secret questions, recognizable credentials, and text it cannot send unchanged. Never enter credentials in these answers.

To cancel, send only `error: {"code":-32000,"message":"Cancelled by user"}`. A verified blocking question has `expiresAt: null` and waits for an answer, cancellation, native resolution, Turn end or loss of its verified scope or connection. Non-blocking questions and questions awaiting a verified Turn receipt have a two-minute Bridge limit. Expiry returns a native error. It does not send an empty answer or reproduce Codex TUI’s countdown. The bounded queue holds up to eight questions within its sixteen slots. After reconnecting, check the pending list in the current epoch. A new epoch invalidates the old handle. Reconcile an unknown reply before proceeding.

The scoped `bridge/userInputUnavailable` event reports a reason such as `unsafeQuestion`, `capacity` or `expired`. Explain the reason to the person and check the native Turn state before continuing. The event carries no question or answer text. Credential filtering is best effort. [Architecture](architecture.md#threads-events-and-approval)

### Follow a Turn in Chat

Use the exact `epoch`, `threadId` and `turnId` from the verified card hint or native `result.turn.id` in the finalized `turn/start` receipt. A verified Turn in admitted native history can also be opened later. The card fixes those IDs when it opens. When evidence is pending or on a later page, the card shows an unknown status and can continue with a manual refresh. Chat and Work can read the same scope using `codex_receive` with `waitMs: 0`.

The optional `components` array selects and orders distinct IDs: `status`, `stage`, `plan`, `completed`, `next`, `waiting`, `verification`, and `updated`. The default is `status`, `stage`, `waiting`, `updated`, `plan`, `verification`. The components draw from the same scoped facts, and the plan shows completed and upcoming steps. Only a current native plan can supply a current stage. The card retains its scope and layout on refresh.

`codex_progress_read` returns facts without opening a card. Answer in text when that suffices, when the host cannot display the resource, or when the host cannot reuse an open card across messages. Host iframe visibility and cross-message reuse depend on the client and still need live verification.

For follow-up reads, pass the `cursor` and signed `continuation` from the same `codex_progress_card` or `codex_progress_read` response for that Turn. Event cursors from `codex_receive` are rejected. If the pair is unavailable or expired, a fresh read takes only the Turn scope and evaluates the evidence still available. `planPartial: true` marks a partial list even when the plan is current. A partial plan cannot establish a unique stage or the full set of completed or pending steps.

The card retains the last verified native plan after completion, failure or interruption and keeps each step's reported status. Only a complete, trustworthy plan shows completed steps out of the total and a bar based on step count. Partial or outdated lists are labeled. The full plan component takes precedence over duplicate completed and pending lists.

The card shows the absolute and relative time of the last successful check. After more than 120 seconds without a successful check, an active card warns that its snapshot may be outdated. Terminal cards continue to show the age of the last check. Local display time adds no MCP calls. For an active Turn, `elapsedMsAtRead` is an optional Bridge-clock estimate from the native Turn start in Unix seconds. The card advances it with its local monotonic clock while evidence is current. If the start is missing, contradictory or ahead of the Bridge clock, the running estimate is unavailable. A known terminal `durationMs` stays fixed. Visible, nonterminal cards refresh every 60 seconds and support manual refresh. Waiting reasons require verified evidence, and unresolved or conflicting terminal states remain uncertain. The measured ChatGPT progress and timing result was accepted on the fixed build. See the [support matrix](support-matrix.md) for the native-plan and client timing limits. [Architecture](architecture.md#read-only-chat-progress)

### Tools and status

| Tool | Use |
| --- | --- |
| `codex_task_registry` | Look up, bind, update, or archive an explicit project/task-to-Thread binding in per-user state. |
| `codex_device_probe` | Read the device identity, readiness, directory and optional existing task binding on this connector. |
| `codex_device_select` | Select a device from host-supplied observations, offer choices, or report a blocking reason. |
| `codex_query` | Read `bridge/status` or a scoped native query. The status needs no epoch. Native reads use the returned `expectedEpoch`. |
| `codex_call` | Dispatch an allowed native write with `expectedEpoch`, `requestKey`, `method` and `params`. |
| `codex_receive` | With `epoch`, choose either `threadId` and optional event `cursor`, or `rpcId`. `waitMs` accepts 0–30,000. Polling never starts or cancels a Turn. |
| `codex_respond` | Reply with `epoch`, `threadId`, `requestHandle` and one native result or error. Acceptance requires independent local human confirmation. |
| `codex_progress_card` | Show the standard card after verified asynchronous dispatch or open it later for a verified Turn. |
| `codex_progress_read` | Read scoped facts for a text response or refresh an open card. |
| `codex_approval_card` | Open a pending request with a bounded preview. `codex_approval_read` refreshes it, and `codex_approval_submit` requires independent local confirmation for Allow. |

`bridge/status` reports readiness, epoch, methods, installed Codex and Bridge versions, deployment identity, and native recovery. For method discovery use the status from the running process. The supported native subset is also described in the [architecture](architecture.md).

### Trust boundary and public diagnostics

One trusted local operator owns the Bridge and its shared private connector. All Chats on the connector share that trust boundary. Thread IDs, Turn IDs and event cursors route work within the connection. Thread working directories must resolve to a configured root or a descendant. Codex enforces the task sandbox. Read-only limits task writes, workspace-write uses the native workspace policy and configured network flag, and full access uses the local user's filesystem permissions and network access. Bridge pins the local policy on starts and resumes and rejects mismatching native receipts. Windows network enforcement depends on the native sandbox implementation. In the isolated 0.169.1 `unelevated` check, the controlled loopback endpoint was reachable with the network flag both on and off. [Native Windows sandbox guidance](https://learn.chatgpt.com/docs/windows/windows-sandbox)

Historical discovery uses native `currentAccountOnly` plus the exact cwd. Before exposing an unfamiliar Thread, Bridge verifies its ID against that list in one ID-filtered lookup when available, or up to ten pages of 100 on older native schemas. Native default filters may omit archived or non-interactive history. `thread/loaded/list` intersects native loaded IDs with the current Bridge admissions. Bridge keeps the current epoch when the installed schema supports `account/updated.reason=workspaceRoutingReady` and an internal `account/read` snapshot confirms ChatGPT `authMode`, matching `planType` and a nonempty `userId`. The `userId` must match any previously verified identity in this epoch. The read leaves token refresh disabled and has a five-second verification budget. Other or unverifiable account updates retire the scoped generation, invalidate cursors, cached reads and approvals, and allow the owned App Server to recover on a new epoch. Previously dispatched writes require local reconciliation. Account discovery and authentication remain with native Codex. Account management, configuration writes, delete/archive, direct shell and filesystem RPCs are outside the tool allowlist.

Tool results are scoped projections. Public events and history omit approval payloads, patches, MCP calls' inputs and outputs, and selected command fields. Commands' output and other agent text can still be visible. Secret filtering is best effort. The approval preview is readable by an authenticated MCP caller. Raw commands, patches, permission profiles, URL payloads and form defaults stay out of the card. Form selections use opaque IDs scoped to the current request, preview and field. The server resolves these IDs and validates the native reply. Credential-like or ambiguous labels leave only refusal options. Both reply tools recheck the admitted canonical working directory after local confirmation and immediately before the native write. Host UI metadata and a card click do not establish independent human authorization. In-card independent authorization remains unverified. A question reply is a separate RPC from an approval. When native Guardian is enabled, Codex can retain that reply as verified-answer evidence for automated review. Bridge cannot attest that the person authored a remote reply. The trusted operator is responsible for the source of remote replies on the shared private connector. Codex determines how Guardian uses that evidence.

Read the envelope `state` and its safe error code. `requestRejected` identifies a local rejected request and `scopeRejected` identifies a stale or unauthorized scope. `rpcBusy`, `nativeBusy` and `threadCapacity` identify capacity limits. A native RPC failure uses `category: "nativeError"` with a safe numeric code when the scope is verified. `stage: "preflight"` marks a Thread lookup failure before dispatch of the requested operation. Unverified Thread lookups share one response with no native code so the caller cannot distinguish an absent Thread from an inaccessible one using the error fields. An authorized `thread/list` preserves its safe native error code and RPC ID. A successful empty list returns an empty result. `nativeResponseInvalid` and `bridgeError` are fixed diagnostics for unverifiable read responses and unexpected Bridge exceptions, respectively. A `pending`, `unknown` or `truncated` outcome has its own reconciliation path. A forwarded approval means the reply was written to native Codex. Check native events or history for the action outcome. [Windows trust and diagnostics guide](en/windows-workspace.md#trust-boundary-and-safe-diagnostics)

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
- **Unconfirmed Thread admission.** In-flight and unconfirmed starts and resumes share 32 risk slots per epoch. An unconfirmed resume fences that Thread ID. An unconfirmed start with unknown identity fences further resumes until the epoch ends. Use native history or the local Codex session to reconcile. Admitted Threads do not occupy risk slots. `threadReleaseThreshold` defaults to 32 and controls a status suggestion. Event retention allows 256 entries and 256 KiB per window within a 32 MiB combined content budget with a reserved early-event sub-budget. Content eviction reports gaps and preserves admission identity and cursors.

Use **Thread resources** on the intended Connector to inspect Bridge admissions. Idle candidates reflect observed Bridge activity. Release checks native idle or not-loaded state again. The folded list opens with search, filters, and 20 or 50 items per page. A short-lived list snapshot fixes page order while showing current status for each still-authorized admission. Refresh an expired list and review selections whose admission changed. Review the fixed selection and the estimated remaining count before confirming. Release affects other Chats on that Connector, while native history, task bindings and files remain available. The host can fall back to a scoped text preview and receipts. Closing the card stops further sends from the card. Inspect any outstanding receipt before continuing. A preview holds up to 1000 targets for five minutes before confirmation, then allows up to two hours of explicit execution. Each connection holds at most four execution previews. After collecting the terminal result, **Close result** frees the execution slot and preserves up to four recent closed results for five minutes. A closed preview cannot issue more releases. Unknown results stop dispatch and need reconciliation. Generation-bound RPC receipts include the original generation during pending reads and terminal recovery. A successful release applies to the admission it closed. A receipt marked `historicalAdmission` applies only to its displayed generation.

### Release and resume a Thread

When the person explicitly asks to release an idle Thread, call `codex_call` with the current `expectedEpoch`, a fresh `requestKey`, `method: "thread/unsubscribe"` and `params: {threadId: "<native Thread ID>"}`. The installed native schema must support the method. It releases the subscription shared by all Chats on that Bridge connection. Closing a Chat or pausing polling does not release it. Active work, pending approvals, scoped RPCs and uncertain state block release.

- A successful receipt reports the native status in `result.status`. `unsubscribed` means this connection was removed from the subscription. `notSubscribed` means it was already absent. `notLoaded` means the runtime is absent. Each allows Bridge to reclaim the verified local admission and event window. Native history remains available through scoped reads. The native runtime can remain in `thread/loaded/list` until App Server unloads it.
- A native `thread/closed` notification carries a Thread ID only. During a release, `closeObserved: true` records a notification seen while the request was pending. The native RPC reply determines success. An `unknown` release keeps the slot and fences further writes to that Thread in the current epoch. Reconcile in the local Codex session or through scoped history, keeping the original key for receipt lookup.
- Use `thread/resume` with a fresh key to resume after a confirmed release. It rechecks the authorized account, directory and idle status. The new window requires a new event cursor. Old long polls, cursors and approval handles become stale. Thread IDs with no matching release history keep ordinary Thread-level events. A schema-valid MCP elicitation with no Turn ID can inherit the confirmed active Turn in that window.
- Bridge keeps 64 exact released IDs and a fixed 64 KiB summary of older releases for the native connection. A matching ID returns `eventScope: "turnOnly"` in resume and event receipts. `eventScopeReason` is `releasedThread` for an exact match or `possiblePastRelease` for a summary match. In that window, events and approvals need a verified Turn ID. The summary can conservatively match a previously unseen ID as it fills. Releases continue to free admission slots at capacity. The index resets on a new native connection. Elapsed time and `thread/closed` carry no proof that all earlier messages drained.


### Build identity and upgrades

The first release, `v1.0.0`, was distributed through GitHub Releases. npm distribution starts with `1.0.1`. Bridge uses the package version in `package.json` for the MCP server, the native initialize client, and `bridge/status.bridgeVersion`. `codexVersion` is the installed CLI version pinned at startup. The legacy `version` field is a deprecated alias for `codexVersion`. The MCP Apps protocol and approval card URI keep their own versions.

`bridge/status.build` reports the startup checkout's base commit when Git can verify it, the SHA-256 of the observed deployment, and the dependency metadata check. `clean` means the scoped source and index match that commit with Git line endings accounted for, and the direct installed package versions match the lockfile. The scope covers runtime JavaScript, the approval HTML, launchers, and the package and lock files. Other project files, local settings and credentials are outside this scope. `dirty`, `mismatch`, and `unknown` identify changed scoped source, incompatible package metadata, and incomplete evidence such as missing Git. The hash and commit describe the observed startup files. The check covers direct dependency versions and does not attest dependency code, the operating system, or the entire running process.

Bridge checks this deployment around runtime loading and pins the approval HTML before opening the listener. An enabled card that cannot be loaded fails startup. An already running Bridge keeps its captured identity and card across checkout changes. On Windows, the launcher and `npm run doctor` compare the authenticated running status to the checkout and the configured executable. They show both identities and warn if either is dirty, unknown, or different. Doctor returns nonzero for those warnings, even when the listener and Tunnel are reachable. An existing authenticated Bridge is left running and its dependencies are left alone. Arrange updates and any needed restart manually.

`nativeIdentity` contains the SHA-256 of the canonical native executable and of the generated schema inputs actually loaded by Bridge. Bridge checks the executable around schema generation and before and after native initialization. Recovery can publish a new epoch only with the same executable identity and valid initialization under the pinned schema. A changed, missing, or unverifiable executable stops recovery with a fixed diagnostic. Inspect the intended local installation before restarting Bridge manually, then reconcile unknown writes before acting. The checks guard ordinary update and replacement races at the verification points. They do not provide OS-level attestation against a replacement that changes back between observations. No automatic upgrade or write replay is performed.
