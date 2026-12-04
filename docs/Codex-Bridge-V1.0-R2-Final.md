# Codex Bridge V1.0 R2 最终设计与验收方案

> **历史设计记录。** 本文保留 R2 当时的设计与验收计划，仅供历史参考。现行使用说明与验收范围见 [中文支持矩阵](support-matrix.zh-CN.md)、[English support matrix](support-matrix.md)、[Windows 中文指南](windows-workspace.md)与 [Windows guide in English](en/windows-workspace.md)。

- 文档版本：V1.0 R2（最终架构与开发验收基线，实际能力待实证）
- 日期：2026-11-29
- 建议仓库：`codex-bridge`（独立项目，不绑定 FlowKit）
- 首发目标：Windows 11 + Node.js/JavaScript + ChatGPT Chat + Secure MCP Tunnel + 本机 Codex App Server
- 本文完整替代 V1.0 Final、V1.0 R1 Final 及此前草案；无需读取历史方案才能开展开发前复核及 POC。
- R2 决策：撤销 R1 的 Daemon + Proxy 首选路径；固定独立 HTTP MCP Bridge 直接通过 stdio / JSONL 启动并连接一个原生 App Server。不保留多后端、自动 fallback 或 Daemon 选型门禁。

## 1. 定位、目标与非目标

Codex Bridge 是 ChatGPT Chat 和本机 Codex App Server 之间的轻量级双向通信适配器，不是 Agent Runtime 或任务平台。Chat 负责理解用户意图、分析需求、设计、派发、静态复审和决策建议；Codex 原生宿主负责代码开发、工具调用、测试、会话和审批；用户保留最终决策。GitHub 保留正式交付和版本记录，Work 按需使用，Dots 不作为本方案依赖。

目标：多个 Chat 会话可分别对多个本机项目发起原生 Thread/Turn，持续查询、接收结果、追加指令、处理中断与审批，直至实际研发交付。只需一套本机 Bridge 和 Tunnel；目标采用一个 App Server 连接服务多 Thread，必须实测实际并发，不能把原生多 Thread 存在直接等同于任意并行能力。

明确不做：数据库、持久化任务管理器、自定义 Session Manager、项目管理平台、任务调度器、工作流引擎、Agent Loop、模型路由、Skill/MCP 目录查询、上下文压缩、审批引擎、自定义 Sandbox、Git 操作工具、自动恢复执行引擎、可视化后台、云端多用户服务、Work/Dots 调度。现有 Codex 配置、Skills、MCP、Git 和 CI 继续复用。

不承诺：自动唤醒已经结束的普通 Chat 会话；本机关机或原生执行进程终止后仍可持续执行；模型无限连续工具调用；透明接管 Codex Desktop 已在执行的会话；所有 App Server API 可远程调用；无限并发；跨进程严格 exactly-once；所有原始事件永久保存。

## 2. 当前证据与首要阻断

已由此前实际操作验证：Windows Tunnel Client v0.0.21 已运行；healthz/readyz 返回正常；ChatGPT 自定义 MCP 插件成功调用 `server_info`、`echo`、`uppercase`。仅证明基础远程工具通信，不证明具有写副作用的工具可用，不证明 Codex 执行或多项目并发已通过。

此前核对的官方帮助文档描述了完整自定义 MCP 写入能力与工作区/计划相关的限制，个人 Pro 的自定义 MCP 权限为 read/fetch。不能由计划名称或已连接插件推断本账户实际权益；实际账号、连接方式及工作区许可须以真实授权为准。已有 GitHub 官方插件的写能力不能推导出自定义 MCP 写权限。

**G01 必须先于完整 Bridge 开发**：使用独立最小 MCP POC，提供一个真实写入且明确标注为写操作的工具，只在用户授权的临时测试目录创建随机标记；从 Chat 实际调用并核对本机标记、记录工具元数据和调用结果，经授权清理测试产物。不得将写工具伪装成只读、借助查询接口触发执行或绕过宿主授权。如果不支持，停止当前 Chat 入口方案开发；只有在受支持的工作区/入口获得明确许可后才继续。读取工具可用不算通过。

## 3. 最终架构与部署决策（R2）

```mermaid
flowchart TD
  A[Chat 会话 A: FlowKit] <--> T[Secure MCP Tunnel]
  B[Chat 会话 B: Knowkit] <--> T
  C[Chat 会话 C: DevCodex] <--> T
  T <--> R[官方 tunnel-client-runtime]
  R <-->|127.0.0.1 Streamable HTTP MCP| M[独立 Node.js Codex Bridge]
  subgraph local[Bridge 及其独占子进程]
    M <-->|stdio / UTF-8 JSONL| S[codex app-server]
    S <--> TA[原生 Thread A / Turn A]
    S <--> TB[原生 Thread B / Turn B]
    S <--> TC[原生 Thread C / Turn C]
  end
  TA --> WA[FlowKit 工作目录]
  TB --> WB[Knowkit 工作目录]
  TC --> WC[DevCodex 工作目录]
```

### 3.1 唯一正式接入路径

- Tunnel：采用官方 Runtime-only 构建（已验证的是 Full Client v0.0.21 embedded demo 基础通信；Runtime-only 仍待实测）。Full Client 保留用于管理和诊断，不暴露其本地管理 UI 为远程执行 API，不同时启动两个实例占用同一 Tunnel。
- Bridge：独立 Node.js 进程，使用官方 MCP SDK 的 Streamable HTTP transport，绑定 `127.0.0.1`，示例端口 8765，路径 `/mcp`；不开放公网，不新增 REST 任务 API、Web 框架、SSE 自研协议或管理后台。
- Codex：Bridge 通过 Node.js `child_process.spawn` 启动其独占的 `codex app-server` 子进程，默认 stdio / UTF-8 JSONL；不经 Daemon、Proxy、Socket 或 WebSocket。使用明确的本机 Codex 可执行文件、参数和经过筛选的环境变量，不接受远端传入可执行文件、任意启动参数或 Shell 命令字符串。Windows 如果 PATH 入口为 `.cmd` shim，先定位真实受信任的可执行文件或采用已验证的官方启动入口；不因示例 `spawn('codex', ...)` 就假定所有安装方式都能直接启动。该项归 G02 实测。
- 一次启动建立一个原生连接，完成 initialize/initialized 后复用；MCP 初始化、探测、tools/list、MCP session 结束或单次工具请求取消，均不能创建或关闭新的 App Server。目标是一个 App Server 连接承载多 Thread；不为每个项目启动一套 Tunnel/Bridge，不默认实现进程池。
- Tunnel 使用官方 `--mcp.server-url` 指向本机 `/mcp`，通过 `--mcp.extra-headers` 等官方配置携带独立本机访问凭据。必要的启动探测需正确鉴权，但不得触发 Codex Thread 或 Turn。优先复用 SDK 支持的简单 HTTP 会话模式；若当前宿主要求 MCP session，使用 SDK 原生 session 生命周期。MCP session 不等于 Codex Thread；断线重建 MCP session 不应中断原生 App Server。
- Tunnel、Bridge 是两个独立启动的服务，App Server 是 Bridge 的子进程。Tunnel 停止或重启不应终止 Bridge 或 App Server；Bridge 或 App Server 退出可能中断所有活动 Turn。这是 R2 明确接受的边界，不承诺执行进程跨 Bridge 崩溃存活。仅负责关闭自己创建的进程/管道；不得停止用户其他 Codex CLI 或 Desktop 实例，不接管其他已运行的进程。
- 子进程退出或协议连接不可用时，明确标记连接失效，结束在途等待，拒绝旧 epoch 的写入与审批。重新连接只执行原生初始化与历史查询；不得自动重放或恢复旧 Turn。无需守护进程、自动重试调度器或原生服务更新器。

### 3.1.1 为什么选 R2 而不是 R1

| 接入方式 | 适用范围 | R2 决策 |
|---|---|---|
| 官方 SDK / Exec | 非交互式或程序化执行、流式结果与会话续接 | 不纳入首版；不假定提供完整双向审批和 steer 能力 |
| 直接 App Server stdio | 完整原生 Thread、Turn、审批、事件 | 唯一实现路径 |
| Daemon + Proxy / Socket | 共享已有服务、希望客户端退出后保留原生执行等特殊需求 | 首版明确排除；只有实际遇到独占子进程生命周期不满足需求时另行评估 |
| Tunnel 直接启动 stdio MCP Bridge | 最小连接演示；进程与 Tunnel 耦合 | 不作为正式部署，也不要求额外实现另一套 MCP transport |

选型理由：直接 stdio 是 App Server 默认通信形式；省掉 Proxy 与 Socket/WebSocket 握手及 Daemon 版本、安装、更新、共享进程冲突。Node 的子进程生命周期属于正常通信资源管理，不是新建运行时管理平台。独立 HTTP MCP 虽然需要一个 loopback 端口和本机访问认证，但它使 Tunnel 重启不会直接终止多个项目的执行。与 R1 相比，减少了正式接入路径和验收分支。G01 不通过，仍然停止完整开发；G02 或 G04 不通过，报告实际限制并重新决策，不擅自启用其他后端。

### 3.2 版本与认证

- Node.js 采用一个经过实际测试的受支持 LTS 版本；记录精确 Node、npm、Codex、MCP SDK、Tunnel 版本，锁定依赖，不默认升级。
- 从本机 `codex --version` 及 `codex app-server generate-json-schema --out <dir>` 获得协议基线。确保生成 Schema 与 Bridge 实际启动的 Codex 可执行文件属于同一版本，不以网上 main 分支或另一个 PATH 入口的 Schema 替代。以实际版本 Schema 判定字段、能力和稳定 API。若该版本不支持某方法，不假造接口。
- Codex 沿用本机已授权的正常登录与原生权限配置。Windows 用 `npm run start` 启动。首次使用时输入一次 Tunnel ID 和 Runtime Key，后续从当前用户的 `%LOCALAPPDATA%\CodexBridge\tunnel.local.json` 读取。Runtime Key 使用 Windows DPAPI 加密保存，并通过环境引用交给 Tunnel Runtime。用 `npm run start:configure` 更新保存的凭据。
- Windows 的 `npm run doctor` 只读检查原生 Codex 版本、本机 Bridge 的认证和就绪状态，以及 Tunnel Runtime 的本机 `/readyz`。默认模型和推理等级来自运行中的 Bridge。三项就绪返回退出码 `0`，任一失败返回 `1` 并指出故障组件。ChatGPT 到本机的端到端访问单独调用 `bridge/status` 验证。
- 通过现有 ChatGPT 支持的自定义 MCP 授权建立远程访问。仅可信本人可使用；本机 HTTP 独立令牌只保护 loopback 接口，不证明远端调用者身份。若现有私有连接不能提供可信访问控制，先补足宿主支持的认证授权，否则禁止启用写操作。
- 保持本机同一 OS 用户的边界认知：进程隔离与清理环境变量不等同于隔离同一用户可访问的所有文件。

## 4. 多项目、多会话通信

V1.0 为单用户、可信本人使用，不构建多租户权限系统。Chat 会话和 MCP session ID 不假定一一对应；也不假定宿主会传入可信的 Chat 会话 ID。Chat 通过显式原生 `threadId`、必要时 `turnId` 和 `cwd` 选择目标。

- 每个独立研发需求通常使用一个持久化原生 Thread（`ephemeral: false`），同一项目可有多个 Thread；同一 Thread 可包含多个顺序 Turn。
- 创建 Thread 使用明确本机 `cwd`，由本机配置授权的工作目录限定；不创建项目数据库。不同项目分别使用不同目录；同项目并行修改必须由用户/Codex 使用独立 Git worktree 或独立 checkout，Bridge 不负责创建 worktree、Git 锁、合并或调度。
- 多个 Chat 会话保存/引用各自的 Thread ID。切换会话或丢失上下文时，通过原生历史查询定位，并由用户核对项目名称/目录再续接。不得默认选择最近一个全局 Thread。
- 每条原生 App Server 客户端连接使用独立 RPC ID。普通事件按 Schema 中的 `threadId`（或确定的原生对象归属）分发；例如 `thread/started` 中可能是 `params.thread.id`，不得仅写一个固定字段提取规则。早到事件先按原生 ID 暂存，待合法调用归属明确后可见；需要 Turn 时继续按 `turnId` 筛选；响应按请求关联返回。未能可靠归属的全局/未知消息不能广播到其他项目。
- 每 Thread 具有独立内存事件游标；读取 A 不消费、推进 B 的游标。审批请求只能由对应 Thread 和有效句柄响应。V1.0 防止通信串线，不声称以 Thread ID 实现不同用户或同一用户不同 Chat 会话的强授权隔离；若需要后一种保证，需验证宿主可信身份绑定后另行设计，不在本版伪造。
- Codex 的原生多 Thread 并发、模型用量、速率限制及实际资源上限由宿主决定。POC 至少实际验证三个项目并行，不允许把串行执行描述为并行。若一个 App Server 不支持目标并发，则 G04 不通过，记录证据交由用户决定是否调整目标或另行设计多连接；本版不预先实现多进程池、调度器或自动切换。

## 5. MCP 工具契约

App Server 发出的服务端主动 Request 以普通 MCP 工具结果返回，而非直接作为 MCP 服务端主动请求穿过 Tunnel；v0.0.21 dispatcher 的通知/最终响应转发边界是采用这种方式的理由。V1.0 不依赖 MCP Elicitation 支持或后台主动推送。

仅四个外部工具；不为每个 App Server 方法单独造业务对象。工具定义、MCP 注解必须准确反映副作用。所有参数和原生结果以实际版本 Schema 为依据；以下是 Bridge 外层契约及示例，不是对 Codex 原生 Schema 的替换。

### 5.1 `codex_query` —— 只读查询

输入：`{method, params?, expectedEpoch?}`。建议只读允许列表：`thread/list`、`thread/read`、`thread/loaded/list`、`model/list`、`thread/turns/list`、`thread/items/list`（后两项仅在实际版本提供时启用）。`bridge/status` 是唯一建议的本地诊断虚拟方法，返回 `epoch`、连接就绪状态、版本及已支持方法，不返回密钥或本机无关信息。原生分页保持原生 cursor，不自研分页系统；Thread 列表只返回本机授权范围内数据，不能读取其他项目或账户的无关历史。可能跨范围的查询按实际 Schema 安全限定；无法限定则不开放。健康状态查询不创建会话。

输出：`{epoch, state: "ok" | "pending" | "error", rpcId?, result?, error?}`，短查询直接返回原生结果；慢查询可以通过 requestId 单独取回。原生错误的 code/message/data 保持语义，敏感信息不外发。未指定 expectedEpoch 可用于首次 `bridge/status`；其他查询不得跨代次误取旧关联。若查询返回 pending，使用返回的 rpcId 和 epoch 取结果。

### 5.2 `codex_call` —— 原生执行请求

输入：`{expectedEpoch, requestKey, method, params}`，requestKey 是客户端为这一次调用分配的唯一字符串，重试使用同一个 key。默认方法允许列表：

| 方法 | 用途 |
|---|---|
| `thread/start` | 新建持久化 Thread |
| `thread/resume` | 续接已有 Thread，订阅后续事件 |
| `turn/start` | 提交原生输入并启动执行 |
| `turn/steer` | 追加指令，携带原生 `expectedTurnId` |
| `turn/interrupt` | 中断指定 Turn |

`thread/start` 示例：

```json
{
  "expectedEpoch": "epoch-example",
  "requestKey": "flowkit-start-001",
  "method": "thread/start",
  "params": {"cwd": "D:\\workspace\\flowkit", "ephemeral": false}
}
```

`turn/start` 示例：

```json
{
  "expectedEpoch": "epoch-example",
  "requestKey": "flowkit-turn-001",
  "method": "turn/start",
  "params": {
    "threadId": "thr_example",
    "input": [{"type": "text", "text": "按确认的需求修复问题并运行相关测试，未经授权不要合并或发布。"}]
  }
}
```

输出：`{epoch, state: "ok" | "pending" | "error" | "unknown", rpcId, result?, error?}`。短 RPC 正常返回原生结果；默认等待预算不超过 15 秒，慢 RPC 返回 pending 和 rpcId，由 `codex_receive` 取最终 RPC Response。此等待时间仅限制 MCP 调用，不限制 Codex Turn 执行时长；`turn/start` 返回成功不代表任务完成，`turn/interrupt` 返回成功不代表已经完成中断。

请求去重：同一 epoch 内，相同 requestKey 和相同请求返回既有记录或 pending/result，不再转发；不同内容使用相同 key 拒绝。记录为有限内存通信关联，不建任务表。关联空间满时拒绝新请求，不静默淘汰未完成请求；已完成关联可按明确告知调用方的有界窗口淘汰。超出窗口不能保证防重，客户端不得以旧 requestKey 自动重新提交；先通过原生状态核对实际结果。传输超时、进程崩溃或响应丢失时明确 unknown；调用者先查询原生 Thread/Turn 状态再决定，禁止自动重放有副作用的操作。旧 epoch 请求拒绝，不跨进程声称 exactly-once。

### 5.3 `codex_receive` —— 接收执行事件与待响应请求

输入：`{epoch, threadId?, rpcId?, cursor?, waitMs?, limit?, detail?}`。必须选择 threadId 或 rpcId 之一；rpcId 模式只返回该 RPC 的晚到响应，解决 Thread 尚未创建时的结果定位；不提供无范围的全局事件流。默认 `waitMs=15_000`、最大 `30_000`；默认 `limit=20`、上限 100；另设有限字节预算（建议每次结构化输出 128 KiB 起步，根据 Chat 实测可调整）。默认 detail 为关键事件；详细模式按需。`threadId` 与 `rpcId` 二选一；`rpcId` 读取只限于当前已授权调用的关联记录。返回示意：

```json
{
  "epoch": "epoch-example",
  "threadId": "thr_example",
  "messages": [
    {"sequence": 12, "message": {"method": "turn/completed", "params": {"threadId": "thr_example", "turn": {"id": "turn_example", "status": "completed"}}}}
  ],
  "pendingRequests": [],
  "nextCursor": "opaque-example",
  "hasMore": false,
  "gap": false
}
```

- 单一原生连接 reader 持续读取输出；按行解析 UTF-8 JSONL，处理跨 chunk 分片、CRLF、同一 chunk 多行和 EOF；区分 Request、Response、Notification、Error。保留原生语义；短响应由调用路由器直接匹配，晚响应可在有限内存记录中查询。
- 每 Thread 有界缓冲，按接收顺序编号；cursor 不跨 epoch 或 Thread 混用；读取不删除数据，不因某次工具响应丢失而跳过事件。首读无 cursor 时从可用窗口开始，明确窗口范围。
- 默认传递 Turn 状态、关键执行结果、文件/命令状态、错误及审批请求，细粒度 delta 可合并或按需返回，不能把合并数据冒充原始消息。关键原生输出超限时告知截断、范围及原生查询方式，不静默丢弃。
- 普通历史事件过期/溢出时返回 gap 和可用窗口。通过原生 `thread/read`、`thread/turns/list`、`thread/items/list` 等回查可持久化结果；并非所有瞬态事件都可恢复。不能无限阻塞原生连接读取，也不能声称无损永久事件流。
- 待响应服务端 Request 独立保留在有限内存 pending map；在有效期内反复可见。新请求容量不足时依据对应原生协议失败关闭/取消，记录错误，不自动批准、不静默丢弃审批。处理后或原生 `serverRequest/resolved` 到达后更新/清理，保留短期结果去重。
- 到达原生 `turn/completed` 必须读取实际 `turn.status`：`completed`、`failed`、`interrupted` 等不能混同。执行进度、测试成功和 PR 已合并必须依据实际原生输出及 GitHub 证据确认。
- `codex_receive` 为查询性质，不推进破坏性的全局消费游标，不在读取期间触发新的 Codex 任务。

### 5.4 `codex_respond` —— 回复服务端主动请求

输入：`{epoch, threadId, requestHandle, result | error}`。`requestHandle` 是 Bridge 生成的短期不透明通信句柄，绑定 App Server 连接代次、原生 Request ID（保留字符串/整数原始类型和精度）、method 与 Thread；不作为任务 ID，也不作为远端用户授权凭证。返回 `forwarded`、`alreadyResponded`、`stale`、`unknown` 或结构化错误；`forwarded` 仅表示消息已写回，不等同于批准动作已完成。

只允许有效的待响应 Request，按当前原生 Schema 校验对应决策；结果和 error 二选一。命令、文件、追加权限、MCP elicitation 等按实际稳定接口处理；实验性动态工具或 `requestUserInput` 若当前稳定版不支持，不强行开启。未知/不可处理请求采用原生支持的错误或拒绝语义；不要伪造成功，也不要把令牌刷新、attestation 或秘密直接交给 Chat。

审批流程：从 `codex_receive` 返回实际申请内容（命令、路径、原因、权限范围等），Chat 展示给人，用户明确决策后再调用 `codex_respond`。不能把模型自行判断或参数中的布尔值当成人类授权证据。若宿主没有可验证的确认机制，涉及升级权限、沙箱外操作等须由本机操作者明确确认，或者按原生方式拒绝/取消；不开发独立审批平台。默认不自动接受长期授权、不自动改变 Codex 策略。拒绝过期、错误 Thread、错误 epoch、重复或已 resolved 的回复。实际批准、拒绝和取消均需验收。普通审批请求的 `requestHandle` 只防止错配，绝不是访问凭据或授权证明。

本机操作者可以选择 Codex 原生 `auto_review`，由 App Server 在内部处理符合条件的审批。发给 Bridge 的人工审批请求仍走上述流程。远端工具无权选择审批人。

> **历史审批方案。** 下文记录 R2 当时设计的本机人工配对流程及作为待验证候选的自动配对。现行流程无需配对码，允许决定仍需在本机 Bridge 窗口独立确认。实际步骤见 [Windows 审批流程](windows-workspace.md#在-chatgpt-会话里处理审批)。

本机交互式启动时默认提供网页命令审批，保持本机配置的审批策略和审批人。`approvalPolicy: never` 时关闭网页审批。配对码只在本机 Bridge 终端显示，由操作者输入会话内卡片。浏览器用配对码为当前 epoch、Thread、请求句柄和选定的决定计算签名。Bridge 验证签名、作用域、请求类型和有效期后，沿用原有 `codex_respond` 的原生回复和去重逻辑。网页卡片覆盖能完整展示命令及工作目录、无需额外授权范围的请求，并支持原生允许的拒绝或取消。终端仍支持其他人工批准。配对码和签名的有效性限于本次 Bridge 进程。

## 6. 通信实现与最小安全边界

内部只需少量职责（不强制每项拆成一个文件或类）：

- 官方 MCP transport/tool 注册；本机访问认证；准确工具注解。
- 原生 App Server 子进程连接及 stdio JSONL reader/writer；一次连接一次原生 `initialize` → Response → `initialized`；默认关闭 experimental API。
- RPC 请求关联、唯一 ID、晚响应、去重及 epoch；数字 Request ID 若超出 JS safe integer，必须采用保留原始数字 token 的无损处理或等效实现，不随意改变 ID 类型。
- 原生事件路由、有限缓冲、等待与超限处理；pending Server Request 响应关联。单一持续 reader，不按工具请求重复读取原生连接；写入按帧序列化并处理管道背压，限制单帧大小，解析失败时明确连接错误而非吞掉消息。App Server 线协议与 MCP 外层协议分离：App Server 的 JSONL 消息通常省略 `jsonrpc` 字段，实际安装版本 Schema 为准；MCP 外层由 SDK 处理。
- 本地配置与最小错误诊断；日志不含敏感请求正文、token 等；App Server stderr 不混入协议字节流，MCP 返回只包含协议消息。

不是自研权限系统，但对远程通信入口仍需建立最小安全边界：

1. 本机只配置已授权工作目录（静态列表，不做管理后台），Windows 路径检查实际解析路径、大小写、盘符/UNC、junction/symlink/reparse point 等，不仅做字符串前缀比较。无法确认的目标拒绝。Thread 恢复、输入中可能改变 cwd、环境、额外可写根、模型 provider、配置和 Sandbox 的字段同样按本机约束检查。不能只验证 `thread/start` 然后让 `turn/start` 任意改写 cwd。静态入口限制不是替代 OS/Codex 沙箱，也不保证阻止 Codex 原生获准的所有外部读取。
2. 默认使用原生 `read-only`，本机可选择 `workspace-write`。私有连接的本机操作者也可以显式选择原生 `danger-full-access`，让任务以启动 App Server 的操作系统用户权限访问文件和网络。`allowedRoots` 用于校验会话工作目录和历史范围。`approvalPolicy` 默认 `on-request`，`approvalsReviewer` 默认 `user`。本机可显式选择 `never` 关闭审批提示，或在 `on-request` 时选择原生 `auto_review`。选择 `workspace-write` 时，本机可用 `workspaceWrite.networkAccess` 启用联网，默认为关闭。远端输入只允许使用本机选定的权限。全访问验收应验证工作目录之外的文件读写，以及未列出目录作为会话工作目录时的拒绝结果。
3. 默认不开放 `thread/shellCommand`、`process/*`、`command/exec`、`fs/*`、账户登录/登出/令牌、配置写入、删除 Thread、注入任意模型历史等与正常对话无关或可绕过约束的 RPC；原生 Codex 在 Turn 内按其规则使用命令、文件、Skills、MCP 等。明确写工具（`codex_call`、`codex_respond`）不能宣称 readOnly。
4. 禁止将 Tunnel key、Codex auth token、环境秘密、凭据文件或不相关本机数据作为工具结果传出。仅授权本人使用，不转成公共连接器；普通 Chat 多会话逻辑路由不是用户身份隔离。
5. 无需新建 GitHub 操作工具；代码修改、测试、Commit、Push、PR、Merge 在 Codex 原生执行环境中依据用户授权处理。Chat 默认负责静态复审、提出最终建议；Codex 按需补充实际复证。未经用户授权不合并、不发布、不强推、不变更生产资源。

## 7. 典型交互、重连与长任务

```mermaid
sequenceDiagram
    participant C as ChatGPT Chat
    participant B as Codex Bridge
    participant S as Codex App Server
    C->>B: codex_query bridge/status
    B-->>C: epoch, ready, version
    C->>B: codex_call thread/start
    B->>S: thread/start (原生 RPC)
    S-->>B: threadId
    B-->>C: 原生结果
    C->>B: codex_call turn/start
    B->>S: turn/start
    S-->>B: turnId
    B-->>C: 原生结果
    loop 仅在 Chat 主动读取期间
        S-->>B: 原生事件 / 服务端请求
        C->>B: codex_receive(threadId,cursor)
        B-->>C: 关键消息、游标、待回复请求
        opt 需要用户决定且获得真实确认
            C->>B: codex_respond
            B->>S: 原生 JSON-RPC Response
        end
    end
    S-->>B: turn/completed + status
    C->>B: codex_receive 或 codex_query
    B-->>C: 完成结果或原生历史
```

- 正常调用：Chat 得到 threadId、turnId 后按需接收；执行中的调整用 `turn/steer`，指定 `expectedTurnId`；中断用 `turn/interrupt`，等待实际中断状态。完成后同一 Thread 开新 Turn 继续复审/修复。
- 长任务：Tunnel v0.0.21 文档的单次托管请求绝对期限为 120 秒（含排队），进度通知不延长，消息 envelope 上限 10 MiB，速率上限 600/min。短 RPC、有限等待和分批读取遵守这些限制；不使用一个 MCP 请求等待整个开发任务，不把取消一次 receive 当成取消 Turn。
- Chat 回合结束：本机 Codex 是否继续取决于进程、连接及原生状态；可在后续用户回合查询同一 Thread。不保证 Chat 自动唤醒、自动轮询或自动派发修复；这不是 Bridge 可单独解决的能力。
- Tunnel 网络断开/重启：独立 Bridge 保持原生客户端连接和 reader，独占 App Server 子进程继续运行（须实证）。恢复后新 MCP session 可读取同一 epoch 下的事件和待响应请求，不要求旧 MCP session 恢复；G08 必须实证。
- Bridge 或 App Server 连接退出：旧连接的在途 RPC、事件游标和审批句柄作废，状态为 unknown/断开；Bridge 退出可能中断其全部活动 Turn。重新建立原生连接时生成新 epoch，按原生历史定位 Thread，并在实际协议允许时 `thread/resume`；待审批只有在原生重新发出且用户重新确认后才可处理。不得重放旧 Turn，不承诺活动 Turn 原地恢复。App Server 子进程意外退出时，不对未确认的操作自动重试；可由本机操作者重启 Bridge 或通过明确的重新连接操作恢复原生通信。原生持久化 Thread 与 Bridge 临时通信缓存不是同一概念。
- GitHub 正式交付：确认需求→Codex 在独立分支开发→测试和 Commit/PR→Chat 获取精确 Head SHA 与 Diff 静态复审→有问题向同一 Thread 发修复指令→以新 SHA 复验→按授权合并。PR 和 CI 为事实证据，Bridge 不存储业务交付记录。

## 8. 建议代码组织与启动方式

```text
codex-bridge/
  package.json
  package-lock.json
  src/
    index.mjs              # 启动/关闭、配置
    mcp.mjs                # 官方 SDK transport 与四个工具
    app-server.mjs         # 原生 stdio / JSONL 与 JSON-RPC
    messages.mjs           # RPC 关联、路由、内存缓冲
    boundary.mjs           # 入口方法/参数边界及认证
  tests/
    unit/
    integration/
    e2e/
  README.md
  config.example.json      # 不包含真实凭据
```

文件组织仅为建议；可进一步合并，不强制增加类、包或目录。依赖官方 MCP SDK、Node 标准库、Codex CLI；必要时使用经过验证的无损 JSON/schema 校验库，避免重写通用协议库。不要引入 Web 框架、数据库、队列或工作流框架作为前置依赖。

本机运行配置位于仓库根目录的 `config.local.json`。仓库跟踪的 `config.example.json` 提供示例字段。Git 忽略 `config.local.json`，已有本机配置可按需加入新字段。下例在指定工作区内修改文件，允许命令联网，并为新会话选用本机 Codex 账号可用的模型和推理等级。

```json
{
  "allowedRoots": ["D:/Worker"],
  "sandbox": "workspace-write",
  "approvalPolicy": "on-request",
  "approvalsReviewer": "user",
  "workspaceWrite": { "networkAccess": true },
  "defaultModel": "gpt-6.2-sol",
  "defaultReasoningEffort": "high"
}
```

| 配置 | 类型与取值 | 缺省行为与作用 |
| --- | --- | --- |
| `allowedRoots` | 1–32 个已存在的绝对目录 | 在默认只读模式下可省略，使用 Bridge 的本机临时工作区。写入模式需要显式配置。 |
| `sandbox` | `read-only`、`workspace-write`、`danger-full-access` | 默认 `read-only`。选择原生文件和网络权限。 |
| `approvalPolicy` | `on-request` 或 `never` | 默认 `on-request`。按本机配置应用到会话新建、恢复和任务执行。显式设置 `never` 关闭原生审批提示。沙箱规则和 ChatGPT 宿主的工具审查各自生效。 |
| `approvalsReviewer` | `user` 或 `auto_review` | 默认 `user`。`auto_review` 要求 `on-request` 和已安装 App Server 的协议支持，由 Codex 自带的审查代理处理适用请求。 |
| `workspaceWrite.networkAccess` | 布尔值，仅用于 `workspace-write` | 默认 `false`。设置于会话新建、恢复和任务执行。该设置控制沙箱内命令联网。 |
| `defaultModel` | 1–256 个字符，无空白和控制字符，使用 `model/list` 返回的 `model` 值 | 省略时由 Codex 选择。只用于新建会话。恢复会话和后续 Turn 沿用原生选择。 |
| `defaultReasoningEffort` | 1–64 个字符，以小写英文字母开头，使用所选模型在 `model/list` 中的推理等级 | 省略时由 Codex 选择。新会话通过原生 `model_reasoning_effort` 应用。恢复会话和后续 Turn 沿用原生选择。 |
| `tempArtifactsDir` | 本机绝对目录路径，可省略 | 为任务请求的临时文件提供默认保存位置。成功的 `thread/start`、`thread/read` 和 `thread/resume` 在 RPC 响应顶层返回会话的稳定子目录 `artifactDirectory`。用户指定的目的地优先，写入和按需建目录由 Codex 在现有权限下执行。 |
| `port` | 1–65535 的整数 | 默认为 `8765`，用于解决本机端口冲突。 |
| `codexExecutable` | 本机 Codex 原生可执行文件的绝对路径 | 省略时自动发现。 |
| `host` | `127.0.0.1` | 保留兼容。默认监听该地址。 |

改动后重启 Bridge。无效字段和值会导致启动失败，提示指出对应字段。已安装原生协议缺少显式模型、推理等级、联网设置或原生自动审查所需的能力时，启动失败并说明缺少的能力。`bridge/status` 返回当前配置的 `sandbox`、`approvalPolicy`、`approvalsReviewer`、`defaultModel`、`defaultReasoningEffort`、`tempArtifactsDir`，以及 `workspace-write` 模式下的 `workspaceWrite.networkAccess`。未设定的模型、推理等级和临时产物根目录返回 `null`。Bridge 核验原生会话响应中的模型、推理等级和权限，匹配后允许执行任务。

配置专项验收覆盖默认配置、两种审批策略、工作区联网开启与关闭、新会话模型和推理等级、恢复时无默认覆盖、非法本机配置与远端策略覆盖。原生协议验证记录新建和恢复的实际响应。命令联网验收使用真实 Windows 主机和可控的无敏感数据地址，分别核对两种联网设置。供应商、MCP、Skills 和登录由 Codex 原生配置决定。Windows 启动验收覆盖 npm 入口、首次保存、后续免输入和凭据轮换。

本机 `spawn` 通信示意（不是完整可执行 POC；实际环境、错误处理和初始化按 G02 复核）：

```js
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// executable、approvedCwd、filteredEnv 均由本机受信任配置构造，不接收远端任意覆盖。
const child = spawn(executable, ['app-server'], {
  cwd: approvedCwd,
  env: filteredEnv,
  stdio: ['pipe', 'pipe', 'inherit'],
  shell: false,
  windowsHide: true
});
const lines = createInterface({ input: child.stdout });
// 实现中使用有界、无损解析并正确处理请求/响应/通知、退出与背压。
// 完成 initialize -> initialized 后，复用该连接承载原生 Thread/Turn。
```


部署顺序：

1. 记录 `node --version`、`npm --version`、`codex --version`、实际 Codex 可执行路径及本机正常登录状态；生成实际 App Server Schema。
2. 完成 G01 的独立最小写工具验证。不通过则停止完整开发；通过才继续搭建本机 Bridge，使用固定授权目录与独立凭据。
3. 从官方发布资产安装 Runtime 构建并核验版本/校验信息。停止原 embedded demo（不重置或删除现有 Tunnel），独立启动 Bridge。
4. 使用已有 Tunnel ID 和 Runtime Key 配置 Runtime 指向 `http://127.0.0.1:8765/mcp`；认证凭据以环境引用或受保护文件交给相应进程。使用官方 `--mcp.server-url` 和 `--mcp.extra-headers`（及需要的 discovery headers）；具体 Windows 命令按实际安装路径与配置生成，禁止在日志、命令行或共享文件中明文输出密钥。
5. 确认 Runtime ready、Bridge status、原生 stdio 客户端连接已初始化及账户可执行状态；在 ChatGPT 刷新/重新审核自定义 MCP 工具定义（工具快照不会自动更新），核对四个工具和实际授权。
6. 执行 G02–G09，记录每项证据、未通过项及实际限制。

## 9. 最小开发与验收计划

不是九套开发子系统。只按风险安排三个批次：A=G01 权限验证；B=G02–G07 通信核心；C=G08–G09 实际部署和研发闭环。先以最小实现证实关键链路，再补齐失败处理，不为了虚构场景扩大范围。

| 门禁 | 场景 | 必须有的真实证据 |
|---|---|---|
| G01 | Chat 自定义 MCP 写权限 | 明确授权的临时文件标记写入、现场回读；工具正确标注副作用；若宿主不支持则停止 |
| G02 | App Server 双向通信 | 实际服务版本/schema、初始化、原生响应和错误；模拟/真实 server request 分辨；未知方法拒绝；stdio JSONL 分帧、Windows 真实可执行入口与原生 ID 精度测试 |
| G03 | 原生 Thread/Turn 续接 | 创建持久化 Thread、执行一次 Turn、取得最终状态及历史、进程重启后原生恢复同一 Thread；不得重放旧执行 |
| G04 | 多项目并发 | 三个授权测试目录、三个 Thread/Turn，原生事件时间区间真实重叠；各项目结果与本机变更归属一致，若宿主限制则明确失败/约束 |
| G05 | 消息隔离 | 至少两个独立 Chat 会话；交错调用/query/receive；A/B 各自消息、晚响应、cursor 和 pending approval 不串线；错误 scope/epoch 被拒绝；注明单用户非身份隔离 |
| G06 | 长任务和跨回合 | 实际超过 120 秒的 Codex Turn，单次 MCP 返回不超时预算；Chat 停止读取一段时间后可查询结果；重复读取、gap、慢 RPC、MCP 失败不重复提交均有证据 |
| G07 | 追加、审批、中断 | 真实原生 steer/interrupt；批准、拒绝、取消的服务端请求完整往返；过期/重复/错 Thread 回复拒绝；无可靠用户确认时失败关闭；禁止危险 RPC 与配置覆盖 |
| G08 | 断线和重启 | 活动 Turn 中停止/重启 Tunnel，Bridge 与 App Server PID/epoch 不变，重新连接可查结果；另测 Bridge 退出和 App Server 崩溃的真实中断边界、旧 epoch/请求/审批失效及 native resume；验证不误杀其他 Codex 进程，不宣称活动 Turn 必然恢复 |
| G09 | 真实研发交付 | 用户授权的低风险修改，独立分支，实际测试输出/退出码，Commit SHA、PR URL、CI 结果及 Chat 静态复审；修复时验证新 SHA；不擅自合并、发布 |

单元/集成测试覆盖：stdio JSONL 分片、多行、CRLF、EOF、畸形消息与连接断开、UTF-8、并发写入序列化、数字/字符串 ID、异步响应乱序、早到通知、pending RPC、相同 key 同请求去重/不同请求冲突、响应未知状态、消息字节/数量上限、cursor 重读与过期、pending 容量、重复审批、原生 resolved/turn completion、进程退出、日志隔离、认证、Windows 路径与权限覆盖。可用 mock App Server 做可重复协议测试，但 G01、G02（真实初始化与原生 RPC 部分）、G03–G09 的实际宿主能力不能用 mock 替代。

每项证据包括实际命令、版本、退出码、事件时间/ID（不含秘密）、原生状态、相关 GitHub 链接及实际失败信息。未运行、环境不满足、权限未授权均记为未通过/未验证，不因设计完整而宣称可用。交付 README 说明 Windows 安装、认证、启动/停止、诊断、并发边界、长任务查询与已知限制。

## 10. 事实来源与设计决策披露

官方依据（继承 V1.0/R1 已核对的资料；实际安装版本须在 POC 固定，不宣称本轮重新完成在线或本机实测）：

- [OpenAI Codex App Server 协议](https://learn.chatgpt.com/docs/app-server)：原生 JSONL/双向 RPC、Thread、Turn、事件、审批、版本 Schema；实际安装版本优先于在线文档。
- [Codex App Server Daemon 官方 README](https://github.com/openai/codex/blob/main/codex-rs/app-server-daemon/README.md)：用于理解被排除的 R1 接入方式和复杂度，不作为 R2 实现依赖。
- [Codex CLI 官方源码](https://github.com/openai/codex/blob/main/codex-rs/cli/src/main.rs)：用于查验原生 CLI 命令与被排除的 R1 接入方式。主分支证据并不代表本机版本。
- [Codex as a platform](https://developers.openai.com/blog/codex-as-a-platform)：SDK/exec/App Server 的能力定位。
- [Connecting custom MCP servers in ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)：写权限、连接及工具快照限制。
- [Tunnel Client v0.0.21 connectors](https://github.com/openai/tunnel-client/blob/v0.0.21/docs/connectors.md)：HTTP/stdio 接入及服务约束。
- [Tunnel Client v0.0.21 dispatcher](https://github.com/openai/tunnel-client/blob/v0.0.21/pkg/dispatcher/internal/processor.go#L873-L990)：请求期间下游通知及匹配响应转发；独立服务端主动 Request 不应直接交给隧道，故封装在普通 MCP 工具结果中。
- [Runtime-only app](https://github.com/openai/tunnel-client/blob/v0.0.21/pkg/runtimeapp/app.go)、[Full app](https://github.com/openai/tunnel-client/blob/v0.0.21/pkg/app/app.go)：正式部署复用较窄运行时构建，不复用 Full Client 内置管理 UI 作为远程执行接口。
- [Tunnel Client configuration](https://github.com/openai/tunnel-client/blob/v0.0.21/docs/configuration.md)、[Release assets](https://github.com/openai/tunnel-client/releases/tag/v0.0.21)：配置和安装参考。

R2 决策：用户要求最终轻量方案，以上一轮客观比较结果为依据，取消 R1 的 Daemon/Proxy 优先验证与双路径选型，固定独立 HTTP MCP + 直接 App Server stdio。四工具协议、内存 epoch/游标/请求关联、有限等待及输出预算、单用户显式 Thread 路由、本地静态授权目录、三批次验收继续有效。具体等待和容量数值、文件组织、示例端口、HTTP 访问认证方案为建议工程默认值，并非用户逐项指定或官方保证。可在不改变职责和验收标准的前提下简化实现。

当前仍有阻断：Chat 的真实写工具许可、实际 Codex CLI 版本及登录、Windows 子进程启动及 Runtime-only 的实际兼容性、三个项目真实并发、跨回合及真实审批确认、Tunnel 重连和实际代码交付尚未实证。此前已验证的只有 Full Client embedded demo 工具通信。本轮只完成设计文件修订，未开发、部署、运行 POC 或修改仓库。G01 不通过，不继续完整实现；G02–G09 必须按证据逐项判定。普通 Chat 结束后不能保证自动唤醒，Bridge 崩溃时活动 Turn 可能中断，这两个边界不通过新增平台功能来掩盖。

## 11. 交付定义（供实际开发者执行）

- 本文就是完整开发前复核与验收基线，无须追读 R1 或历史对话。先验证 G01 并记录事实，再按 G02–G09 落实通信功能。不把 G01 失败当成要求规避平台限制的理由。
- 交付范围：一个 Node.js Bridge 实现、一个可重复的 Windows 启动示例、必要的单元/集成测试、实际 POC 证据与 README。不强制独立进程管理模块或特定目录布局，不创建数据库或额外服务。
- 实施前核对实际 Codex Schema 与原生协议，若任何关键验收不具备条件，列出具体证据、未验证范围及最小建议，不自动切换架构或将 mock 当实证。不要创建额外需求、部署未授权服务、合并 PR 或发布版本。
- G01–G09 全部通过后才认定 V1.0 已达成交付目标；不得以文档完成、单机 mock 成功或单次 Echo 成功代替验收。
