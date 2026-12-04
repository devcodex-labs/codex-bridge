# Architecture

[简体中文](architecture.zh-CN.md) · [README](../README.md) · [Support matrix](support-matrix.md)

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

The launcher uses an independent token between the Runtime and the Bridge loopback listener. The upstream private connector controls remote access. One trusted local operator owns the deployment. Chats on that connector share the same trust boundary. Thread IDs, Turn IDs, cursors and approval handles associate operations within the connection. They convey no independent Chat identity.

## Scope, policy and methods

Bridge authorizes the exact canonical `cwd` against locally configured roots, and uses the native current-account history scope for unfamiliar Threads. The loaded list intersects native loaded IDs with current admissions. Bridge validates requests and replies with schemas generated from the installed executable. A method must be allowed by Bridge and supported by that schema. Account login and configuration, direct shell and filesystem operations, and history deletion or archive are outside this tool boundary.

The native read methods are `thread/list`, `thread/read`, `thread/loaded/list`, `thread/turns/list`, `thread/items/list`, `model/list` and, when supported, `collaborationMode/list` and `thread/goal/get`. The native write methods are `thread/start`, `thread/resume`, `thread/unsubscribe`, `turn/start`, `turn/steer` and `turn/interrupt`. Status and approval tools are Bridge operations. Use `bridge/status` for the subset available in the running instance.

When CLI help advertises `--experimental`, Bridge uses it to generate schemas. Older generators use the stable schema. Plan requires both the preset query and the mode on `turn/start`, and uses `initialize.params.capabilities.experimentalApi`. Bridge projects only public preset fields. Methods such as `thread/settings/update` and user-supplied developer instructions remain outside the boundary. Stable `turn/start.model` and `effort` work independently of Plan when supported by the native schema.

MCP initialization instructions are advisory and leave native Turn input intact. Goal metadata requires the installed read schema and a current admitted Thread. Schema-validated update and clear events are projected into that admission's event window. Events with ambiguous admission or Turn association are omitted. A Goal update with a null Turn ID supplies Thread metadata only. Goal mutations require verifiable user authorization, and native Review dispatch is gated on live execution evidence. Neither write path is available in this version.

R20-B1 covers Bridge's contract. It passes and pins supported local sandbox, approval and workspace network settings, verifies the native acknowledgements, and refuses a mismatching admission. Remote callers cannot change that policy. The configured `cwd` is the conversation's work directory; Codex controls what tools can access. R20-B2 covers Codex and the operating system. They implement the sandbox, native approval policy, Windows unelevated/elevated backends, filesystem boundaries, firewall and DNS/TCP/network enforcement. Model and tool execution live there as well. R20-C upstream key issuance and rotation remain external. Local launcher credential storage is a deployment convenience.

## Optional browser capability

Native Codex owns Chrome MCP tool discovery and execution. Bridge supplies advisory selection guidance for Dedicated and Headless and a local inventory check through the Windows doctor. Native MCP status and tool RPCs stay outside the public allowlist. The doctor checks fixed local entry metadata using `codex mcp list --json`, without starting a browser or inspecting a profile. Configuration, entry availability, native discovery and runtime health are separate facts. User-owned entries take precedence. [Local configuration preview](en/windows-workspace.md#optional-chrome-mcp)

## Threads, events and approval

The admitted Thread binds a directory and native state. Turns and items carry their own native identities. The Bridge exposes scoped events and history after projecting private approval payloads, patches, MCP arguments and results, and selected command metadata out of public output. Logged command output and model text may still expose sensitive content. Treat redaction as best effort.

An epoch- and Thread-bound event `cursor` reads one bounded window. A native paging `cursor` belongs to a native history query. Gaps and truncated results require reconciliation with scoped native history. Explicitly releasing an idle Thread affects every Chat sharing the subscription. Resuming rechecks scope and opens a new event window. A known or possible previously released ID can get a Turn-only window to avoid attaching late events or approvals to the wrong admission.

Approval handles bind the native request to its epoch, Thread and Turn. The approval card returns a bounded projection suitable for authenticated MCP callers. The local console receives the full applicable native request, including the verified patch for file approval. Allow requires independent local confirmation and revalidation before writing a single native reply. The preview digest binds the decision to the current native preview. A forwarded receipt confirms delivery to the native connection. Use native state for the execution outcome. [Windows approval procedure](en/windows-workspace.md#handle-approvals-in-chatgpt)

When a command approval names an execution environment, Bridge verifies it through the native read for the admitted Thread and active Turn. The native Thread must identify only the local environment, with its working directory and runtime root matching the admitted directory. The command's working directory must resolve inside that root. Bridge refreshes the evidence on acceptance and checks the canonical path again immediately before sending the native reply. Requests without an environment ID retain their existing approval rules.

Native `item/tool/requestUserInput` is separately advertised as `bridge/status.result.userInput` when the request and reply schemas are available. Bridge accepts this method without changing experimental capabilities. A question is visible only after a native Turn receipt verifies its explicit scope. The bounded queue reserves at least half its capacity for approvals. Verified blocking questions have no local deadline. A failed Turn receipt closes staged questions, and loss of the verified scope invalidates pending replies. Only a scoped `codex_receive` pending list carries question and option text. Approval tools cannot read or answer these requests, and the progress card excludes them from its approval count. `codex_respond` forwards each validated answer once and omits its text from the receipt. Native Guardian may retain the answer as review evidence. [Question reply format](../README.md#answer-native-plan-questions)

## Read-only Chat progress

The progress resource is captured at startup and included in deployment identity. Opening and refreshing use the same scoped event and history reads as other Bridge clients. The card fixes the epoch, Thread and requested Turn once the Thread scope passes verification. It shows the Turn as unverified until native evidence is available. A read can scan up to three retained event pages. An event gap means evidence was lost or truncated, while hasMore marks an unread suffix. Verified current Turn and pending-request evidence can still establish status and waiting. A previously verified plan is marked potentially outdated if updates may have been missed. It renders the existing snapshot on open. Manual refresh and the 60-second timer share one scoped, read-only request path. The timer runs only for a visible, nonterminal card, and a return to visibility refreshes once if due. The fixed-build ChatGPT progress and terminal duration result was accepted. Automatic timer paths across clients and live `update_plan` events remain unverified. See the [support matrix](support-matrix.md). The host handshake pins the parent and origin, and teardown clears timers and the layout observer.

Each snapshot reads up to three event pages of 16 entries (24 KiB per page), up to two Turn history pages, and up to one page of final-result items. The card shows verified status, elapsed time when available, the last successful read, and up to eight actual plan steps. Raw events and result excerpts remain available only through the scoped read protocol. A terminal observation with unread event pages remains provisional. Scope mismatches stop refresh. The host call times out after 25 seconds.

The signed continuation can retain the scoped native running Turn start, in Unix seconds. The Bridge can project it as `elapsedMsAtRead` from its own clock. Missing, conflicting or future starts produce no estimate. The card measures time since receipt on its local monotonic clock, while the absolute last successful check uses the receipt's wall-clock time. A local display timer pauses while hidden, recomputes on visibility, and stops on close. It never sends requests. The 120-second freshness warning applies to active snapshots only. Terminal duration prefers the native `durationMs`, with the existing native timestamp difference as a fallback. A terminal card retains the last available native plan without changing step statuses. The step count and bar require a complete, current or terminal-verified plan with no stale or conflicting evidence.

Terminal progress pairs `durationMs` with `durationSource`. A native measurement (`native`) takes precedence over an estimate (`timestamps`) based on native start and end timestamps. The signed continuation preserves that distinction. A fallback can fill an absent duration but cannot replace a native measurement. A disagreement between native measurements for the same terminal outcome is carried forward as `conflictingDuration`. The card reports the disagreement and hides the number while keeping the verified terminal status.

Progress reads issue a cursor and signed continuation together, bound to the Turn scope and admission generation. The pair may carry terminal evidence and an original bounded history receipt. Progress reads reject event cursors from `codex_receive`. Each continuation is capped at 16 KiB and valid for up to five minutes. Refresh first polls a retained history receipt without waiting and can retry the original bounded read if that receipt is no longer retained. On expiration the card may retry once with only the Turn scope if it has observed no terminal evidence or conflict. Pending reads share the existing bounded ledger.

## Receipts and recovery

Writes have a per-epoch request key. While the key is retained, identical calls reuse the same RPC ID and result, and conflicting payloads fail. After a transport failure a dispatched write can become unknown. Reconcile before taking another action. Receive waits and write association budgets do not impose a Turn duration limit.

On an owned native disconnect, status remains available. Bridge waits for confirmed child close, then starts recovery with bounded retries. It verifies the pinned executable and schema before publishing a new epoch. Old cursors and approvals become stale. It does not replay writes, resume Threads automatically, or approve requests. Read new-epoch native history before explicitly resuming an eligible Thread.

A corroborated workspace-routing notification can retain scope if the installed schema supports it and the native account snapshot matches. Other or unverifiable account changes retire existing scope. See the [diagnostic contract](../README.md#trust-boundary-and-public-diagnostics) and [historical acceptance evidence](https://github.com/devcodex-labs/codex-bridge/blob/main/docs/evidence/R2-verification.md).

## Product scope

Bridge does not implement an OS sandbox, firewall, network filter, `elevated` helper, second execution engine, account or permissions system, Session Manager, task manager, workflow scheduler, Agent Loop, database, or independent background worker.
