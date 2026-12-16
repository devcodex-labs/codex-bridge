# Codex Bridge

[简体中文](README.zh-CN.md) · [Windows guide](docs/en/windows-workspace.md) · [Ubuntu guide](docs/en/ubuntu-workspace.md) · [Support matrix](docs/support-matrix.md) · [macOS candidate guide](docs/en/macos-workspace.md)

Codex Bridge is an open-source AI task collaboration tool for developers. **Use Codex on your own device from ChatGPT.** Name a repository, follow progress, handle approvals and check the actual diff and test results in the same conversation.

**Start with a read-only task.** [Install](#install) on Windows or Ubuntu, then [connect and check the output](#quick-start). You need Node.js 22.13+, npm, local Codex login, Tunnel access and ChatGPT workspace permission. Windows also needs PowerShell 7.2+.

[Version 1.2.0](docs/support-matrix.md#stable) adds restart checks, global CLI updates, task handoff summaries, optional overall progress and a one-time report request on eligible v2 cards. Check the running build and [platform and host limitations](docs/support-matrix.md#candidate) before use. The macOS launcher is a preview.

[Install](#install) · [First connection](#quick-start) · [Example](#example-from-design-to-review) · [Support](#support-and-documentation) · [npm](https://www.npmjs.com/package/@devcodex/codex-bridge) · [Releases](https://github.com/devcodex-labs/codex-bridge/releases) · [MIT](LICENSE)

## Why Codex Bridge?

1. **Combine analysis and execution.** Discuss requirements, compare designs and weigh risks in ChatGPT, then use local Codex to inspect code, make changes and run tests. Either can help with planning. Choose the division of work that fits the task.
2. **Check the implementation independently.** Ask the host to check the agreed requirements, actual source changes and test evidence directly where authorized. Codex can bring back original evidence and help challenge the analysis. The host makes its own judgment, states any evidence gaps and adds separate verification as the risk warrants.
3. **Turn project context into a task.** Use the conversation history, memory, project information, preferences and decisions actually available to ChatGPT. Confirm key constraints before dispatch. Codex may have its own memory. Bridge neither retrieves ChatGPT memory nor synchronizes all conversations.
4. **Separate development, review and verification.** The host can assign different roles to different native sessions. If work runs in parallel, the host or user coordinates it and isolates workspaces where needed. Bridge relays requests and results.
5. **Decide with evidence from the machine.** Read the current repository, uncommitted diff, dependencies, environment, command output, test results and native task state where available. Ask for direct readback when a summary is insufficient. Evidence can be partial.
6. **Keep the work connected.** Resume a native session to follow up on a fix or run another check, with less copy and paste. You decide when to authorize, pause or continue. Updates depend on supported refresh and resume behavior in the current client and session.

### When to use it

Bridge is useful for maintainers, technical leads and solo developers who discuss a project in ChatGPT over time and need local implementation with review. For a one-off edit, direct Codex may be enough. If you only need remote access to Codex, consider its native remote experience first. Bridge is unsuitable if you lack private Tunnel access, cannot share task outputs with the host, or need isolation between multiple users.

## What you can do

- **Work in an existing repository.** Have local Codex inspect code, implement a change or run tests under its native permissions. Read back actual task state, command output and test evidence when available.
- **Follow and resume native work.** Start or resume Codex threads and turns, and choose models, reasoning effort and collaboration modes supported by your local Codex. Answer supported native Plan questions in ChatGPT. The progress card can refresh task state and display native duration when available. Refresh behavior varies by host and client.
- **Organize development and review.** The host or user can choose separate Codex sessions when the task calls for them. Bridge relays scoped requests and results.
- **Follow work while the local service runs.** Check status and logs or enable startup at sign-in. Native approvals can require a separate local confirmation. A running service cannot guarantee a reply after you close or hide a card.

## How it fits with other Codex tools

| If you use… | Where Bridge fits |
| --- | --- |
| Codex CLI, app or IDE integration | These are direct Codex interfaces. Bridge lets you use your local Codex while continuing a conversation in ChatGPT. |
| Native Codex remote access or cloud execution | Use native remote access for the Codex experience across devices and cloud execution for work in a hosted environment. Bridge routes tasks from ChatGPT to a Codex App Server on your own machine through an authorized private connection. |
| SSH or remote desktop | These provide general shell or desktop access. Bridge exposes scoped Codex operations for tasks, sessions and evidence. |
| File or command MCP servers | These expose individual file or command tools. Bridge works with native Codex threads, turns, requests and task state. |
| Codex MCP, SDK or App Server | These are native integration surfaces for building clients and automations. Bridge uses App Server to connect a private MCP host to local Codex. |

## How it works

Choose a repository and a stopping point in the conversation. For example, “Use the Windows connection. Inspect the parser in the authorized repository, explain the failing case and stop before editing.” After you authorize a change, ask for the diff, the test command, its exit code and the number of tests that ran.

```mermaid
flowchart TD
    User["Developer chooses repository, scope and stop"] --> Host["ChatGPT coordinates the task"]
    Host -->|Authorized request| Bridge["Codex Bridge checks device and scope"]
    Bridge --> Dev["Codex implements and tests on the device"]
    Bridge --> Check["Optional independent review in a separate Thread"]
    Dev --> Evidence["Diff, command results and test evidence"]
    Check --> Evidence
    Evidence -->|Scoped read through Bridge| Host
    Host -->|Progress, approvals and results| User
```

**Which settings apply?** Stay in the same conversation. Changing the reasoning level in ChatGPT affects the host. The device keeps its Codex model, effort, Plan or Default mode and task binding. A setting change does not resend a task.

| Where you work | What it controls |
| --- | --- |
| ChatGPT web | The conversation, tool access and presentation of cards. A cloud browser runs outside your device. Check its sign-in state separately. |
| Desktop client or standalone Codex CLI | An embedded browser belongs to the client that provides it. A standalone CLI uses its own available tools. Check each surface separately. |
| Your device | Codex works under the local sandbox and approvals. An extension in your everyday Chrome needs separate installation and permission. Connecting Bridge grants no access to those tabs. |

```mermaid
flowchart TD
    subgraph Hosted["ChatGPT workspace and OpenAI services"]
        Chat["ChatGPT and private MCP connector"] <--> Tunnel["Secure MCP Tunnel"]
        Chat -.-> Cloud["Optional host browser"]
    end
    subgraph Local["Your device"]
        Runtime["Tunnel Runtime"] <-->|Loopback MCP| MCP["Codex Bridge"]
        MCP <-->|JSON-RPC over stdio| App["Codex App Server"]
        App <--> Tools["Native tools and repository"]
        App -.-> Chrome["Optional dedicated or headless Chrome"]
    end
    Tunnel <--> Runtime
```

Bridge provides no agent loop, execution engine, remote desktop or separate filesystem sandbox. Its `allowedRoots` rule checks the requested working directory. The native sandbox and approvals govern what Codex can do. Setup requires an eligible workspace and Platform organization, permission to use private custom MCP plugins, and an authorized Secure MCP Tunnel. See the [first connection guide](docs/en/windows-workspace.md#first-connection).

### Example: from design to review

> Use our agreed architecture constraints and identify any that need confirmation. Compare the approaches yourself using the authorized sources. Ask local Codex for scoped original evidence or a technical challenge where useful. Once I choose an approach, have Codex implement and test it. Review the actual diff and test results yourself. Add a separate check only if the risk or evidence warrants it. Report the commands, outcomes and open questions. Wait for my authorization to commit or publish.

### Before you connect

- **Access and cost.** Bridge is free under MIT. ChatGPT, Codex and upstream services have their own access and usage terms. Check the [first connection guide](docs/en/windows-workspace.md#first-connection) for workspace and Platform permissions, the authorized Tunnel, the private plugin and the restricted Runtime API Key.
- **Local availability.** Keep the computer online and Bridge and the Tunnel Runtime running. Both platforms require Node.js, npm and a signed-in local Codex CLI. Windows also requires PowerShell 7.2 or later. Be available for independent local confirmation when a native approval requires it.
- **Data and permissions.** Code runs locally, but selected requests, source snippets, command output and test results can reach the host over the private connection. Use one trusted operator, limit authorized projects, omit secrets and review output before sharing it further. Bridge listens on loopback and uses Windows DPAPI or private Ubuntu files to protect saved secrets. Start with least privilege. With no configuration file and no explicit path the built-in policy is read-only. Review the advanced template before using its full-access setting.

## Requirements

- Node.js 22.13 or later with npm for the core. The Windows launcher uses PowerShell 7.2 or later and has been tested on Windows 11.
- A signed-in native Codex CLI. On Ubuntu and WSL, Bridge can offer to install it during interactive setup. [Ubuntu setup](docs/en/ubuntu-workspace.md#requirements)
- For ChatGPT access, an authorized Secure MCP Tunnel and permission to add and use a private custom MCP server in the target workspace.

## Install

Install the [npm package](https://www.npmjs.com/package/@devcodex/codex-bridge) in PowerShell or an Ubuntu terminal.

```powershell
npm install -g @devcodex/codex-bridge
codex-bridge --version
```

**From source.** In the Git checkout, run `npm ci` first. For the start step use `npm run start`. See the [command table](#commands) for alternatives and option forwarding.

The launcher downloads a pinned OpenAI Tunnel Runtime. Windows and Ubuntu use the same commands and package. See the [Ubuntu guide](docs/en/ubuntu-workspace.md) for systemd and native Codex requirements.

## Quick start

Use the installed `codex-bridge` CLI for the following steps. For the first check, skip `config edit`. In 1.1.2 it can create a full-access template. If a configuration exists, verify read-only access before continuing.

1. **Check organization and workspace access.** Identify the OpenAI Platform organization that owns or manages the Tunnel and the ChatGPT workspace that will use it. Creating or editing the Tunnel requires **Tunnels Read + Manage**. Running the Runtime or selecting the Tunnel in ChatGPT requires **Tunnels Read + Use**. Ask a Platform owner or RBAC administrator for the required grants. The ChatGPT workspace separately controls whether you can add and use private custom MCP servers. Availability depends on the account, permissions and workspace security settings.
2. **Get the Tunnel ID.** In [Platform Tunnels](https://platform.openai.com/settings/organization/tunnels), create or reuse an authorized Tunnel. Make sure it is associated with the correct Platform organization and target ChatGPT workspace, then copy its `tunnel_id`.
3. **Create a restricted Runtime API Key.** In that organization's [API keys](https://platform.openai.com/settings/organization/api-keys), create a **Restricted** key with only **Tunnels Read + Use**. The identity behind the key also needs these permissions on the target Tunnel. Do not use an Admin API Key, **Manage** or **All** permissions. This is the Runtime's `CONTROL_PLANE_API_KEY` for authenticating to OpenAI, separate from model API access. Bridge generates and manages a separate local `CODEX_BRIDGE_TOKEN` and protects saved secrets with Windows DPAPI or private Ubuntu files. Enter the Runtime key only at the local interactive prompt. Keep both secrets out of ChatGPT, plugin fields, command lines, screenshots and logs.
4. **Check the configuration before starting.** Review the sandbox and `allowedRoots` in the default `config.json` if it exists. The Bridge data directory is `%LOCALAPPDATA%\CodexBridge` on Windows and `~/.local/share/CodexBridge` on Ubuntu. Without a config file or `--config`, Bridge uses its built-in `read-only` policy and a `workspace/` under that directory.
5. **Start locally.** Run `codex-bridge start`. If no credentials are saved, confirm that the Tunnel is dedicated or that all its other Runtime processes have stopped. At the confirmation prompt type lowercase `yes`, then enter the Tunnel ID and the Runtime Key, which is masked with `*`. Bridge verifies the Tunnel, cleans up validation resources, saves the credentials and continues into startup. `codex-bridge configure` explicitly sets or replaces credentials for a stopped instance and then starts it. Use `codex-bridge status` and `codex-bridge doctor` for local checks.
6. **Add and verify the private plugin.** Follow [Connect Codex Bridge to ChatGPT](#connect-codex-bridge-to-chatgpt) below.
7. **Verify one read-only task.** First use `codex_query` to check that `bridge/status` returns `ready: true` for the intended device. Starting a Turn also needs host permission to use `codex_call`, even for a command that only prints text. Ask ChatGPT to run only `Write-Output 'BRIDGE-HELLO'` on Windows or `printf '%s\n' BRIDGE-HELLO` on Ubuntu in an allowed directory. Verify the actual output `BRIDGE-HELLO`, command exit code 0 and native `completed` status for the same Turn. If any evidence is missing, check that Turn and pending requests without resending it.

### Connect Codex Bridge to ChatGPT

In ChatGPT on the web, switch to the target workspace and open [Plugins](https://chatgpt.com/plugins). The steps below use the Plugins interface. If you see **Apps** or different controls, check the help for that workspace.

1. With Bridge running, choose **+** → **Add custom MCP server**. Example name **Codex Bridge (private)**. Example description **Use local Codex in authorized project directories**.
2. Set **Connection** to **Tunnel**. Select your authorized Secure MCP Tunnel, or enter its actual `tunnel_id` in that field (`tunnel_<your-id>` is a placeholder). Set authentication to **No authentication**. The Runtime adds `X-Codex-Bridge-Token` for discovery and calls, and the local Bridge validates it.
3. Read and accept the risk warning if you agree, then select **Create as a plugin**. Review the tools and enable the plugin as required by the workspace. In a new conversation, select it or `@mention` it where supported. Ask ChatGPT to call `codex_query` with `{"method":"bridge/status"}`. Expect `ready: true`. A successful local `codex-bridge doctor` does not verify the ChatGPT connection.

Enter the Runtime Key only in the local Bridge `start` or `configure` flow. Keep it out of ChatGPT, chat and screenshots. Use the Tunnel field in ChatGPT and keep the Bridge listener on loopback. Do not enter its localhost URL or open a public port.

**If you can read status but cannot start a task**, check whether the selected plugin exposes `codex_call` and the host permits its use. Account access, workspace policy and the client all matter. A plan name alone cannot tell you which tools work. Ask the workspace administrator about the missing permission. Keep the local sandbox and approval settings in place.

[Complete connection and troubleshooting guide](docs/en/windows-workspace.md#first-connection) · [OpenAI Help on custom MCP servers](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

**If setup fails:** For missing settings or permission errors, check with your Platform or workspace admin. If the Tunnel is missing in ChatGPT, check the workspace association and your **Read + Use** access. For a Runtime HTTP 403, check the restricted key and its identity's access to that Tunnel. For connection failures, check outbound HTTPS to `api.openai.com:443`, the running instance, the consistent `--config` path, and the plugin's Tunnel and authentication settings. This project has tested an existing private connection. A fresh binding remains unverified. See the [detailed Windows setup and troubleshooting guide](docs/en/windows-workspace.md#first-connection).

### Use multiple devices

Create a separate Secure MCP Tunnel and private ChatGPT connector for each device. Give each connector a recognizable name, such as **Bridge on Windows** or **Bridge on Ubuntu**. Run one Bridge Runtime per Tunnel. Using the same Tunnel on different devices can send successive requests to different Bridge instances.

In a conversation that can access the device connectors, ask ChatGPT to pick the device for a task. The host can automatically use the only matching device or the only device with a verified directory from that project's history. If several devices still qualify, the host can show their names and directories and ask which to use. An existing task stays on its original device and Thread. If that device is offline, resume there once it is available.

If a conversation can access only one connector, select the intended connector in ChatGPT. The routing tools use the connectors the host can call. [Multi-device dispatch](docs/architecture.md#multi-device-dispatch)

## Use it from ChatGPT

You choose the workflow, complexity, roles, device model and reasoning effort, order, review rounds, parallel or sequential work and where to stop. For example, “Follow the project checklist. Review this small change twice and stop before editing.” The host follows your instructions even without a workflow tool. Only when a decision remains open should it offer choices in the host UI or text. Choose direct handling, a plan and review, implementation and verification, or a custom process. This choice alone grants no permission to write or commit. A status query starts no work. [Plan and implementation review](docs/architecture.md#plan-and-implementation-review)

Ordinary queries and verified synchronous results use text. For longer work that needs tracking, the host checks the original Turn and pending requests after native acceptance. Asking for a brief update now and a report on completion requests asynchronous tracking even for one command. You need not ask for a card. The host gives a brief verified status first and calls the necessary progress card tools last. Inline cards appear above the generated reply. Use the same project and task key when following up. [Progress and task routing](docs/architecture.md#read-only-chat-progress)

For a verified running Turn that needs tracking, the host should reuse a working card or open one under the usual rules. If the card or notification is unverified, the visible reply should include a read-only fallback from the start, such as “If the card is missing, reply ‘Check this Turn only’.” Name the task if several are running. If the card is unavailable, use a refresh button for that Turn where supported, or the same text fallback. Refresh is read-only even when no decision is pending. It never authorizes continuation.

**Automatic result requests (1.2.0).** For eligible new asynchronous work, the host requests automatic reporting unless you opt out. Tracked tasks need a verified link to the accepted Turn. A request or candidate reference alone cannot confirm registration. Only after verified registration can the card attempt one request when a scheduled check confirms native completion, even if a command failed. Failed or interrupted Turns stay manual.

**What has been checked.** In an existing Windows connection, ChatGPT on the web could read earlier history after a restart, resume the original Thread and display a progress card for a new Turn. After reconnecting, check the current device and epoch and retrieve the original history before resuming. An old card does not control a new Turn. This check did not cover a fresh plugin setup, unattended reporting or taking over from a phone.

A card’s report request may appear as a user message and grants no permission for further work. Host receipt alone cannot confirm an answer or acceptance. Look for a new assistant reply with verified results in the same chat. If registration was unavailable or the card was hidden, closed or unable to send, use **Report in chat** or ask for a read-only check of the original Turn. Check [client requirements and limits](docs/architecture.md#automatic-result-requests) on your host. A card can request one read-only report. Delivery and the assistant’s reply are separate steps.

For multi-step work, include this in the first instruction to Codex: “List this turn’s steps with `update_plan` at the start. Update them on each transition, change and finish. If unavailable, send a separate [executor report](docs/architecture.md#turn-steps) at each update.” Single steps need no checklist. This works without switching to Plan mode.

The default card puts requests and warnings first, then the steps for one turn. **Executor report** identifies self-reported steps. Without a list, check the observed activity. Expand **Execution details and verification evidence** for command results. When the card recognizes machine-formatted text such as raw JSON or logs, it shows **Technical content omitted** and preserves the step and its status. Step counts measure steps only. Verify acceptance, commits and releases separately.

For a saved task, ask the host to verify the task and include [overall progress](docs/architecture.md#overall-progress) when opening the card. **Current task** opens first. If a matching host report is available, switch to **Overall progress** to see reported stages, outstanding work and evidence by session. Switching views only changes the display. The status and actions still belong to the original turn. Check acceptance separately. Let only one session advance the task. Other sessions can review evidence. Bridge does not automatically claim steps across sessions.

Opening or reopening a card shows a historical snapshot. The first visible check reads the original Turn, even for a completed snapshot. Until verified, use **Refresh Progress** or ask in chat for a read-only check. Actions such as interrupt require verified activity. The card labels successful checks as initial, automatic or manual. Visible cards on supported hosts check every 60 seconds until the Turn ends. The bottom **Report in chat** button asks a host with card text-message support for a concise text or table report in the user's language. For updates and final reports, the host should summarize verified status, progress, evidence, blockers, risks and next actions, keeping acceptance separate. Request diagnostics explicitly for limited, authorized, redacted details. The client may show the request with its scope and separate tool traces. The request uses the same scope and authorizes zero new cards, Turns or writes. Fixture, SDK and iframe evidence covers the local paths. Live report rendering and Android automatic delivery still need host verification. [Support matrix](docs/support-matrix.md)

If the current state becomes unknown, the card labels the last verified terminal evidence as history. It hides conflicting durations, including historical values. If terminal states disagree, it also hides the disputed outcome. Ask the host to check the original Turn. When more events are available, the host can continue reading within that scope. If a terminal result was observed but cannot be confirmed, the card stops on expiry and requires a history check.

**After an interruption**, a command that already started may still be running. Before retrying or continuing, check the command result, file changes and other side effects. Continuing requires authorization and confirmation that the original Thread is idle.

Describe the task in natural language. The host proceeds within your existing authorization and uses its supported UI or text for real decisions. Verified blocking approvals, questions and forms take priority and retain their native confirmation requirements. A card can send a scoped intent to supplement or interrupt work, or to inspect a request or result. The host checks the current scope and authorization before acting, and reports native receipts separately from clicks. Closing the card leaves the task running. Actual card order, reuse, message delivery and native interaction rendering still need verification on the target host. [Support matrix](docs/support-matrix.md)

- **Review a change:** “Look at the uncommitted diff in my project. Flag correctness risks and suggest tests. Leave the files unchanged.”
- **Develop and test:** “Fix the failing test in my authorized project, then run the relevant test suite and summarize the results.” This requires a writable sandbox.
- **Compare stages** — “For this task, report elapsed time, overlapping work, review rounds and verified input sizes. Mark gaps unknown. Read only.” [Timing example](docs/architecture.md#measuring-work)
- **Follow up on work:** “Check the progress of the existing task and show its elapsed time. Continue using the same Codex session.” The progress card can refresh while work runs and show the native duration when available.
- **Pick up a saved task** — “List unfinished tasks for the demo project on its original device. Let me choose, then check the evidence for the selected task. Stop before editing.” When [task handoffs](docs/architecture.md#task-handoffs) are available, the host can use `codex_handoff_read` and, with permission, `codex_handoff_save`. Ordinary questions create no record. A summary grants no permission to continue. If saving fails or is uncertain, the host should say so, offer a short private handoff and check the original receipts before acting. Never replay an uncertain write.
- **Plan before editing:** “Use Plan mode to propose a migration. Ask me which compatibility path to keep before proceeding.” If native Codex presents a question, choose or provide your answer in ChatGPT.

On builds that advertise [collaboration rules](docs/architecture.md#collaboration-rules), the host can read them through `codex_query` with `bridge/collaboration_rules`. The host checks who owns the issue, uses applicable contracts and continues authorized steps up to your stopping point. When you first need to decide or resolve a blocker, supported hosts should offer a working action button or a choice. One click submits that action. For alternatives, submit one choice. For independent options, submit only those you want. Other clients can use short text choices. Each choice applies only to the original task or proposal and its applicable version. An old deferral cannot pause a new topic. Refresh only reads the original task. Rule discovery does not establish host compliance, automatic continuation or enforcement of your project contract.

For bug fixes, routine development and focused rechecks, the host recommends `high` where supported. For high-risk or architectural deep reviews, it recommends `xhigh` when available. Your choices and confirmed settings take priority. Related fixes can share a test run. A simple fix needs no extra review round unless your process requires one.

You can choose the target device’s Codex model and reasoning effort for a stage. For example, “Use `xhigh` for this review if supported. Restore the previous settings on the next authorized turn.” Confirming a choice grants no permission to implement and leaves ChatGPT and device configuration unchanged. [Stage choices and recovery](docs/architecture.md#choose-a-model-reasoning-effort-and-mode)

When you request approval from the card, managed mode opens a confirmation window on your local Windows desktop. Review the action, type the displayed challenge and choose **Allow**. Closing the window, cancelling or timing out grants no approval. Foreground mode uses the local console. Codex automatic review may handle eligible requests if configured. If a request remains pending, check its original scope and local prompt. Decline or cancel if you cannot confirm it safely.

### Use Chrome DevTools MCP for browser tasks

For a browser task on your device, register Chrome DevTools MCP on the same machine or container, under the same OS account and `CODEX_HOME` as the Codex CLI that Bridge uses. Codex selects and calls the browser tools. Choose `chrome_dedicated` for a visible, separate profile and `chrome_headless` for an explicitly requested isolated session without human interaction. Pause for the user to sign in on an authorized visible surface. Never paste credentials into chat.

1. Run `codex mcp list --json` in that environment. If the browser entry is already present, review and reuse it. `codex mcp add` replaces an entry with the same name.
2. On Ubuntu, register `chrome_headless` for an isolated task with no manual interaction. Run this from a terminal with the browser, Node.js and the same `codex` executable on `PATH`. For Windows and a visible browser with a dedicated profile, see the [Chrome MCP setup guide](docs/en/windows-workspace.md#optional-chrome-mcp).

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

## Configure a project

**Check your version first.** The released 1.1.2 launcher writes the advanced template when the selected file is missing, even if you exit the editor without saving. For read-only defaults, leave the default file absent or create a new file containing only `{}` before editing. Never overwrite an existing configuration.

Without an explicit path the editor opens the platform default `config.json`. Windows uses Notepad. Ubuntu and the macOS candidate use `VISUAL`, `EDITOR` or an available terminal editor.

```powershell
codex-bridge config edit
```

In 1.2.0, `config edit` creates `{}` only for a missing file. This keeps `read-only`, the platform workspace and `high` effort for new Threads. It sets no model or approval preferences. Existing files open unchanged, even with invalid JSON. The optional [advanced example](config.example.json) enables `danger-full-access` and automatic review of eligible requests. Check its paths, permissions and model before copying it. If JSON is invalid or an explicit path is missing, repair the file or path and run doctor with that selection before starting.

- To choose other workspaces, set `allowedRoots` to existing absolute directories. A Thread can use a listed root or a directory whose resolved path is inside it. The native sandbox sets filesystem and network permissions.
- Choose `read-only` for inspection, `workspace-write` for edits under native workspace rules, or `danger-full-access` only when you intend to grant the local user's file and network access.
- New sessions default to `high` reasoning effort. Set `xhigh` explicitly only where native Codex supports it.

When the editor returns, verify the file. Bridge cannot confirm a save and does not reload or restart automatically. To apply changes, including a new port, restart the same instance after reconciling active tasks and pending approvals. Changing the configuration path selects a different instance. Before switching, stop the old one with its original configuration.

For a separate config, use the same `--config` path throughout. Relative paths are resolved from the calling directory. Open and review the selected file first.

```powershell
codex-bridge config edit --config .\bridge-config.json
```

Save the reviewed config, then start Bridge. Run doctor in a second PowerShell from the same directory.

```powershell
codex-bridge start --config .\bridge-config.json
codex-bridge doctor --config .\bridge-config.json
```

On first start, enter the credentials when prompted. Run `codex-bridge doctor` with the same `--config` and check the sandbox. Select the project path from your configured `allowedRoots`. In Ubuntu shells, use the equivalent path syntax, for example `codex-bridge status --config ./bridge-config.json`.

Run `codex-bridge configure` to set or replace Tunnel credentials and start Bridge. If the instance is running, check tasks and approvals and stop it first. Pass the same `--config` path when using an explicit file. Configure cleans up the temporary validation endpoint and Runtime before saving and starting. See [Windows configuration](docs/en/windows-workspace.md#choose-working-directories).

For example, to replace credentials for the explicit config:

```powershell
codex-bridge configure --config .\bridge-config.json
```

## Stop, upgrade or uninstall

Local readiness and OpenAI Tunnel polling are reported separately. If required OpenAI services are temporarily unreachable, check your network and use `codex-bridge status` or `codex-bridge doctor`. The Runtime retries temporary polling failures. If OpenAI rejects the poll, verify Tunnel access before updating credentials with `codex-bridge configure`.

Use the original launcher and local user. Stop and restart end the managed Bridge, Tunnel and their children and can interrupt tasks and approvals. Reconcile them first. For foreground sessions use Ctrl+C in the original terminal. For an already stopped instance, restart follows normal startup.

<a name="commands"></a>

| Action | Global installation | Source checkout |
| --- | --- | --- |
| Start | `codex-bridge start` | `npm run start` |
| Replace credentials and start | `codex-bridge configure` | `npm run configure` |
| Diagnose | `codex-bridge doctor` | `npm run doctor` |
| Check login startup | `codex-bridge autostart status` | `npm run autostart -- status` |
| Edit configuration | `codex-bridge config edit` | `npm run config:edit` |
| Check status | `codex-bridge status` | `npm run status` |
| Read lifecycle events | `codex-bridge logs` | `npm run logs` |
| Restart | `codex-bridge restart` | `npm run restart` |
| Stop | `codex-bridge stop` | `npm run stop` |

For an explicit configuration, append `--config PATH` to the global command or `-- --config PATH` to the npm script. Replace PATH with the same quoted path. The global launcher runs only the installed package, so repository edits take effect there only after installation. A source restart uses local files, including saved uncommitted edits. It does not pull `main`. Restarting a login service launches in manual mode. Check registration separately with `codex-bridge autostart status` or `npm run autostart -- status`, appending `--config PATH` to either if needed.

For example, check an existing file with `codex-bridge status --config "./bridge-config.json"` or `npm run status -- --config "./bridge-config.json"`. For login settings use `npm run autostart -- status --config "./bridge-config.json"`.

**Restart checks in 1.2.0.** On 1.1.2 confirm the original launcher and registration yourself before stopping. If uncertain, leave the instance running.

Compare `runId` before and after restart. The restart result reports `runChanged`. Check the verified running build `runningBuildSha256` against your intended build. A null value means evidence is unavailable. The on-disk version alone cannot identify a running build. When `bridge` is ready, check `config` for a match with the effective startup snapshot, including build and native executable. Check local `bridge` and `tunnel` separately from `controlPlane`. Even a connected Tunnel does not verify host access.

Keep the same Node executable and data directory. Before stopping a running service, `restart` verifies its ownership and the manual launch target. On Windows it checks the current worker and, for a login start, the scheduled task. A failed preflight leaves the old service alone. If stopping is uncertain or startup fails after shutdown, check `status` and `logs`. Resolve the cause and verify the instance is stopped before starting it again. Never assume rollback or replay interrupted tasks.

Linux and macOS require a verifiable manual registration even for a login start. If only the login service was ever registered, use the original launcher and configuration to check `status` and `autostart status`. Only after confirming ownership, resolving pending work and allowing for downtime, use that launcher to `stop`, confirm the instance has stopped, then `start` to create the manual registration. If ownership is unclear, leave the service running and investigate the registration.

`codex-bridge start` and `codex-bridge configure` use managed background mode by default. On Windows, check for a [background warning](docs/en/windows-workspace.md#manage-a-running-instance) before closing the terminal. An outer Windows Job can end the process tree when its host exits. On Ubuntu, if systemd user services or linger are unavailable, an interactive command asks before falling back to foreground. Enter accepts the fallback. Non-interactive startup reports the missing prerequisite. Use `codex-bridge start --foreground` to select foreground explicitly. Keep that terminal open and press Ctrl+C there to stop. Ubuntu background services cannot independently confirm human approvals. Plan questions are available separately.

Optional auto-start starts the instance at Windows sign-in or Ubuntu user-manager startup. Run `codex-bridge autostart status`, `codex-bridge autostart enable` or `codex-bridge autostart disable` with the same configuration path. On Ubuntu, verify the user manager and linger first. [Windows guide](docs/en/windows-workspace.md#start-at-windows-sign-in) · [Ubuntu guide](docs/en/ubuntu-workspace.md)

<a name="candidate-update"></a>

### CLI update in 1.2.0

Version 1.2.0 adds `codex-bridge update` (alias `--update`). `codex-bridge update --check` reads the official npm latest version without changing the installation or any running instance. `codex-bridge update --version 1.1.2` selects the previous release on compatible Windows or Linux installations. A downgrade requires confirmation in a local terminal. Interactive start may report an available version.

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

<a name="110-upgrade-and-rollback"></a>

### Historical 1.1.0 upgrade and rollback example

Use this example only for the versions shown. For other versions, check the [support matrix](docs/support-matrix.md) and [current upgrade instructions](#npm-upgrade).

1. Record the working installation, config path and device identity, and back up the configuration. Across all Chats sharing that Bridge, confirm that no RPC is in flight or approval is pending. Reconcile unknown writes against native receipts or history before stopping. Disable auto-start if enabled. Stop the instance with `codex-bridge stop` and its original `--config` if applicable, or use Ctrl+C in its original foreground terminal.
2. Install the verified package for the intended version. The historical npm command for 1.1.0 is `npm install -g @devcodex/codex-bridge@1.1.0`. Keep the existing configuration and saved Tunnel credentials. If `threadReleaseThreshold` is omitted, the release suggestion defaults to 32 and Bridge leaves the config file untouched.
3. Start with the existing configuration. Check `codex-bridge --version` and `codex-bridge status`. Use `codex_query` with `bridge/status` to verify `bridgeVersion`, the package build and manifest `sourceBase` against the intended artifact, the same `deviceId`, and the new `epoch`. Refresh the host's tool list and reopen cards for the new epoch.
4. To roll back, repeat the same checks and stop procedure. Reinstall the verified 1.0.6 package, for example with `npm install -g @devcodex/codex-bridge@1.0.6` from the trusted registry. Restore the backed-up configuration or remove `threadReleaseThreshold` if it was added, since 1.0.6 rejects unknown config fields. Preserve the Task Registry, native Codex history, saved Tunnel credentials and user data. Start with the compatible config and repeat the identity checks. Keep the existing Connector and credentials.

<a name="npm-upgrade"></a>

### Upgrade or remove the installed package

Once 1.2.0 is published, use npm to upgrade from 1.1.2. To roll back on Windows or Ubuntu, repeat the stop and verification steps with `npm install -g @devcodex/codex-bridge@1.1.2` and the compatible configuration.

Record the current version, back up your configuration and reconcile work across chats. For the default background instance, run one line at a time. Disable login startup if enabled. If stopping fails or ownership is uncertain, check status and logs before changing the installation. After an unsuccessful upgrade, verify the installed version and restore the previous verified package and compatible configuration before starting.

```powershell
codex-bridge autostart disable
codex-bridge stop
npm install -g @devcodex/codex-bridge@1.2.0
codex-bridge --version
codex-bridge start
codex-bridge doctor
```

After starting, check status and repeat the host readiness and read-only output checks. If you use an explicit configuration, append its `--config` path to instance commands only, never to `--version`. Re-enable auto-start with `codex-bridge autostart enable` if desired. When switching from a source checkout, disable and stop the old instance using `npm run autostart -- disable` and `npm run stop` from that checkout, with its original configuration, before starting the installed CLI.

To uninstall an npm installation:

```powershell
codex-bridge autostart disable
codex-bridge stop
npm uninstall -g @devcodex/codex-bridge
```

Preserve the Bridge data directory (`%LOCALAPPDATA%\CodexBridge` on Windows or `~/.local/share/CodexBridge` on Ubuntu) and any separately selected config, project or artifact directories you want to retain. Codex CLI, Codex history and the private Connector have their own lifecycle. [Windows upgrade and removal guide](docs/en/windows-workspace.md#upgrade-and-remove) If removal fails, check the npm prefix and remaining login registrations. Keep the data directory intact.

## Support and documentation

- Windows has historical Connector and native evidence. Ubuntu targets 22.04 and 24.04 LTS. The support matrix distinguishes automated checks from deployment checks on an actual host.
- [Chrome DevTools MCP setup and browser verification](#use-chrome-devtools-mcp-for-browser-tasks). Windows MCP has been exercised for launching an app. Full desktop control and resuming a task after a live browser sign-in remain unverified.
- Remote approval in the card alone is unavailable. Progress timing and Plan behavior can vary by ChatGPT client and native Codex version.

[Support matrix](docs/support-matrix.md) · [Windows guide](docs/en/windows-workspace.md) · [Architecture and advanced integration reference](docs/architecture.md#advanced-reference)

## Contribute and license

See [Contributing](https://github.com/devcodex-labs/codex-bridge/blob/main/CONTRIBUTING.md) for development and tests and [Security](https://github.com/devcodex-labs/codex-bridge/blob/main/SECURITY.md) for private vulnerability reporting. Codex Bridge source is licensed under the [MIT License](LICENSE). The separately distributed [Tunnel Runtime](https://github.com/openai/tunnel-client/releases/tag/v0.0.21) retains its [Apache-2.0 license](https://www.apache.org/licenses/LICENSE-2.0).
