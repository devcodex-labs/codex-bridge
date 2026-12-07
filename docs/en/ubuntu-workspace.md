# Codex Bridge on Ubuntu

[简体中文](../ubuntu-workspace.md) · [Support matrix](../support-matrix.md)

The cross-platform candidate targets Ubuntu Server and Desktop 22.04 and 24.04 LTS. Background service, last-SSH-session survival and ChatGPT Connector operation require acceptance on a target Ubuntu server.

## Requirements

- Node.js 22.13 or later with npm. Install the official Codex CLI and run `codex login` as the user who will run Bridge.
- The system `flock` and `unzip` commands. Bridge verifies the pinned OpenAI Tunnel Runtime and installs it in the local cache.
- For background use, a working `systemctl --user` and `loginctl show-user "$(id -u)" --property=Linger --value` returning `yes`. An authorized user or administrator can run `loginctl enable-linger`. With linger, the user manager can keep services running after the last SSH session ends. Foreground mode works without the user manager.

Install with `npm install -g @devcodex/codex-bridge` and check `codex-bridge --version`. In a source checkout, run `npm ci` and start with `npm run start` or `node scripts/cli.mjs start`.

## First connection

1. In [Platform Tunnels](https://platform.openai.com/settings/organization/tunnels), select the organization and project authorized for [Secure MCP Tunnels](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels). Create or select a Tunnel and copy its `tunnel_...` ID. Associate it with the intended ChatGPT workspace. The person connecting it needs **Read + Use** access on that Tunnel.
2. In the organization’s [API keys](https://platform.openai.com/settings/organization/api-keys), create a **Restricted** Runtime Key with just **Tunnels Read + Use**. Its identity also needs those permissions on the selected Tunnel. Use a dedicated Tunnel, or confirm that all other Runtime processes on that Tunnel have stopped. They share one polling queue.
3. Optionally run `codex-bridge config edit` to choose authorized directories and native policies. Run `codex-bridge start` locally or use `codex-bridge configure` to enter or replace credentials for a stopped instance. Enter the Tunnel ID and the Runtime Key, masked with `*`. After a successful poll and cleanup of temporary processes and listeners, the launcher saves the credentials and starts Bridge. For non-interactive `configure`, provide both `CONTROL_PLANE_TUNNEL_ID` and `CONTROL_PLANE_API_KEY` and ensure the background requirements are met.
4. Run `codex-bridge status` and `codex-bridge doctor` for local checks. The CLI shows Bridge/native readiness, local Tunnel readiness and OpenAI polling separately.
5. In the authorized ChatGPT workspace, open [Plugins](https://chatgpt.com/plugins), select **+** and **Add custom MCP server**, then choose **Tunnel**, the intended Tunnel and **No authentication** for the ChatGPT-MCP transport. The Runtime adds the separate token for the loopback Bridge. Review the tools before saving. [Full first-connection walkthrough](windows-workspace.md#first-connection)

## Configuration and service commands

The default configuration is `~/.local/share/CodexBridge/config.json`. When absent, Bridge uses a dedicated `workspace/` with read-only policy. `config edit` opens a single local `VISUAL` or `EDITOR` executable or probes available terminal editors. Review `allowedRoots` in the advanced template and replace the example with actual absolute directories. Each Thread working directory must match one entry exactly. `danger-full-access` grants the local user’s file and network access.

Use the same `--config PATH` with each instance command. Relative paths start at the calling directory. `status` compares the active snapshot with the selected configuration. Use `restart` to apply valid changes, after checking active tasks and approvals. Use `stop` to end the owned background instance and `logs` for recent lifecycle events.

Normal `start` uses systemd user services when the user manager is available and linger is enabled. You can close the terminal once background startup succeeds. If either prerequisite is missing, an interactive terminal offers foreground mode with Enter as the default. Non-interactive startup reports the missing prerequisite. Use `start --foreground` to select foreground mode directly. Keep that terminal open and press Ctrl+C there to stop. Foreground operation can request independent TTY confirmation. In a background session without a local confirmation channel, refuse or cancel pending human approvals. Plan questions can still be answered.

If outbound access requires a proxy, set `HTTPS_PROXY` in the terminal environment for first-start credential validation, `configure` or foreground operation. Background services read proxy variables from the systemd user manager's environment. A shell `export` applies to that shell and its child processes. Bridge passes `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` only to Tunnel Runtime, preferring a nonempty uppercase value and falling back to lowercase. Runtime v0.0.21 uses Go's HTTP transport semantics for HTTP, HTTPS, and SOCKS5 proxy URLs. Bridge passes proxy values in memory. Keep URLs containing credentials out of command arguments, diagnostics, and screenshots.

`autostart enable` registers the instance for user-manager startup. `autostart status` checks the registration and `autostart disable` removes it. Registration commands leave the service's running state alone. Stop and disable the selected instance before uninstalling. Retain the data directory if you need its configuration, credentials or workspace.

## Troubleshooting

- Use `doctor` for package, Codex, configuration, port, credentials, systemd and linger checks. Review `logs` for lifecycle failures. Use foreground for terminal diagnostics when the user manager is unavailable.
- Confirm outbound HTTPS to `api.openai.com:443`. For authorization failures, verify the restricted key’s identity, Tunnel assignment and permissions. Stop the instance before reconfiguring credentials.
- Linux stores credentials in user-owned private directories and files (`0700` and `0600`). Protect the local account, storage and backups. Keep secrets out of chat, shell arguments, diagnostics and screenshots.
