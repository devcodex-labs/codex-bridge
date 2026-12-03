# Windows workspace and sandbox configuration

[简体中文](../windows-workspace.md) · [README](../../README.md) · [Support matrix](../support-matrix.md)

## Startup and Tunnel credentials

On Windows 11, use Git on PATH, PowerShell 7.2+, Node.js 22.13+ with npm, and a signed-in local Codex CLI. You need an existing authorized private Tunnel and ChatGPT connector. The launcher pins the Runtime-only v0.0.21 binary. End-to-end deployment with that Runtime is still unverified. From a [verified Git checkout](../../README.md#start-the-bridge-on-windows-11), run:

```powershell
npm run start
```

At first launch, enter the existing ChatGPT Tunnel ID and Runtime Key. The launcher masks entry and stores the ID in plain text and the key encrypted with Windows DPAPI for the current Windows user in `%LOCALAPPDATA%\CodexBridge\tunnel.local.json`. It separately generates and protects the local Bridge transport token.

Use `npm run start:configure` to replace the locally saved Tunnel configuration. Key issuance, revocation and rotation belong to the upstream control plane and its operator. Bridge does not verify online rotation. `CONTROL_PLANE_TUNNEL_ID` and `CONTROL_PLANE_API_KEY` take precedence for the current launch. If only one is supplied, the launcher prompts for the other. When migrating a legacy setup, stop its Tunnel and Bridge in their own windows before starting the npm launcher.

## Startup diagnostics

In a second terminal from the checkout, run npm run doctor. It checks the installed native CLI version, the authenticated local Bridge and App Server state, and the local Tunnel Runtime /readyz endpoint. A running Bridge shows its loaded sandbox, model and reasoning effort. All checks passing returns 0. A failed check or deployment identity warning returns 1.

Older launchers might not have recorded the Runtime health address. Start the current launcher to record it. If local checks pass while the connector fails, call `bridge/status` from ChatGPT to verify the end-to-end path. Doctor uses local version and health probes with the existing setup.

`bridge/status` remains available on the same listener and Tunnel after a native disconnect. When nativeState is ready, disconnect is null. When nativeState is closed, disconnect records the first fixed reason, UTC time at, and stage. Fixed diagnostics distinguish EOF, truncation, invalid or oversized frames, process close, I/O failure, notification schema or handler failure, native request handling and approval replies. They can include an allowlisted method, schema field or keyword, frame bytes and limit, exit code or signal. Received bytes can represent an incomplete frame. EOF can precede the process exit. Terminal diagnostics use the same safe object without raw frames, native stderr, request arguments or credentials.

During recovery, recovery.state is recovering and phase reports waiting for child close, backoff, or initialization. Only the owned child's close permits a replacement. recovery.exit records the final exit information while recovery.disconnect retains the first cause. Close must be confirmed within 5 seconds. Up to three attempts use 0.5, 2 and 5 second backoffs. Each handshake has at most 15 seconds and must pass the installed schema checks. A healthy connection must remain ready for 5 minutes for the next disconnect to reset its budget. Failed recovery requires local inspection.

When the native child emits exit, the old connection stops taking writes immediately. Stopping Bridge cancels recovery and waits up to 5 seconds for in-progress startup to return its child and for owned children to close. It reports shutdown success only after those closes, reports a nonzero exit on timeout, and attempts cleanup only of its own children.

Successful recovery publishes a new `epoch` with recovery.previousEpoch. During recovery new writes are not dispatched, and old RPC and approval records can yield retained safe terminal states. After publication, new exchanges reject the previous `epoch`; exchanges already accepted remain bound to it. Recovery does not replay writes, attach or interrupt Threads, or approve requests. Read scoped history at the new `epoch` and explicitly resume only when the Thread is idle or not loaded. The pairing key can remain usable in the same Bridge process while proofs are bound to their epoch.

A malformed notification whose type and scope identify an admitted Thread can isolate that Thread. Its receive window includes bridge/threadUncertain and threadFault; a `cursor` crossing the uncertain event reports gap: true. Scoped history and already recorded events remain readable in the epoch. Unsent writes are cancelled and dispatched writes without a verifiable receipt become unknown, freeing local waiters. Other Threads can continue. Isolation invalidates pending approvals and patch previews. Confirmed open native requests can receive a fixed refusal once. A resolved request, an already forwarded reply or an uncertain submission is not forwarded again. Authorized old-epoch lookups can show retained terminal approval states. When native request association capacity is exhausted, Bridge closes the connection instead of evicting an unresolved ID.

Unknown notifications, ambiguous or conflicting scope, malformed global state or resolution notifications, and JSONL or process failures can close the native connection. Installed-schema notifications that Bridge does not consume can pass. Keep the fixed diagnostic and `epoch`, then reconcile with native history. Old cursors, unknown writes and approvals belong to their original epochs.

## Optional Chrome MCP

The browser section of `npm run doctor` reads `codex mcp list --json` locally. It reports whether the two standard entries are absent, disabled, conflicting or configured, and whether a recognized local entry exists. It checks the installed package version and available npm lock metadata for the expected registry URL and integrity record. This does not authenticate the installed files. Configuration and files alone say nothing about native discovery or browser health. A browser warning does not affect the core doctor exit code or Bridge startup. A temporary npm cache entry can disappear without warning.

Reuse a matching existing entry, including a user-managed Dedicated attachment at `http://127.0.0.1:9222`. The doctor does not connect to that endpoint or verify its profile. Preserve disabled or customized entries. For a missing entry, the preview below assumes an already approved local **chrome-devtools-mcp 1.14.0** installation outside the transient npm cache. Set the package entry to the absolute bin from its installed manifest. Choose an explicit dedicated profile under the existing local directory convention, for example `%LOCALAPPDATA%\CodexBridge\chrome-dedicated`. Keep it separate from personal Chrome. The browser POC used Node 24.22.2 and Chrome 158.0.8127.91. Broader version combinations still need verification.

These commands are local previews for explicit user execution. Check the name immediately beforehand with the doctor or native CLI. Run only the command for a missing name. Native `codex mcp add` replaces an existing entry of the same name. Bridge performs no registration and provides no atomic create-if-absent guarantee.

For an explicit Dedicated directory, the doctor checks its actual directory and known Personal roots, following junctions. A profile within a Personal root is a conflict. A directory that has yet to be created or whose identity cannot be verified remains unverified and is preserved.

```powershell
$n03Node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$n03Mcp = '<absolute bin of the approved local chrome-devtools-mcp 1.14.0 package>'
$n03Chrome = Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'
$n03Profile = Join-Path $env:LOCALAPPDATA 'CodexBridge\chrome-dedicated'
codex mcp add --env CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1 chrome_dedicated -- $n03Node $n03Mcp "--executablePath=$n03Chrome" "--userDataDir=$n03Profile" --no-usage-statistics --no-performance-crux
codex mcp add --env CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1 chrome_headless -- $n03Node $n03Mcp "--executablePath=$n03Chrome" --headless --isolated --no-usage-statistics --no-performance-crux
```

Dedicated is the default for ordinary browser tasks. Headless is for explicitly isolated work without human interaction. Respect the user's choice and ask before switching profiles if the requested one is unavailable. Dedicated tasks sharing a profile share its browser state. The isolated POC verified stdio tool calls, persistence of a synthetic marker across Dedicated restarts, and separation from Headless. Native Codex discovery, routing and real site login remain pending end-to-end verification. Desktop control and trusted human credential handoff are separate capabilities.

## Choose working directories

Without local configuration, Bridge prepares `%LOCALAPPDATA%\CodexBridge\workspace` in `read-only` mode. The local console shows Authorized directories (`read-only`).

To choose project directories, copy `config.example.json` to the ignored `config.local.json` or extend the existing local file. Add 1–32 existing absolute directories to allowedRoots. Supply an exact resolved directory as params.cwd for `thread/start` or thread/list. Authorizing a parent directory does not authorize remote callers to choose every child as a separate cwd. Omit optional model and reasoning preferences to use native defaults. The launcher resolves Codex automatically unless you configure its absolute codexExecutable. [Configuration template](../../config.example.json)

```json
{
  "allowedRoots": ["C:/path/to/project-a", "C:/path/to/project-b"],
  "sandbox": "read-only"
}
```

The listener uses `127.0.0.1`. If set, `host` must use that address. `port` defaults to `8765` and accepts 1–65535. The launcher normally resolves the native CLI, or you can give `codexExecutable` as its absolute local executable path.

## Choose an artifact destination

Set an optional absolute local directory once in `config.local.json`:

```json
{
  "tempArtifactsDir": "C:/path/to/artifacts"
}
```

`bridge/status.result.tempArtifactsDir` reports this root, or null when unset. An authorized successful `thread/start`, `thread/read` or `thread/resume` can return a `read-only` `artifactDirectory` alongside result. It uses the first 24 hexadecimal characters of the native Thread ID's SHA-256 and remains stable across turns and resumes. Reading metadata only computes the path.

```json
{
  "method": "thread/read",
  "expectedEpoch": "<current epoch>",
  "params": { "threadId": "<native Thread ID>", "includeTurns": false }
}
```

For temporary reports, previews, screenshots or logs, include the destination in the actual task. An explicit user destination takes precedence. Otherwise use the returned path, for example “Save the report as `<artifactDirectory>\report.md`, verify that it exists and return its absolute path.” `turn/start` and `turn/steer` pass input through. The native sandbox and approval policy still apply when creating or writing files. Project changes and files delivered with the repository belong under the task cwd. Relative paths start there, and project AGENTS.md can describe project conventions. `CODEX_HOME` serves native Codex's own configuration and history. [Windows artifact evidence](../evidence/R2-verification.md#windows-temporary-artifact-handoff) · [Codex local configuration](https://learn.chatgpt.com/docs/config-file/config-advanced)

## Choose a sandbox mode

| Mode | Use | Requirements |
| --- | --- | --- |
| `read-only` | Read scoped history, start a Thread or `read-only` Turn, verify the connection | Default. Native Codex applies task write restrictions. |
| `workspace-write` | Change code and run tests in authorized projects | Set `allowedRoots` explicitly. The instance shares this mode across projects, subject to native sandbox and approvals. |
| `danger-full-access` | Run from an authorized `cwd` with the local user's filesystem and network permissions | Set explicitly in `config.local.json` and supply allowedRoots. Use only in the trusted private setup. |

For a write check, authorize just one project.

```json
{
  "allowedRoots": ["C:/path/to/project-a"],
  "sandbox": "workspace-write"
}
```

For full access, authorize the exact working directory and pass the same `cwd` to the Thread. Omit workspace-write options in this mode.

```json
{
  "allowedRoots": ["C:/path/to/project"],
  "sandbox": "danger-full-access"
}
```

## Trust boundary and safe diagnostics

One trusted local operator owns the Bridge and shared private connector. Thread and Turn IDs, cursors and approval handles route requests within that connection. `allowedRoots` checks an exact canonical Thread cwd. Codex and Windows enforce task filesystem and network policy. The Bridge pins local policy on starts and resumes and rejects mismatching receipts. There is no per-Chat identity isolation. In the isolated Windows 0.169.1 `unelevated` probe, the controlled loopback endpoint was reachable at both network flag values. This observation does not establish external HTTPS, DNS, TCP or `elevated` backend enforcement. [Native Windows sandbox](https://learn.chatgpt.com/docs/windows/windows-sandbox)

Native history discovery uses currentAccountOnly plus exact cwd. Unadmitted IDs are checked by ID when supported, otherwise across at most ten pages of 100. Native defaults can omit archived or non-interactive history. `thread/loaded/list` intersects native loaded IDs with Bridge admissions. With an installed schema supporting account/updated.reason=workspaceRoutingReady, Bridge keeps its `epoch` only if internal account/read corroborates the ChatGPT authMode, matching planType and a nonempty userId matching any previously verified identity in the epoch. Token refresh is disabled and verification has a five-second budget. Other or unverifiable account updates invalidate old cursors, cached reads and approvals and let the owned App Server recover into a new epoch. Reconcile dispatched writes locally. Codex owns login, logout and account management.

Scoped public events and history omit approval details, patches, MCP inputs and outputs, and some command metadata. Command output and model text can still appear; secret filtering is best effort. Pairing protects authorized previews with `epoch`, Thread, handle and HMAC checks. HMAC demonstrates pairing-key possession. An external link click does not establish authorization. Supported native Plan questions use the scoped receive and respond tools. Unknown experimental requests follow native fail-closed rules. [Question reply format](../../README.md#answer-native-plan-questions)

Use the response state. `requestRejected` is a local rejection and `scopeRejected` denotes stale or unauthorized scope. `rpcBusy`, `nativeBusy` and `threadCapacity` denote limits. Verified scope can return category: "`nativeError`" and a safe numeric code. stage: "preflight" denotes a Thread lookup failure before dispatch. Unverified lookups share one response without a code that could disclose existence. An authorized `thread/list` keeps its native code and RPC ID on native failure; a successful empty list remains an empty result. `nativeResponseInvalid` and `bridgeError` denote unverifiable reads and unexpected Bridge exceptions. Poll pending results, reconcile unknown results, and follow the result's recovery hints for truncated reads. An approval marked forwarded was written to Codex; use native events or history to determine the outcome.

## Configure approvals, network access and new Thread models

| Field | Setting |
| --- | --- |
| `approvalPolicy` | `on-request` by default. An explicit never disables native prompts, so actions requiring approval may be refused. |
| `approvalsReviewer` | user by default. Codex `auto_review` requires `on-request` and can handle eligible requests. |
| `workspaceWrite.networkAccess` | Only valid with `workspace-write`; default false. Explicit true requests network access under native policy. |
| defaultModel | Optional for new Threads only. Use the model identifier from model/list. |
| defaultReasoningEffort | Optional for new Threads only. Use supportedReasoningEfforts[].reasoningEffort from `model/list` for the selected model. |

The following example uses automatic review and requests workspace network access. Replace the example directory. The native configuration selects the provider, model and effort unless you set new-Thread preferences.

```json
{
  "allowedRoots": ["C:/path/to/project"],
  "sandbox": "workspace-write",
  "approvalPolicy": "on-request",
  "approvalsReviewer": "auto_review",
  "workspaceWrite": { "networkAccess": true }
}
```

An explicit local approval policy takes precedence over defaults. Native automatic review can accept or refuse, independently of ChatGPT's own MCP write-tool confirmation. Check result.model and result.reasoningEffort in the native creation result. Configure a supported Windows sandbox in local Codex before requesting workspace-write. If a native receipt reports a `read-only` downgrade, Bridge rejects writable admission. [Native automatic review](https://learn.chatgpt.com/docs/sandboxing/auto-review)

### Choose settings for a task in ChatGPT

Use `model/list` to select a model and a supported reasoning effort. Send `model` and `effort` with `turn/start`. They apply to the current Turn and become defaults for later Turns in the same Thread. `turn/steer` does not change them. Use `bridge/status.methods` to check for `collaborationMode/list` before selecting Plan. The local model preferences above still apply to new Threads. [Request example and mode behavior](../../README.md#choose-a-model-reasoning-effort-and-mode)

## Handle approvals in ChatGPT

The card uses the host locale from MCP Apps initialization when available, otherwise the browser language. Non-Chinese locales use English. The language picker switches between English and Simplified Chinese without reloading the request or changing native content, form input or approval state.

1. With no outstanding work to preserve, stop your old launcher and Bridge windows and run `npm run start` from the checkout. Interactive starts offer browser approvals by default and keep the local sandbox and reviewer settings. `auto_review` can settle eligible requests. never disables browser approvals. The Windows and manual entry points reject the retired --web-approvals flag.
2. When the Runtime is ready, refresh the existing private connector. Use `bridge/status` to check browserApprovals: true and discovery for codex_approval_card.
3. Start an authorized task that can produce a native approval. Call `codex_receive` for the pending request and open the card with its `epoch`, Thread ID and handle.
4. Enter the pairing code shown in the trusted local Bridge console. Review the preview and choose an action explicitly. Web Crypto binds submission to the digest, request scope, decision and form content. Production leaves automatic pairing disabled.
5. If detail fails to load, check the connection and use the card's refresh action. Refresh only reads. Expired or handled requests disable decision buttons. An accepted, declined or cancelled reply was forwarded, which you can reconcile with native events or history.
6. If submission is unknown, refresh state or check native history in the conversation. The card disables another submission even if a later lookup still reports the request pending.

Bridge uses the installed non-experimental schemas for native requests, events and replies. The single MCP Apps card binds the parent window and origin after the 2026-01-26 handshake. An opaque origin still requires the parent and the "null" origin; replies use the browser-supported wildcard target. A Bridge restart or epoch change invalidates previous proofs and requests. New cards require manual pairing with the local console code.

| Native request | Preview and response |
| --- | --- |
| item/commandExecution/requestApproval | Full command and `cwd`, plus native host/protocol for a network request. Schema and policy gate one-time approval, decline or cancel. Network approval needs local networking permission. Extra permissions or unverifiable content have only available refusal options. |
| item/fileChange/requestApproval | Exact path, kind and diff from item/started.item.changes or item/fileChange/patchUpdated.changes for the same `epoch`, Thread, Turn and item. An explicitly empty diff can show an empty addition or deletion. Incomplete, oversized, redacted, finished or grantRoot patches can only be refused or cancelled. After a patch update, refresh and review again. Bridge rechecks immediately before writing the native reply. |
| item/permissions/requestApproval | Shows native permissions and Turn scope. Additional grants are disabled. Refusal writes {permissions:{},scope:"turn"} even though the native schema also defines session. |
| mcpServer/elicitation/request | Shows the server, request and form or URL. Replies use action. |

writeStdin is terminal-input approval and humanCommand is manual-command approval. In 0.169.1 writeStdin lacks verifiable complete input and terminalInteraction does not provide an approvalId to bind it. humanCommand needs the unnegotiated requiredHumanApproval capability. Both expose only native refusal options.

| Elicitation mode | Preview and response |
| --- | --- |
| form, openai/form, openaiForm | Supports a top-level object with strings, numbers, integers, booleans, and single- or multi-select enums. Optional fields the native schema allows to be null may be omitted, with nonempty constraints preserved. Accept returns {action:"accept",content:{...}}. Empty forms still require a human click and use content:{}. Unsupported forms may be refused or cancelled. |
| url | The card shows the HTTPS domain and an action to open the authorization page. Complete authorization externally, then return and explicitly approve with {action:"accept",content:null}. Non-HTTPS or credential-bearing links can only be refused or cancelled. |

The four reply classes preserve the original native JSON-RPC ID. The model gets summaries from `codex_receive` and codex_approval_card. Commands, patches, permissions, the full authorization URL and form fields are private previews in `codex_approval_detail` _meta. Detail and submission have distinct HMAC purposes. File events, Turn patches and history omit structured approval details. A full safe paired preview is required to approve a URL; terminal handling allows refusal and cancellation only. The same safe form gate applies in the terminal and the card. Navigation happens only when the person clicks the link.

Native history cannot reliably associate an MCP tool item with a particular URL authorization. Public items contain only type, related IDs, status and timing. Progress exposes related IDs only. Arguments, results, progress bodies and raw native errors are omitted. An open signed detail can still show its full URL. If the schema has boolean mcpServerOpenaiFormElicitation and the required request and response, Bridge uses the legacy opt-in with experimentalApi:false. Elicitation refusal and cancellation return content:null.

Additional permissions, session-wide approval and persistent policy changes are out of scope. Experimental openai/userVerification requires native device attestation and is refused. `item/tool/requestUserInput` is a separate question flow. Legacy applyPatchApproval and execCommandApproval are outside the four approval types.

### Local validation and real host acceptance

This is a historical approval-validation snapshot from before `npm test` became the full Node entry. Windows Codex CLI 0.169.1 generated the non-experimental schema, a JSONL fixture checked initialization, and a simulated MCP Apps host checked incorrect versions, pre-handshake messages, origin isolation and pairing. Four isolated `unelevated` native startup checks stopped at initialization and Thread RPCs, before model turns or real approvals. The historical totals below are specific to that checkout.

| Check | Passed / failed / skipped | Exit |
| --- | --- | --- |
| node --check, including inline card scripts | 12 / 0 / 0 | 0 |
| git diff --check | 1 / 0 / 0 | 0 |
| npm test | 3 / 0 / 0 | 0 |
| npm run test:mcp | 1 / 0 / 0 | 0 |
| npm run test:core, with local schema | 58 / 0 / 0 | 0 |
| npm run test:integration, default | 7 / 0 / 5 | 0 |
| Integration, isolated Windows startup | 11 / 0 / 1 | 0 |

Real ChatGPT Web, iOS and Android tool discovery, handshake, local manual pairing, flexible layout and metadata delivery in direct `tools/call` replies remain unverified. Host acceptance also needs actual native requests and resolutions, exact patch updates and stale-preview prevention, one-time network decisions when locally allowed, and live HTTPS and form elicitation cases. In V1 the permissions case checks refusal. Any future `elevated` grants, requiredHumanApproval or device verification would require its own native security contract. Consult the [current support matrix](../support-matrix.md).

## Apply and verify

1. Save the local configuration. Stop both the launcher and Bridge in their own windows and run `npm run start` again. Stopping only Tunnel can leave the old Bridge running.
2. Verify Authorized directories and its sandbox label in the Bridge terminal.
3. From ChatGPT, query `bridge/status` for ready: true and the new epoch. `tempArtifactsDir` shows the configured root or null, and `workspace-write` also reports workspaceWrite.networkAccess.
4. Run a scoped `thread/list` query for the authorized exact directory. An empty result.data means no matching visible records.

```json
{
  "method": "thread/list",
  "expectedEpoch": "<epoch from bridge/status>",
  "params": { "cwd": "C:/path/to/project-a", "limit": 10 }
}
```

## Upgrade and remove

Before changing versions, record the working commit and Codex CLI version. Finish or reconcile pending native operations and stop both Bridge and Tunnel in their terminals. Verify the target Git checkout and CLI against the [deployment identity guidance](../../README.md#build-identity-and-upgrades), then run `npm run start` and `npm run doctor`. To roll back, use a Git checkout at the recorded commit with its matching CLI and repeat the checks. A new Bridge epoch invalidates old cursors and approvals. Read native history before resuming work or deciding how to handle an unknown write.

Before uninstalling, keep any `config.local.json` and artifacts you need outside the checkout. Stop the processes and remove the unneeded checkout and its dependency directory. Treat the launcher cache, saved credentials and default workspace under %LOCALAPPDATA%\CodexBridge separately so you can keep needed data. Installed Codex, its own configuration and history, and the upstream private connector have their own lifecycle.
