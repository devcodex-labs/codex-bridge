# Codex Bridge

[简体中文](README.zh-CN.md) · [Windows guide](docs/en/windows-workspace.md) · [Support matrix](docs/support-matrix.md)

Codex Bridge connects an AI assistant to your local Codex for collaborative software development. In ChatGPT, you can discuss a requirement, decide on an approach, and ask Codex to work in an authorized repository on your computer. Bring the command output, test results and task state back into the same conversation to review the work and decide what comes next.

It helps when a task spans several rounds of discussion and implementation. Instead of copying prompts into another window and pasting results back, you can follow the original Codex session, ask for additional verification, or request an independent review. ChatGPT is the host exercised in practice. Choose where to plan, implement and review based on the task and your preferences.

## What you can do

- **Work in an existing repository.** Have local Codex inspect code, implement a change or run tests under its native permissions. Read back actual task state, command output and test evidence when available.
- **Follow and resume native work.** Start or resume Codex threads and turns, and choose models, reasoning effort and collaboration modes supported by your local Codex. Answer supported native Plan questions in ChatGPT. The progress card can refresh task state and display native duration when available. Refresh behavior varies by host and client.
- **Organize development and review.** Ask the host to keep separate Codex sessions for implementation and independent verification. The host or user decides how to coordinate them. Bridge relays scoped requests and results.
- **Keep Windows work running in the background.** The managed launcher supports status checks, logs and optional sign-in startup. Supported native approvals are forwarded, with independent local confirmation when required.

## How it fits with other Codex tools

| If you use… | Where Bridge fits |
| --- | --- |
| Codex CLI, app or IDE integration | These are direct Codex interfaces. Bridge lets you use your local Codex while continuing a conversation in ChatGPT. |
| Native Codex remote access or cloud execution | Use native remote access for the Codex experience across devices and cloud execution for work in a hosted environment. Bridge routes tasks from ChatGPT to a Codex App Server on your own machine through an authorized private connection. |
| SSH or remote desktop | These provide general shell or desktop access. Bridge exposes scoped Codex operations for tasks, sessions and evidence. |
| File or command MCP servers | These expose individual file or command tools. Bridge works with native Codex threads, turns, requests and task state. |
| Codex MCP, SDK or App Server | These are native integration surfaces for building clients and automations. Bridge uses App Server to connect a private MCP host to local Codex. |

## How it works

The user makes decisions, ChatGPT can plan and review, and local Codex does the repository work. The same conversation gives the user a place to ask for more evidence or change direction.

```mermaid
flowchart TD
    User["User: requirements and decisions"] --> Host["ChatGPT: discuss, plan and dispatch"]
    Host --> Bridge["Bridge: relay scoped requests and results"]
    Bridge --> Codex["Local Codex: work in the repository and run tests"]
    Codex -->|Output, state and test evidence| Bridge
    Bridge --> Review["ChatGPT: review or request an independent check"]
    Review --> User
    Review -->|Optional verification in a separate Codex session| Bridge
```

The connection is intended for one trusted operator. The private Connector is authorized in the ChatGPT workspace. The official Tunnel Runtime connects to the local Bridge MCP endpoint. Bridge talks to Codex App Server over stdio. Native Codex and the operating system govern execution permissions and approvals.

```mermaid
flowchart TD
    subgraph Hosted["Authorized ChatGPT workspace and OpenAI service"]
        Chat["ChatGPT and private MCP Connector"] <--> Tunnel["OpenAI Secure MCP Tunnel"]
    end
    subgraph Local["Local machine and user permissions"]
        Runtime["Official Tunnel Runtime"] <-->|Loopback MCP| MCP["Bridge MCP endpoint"]
        MCP <-->|JSON-RPC over stdio| App["Codex App Server"]
        App <--> Tools["Native Codex tools and local workspace"]
    end
    Tunnel <-->|Authorized Tunnel connection| Runtime
```

Bridge provides no agent loop, execution engine, remote desktop or separate filesystem sandbox. Its `allowedRoots` rule checks the requested working directory. The native sandbox and approvals govern what Codex can do. Setup requires an eligible workspace and Platform organization, permission to use private custom MCP plugins, and an authorized Secure MCP Tunnel. See the [first connection guide](docs/en/windows-workspace.md#first-connection).

## Requirements

- Node.js 22.13 or later with npm for the core. The Windows launcher uses PowerShell 7.2 or later and has been tested on Windows 11.
- Codex CLI installed and signed in locally.
- For ChatGPT access, an authorized Secure MCP Tunnel and permission to add and use a private custom MCP server in the target workspace.

## Install

Install the [npm package](https://www.npmjs.com/package/@devcodex/codex-bridge) for the Windows launcher. The installed CLI command is `codex-bridge`.

```powershell
npm install -g @devcodex/codex-bridge
codex-bridge --version
```

For first-time use, follow Quick start below. If this instance already has saved Tunnel credentials, run `codex-bridge start`.

The Windows launcher downloads the pinned Tunnel Runtime if it is missing from the local cache. Connecting to the authorized upstream service requires network access. On Linux and other non-Windows hosts, run the [core from source](docs/architecture.md#run-the-core-from-source-outside-windows). The installed CLI's `start` and lifecycle commands currently require Windows.

## Quick start

These steps use the Windows launcher.

1. **Check the configuration before starting.** Without `--config`, Bridge reads `%LOCALAPPDATA%\CodexBridge\config.json` if it exists. Review its sandbox and `allowedRoots`. If that file is absent and you omit `--config`, Bridge uses the built-in `read-only` sandbox and `%LOCALAPPDATA%\CodexBridge\workspace`.
2. **Configure and start.** For first use, run `codex-bridge configure` in local PowerShell and enter the Tunnel ID and Runtime API Key obtained through the [first connection guide](docs/en/windows-workspace.md#first-connection). When the launcher confirms that credentials have been saved, press Ctrl+C in each of the two foreground consoles to stop Tunnel and Bridge. Then run `codex-bridge start` to launch the managed background instance. If credentials are already saved for this instance, skip `configure`. When using a custom configuration, pass the same `--config` path to every command.
3. **Check and connect.** Run `codex-bridge status` and `codex-bridge doctor` to check the local services and Tunnel connectivity. Add or select the private plugin in ChatGPT, then ask it to call `codex_query` with method `bridge/status` and confirm that it returns `ready: true`. This confirms that ChatGPT can reach the local Bridge; local readiness alone does not confirm that connection.
4. **Try your first task.** Pick a path from `allowedRoots` in your config. With the built-in defaults, use `%LOCALAPPDATA%\CodexBridge\workspace`. Ask, “Use local Codex in `<authorized path>`. Run `Write-Output 'BRIDGE-HELLO'` and report whether the task completed.”

## Use it from ChatGPT

- **Review a change:** “Look at the uncommitted diff in my project. Flag correctness risks and suggest tests. Leave the files unchanged.”
- **Develop and test:** “Fix the failing test in my authorized project, then run the relevant test suite and summarize the results.” This requires a writable sandbox.
- **Follow up on work:** “Check the progress of the existing task and show its elapsed time. Continue using the same Codex session.” The progress card can refresh while work runs and show the native duration when available.
- **Plan before editing:** “Use Plan mode to propose a migration. Ask me which compatibility path to keep before proceeding.” If native Codex presents a question, choose or provide your answer in ChatGPT.

You can request a native model and reasoning effort supported by your Codex installation. When you request approval from the card, managed mode opens a confirmation window on your local Windows desktop. Review the action, type the displayed challenge and choose **Allow**. Closing the window, cancelling or timing out grants no approval. Foreground mode uses the local console. Codex automatic review may handle eligible requests if configured.

## Configure a project

These steps use the Windows editor and launcher. For manual configuration outside Windows, see the [source startup steps](docs/architecture.md#run-the-core-from-source-outside-windows).

With no explicit config, Bridge reads `%LOCALAPPDATA%\CodexBridge\config.json` if it exists. Open it with the editor.

```powershell
codex-bridge config edit
```

The editor opens Notepad and preserves existing files. If the file is missing, it creates an advanced template with `danger-full-access`, `on-request`, `auto_review`, and `high`. **Review and adjust it before starting.** See [config.example.json](config.example.json) for the advanced template.

- Set `allowedRoots` to existing absolute project directories. Bridge matches the exact canonical working directory. The native sandbox sets filesystem and network permissions.
- Choose `read-only` for inspection, `workspace-write` for edits under native workspace rules, or `danger-full-access` only when you intend to grant the Windows user's file and network access.
- New sessions default to `high` reasoning effort. Set `xhigh` explicitly only where native Codex supports it.

Before editing or switching a running configuration, finish or reconcile active tasks and pending approvals. Stop the old instance using its current configuration. Changes do not hot-reload, and changing the configuration path or port selects a different instance.

For a separate config, use the same `--config` path throughout. Relative paths are resolved from the calling directory. Open and review the selected file first.

```powershell
codex-bridge config edit --config .\bridge-config.json
```

Save the reviewed config, then start Bridge. Run doctor in a second PowerShell from the same directory.

```powershell
codex-bridge start --config .\bridge-config.json
codex-bridge doctor --config .\bridge-config.json
```

If the instance has no saved credentials, run `codex-bridge configure` with the same `--config` first. Run doctor with the same `--config` and check `Sandbox`. Select the project path from your configured `allowedRoots`.

To replace the saved Tunnel credentials, use `codex-bridge configure`. Pass the same `--config` path when using an explicit file. Configure may start Bridge and Tunnel. See [Windows configuration](docs/en/windows-workspace.md#choose-working-directories).

For example, to replace credentials for the explicit config:

```powershell
codex-bridge configure --config .\bridge-config.json
```

## Stop, upgrade or uninstall

These lifecycle commands apply to the Windows launcher. Local readiness and OpenAI Tunnel polling are reported separately. If the required OpenAI services are temporarily unreachable at sign-in, check your network connection and use `codex-bridge status` or `doctor` for the verified state. When the Runtime reports a temporary poll failure, it handles retries itself. If the service rejects the poll, check Tunnel access and use `configure` if the configuration or credentials need updating.

Use `codex-bridge status` for local readiness and `codex-bridge logs` for recent lifecycle events. Use `codex-bridge stop` or `codex-bridge restart` with the same `--config` in the same Windows logon session. Stop and restart end the managed Bridge, Tunnel and their children. Finish or reconcile active tasks and approvals first.

Use `codex-bridge start --foreground` for interactive troubleshooting. In foreground or configure mode, stop both the launcher and Bridge with **Ctrl+C in each console**. Lifecycle commands manage instances created by regular `start`.

Optional: run `codex-bridge autostart enable` to start this instance when you sign in to Windows. Auto-start is off by default and requires credentials saved through local `configure`. Use `codex-bridge autostart status` to check it and `codex-bridge autostart disable` to remove it. Use the same `--config` throughout. See [Windows sign-in setup](docs/en/windows-workspace.md#start-at-windows-sign-in).

Before moving, upgrading or uninstalling, finish active tasks, disable auto-start if enabled, and stop the managed instance. To upgrade an npm installation using the default configuration:

```powershell
codex-bridge autostart disable
codex-bridge stop
npm install -g @devcodex/codex-bridge@latest
codex-bridge --version
codex-bridge start
codex-bridge doctor
```

If you use an explicit configuration, append its `--config` path to the Bridge commands. Re-enable auto-start with `codex-bridge autostart enable` if desired. When switching from a source checkout, disable and stop the old instance using `npm run autostart -- disable` and `npm run stop` from that checkout, with its original configuration, before starting the installed CLI.

To uninstall an npm installation:

```powershell
codex-bridge autostart disable
codex-bridge stop
npm uninstall -g @devcodex/codex-bridge
```

Preserve `%LOCALAPPDATA%\CodexBridge` and any separately selected config, project or artifact directories you want to retain. Codex CLI, Codex history and the private Connector have their own lifecycle. [Windows upgrade and removal guide](docs/en/windows-workspace.md#upgrade-and-remove)

## Support and documentation

- The Node.js core is cross-platform. Windows is the tested end-to-end environment. The core passes regression tests on Ubuntu; end-to-end operation on Linux and macOS, including the manual Tunnel connection, has not yet been verified.
- The managed launcher, DPAPI credential storage, Scheduled Task auto-start, Notepad editor and desktop approval window are Windows features. An existing private Connector has been exercised on Windows. First-time Connector binding and upgrades from older installations are unverified.
- Optional browser and desktop tools depend on your Codex environment. Windows MCP has been exercised for launching an app. Full desktop control and resuming a task after a live browser sign-in remain unverified.
- Remote approval in the card alone is unavailable. Progress timing and Plan behavior can vary by ChatGPT client and native Codex version.

[Support matrix](docs/support-matrix.md) · [Windows guide](docs/en/windows-workspace.md) · [Architecture and advanced integration reference](docs/architecture.md#advanced-reference)

## Contribute and license

See [Contributing](https://github.com/devcodex-labs/codex-bridge/blob/main/CONTRIBUTING.md) for development and tests and [Security](https://github.com/devcodex-labs/codex-bridge/blob/main/SECURITY.md) for private vulnerability reporting. Codex Bridge source is licensed under the [MIT License](LICENSE). The separately distributed [Tunnel Runtime](https://github.com/openai/tunnel-client/releases/tag/v0.0.21) retains its [Apache-2.0 license](https://www.apache.org/licenses/LICENSE-2.0).
