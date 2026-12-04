# 架构

[English](architecture.md) · [中文主页](../README.zh-CN.md) · [支持矩阵](support-matrix.zh-CN.md)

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

审批句柄将原生请求绑定到 epoch、Thread 和 Turn。卡片直接显示已认证 MCP 客户端可读的有界摘要。涉及文件时，本机窗口用于核对经验证的完整补丁。允许请求需要独立本机确认，且写入前复核作用域和预览。Bridge 只转发一次原生回复，forwarded 表示转发成功，后续执行以原生状态为准。[Windows 审批流程](windows-workspace.md#在-chatgpt-会话里处理审批)

命令审批带有执行环境 ID 时，Bridge 通过原生读取核对已纳管的 Thread 和活跃 Turn。原生 Thread 必须只声明本机环境，其工作目录和运行时根目录均须与纳管目录一致。命令的工作目录须解析到该根目录内。Bridge 在接受批准时刷新原生证据，并在写入原生回复前再次检查规范路径。未带环境 ID 的请求沿用既有审批规则。

具备原生 `item/tool/requestUserInput` 请求与响应 schema 时，Bridge 单独通过 `bridge/status.result.userInput` 表示能力，无需改变实验能力开关。问答在原生 Turn 回执核实其显式作用域后才可见。有界队列至少为审批保留一半容量，已核实的阻塞式问答没有本地截止时间。Turn 回执失败时关闭待核实的问答，失去已核实的作用域后待处理回复会失效。问题及选项文本仅通过对应作用域的 `codex_receive` 待处理列表返回。审批工具不能读取或回答问答，进度卡也不计入审批数。`codex_respond` 只发送一次已验证答案，回执不含答案原文。原生 Guardian 可能将回答保留为审查证据。 本次 ChatGPT 原生问答同 Turn 往返已有实测，其他客户端与模式见[支持矩阵](support-matrix.zh-CN.md)。[问答回包格式](../README.zh-CN.md#回答原生-plan-问题)

## Chat 只读进度

进度资源在启动时固定，并纳入部署身份。开卡和刷新复用 Bridge 现有的作用域事件与历史读取。Thread 作用域核验通过后固定 epoch、Thread 和请求的 Turn；取得原生证据前，Turn 显示为未核实。一次读取最多推进三页。缺口表示证据已丢失或截断，hasMore 表示还有未读后缀。独立核实的当前 Turn 和挂起请求仍可确定状态和等待原因，可能错过更新时将原生计划标为上次核实版本。打开时呈现已有快照。手动刷新与 60 秒定时刷新共用作用域内的只读工具，且同一时间仅有一个读取。隐藏暂停，恢复可见后若已到期则读取一次；终态、失效或关闭后停止。固定构建的 ChatGPT 进度及终态耗时结果已验收。各客户端的自动定时路径未全面验证，原生 `update_plan` 事件也未独立验证。见[支持矩阵](support-matrix.zh-CN.md)。宿主握手固定父窗口与 origin，关闭卡片时清理计时器和布局观察器。

每次快照最多读三页事件（每页 16 条、24 KiB）、两页 Turn 历史和一页最终结果条目。卡片只展示核实状态、可用耗时、上次成功查询及最多八条真实计划步骤。原始事件及结果摘要保留在作用域内读取协议中。存在未读事件页时，观察到的终态仍属待核实。作用域不匹配立即停止刷新。宿主调用 25 秒超时。

签名续接可以保留同一作用域原生 Turn 的 Unix 秒级开始时间。Bridge 可用自身时钟计算 `elapsedMsAtRead`。缺少开始时间、时间冲突或开始时间在未来时不提供估算。卡片从收件起使用本地单调时钟计算距今时间，绝对查询时间则记录收件时的本地墙钟时间。显示定时器在隐藏时暂停，恢复可见时重算，关闭时停止。它不会发送请求。120 秒过时提示仅适用于运行中的快照。终态优先使用原生 `durationMs`，缺少该值时保留使用原生时间戳差值的既有逻辑。终态保留最近可用的原生计划，逐步状态不变。只有完整、当前或终态已核实且没有陈旧或冲突证据的计划才显示步骤计数和进度条。

终态进度成对提供 `durationMs` 和 `durationSource`。原生实测值（`native`）优先于原生起止时间戳差值估算（`timestamps`）。签名续接保留来源，估算只用于填补缺失耗时。同一终态的原生实测值发生冲突时，续接保留 `conflictingDuration`。卡片提示冲突并隐藏耗时数值，已核实的终态仍正常展示。

进度读取成对签发游标和签名续接，绑定 Turn 作用域和接入代，可携带终态证据和原始有界历史回执。进度读取拒绝 `codex_receive` 的事件游标。续接最多 16 KiB，有效期最多五分钟。刷新先查询仍保留的历史回执且不等待，回执已淘汰时可重试原有界读取。续接过期且未观察到终态证据或冲突时，卡片可仅用 Turn 作用域重读一次。待处理读取继续使用有界的现有回执表。

## 回执与恢复

写入 key 绑定 `epoch`。保留期内，相同请求复用 RPC ID 与结果，载荷冲突被拒绝。传输故障后，已派发写入可能为 unknown，须先核对再采取行动。receive 等待和写入关联预算不限制 Turn 时长。

自有原生连接断开后，状态仍可查询。Bridge 等待确认子进程关闭，再按有限预算恢复。发布新 `epoch` 前核验启动时固定的可执行文件和 schema。旧游标与审批失效。Bridge 不重放写入、不自动恢复 Thread，也不自动批准请求。先用新 `epoch` 读取原生历史，再显式恢复符合条件的 Thread。

安装 schema 支持且原生账户快照一致时，核实后的工作区路由通知可保留作用域。其余或无法核实的账户变化使旧作用域退役。[诊断契约](../README.zh-CN.md#信任边界和公开诊断) · [历史验收证据](https://github.com/devcodex-labs/codex-bridge/blob/main/docs/evidence/R2-verification.md)

## 产品范围

Bridge 不自建 OS 沙箱、防火墙、网络过滤、提权组件、第二执行引擎、账户或权限系统、会话管理器、任务管理器、工作流调度器、Agent Loop、数据库或独立后台工作进程。
