# Changelog

## Unreleased

## 1.2.0

- Add read-only defaults for newly created configuration files, restart ownership checks, a macOS launcher candidate and an update command for eligible global npm installations.
- Preserve task bindings near capacity. Add scoped handoff summaries, conditional saves, turn checklists and optional host-reported overall progress. Keep one writer per task and reconcile unknown outcomes before proceeding.
- Let an eligible v2 progress card request one read-only report when a scheduled check verifies a native terminal status of `completed`, `failed` or `interrupted`. Delivery depends on the host.
- Clarify host review, stage model selection, first connection and release verification. Live host and platform acceptance remains separate.
- Defer page takeover, sign-in handoff and mobile takeover. Keep the scoped page implementation available to isolated tests.

- 首次创建配置文件时保留只读默认值，重启前核对归属，新增 macOS 候选启动器和适用于合格 npm 全局安装的更新命令。
- 接近容量上限时保护已有任务绑定。新增限定范围的交接摘要、条件保存、本轮步骤和可选的宿主上报整体进度。每个任务仅由一方写入，结果不明先对账。
- 符合条件的 v2 进度卡可在定时检查核实原生轮次终态为 `completed`（完成）、`failed`（失败）或 `interrupted`（中断）后请求一次只读汇报。消息送达取决于宿主。
- 补充宿主复审、阶段选模、首次连接与发布核验说明。真实宿主与各平台验收单独进行。
- 延期页面接管、本人登录交接和手机接管。保留限定范围的页面接管实现供隔离测试使用。

## 1.1.2

- Scope MCP App progress to the original Connector, admission and Turn. Distinguish current native activity, prior evidence and unknown states. Show only verified native plans and clear prior steps when the native plan is explicitly empty.
- Use text for verified terminal results and support read-only follow-up without dispatching work. The progress card distinguishes its last verified read from the next scheduled check. Its conversation refresh asks for a concise, evidence-based report in the user's language. Document how hosts, Codex and Bridge share responsibility for review and acceptance.
- Align the bilingual progress, approval and resource cards with the shared design. Honor supported host theme and typography settings, with local font fallbacks and consistent control spacing and focus.
- Show short native question choices directly and longer lists in a compact selector. Let users explicitly include optional form fields. Distinguish unsent answers, unknown submission outcomes and retained receipts. A verified forwarded reply can request one scoped read-only status update when the host supports it. Allow decisions still require independent local confirmation.
- Improve Thread resource browsing and filtering. Require all pages of the exact fixed selection to be read before enabling release confirmation. Show the effect on other chats and distinguish each release outcome, including unknown and unsent operations.
- Clarify the allowed fields for each Task Registry action, including the optional device check. Invalid action parameters return fixed guidance without echoing input values.
- Improve recovery for opt-in managed Dedicated Chrome after cancellation, browser close and MCP reconnection. Add opt-in test diagnostics for the Windows loopback listener probe and retain its existing 15-second timeout.
- Windows and Ubuntu regression and isolated native App Server smoke passed on the pre-release source baseline. The historical listener failure did not recur in that run and its cause remains unverified. Real-host message delivery, Android refresh, real approval and form flows, and Ubuntu end-to-end acceptance remain pending.

- MCP App 进度绑定原 Connector、接入代次和 Turn，区分当前原生活动、历史证据与未知状态。只展示已核实的原生计划，原生计划明确为空时清除旧步骤。
- 已核实的终态可用正文汇报，只读追踪不会派发任务。进度卡区分上次已核实查询与下次计划检查。对话刷新按用户语言请求基于证据的简洁汇报。文档明确宿主、Codex 和 Bridge 在复审和验收中的职责。
- 进度、审批和资源双语卡片采用统一视觉规范，使用受支持的宿主主题和字体设置，保留本地字体回退，并统一控件间距与焦点样式。
- 原生问答直接展示较少的选项，较长列表用紧凑选择器。表单选填字段由用户明确纳入。区分回答未发送、提交结果未知及留存回执。宿主支持时，已核实的转发可请求一次同作用域只读查询。批准仍需独立本机确认。
- 改善会话资源浏览与筛选。固定释放目标的所有分页均已核对后才允许确认。显示对其他对话的影响，并区分逐项释放结果，包括未知和未发送。
- 明确任务登记表各操作可用的字段，以及可选设备核对。参数无效时返回固定指引，省略输入值。
- 改善显式启用的托管 Dedicated Chrome 在取消、浏览器关闭和 MCP 重连后的恢复。在 Windows 回环监听探针加入按需启用的测试诊断，保留现有 15 秒超时。
- 发布前源码基线已通过 Windows 和 Ubuntu 回归及隔离原生 App Server 冒烟测试。该轮未复现历史监听故障，根因仍未核实。真实宿主消息送达、Android 刷新、实际审批和表单流程、Ubuntu 端到端验收仍待验证。

## 1.1.1

- Allow an explicitly new task to use its selected, verified device when another connector is offline or its task ownership is unknown. Existing bindings and unresolved native writes keep their original device and Thread.
- Add opt-in managed Dedicated Chrome for Windows. A demand-start Windows task keeps a dedicated profile available across MCP sessions. The feature is off until configured. Independent review and live acceptance are pending.
- Retry transient npm registry reads in the release workflow after publishing. Keep the frozen tarball size and digest checks.
- 对于明确新建的任务，即使其他 Connector 离线或任务归属未知，仍可派往选定且已核验的设备。已有绑定及结果未知的原生写入继续沿用原设备与 Thread。
- Windows 新增可选的托管 Dedicated Chrome。按需启动的任务计划可在多个 MCP 会话间沿用专用 profile，显式配置后才启用。独立复审和真实环境验收仍待进行。
- 发布工作流在 npm 发布后重试暂时失败的 registry 读取，继续核验冻结包的大小及摘要。

## 1.1.0

- Show actionable Codex errors in progress, events and history, including how to sign in again when authentication fails.
- Preserve the original device and Thread when resuming work. Block new-task routing when an anonymous connector might own the task and retain known ownership when its directory is unavailable.
- Report Codex CLI authentication status in Doctor without exposing CLI output. On Windows, Doctor can make one bounded read from a configured Chrome IPv4 loopback CDP endpoint. A response does not establish profile identity or native MCP operation.
- Keep progress errors through pagination, event loss and Thread isolation. Preserve the event order and Turn scope during recovery. Progress continuations renew for 30 minutes on refresh. When current status becomes unknown, show prior verified terminal evidence as history.
- Prefer host choices and existing native request cards, with text fallback. The bilingual progress card sends scoped action intents when the host advertises message support. Acknowledgement does not establish native execution or approval.
- The progress card's bottom refresh button can request a new read-only report in the conversation when the host supports text messages. The top button and the 60-second timer still refresh the card in place.
- Replace the admitted-Thread cap with a configurable release suggestion at 32 by default. Keep a separate 32-slot budget for pending or unconfirmed admissions and a 32 MiB event-content budget.
- Fix Bridge startup so it uses the configured Thread release threshold. The Ubuntu CI job now also exercises isolated native App Server startup, alongside the existing Windows smoke check.
- Inspect paged Thread resources and confirm fixed release previews for up to 1000 targets. Release uses independent bounded receipts, checks admission generations, and lets users close terminal results. Scoped pending and terminal receipts retain their original generation.
- Real-host message delivery, cross-card rendering, native approval and Ubuntu end-to-end operation still need acceptance on this version. Earlier evidence applies to its recorded builds.
- 在进度卡片、事件和历史记录中显示可操作的 Codex 错误提示。认证失败时说明如何重新登录。
- 续接沿用原设备与 Thread。匿名 Connector 可能持有任务时阻断新建；原目录不可用时保留已知归属。
- Doctor 归一化显示 Codex CLI 登录状态，不披露命令输出。Windows Doctor 对配置的 Chrome IPv4 回环 CDP 端点做一次有界读取。端点响应不能证明 profile 归属或原生 MCP 操作可用。
- 分页、事件丢失或 Thread 隔离时保留进度错误，恢复时保留事件顺序及 Turn 作用域。进度续读凭证刷新时续期 30 分钟。当前状态未知时，将上次核实的终态证据标为历史。
- 优先使用宿主选项和现有原生请求卡，支持文字降级。双语进度卡在宿主声明支持消息时发送绑定作用域的意图。宿主确认收到不代表原生执行或审批。
- 宿主支持文本消息时，进度卡底部的刷新按钮可请求在对话中生成新的只读进度汇报。顶部按钮和 60 秒定时刷新继续原地更新卡片。
- 已接入 Thread 取消硬上限，默认达到 32 时建议释放且可配置。待确认或未确认接入保留独立的 32 槽风险预算，事件内容预算为 32 MiB。
- 修复 Bridge 启动时读取会话释放提醒阈值的问题。Ubuntu CI 新增隔离的原生 App Server 启动冒烟检查，Windows 保留现有检查。
- 支持会话资源分页和最多 1000 个目标的固定释放预览，使用独立有界回执、核对接入代次，并可关闭终态结果。绑定代次的在途及终态回执保留原代次。
- 本版仍待真实宿主消息回传、跨卡渲染、原生审批及 Ubuntu 端到端验收。既有证据仅适用于记录中的构建。

## 1.0.6

- Route work across devices with dedicated Tunnels. Select an eligible device automatically when the choice is clear, and preserve the original device and Thread when resuming a task.
- Allow Thread working directories beneath configured roots after resolving their real paths.
- Use the installed Codex Bridge CLI in the English and Chinese READMEs and platform guides.
- 支持使用独立 Tunnel 在多台设备间派发任务。能确定设备时自动选择，续接时保留原设备和 Thread。
- Thread 可使用授权根目录的下级目录，Bridge 按实际路径核对目录归属。
- 中英文 README 和平台指南统一使用安装版 Codex Bridge 命令。

## 1.0.5

- Forward credential-free proxies to Codex task shells by default when the sandbox allows networking. Preserve `NODE_EXTRA_CA_CERTS` for Node.js HTTPS clients and keep authenticated proxies scoped to the opted-in App Server.
- Document Chrome DevTools MCP setup and the verified headless browser task in the README.
- 当沙箱允许联网时，默认向 Codex 任务 Shell 传递无凭据的代理。保留 Node.js HTTPS 客户端的 `NODE_EXTRA_CA_CERTS`，含凭据的代理仅在显式启用后传递给 App Server。
- 在 README 中补充 Chrome DevTools MCP 接入步骤和已验证的无头浏览器任务。

## 1.0.4

- Add an opt-in proxy for the native Codex App Server and exclude forwarded proxy variables from newly started and resumed Thread shells.
- 支持按需为原生 Codex App Server 启用代理，并从新建和续接 Thread 的 Shell 环境中排除传递的代理变量。

## 1.0.3

- Use the same npm launcher on Windows and Ubuntu. First-time startup and explicit configure verify and save Tunnel credentials, with a masked Runtime Key prompt, then continue into startup. Windows keeps current-user background mode; Ubuntu uses systemd user services or an explicit foreground choice.
- Diagnose invalid workspace paths and native Codex separately. On Linux, skip Windows shims and broken PATH candidates, verify the actual Volta target, and offer a verified Linux Codex download from an interactive terminal.
- Keep task-to-Thread bindings across Bridge restarts with create-only binding, revision-checked updates and archive. Hosts look up the task before dispatch and preserve its existing Thread.
- Require the standard progress card for long asynchronous tasks. Refresh Progress reads the original Turn, including available plan, timing and verified execution evidence.
- Document npm commands for source checkouts and the ChatGPT Plugins flow for Secure MCP Tunnel.
- Windows 和 Ubuntu 使用统一的 npm 启动命令。首次启动或显式配置时，Runtime Key 用星号遮罩输入。验证并保存 Tunnel 凭据后继续启动。Windows 保留当前用户后台模式，Ubuntu 使用 systemd 用户服务或经用户确认的前台模式。
- 分别诊断无效工作目录和原生 Codex。Linux 跳过 Windows shim 和损坏的 PATH 候选，核验 Volta 的真实目标，并可在交互终端下载经校验的 Linux Codex。
- 持久化任务到 Thread 的绑定。支持只创建绑定、按修订号更新和归档。Host 派发前先查询并沿用已有 Thread。
- 长任务异步派发后显示标准进度卡片。点击「刷新进度」只读原 Turn，显示可核实的计划、耗时和执行证据。
- 补齐源码 checkout 的 npm 命令与 ChatGPT Plugins 的 Secure MCP Tunnel 配置示例。

## 1.0.2

- Clarify installation, first-time setup and troubleshooting in the English and Chinese user guides.

## 1.0.1

- Prepare public npm distribution as `@devcodex/codex-bridge`, with the `codex-bridge` Windows CLI. Document manual source startup for the cross-platform Node.js core.
- Verify one immutable tarball before tag-driven npm and GitHub publishing. npm uses Trusted Publishing, with no long-lived token.
- 以 `@devcodex/codex-bridge` 准备 npm 公开分发，保留 `codex-bridge` Windows CLI，补充跨平台 Node.js 核心的源码手动启动说明。
- 从稳定版本标签核验同一份 tarball，再通过可信发布提交 npm 和 GitHub。

## 1.0.0

- Document the approved fixed-source and offline Windows installation paths. That release was distributed on GitHub.
- Add the Windows launcher and installed CLI configuration workflow, including the advanced-template editor, bundled lock and package identity checks.
- Check the pinned Tunnel Runtime identity and local health before reusing its readiness or saving credentials.
- Keep native terminal durations stable, retain verified plan steps, and refresh scoped progress without resubmitting work. Document the measured H03 and H04 host results separately from deferred acceptance.
- Show bounded approval previews and require independent local confirmation before forwarding supported accept decisions.

- Ship the `1.0.0` package metadata and document installation from a verified Git checkout.

- Add an optional read-only Chat progress card for a verified Codex Turn, with manual refresh, scoped native events and plans, and terminal state.
- Give the progress and approval cards a shared bilingual design with light and dark themes, and show verified blocking questions separately from approvals.

- Present Bridge as the development collaboration link between ChatGPT Chat and local Codex. The first release was `v1.0.0`.
- Discover native models and reasoning efforts, set them on `turn/start`, and use Plan or Default when the installed schema supports native collaboration presets.
- Forward scoped native Plan questions and validated user answers through the existing receive and respond tools, separately from approvals.
- Keep verified blocking questions open without the approval deadline, reserve queue slots for approvals, and report scoped reasons when questions cannot be forwarded.
- Declare the Codex Bridge source code under the MIT License.
- Add English and Simplified Chinese approval card labels, with in-place language switching that preserves native previews and form input.
- Run all maintained Node suites once through `npm test` in local development and CI. Keep the Windows launcher and native smoke as separate checks.

- Document the Bridge and native Codex responsibilities, installation and Windows operations, supported environments, recovery, and approval behavior in English and Simplified Chinese.
- Move the G01 marker-only procedure to maintainer documentation. Replace native correlation IDs and host paths in the current historical evidence with placeholders.
- Add contribution and private vulnerability reporting guidance and clarify the private development package description.
