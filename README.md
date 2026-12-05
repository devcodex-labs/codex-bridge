# Codex Bridge

[简体中文](README.zh-CN.md) · [Windows guide](docs/en/windows-workspace.md) · [Support matrix](docs/support-matrix.md)

Codex Bridge is an MIT-licensed open-source tool for working with your local Codex from ChatGPT. Discuss, plan and review in ChatGPT while Codex reads your repository and runs commands, edits and tests on your computer.

**Before installing:** You need an existing, authorized private ChatGPT Connector and its Tunnel. Bridge cannot provision them. Without access to both, you cannot complete the ChatGPT connection.

**Connection:** ChatGPT ↔ private Connector and Tunnel ↔ Bridge ↔ local Codex App Server. One trusted operator manages the shared connection. Codex and your OS handle execution, native approvals and sandboxing. Bridge forwards scoped requests and results; it has no separate agent loop, execution engine or OS sandbox.

## Requirements

- Windows 11, PowerShell 7.2 or later, and Node.js 22.13 or later with npm.
- Codex CLI installed and signed in locally.
- Your private Connector and Tunnel already set up, with the Tunnel ID and Runtime Key available for local entry.

## Install

npm installation starts with version 1.0.1. The command becomes available once that version is published. [v1.0.0](https://github.com/devcodex-labs/codex-bridge/releases/tag/v1.0.0) is the previous GitHub release.

```powershell
npm install -g codex-bridge
codex-bridge --version
```

The first start needs network access to the authorized upstream service. If the pinned Tunnel Runtime is missing from the local cache, the launcher downloads it then.

## Quick start

1. **Check the configuration before starting.** Without `--config`, Bridge reads `%LOCALAPPDATA%\CodexBridge\config.json` if it exists. Review its sandbox and `allowedRoots`. If that file is absent and you omit `--config`, Bridge uses the built-in `read-only` sandbox and `%LOCALAPPDATA%\CodexBridge\workspace`.
2. **Start Bridge.** If credentials are already saved for this instance, run `codex-bridge start`. For first use, run `codex-bridge configure` in a local PowerShell and enter the existing Tunnel ID and Runtime Key there. Keep both out of ChatGPT. Once verification succeeds, the launcher saves the credentials under your Windows account and protects the key with DPAPI. To switch from configure to managed mode, stop both foreground consoles, then run `codex-bridge start`. Once both local services are ready, the command exits and you can close the original terminal.
3. **Connect and check.** Open ChatGPT with your existing private Connector enabled. In a second PowerShell, run `codex-bridge doctor`. Then ask ChatGPT, “Check whether my Codex Bridge is ready.” Doctor checks the local components. The ChatGPT check verifies that the existing Connector can reach Bridge. If the tools are missing or readiness fails, see [Windows startup diagnostics](docs/en/windows-workspace.md#startup-diagnostics).
4. **Try your first task.** Pick a path from `allowedRoots` in your config. With the built-in defaults, use `%LOCALAPPDATA%\CodexBridge\workspace`. Ask, “Use local Codex in `<authorized path>`. Run `Write-Output 'BRIDGE-HELLO'` and report whether the task completed.”

## Use it from ChatGPT

- **Review a change:** “Look at the uncommitted diff in my project. Flag correctness risks and suggest tests. Leave the files unchanged.”
- **Develop and test:** “Fix the failing test in my authorized project, then run the relevant test suite and summarize the results.” This requires a writable sandbox.
- **Follow up on work:** “Check the progress of the existing task and show its elapsed time. Continue using the same Codex session.” The progress card can refresh while work runs and show the native duration when available.
- **Plan before editing:** “Use Plan mode to propose a migration. Ask me which compatibility path to keep before proceeding.” If native Codex presents a question, choose or provide your answer in ChatGPT.

You can request a native model and reasoning effort supported by your Codex installation. When you request approval from the card, managed mode opens a confirmation window on your local Windows desktop. Review the action, type the displayed challenge and choose **Allow**. Closing the window, cancelling or timing out grants no approval. Foreground mode uses the local console. Codex automatic review may handle eligible requests if configured.

## Configure a project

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

Use `codex-bridge status` for local readiness and `codex-bridge logs` for recent lifecycle events. Use `codex-bridge stop` or `codex-bridge restart` with the same `--config` in the same Windows logon session. Stop and restart end the managed Bridge, Tunnel and their children. Finish or reconcile active tasks and approvals first.

Use `codex-bridge start --foreground` for interactive troubleshooting. In foreground or configure mode, stop both the launcher and Bridge with **Ctrl+C in each console**. Lifecycle commands manage instances created by regular `start`.

Upgrade after both processes have stopped.

```powershell
npm install -g codex-bridge@latest
codex-bridge --version
```

Start with the same configuration and run `codex-bridge doctor`.

To remove the installed CLI after stopping it:

```powershell
npm uninstall -g codex-bridge
```

Preserve `%LOCALAPPDATA%\CodexBridge` and any separately selected config, project or artifact directories you want to retain. Codex CLI, Codex history and the private Connector have their own lifecycle. [Windows upgrade and removal guide](docs/en/windows-workspace.md#upgrade-and-remove)

## Support and documentation

- The first release targets Windows 11. Existing private Connector use has been exercised. First-time Connector binding and upgrades from older installations are unverified.
- Optional browser and desktop tools depend on your Codex environment. Windows MCP has been exercised for launching an app. Full desktop control and resuming a task after a live browser sign-in remain unverified.
- Remote approval in the card alone is unavailable. Progress timing and Plan behavior can vary by ChatGPT client and native Codex version.

[Support matrix](docs/support-matrix.md) · [Windows guide](docs/en/windows-workspace.md) · [Architecture and advanced integration reference](docs/architecture.md#advanced-reference)

## Contribute and license

See [Contributing](https://github.com/devcodex-labs/codex-bridge/blob/main/CONTRIBUTING.md) for development and tests and [Security](https://github.com/devcodex-labs/codex-bridge/blob/main/SECURITY.md) for private vulnerability reporting. Codex Bridge source is licensed under the [MIT License](LICENSE). The separately distributed [Tunnel Runtime](https://github.com/openai/tunnel-client/releases/tag/v0.0.21) retains its [Apache-2.0 license](https://www.apache.org/licenses/LICENSE-2.0).
