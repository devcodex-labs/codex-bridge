# 架构

[English](architecture.md) · [中文主页](../README.zh-CN.md) · [支持矩阵](support-matrix.zh-CN.md)

## 在非 Windows 平台从源码运行核心

在 Linux 等非 Windows 平台上，使用源码 checkout、Node.js 22.13+、npm，以及已登录且支持 App Server 的本机 Codex CLI。在 checkout 根目录执行 `npm ci --ignore-scripts --no-audit --no-fund`。Node 入口会启动本机 App Server。安装版 `codex-bridge start`、`configure`、`doctor`、托管生命周期和登录自启命令使用 Windows 启动器。

1. 在 checkout 中创建 `bridge.local.json`，将示例项目路径替换为已存在的绝对目录。如果 `PATH` 中没有正确的 Codex 二进制，可用 `codexExecutable` 指定本机可执行文件的绝对路径。

```json
{
  "host": "127.0.0.1",
  "port": 8765,
  "allowedRoots": ["/absolute/path/to/project"],
  "sandbox": "read-only"
}
```

2. 在 Bridge 进程环境中私下设置 `CODEX_BRIDGE_TOKEN`，使用独立的随机 base64url token（32–128 个字符）。不要将 token 写入配置文件、Shell 历史、命令参数或日志。使用下列任一命令在前台启动 Bridge。配置文件以位置参数传入，相对路径以调用目录为准。省略路径时，入口查找调用目录下的 `config.local.json`，文件缺失则使用内建默认配置。

```bash
npm run start -- ./bridge.local.json
node src/index.mjs ./bridge.local.json
```

3. 需要远程连接时，请使用与系统和架构匹配的官方 Runtime-only 二进制，核对发行版校验和及二进制的 `run --help`。在同一主机上，向 Runtime 进程环境私下提供已授权的 `CONTROL_PLANE_TUNNEL_ID` 和受限的 `CONTROL_PLANE_API_KEY`，并传入同一个 `CODEX_BRIDGE_TOKEN`。API Key 仅供 Runtime 使用。下列 Runtime-only v0.0.21 参数依据 Windows 启动器契约。若修改了端口，请同步修改 URL，监听保持在回环地址。 [官方 Tunnel 配置](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) · [Runtime-only v0.0.21](https://github.com/openai/tunnel-client/releases/tag/v0.0.21)

```bash
/path/to/tunnel-client-runtime run \
  --mcp.server-url='channel=main,url=http://127.0.0.1:8765/mcp' \
  --control-plane.api-key=env:CONTROL_PLANE_API_KEY \
  --mcp.extra-headers='X-Codex-Bridge-Token: env:CODEX_BRIDGE_TOKEN' \
  --mcp.discovery-extra-headers='X-Codex-Bridge-Token: env:CODEX_BRIDGE_TOKEN' \
  --mcp.oauth-discovery=disabled
```

4. 保持两个进程运行，通过已获授权的 ChatGPT Connector 查询 `bridge/status` 来确认连通性。结束当前任务后，可在各自终端按 Ctrl+C 停止进程。人工确认需要本地交互式终端。终端不可用时不会授予批准。

Ubuntu CI 覆盖回归测试。Linux 或 macOS 下的原生 Codex 与 Connector 端到端运行、首次连接及交互式人工审批仍未验收。手动启动没有 Windows 的 DPAPI 存储、桌面审批窗口、托管生命周期或登录自启功能。

## 协作开发流程

```mermaid
flowchart LR
    User["开发者提出目标和作出决策"] --> Chat["ChatGPT Chat 澄清需求、规划和审查"]
    Chat -->|"查询模型并派发作用域内任务"| Bridge["Codex Bridge"]
    Bridge -->|"原生 Turn 请求"| Codex["本机 Codex 操作真实仓库"]
    Codex -->|"事件、审批、测试及构建结果"| Bridge
    Bridge -->|"作用域内进度、结果和恢复信息"| Chat
    Chat -->|"审查变更并决定下一步"| User
```

## 通信路径

```mermaid
flowchart LR
    Chat[ChatGPT 和私有 Connector] <-->|MCP| Tunnel[Tunnel Runtime]
    Tunnel <-->|带认证的回环 HTTP| Bridge[Codex Bridge]
    Bridge <-->|stdio 原生 JSON-RPC| Native[自有 Codex App Server]
    Native --> Execution[Codex 工具和操作系统]
```

启动器使用独立令牌连接 Runtime 与 Bridge 的回环监听端口。上游私有 Connector 控制远端访问。部署由单个可信本机操作者管理，同一 Connector 中的 Chat 共享信任边界。Thread ID、Turn ID、游标和审批句柄负责在连接内关联操作，不提供独立的 Chat 身份。

## 作用域、策略与方法

Bridge 将精确 canonical `cwd` 与本机配置的根目录核对。未接入的 Thread 使用原生当前账户历史范围核验，已加载列表取原生已加载 ID 和 Bridge 接入范围的交集。请求和回执使用从已安装可执行文件生成的 schema 校验。方法同时需要 Bridge 允许与 schema 支持。账户登录、配置写入、直接 shell 和文件系统操作，以及删除或归档历史均不在工具范围内。

原生读取方法是 `thread/list`、`thread/read`、`thread/loaded/list`、`thread/turns/list`、`thread/items/list`、`model/list`，以及受支持时的 `collaborationMode/list` 和 `thread/goal/get`。原生写入方法是 `thread/start`、`thread/resume`、`thread/unsubscribe`、`turn/start`、`turn/steer`、`turn/interrupt`。状态和审批工具由 Bridge 提供，实际可用原生方法以运行实例的 `bridge/status` 为准。

CLI 帮助列出 `--experimental` 时，Bridge 用它生成 schema。较旧的生成器使用稳定 schema。Plan 需要 schema 同时支持预设查询和 `turn/start` 模式字段，并使用 `initialize.params.capabilities.experimentalApi`。预设响应只返回公开字段。`thread/settings/update` 等方法和用户自定义 developer instructions 均不在边界内。稳定的 `turn/start.model` 和 `effort` 只需原生 schema 支持，与 Plan 能力无关。

MCP 初始化说明是给宿主的建议，原生 Turn 输入保持原样。读取 Goal 元数据需要安装 schema 和当前已接入的 Thread。通过 schema 校验的 Goal 更新与清除事件可投影到对应接入代的窗口，归属不明确的事件省略。Turn ID 为 null 的 Goal 更新只提供 Thread 元数据。Goal 写入需要可核验的用户授权，原生 Review 派发仍需真实执行证据。

R20-B1 是 Bridge 自身契约。Bridge 传递并固定本机支持的沙箱、审批和工作区网络设置，校验原生回执，拒绝不匹配的接入。远端不能改变策略。配置的 `cwd` 选择会话工作目录，工具访问能力由 Codex 决定。R20-B2 属于 Codex 与操作系统，包括原生审批策略、沙箱、Windows unelevated/elevated 后端、文件系统边界、防火墙和 DNS/TCP/网络执行；模型及工具也由其执行。R20-C 的上游密钥签发与轮换由外部负责。本机凭据保存是启动器的部署便利功能。

## 可选浏览器能力

Chrome MCP 工具由原生 Codex 发现和执行。Bridge 为 Dedicated 和 Headless 提供选择建议，并复用 Windows doctor 核对本机清单。原生 MCP 状态与工具 RPC 未加入公开允许列表。doctor 用 `codex mcp list --json` 核对固定入口的本地元数据，不启动浏览器或检查 profile。已配置、入口存在、原生已发现和实际运行健康是不同事实。用户已有条目优先。[本机配置预览](windows-workspace.md#可选-chrome-mcp)

## Thread、事件和审批

接入 Thread 绑定目录和原生状态。Turn 和 item 有各自的原生身份。Bridge 在作用域内返回事件与历史，公开投影裁剪私密审批载荷、补丁、MCP 参数和结果及部分命令元数据。命令输出和模型文本仍可能含敏感内容，脱敏为尽力处理。

事件游标绑定 `epoch` 和 Thread，读取容量有限的窗口；原生分页游标属于原生历史查询。遇到 gap 或截断应通过作用域历史核对。显式释放空闲 Thread 会影响共享该订阅的所有 Chat。恢复时重新核验作用域并建立新窗口；已知或可能曾释放的 ID 可使用仅 Turn 窗口，防止迟到事件或审批落入错误的接入代。

审批句柄将原生请求绑定到 epoch、Thread 和 Turn。卡片直接显示已认证 MCP 客户端可读的有界摘要。本机审批助手或前台控制台用于核对原生详情，包括经验证的文件补丁。托管模式通过专属子进程管道和一次性确认指令收取结果。允许请求需要独立本机确认，且写入前复核作用域和预览。Bridge 只转发一次原生回复，forwarded 表示转发成功，后续执行以原生状态为准。[Windows 审批流程](windows-workspace.md#在-chatgpt-会话里处理审批)

命令审批带有执行环境 ID 时，Bridge 通过原生读取核对已纳管的 Thread 和活跃 Turn。原生 Thread 必须只声明本机环境，其工作目录和运行时根目录均须与纳管目录一致。命令的工作目录须解析到该根目录内。Bridge 在接受批准时刷新原生证据，并在写入原生回复前再次检查规范路径。未带环境 ID 的请求沿用既有审批规则。

具备原生 `item/tool/requestUserInput` 请求与响应 schema 时，Bridge 单独通过 `bridge/status.result.userInput` 表示能力，无需改变实验能力开关。问答在原生 Turn 回执核实其显式作用域后才可见。有界队列至少为审批保留一半容量，已核实的阻塞式问答没有本地截止时间。Turn 回执失败时关闭待核实的问答，失去已核实的作用域后待处理回复会失效。问题及选项文本仅通过对应作用域的 `codex_receive` 待处理列表返回。审批工具不能读取或回答问答，进度卡也不计入审批数。`codex_respond` 只发送一次已验证答案，回执不含答案原文。原生 Guardian 可能将回答保留为审查证据。 本次 ChatGPT 原生问答同 Turn 往返已有实测，其他客户端与模式见[支持矩阵](support-matrix.zh-CN.md)。[问答回包格式](#回答原生-plan-问题)

## Chat 只读进度

进度资源在启动时固定，并纳入部署身份。开卡和刷新复用 Bridge 现有的作用域事件与历史读取。Thread 作用域核验通过后固定 epoch、Thread 和请求的 Turn；取得原生证据前，Turn 显示为未核实。一次读取最多推进三页。缺口表示证据已丢失或截断，hasMore 表示还有未读后缀。独立核实的当前 Turn 和挂起请求仍可确定状态和等待原因，可能错过更新时将原生计划标为上次核实版本。打开时呈现已有快照。手动刷新与 60 秒定时刷新共用作用域内的只读工具，且同一时间仅有一个读取。隐藏暂停，恢复可见后若已到期则读取一次；终态、失效或关闭后停止。固定构建的 ChatGPT 进度及终态耗时结果已验收。各客户端的自动定时路径未全面验证，原生 `update_plan` 事件也未独立验证。见[支持矩阵](support-matrix.zh-CN.md)。宿主握手固定父窗口与 origin，关闭卡片时清理计时器和布局观察器。

每次快照最多读三页事件（每页 16 条、24 KiB）、两页 Turn 历史和一页最终结果条目。卡片只展示核实状态、可用耗时、上次成功查询及最多八条真实计划步骤。原始事件及结果摘要保留在作用域内读取协议中。存在未读事件页时，观察到的终态仍属待核实。作用域不匹配立即停止刷新。宿主调用 25 秒超时。

签名续接可以保留同一作用域原生 Turn 的 Unix 秒级开始时间。Bridge 可用自身时钟计算 `elapsedMsAtRead`。缺少开始时间、时间冲突或开始时间在未来时不提供估算。卡片从收件起使用本地单调时钟计算距今时间，绝对查询时间则记录收件时的本地墙钟时间。显示定时器在隐藏时暂停，恢复可见时重算，关闭时停止。它不会发送请求。120 秒过时提示仅适用于运行中的快照。终态优先使用原生 `durationMs`，缺少该值时保留使用原生时间戳差值的既有逻辑。终态保留最近可用的原生计划，逐步状态不变。只有完整、当前或终态已核实且没有陈旧或冲突证据的计划才显示步骤计数和进度条。

终态进度成对提供 `durationMs` 和 `durationSource`。原生实测值（`native`）优先于原生起止时间戳差值估算（`timestamps`）。签名续接保留来源，估算只用于填补缺失耗时。同一终态的原生实测值发生冲突时，续接保留 `conflictingDuration`。卡片提示冲突并隐藏耗时数值，已核实的终态仍正常展示。

进度读取成对签发游标和签名续接，绑定 Turn 作用域和接入代，可携带终态证据和原始有界历史回执。进度读取拒绝 `codex_receive` 的事件游标。续接最多 16 KiB，有效期最多五分钟。刷新先查询仍保留的历史回执且不等待，回执已淘汰时可重试原有界读取。续接过期且未观察到终态证据或冲突时，卡片可仅用 Turn 作用域重读一次。待处理读取继续使用有界的现有回执表。

## 回执与恢复

写入 key 绑定 `epoch`。保留期内，相同请求复用 RPC ID 与结果，载荷冲突被拒绝。传输故障后，已派发写入可能为 unknown，须先核对再采取行动。receive 等待和写入关联预算不限制 Turn 时长。

自有原生连接断开后，状态仍可查询。Bridge 等待确认子进程关闭，再按有限预算恢复。发布新 `epoch` 前核验启动时固定的可执行文件和 schema。旧游标与审批失效。Bridge 不重放写入、不自动恢复 Thread，也不自动批准请求。先用新 `epoch` 读取原生历史，再显式恢复符合条件的 Thread。

安装 schema 支持且原生账户快照一致时，核实后的工作区路由通知可保留作用域。其余或无法核实的账户变化使旧作用域退役。[诊断契约](#信任边界和公开诊断) · [历史验收证据](https://github.com/devcodex-labs/codex-bridge/blob/main/docs/evidence/R2-verification.md)

## 产品范围

Bridge 不自建 OS 沙箱、防火墙、网络过滤、提权组件、第二执行引擎、账户或权限系统、会话管理器、任务管理器、工作流调度器、Agent Loop、数据库或独立后台工作进程。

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

原生 Codex 可用 `chrome_dedicated` 执行普通浏览器任务，用 `chrome_headless` 执行明确要求隔离且无需人工交互的任务。Windows doctor 只读核对本机 Codex MCP 清单和匹配条目。原生工具发现及浏览器运行状态须另行验收。显式注册前先核对本机配置预览和同名冲突。[Windows Chrome MCP 配置与诊断](windows-workspace.md#可选-chrome-mcp)

### 协作说明与 Goal 元数据

MCP 初始化响应提供给宿主的建议，说明如何选择能力，以及宿主、Codex 与 Bridge 如何分工。真实宿主对这段说明的处理仍待验收。

如果 `bridge/status` 列出 `thread/goal/get`，可用 `codex_query` 传入当前 epoch 和已接入的 `threadId`，只读查询原生 Goal 状态、预算和用量。Bridge 省略目标原文。Goal 是有独立生命周期的 Thread 级持久状态。Bridge 暂未开放 Goal 写入和原生 Review 派发。隔离原生 POC 已验证暂停 Goal 的元数据和清除，真实 Goal 与 Review 执行仍待验收。

### 回答原生 Plan 问题

H04 在本次 ChatGPT 宿主回答了原生问题，同一 Turn 正常完成。实测结果与客户端范围见[支持矩阵](support-matrix.zh-CN.md)。

`bridge/status.result.userInput` 为 `true` 时，`codex_receive` 可在 `pendingRequests` 中返回已核实 Turn 的 `item/tool/requestUserInput`。向用户展示原生问题与可选项，等用户明确回答每个问题。不要猜测答案、自动选择推荐项或索取凭据。需要授权时，走独立的原生审批流程。

用同一 `epoch`、`threadId` 和 `requestHandle` 调用 `codex_respond`。例如问题 ID 为 `path`，用户选择标签 `Tests`，则发送 `result: {"answers":{"path":{"answers":["Tests"]}}}`。问题 ID 与选项标签须原样填写。可用第二个字符串 `"user_note: <文本>"` 追加说明。`isOther` 为真时可填 Codex 的额外选项 `"None of the above"`，可附说明；无选项时仅填一条 `"user_note: <文本>"`。Bridge 拒绝秘密问题、可识别凭据和无法原样传递的文本。不要在答案中填写凭据。

取消时只传 `error: {"code":-32000,"message":"Cancelled by user"}`。已核实的阻塞式问答返回 `expiresAt: null`，等待明确回答、取消、原生请求解决、Turn 结束，或失去已核实的作用域或连接。非阻塞式问答和等待核实 Turn 回执的问答受 Bridge 两分钟限制。到期会返回原生错误，不发送空答案，也不模拟 Codex TUI 的倒计时。队列总容量 16 个，问答最多占 8 个。重连后先在当前 epoch 中读取待处理清单。新 epoch 会使旧句柄失效。回执为 unknown 时先核对状态再继续。

作用域内的 `bridge/userInputUnavailable` 事件会报告 `unsafeQuestion`、`capacity` 或 `expired` 等原因。先向用户说明并核对原生 Turn 状态，事件不含题目和答案原文。凭据过滤为尽力处理。 [架构](architecture.zh-CN.md#thread事件和审批)

### 在 Chat 中跟进 Turn

`turn/start` 成功后，或通过原生历史确认已接入 Thread 中的某个 Turn 后，可按需调用 `codex_progress_card`，传入准确的 `epoch`、`threadId` 和 `turnId`。Turn ID 取自 `turn/start` 或其最终 RPC 回执中的原生 `result.turn.id`。开卡和刷新都是只读操作。开卡后 ID 固定，Turn 以原生证据核验。证据仍在等待或位于后续事件页时，状态显示未知，可手动刷新续读。Chat 或 Work 仍可直接用 `codex_receive`。

可选的 `components` 数组按传入顺序展示不同的组件，支持 `status`、`stage`、`plan`、`completed`、`next`、`waiting`、`verification` 和 `updated`。默认顺序为 `status`、`waiting`、`updated`、`plan`。各组件使用同一作用域内的事实。当前阶段来自有效的原生计划。验证组件仅在有证据时展示观察到的原生命令退出码，任务验收仍须独立确认。卡片刷新保留作用域和布局，运行中的卡片在文档报告可见时每 60 秒只读刷新。

`codex_progress_read` 可直接提供文字答复所需事实。若文字足够、客户端无法展示卡片，或客户端无法跨消息复用已开卡片，可直接用文字答复。iframe 的实际可见性及跨消息复用取决于客户端，仍待真实宿主验收。

续读时必须成对传回同一 Turn 的同一个 `codex_progress_card` 或 `codex_progress_read` 响应签发的 `cursor` 和 `continuation`。`codex_receive` 的事件游标会被拒绝。游标与续接值不可用或过期时，可只使用 Turn 作用域重新读取，根据当前仍可取得的证据判断状态。`planPartial: true` 表示计划列表不完整，即使计划本身是当前的，也不能据此确定唯一当前阶段或完整的已完成和待处理事项。

任务完成、失败或中断后，卡片保留上次核实的原生计划，并保留每一步的原始状态。只有完整且可信的计划才显示已完成步骤数、总数及按步骤计算的进度条。部分列表与可能过时的计划会注明。完整计划组件优先于重复的已完成和待处理列表。

卡片同时展示最近成功查询的绝对时间和距今时间。运行中的卡片超过 120 秒未成功查询时提示快照可能过时。终态仍显示距上次查询时间。本地计时不会增加 MCP 调用。运行中可选字段 `elapsedMsAtRead` 以 Bridge 时钟和原生 Turn 的 Unix 秒级开始时间估算。证据仍有效时，卡片用本地单调时钟推进耗时。缺少开始时间、开始时间有冲突或晚于 Bridge 当前时钟时不显示运行耗时。已知的终态 `durationMs` 保持固定。可见且未结束的卡片每 60 秒只读刷新，也支持手动刷新。等待原因须有核实证据，未收敛或冲突的终态仍为未知。固定构建的真实 ChatGPT 进度与计时结果已验收。原生计划事件和各客户端计时覆盖仍有限，详见[支持矩阵](support-matrix.zh-CN.md)。[架构](architecture.zh-CN.md#chat-只读进度)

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

`bridge/status` 返回就绪状态、`epoch`、可用方法、Codex 和 Bridge 版本、部署身份与原生恢复状态。以运行实例的返回值发现实际可用方法。[原生方法范围](architecture.zh-CN.md)

### 信任边界和公开诊断

同一私有 Connector 中的 Chat 共享一个可信本机操作者。Thread ID、Turn ID 和游标负责路由。`allowedRoots` 使用解析后的精确会话 `cwd`，不提供逐 Chat 身份隔离或独立的文件系统限制。原生 Codex 执行任务沙箱：`read-only` 限制写入，`workspace-write` 使用原生工作区权限和本机网络开关，`danger-full-access` 按本机用户文件权限与联网能力运行。新建和恢复固定本机策略，回执不匹配时拒绝接入。Windows 联网效果由原生沙箱决定，隔离的 0.169.1 `unelevated` 探针在网络开关两种值时均访问到受控回环端点。[Windows 沙箱](https://learn.chatgpt.com/docs/windows/windows-sandbox)

历史发现在原生 currentAccountOnly 与精确 `cwd` 内。未接入 ID 在支持时按 ID 查询一次，旧 schema 最多查十页、每页一百。原生默认筛选可能省略归档或非交互历史。`thread/loaded/list` 仅返回原生已加载与 Bridge 已接入的交集。安装 schema 支持 account/updated.reason=workspaceRoutingReady 且内部 account/read 快照确认 ChatGPT authMode、匹配的 planType、非空 userId 时保留当前 `epoch`。已核实过的 userId 必须保持一致；核验最多五秒且关闭 token 刷新。其余或无法核实的账户更新使旧游标、缓存读取和审批失效，让自有 App Server 在新 `epoch` 恢复；已派发写入需在本机核对。账户管理、配置写入、删除归档、直接 shell 与文件系统 RPC 不在允许列表。

公开事件与历史裁剪审批请求详情、文件补丁、MCP 输入输出和部分命令字段。命令输出和代理文本可能可见，脱敏为尽力处理。有界审批预览可由已认证的 MCP 客户端读取。完整命令、补丁、权限细项、外部 URL 及表单默认值不进入卡片。表单选项使用绑定当前请求、预览和字段的不透明 ID，服务端负责还原并按原生 schema 校验。标题、说明或标签未通过安全检查时仅提供拒绝选项。两个回复入口均在本机确认后及原生写入前复核已接入的规范工作目录。卡片点击与宿主元数据不提供独立人工授权证据，卡片内独立授权尚未实证。问答回复使用独立于审批的 RPC。启用原生 Guardian 时，Codex 可以把问答回复保留为自动审查使用的可信回答证据。Bridge 无法证明远端回包由本人作出。可信操作者对共享私有 Connector 上的远端回复来源负责，Guardian 如何使用这些证据由 Codex 决定。

按结果 state 与安全错误分类处理。`requestRejected` 表示请求被本机拒绝，`scopeRejected` 表示作用域失效或不获授权；`rpcBusy`、`nativeBusy`、`threadCapacity` 表示容量限制。已核实作用域的原生失败返回 category: "`nativeError`" 与安全数字码。stage: "preflight" 表示 Thread 核验失败，请求操作尚未派发。未核实的 Thread 使用不带原生码的统一错误以免泄露记录是否存在。授权目录的 `thread/list` 原生失败包含安全码和 RPC ID，空列表是成功结果。`nativeResponseInvalid` 表示无法核实的读取响应，`bridgeError` 表示意外 Bridge 异常。pending、unknown 和截断各有后续核对路径。forwarded 仅表示审批回包已写入原生连接，后续执行以原生事件和历史为准。[Windows 安全诊断](windows-workspace.md#信任边界与安全诊断)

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

首个正式版本 `v1.0.0` 通过 GitHub Releases 发行。npm 分发从 `1.0.1` 开始。`package.json` 的版本供 MCP 服务、原生客户端初始化和 `bridge/status.bridgeVersion` 使用。`codexVersion` 显示启动时绑定的 CLI 版本，旧 `version` 字段是其弃用别名。MCP Apps 协议、审批卡片和签名各有独立版本。

`bridge/status.build` 返回启动时可核验的 Git 基准、观察到的部署 SHA-256 和依赖元数据校验结果。clean 表示运行 JavaScript、审批 HTML、启动器、包和锁文件在纳入 Git 换行规则后匹配基准，且安装的直接依赖版本与锁文件一致。本机设置、凭据和其他文件不在范围内。dirty、mismatch、unknown 分别表示纳入范围的改动、依赖元数据不一致和缺少证据。该检查不证明依赖代码、OS 或整个进程的完整性。

Bridge 在装载过程中核验部署，监听前固定审批 HTML；启用卡片但加载失败会阻止启动。运行实例保留其启动身份和卡片版本。Windows 启动器与 `npm run doctor` 比较运行状态、checkout 和配置的 CLI，显示两方身份，对 dirty、unknown 或不一致报错；即使连接可达，doctor 也非零退出。启动器不会替换仍在运行且通过认证的 Bridge 或其依赖，请安排手工更新与重启。

`nativeIdentity` 含 canonical 原生可执行文件和实际加载的生成 schema 的 SHA-256。Bridge 在 schema 生成前后及原生初始化前后核验。恢复要求同一可执行文件身份且符合已固定 schema；文件变化、失踪或无法校验时会用固定诊断停止恢复。先检查目标安装，再手工重启并核对旧写入。检查保护可见的正常更新竞态，不提供 OS 级证明。升级不自动执行，也不会重放写入。
