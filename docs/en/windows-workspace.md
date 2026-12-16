# Windows workspace and sandbox configuration

[简体中文](../windows-workspace.md) · [README](../../README.md) · [Support matrix](../support-matrix.md)

See the [Ubuntu guide](ubuntu-workspace.md) for Ubuntu requirements and acceptance status.

## Startup and Tunnel credentials

On Windows 11, use PowerShell 7.2+, Node.js 22.13+ with npm, and a signed-in local Codex CLI. The launcher pins Tunnel Runtime-only v0.0.21. The project has tested an existing authorized private connection with this runtime. The steps below follow official documentation. A fresh binding remains unverified by this project.

In PowerShell, run `npm install -g @devcodex/codex-bridge` and check `codex-bridge --version`. The examples below use the installed CLI.

For a Git checkout, keep Git on PATH. Run `npm ci` in the repository root, then `npm run start` or `npm run start -- --foreground`. Use `npm run status`, `npm run doctor`, `npm run stop` and `npm run restart` in that same checkout. For an existing custom file use `npm run status -- --config "./bridge-config.json"`. [Source commands](../../README.md#commands)

Start with the default read-only workspace. Check any existing configuration first. Skip `config edit` for this check. The v1.1.2 tag creates a full-access template for a missing file. The source candidate creates `{}`. Both report 1.1.2, so compare the running build and available tools.

### First connection

1. **Check access.** Select the OpenAI Platform organization that will own or manage the tunnel and the ChatGPT workspace where you will use it. A Platform owner or RBAC administrator grants **Tunnels Read + Manage** to create or edit the tunnel and **Tunnels Read + Use** to run the Runtime or select the tunnel in ChatGPT. The ChatGPT workspace separately controls who can add and use custom MCP servers. Availability depends on account rollout, permissions and workspace security settings. [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) · [Platform permissions](https://developers.openai.com/api/docs/guides/rbac)
2. **Get the Tunnel ID and Runtime API Key.** In [Platform Tunnels](https://platform.openai.com/settings/organization/tunnels), create or reuse an authorized tunnel. Associate it with the owning or managing Platform organization and the target ChatGPT workspace, then copy its `tunnel_id`. In the corresponding organization's [API keys](https://platform.openai.com/settings/organization/api-keys), create a **Restricted** runtime key with **Tunnels Read + Use**. The identity behind the key also needs those permissions on the target tunnel. Keep admin keys, **Manage** and unrestricted **All** permissions out of the Runtime configuration. [Official onboarding](https://github.com/openai/tunnel-client/blob/master/docs/onboarding.md) · [Tunnel roles and keys](https://github.com/openai/tunnel-client/blob/master/docs/permissions.md#creating-keys)
3. **Configure, start and check locally.** Use the following commands in PowerShell.

   | Step | Command |
   | --- | --- |
   | Start in managed mode | `codex-bridge start` |
   | Check status | `codex-bridge status` |
   | Run local diagnostics | `codex-bridge doctor` |

   Before first use, confirm the Tunnel is dedicated or all its other Runtimes have stopped. Only then type `yes` at the local prompt, followed by the Tunnel ID and the masked Runtime Key. The launcher verifies a successful poll and temporary Runtime ownership, removes the validation resources, saves the credentials and starts Bridge. Keep the same `--config` throughout.

#### Connect Codex Bridge to ChatGPT

In ChatGPT on the web, switch to the intended workspace and open [Plugins](https://chatgpt.com/plugins). These steps describe the Plugins interface. If your controls differ, check the workspace’s setup instructions. Ask its administrator which users may create, enable and call private MCP tools. Verify the tools allowed in that client. The plan name alone is insufficient.

1. With Bridge running, select **+** → **Add custom MCP server**. For example, name it **Codex Bridge (private)** and describe it as “Use local Codex in authorized project directories.”
2. Under **Connection**, select **Tunnel**. Choose the authorized Secure MCP Tunnel linked to this workspace, or enter its actual `tunnel_id` in the Tunnel field (`tunnel_<your-id>` is a placeholder). Choose **No authentication** in the plugin form. The local Runtime supplies `X-Codex-Bridge-Token` for tool discovery and calls, and Bridge checks this header.
3. Review the risk warning and, if you agree, select **Create as a plugin**. Enable the private plugin as required. In a new conversation select it or use an available mention. Ask ChatGPT to call `codex_query` with `{"method":"bridge/status"}`. Verify the intended device and `ready: true`. Local diagnostics alone cannot establish this.
4. **Check one command.** The host must permit `codex_call` to start a Turn even when the command only prints text. In the allowed workspace ask for just `Write-Output 'BRIDGE-HELLO'`. Check the actual command output for `BRIDGE-HELLO`, exit code 0 and native `completed` on the same Turn. If evidence is missing, check its history and pending requests without dispatching again.

Enter the Runtime Key only in the local Bridge `start` or `configure` flow. Keep it out of the ChatGPT form, chat and screenshots. The default local MCP endpoint is `http://127.0.0.1:8765/mcp` and uses stateless Streamable HTTP. Keep it on loopback and use the Tunnel selection in ChatGPT. Do not enter the localhost URL in ChatGPT or open a public port for this connection.

[OpenAI Help on custom MCP servers](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

**Keep the two credentials separate.** The Runtime API Key authenticates the Runtime to OpenAI as `CONTROL_PLANE_API_KEY`. The launcher protects the ID and key with Windows DPAPI under the current user in `%LOCALAPPDATA%\CodexBridge\instances\<instance-id>\tunnel.local.json`. The launcher automatically generates and protects the local `CODEX_BRIDGE_TOKEN`. This token authenticates the Runtime to the local Bridge. Keep both secrets out of ChatGPT, plugin fields, command lines, screenshots and logs. Keep Bridge on loopback.

#### Troubleshoot the first connection

- **Missing settings or permission denied:** Ask the Platform owner or RBAC administrator to check the organization and the relevant tunnel permissions. For a Runtime polling error such as 403, check the restricted key's **Read + Use** grants and its principal's access to the tunnel. Ask the ChatGPT workspace admin about custom MCP access and security restrictions.
- **Tunnel missing in ChatGPT:** Confirm you are in the intended workspace, its association is listed in Platform Tunnels, and the person adding the plugin has **Read + Use**. An organization association alone may leave the workspace picker empty. If an enterprise organization and workspace cannot be linked through the available settings, consult your OpenAI account team about a reviewed association. [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels#associate-tunnels-with-the-right-organizations-and-workspaces)
- **Connection or discovery fails.** Check outbound HTTPS to `api.openai.com:443`, the restricted key’s Tunnel access, the running instance and the selected plugin. If local `doctor` succeeds but the status query fails, verify workspace and Tunnel selection. If only task launch fails, check permission for `codex_call`. Keep local file permissions, sandbox and approvals unchanged. Check the original receipt before any further action.

Before rotating credentials, check active tasks and approvals and stop the selected instance. Run `codex-bridge configure`. It verifies and saves replacement credentials, then starts Bridge in the background. Existing credentials stay saved on failure before replacement. If the commit outcome is unknown, verify the persisted state before retrying. For non-interactive configure, supply both `CONTROL_PLANE_TUNNEL_ID` and `CONTROL_PLANE_API_KEY` through the local environment. Subsequent starts, restarts and sign-in use saved credentials.

### Manage a running instance

A visible card schedules a read every 60 seconds when supported. Hiding the card pauses checks. A verified terminal state stops them. Only the source candidate’s eligible, registered v2 card may request one read-only report after a scheduled check confirms native completion. Manual refresh cannot trigger that claim. If delivery is uncertain, ask “Check only the progress of this Turn. Do not continue.” There is no guaranteed background reply.

In ChatGPT, use the card's top **Refresh Progress** control to read the original Turn in place. When the host supports card messages, the bottom control requests a text report. The host must keep this read-only, with no new card or Turn. Verify message delivery and tool activity on your host. Use the original project and task key when following up. [Host routing and progress](../architecture.md#read-only-chat-progress)

`codex-bridge start` runs Bridge and Tunnel in the background without a visible console. The command waits for local readiness and exits. Check for a background warning before closing the terminal. For human approvals, keep access to the same interactive Windows desktop. The Windows user session is the local trust boundary. Bridge opens a separate confirmation window when needed. Closing it leaves the services running. Use `codex-bridge start --foreground` for console output and TTY confirmation. Keep that terminal open and press Ctrl+C there to stop.

Manage the instance with `codex-bridge status`, `codex-bridge logs`, `codex-bridge stop` and `codex-bridge restart`. Select the same configuration for every command, for example `codex-bridge status --config .\config.json`. Status is nonzero when the managed instance is missing or local readiness cannot be verified.

**Windows Jobs in the source candidate.** A managed worker requests [breakaway](https://learn.microsoft.com/en-us/windows/win32/procthread/nested-jobs) where Windows permits it. Before joining its own cleanup Job, the worker checks whether it still belongs to any Job. For an active instance, check `windowsOuterJob` in the output of `start` or `status`, or under `checks.background` in `doctor`.

- `none` means no outer Job was detected at launch. You can normally close the terminal. Session disconnect and sign-out are separate events. External cleanup and sign-out can still end the process.
- `present` means an outer Job remains, possibly higher up a nested chain. `unknown` includes older runs without this check. Both report `backgroundWarning`. A zero exit code confirms local readiness only. Keep the original host open. A tool or CI runner can reclaim the tree when it exits, even with no visible console.
- Repeating `start` leaves an active instance in place. Before changing hosts, reconcile tasks, approvals and pending writes. Once safe, stop the verified instance and confirm it has stopped. From an independent local terminal, use the same launcher and configuration to run `start`, or use `start --foreground` and keep the terminal open. Never replay an uncertain write.

**Status diagnostics in the source candidate.** If `status` or the status shown after a failed `restart` reports `state: unknown` and `config: unchecked`, the launcher could not confirm the instance state or provide a configuration comparison. A reason of `worker-identity-unavailable` or `identity-unavailable` means process identity could not be verified. This can happen when switching between a source checkout and a global installation. Check status with the original launcher and configuration before taking any action.

`config: unreadable` means the launcher could not build the startup snapshot, which also depends on the workspace and Codex executable. `config: mismatch` means the snapshot differs from the running instance's snapshot.

Stop or restart interrupts the managed process group. Check tasks and approvals first. If startup is in progress and the launcher cannot verify the instance owner within a bounded wait, the command fails and you can check status before retrying. Managed mode cannot adopt an existing Bridge listener. On child exit it cleans up its own process group and can be started again after cleanup. The per-instance lifecycle record keeps up to 120 bounded lifecycle events. Use `doctor` for component checks or foreground mode for console output.

### Start at Windows sign-in

Auto-start is off by default. Manage auto-start with `codex-bridge autostart status`, `codex-bridge autostart enable` and `codex-bridge autostart disable`. After the action, append the same explicit `--config <path>` used to start the instance. Save your Tunnel credentials with local `codex-bridge configure` first. The task uses those DPAPI-protected credentials without storing a key in the task or relying on temporary credential environment variables.

The task runs after you sign in to Windows with your current user's ordinary permissions. Local approval still uses your interactive desktop. Enable only registers the task and disable only removes it. `stop` leaves the next sign-in registration in place. Regular `status` reports local readiness and task registration independently. Check Connector connectivity from ChatGPT.

Disable auto-start from the original installation before moving, upgrading or uninstalling it, then enable again from the new installation if needed. If status reports a different task definition or an unknown state, check the selected configuration and Task Scheduler access. Bridge refuses to replace or delete a task whose identity or definition differs.

## Startup diagnostics

`start` returns once the services are verified ready locally. Use `status` or `doctor` to check the Tunnel control plane separately. **Connected** requires a recent successful poll from the verified Runtime. It does not confirm the ChatGPT Connector. **Retrying** is shown only when Runtime health reports a temporary poll failure and an active retry path. **Unknown** means fresh evidence is unavailable. An observed HTTP 401, 403 or 404 points to Tunnel access or configuration and is reported separately.

If the required OpenAI services are temporarily unreachable at sign-in, check the network. In some restricted networks an existing proxy or VPN may need to come online. Bridge leaves a locally ready instance running while the official Runtime polls and retries. Bridge adds no startup delay on a working network, no Scheduler retries or process restarts. `stop` stops the instance and its polling. `autostart disable` removes future sign-in launches without stopping a running instance.

In a Windows interactive session, sign-in startup can show brief notices for confirmed polling, an unresolved connection after about 30 seconds, an explicit rejection or recovery. Notices are deduplicated for each launch and close automatically. If unavailable, use `status`, `doctor` and the bounded `logs` history.

In a second terminal, run `codex-bridge doctor`. It checks the installed native CLI version, the authenticated local Bridge and App Server state, and the local Tunnel Runtime /readyz endpoint. A running Bridge shows its loaded sandbox, model and reasoning effort. All checks passing returns 0. A failed check or deployment identity warning returns 1.

If local checks pass while the Connector fails, call `bridge/status` from ChatGPT to verify the host path. Doctor uses read-only local probes and prints no credentials.

`bridge/status` remains available on the same listener and Tunnel after a native disconnect. When nativeState is ready, disconnect is null. When nativeState is closed, disconnect records the first fixed reason, UTC time at, and stage. Fixed diagnostics distinguish EOF, truncation, invalid or oversized frames, process close, I/O failure, notification schema or handler failure, native request handling and approval replies. They can include an allowlisted method, schema field or keyword, frame bytes and limit, exit code or signal. Received bytes can represent an incomplete frame. EOF can precede the process exit. Terminal diagnostics use the same safe object without raw frames, native stderr, request arguments or credentials.

During recovery, recovery.state is recovering and phase reports waiting for child close, backoff, or initialization. Only the owned child's close permits a replacement. recovery.exit records the final exit information while recovery.disconnect retains the first cause. Close must be confirmed within 5 seconds. Up to three attempts use 0.5, 2 and 5 second backoffs. Each handshake has at most 15 seconds and must pass the installed schema checks. A healthy connection must remain ready for 5 minutes for the next disconnect to reset its budget. Failed recovery requires local inspection.

When the native child emits exit, the old connection stops taking writes immediately. Stopping Bridge cancels recovery and waits up to 5 seconds for in-progress startup to return its child and for owned children to close. It reports shutdown success only after those closes, reports a nonzero exit on timeout, and attempts cleanup only of its own children.

Successful recovery publishes a new `epoch` with recovery.previousEpoch. During recovery new writes are not dispatched, and old RPC and approval records can yield retained safe terminal states. After publication, new exchanges reject the previous `epoch`; exchanges already accepted remain bound to it. Recovery does not replay writes, attach or interrupt Threads, or approve requests. Read scoped history at the new `epoch` and explicitly resume only when the Thread is idle or not loaded. Approval handles from the previous epoch cannot authorize requests in the replacement generation.

A malformed notification whose type and scope identify an admitted Thread can isolate that Thread. Its receive window includes bridge/threadUncertain and threadFault; a `cursor` crossing the uncertain event reports gap: true. Scoped history and already recorded events remain readable in the epoch. Unsent writes are cancelled and dispatched writes without a verifiable receipt become unknown, freeing local waiters. Other Threads can continue. Isolation invalidates pending approvals and patch previews. Confirmed open native requests can receive a fixed refusal once. A resolved request, an already forwarded reply or an uncertain submission is not forwarded again. Authorized old-epoch lookups can show retained terminal approval states. When native request association capacity is exhausted, Bridge closes the connection instead of evicting an unresolved ID.

Unknown notifications, ambiguous or conflicting scope, malformed global state or resolution notifications, and JSONL or process failures can close the native connection. Installed-schema notifications that Bridge does not consume can pass. Keep the fixed diagnostic and `epoch`, then reconcile with native history. Old cursors, unknown writes and approvals belong to their original epochs.

## Optional Chrome MCP

Check where the browser runs before using it. ChatGPT may offer a cloud browser. A desktop client may provide an embedded browser. Neither gives the standalone CLI access to your everyday Chrome. An extension requires separate permission for the intended profile and tabs. For Codex on Windows, choose visible `chrome_dedicated` for a separate profile or explicitly request isolated `chrome_headless` for work requiring no human interaction. If a login is needed, pause for the user. Ask before changing profiles.

The browser section of `codex-bridge doctor` reads `codex mcp list --json` locally. It reports whether the two standard entries are absent, disabled, conflicting or configured, and whether a recognized local entry exists. It checks the installed package version and available npm lock metadata for the expected registry URL and integrity record. This does not authenticate the installed files. Configuration and files alone say nothing about native discovery or browser health. A browser warning does not affect the core doctor exit code or Bridge startup. A temporary npm cache entry can disappear without warning.

Reuse a matching existing entry, including a user-managed Dedicated attachment at `http://127.0.0.1:<port>` with an optional trailing slash. An explicit Windows Doctor run checks the recognized attachment once with a bounded read of `/json/version`. `responsive` describes the endpoint only. Profile identity, native MCP startup and browser operations require separate evidence. For a port conflict, check the existing Dedicated launcher or the process using the port locally. Preserve disabled and customized entries. For a missing entry, the preview below assumes an already approved local **chrome-devtools-mcp 1.14.0** installation outside the transient npm cache. Set the package entry to the absolute bin from its installed manifest. Choose an explicit dedicated profile under the existing local directory convention, for example `%LOCALAPPDATA%\CodexBridge\chrome-dedicated`. Keep it separate from personal Chrome. The browser POC used Node 24.22.2 and Chrome 158.0.8127.91. Broader version combinations still need verification.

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

Without a configuration, Bridge prepares `%LOCALAPPDATA%\CodexBridge\workspace` in `read-only` mode. Background operation has no visible Bridge console.

`config.example.json` is an advanced template for `danger-full-access`, automatic review of eligible requests, and model and reasoning preferences for new Threads. Replace `C:/path/to/your/workspace` in `allowedRoots` with an existing absolute working directory before use. Replace `tempArtifactsDir` with an absolute local path or remove the field. Omit `codexExecutable` to let the launcher find it automatically. Copy the edited template to `%LOCALAPPDATA%\CodexBridge\config.json` or select the file explicitly. [Configuration template](../../config.example.json)

Run `codex-bridge config edit` to open `%LOCALAPPDATA%\CodexBridge\config.json` in Notepad. To edit another file, use `codex-bridge config edit --config <path>`. Relative paths are resolved from the caller’s working directory. For missing files, 1.1.2 writes the advanced template even before editing. Review permissions before use. The source candidate starts with `{}`, retaining the read-only workspace and `high` reasoning effort. Existing files open unchanged, including invalid JSON for repair. Use `codex-bridge configure` for Tunnel credentials.

To use a personal `config.json` in the current directory, run `codex-bridge start --config .\config.json` and `codex-bridge doctor --config .\config.json`. With the option omitted, both commands look only for `%LOCALAPPDATA%\CodexBridge\config.json`. When that file is absent, the built-in read-only defaults apply. A missing explicit file or an invalid selected file fails. Relative configuration paths use the caller's working directory. Project and artifact paths stay absolute.

The data root and canonical configuration path identify the instance. The port belongs to the launch snapshot. When configuration changes, status reports a mismatch and start leaves the original instance running. Use restart to apply a valid configuration. Stop and autostart disable can still manage verified owned resources if the configuration JSON is damaged.

Use the installed npm CLI or the source launcher from a maintainer checkout. Source deployments retain Git identity checks. See [package identity and isolated acceptance](#npm-package-and-maintainer-builds-windows).

Add 1–32 existing absolute directories to `allowedRoots`. Both `workspace-write` and `danger-full-access` require this explicit list. Pass the desired absolute directory as `params.cwd` for `thread/start` or `thread/list`. For example, `D:/Worker` authorizes both `D:/Worker` and `D:/Worker/vextjs` as working directories. A junction or symbolic link is allowed only if its target resolves under an authorized root. The list controls Thread working directories only. In `danger-full-access`, Codex uses the current Windows user’s filesystem and network permissions, including access outside the listed directories.

```json
{
  "allowedRoots": ["C:/path/to/project-a", "C:/path/to/project-b"],
  "sandbox": "read-only"
}
```

The listener uses `127.0.0.1`. If set, `host` must use that address. `port` defaults to `8765` and accepts 1–65535. The launcher normally resolves the native CLI, or you can give `codexExecutable` as its absolute local executable path.

## Choose an artifact destination

Set an optional absolute local directory in the selected Bridge configuration:

```json
{
  "tempArtifactsDir": "C:/path/to/artifacts"
}
```

`bridge/status.result.tempArtifactsDir` reports this root, or null when unset. An authorized successful `thread/start`, `thread/read` or `thread/resume` can return a `read-only` `artifactDirectory` alongside result. It uses the first 24 hexadecimal characters of the native Thread ID's SHA-256 and remains stable across turns and resumes. Reading metadata only computes a suggested path. It does not create the directory, grant access, migrate existing files, or clean up artifacts.

```json
{
  "method": "thread/read",
  "expectedEpoch": "<current epoch>",
  "params": { "threadId": "<native Thread ID>", "includeTurns": false }
}
```

For temporary reports, previews, screenshots or logs, include the destination in the actual task. An explicit user destination takes precedence. Otherwise use the returned path, for example “Save the report as `<artifactDirectory>\report.md`, verify that it exists and return its absolute path.” `turn/start` and `turn/steer` pass input through. The native sandbox and approval policy still apply when creating or writing files. Project changes and files delivered with the repository belong under the task cwd. Relative paths start there, and project AGENTS.md can describe project conventions. `CODEX_HOME` serves native Codex's own configuration and history. [Windows artifact evidence](https://github.com/devcodex-labs/codex-bridge/blob/main/docs/evidence/R2-verification.md#windows-temporary-artifact-handoff) · [Codex local configuration](https://learn.chatgpt.com/docs/config-file/config-advanced)

## Choose a sandbox mode

| Mode | Use | Requirements |
| --- | --- | --- |
| `read-only` | Read scoped history, start a Thread or `read-only` Turn, verify the connection | Default. Native Codex applies task write restrictions. |
| `workspace-write` | Change code and run tests in authorized projects | Set `allowedRoots` explicitly. The instance shares this mode across projects, subject to native sandbox and approvals. |
| `danger-full-access` | Run from an authorized `cwd` with the local user's filesystem and network permissions | Set explicitly in the selected Bridge configuration and supply allowedRoots. Use only in the trusted private setup. |

For a write check, authorize just one project.

```json
{
  "allowedRoots": ["C:/path/to/project-a"],
  "sandbox": "workspace-write"
}
```

For full access, pass a working directory inside an authorized root or the root itself as the Thread’s `cwd`. Omit workspace-write options in this mode.

```json
{
  "allowedRoots": ["C:/path/to/project"],
  "sandbox": "danger-full-access"
}
```

## Trust boundary and safe diagnostics

One trusted local operator owns the Bridge and shared private connector. Thread and Turn IDs, cursors and approval handles route requests within that connection. `allowedRoots` checks that the resolved Thread working directory is a listed root or a descendant. Codex and Windows enforce task filesystem and network policy. The Bridge pins local policy on starts and resumes and rejects mismatching receipts. There is no per-Chat identity isolation. In the isolated Windows 0.169.1 `unelevated` probe, the controlled loopback endpoint was reachable at both network flag values. This observation does not establish external HTTPS, DNS, TCP or `elevated` backend enforcement. [Native Windows sandbox](https://learn.chatgpt.com/docs/windows/windows-sandbox)

Native history discovery uses currentAccountOnly plus exact cwd. Unadmitted IDs are checked by ID when supported, otherwise across at most ten pages of 100. Native defaults can omit archived or non-interactive history. `thread/loaded/list` intersects native loaded IDs with Bridge admissions. With an installed schema supporting account/updated.reason=workspaceRoutingReady, Bridge keeps its `epoch` only if internal account/read corroborates the ChatGPT authMode, matching planType and a nonempty userId matching any previously verified identity in the epoch. Token refresh is disabled and verification has a five-second budget. Other or unverifiable account updates invalidate old cursors, cached reads and approvals and let the owned App Server recover into a new epoch. Reconcile dispatched writes locally. Codex owns login, logout and account management.

Scoped public events and history omit approval details, patches, MCP inputs and outputs, and some command metadata. Command output and model text can still appear; secret filtering is best effort. Approval previews are scoped by epoch, Thread, Turn and request handle. Allow requires a separate local confirmation window in managed mode or the original terminal in foreground mode. Supported native Plan questions use the scoped receive and respond tools. Unknown experimental requests follow native fail-closed rules. [Question reply format](../architecture.md#answer-native-plan-questions)

Use the response state. `requestRejected` is a local rejection and `scopeRejected` denotes stale or unauthorized scope. `rpcBusy`, `nativeBusy` and `threadCapacity` denote limits. Verified scope can return category: "`nativeError`" and a safe numeric code. stage: "preflight" denotes a Thread lookup failure before dispatch. Unverified lookups share one response without a code that could disclose existence. An authorized `thread/list` keeps its native code and RPC ID on native failure; a successful empty list remains an empty result. `nativeResponseInvalid` and `bridgeError` denote unverifiable reads and unexpected Bridge exceptions. Poll pending results, reconcile unknown results, and follow the result's recovery hints for truncated reads. An approval marked forwarded was written to Codex; use native events or history to determine the outcome.

## Configure approvals, network access and new Thread models

| Field | Setting |
| --- | --- |
| `approvalPolicy` | `on-request` by default. An explicit never disables native prompts, so actions requiring approval may be refused. |
| `approvalsReviewer` | user by default. Codex `auto_review` requires `on-request` and can handle eligible requests. |
| `workspaceWrite` | Optional object for `workspace-write` only. Its `networkAccess` boolean defaults to `false`. Set it to `true` to request network access under native policy. |
| `defaultModel` | Optional for new Threads only. Use a model identifier from `model/list`. Codex chooses when omitted. |
| `defaultReasoningEffort` | Optional for new Threads only. Defaults to `high`. Use `supportedReasoningEfforts[].reasoningEffort` from `model/list` for the selected model when setting an explicit value. |

The following example uses automatic review and requests workspace network access. Replace the example directory. Native Codex configuration selects the provider and model when you omit `defaultModel`. Bridge defaults to `high` reasoning effort for new Threads. Set `defaultReasoningEffort` to override it.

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

Changing reasoning in ChatGPT leaves the device model, effort, Plan or Default mode and task binding intact. Use your latest explicit choice, then confirmed stage settings. Otherwise keep the existing Thread settings or use the device defaults for a new Thread. Changing a chat setting never requires resending a task.

Use `model/list` to select a model and a supported reasoning effort. Send `model` and `effort` with `turn/start`. They apply to the current Turn and become defaults for later Turns in the same Thread. `turn/steer` does not change them. Use `bridge/status.methods` to check for `collaborationMode/list` before selecting Plan. The local model preferences above still apply to new Threads. [Request example and mode behavior](../architecture.md#choose-a-model-reasoning-effort-and-mode)

## Handle approvals in ChatGPT

The card uses the host locale from MCP Apps initialization when available, otherwise the browser language. Non-Chinese locales use English. The language picker switches between English and Simplified Chinese without reloading the request or changing native content, form input or approval state.

1. With no outstanding work to preserve, stop the old instance and run `codex-bridge start` with the same configuration. Bridge keeps the configured sandbox and reviewer settings. `auto_review` can settle eligible requests. `approvalPolicy: "never"` disables browser approvals. The Windows and manual entry points reject the retired --web-approvals flag.
2. After deploying the update, refresh the private ChatGPT plugin. Verify `browserApprovals: true` in `bridge/status` and check that `codex_approval_card` and `codex_interaction_card` reference `ui://codex-bridge/approval-v4.html`. Verify that `codex_approval_read` is registered.
3. Start an authorized task that can produce a native approval. Call `codex_receive` for the pending request and open the card with its `epoch`, Thread ID and handle.
4. Review the preview and choose Approve once. Review the native details on the local Windows desktop. In managed mode, type the displayed challenge and click **Allow**. In foreground mode, type the confirmation in the Bridge console. Closing or cancelling the window, timing out or losing the local confirmation channel grants no approval. If the original request is still pending, you can request confirmation again.
5. If detail fails to load, check the connection and use the card's refresh action. Refresh only reads. Expired or handled requests disable decision buttons. An accepted, declined or cancelled reply was forwarded, which you can reconcile with native events or history.
6. If submission is unknown, refresh state or check native history in the conversation. The card disables another submission even if a later lookup still reports the request pending.

Bridge uses the installed non-experimental schemas for native requests, events and replies. The single MCP Apps card binds the parent window and origin after the 2026-01-26 handshake. An opaque origin still requires the parent and the "null" origin; replies use the browser-supported wildcard target. A Bridge restart or epoch change invalidates previous requests.

| Native request | Preview and response |
| --- | --- |
| item/commandExecution/requestApproval | Operation location, plus native host/protocol for a network request. Schema and policy gate one-time approval, decline or cancel. Network approval needs local networking permission. Extra permissions or unverifiable content have only available refusal options. |
| item/fileChange/requestApproval | Paths and change types from item/started.item.changes or item/fileChange/patchUpdated.changes for the same `epoch`, Thread, Turn and item. An explicitly empty diff can show an empty addition or deletion. Incomplete, oversized, redacted, finished or grantRoot patches can only be refused or cancelled. After a patch update, refresh and review again. Bridge rechecks immediately before writing the native reply. |
| item/permissions/requestApproval | Shows the permission request and Turn scope. Additional grants are disabled. Refusal writes {permissions:{},scope:"turn"} even though the native schema also defines session. |
| mcpServer/elicitation/request | Shows a supported non-sensitive form or the URL restriction. Replies use action. |

writeStdin is terminal-input approval and humanCommand is manual-command approval. In 0.169.1 writeStdin lacks verifiable complete input and terminalInteraction does not provide an approvalId to bind it. humanCommand needs the unnegotiated requiredHumanApproval capability. Both expose only native refusal options.

| Elicitation mode | Preview and response |
| --- | --- |
| form, openai/form, openaiForm | Supports a top-level object with strings, numbers, integers, booleans, and single- or multi-select enums. Optional fields the native schema allows to be null may be omitted, with nonempty constraints preserved. Accept returns {action:"accept",content:{...}}. Defaults are omitted. Empty forms use content:{} and still require local confirmation, including app access requests. Unsupported forms may be refused or cancelled. |
| url | Decline or cancel. Opening a URL cannot verify authorization and the card has no verified external handoff. |

The four reply classes preserve the original native JSON-RPC ID. The authenticated preview omits raw commands, diffs, permission profiles, URLs and form defaults. Use the local confirmation surface to verify the applicable native details. The same form and preview gates apply on both reply surfaces.

Native history cannot reliably associate an MCP tool item with a particular URL authorization. Public items contain only type, related IDs, status and timing. Progress exposes related IDs only. Arguments, results, progress bodies and raw native errors are omitted. If the schema has boolean mcpServerOpenaiFormElicitation and the required request and response, Bridge uses the legacy opt-in with experimentalApi:false. Elicitation refusal and cancellation return content:null.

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

The harmless H05 command produced no human approval request. Positive local TTY acceptance (H07) is deferred with H05. Independent remote approval in the card (R08-B) remains blocked. URL elicitation currently allows decline or cancel only. HTTPS authorization handoff is outside the current workflow. See the [current support matrix](../support-matrix.md).

## Apply and verify

1. Reconcile pending tasks and approvals first. Stop the old instance with its current configuration. Use `codex-bridge stop` for managed mode or press Ctrl+C in the original foreground terminal. Save the new configuration and run `codex-bridge start` again.
2. Check `allowedRoots` or the default workspace, then use `codex-bridge status` and `codex-bridge doctor` with the same configuration to check readiness and sandbox.
3. From ChatGPT, query `bridge/status` for ready: true and the new epoch. `tempArtifactsDir` shows the configured root or null, and `workspace-write` also reports workspaceWrite.networkAccess.
4. Use `thread/list` for the selected directory. An empty result means there are no matching visible records. To check an earlier task, verify its original device, binding and scoped history. To start the read-only check, first confirm the host permits `codex_call`. Run the [first task](#connect-codex-bridge-to-chatgpt) once and check its output, terminal state and exit code.

```json
{
  "method": "thread/list",
  "expectedEpoch": "<epoch from bridge/status>",
  "params": { "cwd": "C:/path/to/project-a", "limit": 10 }
}
```

## Upgrade and remove

See [npm upgrades](../../README.md#npm-upgrade), [candidate update](../../README.md#candidate-update) or the [historical 1.1.0 rollback](../../README.md#110-upgrade-and-rollback). Back up the configuration and keep the same user, data directory and Tunnel credentials. For 1.0.6 restore a compatible configuration without `threadReleaseThreshold`. [Windows host verification limits](../support-matrix.md#stable)

Before changing versions, record the working Bridge and Codex CLI versions. Finish or reconcile pending native operations and run `codex-bridge stop` with the current configuration. For foreground mode, press Ctrl+C in the original terminal. Upgrade with `npm install -g @devcodex/codex-bridge@latest`, then run `codex-bridge start` and `codex-bridge doctor` with the same configuration. Maintainers running from source can return to the recorded checkout and matching CLI. See the [deployment identity guidance](../architecture.md#build-identity-and-upgrades). A new Bridge epoch invalidates old cursors and approvals. Read native history before resuming work or deciding how to handle an unknown write.

Before uninstalling, keep the selected private `config.json` and artifacts you need outside the checkout. Stop the processes and remove the unneeded checkout and its dependency directory. Treat the launcher cache, saved credentials and default workspace under %LOCALAPPDATA%\CodexBridge separately so you can keep needed data. Installed Codex, its own configuration and history, and the upstream private connector have their own lifecycle.

## N07 external dependencies and health diagnostics

The Windows source checkout requires PowerShell 7.2+, Node.js 22.13+, npm and a usable installed Codex CLI. Remote access through a private ChatGPT connector also requires an authorized Secure MCP Tunnel. Chrome, Chrome DevTools MCP and Windows MCP are optional capabilities. Their diagnostic failures leave the core doctor's exit status unchanged.

`codex-bridge doctor` reports the pinned Tunnel cache digest, running process path evidence and local `/readyz` separately. The cache can be missing, matching, mismatched or unknown. Readiness requires the exact IPv4 loopback TCP listener to keep the same PID and process start time before and after the HTTP probe. Its executable path, pinned cache digest and process launch scope must all match. Ambiguous ownership or inaccessible evidence leaves readiness unknown. An HTTP 200 alone does not establish readiness. Use a separate read-only connector call to check remote reachability. If the cache or digest is wrong, verify the approved Runtime and arrange manual repair. The doctor performs no download, repair or restart.

The N03 Chrome checks still apply. Temporary npm `_npx` caches can disappear. If an entry goes missing, use a stable path from an approved pinned installation and preserve existing entries and the Dedicated profile. The Windows MCP check reads the native CLI inventory and recognizes local uv package metadata. Resolution of a bare command reflects the diagnostic process's PATH. Versions stay unknown for custom entries without matching evidence. Verify the user's installed tools and launch environment before specifying an absolute entry manually. Local version and cache metadata do not establish software provenance or confirm tool operation.

Configuration, entry resolution, startup, native discovery and actual operation are separate states. Preserve absent or disabled optional configuration and honor the user's selection when a tool is unavailable. N04 verified one native launch and model selection for a synthetic WinForms window. In-window operations and general routing are deferred. H06 remains deferred because the profile attached at fixed port 9222 was not established and native tools offer no endpoint override. See the [support matrix](../support-matrix.md).


## npm package and maintainer builds (Windows)

See [npm installation](../../README.md#install). The offline steps here are for maintainers verifying release artifacts.

After installing `@devcodex/codex-bridge`, invoke `codex-bridge --help` to see the command contract. The install and source checkout use the same parser. For a filename beginning with a dash, prefix the relative path with `.\`.

Pack a candidate from a source checkout by running `node scripts/prepare-package.mjs <new-staging-directory>` outside the checkout as the target. In the new staging directory, run `npm ci --omit=dev --ignore-scripts --no-audit --no-fund` against the pinned npm registry tarballs, then `npm pack --offline --ignore-scripts`. npm bundles the production dependencies from that clean staging tree. Verify the candidate with a fresh offline install. This copies the explicit package files, converts the source lock into a byte-identical npm-shrinkwrap.json with all resolved dependency versions, and emits a package-integrity.json with a format identifier, version, Git base commit label and SHA-256 for each allowlisted file. For a release, use the reviewed commit in a clean checkout. The file list and hashes are reproducible from the same staged bytes. They provide internal consistency checks, while package identity always reports source provenance as unverified in this candidate. npm provenance is independent of the local package identity check.

Installed start requires the lock-bound bundle and checks installed package names, versions and resolution within it. Missing, inconsistent or unverified dependency layouts stop launch and leave repair to npm. The checks cover manifest-listed package files and locked bundle names, versions and resolution paths, with known limits for file-level dependency tampering. A matching package reports `package-match`, `source: unverified` and `commit: null`. The manifest base is a label. External provenance is separate. Doctor distinguishes package-match from Git clean and compares the running and expected build and native identities and actual Tunnel readiness. The launcher uses the existing user-state paths and the pinned Tunnel Runtime cache/setup. When upgrading or uninstalling, arrange a manual stop for the relevant Bridge and Tunnel, then use npm's normal versioned update or uninstall. Preserve %LOCALAPPDATA%/CodexBridge, selected config and artifacts unless the user independently chooses to remove that data. No OS cleanup hooks are installed. R10 measured isolated offline Windows installation and shims, a separate read-only unpacked run with a synthetic loopback model, and isolated uninstall with synthetic data retained. Those checks do not establish a global run of the latest package or real upgrade from an older version. For the Ubuntu launcher and its requirements, see the [Ubuntu guide](ubuntu-workspace.md).

### Optional managed Dedicated Chrome on Windows

One Chrome and one persistent profile can serve independent MCP sessions. Choose Bridge ownership or the legacy scheduled task to keep Chrome open across Thread, MCP or App Server exits. The first browser tool starts Chrome. After closing Chrome or reconnecting the upstream MCP, call `list_pages` and use fresh page or element IDs. A sent operation may already have taken effect when cancelled. The adapter never replays it. The stdio limit is 8 MiB per encoded message, including Base64. For a smaller screenshot, capture a smaller area or choose a compressed format. Tabs, cookies and site storage are shared.

With managed `chrome_dedicated` already configured, normal `npm run start` supports tab correlation within a Turn. Call `new_page` with a fresh `isolatedContext`, then `take_snapshot` with that page's explicit `pageId`. If native events preserve the adapter metadata, `codex_receive` (`detail: "all"`) can show `created` or `sameTab` in `params.item.pageObservation` on `item/completed`. Only the latest creation in that Turn is tracked. Internal structured responses count toward the 8 MiB limit. Missing evidence means the association is unknown. A tab can change documents. These observations prove neither safety, exclusivity nor user authorization.

Only with explicit permission to share a public document, call `handoff_page` within 60 seconds of creation with the original `pageId`, a fresh UUID as `requestKey` and `publicDocument: true`. Wait for its result. Only public, static HTTP(S) pages in a fresh isolated context qualify. Exclude login, credentials, private data, query strings, redirects, scripts, embeds, images and forms. Keep the page visible and unscrolled. Only native disclosures and standalone checkboxes and radio buttons are supported. The relay changes local state without generic input, submission or navigation. Confirm the content is public independently. Page structure cannot establish the sensitivity of arbitrary text.

Handle any native approval personally. Use the original v2 progress card on first read, manual refresh or a visible 60-second refresh. Alternatively open `codex_page_card` with `pageRequest.scope` from that Thread’s `codex_receive`. Use one entry. Cancel before takeover or take control to see the real upper-left image (up to 720 × 540 CSS pixels), select visible controls, verify each updated image and return. Allow up to 150 seconds after binding for takeover, then 90 seconds and 12 actions, with an overall cap of 220 seconds from relay receipt. Upstream timeouts can be shorter. Closing a card leaves release to expiry at the latest. Verify the receipt and same-page snapshot before continuing. Never replay an uncertain action.

Direct Chrome DevTools MCP entries retain ordinary automation without `handoff_page`. Even a loopback `--browserUrl` cannot prove Bridge ownership, the dedicated profile or shared tab locking. Overriding just the Bridge child process cannot supply these proofs or constrain other direct clients. The managed relay rejects executables in `_npx` and `npm-cache`.

Preserve the original settings and confirm migration before following the managed registration below with this version of the relay. Same-path managed upgrades need no task re-registration. After all related sessions finish, run `npm run restart` independently using the original configuration, refresh the connector and check for `handoff_page` in a new task. Normal startup does not edit Codex settings. An allowlist needs `new_page`, `handoff_page` and `take_snapshot`. If the native timeout is too short, the operator can set `tool_timeout_sec = 300` under the existing `[mcp_servers.chrome_dedicated]`, retaining approval policy.

Acquire the tab reservation while the creation proof is valid. Bridge allows 55 seconds from native `item/started` for binding, potentially including approval. The relay allows 18 seconds from `tools/call` for the channel and reservation. These clocks run independently and cannot be added. Successful binding replaces both timers with the takeover wait above. Stop if either initial deadline expires. Refreshing the card cannot renew permission.

For verification use a known public static guide (direct URL without a fragment, external stylesheet or animation) with two disclosure headings and a standalone checkbox near the top left. Expand the second section, check the option and return. Have the task call `take_snapshot` on the original `pageId` to verify the text and checked state. Limit the document to 32 candidate controls and each encoded PNG to 128 KiB. Stop if conditions fail. Do not retry on another page.

Stop on missing live events, Windows process proof, document or capability. Authority is limited to this card holder on a trusted single-operator connector. Chat and personal identity are unverified. Frames and single-use tickets travel in component metadata only. Host isolation and retention remain unverified.

The in-process `pauseManagedPage` call covers one newly created tab in its own isolated context, once within 60 seconds of creation. All relays must share a protected registration directory and run the updated code. A `pageId` can differ across connections. The relay checks the Chrome tab, context and document generation and coordinates in-flight calls via short-lived `.managed-tab.*` files. Conflicts fail without queuing or replay. During a pause, `list_pages` shows only verified pages in other contexts. You can explicitly select, read and interact with them, or open a tab with `background: true` in the default or a fresh context. Ambiguous targets, foreground activation and uncertain cross-page effects are blocked. Release, disconnect or expiry ends the pause. A replacement document invalidates the original proof. This internal interface is unavailable to the model, grants no human control and cannot constrain external CDP clients.

#### Bridge ownership without a Chrome scheduled task

Use one interactive Windows Bridge with the default user data root. The Bridge process starts the owner on demand outside the replaceable App Server. Its Windows Job bounds the lifetime. Save work before stopping Bridge. A full stop or restart closes this managed browser and can lose unsaved tabs. Browser data stays on disk. No change to Bridge login startup is required. A direct client or another owner can bypass the relay. Close the old dedicated window and exit its clients first. Do not run the old launcher alongside the owner.

Use an approved, stable, self-contained Chrome DevTools MCP 1.14.0 package. No global install or download is required. If you only have an already approved cached package, manually copy the complete package directory without links to a new private `$dir\node_modules\chrome-devtools-mcp` after protecting the new directory below. Never execute the cache or a test copy directly. Registration checks the manifest, bin, permissions and complete distribution digest. A changed, incomplete or publicly writable copy fails. A matching digest does not establish publisher provenance.

From the source root in PowerShell, choose an unused loopback port. Set `$package` before running the example. Use `profile` only to adopt the exact existing Dedicated directory shown. Omit it for a new private profile. Personal profiles, redirects, conflicting owners and unsafe permissions are refused. Only if you accept that local Codex sandbox users can already read this profile, add `allowSandboxRead = $true` alongside `profile` for inherited read/execute access by the local `CodexSandboxUsers` group. This never grants access or changes existing ACLs. An isolated handoff context does not inherit ordinary sign-in state.

```powershell
$dir = Join-Path $env:LOCALAPPDATA 'CodexBridge\managed-chrome\worker'
New-Item -ItemType Directory -Path $dir -ErrorAction Stop | Out-Null
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
icacls.exe $dir /inheritance:r /grant:r ('*'+$sid+':(OI)(CI)F') '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'
if ($LASTEXITCODE) { throw 'Unable to protect the new worker directory' }
$config = Join-Path $dir 'managed-chrome.json'
$dedicated = Join-Path $env:LOCALAPPDATA 'CodexChromeMCP\profiles\dedicated'
$package = '<approved stable node_modules\chrome-devtools-mcp directory>'
$bin = Join-Path $package 'out\Default\gen\src\bin\chrome-devtools-mcp.js'
[IO.File]::WriteAllText($config, (@{
    owner = 'bridge'
    chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
    port = 19222
    mcp = $bin
    profile = $dedicated
} | ConvertTo-Json))
npm run chrome-dedicated -- register --config $config
if ($LASTEXITCODE) { throw 'Registration refused' }
npm run chrome-dedicated -- status --config $config
$cli = (Resolve-Path .\scripts\cli.mjs).Path
'args = ' + (ConvertTo-Json -Compress -InputObject @($cli,'chrome-dedicated','mcp','--config',$config))
```

Save the old registration locally. In the effective Codex configuration, keep the existing absolute Node command and `[mcp_servers.chrome_dedicated]` settings. Replace only its direct attachment `args` with the printed line. Preserve policy and timeouts. For an installed CLI, use the absolute installed `scripts/cli.mjs` and replace `npm run chrome-dedicated --` with `codex-bridge chrome-dedicated`. Nothing edits Codex settings automatically. Start normally with `npm run start` after the old Bridge is stopped. Use new MCP sessions. A running Bridge must reload after initial setup.

After App Server replacement, call `list_pages` and match the prior `tabRef` from `new_page` or `list_pages` to a fresh `pageId`. Recheck the document read-only. Never guess by URL or reuse old elements, tickets or approvals. Missing, ambiguous or filtered evidence, including inventories above 64 pages, cannot establish continuity. A tab reference does not authorize handoff.

To roll back after saving work, stop the owning Bridge at a safe time, run `npm run chrome-dedicated -- unregister --config $config`, restore the saved args and use the original launcher. Registration preserves the profile and records. Re-register the unchanged definition to re-enable it.

#### Legacy scheduled ownership (three-field configuration)

Use a new private directory, a dedicated unused loopback port, and an approved installed Chrome DevTools MCP 1.14.0 outside a transient npm cache. Preserve the original Dedicated entry and profile before deciding to switch. Each new profile starts with empty site data and requires its own sign-in. The directory and task authorize only the current Windows user, SYSTEM and Administrators. The local CDP port assumes a trusted local environment.

```powershell
$dir = Join-Path $env:LOCALAPPDATA 'CodexBridge\managed-chrome\dedicated'
New-Item -ItemType Directory -Path $dir -ErrorAction Stop | Out-Null
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
icacls.exe $dir /inheritance:r /grant:r ('*'+$sid+':(OI)(CI)F') '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'
if ($LASTEXITCODE) { throw 'Unable to protect the Dedicated directory' }
$config = Join-Path $dir 'managed-chrome.json'
[IO.File]::WriteAllText($config, (@{
    chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
    mcp = '<absolute installed chrome-devtools-mcp bin from its manifest>'
    port = 19222
} | ConvertTo-Json))
codex-bridge chrome-dedicated register --config $config
codex-bridge chrome-dedicated status --config $config
# Preview only. Apply after explicitly choosing to add or replace the existing entry.
# codex mcp add chrome_dedicated -- <absolute-node.exe> <absolute-Bridge-scripts\cli.mjs> chrome-dedicated mcp --config $config
```

Registration and Doctor do not launch Chrome. To roll back, restore the prior Codex entry, close the managed Chrome window and run `codex-bridge chrome-dedicated unregister --config $config`. Unregister verifies and removes the task and keeps the dedicated profile. A verified idle task can be removed after the Chrome or upstream MCP installation is missing. It refuses while Chrome or its owner is active. Before uninstalling or moving the npm installation, close Chrome and unregister from the old installation. Re-register from the new path if needed. npm uninstall does not remove a Windows task or profile. Same-path upgrades retain registration. External attachment, Headless, customized and disabled entries keep their existing behavior.
