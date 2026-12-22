# Codex Bridge on Ubuntu

[简体中文](../ubuntu-workspace.md) · [Support matrix](../support-matrix.md)

This launcher targets Ubuntu Server and Desktop 22.04 and 24.04 LTS. Background service availability depends on the host's systemd user manager and linger configuration. Automated regression tests do not establish last-SSH-session survival or ChatGPT connectivity on a specific host.

## Requirements

- Node.js 22.13 or later with npm and a signed-in native Linux Codex CLI. Use the official Linux installation or let Bridge install it from an interactive terminal.
- The system `flock`, `unzip` and `tar` commands. Bridge verifies the pinned OpenAI Tunnel Runtime and installs it in the local cache.
- For background use, a working `systemctl --user` and `loginctl show-user "$(id -u)" --property=Linger --value` returning `yes`. An authorized user or administrator can run `loginctl enable-linger`. With linger, the user manager can keep services running after the last SSH session ends. Foreground mode works without the user manager.

In WSL, the Linux launcher uses the same user service. [Microsoft documents](https://learn.microsoft.com/en-us/windows/wsl/systemd) that systemd services alone cannot keep a WSL instance alive. Linger cannot prevent the host from stopping the distribution. Check the instance again after reconnecting.

In Ubuntu or WSL, run `npm install -g @devcodex/codex-bridge` and check `codex-bridge --version`. The examples below use the installed CLI.

From a Git checkout run `npm ci` in the repository root. Use `npm run start` or `npm run start -- --foreground`. For an existing custom file use `npm run status -- --config "./bridge-config.json"`. [Source commands](../../README.md#commands)

On Linux x86_64 or arm64, `codex-bridge start` and `codex-bridge configure` in an interactive terminal offer to install the pinned official Codex CLI when no native executable is found. At `[y/N]`, Enter declines. Press `y` to download it from GitHub Releases. Bridge verifies the archive and executable, keeps the verified copy in its user data directory and prints its absolute path. In WSL, run the Linux executable with `login` as your WSL user if sign-in is needed. Unattended commands need an existing native installation or a previously installed copy. Use `codexExecutable` to select an absolute executable path explicitly. [Official Codex CLI](https://github.com/openai/codex#installing-and-running-codex-cli)

## First connection

1. In [Platform Tunnels](https://platform.openai.com/settings/organization/tunnels), select the organization and project authorized for [Secure MCP Tunnels](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels). Create or select a Tunnel and copy its `tunnel_...` ID. Associate it with the intended ChatGPT workspace. The person connecting it needs **Read + Use** access on that Tunnel.
2. In the organization’s [API keys](https://platform.openai.com/settings/organization/api-keys), create a **Restricted** Runtime Key with just **Tunnels Read + Use**. Its identity also needs those permissions on the selected Tunnel. Use a dedicated Tunnel, or confirm that all other Runtime processes on that Tunnel have stopped. They share one polling queue.
3. For a first read-only test, leave the default file absent or check the existing policy. Run `codex-bridge start`, which guides setup if no credentials are saved. Use `codex-bridge configure` to enter or replace credentials for a stopped instance. Confirm the Tunnel is dedicated or all its other Runtime processes have stopped, type lowercase `yes` at that prompt, then enter the Tunnel ID and the Runtime Key locally. The key is masked with `*`. After a successful poll and cleanup of temporary processes and listeners, the launcher saves the credentials and continues into Bridge startup. For non-interactive `codex-bridge configure`, supply both `CONTROL_PLANE_TUNNEL_ID` and `CONTROL_PLANE_API_KEY` in the local environment and meet the background requirements.
4. Run `codex-bridge status` and `codex-bridge doctor` for local checks. The CLI shows Bridge/native readiness, local Tunnel readiness and OpenAI polling separately.

### Connect Codex Bridge to ChatGPT

In ChatGPT web, switch to the target workspace and open [Plugins](https://chatgpt.com/plugins). This is the current flow and requires no Developer Mode toggle. For the legacy **Apps** interface, see OpenAI Help.

1. With Bridge running, choose **+** → **Add custom MCP server**. Example name **Codex Bridge (private)**. Example description **Use local Codex in authorized project directories**.
2. Set **Connection** to **Tunnel**. Select your authorized Secure MCP Tunnel, or enter its actual `tunnel_id` in that field (`tunnel_<your-id>` is a placeholder). Set authentication to **No authentication**. The Runtime adds `X-Codex-Bridge-Token` for discovery and calls, and the local Bridge validates it.
3. Read and accept the risk warning if you agree, then select **Create as a plugin**. Review the tools and enable the plugin as required by the workspace. In a new conversation, select it or `@mention` it where supported. Ask ChatGPT to use the status tool discovered on that plugin with `{"method":"bridge/status"}`. Use `codex_runtime_query` when listed. Expect `ready: true`. A successful local `codex-bridge doctor` does not verify the ChatGPT connection.

Enter the Runtime Key only in the local Bridge `start` or `configure` flow. Keep it out of ChatGPT, chat and screenshots. Use the Tunnel field in ChatGPT and keep the Bridge listener on loopback. Do not enter its localhost URL or open a public port.

Business creation and publishing require an admin or owner. Enterprise/Edu admins and owners can create and test, and admins can delegate creation through RBAC. Pro connections are read/fetch only. Full MCP tools require Business, Enterprise or Edu and the applicable account and workspace permissions.

[Complete connection and troubleshooting guide](windows-workspace.md#first-connection) · [OpenAI Help on custom MCP servers](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

After `ready: true`, ask ChatGPT to run only `printf '%s\n' BRIDGE-HELLO` in the allowed workspace. Verify the original output and completion of that Turn. If either is missing, inspect the original task and reconcile any unknown outcome.

## Configuration and service commands

In ChatGPT, use the card's top **Refresh Progress** control to read the original Turn in place. When the host supports card messages, the bottom control requests a text report. The host must keep this read-only, with no new card or Turn. Verify message delivery and tool activity on your host. Use the original project and task key when following up. [Host routing and progress](../architecture.md#read-only-chat-progress)

The default configuration is `~/.local/share/CodexBridge/config.json`. When absent, Bridge uses a dedicated `workspace/` with read-only policy. `codex-bridge config edit` opens a single local `VISUAL` or `EDITOR` executable or probes available terminal editors. If the file is missing, 1.2.0 creates `{}` and 1.1.2 writes an advanced full-access template. Review it before starting. Neither overwrites an existing file. If you opt into the advanced example, set `allowedRoots` and any artifact directory to local absolute paths and check the model and approval settings. A Thread can use a listed root or a directory whose resolved path is inside it. `danger-full-access` grants the local user’s file and network access.

Use the same configuration with each instance command, for example `codex-bridge status --config ./bridge-config.json`. Relative paths start at the calling directory. `codex-bridge status` compares the active snapshot with the selected configuration. Use `codex-bridge restart` to apply valid changes, after checking active tasks and approvals. Use `codex-bridge stop` to end the owned background instance and `codex-bridge logs` for recent lifecycle events.

`codex-bridge start` and `codex-bridge configure` use systemd user services when the user manager is available and linger is enabled. You can close the terminal once background startup succeeds. If either prerequisite is missing, an interactive terminal offers foreground mode with `[Y/n]` and Enter as the default. Non-interactive startup reports the missing prerequisite. Use `codex-bridge start --foreground` to select foreground mode directly. Keep that terminal open and press Ctrl+C there to stop. Foreground operation can request independent TTY confirmation. In a background session without a local confirmation channel, refuse or cancel pending human approvals. Plan questions can still be answered.

If outbound access requires a proxy, set `HTTPS_PROXY` in the terminal environment for first-start credential validation, `codex-bridge configure` or foreground operation. Background services read proxy variables from the systemd user manager's environment. A shell `export` applies to that shell and its child processes. Bridge passes `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` to Tunnel Runtime, preferring a nonempty uppercase value and falling back to lowercase. Runtime v0.0.21 uses Go's HTTP transport semantics for HTTP, HTTPS, and SOCKS5 proxy URLs.

When task networking is enabled and the launch environment has credential-free proxy URLs, Bridge forwards the proxy to the native Codex App Server and task shells by default. Git and curl can inherit those variables under the existing Codex shell environment policy. Node.js tools such as npm can also inherit the launch environment's `NODE_EXTRA_CA_CERTS` for HTTPS verification. `danger-full-access` allows task networking. For `workspace-write`, enable `workspaceWrite.networkAccess`. Set `"nativeAppServerProxy": false` to disable Bridge proxy forwarding to the App Server and tasks.

If the App Server needs an authenticated proxy or task networking is disabled, set `"nativeAppServerProxy": true` to use the proxy for the model connection. Bridge passes the values in memory and excludes those variables from newly started and resumed Thread shells. Remove conflicting proxy entries from `shell_environment_policy.set` when using an App Server-only proxy. Restart Bridge to apply proxy configuration changes.

`codex-bridge autostart enable` registers the instance for user-manager startup. `codex-bridge autostart status` checks the registration and `codex-bridge autostart disable` removes it. Registration commands leave the service's running state alone. Run `codex-bridge autostart disable` and `codex-bridge stop` for the selected instance before uninstalling. Retain the data directory if you need its configuration, credentials or workspace.

## Upgrade and rollback

See [npm upgrades](../../README.md#npm-upgrade), [CLI update in 1.2.0](../../README.md#candidate-update) or the [historical 1.1.0 rollback](../../README.md#110-upgrade-and-rollback). Back up the configuration and keep the same user, data directory and Tunnel credentials. For 1.0.6 restore a compatible configuration without `threadReleaseThreshold`. Stop foreground runs with Ctrl+C in the original terminal. [Ubuntu acceptance limits](../support-matrix.md#stable)

## Troubleshooting

- Use `codex-bridge doctor` for package, Codex, configuration, port, credentials, systemd and linger checks. Review `codex-bridge logs` for lifecycle failures. Use `codex-bridge start --foreground` for terminal diagnostics when the user manager is unavailable.
- For `allowed-root-missing` or `allowed-root-not-directory`, edit the indicated `allowedRoots` entry to select an existing absolute directory. `codex-bridge doctor` reports authorized directory errors separately from native Codex errors.
- Confirm outbound HTTPS to `api.openai.com:443`. For authorization failures, verify the restricted key’s identity, Tunnel assignment and permissions. Stop the instance before reconfiguring credentials.
- Linux stores credentials in user-owned private directories and files (`0700` and `0600`). Protect the local account, storage and backups. Keep secrets out of chat, shell arguments, diagnostics and screenshots.
