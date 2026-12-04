# Codex Bridge

[English](README.md) · [Windows 配置](docs/windows-workspace.md) · [架构](docs/architecture.zh-CN.md) · [支持矩阵](docs/support-matrix.zh-CN.md)

## 让 ChatGPT 与本机 Codex 协作开发

Codex Bridge 是连接 ChatGPT Chat 与本机 Codex 的协作开发桥梁。ChatGPT Chat 负责理解需求、讨论架构、质疑方案、规划任务、审查代码和协助决策。本机 Codex 访问真实仓库、修改代码并执行命令、测试、构建和 Git 操作。Bridge 把任务传到授权范围内的 Codex，再将进度、事件、结果、审批和恢复信息返回 ChatGPT。

信任边界是单个可信本机操作者和共享的私有 ChatGPT Connector。执行、原生审批、文件沙箱和网络限制由 Codex App Server 与操作系统负责。Bridge 固定并验证原生策略，不提供第二个 Agent Loop、执行引擎、任务管理器或 OS 沙箱。[架构](docs/architecture.zh-CN.md)

## Windows 11 快速开始

1. **安装获准构建。** 使用 PowerShell 7.2+、带 npm 的 Node.js 22.13+ 以及已安装并登录的本机 Codex CLI。选择[固定 Git checkout](#在-windows-11-启动-bridge)（Git 须在 PATH 中）或[经批准的离线包](#在-windows-安装获准的离线包)。npm 包仍为私有，尚未公开发布。
2. **选择配置。** 不指定文件且默认用户配置不存在时，Bridge 使用 `%LOCALAPPDATA%\CodexBridge\workspace`，配置为 `read-only`、`on-request`、审批人 `user`，新 Thread 推理强度为 `high`。高级模板 [config.example.json](config.example.json) 使用 `danger-full-access`、`on-request`、审批人 `auto_review` 和 `high`，允许 Codex 使用当前用户的文件与网络权限。将已存在的绝对目录填入 `allowedRoots`，Bridge 校验 Thread 的精确规范 `cwd`。仅在受支持时显式覆盖为 `xhigh`。安装版 `config edit` 在缺文件时创建高级模板，保留已有文件。启动前请核对并保存所选策略。
3. **在本机启动。** 使用下表对应命令。显式选用配置时，编辑、启动、配置凭据和诊断均使用同一个 `--config` 路径。仅在本机提示中输入已有的 Tunnel ID 和 Runtime Key。配置凭据的命令可能启动 Bridge 和 Tunnel。
4. **通过已有且获授权的私有 ChatGPT Connector 连接。** 需要预先开通对应的私有 Tunnel，Bridge 不负责开通两者。运行对应的 doctor，再请 ChatGPT 调用 `bridge/status`，确认 `ready: true`。安装、包身份核验和真实宿主连通是不同检查。
5. **运行第一个只读任务。** 请 ChatGPT 在 Bridge 显示的精确已授权工作目录中新建 Codex 任务，运行 `Write-Output 'BRIDGE-HELLO'`，核对 Turn 已完成并返回该标记。

| 安装方式 | 启动与诊断 | 配置 |
| --- | --- | --- |
| 固定源码 checkout | `npm run start`、`npm run doctor` | 在本机编辑所选 JSON 文件。Tunnel 凭据使用 `npm run start:configure`。 |
| 获准的离线包 | `codex-bridge start`、`codex-bridge doctor` | JSON 使用 `codex-bridge config edit`，Tunnel 凭据使用 `codex-bridge configure`。 |

## 在 Windows 11 启动 Bridge

将 Git 加入 PATH，使用 PowerShell 7.2 或以上、带 npm 的 Node.js 22.13 或以上及已安装并登录的本机 Codex CLI。需要已有且经授权的私有 ChatGPT Tunnel 和 Connector。仓库不提供这两项的开通流程。[支持矩阵](docs/support-matrix.zh-CN.md)

从 Git checkout 安装，固定到已核准的完整提交 SHA 或已发布的版本标签。GitHub 自动生成的源码归档缺少 Git 元数据，无法为 Windows doctor 提供可核验的构建身份。

```powershell
git clone --no-checkout https://github.com/devcodex-labs/codex-bridge.git
Set-Location codex-bridge
$bridgeRef = Read-Host '已核准的完整提交 SHA 或已发布的版本标签'
git switch --detach $bridgeRef
git rev-parse HEAD
```

检出成功后，确认显示的提交与核准构建一致，再在该目录运行以下命令。

```powershell
npm run start
```

启动器按需安装锁定的 npm 依赖，校验并缓存官方 Tunnel Runtime-only v0.0.21 二进制文件，生成本机通信令牌，并在独立控制台启动 Bridge。Runtime-only 部署的端到端兼容性尚未完整验收。Bridge 在 PATH 或 Windows npm 安装中查找原生 Codex，用同一可执行文件生成 schema 并启动其自有的 stdio App Server。

- **首次连接**输入已有的 ChatGPT Tunnel ID 和 Runtime Key。启动器遮蔽 Key，确认本次启动的 Runtime 完成一次 control-plane poll 后，使用 Windows DPAPI 把 Key 保存到 `%LOCALAPPDATA%\CodexBridge\instances\<instance-id>\tunnel.local.json`，供后续启动复用。`npm run start:configure` 可输入替换凭据。验证失败时保留原有文件。环境变量提供的凭据仅作用于本次启动。
- **默认配置**使用 `%LOCALAPPDATA%\CodexBridge\workspace`、`read-only` 与 127.0.0.1:8765。默认启动无需配置文件。
- **项目配置** `config.example.json` 是高级模板。将 `allowedRoots` 中的占位符替换为已存在的绝对目录。将 `tempArtifactsDir` 改为本机绝对路径，或删除该字段。模板启用 `danger-full-access`，Codex 可使用当前 Windows 用户的文件和网络权限。`allowedRoots` 限定会话的精确 `cwd`。将填写后的模板复制到 `%LOCALAPPDATA%\CodexBridge\config.json`，或在仓库根保留个人 `config.json`，用 `npm run start -- --config .\config.json` 显式选用。旧 `config.local.json` 也可用 `--config` 选用。省略显式配置且默认路径无文件时，Bridge 使用 `%LOCALAPPDATA%\CodexBridge\workspace` 并以 `read-only` 启动。[配置模板](config.example.json) · [Windows 配置](docs/windows-workspace.md)
- **临时产物**可设置仅用于建议路径的 `tempArtifactsDir`，例如 C:/path/to/artifacts。`thread/start`、`thread/read` 和 `thread/resume` 的成功回执可在 result 同级返回该 Thread 稳定的 `artifactDirectory`。[产物路径](docs/windows-workspace.md#指定任务产物的位置)
- **重启 Tunnel**在启动器窗口按 Ctrl+C，再在同一终端运行启动命令。启动器会尝试复用仍运行的 Bridge 和其令牌。停止 Bridge 需在 Bridge 自己的窗口按 Ctrl+C。
- **审批**默认 `approvalPolicy`: "`on-request`" 与 `approvalsReviewer`: "user"。由选定的 Bridge 配置文件控制，入口均拒绝旧的 --web-approvals。原生自动审查用 `on-request` + `auto_review`，只覆盖符合条件的请求。[Windows 配置](docs/windows-workspace.md#配置审批联网和新会话模型)
- **网页审批**直接展示有界预览，支持 English 和简体中文。卡片展示操作位置、符合策略的网络目标、文件路径及变更类型和受支持的非敏感表单字段。允许请求需要在本机 Bridge 窗口独立确认。权限追加和 URL 授权仅提供拒绝路径。[审批配置与验收](docs/windows-workspace.md#在-chatgpt-会话里处理审批)

Runtime 就绪后刷新已有私有 Connector。Bridge 提供 `codex_query`、`codex_call`、`codex_receive` 和 `codex_respond`。Chat 客户端可以通过 `codex_progress_read` 只读查询 Turn 事实，按需调用 `codex_progress_card` 展示。启用网页审批时，通过 `codex_approval_card` 直接查看预览和可用决定，无须输入配对码。点击「批准一次」后等待本机确认，Bridge 仅在确认成功并复核请求后转发允许。部署更新后在 ChatGPT 刷新插件，核对 `codex_approval_card`、`codex_approval_read` 与 `ui://codex-bridge/approval-v4.html`。

本机令牌用于 Runtime 向 Bridge 认证，远端访问由私有 Connector 控制。手工启动可设置独立随机 `CODEX_BRIDGE_TOKEN`，运行 node src/index.mjs [local-configuration.json] 并独立启动 Runtime。[官方 Runtime-only 二进制](https://github.com/openai/tunnel-client/releases/tag/v0.0.21)

Bridge 用环境变量白名单启动 Codex，包括路径、home、临时目录、区域设置和 Codex 目录。控制面 key、Bridge 令牌和模型 API key 不传入原生子进程。依赖启动 shell 任意环境变量的工具可能表现不同。

审批句柄最长有效 120 秒，届时若请求仍待处理，Bridge 尝试拒绝。Codex 可以先结束请求。终端确认等候最多 20 秒，且不超过句柄剩余时间。网页每次宿主工具调用等候最多 25 秒。发送决定后超时表示结果未知，先查询请求或原生状态。这些窗口约束审批和界面调用，Turn 按原生行为运行。

在另一个 Windows 终端按安装方式运行 `npm run doctor` 或 `codex-bridge doctor` 检查 CLI、Bridge 和本机 Tunnel Runtime。结果包括已加载的默认模型与推理等级。所有检查通过返回 0；检查失败或部署身份告警返回 1。用 ChatGPT 中的 `bridge/status` 检查端到端连接。

如显式使用仓库中的个人配置，从同一目录执行：

```powershell
npm run start -- --config .\config.json
npm run doctor -- --config .\config.json
```

## 高级集成参考

### 调用和观察

1. 使用 `codex_query` 调用 {"method":"`bridge/status`"}，记录就绪状态、Codex 版本、`epoch` 和可用方法。发现工具和读取状态不会新建 Thread。
2. 通过 `codex_call` 发送当前 `expectedEpoch`、新 `requestKey`、`method: "thread/start"` 和 `params: {cwd: "<authorized directory>"}`。已加载的 Thread 可先以 `thread/read` 和 `includeTurns`: false 读元数据。使用原生 Thread ID 与新 key 执行 `turn/start`。需要写临时文件时，在任务原文注明用户指定位置或 `artifactDirectory`，并让 Codex 验证文件存在。写入仍受本机策略控制。
3. 用 `codex_receive` 读取指定 Thread 的事件与游标；pending RPC 使用 `rpcId`。检查原生终态和状态。可在后续 Chat 轮次用同一 Thread ID 和游标跟进长 Turn。单次等待最多 30 秒。
4. 遇到 gap、截断或结果未知时，通过原生历史核对。同一 key 的保留仅限本 `epoch`。避免重放未知结果或已过期的写入。查找或恢复未接入 Thread 要求已安装 schema 提供账户作用域字段。
5. `turn/steer` 需要 `expectedTurnId`，`turn/interrupt` 需要显式 `turnId`。`codex_respond` 需要该 Thread 待处理的句柄和原生决定。回复后检查原生事件或 Turn 状态。
6. 隔离验收中，受控的原生断连应暂时显示 ready: false，恢复成功后在同一监听地址提供新 `epoch`。查询原生历史后再显式恢复空闲 Thread。验收记录原代、新代、关闭确认与恢复状态。

Bridge 使用一个原生进程承载多个 Thread，通信记录容量有限。[历史验收记录](https://github.com/devcodex-labs/codex-bridge/blob/main/docs/evidence/R2-verification.md)

### 选择模型、推理强度与协作模式

在 ChatGPT Chat 派发任务前，用当前 epoch 查询 `model/list`。按每个模型返回的 `supportedReasoningEfforts` 选择有效组合。`includeHidden` 默认为 `false`，需要分页时使用 `cursor` 与 `limit`。模型可用性以原生 Codex 返回为准。

普通执行可在 `turn/start.params` 中传入 `model` 和 `effort`。省略时继承 Thread 的当前设置。显式设置会用于当前 Turn，并成为同一 Thread 后续 Turn 的默认值。`turn/steer` 不接受这两个覆盖字段。本机的 `defaultModel` 与 `defaultReasoningEffort` 仍用于新建 Thread。

若 `bridge/status.methods` 包含 `collaborationMode/list`，可用空参数查询 Codex 的 Plan 和 Default 预设。Plan 是协作模式。以原生预设为参考，从 `model/list` 选择模型和该模型支持的推理强度。比如使用当前 epoch、新请求 key 和下列 `params` 派发 `turn/start`，之后通过 `codex_receive` 跟进原生事件与结果。

```json
{
  "threadId": "<native-thread-id>",
  "input": [{ "type": "text", "text": "检查仓库并拟定测试计划。" }],
  "collaborationMode": {
    "mode": "plan",
    "settings": { "model": "<selected-model>", "reasoning_effort": "<supported-effort>" }
  }
}
```

嵌套 wire 字段是 `reasoning_effort`。Bridge 补入 `developer_instructions: null`，由 Codex 使用内置模式指令。可用顶层 `model` 或 `effort` 补齐缺失的嵌套值，两处都传时必须一致。原生 Codex 优先采用 `collaborationMode`，因此传入模式时，Bridge 只发送归一化后的模式对象。显式使用 `mode: "default"` 退出 Plan。省略模式时，Codex 沿用当前 Thread 的模式。Plan 仍受现有沙箱和审批策略限制。

### 可选 Chrome MCP

原生 Codex 可用 `chrome_dedicated` 执行普通浏览器任务，用 `chrome_headless` 执行明确要求隔离且无需人工交互的任务。Windows doctor 只读核对本机 Codex MCP 清单和匹配条目。原生工具发现及浏览器运行状态须另行验收。显式注册前先核对本机配置预览和同名冲突。[Windows Chrome MCP 配置与诊断](docs/windows-workspace.md#可选-chrome-mcp)

### 协作说明与 Goal 元数据

MCP 初始化响应提供给宿主的建议，说明如何选择能力，以及宿主、Codex 与 Bridge 如何分工。真实宿主对这段说明的处理仍待验收。

如果 `bridge/status` 列出 `thread/goal/get`，可用 `codex_query` 传入当前 epoch 和已接入的 `threadId`，只读查询原生 Goal 状态、预算和用量。Bridge 省略目标原文。Goal 是有独立生命周期的 Thread 级持久状态。Bridge 暂未开放 Goal 写入和原生 Review 派发。隔离原生 POC 已验证暂停 Goal 的元数据和清除，真实 Goal 与 Review 执行仍待验收。

### 回答原生 Plan 问题

H04 在本次 ChatGPT 宿主回答了原生问题，同一 Turn 正常完成。实测结果与客户端范围见[支持矩阵](docs/support-matrix.zh-CN.md)。

`bridge/status.result.userInput` 为 `true` 时，`codex_receive` 可在 `pendingRequests` 中返回已核实 Turn 的 `item/tool/requestUserInput`。向用户展示原生问题与可选项，等用户明确回答每个问题。不要猜测答案、自动选择推荐项或索取凭据。需要授权时，走独立的原生审批流程。

用同一 `epoch`、`threadId` 和 `requestHandle` 调用 `codex_respond`。例如问题 ID 为 `path`，用户选择标签 `Tests`，则发送 `result: {"answers":{"path":{"answers":["Tests"]}}}`。问题 ID 与选项标签须原样填写。可用第二个字符串 `"user_note: <文本>"` 追加说明。`isOther` 为真时可填 Codex 的额外选项 `"None of the above"`，可附说明；无选项时仅填一条 `"user_note: <文本>"`。Bridge 拒绝秘密问题、可识别凭据和无法原样传递的文本。不要在答案中填写凭据。

取消时只传 `error: {"code":-32000,"message":"Cancelled by user"}`。已核实的阻塞式问答返回 `expiresAt: null`，等待明确回答、取消、原生请求解决、Turn 结束，或失去已核实的作用域或连接。非阻塞式问答和等待核实 Turn 回执的问答受 Bridge 两分钟限制。到期会返回原生错误，不发送空答案，也不模拟 Codex TUI 的倒计时。队列总容量 16 个，问答最多占 8 个。重连后先在当前 epoch 中读取待处理清单。新 epoch 会使旧句柄失效。回执为 unknown 时先核对状态再继续。

作用域内的 `bridge/userInputUnavailable` 事件会报告 `unsafeQuestion`、`capacity` 或 `expired` 等原因。先向用户说明并核对原生 Turn 状态，事件不含题目和答案原文。凭据过滤为尽力处理。 [架构](docs/architecture.zh-CN.md#thread事件和审批)

### 在 Chat 中跟进 Turn

`turn/start` 成功后，或通过原生历史确认已接入 Thread 中的某个 Turn 后，可按需调用 `codex_progress_card`，传入准确的 `epoch`、`threadId` 和 `turnId`。Turn ID 取自 `turn/start` 或其最终 RPC 回执中的原生 `result.turn.id`。开卡和刷新都是只读操作。开卡后 ID 固定，Turn 以原生证据核验。证据仍在等待或位于后续事件页时，状态显示未知，可手动刷新续读。Chat 或 Work 仍可直接用 `codex_receive`。

可选的 `components` 数组按传入顺序展示不同的组件，支持 `status`、`stage`、`plan`、`completed`、`next`、`waiting`、`verification` 和 `updated`。默认顺序为 `status`、`waiting`、`updated`、`plan`。各组件使用同一作用域内的事实。当前阶段来自有效的原生计划。验证组件仅在有证据时展示观察到的原生命令退出码，任务验收仍须独立确认。卡片刷新保留作用域和布局，运行中的卡片在文档报告可见时每 60 秒只读刷新。

`codex_progress_read` 可直接提供文字答复所需事实。若文字足够、客户端无法展示卡片，或客户端无法跨消息复用已开卡片，可直接用文字答复。iframe 的实际可见性及跨消息复用取决于客户端，仍待真实宿主验收。

续读时必须成对传回同一 Turn 的同一个 `codex_progress_card` 或 `codex_progress_read` 响应签发的 `cursor` 和 `continuation`。`codex_receive` 的事件游标会被拒绝。游标与续接值不可用或过期时，可只使用 Turn 作用域重新读取，根据当前仍可取得的证据判断状态。`planPartial: true` 表示计划列表不完整，即使计划本身是当前的，也不能据此确定唯一当前阶段或完整的已完成和待处理事项。

任务完成、失败或中断后，卡片保留上次核实的原生计划，并保留每一步的原始状态。只有完整且可信的计划才显示已完成步骤数、总数及按步骤计算的进度条。部分列表与可能过时的计划会注明。完整计划组件优先于重复的已完成和待处理列表。

卡片同时展示最近成功查询的绝对时间和距今时间。运行中的卡片超过 120 秒未成功查询时提示快照可能过时。终态仍显示距上次查询时间。本地计时不会增加 MCP 调用。运行中可选字段 `elapsedMsAtRead` 以 Bridge 时钟和原生 Turn 的 Unix 秒级开始时间估算。证据仍有效时，卡片用本地单调时钟推进耗时。缺少开始时间、开始时间有冲突或晚于 Bridge 当前时钟时不显示运行耗时。已知的终态 `durationMs` 保持固定。可见且未结束的卡片每 60 秒只读刷新，也支持手动刷新。等待原因须有核实证据，未收敛或冲突的终态仍为未知。固定构建的真实 ChatGPT 进度与计时结果已验收。原生计划事件和各客户端计时覆盖仍有限，详见[支持矩阵](docs/support-matrix.zh-CN.md)。[架构](docs/architecture.zh-CN.md#chat-只读进度)

### 工具和状态

| 工具 | 用途 |
| --- | --- |
| `codex_query` | 读取 `bridge/status` 或作用域内的原生查询。状态不要求 `epoch`，原生查询使用返回的 `expectedEpoch`。 |
| `codex_call` | 携带 `expectedEpoch`、`requestKey`、method、params 派发允许的原生写入。 |
| `codex_receive` | 带 `epoch`，选择 `threadId` 和可选事件 `cursor`，或传入 `rpcId`。waitMs 为 0–30,000，轮询不会启动或取消 Turn。 |
| `codex_respond` | 携带 `epoch`、`threadId`、`requestHandle` 和一个原生 result 或 error 回复。批准需要独立的本机人工确认。 |
| `codex_progress_card` | 按需打开对应 Turn 的只读卡片，可选择组件及其顺序。 |
| `codex_progress_read` | 只读查询对应 Turn 的事实，用于文字回复或刷新已开的卡片。 |
| `codex_approval_card` | 打开待审批卡片并直接显示有界预览。`codex_approval_read` 刷新状态，`codex_approval_submit` 的允许决定须经本机独立确认。 |

`bridge/status` 返回就绪状态、`epoch`、可用方法、Codex 和 Bridge 版本、部署身份与原生恢复状态。以运行实例的返回值发现实际可用方法。[原生方法范围](docs/architecture.zh-CN.md)

### 信任边界和公开诊断

同一私有 Connector 中的 Chat 共享一个可信本机操作者。Thread ID、Turn ID 和游标负责路由。`allowedRoots` 使用解析后的精确会话 `cwd`，不提供逐 Chat 身份隔离或独立的文件系统限制。原生 Codex 执行任务沙箱：`read-only` 限制写入，`workspace-write` 使用原生工作区权限和本机网络开关，`danger-full-access` 按本机用户文件权限与联网能力运行。新建和恢复固定本机策略，回执不匹配时拒绝接入。Windows 联网效果由原生沙箱决定，隔离的 0.169.1 `unelevated` 探针在网络开关两种值时均访问到受控回环端点。[Windows 沙箱](https://learn.chatgpt.com/docs/windows/windows-sandbox)

历史发现在原生 currentAccountOnly 与精确 `cwd` 内。未接入 ID 在支持时按 ID 查询一次，旧 schema 最多查十页、每页一百。原生默认筛选可能省略归档或非交互历史。`thread/loaded/list` 仅返回原生已加载与 Bridge 已接入的交集。安装 schema 支持 account/updated.reason=workspaceRoutingReady 且内部 account/read 快照确认 ChatGPT authMode、匹配的 planType、非空 userId 时保留当前 `epoch`。已核实过的 userId 必须保持一致；核验最多五秒且关闭 token 刷新。其余或无法核实的账户更新使旧游标、缓存读取和审批失效，让自有 App Server 在新 `epoch` 恢复；已派发写入需在本机核对。账户管理、配置写入、删除归档、直接 shell 与文件系统 RPC 不在允许列表。

公开事件与历史裁剪审批请求详情、文件补丁、MCP 输入输出和部分命令字段。命令输出和代理文本可能可见，脱敏为尽力处理。有界审批预览可由已认证的 MCP 客户端读取。完整命令、补丁、权限细项、外部 URL 及表单默认值不进入卡片。表单选项使用绑定当前请求、预览和字段的不透明 ID，服务端负责还原并按原生 schema 校验。标题、说明或标签未通过安全检查时仅提供拒绝选项。两个回复入口均在本机确认后及原生写入前复核已接入的规范工作目录。卡片点击与宿主元数据不提供独立人工授权证据，卡片内独立授权尚未实证。问答回复使用独立于审批的 RPC。启用原生 Guardian 时，Codex 可以把问答回复保留为自动审查使用的可信回答证据。Bridge 无法证明远端回包由本人作出。可信操作者对共享私有 Connector 上的远端回复来源负责，Guardian 如何使用这些证据由 Codex 决定。

按结果 state 与安全错误分类处理。`requestRejected` 表示请求被本机拒绝，`scopeRejected` 表示作用域失效或不获授权；`rpcBusy`、`nativeBusy`、`threadCapacity` 表示容量限制。已核实作用域的原生失败返回 category: "`nativeError`" 与安全数字码。stage: "preflight" 表示 Thread 核验失败，请求操作尚未派发。未核实的 Thread 使用不带原生码的统一错误以免泄露记录是否存在。授权目录的 `thread/list` 原生失败包含安全码和 RPC ID，空列表是成功结果。`nativeResponseInvalid` 表示无法核实的读取响应，`bridgeError` 表示意外 Bridge 异常。pending、unknown 和截断各有后续核对路径。forwarded 仅表示审批回包已写入原生连接，后续执行以原生事件和历史为准。[Windows 安全诊断](docs/windows-workspace.md#信任边界与安全诊断)

### 原生历史与大小限制

`thread/read` 默认 `includeTurns`: false，显式设为 true 可在限制内读取完整历史。安装 schema 支持时 `thread/resume` 使用 `excludeTurns`: true。先通过 `thread/turns/list` 读取 Turn ID 和状态，再用 `thread/items/list` 获取对应 Turn 的项目。支持时默认 `itemsView`: "summary"；"notLoaded" 返回空的 items，"full" 返回该页完整项目。summary 仍可能含长消息。

示例是带当前 `epoch` 的 `codex_query`，`method: "thread/turns/list"`，`params: {threadId: "<native Thread ID>", sortDirection: "asc", itemsView: "notLoaded", limit: 10}`。asc、desc 和 `itemsView` 由安装 schema 控制。CLI 0.169.1 和 0.172.0 中 Turn 默认降序、item 默认升序。同一作用域和顺序下，将不透明 `nextCursor` 传入下一页。`codex_receive` 的事件游标另有 Bridge `epoch` 和 Thread 作用域。

- **128 KiB RPC 回执**按完整 UTF-8 JSON 字节计算，包括 `epoch`、`rpcId`、保留信息与 `artifactDirectory`。MCP 同时返回 JSON 文本和结构化内容，HTTP 响应体积还受 JSON 转义影响。
- **超限历史**返回 state: "partial" 与 truncated: true，当前页未返回任何行。recovery.params 提供原页位置和较小的 limit 或较低详情；首页不含 `cursor`。若返回 recovery.changes，将修改应用到原请求并保持原作用域和游标。单个 item 在 limit: 1 时仍可能超限，可到本机 Codex 查看完整内容。
- **超限写入回执**state: "ok" 且 truncated: true 时包含经验证的 Thread 或 Turn、可用原生状态、RPC ID 及可选产物路径。用作用域历史查明详情。state: "unknown" 需先在原生历史或本机会话核对，再采取行动。原 key 在本 `epoch` 的保留期内仍返回稳定回执。
- **事件**每 Thread 最多 256 条及 256 KiB，单次 receive 对事件条目预算 24 KiB。截断事件有标记并设置 gap: true。key 详情用 skipped 报告跳过的 delta；若事件仍在窗口，可从保存的游标用 detail: "all" 读取。
- **4 MiB 原生帧**可能在验证类型、RPC ID 或作用域前被 JSONL 拒绝，自有 App Server 会断连。恢复成功会发布新 `epoch`。再次读取前检查 `bridge/status`，核对结果未知的写入。元数据查询和分页可减少超限。

### RPC 容量与恢复

- **查询**最多 128 个查询记录，其中至多 64 个 pending；终态结果保留 60 秒。池满可回收已经交付的终态结果，待处理或未交付终态留至完成或过期。查询 RPC ID 过期后可重新发起作用域内的读取。
- **写入**独立容量为 256 个 key，受理后同 key 同内容复用 RPC ID 和结果，完成后保留 30 分钟，包括错误和 unknown。不同内容冲突，满容量的新 key 在派发前返回 `rpcBusy`。不支持的方法或无效外围请求在受理前拒绝。受理后未通过本机校验的回执也按相同期限保留。过期 key 可能被视为新请求，先核对未知或过期写入。
- **原生容量**共享管道最多 256 个请求、8 MiB 写缓冲。读取上限 192 槽和 6 MiB，写入及其元数据或账户核验分开保留 64 槽和 2 MiB。通过 `bridge/status` 的 rpcCapacity 检查。放弃已派发请求释放本机等待，最小 ID 仍计入原生容量直到回复或断连。未发送的排队帧移除，正在写入的帧留至回调或连接关闭。
- **本机关联**受理后 120 秒内等待可核验响应，包括前置检查；覆盖四个最长 receive 窗口及 G06 测得的受控 17 秒延迟。receive 可先返回 pending。64 个等待槽位用尽时立即返回 RPC ID，可用 waitMs: 0 轮询。关联过期可重试读取，未发送写入为 error，已派发写入为 unknown 并尽量附经过验证的 ID。迟到回执不能修改终态。已获得启动回执的 Turn 仍按原生行为运行。
- **未确认接入**已派发但无有效回执的 start/resume 仍占共享的 32 个 Thread 槽位之一。未确认 resume 封锁该 ID；身份未知的 start 使本 `epoch` 不再允许新的 resume。用原生历史或本机 Codex 核对，已接入的其他 Thread 仍保留其作用域和游标。

### 释放和恢复 Thread

只有操作者明确要求释放空闲 Thread 时，才用当前 `expectedEpoch`、新 `requestKey` 调用 `thread/unsubscribe`，并仅传 `params: {threadId: "<native Thread ID>"}`。已安装 schema 必须支持该操作。释放会影响连接上共享订阅的所有 Chat。关闭 Chat 或停止轮询不会释放。活跃工作、待审批、作用域 RPC 与未知状态会阻止释放。

- 成功回执在 result.status 中给出 unsubscribed、notSubscribed 或 notLoaded，对应已移除、连接原本无订阅、运行时已不在内存。Bridge 可回收已验证的接入和事件窗口，原生历史仍可查询。Native 可能延后卸载 Thread。
- `thread/closed` 只含 Thread ID；closeObserved: true 只是释放期间看到了通知，是否成功以原生回执为准。释放结果 unknown 会保留槽位并阻止当前 `epoch` 的该 Thread 写入；保留原 key，使用历史或本机 Codex 核对。
- 已确认释放后用新 key 调用 `thread/resume`。Bridge 复核账户、目录和空闲状态。新窗口使用新游标，旧长轮询、游标和审批句柄失效。没有匹配释放历史的 ID 可接收普通 Thread 事件；符合 schema 且没有 Turn ID 的 MCP elicitation 可关联到该窗口已确认的活动 Turn。
- 同一原生连接保留 64 个精确释放 ID，并用固定 64 KiB 汇总更早的记录。匹配时返回 `eventScope`: "`turnOnly`"，`eventScopeReason` 为 `releasedThread` 或 `possiblePastRelease`，事件和审批须绑定经验证的 Turn ID。汇总可能保守地匹配新 ID，释放仍可继续释放槽位；新原生连接重置该索引。仅凭时间或 `thread/closed` 无法证明旧消息已全部排空。

### 构建身份和升级

首个正式版本目标为 `v1.0.0`，通过 GitHub Releases 发行。内部版本 `1.0.0` 标识当前未发布候选，npm 包保持私有。`package.json` 的版本供 MCP 服务、原生客户端初始化和 `bridge/status.bridgeVersion` 使用。`codexVersion` 显示启动时绑定的 CLI 版本，旧 `version` 字段是其弃用别名。MCP Apps 协议、审批卡片和签名各有独立版本。

`bridge/status.build` 返回启动时可核验的 Git 基准、观察到的部署 SHA-256 和依赖元数据校验结果。clean 表示运行 JavaScript、审批 HTML、启动器、包和锁文件在纳入 Git 换行规则后匹配基准，且安装的直接依赖版本与锁文件一致。本机设置、凭据和其他文件不在范围内。dirty、mismatch、unknown 分别表示纳入范围的改动、依赖元数据不一致和缺少证据。该检查不证明依赖代码、OS 或整个进程的完整性。

Bridge 在装载过程中核验部署，监听前固定审批 HTML；启用卡片但加载失败会阻止启动。运行实例保留其启动身份和卡片版本。Windows 启动器与 `npm run doctor` 比较运行状态、checkout 和配置的 CLI，显示两方身份，对 dirty、unknown 或不一致报错；即使连接可达，doctor 也非零退出。启动器不会替换仍在运行且通过认证的 Bridge 或其依赖，请安排手工更新与重启。

`nativeIdentity` 含 canonical 原生可执行文件和实际加载的生成 schema 的 SHA-256。Bridge 在 schema 生成前后及原生初始化前后核验。恢复要求同一可执行文件身份且符合已固定 schema；文件变化、失踪或无法校验时会用固定诊断停止恢复。先检查目标安装，再手工重启并核对旧写入。检查保护可见的正常更新竞态，不提供 OS 级证明。升级不自动执行，也不会重放写入。

## 故障排查

先在 Windows 运行 `npm run doctor`，再从私有 Connector 调用 `bridge/status`。部署不一致、原生 schema 不支持或可写会话被拒绝时，检查本机可执行文件与策略。结果未知时保留原 key 用于核对。新 `epoch` 下先读取作用域历史，再明确恢复符合条件的 Thread。[Windows 诊断](docs/windows-workspace.md#启动诊断)

## 停止和卸载

确认本机工作适合中断后，在启动器和 Bridge 各自的终端按 Ctrl+C。只停 Tunnel 会留下 Bridge。删除源码 checkout 之前，把需要保留的本机配置和产物备份到外部，再移除 checkout 及其依赖目录。只删除 `%LOCALAPPDATA%\CodexBridge` 下打算丢弃的本项目缓存或保存的 Windows 凭据；按需保留工作区与产物。已安装 Codex CLI、Codex home 与上游 Connector 分开管理。[Windows 移除说明](docs/windows-workspace.md#升级和移除)

## 测试和维护

使用 Node.js 22.13 或以上，在 checkout 中运行以下命令。

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

`npm test` 一次运行全部正式 Node 测试，包括 G01 marker 和 MCP。`npm run test:core`、`npm run test:integration`、`npm run test:mcp` 仍用于定向验证。默认运行不启用真实原生 App Server 检查；Windows CI 另跑 PowerShell 启动器与固定 CLI 的原生 smoke。

Windows 还需运行 [CONTRIBUTING](https://github.com/devcodex-labs/codex-bridge/blob/main/CONTRIBUTING.md) 的启动器检查。GitHub CI 覆盖 Windows 和 Ubuntu，实际原生验证范围见[支持矩阵](docs/support-matrix.zh-CN.md)。漏洞私下报告流程见 [SECURITY](https://github.com/devcodex-labs/codex-bridge/blob/main/SECURITY.md)，未发布变更见 [CHANGELOG](https://github.com/devcodex-labs/codex-bridge/blob/main/CHANGELOG.md)。

## 仅供维护者的 G01 POC

[G01 marker 探针](https://github.com/devcodex-labs/codex-bridge/blob/main/docs/maintainers/g01-poc.md)是独立的历史可行性验证流程，不代表真实 ChatGPT 宿主或 Runtime-only 部署已通过验收。

## 许可证

Codex Bridge 自身源代码采用 [MIT 许可证](LICENSE)。

官方 [Tunnel Runtime-only 二进制文件](https://github.com/openai/tunnel-client/releases/tag/v0.0.21) 从上游单独下载，继续适用其 [Apache-2.0 许可证](https://www.apache.org/licenses/LICENSE-2.0)。


## 在 Windows 安装获准的离线包

从项目正式批准的分发记录取得 tarball、版本和预期 SHA-256。没有获准产物时，使用经批准的固定源码 checkout。安装前先核对摘要，安装后核对版本。下方命令假定已取得该本地文件。

```powershell
Get-FileHash -Algorithm SHA256 .\codex-bridge-1.0.0.tgz
# 摘要与批准记录一致后再继续。
npm install --global --offline --ignore-scripts .\codex-bridge-1.0.0.tgz
codex-bridge --version
```

显式选择配置时，全程使用同一个文件，例如：

```powershell
codex-bridge config edit --config .\bridge-config.json
codex-bridge start --config .\bridge-config.json
# 在第二个 PowerShell 中从同一目录运行：
codex-bridge doctor --config .\bridge-config.json
```

`config edit` 用记事本打开配置，不覆盖已存在的文件。省略 `--config` 时选用 `%LOCALAPPDATA%\CodexBridge\config.json`。新建文件采用高级模板，使用前请核对。`codex-bridge configure` 等同于 `codex-bridge start --configure`，可能启动两个进程。[包身份与升级说明](docs/windows-workspace.md#npm-包候选先验收-windows)
