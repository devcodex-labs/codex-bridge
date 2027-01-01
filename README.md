# Codex Bridge

[简体中文](README.zh-CN.md) · [Quick start](#quick-start) · [Workflow](#workflow) · [Choose a project](#project) · [Development example](#example-from-design-to-review) · [Follow work](#follow) · [Commands](#commands) · [Support matrix](docs/support-matrix.md)

**Plan in ChatGPT. Let Codex work on your machine. Review the results in the same conversation.**

Codex Bridge is an open-source tool that connects ChatGPT to native Codex sessions on your computers and servers through private MCP connections. Review uncommitted changes, investigate server logs or reconcile reports with tools you already have.

## Quick example

You’ve just agreed on export rules in ChatGPT. The code is still on your development machine. Once connected, start with a read-only check.

> Check the uncommitted changes on my development machine against those rules. What could break for existing users? Leave the files unchanged.

Once you’ve reviewed the findings and enabled writes for the [target project](#project), you can continue.

> Fix only the confirmed issues. Add tests, investigate related failures and retest. Tell me what passed and what remains unverified. Stop before committing.

**One device and one session are enough.** Check [access requirements](#requirements) before installing. Already connected? [Verify the device and working directory](#first-task).

In clients that support cards, you can follow progress, add instructions or request an interruption. When Codex asks a question, such as whether CSV should remain the default, select and submit your answer on the card.

[![Order export progress on the left and questions about the default format and empty results on the right.](docs/assets/codex-bridge-cards.png)](docs/assets/codex-bridge-cards.png)

*The cards in this guide are rendered offline with the project’s components and sample data. The images are static. Available controls depend on your client.*

## Key features

| Goal | What you can do |
| --- | --- |
| Carry decisions forward | Have ChatGPT include agreed requirements, constraints and acceptance criteria in the task. |
| Use your existing environment | Work with local files, uncommitted changes and services within the configured permissions. |
| Choose a device | Coordinate work on multiple computers and servers from one conversation. Each machine keeps its sessions. |
| Get an independent review | Give a separate session the same criteria and access to the same changes. |
| Run several steps together | Authorize fixes, tests and retests within one task. |
| Follow several tasks | See steps, pending decisions and results. Supported clients can show multiple tasks together. |
| Intervene while work runs | Answer questions, add instructions or request an interruption. |
| Pick up work later | Find the original session and check its history alongside any saved handoff summary. |

<details>
<summary>Parallel progress · Follow two checks together</summary>

Ask two sessions on the same device to check CSV compatibility and empty JSON results separately. Each panel has its own steps and report button.

<p align="center"><img src="docs/assets/codex-bridge-parallel.png" width="650" alt="Two panels show separate checks for CSV compatibility and empty JSON results."></p>

</details>

<a name="why-codex-bridge"></a>
<a name="when-to-use-it"></a>
<a name="already-using-codex"></a>

<a name="workflow"></a>

## Why use Bridge if you already use Codex?

I built Bridge because I work through design decisions in ChatGPT while my code, data and test services live on my own machines. I wanted to carry those decisions into implementation and review the results against the original criteria without explaining the project again.

If native Codex or [remote connections](https://learn.chatgpt.com/docs/remote-connections) already fit your workflow, keep using them. Bridge is useful when you want to coordinate those sessions from an ongoing ChatGPT conversation.

Here are two ways to handle the same export change. Both can include an independent review. With Bridge, ChatGPT coordinates the sessions and brings the results back to the conversation where you agreed on the rules.

![Coordinate work in Codex directly or use ChatGPT and Bridge to coordinate implementation, tests and review on your device.](docs/assets/codex-bridge-workflow.svg)

<a name="how-does-codex-bridge-differ-from-codex-cloud"></a>

<a name="codex-bridge-and-codex-cloud"></a>

<details>
<summary>Compare Codex Bridge and Codex Cloud</summary>

| Feature | Codex Bridge | [Codex Cloud](https://learn.chatgpt.com/docs/cloud) |
| --- | --- | --- |
| Environment | Your computer or server | An OpenAI-managed environment |
| Workspace | Your existing project, working tree and tools | A workspace prepared for the cloud task |
| Network and browser | Device configuration, sandbox and site permissions apply | Cloud networking, browser and site permissions apply |
| Coordination | Direct native sessions on selected devices from ChatGPT | Revisit cloud tasks to review progress and results |
| Availability | Keep the device, Codex, Bridge and Tunnel available | Tasks can run while your computer is offline |

</details>

<a name="before-you-install"></a>

## Quick start

<a name="requirements"></a>
<a name="before-you-connect"></a>

### 1. Check access and prerequisites

- **ChatGPT and Platform** — You need a [Secure MCP Tunnel](https://github.com/openai/tunnel-client#readme) and permission to add and use a private custom MCP server in your ChatGPT workspace. Check that the workspace allows starting tasks. Access to status alone is insufficient. ChatGPT, Codex and other services have separate terms and costs.
- **Device** — Check the [minimum requirements](docs/support-matrix.md#stable). Install Node.js, npm and the native Codex CLI. Sign in with `codex login`. Windows also requires PowerShell. Ubuntu needs `flock`, `unzip` and `tar`. Interactive setup on Ubuntu or WSL can offer to install a missing CLI. See the [Windows](docs/en/windows-workspace.md), [Ubuntu and WSL](docs/en/ubuntu-workspace.md) or [macOS preview](docs/en/macos-workspace.md) guide.
- **Privacy** — Use one trusted operator per connection. Chats sharing a connection can reach the same instance. Task text and results travel over the connection. Code, paths and logs can leave the device. Limit access and redact sensitive data.

<a name="install"></a>

### 2. Install on the device

For Windows or Ubuntu, use the [npm package](https://www.npmjs.com/package/@devcodex/codex-bridge).

```sh
npm install -g @devcodex/codex-bridge
codex-bridge --version
```

**From source** — With Git installed, run `npm ci` in the repository root instead. Use the [source commands](#commands) from that checkout throughout. Wait until step 4 to start.

### 3. Get a Tunnel ID and a restricted key

1. In [Platform Tunnels](https://platform.openai.com/settings/organization/tunnels), choose the correct organization. Create or select a dedicated Tunnel, check the linked ChatGPT workspace and copy its `tunnel_id`. Creating or editing a Tunnel requires **Tunnels Read + Manage**. Selecting or using it requires **Tunnels Read + Use**.
2. In that organization’s [API keys](https://platform.openai.com/settings/organization/api-keys), create a **Restricted** Runtime key with only **Tunnels Read + Use**. The key owner also needs these rights on the Tunnel. Avoid admin keys and unrestricted keys.

Enter the key only at the local prompt. Keep it and the separate Bridge token (`CODEX_BRIDGE_TOKEN`) out of chat, plugin settings, shell commands, screenshots and logs.

### 4. Start locally

For the first read-only check, you can skip creating a [configuration file](#project). If it exists, confirm the sandbox is `read-only` and review `allowedRoots` before starting.

```sh
codex-bridge start
```

From source, use `npm run start`. The launcher downloads and verifies the Tunnel Runtime if needed. Use a separate Tunnel per device and only one Runtime per Tunnel. When prompted, confirm no other Runtime is using it, type `yes`, then enter the Tunnel ID and Runtime key. The prompt masks the key. Bridge verifies and saves the credentials locally.

Run `codex-bridge status` and `codex-bridge doctor` to check the device. For foreground mode, use `codex-bridge start --foreground` and keep that terminal open. Press Ctrl+C there to stop. Ubuntu background operation requires a user systemd manager and linger.

<a name="connect-codex-bridge-to-chatgpt"></a>

### 5. Connect ChatGPT and run a read-only task

1. In the intended ChatGPT web workspace, open [Plugins](https://chatgpt.com/plugins) → **+** → **Add custom MCP server**. Give it a recognizable name such as **Ubuntu Bridge**. If you see **Apps**, follow your [workspace instructions](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).
2. Set **Connection** to **Tunnel**. Select your Tunnel or enter its ID. Choose **No authentication** in this form. The Runtime adds the `X-Codex-Bridge-Token` header during tool discovery and calls. Bridge checks it locally. Keep Bridge listening on loopback. No public port is needed.
3. Review the warning and tools. If you agree, choose **Create as a plugin**, enable it and select it in a new chat.

<a name="first-task"></a>
<a name="use-it-from-chatgpt"></a>
<a name="first-read-only-task"></a>

**Try this in ChatGPT**

> Which device am I connected to? Run one read-only command there to show the current working directory. Show me the actual path and whether the command succeeded. Leave files unchanged.

Check the device and returned path. With no project configured, Windows and Ubuntu use `workspace` under the data directory below. macOS uses `~/workspace`. A reply that only says “connected” leaves command execution unverified.

<details>
<summary>How can I check the connection if no path comes back?</summary>

Check whether the original task is running, waiting for input or failed. Avoid resending it while the outcome is unclear. Your workspace may allow status checks while restricting task starts.

**Check the connection.** Ask ChatGPT to query `bridge/status` with the status tool discovered on that plugin. Use `codex_runtime_query` when listed. A response of `ready: true` confirms only that the connection is ready.

**Verify execution separately.** Once the previous task has ended and you have permission to start another, ask ChatGPT to use the available start tool (such as `codex_turn_start`) for a read-only check. Use `Write-Output 'BRIDGE-HELLO'` in Windows PowerShell or `printf '%s\n' BRIDGE-HELLO` on Ubuntu or macOS. Verify the actual output `BRIDGE-HELLO`, command exit code 0 and final status `completed` for that same run. [Connection guide](docs/en/windows-workspace.md#first-connection)

</details>

<a name="project"></a>

## Configure a project

With no configuration file, the initial check uses a default workspace. **Starting Bridge from a project folder does not select that project.** Edit `config.json` in the device’s data directory.

| Device | Default data directory |
| --- | --- |
| Windows | `%LOCALAPPDATA%\CodexBridge` |
| Ubuntu | `~/.local/share/CodexBridge` |
| macOS preview | `~/Library/Application Support/CodexBridge` |

Back up an existing file and merge the settings. Open it with `codex-bridge config edit`. The current source creates an empty configuration (`{}`) if the file is missing. Older installations may create a full-access template. If unsure, create the empty file yourself first. The [advanced example](config.example.json) enables `danger-full-access` and automatic review.

Replace the example with your project’s absolute path, such as `D:/Work/demo` on Windows or `/home/alex/demo` on Ubuntu.

```json
{
  "allowedRoots": ["D:/Work/demo"],
  "sandbox": "read-only"
}
```

`allowedRoots` limits working directory selection. The operating system, native sandbox and tools govern actual access.

- **For edits**, set `sandbox` to `workspace-write` when authorized. Even tests that create a cache or build output may fail under read-only access.
- **For internal services**, check the tool and target first. Native commands have no network access in the read-only sandbox. Workspace writes also default to no network access. Enable `workspaceWrite.networkAccess` only for authorized work in write mode. Browser tools have separate access requirements.

In the current source, omit `includeSkillDescriptions` or set it to `true` to request skill descriptions from supported Codex CLI versions. Bridge overrides the native `omit_skill_descriptions` setting from user and project configuration for its Codex App Server process. Descriptions use model context, and Codex may shorten the skill list to fit its budget. Set `includeSkillDescriptions` to `false` to inherit the native setting. Remove this field before rolling back to a Bridge build that predates it.

Resolve active tasks and approvals first. Restart a managed instance with `codex-bridge restart`. For a foreground instance, stop it in the original terminal and start it the same way. Configuration does not reload automatically. Check the working directory and effective permissions again. Then try a project-specific request.

> List the available test commands and uncommitted changes in this project. Leave the files unchanged and skip running tests for now.

<a name="example-from-design-to-review"></a>
<a name="example--check-a-change-against-the-original-requirements"></a>
<a name="development-example--add-json-export-and-keep-csv-as-the-default"></a>

## Development example · Add JSON export

**1. Agree on acceptance criteria.** If available, use Plan mode to discuss the approach.

> Keep CSV as the default. Return JSON only when requested. Empty JSON results must be `[]`. Check the current implementation and tests, list the gaps and propose a plan. Wait for my approval.

**2. Authorize the work.** Verify write access to the project. If you used Plan mode, switch back to Default for execution.

> Follow the approved plan and preserve existing CSV behavior. Add regression tests, fix related failures and retest. List changes, commands, exit codes and unverified cases. Stop before committing or publishing.

<details>
<summary>Completion card · Check the outcome of this run</summary>

When the card says **Turn completed**, choose **Check result in chat** or ask which tests actually ran.

<p align="center"><img src="docs/assets/codex-bridge-complete.png" width="650" alt="All four steps in this run are complete. The result is available in chat."></p>

**Example report**

> Fixed empty orders returning an object. Ran `npm test -- export` with exit code `0`. All three cases passed locally — default CSV, explicit JSON and empty results (`[]`). Verification on the target server is still pending. No commits or releases were made.

</details>

**3. Review the same changes independently.**

> Ask a separate Codex session to do a read-only review against those three rules. First check that it sees the same changes. Focus on existing callers that omit the format. Separate code inspection from tests actually run.

For verification on another device, ask ChatGPT to compare the commit, staged and unstaged changes, and untracked files first. Bridge does not sync code. Count only tests actually run on the target device as evidence for that environment.

<a name="use-cases"></a>

## More use cases

These examples depend on tools, data and permissions already available on the device.

<details>
<summary>Explore nine examples across operations, data, documents and business workflows</summary>

| Area | Try asking ChatGPT |
| --- | --- |
| Server operations | Check disk space, memory and load. Flag unusual usage without restarting services or deleting files. |
| Log analysis | Rank endpoints by timeout count from yesterday’s redacted logs. |
| Website checks | Check guest checkout in our test browser. Stop before placing an order. |
| Files and documents | Compare the local guides with our glossary. List conflicts by file and line. |
| Data analysis | Reconcile orders with the monthly report using our deduplication rules. Omit personal data. |
| E-commerce | Compare the product catalog with the stock export. List mismatched SKUs. |
| Content creation | Group local media by topic and draft a publication schedule. |
| Office and personal work | Find duplicate invoices in the authorized folder. Leave the originals untouched. |
| Internal automation | Use our authorized dashboard to draft a weekly report. Leave business records unchanged. |

</details>

<a name="how-it-fits-with-other-codex-tools"></a>
<a name="where-do-project-context-and-execution-records-live"></a>

## How it works

![ChatGPT coordinates tasks through private connections to Codex sessions on selected devices. Results return for review.](docs/assets/codex-bridge-development.svg)

ChatGPT can draw on available [project materials](https://help.openai.com/en/articles/10169521-projects-in-chatgpt) and [memory](https://help.openai.com/en/articles/8590148-memory-in-chatgpt). Bridge passes text when starting a task or adding instructions. Client, transport and native Codex limits still apply to long inputs. Bridge does not automatically copy chat history, memory or attachments. If Codex needs an original file, provide an authorized path on the device.

Bridge associates tracked tasks with their original device and session. Native sessions and working files stay on the device. New sessions do not automatically share context. Give each participant the same requirements. You can select models and reasoning effort independently for ChatGPT and Codex.

<a name="what-you-can-do"></a>
<a name="follow-the-work-in-chatgpt"></a>
<a name="follow"></a>

## Working with Codex Bridge

### Everyday requests

| Goal | Try asking |
| --- | --- |
| Choose a model | Which models and reasoning levels are available on this device? Just list them for now. |
| Check progress | How far along is the export fix? Do you need a decision from me? |
| Add a constraint | Tell the running export task to preserve the existing file naming rules. |
| Interrupt | Stop this task. Check for commands still running and tell me which files changed. |
| Save a handoff | Save the agreed goal, current changes, remaining work and stopping point for this project. |

Some native questions pause work. Others allow it to continue. Supported clients can display question cards and certain approval forms. Submit your answer explicitly and check whether the original task used it. When personal approval is required, confirm in a local Windows dialog or an interactive foreground terminal. Background instances on Ubuntu and macOS have no interactive terminal. Keep credentials out of cards and chat.

### Execution, progress and reports

- **Continuous work.** Codex can edit, test, fix and retest in one authorized run. Closing its card leaves the task running. New permissions, blockers or scope changes may require a decision.
- **Live progress.** Supported clients can show steps, pending decisions, elapsed time and command results. If there is no checklist, look for recent activity. Progress cards support English and Simplified Chinese. While visible, they normally check every 30 seconds until a final state is confirmed. One card can show up to four runs from distinct sessions on the same device and connection.
- **Overall progress.** For a tracked task with an approved plan saved in its handoff, one read-only card can follow stages and remaining work across runs. The card only displays progress. Even if every step is checked, verify the commands and acceptance criteria.
- **Results.** Eligible cards can request a completion report. Several results from one group may arrive together. Leaving the page can affect refresh and delivery. If a card or message is missing, ask about the original task. A result check starts no new work.

<details>
<summary>Overall task card · What remains after implementation?</summary>

The implementation run above is complete. The full plan shows that independent review is still underway and verification on the target server is pending.

<p align="center"><img src="docs/assets/codex-bridge-plan.png" width="700" alt="Two of four stages are complete. Independent review is underway and target verification is pending."></p>

</details>

<details>
<summary>Advanced integration · Three stages with explicit approval</summary>

The default Tunnel uses `/mcp`. Clients that maintain sessions and handle server-initiated confirmation forms can connect separately to `/mcp/plan`. Three registered sessions on the same device handle implementation, independent read-only review and verification in order. Bridge checks the specified files, agreed commands and review verdict. The plan card advances automatically only while visible, online and within the session deadline. After stopping future stages, check any work already in progress. Final acceptance stays with you.

</details>

### Returning tomorrow or in another chat

> Find yesterday’s export task on the original device. If several match, let me choose. Check the changes, test results and outstanding work without running it again.

Saved handoff summaries help a new chat find unfinished work. Check the original history to verify results. Archived tasks retain their records and do not automatically resume. A summary grants no new permission. An empty search cannot establish that nothing ran. Where supported, you can also read the existing goal of a native session.

<a name="use-multiple-devices"></a>

**Multiple devices.** Give each device a separate Tunnel and private plugin, such as **Windows Bridge** or **Ubuntu Bridge**. If several devices qualify, confirm the device and directory. Tracked tasks stay with their original device and session. If that device goes offline, wait for it to reconnect. Ask for a summary across devices in the conversation.

**Session management.** Filter sessions by directory, status or idle time. Preview the selection before confirming release. Releasing idle sessions affects other chats on the connection and preserves files, task bindings and history. [Session management](docs/architecture.md#release-and-resume-a-thread)

<details>
<summary>Session resources · Check the directory and last activity before release</summary>

The JSON export session appears as an idle candidate. Check whether anyone still needs it before selecting it and previewing the release.

<p align="center"><img src="docs/assets/codex-bridge-sessions.png" width="700" alt="The JSON export session is an idle candidate. No session is selected."></p>

</details>

<a name="use-chrome-devtools-mcp-for-browser-tasks"></a>
<a name="optional-browser-tasks"></a>

### Check a website on your device

Configure Chrome DevTools MCP under the same account and environment as Codex. Use a dedicated visible Chrome profile when you need to see the page, or an isolated headless browser for unattended checks. Windows also supports registering and managing dedicated Chrome. Recheck tabs and page content after reconnecting.

A dedicated profile does not automatically inherit your personal browser sign-ins. Site restrictions still apply. Standard connections offer no remote page takeover or sign-in handoff. [Browser setup and support](docs/support-matrix.md#browser)

<a name="commands"></a>
<a name="stop-upgrade-or-uninstall"></a>

## Common commands

| Action | Global installation | Source checkout |
| --- | --- | --- |
| Start | `codex-bridge start` | `npm run start` |
| Replace credentials and start a stopped instance | `codex-bridge configure` | `npm run configure` |
| Check status | `codex-bridge status` | `npm run status` |
| Diagnose | `codex-bridge doctor` | `npm run doctor` |
| View logs | `codex-bridge logs` | `npm run logs` |
| Edit configuration | `codex-bridge config edit` | `npm run config:edit` |
| Check login startup | `codex-bridge autostart status` | `npm run autostart -- status` |
| Restart | `codex-bridge restart` | `npm run restart` |
| Stop | `codex-bridge stop` | `npm run stop` |

Use the original installation and configuration for each instance. For a custom path, use `codex-bridge status --config "./bridge-config.json"` or `npm run status -- --config "./bridge-config.json"`.

<a name="candidate-update"></a>
<a name="npm-upgrade"></a>
<a name="110-upgrade-and-rollback"></a>
<a name="cli-update-in-120"></a>
<a name="historical-110-upgrade-and-rollback-example"></a>
<a name="upgrade-or-remove-the-installed-package"></a>
<a name="how-do-i-upgrade-roll-back-or-uninstall"></a>

### Upgrade a global installation

<details>
<summary>Check for updates, upgrade or roll back</summary>

Check with `codex-bridge update --check`. For a global npm installation that supports self-updates, back up the configuration, resolve pending tasks and approvals and disable login startup if enabled (`codex-bridge autostart disable`). Use the original launcher and configuration to stop each affected instance before changing packages. If you cannot confirm it stopped, pause the upgrade. Run `codex-bridge update`, restore login startup if previously enabled (`codex-bridge autostart enable`) and start the intended instances. Check the running build with `codex-bridge status`, refresh the plugin tools and repeat the [read-only task](#first-task).

For rollback, check configuration compatibility, verify the target using the [rollback guide](docs/support-matrix.md#rollback) and confirm the downgrade locally. Source users update through Git. Restarting alone uses local files. [Update and recovery](docs/support-matrix.md#candidate-update) · [Uninstall and historical npm examples](docs/support-matrix.md#npm-upgrade)

</details>

## FAQ

**Why test from ChatGPT if local checks passed?** `doctor` checks configuration, sign-in status, platform dependencies and service connectivity. On Windows it also checks selected browser and Windows MCP settings. It cannot verify workspace dispatch or website actions.

**Why can I check status but not run a task?** The workspace may allow queries while restricting task starts. Check the selected plugin’s tools and permissions. Keep the local sandbox and approval settings in place.

**Why is the Tunnel missing, or why do I see HTTP 403?** Check the organization, workspace association and Tunnel permissions for both the operator and key owner. Check outbound access to `api.openai.com:443` and run local diagnostics.

**Where did my report go?** Ask for the saved path on the original device. You can set `tempArtifactsDir` for temporary files. Write permissions still apply. For a file you want to open elsewhere, use your usual authorized transfer method.

**Can I continue if the device goes offline?** You can keep discussing the work in ChatGPT. Wait for the device to reconnect before checking the original task. Bridge makes a limited number of recovery attempts after a native service disconnect. A restored connection cannot establish that a task resumed or finished. Check the original history, running commands and file changes before retrying.

<a name="support-and-documentation"></a>
<a name="more-documentation"></a>
<a name="contribute-and-license"></a>

## Documentation and license

[Support matrix](docs/support-matrix.md) · [Architecture](docs/architecture.md) · [Changelog](CHANGELOG.md) · [Releases](https://github.com/devcodex-labs/codex-bridge/releases) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

Codex Bridge uses the [MIT License](LICENSE). The separately distributed [OpenAI Tunnel Runtime](https://github.com/openai/tunnel-client) has its own [Apache license](https://www.apache.org/licenses/LICENSE-2.0).
