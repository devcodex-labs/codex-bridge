# macOS launcher candidate

The v1.2.0 candidate targets Intel and Apple Silicon with Node.js 22.13.0 or later. Local simulations cover launcher boundaries. Native macOS and ChatGPT host acceptance are pending. The current stable package is 1.1.2.

From a Git checkout run `npm ci` in the repository root. Use `npm run start` or `npm run start -- --foreground`. For an existing custom file use `npm run status -- --config "./bridge-config.json"`. [Source commands](../../README.md#commands) The commands below require an installed candidate if you use the `codex-bridge` entry. The 1.1.2 release lacks the macOS launcher.

Install and sign in to the official Codex CLI on this Mac. Bridge accepts the official npm native payload or a native executable from Homebrew or an absolute `PATH` entry. Set `codexExecutable` to an absolute native path to select a specific installation. The selected executable must support the architecture of the running Node process. Use the architecture of the Mac for native execution. Use `codex login` to sign in.

Follow the same [first connection instructions](../../README.md#quick-start) with a dedicated Tunnel. The launcher uses the pinned Tunnel Runtime-only 0.0.21. Bridge stores private state under `~/Library/Application Support/CodexBridge`. With the built-in configuration, start creates and uses `~/workspace`. Use one consistent `--config PATH` for commands targeting an alternate instance.

- `codex-bridge configure` verifies credentials locally and starts the selected instance. `codex-bridge config edit` opens a local terminal editor from `VISUAL`, `EDITOR`, or the available terminal defaults. It creates `{}` only if missing. The default `~/Library/Application Support/CodexBridge/config.json` then keeps `~/workspace` and read-only access.
- `codex-bridge start` requests a `Background` session in your launchd user domain. The temporary job can survive closing the shell. If that domain is unavailable, use `codex-bridge start --foreground` in a local terminal. Press Ctrl+C there to stop it.
- You can inspect and stop a verified job with the previous manual plist. The next manual start upgrades that file only after confirming the job is unloaded. If you see `registration-unconfirmed`, check `status` and `logs` with the same launcher and configuration before retrying. Login startup stays in the graphical session.
- When replacing a job, `start` and `restart` report `unsafe-state-file` before unloading it if the new manual plist would exceed 8192 bytes. This limit includes the full XML file with escaped paths.
- Use `codex-bridge status`, `logs`, and `doctor` to inspect the selected instance. Check pending tasks and approvals before using `stop` or `restart` for a verified background instance.
- Login startup is opt-in. `codex-bridge autostart enable` creates a private LaunchAgent for the next graphical login. `autostart status` checks registration and `autostart disable` removes the login registration. Use `stop` to stop a running job separately.
- Background approval is unavailable. Foreground approval requires an interactive local terminal. Chrome Dedicated remains Windows-only.

The candidate uses system `launchctl`, `lsof`, `unzip`, and the macOS system Ruby runtime for kernel process identity and locking. It uses a current-user domain and leaves system services and Gatekeeper settings alone.
