# Codex Bridge

[简体中文](README.zh-CN.md) · [Windows guide](docs/en/windows-workspace.md) · [Support matrix](docs/support-matrix.md)

Codex Bridge has a cross-platform Node.js core. It is an MIT-licensed open-source tool for working with your local Codex from ChatGPT. Discuss, plan and review in ChatGPT while Codex reads your repository and runs commands, edits and tests on your computer.

**Before connecting to ChatGPT:** Check that your OpenAI Platform organization and ChatGPT workspace can use private Secure MCP Tunnels. If you are starting from scratch, follow the [first connection guide](docs/en/windows-workspace.md#first-connection) to obtain the Tunnel ID and restricted Runtime API Key and set up the private plugin. If you run the core outside Windows, use the [manual source setup](docs/architecture.md#run-the-core-from-source-outside-windows) for local startup.

**Connection:** ChatGPT ↔ private Connector and Tunnel ↔ Bridge ↔ local Codex App Server. One trusted operator manages the shared connection. Codex and your OS handle execution, native approvals and sandboxing. Bridge forwards scoped requests and results; it has no separate agent loop, execution engine or OS sandbox.

## Requirements

- Node.js 22.13 or later with npm for the core. The Windows launcher uses PowerShell 7.2 or later and has been tested on Windows 11.
- Codex CLI installed and signed in locally.
- For ChatGPT access, an authorized Secure MCP Tunnel and permission to add and use a private custom MCP server in the target workspace.

## Install

For the Windows launcher, run these commands only after `@devcodex/codex-bridge@1.0.1` is published to npm. The installed CLI is `codex-bridge`. [v1.0.0](https://github.com/devcodex-labs/codex-bridge/releases/tag/v1.0.0) is the previous GitHub release.

```powershell
npm install -g @devcodex/codex-bridge
codex-bridge --version
# After completing the first-time setup below:
codex-bridge start
```

The Windows launcher downloads the pinned Tunnel Runtime if it is missing from the local cache. Connecting to the authorized upstream service requires network access. On Linux and other non-Windows hosts, run the [core from source](docs/architecture.md#run-the-core-from-source-outside-windows). The installed CLI's `start` and lifecycle commands currently require Windows.

## Quick start

These steps use the Windows launcher.

1. **Check the configuration before starting.** Without `--config`, Bridge reads `%LOCALAPPDATA%\CodexBridge\config.json` if it exists. Review its sandbox and `allowedRoots`. If that file is absent and you omit `--config`, Bridge uses the built-in `read-only` sandbox and `%LOCALAPPDATA%\CodexBridge\workspace`.
2. **Start Bridge.** For first use, run `codex-bridge configure` in local PowerShell and enter the Tunnel ID and Runtime API Key there. Once the launcher confirms the credentials were saved, stop both foreground processes and run `codex-bridge start`. With credentials already saved for this instance, go straight to `start`.
3. **Connect and check.** Run `codex-bridge doctor`, then add or select the private plugin in ChatGPT. Ask it to call `codex_query` with method `bridge/status` and check for `ready: true`. See the [first connection guide](docs/en/windows-workspace.md#first-connection) for setup and troubleshooting.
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

If enabled, disable auto-start before moving, upgrading or uninstalling. Upgrade after both processes have stopped, then enable it again if wanted.

```powershell
npm install -g @devcodex/codex-bridge@latest
codex-bridge --version
```

Start with the same configuration and run `codex-bridge doctor`.

To remove the installed CLI after stopping it:

```powershell
npm uninstall -g @devcodex/codex-bridge
```

Preserve `%LOCALAPPDATA%\CodexBridge` and any separately selected config, project or artifact directories you want to retain. Codex CLI, Codex history and the private Connector have their own lifecycle. [Windows upgrade and removal guide](docs/en/windows-workspace.md#upgrade-and-remove)

## Support and documentation

- The Node.js core is cross-platform. Ubuntu regression CI passes. Linux and macOS end-to-end operation, including the manual Tunnel connection, remains unverified.
- The managed launcher, DPAPI credential storage, Scheduled Task auto-start, Notepad editor and desktop approval window are Windows features. An existing private Connector has been exercised on Windows. First-time Connector binding and upgrades from older installations are unverified.
- Optional browser and desktop tools depend on your Codex environment. Windows MCP has been exercised for launching an app. Full desktop control and resuming a task after a live browser sign-in remain unverified.
- Remote approval in the card alone is unavailable. Progress timing and Plan behavior can vary by ChatGPT client and native Codex version.

[Support matrix](docs/support-matrix.md) · [Windows guide](docs/en/windows-workspace.md) · [Architecture and advanced integration reference](docs/architecture.md#advanced-reference)

## Contribute and license

See [Contributing](https://github.com/devcodex-labs/codex-bridge/blob/main/CONTRIBUTING.md) for development and tests and [Security](https://github.com/devcodex-labs/codex-bridge/blob/main/SECURITY.md) for private vulnerability reporting. Codex Bridge source is licensed under the [MIT License](LICENSE). The separately distributed [Tunnel Runtime](https://github.com/openai/tunnel-client/releases/tag/v0.0.21) retains its [Apache-2.0 license](https://www.apache.org/licenses/LICENSE-2.0).
