# Codex Bridge

[简体中文](README.zh-CN.md) · [Why Bridge?](#why-codex-bridge) · [Development example](#example-from-design-to-review) · [More use cases](#use-cases) · [Before you install](#requirements) · [Install](#install) · [Get a Tunnel ID and key](#quick-start) · [First read-only task](#first-task) · [Support matrix](docs/support-matrix.md)

**Connect ChatGPT to your real-world working environment.**

Codex Bridge is an open-source collaboration tool that connects ChatGPT to native Codex sessions on your computers or servers through private MCP connections. Turn existing discussions, goals, requirements, working preferences, and acceptance criteria into tasks for Codex on your chosen device, without explaining the work from scratch.

Bridge keeps tasks tied to their devices and native sessions, so you can track progress, resume work, verify execution evidence, and coordinate multiple devices and sessions from the original conversation.

Reuse your existing files, tools, networks, browsers, and runtime environments across software development, server operations, content creation, business operations, office work, data analysis, and personal automation. Before connecting, check the [workspace and Secure MCP Tunnel permissions](#requirements).

![ChatGPT organizes work goals and tasks. Independent private MCP connections and Codex Bridge manage native Codex sessions. Evidence from task execution, independent review, and acceptance checks returns to ChatGPT for review and follow-up decisions.](docs/assets/codex-bridge-development.svg)

**Start with one device and one session.** The diagram shows optional workflows and roles; add devices and sessions as needed. Interaction, progress, and reporting depend on the installed build and client support.

<a name="why-codex-bridge"></a>
<a name="when-to-use-it"></a>

<a name="already-using-codex"></a>

## Why use Bridge if you already use Codex?

I built Codex Bridge because I prefer to work through requirements and architectural trade-offs in ChatGPT, where I have accumulated project decisions and long-term engineering preferences. Once a design is settled, I want to put Codex to work in the actual repository, not move to another conversation and explain the same background and constraints all over again. I can then judge the results against the criteria we originally agreed on.

**Project context and long-term memory.** When settings and context allow, [ChatGPT memory](https://help.openai.com/en/articles/8590148-memory-in-chatgpt) can reference relevant past preferences, while [Projects](https://help.openai.com/en/articles/10169521-projects-in-chatgpt) can provide project materials and previous discussions. [Local Codex clients](https://learn.chatgpt.com/docs/customization/memories) use a separate memory store and controls.

Bridge does not directly access or synchronize ChatGPT memories, conversation history, or attachments. For context handoff, it passes only the relevant background, requirements and applicable preferences that ChatGPT explicitly includes in the current task. Current explicit requirements take precedence over remembered preferences.

**Independent models and execution environments.** ChatGPT and Codex can use the same model when both clients support it, but their available context, tools, and execution environments differ. Model and reasoning settings can be selected independently. ([Official model documentation](https://learn.chatgpt.com/docs/whats-new/gpt-62-astra-sol) · [ChatGPT and Codex product experience](https://learn.chatgpt.com/docs/whats-new/chat-and-work))

### How does Codex Bridge differ from Codex Cloud?

[Codex Cloud](https://learn.chatgpt.com/docs/cloud) provides OpenAI-managed development environments for isolated coding tasks that can continue without keeping your own computer online.

Codex Bridge is designed for users who want control over their execution environments, reuse existing projects and infrastructure, and coordinate real work from ChatGPT, including software development. Its collaboration guidance starts with the user’s intent and calls for native Codex execution when the task needs it and the user has authorized it.

| Dimension | Codex Cloud | Codex Bridge |
| --- | --- | --- |
| Execution environment | OpenAI-managed cloud virtual machines | User-managed computers or servers |
| Workspace and lifecycle | Separate workspaces for new tasks, with a limited recovery period for saved VM state | Existing workspaces on selected devices, with user-managed lifecycles |
| Tools and computing resources | Dependencies, tools, services, and compute configured for cloud environments | Existing development tools, dependencies, MCP servers, skills, and device resources |
| Network and browser | Subject to cloud networking, browser capabilities, and website access conditions | Authorized device networks and configured dedicated or headless browsers |
| Development and verification | Build and verify within the cloud task environment | Build, review, test, and verify on selected devices and target runtime environments |
| Multiple sessions and devices | Coordinate and resume separate cloud tasks | Coordinate native Codex sessions across selected devices from the original ChatGPT conversation |
| Availability | Tasks can continue while your computer is offline | The target device, native Codex, Bridge, and Tunnel connection must remain available |

According to the official [cloud environment documentation](https://learn.chatgpt.com/docs/environments/cloud-environments), Codex Cloud supports saving and recovering task state, but this does not guarantee a permanent execution instance. Browser and Computer Use availability also varies by task. The [ChatGPT cloud browser](https://learn.chatgpt.com/docs/browser) uses a separate browser environment, does not automatically inherit local sign-in sessions, and may face website restrictions on automated access.

Codex Bridge lets you reuse execution environments you already manage, including uncommitted code, running development services, internal test environments, and device-side browser tools. Available capabilities depend on device configuration, permissions, sandbox settings, and tool support. See [browser support](docs/support-matrix.md#browser).

**Which should you use?** If native Codex, Codex Cloud, or official [remote connections](https://learn.chatgpt.com/docs/remote-connections) already meet your needs, use them directly. Bridge is particularly useful when you want to continue project discussions and technical decisions in ChatGPT while native Codex sessions on your chosen devices carry out implementation, review, and verification.

<a name="example-from-design-to-review"></a>
<a name="example--check-a-change-against-the-original-requirements"></a>

## Development example · Add JSON export and keep CSV as the default

Suppose the team agreed that exports default to CSV, an explicit JSON request returns JSON, and an empty JSON result returns `[]`. A tester shares a screenshot of an error on empty results.

**Inspect the current behavior**

> Turn those three rules and the error in the screenshot into a checklist. Ask Codex on the selected device to inspect the implementation and tests in the selected repository. Compare current and expected behavior for each rule. Leave files unchanged.

**Make the agreed changes**

> Resume the original session. Fix only the confirmed export issues and add regression tests. Run the relevant tests. Report changed files, test commands, exit codes, and coverage gaps. Stop before committing.

**Review the same changes independently**

> Give a separate Codex session the same three rules. Confirm it can see the same code, including uncommitted changes. Ask for a read-only review of the implementation and tests, especially compatibility with existing CSV callers. Separate review findings from tests actually run.

For additional verification on another device or runtime environment, first confirm that the verification session can access the same changes, then compare the commits and working trees. Bridge does not sync code. Count only checks actually run in the target environment as verification of that environment.

<a name="use-cases"></a>

## More use cases

| Area | Try asking ChatGPT |
| --- | --- |
| Files and documents | Check the Markdown guides in the authorized folder against our glossary. List conflicts by file and line and suggest edits. Leave the originals unchanged. |
| Data and reports | Use our exclusion and deduplication rules to reconcile local order records with the monthly report. Return differences by channel and counts of conflicting records. Omit personal data. |
| Website checks | Use the test environment configured with Chrome DevTools MCP to check guest checkout against our criteria. Record observed behavior and stop before placing an order. |
| Log analysis | Read redacted server logs for the specified period. Rank endpoints by timeout count. Leave services running. |
| Server operations | Inspect CPU, memory, disk usage, and service status. Report anomalies and maintenance recommendations without deleting files or restarting services. |
| Content creation | Organize local articles, images, and video assets, process files with existing tools, and prepare content lists and publication drafts. |
| Business and e-commerce operations | Reconcile authorized product, sales, and operational data. Generate discrepancy reports and recommendations. |
| Office and personal work | Organize files and spreadsheets, convert document formats, consolidate work materials, and generate reports. |
| Internal business automation | Use configured browser tools to access authorized internal systems, retrieve data, and prepare reports. Stop before modifying production business data. |

Codex uses the tools and permissions available on the device.

<a name="how-it-fits-with-other-codex-tools"></a>
<a name="how-it-works"></a>

## Where do project context and execution records live?

| Location | What's available | How to keep the work consistent |
| --- | --- | --- |
| ChatGPT | Project files, screenshots, conversations, memory and preferences | Check which sources are accessible now. Have ChatGPT extract the relevant details for each session. |
| Codex Bridge | Device and directory, task and session bindings, progress, receipts and optional handoff summaries | Look up records on the original device and session. Give each new session its own instructions and acceptance criteria. |
| Codex on your device | Native sessions, repository, dependencies, tools and command output | Compare the actual changes and test results with the requirements. Identify anything still unverified. |

The private MCP connection carries authorized task text and execution results. It does not automatically transfer original materials (see [project context and memory](#why-codex-bridge)). If Codex needs an original file, provide an authorized path on the device. If only a filename or an old summary is available, check the source first.

<a name="before-you-connect"></a>
<a name="requirements"></a>

## Before you install

- **Access.** You need access to an OpenAI Platform Secure MCP Tunnel and permission to add and use a private custom MCP server in your ChatGPT workspace. These permissions are managed separately. ChatGPT, Codex and upstream services have their own terms and costs.
- **Device.** Prepare Node.js, npm and a signed-in native Codex CLI (`codex login`). Windows also requires PowerShell. Source users need Git. Ubuntu and WSL users can opt to install the CLI during interactive setup. Check [minimum requirements and package differences](docs/support-matrix.md#stable).
- **Scope.** Use one trusted operator per connection. Chats that share a connection can access the same instance. Task instructions, code and logs returned in results may leave the device. Limit project access and remove sensitive data. Keep the device online with Bridge and the Tunnel Runtime running.

[Windows guide](docs/en/windows-workspace.md) · [Ubuntu guide](docs/en/ubuntu-workspace.md) · [macOS source preview](docs/en/macos-workspace.md)

## Install

Choose one option and use that same installation to start, stop and check the service.

**Published package.** Install the [npm package](https://www.npmjs.com/package/@devcodex/codex-bridge) in PowerShell or an Ubuntu terminal.

```powershell
npm install -g @devcodex/codex-bridge
codex-bridge --version
```

**From source.** Install dependencies in the repository root. Complete steps 1–4 of Quick start before running the start command. Use the [npm scripts](#commands) in the same checkout for subsequent operations.

```sh
npm ci
npm run start
```

The launcher downloads and verifies the OpenAI Tunnel Runtime if it is missing from the cache. Use a separate Tunnel and private plugin for each device. Run only one Runtime per Tunnel.

## Quick start

Skip `config edit` for your first connection. Some published packages immediately create a full-access template if the file is missing. Check any existing configuration for read-only access before proceeding.

1. **Check permissions.** Creating or editing a Tunnel requires **Tunnels Read + Manage**. Running the Runtime or selecting a Tunnel in ChatGPT requires **Tunnels Read + Use**. Ask your Platform organization owner or RBAC administrator for any missing permissions.
2. **Get the Tunnel ID.** Create or reuse an authorized Tunnel in [Platform Tunnels](https://platform.openai.com/settings/organization/tunnels). Check the organization and linked ChatGPT workspace, then copy `tunnel_id`.
3. **Get a restricted Runtime API key.** In that organization's [API keys](https://platform.openai.com/settings/organization/api-keys), create a **Restricted** key with only **Tunnels Read + Use**. The key's identity needs those rights on the Tunnel too. Avoid Admin API keys, **Manage** and **All**. Enter this `CONTROL_PLANE_API_KEY` only at the local prompt. Bridge generates a separate `CODEX_BRIDGE_TOKEN`. Windows DPAPI or private Ubuntu file permissions protect saved secrets. Keep both secrets out of chats, plugin fields, command lines, screenshots and logs.
4. **Check the configuration before starting.** Review the sandbox and `allowedRoots` in the default `config.json` if it exists. The Bridge data directory is `%LOCALAPPDATA%\CodexBridge` on Windows and `~/.local/share/CodexBridge` on Ubuntu. Without a config file or `--config`, Bridge uses its built-in `read-only` policy and a `workspace/` under that directory.
5. **Start locally.** Run `codex-bridge start`. If no credentials are saved, confirm that the Tunnel is dedicated or that all its other Runtime processes have stopped. At the confirmation prompt type lowercase `yes`, then enter the Tunnel ID and the Runtime Key, which is masked with `*`. Bridge verifies the Tunnel, cleans up validation resources, saves the credentials and continues into startup. `codex-bridge configure` explicitly sets or replaces credentials for a stopped instance and then starts it. Use `codex-bridge status` and `codex-bridge doctor` for local checks.

For a source checkout, use `npm run start` in step 5, then `npm run status` and `npm run doctor`. For macOS preview paths and startup options, see the [macOS guide](docs/en/macos-workspace.md).

### Connect Codex Bridge to ChatGPT

In ChatGPT on the web, switch to the target workspace and open [Plugins](https://chatgpt.com/plugins). The steps below use the Plugins interface. If you see **Apps** or different controls, check the help for that workspace.

1. With Bridge running, choose **+** → **Add custom MCP server**. Example name **Codex Bridge (private)**. Example description **Use local Codex in authorized project directories**.
2. Set **Connection** to **Tunnel**. Select your authorized Secure MCP Tunnel, or enter its actual `tunnel_id` in that field (`tunnel_<your-id>` is a placeholder). Set authentication to **No authentication**. The Runtime adds `X-Codex-Bridge-Token` for discovery and calls, and the local Bridge validates it.
3. Read and accept the risk warning if you agree, then select **Create as a plugin**. Review the tools and enable the plugin as required by the workspace. In a new conversation, select it or `@mention` it where supported. Ask ChatGPT to use the status tool discovered on that plugin with `{"method":"bridge/status"}`. Use `codex_runtime_query` when listed. Expect `ready: true`. A successful local `codex-bridge doctor` does not verify the ChatGPT connection.

Use only the Tunnel ID in the Tunnel field. Keep Bridge listening on loopback. You do not need a public port or a localhost URL in ChatGPT.

<a name="first-task"></a>
<a name="use-it-from-chatgpt"></a>

### First read-only task

Once connected, send this to ChatGPT.

> Use the discovered status tool to confirm that `bridge/status` returns `ready: true` for the intended device. If the discovered Turn-start tool is permitted (`codex_turn_start` when listed), run just one command in the read-only workspace. Use `Write-Output 'BRIDGE-HELLO'` on Windows or `printf '%s\n' BRIDGE-HELLO` on Ubuntu. Check for actual output `BRIDGE-HELLO`, command exit code 0 and native status `completed` on the same Turn. If anything is missing, check that Turn and its pending requests without resending the command.

<a name="what-you-can-do"></a>

## Follow the work in ChatGPT

Name the device, project directory, permitted actions and stopping point. Request a single static check or specify Plan mode, session roles, review rounds, model and reasoning effort. Model options depend on Codex on the device.

| Goal | Try asking |
| --- | --- |
| Plan first | “Use Plan mode to propose a migration. Ask me about tradeoffs. Wait for confirmation before editing.” |
| Follow a long task | “Give me a brief update after starting and report when finished. For now, check the original task and pending requests without running it again.” |
| Check changes | “Review git diff, staged changes and new files. List test commands, exit codes and uncovered scenarios.” |
| Pick up work in a new chat | “List unfinished tasks for the demo project on the original device. Let me choose one, then check its original session and results. Stop before editing.” |

With supported installations and clients, you can save task handoff summaries and view steps and progress. An eligible progress card can request one read-only report after verifying that the task has ended. Message delivery depends on the client. A report cannot start another Turn. [Support matrix](docs/support-matrix.md#candidate)

- **Progress and results.** Supported clients check visible cards until a terminal state is verified. The source candidate schedules regular reads every 30 seconds. Closing a card leaves the task running. When no checklist exists, look for verified activity. A `completed` Turn can include failed commands. Cards omit full patches.
- **Questions and approvals.** Answer native questions, supply further instructions or request an interruption. When personal approval is required, follow the local window or foreground terminal prompt. Check the native receipt after using a card.
- **Recovery.** After a failure, interruption or uncertain result, check receipts, file changes and pending requests on the original device before retrying.
- **Session management.** When prompted, preview and release idle sessions. The threshold is advisory. Files and history remain available. Other chats on that connection are affected. [Session release](docs/architecture.md#release-and-resume-a-thread)

### Use multiple devices

Name each private plugin clearly, for example **Windows Bridge** and **Ubuntu Bridge**. In a chat with access to both, follow the [development example](#example-from-design-to-review) to check the same changes on both devices. Sessions stay on their original device. Resume the original task when its device is back online. [Multi-device dispatch](docs/architecture.md#multi-device-dispatch)

<a name="use-chrome-devtools-mcp-for-browser-tasks"></a>

### Optional browser tasks

Configure Chrome DevTools MCP in the device's Codex environment to use a visible dedicated profile or an isolated headless browser. Check actual page results. Page takeover, sign-in handoff and mobile takeover are deferred. [Browser setup and support](docs/support-matrix.md#browser)

## Configure a project

Starting Bridge in a directory does not select it as your project. After the first read-only check, configure `allowedRoots` for your actual project. Back up any existing file. If you need a new `config.json`, create it with just `{}` at the chosen location before using `codex-bridge config edit`. Never overwrite an existing file. Copying the [advanced example](config.example.json) enables `danger-full-access` and automatic review.

This example allows selection of an existing project and its subdirectories. On Ubuntu, substitute your absolute project path.

```json
{
  "allowedRoots": ["D:/Work/demo"],
  "sandbox": "read-only"
}
```

`allowedRoots` limits working directory selection. The native sandbox and operating system enforce file and network access. Choose `workspace-write` for edits when appropriate. Verify the saved file, resolve active tasks and approvals, then restart the same instance. Configuration changes do not reload automatically.

<a name="commands"></a>
<a name="stop-upgrade-or-uninstall"></a>

## Common commands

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

Use the same explicit configuration path throughout, for example `codex-bridge status --config "./bridge-config.json"` or `npm run status -- --config "./bridge-config.json"`. Stop the old instance with its original configuration before switching paths. A source restart uses local files without pulling remote commits.

See the platform guides for background operation and optional login startup. For `codex-bridge start --foreground`, keep the terminal open and press Ctrl+C there to stop. Check the user, installation, configuration path and pending work before stopping or restarting a managed instance.

## FAQ

**Do I need multiple devices or sessions?** No. One device and one session are enough. Add sessions or devices when independent review, a different execution environment, or separate tasks make them useful.

**Where are generated files or reports?** Codex saves files at the device-side path specified in the task, subject to write permissions. Ask for the actual path, summary, and relevant evidence. Bridge does not automatically transfer the original file to ChatGPT or another device.

**Can't find a Tunnel in ChatGPT, or seeing HTTP 403?** Check the organization, workspace association and permissions for both the user and key identity. Check outbound access to `api.openai.com:443` and review local status, logs and diagnostics.

**Why can I read status but not start a task?** Check that the workspace permits the Turn-start tool discovered on the selected plugin (`codex_turn_start` when listed). Local diagnostics, a ready connection and actual dispatch are separate checks. Keep local sandbox and approval settings in place.

[Complete connection and troubleshooting guide](docs/en/windows-workspace.md#first-connection) · [OpenAI Help on custom MCP servers](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

<a name="candidate-update"></a>
<a name="npm-upgrade"></a>
<a name="110-upgrade-and-rollback"></a>
<a name="cli-update-in-120"></a>
<a name="historical-110-upgrade-and-rollback-example"></a>
<a name="upgrade-or-remove-the-installed-package"></a>

### How do I upgrade, roll back or uninstall?

Record the installation and configuration and check tasks and approvals. Use the original launcher and configuration to verify and stop the old instance before changing packages. If you cannot confirm it stopped, pause the upgrade. Global installations with self-update support can check availability with `codex-bridge update --check`. Source users update through Git. Preserve the data directory and use a compatible configuration for rollback. After starting again, verify the running build. Use the status tool now discovered on the plugin to check `ready: true` and repeat the [first read-only task](#first-task).

[CLI update and recovery](docs/support-matrix.md#candidate-update) · [npm upgrade and removal](docs/support-matrix.md#npm-upgrade) · [Historical rollback example](docs/support-matrix.md#rollback)

<a name="support-and-documentation"></a>

## More documentation

[Support matrix](docs/support-matrix.md) · [Architecture and advanced integrations](docs/architecture.md) · [Changelog](CHANGELOG.md) · [GitHub Releases](https://github.com/devcodex-labs/codex-bridge/releases)

## Contribute and license

See [Contributing](https://github.com/devcodex-labs/codex-bridge/blob/main/CONTRIBUTING.md) for development and tests and [Security](https://github.com/devcodex-labs/codex-bridge/blob/main/SECURITY.md) for private vulnerability reporting. Codex Bridge source is licensed under the [MIT License](LICENSE). The separately distributed [Tunnel Runtime](https://github.com/openai/tunnel-client) retains its [Apache license](https://www.apache.org/licenses/).
