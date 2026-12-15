# 架构

[English](architecture.md) · [中文主页](../README.zh-CN.md) · [支持矩阵](support-matrix.zh-CN.md)

## 从源码运行

在 Git checkout 中执行 `npm ci`，再用 `npm run start` 启动。缺少凭据时会进入交互配置。可用 `npm run config:edit` 编辑配置，用 `npm run configure` 更换已停止实例的凭据。安装命令与源码脚本共享解析、实例选择及默认配置。用 `npm run start -- --foreground` 在当前终端运行。Ubuntu 后台使用启用 linger 的 systemd 用户服务，Windows 使用 Job Object 和当前用户登录触发。每个实例分别保有稳定配置选择、启动快照和运行代次。 [Ubuntu 指南](ubuntu-workspace.md) · [Windows 指南](windows-workspace.md)

## 协作开发流程

```mermaid
flowchart TD
    User["开发者指定仓库、角色和停点"] --> Chat["ChatGPT 核对范围与权限"]
    Chat -->|读取状态或历史| Bridge["Codex Bridge"]
    Chat -->|已授权任务| Bridge
    Bridge -->|原生请求| Codex["选定设备上的 Codex"]
    Codex -->|回执、原生事件和待处理请求| Bridge
    Bridge -->|范围内的证据| Chat
    Chat -->|提问、审批或进度| User
    Chat -->|代码差异、退出码和测试结果| Review["开发者核对结果"]
```

## 通信路径

```mermaid
flowchart TD
    Client["ChatGPT 网页或受支持的客户端"] <--> Connector["私有 MCP 连接"]
    Client -.-> HostedBrowser["可选云端或客户端浏览器"]
    Connector <--> Service["OpenAI Secure MCP Tunnel"]
    subgraph Device["选定的设备"]
        Runtime["Tunnel Runtime"] <-->|已认证的回环 HTTP| Bridge["Codex Bridge"]
        Bridge <-->|stdio 上的原生 JSON-RPC| Native["Codex App Server"]
        Native <--> Execution["原生工具、沙箱与仓库"]
        Native -.-> Browser["可选 Chrome MCP 工具"]
    end
    Service <--> Runtime
```

对话承载用户选择，客户端控制工具调用权限与卡片展示。网页推理档位调整不会改变设备模型、推理强度、Plan 或 Default 模式和任务绑定。桌面客户端的内置浏览器和网页宿主的云端浏览器各有权限。独立 CLI 使用其进程可用的工具。用户日常 Chrome 的扩展需要另行授权。

**全部集成可用时的发现清单**

| 源码 | 工具 | 其中仅 App 可用 | MCP Apps 资源 |
| --- | ---: | ---: | ---: |
| v1.1.2 标签 | 17 | 4 | 3 |
| 源码候选 | 20 | 5 | 4 |

候选新增 `codex_handoff_read`、`codex_handoff_save`、仅 App 可用的 `codex_progress_report` 及 `progress-v2.html` 资源。实际清单取决于设备路由、登记与交接能力、卡片模板、原生提问支持和本机审批条件。客户端还能限制调用。用 `codex_query` 成功查询 `bridge/status` 可验证读取，启动任务还需 `codex_call` 权限。原生事件为范围内的回查提供数据。Bridge 没有提供 MCP Events 订阅或自动派发后继轮次的能力。

启动器使用独立令牌连接 Runtime 与 Bridge 的回环监听端口。上游私有 Connector 控制远端访问。部署由单个可信本机操作者管理，同一 Connector 中的 Chat 共享信任边界。Thread ID、Turn ID、游标和审批句柄负责在连接内关联操作，不提供独立的 Chat 身份。

## 作用域、策略与方法

Bridge 将 `cwd` 解析为实际目录，再核对它是否为本机配置的根目录或其子目录。未接入的 Thread 使用原生当前账户历史范围核验，已加载列表取原生已加载 ID 和 Bridge 接入范围的交集。请求和回执使用从已安装可执行文件生成的 schema 校验。方法同时需要 Bridge 允许与 schema 支持。账户登录、配置写入、直接 shell 和文件系统操作，以及删除或归档历史均不在工具范围内。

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

具备原生 `item/tool/requestUserInput` 请求与响应 schema 时，Bridge 单独通过 `bridge/status.result.userInput` 表示能力，无需改变实验能力开关。问答在原生 Turn 回执核实其显式作用域后才可见。有界队列至少为审批保留一半容量，已核实的阻塞式问答没有本地截止时间。Turn 回执失败时关闭待核实的问答，失去已核实的作用域后待处理回复会失效。对应作用域的待处理列表和原生问答卡显示原生问题及选项标签。卡片直接展示两到五个选项，更多选项使用紧凑选择控件。问答卡状态按钮使用原 epoch、Thread、Turn 和句柄，只读核对待处理问题或已有回执，并区分已转发、结果未知、无留存证据及作用域失效。回答超时后保留只读核对。审批工具不能读取或回答问答，进度卡也不计入审批数。`codex_respond` 只发送一次已验证答案，回执不含答案原文。原生 Guardian 可能将回答保留为审查证据。 本次 ChatGPT 原生问答同 Turn 往返已有实测，其他客户端与模式见[支持矩阵](support-matrix.zh-CN.md)。[问答回包格式](#回答原生-plan-问题)

用户通过原生问答、审批或表单卡片提交后，卡片可以请求宿主在当前会话中只读查询一次。条件包括回复已转发、原生请求提供明确的原 Turn ID、原接入仍已核实，以及宿主支持文本消息。消息只包含作用域标识和转发状态。宿主接收、原生转发与操作结果分别核对。无法发送或送达未确认时，可在会话中请宿主查询原 Turn。状态查询不会重提回复或启动任务。新卡片的送达仍需真实宿主验收。

## Chat 只读进度

只有 `turn/start` 回执为 `ok`、Turn ID 已核实且对应原 Connector、epoch 和 Thread 时，才可确认原生已接受。经校验的精简成功回执有同样的效力。可选跟踪提示只记录回执生成时的已核实状态。`pending` 使用原 Connector、epoch、`rpcId` 和 `waitMs: 0` 读取。`error` 或 `unknown` 按实际回执报告，禁止宣称已接受或再次派发。未知写入或回执过期时先只读对账原回执及历史。宿主在核实接受后为短任务设置有界的同步耗时和读取预算，5 秒是初始建议。长任务、时长未知或明确异步的任务直接进入跟踪核查。即使只有一条命令、未登记项目，“启动后简报进度并结束首轮，完成后汇报”也表示需要异步跟踪。用户无需明确说“打开进度卡”，也无需重复确认。已核实的完成、失败或中断直接用正文报告，自动新开进度卡为零。

自动开卡前，用原 Connector、epoch、Thread、Turn 及已核实的 `expectedDeviceId` 和 `expectedAdmissionGeneration` 有界调用 `codex_progress_read`。同一快照须提供 `activeTurnVerified: true`、`ready` 和 `inProgress`，并完全匹配原作用域、设备与代次。Bridge 只在绑定读取核实同一 Turn 仍活动时提供这个可选事实。若证据缺失或不明确，沿原作用域用正文报告可核实事实，包括旧 Connector 同时返回历史 `inProgress` 和 `ready` 的情况。版本号、历史提示和其他 Connector 的证据不能代替这个事实。

另用 `waitMs: 0` 读取一次有界的 `codex_receive` Thread 窗口，独立核对待处理请求。已核实的阻塞审批、问答和表单优先。多个请求可操作且用户尚未指定时，由用户通过宿主控件或文字选择具体请求。单一可操作请求或已核实的明确选择可直接处理。展示原生交互前复核原 Connector、epoch、Thread、Turn、句柄及可操作状态。正在响应的请求先只读核对。表单沿用现有审批工具。进度文案只标识待处理表单，原生交互决定可用操作。保留独立本机确认和原生问题、表单限制。必要时使用已有合法文字或本机路径，禁止在原生问答或文字回退中索要或披露凭据。

只有仍核实运行且确需异步跟踪的 Turn 才可自动开卡。仅有历史运行状态、作用域失效或证据冲突时用正文。先用简短可见正文说明任务目标、已核实状态、限制及必要的只读回查方式。核查通过且用户偏好允许时，最后调用必要的进度卡工具。宿主会将内嵌卡片显示在生成的答复正文之前。单独核对调用顺序，接受这一布局，不强制移动卡片。按设备、epoch、Thread、Turn、接入代次和卡类型去重，原生请求再区分句柄。跟进时复用已有卡或用正文，也可按用户明确要求只读打开历史卡。宿主无法渲染或复用时用正文，并把相应门禁记为 BLOCKED；能力尚未实证时记为 UNVERIFIED。

原 Turn 已核实运行且确需异步跟踪时，从首次汇报起就要保留只读刷新入口，即使没有待决事项。优先复用可访问的卡片，不重复提供控件。只有符合上述条件时才开一张卡。没有可用卡片时，包括原卡空白或无法访问时，提供绑定该 Turn 的宿主刷新按钮。若按钮不受支持或能力未核实，说明限制并给出简短等价的文字选项。结果不明时先只读核对。开卡成功、出现应用外壳或取得 `report.ref` 均不能证明控件可用。卡片可用性或通知送达情况未核实时，从首答起就要在可见正文保留简短的只读回查方式，例如“只读核对本轮进度”。并行跟踪多个任务时写明对象。

顶部 **刷新进度** 按钮使用 `codex_progress_read` 读取卡片绑定的 epoch、Thread 和 Turn，并沿用该卡片的续读状态。事件窗口使用 `waitMs: 0`，历史读取有界。可见且受支持的卡片每 60 秒发起一次独立读取，两次读取之间不占用服务端请求或连接。卡片隐藏、终止、关闭或过期后停止自动刷新。有效的终态卡片仍可手动刷新。代次或读取状态失效时显示恢复提示，刷新不会发起任务。

普通进度、过程更新和终态汇报应结合任务语境，按用户当前语言简明表达，中文对话用中文。区分已核实的原生状态和工程验收。按需说明已完成、当前和剩余工作、关键证据摘要、未知项、阻塞、风险、下一步及用户需要采取的行动。正文不直接回显工具参数和结果、JSON、日志、差异、代码、内部标记、诊断或中间材料。仅在用户明确要求诊断时提供必要、有界、获授权且脱敏的技术证据，绝不披露秘密。

底部 **在对话中汇报** 要求宿主支持文本消息，且卡片有已核实的设备和接入绑定。卡片通过一条 `ui/message` 文本发送本地化请求和原作用域。宿主核对原 Connector、设备、epoch、Thread、Turn 和接入代次，用正文或表格汇报，包含已核实的待处理请求。宿主不得调用 `codex_progress_card`、新开卡片或 Turn、发起写入。回执只证明收到消息。已有 iframe 通过原读取路径更新。

顶部按钮只更新卡片。底部 `refreshProgress` 请求不允许改变绑定、恢复工作或转派。独立核实的原生阻塞请求仍按专用流程优先处理。只有单独的宿主操作才能把查询与原任务中已明确授权的具体步骤结合。须指明任务、步骤和停止点，先核对作用域、授权、状态和回执，再执行。不得从刷新推导出该操作，也不在进度卡上增加复合按钮。

客户端可能在用户消息气泡中显示含作用域的完整请求。宿主指引只能引导正文，无法隐藏客户端工具轨迹。消息送达、回复正文、消息气泡、卡片呈现、工具轨迹及可见顺序需逐宿主分别核验。本地夹具、SDK 测试和 iframe 模拟覆盖消息与读取路径。

卡片展示已有证据支持的计划、当前阶段、已完成项、下一步、待审批和最近成功查询时间。完整且当前的原生计划可以确定阶段；其他情况下，现有阶段区可展示同一 Turn 的一条执行活动。快照的可选 `activity` 包含原生种类 `kind`、开始或结束 `phase`、事件序号 `sequence` 和状态 `state`。`current` 要求已核实 Turn 正在运行，并且能确认同一原生 item 尚未结束，区间内没有证据丢失或未读后缀。返回前 Bridge 会比较最后一次读取位置与该 Thread 现有事件窗口的最新序号。窗口前移时，活动降级为最近观察或未知，由同作用域刷新处理新事件。终检无法确认 Turn 仍活动时，运行快照标为待核实，卡片仅提供只读核对，直到取得可核实状态。`observed` 只报告最近一次观察到的原生开始或结束。`null` 表示已核实 Turn 正在运行，但尚未观察到该卡片可显示的执行活动。缺少字段表示活动未知。无活动时，已知的证据缺口仍会提示。阻塞性的原生请求和安全告警仍然优先。终态显示可核实的耗时和观察到的命令退出码。测试结果和最终产物由宿主依据核实后的历史或任务结果报告，不能从命令退出码推断。

进度资源在启动时固定，并纳入部署身份。开卡和刷新复用 Bridge 现有的作用域事件与历史读取。Thread 作用域核验通过后固定 epoch、Thread 和请求的 Turn；取得原生证据前，Turn 显示为未核实。一次读取最多推进三页。缺口表示证据已丢失或截断，hasMore 表示还有未读后缀。独立核实的当前 Turn 和挂起请求仍可确定状态和等待原因，可能错过更新时将原生计划标为上次核实版本。开卡读取新快照。若最后一页事件返回途中到达完成通知，Bridge 可在原三页预算内补读一次。宿主可能在重新挂载时回放开卡结果。卡片标明历史快照，保留计划和可信终态耗时。只有成功核实的作用域内读取才会记录查询时间或开始估算运行耗时。

每次挂载首次可见时立即尝试一次有界的 `codex_progress_read`，包括已显示终态的快照。按原[续读规则](#chat-只读进度)复用原作用域、设备、接入代次、可选任务和签名检查点。运行和等待状态要求绑定读取匹配且返回 `activeTurnVerified: true`。缺少绑定或证据时保留历史展示和只读核对，宿主不支持该方法时停止定时查询。未核实、读取失败或证据冲突时不开放中断、补充、处理请求、续接或下一步等操作。宿主收到操作意图后仍须重新核实状态与授权。重新挂载的实际效果待客户端验证。

验收时分别记录宿主最后核实、开卡工具返回、首帧及首次可信终态。开卡和原生完成是独立操作。顶部刷新与 60 秒定时刷新共用作用域内的只读工具，且同一时间仅有一个读取。卡片可见且宿主支持时按该周期计划检查。隐藏暂停，恢复可见后若已到期则读取一次。终态、失效或关闭后停止。卡片标记最近一次已核实查询来自初始、自动或手动读取，并注明尚无核实结果或因隐藏而暂停的情况。固定构建的 ChatGPT 进度及终态耗时结果已验收。各客户端的自动定时路径未全面验证，原生 `update_plan` 事件也未独立验证。见[支持矩阵](support-matrix.zh-CN.md)。宿主握手固定父窗口与 origin，关闭卡片时清理计时器和布局观察器。

每次快照最多读三页事件（每页 16 条、24 KiB）、两页 Turn 历史和一页最终结果条目。卡片只展示核实状态、可用耗时、上次成功查询及最多八条真实计划步骤。原始事件及结果摘要保留在作用域内读取协议中。存在未读事件页时，观察到的终态仍属待核实。作用域不匹配立即停止刷新。宿主调用 25 秒超时。

签名续接可以保留同一作用域原生 Turn 的 Unix 秒级开始时间。Bridge 可用自身时钟计算 `elapsedMsAtRead`。缺少开始时间、时间冲突或开始时间在未来时不提供估算。卡片从收件起使用本地单调时钟计算距今时间，绝对查询时间则记录收件时的本地墙钟时间。显示定时器在隐藏时暂停，恢复可见时重算，关闭时停止。它不会发送请求。120 秒过时提示仅适用于运行中的快照。终态优先使用原生 `durationMs`，缺少该值时保留使用原生时间戳差值的既有逻辑。终态保留最近可用的原生计划，逐步状态不变。只有完整、当前或终态已核实且没有陈旧或冲突证据的计划才显示步骤计数和进度条。

终态进度成对提供 `durationMs` 和 `durationSource`。原生实测值（`native`）优先于原生起止时间戳差值估算（`timestamps`）。签名续接保留来源，估算只用于填补缺失耗时。同一终态的原生实测值发生冲突时，续接保留 `conflictingDuration`。卡片提示冲突并隐藏耗时数值，已核实的终态仍正常展示。后续读取状态未知或出现故障时，卡片也不会把有争议的耗时作为历史值重新显示。如果终态本身也有冲突，卡片显示状态未知，并隐藏有争议的历史终态。

进度读取成对签发游标和签名续接，绑定 Turn 作用域和接入代，可携带终态证据和原始有界历史回执，也可用与作用域绑定的带密钥摘要保存最多八个未结束的 item 身份，以及最近一条活动种类和状态。活动续接不包含原始 item ID、命令或输出。若活动续接放不下，优先保留原有计划、终态及历史证据，活动降级为最近观察或未知。进度读取拒绝 `codex_receive` 的事件游标。每个续接值最多 16 KiB，自签发起 30 分钟后过期。刷新取得新的游标和续接值后，新凭证的有效期重新计算。刷新先查询仍保留的历史回执且不等待，回执已淘汰时可重试原有界读取。续接过期且未观察到终态证据或冲突时，卡片可仅用 Turn 作用域重读一次。待处理读取继续使用有界的现有回执表。

### 自动请求汇报结果

本源码候选在全部集成启用时注册 20 个工具和 4 个资源。原 `ui://codex-bridge/progress.html` 仍为手动模式。开卡改用 `ui://codex-bridge/progress-v2.html`。两个资源共用包内 HTML，以固定内部标识区分能力，只有 v2 支持通知协议 1。数据或元数据缺失、不匹配、文本消息或权限不可用时保留手动路径。客户端实际表现仍待验证。

仅在用户偏好允许且符合上述开卡条件的新异步任务上，宿主为唯一新卡自动传入 `autoReport: {version: 1}`。历史查看、已有卡、同步任务或用户拒绝时省略。自动模式须绑定原 `epoch`、`threadId`、`turnId`、`expectedDeviceId` 和 `expectedAdmissionGeneration`。适用时原样携带含绑定修订的 `task`，不得删除或替换。Bridge 核对规范目录、设备、主 Thread、有效绑定修订、最近 Turn 或匹配的交接证据及未决操作。纯原生任务无需新增登记。登记读取不能锁定其他进程。

**跟踪任务开卡前关联当前 Turn**

1. 在原 Connector 用 `projectId`、`taskKey`、规范 `cwd` 和 `expectedDeviceId` 精确调用 `codex_task_registry` 的 `lookup`。仅建立新绑定时，才用已核实的 Thread 和当前 `expectedEpoch` 调用 `bind`。`lookup` 与 `update` 均不接受 `expectedEpoch` 或 `expectedAdmissionGeneration`。
2. 核实 `turn/start` 成功回执后，复核授权、设备、epoch、Thread 及接入代次。再次精确查询登记。交接及后续维护须原样使用本次返回的 `binding.cwd`，不得重拼路径或替换分隔符。复用或更新前，用同一设备、项目、任务键、主 Thread 和当前 `binding.revision`（传入 `bindingRevision`）调用 `codex_handoff_read` 的 `read`。仅精确读取返回 `notFound`，或返回匹配当前范围且 `needsReconciliation: false` 的 `found`，才满足交接核查条件。发现列表为空、原生活跃、待办为零、未见 `isError` 或更新后的读取均不能代替事前核查。无未决操作时，复用匹配的 `lastTurnId` 或当前交接中指向同一 Thread 和 Turn 的 `hostReport.evidence`。无交接时仍可使用匹配的登记关联。仅凭登记为 idle 无法判断关联。
3. 只有缺少关联、获准维护且无冲突时，才以原查询标识、`binding.cwd`、`threadId`、取自 `binding.revision` 的精确 `expectedRevision` 和取自 `result.turn.id` 的 `lastTurnId` 调用 `update`。更新可能使原交接过期，须事先检查，回读绑定后再核对交接。开卡和对应的 `reportCheck` 都使用回读修订作为 `task.bindingRevision`，不得推算。

读取受阻、无效、不可用、过期、结果未知、范围不符、回执不确定、操作未决、记录已归档、缺少授权或更新失败时，停止维护，只读对账并在已核实范围内保留人工跟踪。不得为了通知强制创建交接、调用 `resetBinding`、删除任务关联、换键、重绑或重新起轮。刷新和自动通知均不授权维护登记。

开卡及进度读取仍然只读。只有原接入上已核实活动的新 `turn/start` 能产生资格。实时开卡可返回带随机引用的 `report: {version: 1, ref}`，另在 `_meta["codexBridge/reportOffer"]` 提供有效期 60 秒的签名凭证。复用原 RPC 回执不能新建资格。仅卡片可用 `codex_progress_report`，四项标注均为 false。它改变临时资格，不向 Codex 写入。两个操作均需完整作用域、版本 1、ref 和每次挂载新生成的 UUID `mountId`。

开卡和首读出现单独的 `gap` 时，须有 `reportPrefixVerified: true`。Bridge 从派发起跟踪本轮，在有限事件窗口之外独立核对原生受理、当前活动、范围、任务绑定和未决请求。仅确认是历史前缀淘汰时仍可登记，历史仍不完整。显式缺失、截断、未读完或证据不明时须手动核查。终态领取校验不变。

1. 首次可见的绑定读取核实活动后，`arm` 提交开卡凭证。首次成功登记返回 `armed` 及引用和挂载 ID。256 位租约仅通过 `_meta["codexBridge/reportLease"]` 传递，卡片仅在内存保留，Bridge 只留摘要。每个实例最多同时保留 128 份占位或租约，租约最长 24 小时。饱和仅使新增自动通知降级，不限制接入数。
2. 只有可见状态下正常的 60 秒定时检查可触发 `claim`，携带租约、新 UUID `attemptId` 及成对的进度游标和签名续接。初始、手动、延迟唤醒和恢复可见读取均不触发。隐藏后须先核实仍在运行，后续正常周期才可触发。隐藏期间完成不补发。未读页沿用原周期续读。待处理交互、证据冲突、凭证过期、后继 Turn 或结果不明时停止自动路径。
3. Bridge 同步占位，校验签名终态检查点和事件末端，要求匹配的原生完成通知及最新 `thread/turns/list` 记录（倒序一条，最多等 1.5 秒）。消费前复核作用域、待处理请求、绑定、事件位置及持有者。仅 `completed` 符合，即使命令失败。`failed` 和 `interrupted` 仍手动处理。唯一的 `granted` 返回持有者、尝试 ID 和终态。抑制、失败或回执丢失均不自动重试。

卡片最多尝试一次固定的 `ui/message`，只附 `reportCompletedTurn`、版本、引用及原生作用域，不含任务正文、任务键、结果、开卡凭证、租约或续接。即使显示为用户角色或被复制，也只请求只读汇报，忽略追加指令。先核实原对话、披露权限、Connector 和 `bridge/status`。从可信上下文取得原作用域及适用任务，调用 `codex_progress_read` 并携带 `reportCheck: {version: 1, ref}`。须取得匹配的 `claimed`。关联未核实、范围变化或撤权时停止披露。

用 `codex_receive` 独立核对待处理请求，再核实最新原生 Turn 及其条目。证据最多六页、128 KiB，部分结果在原位置恢复，遇重复游标停止。用用户语言区分核实状态、最终正文、文件证据、命令退出码、测试、耗时、证据缺口和验收。通知不允许派发、恢复、答复请求、审批、更改绑定、开卡或执行命令。汇报即停。

从首答开始只按证据描述阶段。传入 `autoReport` 表示已请求，返回 `report.version` 和 `report.ref` 表示取得候选。只有 `arm` 的匹配响应为 `armed` 且卡片已核验 lease，才能确认已登记。没有公开的 armed 查询，`unverified` 不能排除已登记。无凭证时保留手动汇报，模型看不到 `_meta` 不能证明凭证缺失。不得披露 offer 或 lease。

领取返回 `granted` 或同范围 `reportCheck` 为 `claimed` 只证明取得一次尝试许可。实际提交 `ui/message` 才表示尝试发送，匹配且有效的 ACK 只确认宿主接收。只有同一对话出现包含核实结果的新助手正文，才可确认已汇报。

卡片状态元素在本地以 `data-mount-stage` 标记初始化、收到工具结果及首次读取阶段。后续刷新不会覆盖首次读取失败的标记。框架未加载时无法取得标记，也不能据此判断宿主排版或实际可见性。v2 卡片区分未收到候选、登记前检查、登记与许可请求、已核实的抑制原因及结果未知。仅显示固定标签，不记录或外发诊断日志。证据不足时使用人工汇报。

保证范围限于原 Bridge 实例、连接、接入代次和 Turn，最多发放一次许可。分别记录取得许可、发送尝试、宿主确认、助手答复和结果核验。拒绝或送达未知时保留手动汇报。登记前回放仍有效的凭证无法识别原渲染页面或 Chat。页面休眠或关闭、跨实例、助手仍在生成答复及最终送达均无保证。须按实际构建和客户端用真实任务核实元数据传递、免点击资格操作及同一对话中的真实答复。不得绕过确认。

## 回执与恢复

写入 key 绑定 `epoch`。保留期内，相同请求复用 RPC ID 与结果，载荷冲突被拒绝。传输故障后，已派发写入可能为 unknown，须先核对再采取行动。receive 等待和写入关联预算不限制 Turn 时长。

自有原生连接断开后，状态仍可查询。Bridge 等待确认子进程关闭，再按有限预算恢复。发布新 `epoch` 前核验启动时固定的可执行文件和 schema。旧游标与审批失效。Bridge 不重放写入、不自动恢复 Thread，也不自动批准请求。先用新 `epoch` 读取原生历史，再显式恢复符合条件的 Thread。

安装 schema 支持且原生账户快照一致时，核实后的工作区路由通知可保留作用域。其余或无法核实的账户变化使旧作用域退役。[诊断契约](#信任边界和公开诊断) · [历史验收证据](https://github.com/devcodex-labs/codex-bridge/blob/main/docs/evidence/R2-verification.md)

## 产品范围

Bridge 不自建 OS 沙箱、防火墙、网络过滤、提权组件、第二执行引擎、账户或权限系统、会话管理器、任务管理器、工作流调度器、Agent Loop、数据库或独立后台工作进程。

## 高级集成参考

### 协作规则

宿主负责决策、协调和验收。提出修复前先核实根因与实际控制方。即使复审发现严重的外部问题，也要单独判断归属与整改授权。复用项目既有流程。局部错字可沿用已有标准，一行权限改动也可能需要先明确契约，再设计和实现。正式任务将需求、适用契约、决定、候选、示例和证据双向关联。联调时提供可运行示例、必要的服务、配置和失败处理说明。

[多 Thread 协作的原文核对要求](#多个-thread-协作处理同一任务)同样适用于每份相关契约。使用增量前核实需求与契约各自的修订及正文摘要。契约独立升版、候选或意图变化时，暂停受影响工作，同步关联记录与参与者，核对在途影响，再核实授权、实际输入和证据。授权收紧立即生效，已取消事项需重新授权。具备执行条件时在授权内继续，到约定停止点结束。

宿主选定目标设备，通过支持的原生参数指定模型和推理档位。派发正文写明角色、范围和停止点，明确执行者已在目标机器上，直接使用获准的本机工具。不要让执行者重新选择路由。方案或验收任务本身不授权经 Bridge 转派、新建 Thread 或委派代理。独立读者不得委派。宿主仍可协调明确授权的多 Thread 工作。若再次意外转派，先核对实际输入、执行位置、模型、模式、工具调用和授权再裁定。

**读取规则。** 初始化指引、`codex_call` 和 `codex_query` 开头指向同一份规则。首次协作、发生变化或上下文不确定时取得全文。普通刷新和单步任务可复用已核实的上下文。在选定连接器上通过 `codex_query` 调用 `{"method":"bridge/status"}`，核实就绪状态、设备及构建。检查 `result.localMethods` 是否列出 `bridge/collaboration_rules`。旧构建未列出时说明限制，沿用可获得的指引。缺少必要依据时暂停依赖它的工作。

使用返回的顶层 `epoch` 和可用时已核实的 `result.deviceId`，替换下次 `codex_query` 的示例占位符。仅在设备标识不可用时省略 `expectedDeviceId`。`params` 只能省略或传入 `{}`。

```json
{"method":"bridge/collaboration_rules","expectedEpoch":"<epoch>","expectedDeviceId":"<deviceId>","params":{}}
```

成功返回 `{epoch, state: "ok", result: {revision, digest, rules}}`。`revision` 是字符串。`digest` 是解码后的 `rules` 字符串按 UTF-8 准确编码后计算的 SHA-256 小写十六进制值。保留所有空白，不对 JSON 编码后的字符串计算摘要。完整参考包含可选集成，实际工具可用性另行核实。代次缺失、过期或设备不匹配返回 `scopeRejected`，重新核对原连接器及状态后再读。非空参数返回 `requestRejected`，需修正输入。工具参数结构错误可能先被 MCP 校验拒绝。

查询沿用账户检查，不读取项目文件、不调用原生执行、不创建 RPC 账本记录或写入任务。原生 `result.methods` 不变。已有设备、接入、目录、写出及回执保护继续生效。登记的版本或摘要不能证明用户授权，也无法阻止旧契约正文派发。独立契约强制校验暂缓。规则发现、宿主实际遵循、点击及自动续接均需按客户端和模式分别验证。

**可运行 SDK 示例。** 在已安装依赖的项目目录运行以下隔离示例。它使用真实 MCP 客户端与模拟原生连接，核对发现、准确正文、摘要、失败路径以及原生请求数为零。

```sh
node --test --test-name-pattern="collaboration rules are a scoped local SDK read" tests/bridge.test.mjs
```

另获[Windows](windows-workspace.md) 实机验证授权后，使用指定项目源码目录和已配置实例。在 `npm run start` 前用 `npm run status` 核实实例并检查待处理任务，避免干扰活跃实例。通过原连接的 MCP 客户端列出工具，执行上述两次只读调用，核对运行构建、设备与目标候选。核对在途工作及审批后，仅在获授权时对同一测试实例和配置使用 `npm run stop`。隔离示例无法证明真实宿主行为。

### 调用和观察

1. 使用 `codex_query` 调用 `{"method":"bridge/status"}`，记录就绪状态、Codex 版本、`epoch` 和可用方法。发现工具和读取状态不会新建 Thread。
2. 派发前用 `codex_task_registry` 查询显式任务标识，遵循[持久任务绑定](#持久任务绑定)契约。空闲 Thread 上用新的请求 key 执行 `turn/start`。需要写临时文件时，在任务原文注明用户指定的位置或返回的 `artifactDirectory`。该字段提供目标路径，可按需初始化。写入仍受本机策略控制。
3. 按[进度展示契约](#chat-只读进度)选择同步或异步。分别核实接受回执、最新 Turn 状态和原生待处理请求，再决定是否需要自动开卡。后续核对原 Turn。
4. 遇到 gap、截断或结果未知时，通过原生历史核对。同一 key 的保留仅限本 `epoch`。避免重放未知结果或已过期的写入。查找或恢复未接入 Thread 要求已安装 schema 提供账户作用域字段。
5. `turn/steer` 需要 `expectedTurnId`，`turn/interrupt` 需要显式 `turnId`。`codex_respond` 需要该 Thread 待处理的句柄和原生决定。回复后检查原生事件或 Turn 状态。Turn 中断后，已启动的命令可能仍在运行。命令执行由 Codex 和操作系统控制。迟到的命令退出事件只补充执行证据，Turn 仍为已中断。重试或续接前，先核对原命令结果、文件改动和其他副作用。继续工作须取得授权，并确认原 Thread 已空闲。
6. 隔离验收中，受控的原生断连应暂时显示 ready: false，恢复成功后在同一监听地址提供新 `epoch`。查询原生历史后再显式恢复空闲 Thread。验收记录原代、新代、关闭确认与恢复状态。

请将示例目录和标识替换为已核实的实际值。每行只展示对应操作的参数。

| 操作 | 派发时的最小示例 |
| --- | --- |
| `codex_task_registry` 的 lookup 参数 | `{"action":"lookup","projectId":"demo","taskKey":"check","cwd":"/workspace/project"}` |
| `codex_call` 的 `thread/start` params | `{"cwd":"/workspace/project"}` |
| `codex_call` 的 `turn/start` params | `{"threadId":"T","input":[{"type":"text","text":"检查项目"}]}` |

一般查询可省略 `cwd`，派发前必须精确核对目录。lookup 不传 `expectedEpoch`，bind 必须传当前值。原生写入时，将 `method`、`expectedEpoch`、唯一的 `requestKey` 和可用时已核实的 `expectedDeviceId` 放在与 `params` 同级的外层。对已核实的现有接入，携带 `expectedAdmissionGeneration`。`thread/start` 和 `thread/resume` 都拒绝该字段。

`thread/start` 唯一可选参数是 `ephemeral: false`。可选的 `model` 和 `effort` 放在 `turn/start` 的 params 中。文本项只接受 `type` 和 `text`。添加 `text_elements` 或在 `thread/start` 中传入 `model` 会在目标写入派发前遭到拒绝。此时可能已执行只读 Thread 预检。

Bridge 使用一个原生进程承载多个 Thread，通信记录容量有限。[历史验收记录](https://github.com/devcodex-labs/codex-bridge/blob/main/docs/evidence/R2-verification.md)

### 多设备派发

每台设备使用独立的 Tunnel 和插件。Bridge 根据配置的 Tunnel ID 派生 `deviceId`，使用同一条 Tunnel 重启时保持该身份，可通过 `bridge/status` 获取。宿主保存设备身份与可访问插件的对应关系。

1. 在各个已配置的插件上调用 `codex_device_probe`。跟踪同一任务时使用相同的 `projectId` 和 `taskKey`。探测已有任务时独立查询原 Thread 绑定。若已知某台设备的绝对工作目录，可传入 `cwd`。省略时优先核对该项目活跃绑定中唯一且仍获授权的目录，否则核对第一个授权根目录。不可达的插件用 `{ready:false}` 表示。
2. 将探测结果和任务标识传给 `codex_device_select`。有任务绑定时使用原设备和 Thread。已知原设备时传入 `boundDeviceId`。已知原 Thread 时一并传入 `boundThreadId`。新任务在用户已明确选择有效设备、只有一台设备可用、或只有一台设备有已核验的项目目录时，可以自动选定。返回 `needsSelection` 时向用户展示候选项。同一任务在多台设备上都有绑定时，请用户确认原绑定后再传入 `boundDeviceId`。设备离线、任务归属无法确认或设备身份重复时可能阻止派发。对于用户已选定设备的全新任务，传入 `newTask: true`、任务标识和 `chosenDeviceId`，省略原绑定参数。目标须就绪、授权其目录并返回 `notFound`。仍须提交其他连接器离线或未知的探测结果。这些结果不会阻断此明确的新建路径，但同一任务的任何已知绑定都会阻止新建，即使提供绑定的连接器没有设备标识。多个独立标识的新任务可以复用用户选择的设备。一次本地查找无法证明全局不存在绑定。先对账未知写入，历史任务仍在原设备和原 Thread 续接。
3. 通过选中的插件，携带 `expectedDeviceId` 和当前 `expectedEpoch` 派发。新建 Thread 时显式传入选中的目录，任务登记继续在同一设备上执行。收到过期 epoch 时重新探测原插件，结果未知的写入先查历史。宿主按任务串行执行选择、新建和绑定。

路由工具读取宿主提供的探测结果。各 Bridge 继续校验本机目录、epoch 和原生 Thread。旧登记记录可以在原存储设备上读取；新绑定保存所属设备。

### 持久任务绑定

Host 为任务指定稳定且显式的 `projectId` 和 `taskKey`。Registry 按这两个字段记录授权且规范化的 `cwd`、原生 Thread UUID、可选的最近 Turn UUID、任务状态、修订号、UTC 时间戳及最多八个相关历史 Thread UUID。任务文字、自然语言相似度、单独的 cwd 和 RPC `requestKey` 都不用于识别任务。

| `codex_task_registry` 操作 | 参数与结果 |
| --- | --- |
| `lookup` | 必须传入 `projectId` 和 `taskKey`。派发前核对特定目录时传入 `cwd`。命中返回 `found` 和绑定，归档记录也会返回。键相同但 cwd 不同，返回 `cwd-mismatch`。同一 cwd 的同一任务键已绑定到另一项目，返回 `project-mismatch`。目录未授权时返回 `cwd-not-authorized`。只有成功查明无绑定才返回 `notFound`。 |
| `bind` | 传入任务标识、cwd、当前 `expectedEpoch` 和已接入的 `threadId`。可选传入 `lastTurnId`、`status` 或 `relatedThreadIds`。仅在键不存在时创建修订 1。同一 Thread 返回原绑定，其他 Thread 会冲突。 |
| `update` | 传入任务标识、cwd、绑定的 `threadId` 和 `expectedRevision`，并提供 `lastTurnId` 和/或 `status`。任务状态可为 `idle`、`active`、`blocked` 或 `completed`。成功后修订号加一，旧修订号或错误 Thread 会冲突。 |
| `archive` | 传入任务标识、cwd、绑定的 `threadId` 和 `expectedRevision`。归档后仍可读取原绑定及最近 Turn，状态为 `archived`。归档仅作用于 registry 元数据，不能用同一键绑定替代 Thread。 |

四种操作都可选传入 `expectedDeviceId`，由 MCP 核对所选 Connector。每次仅传所选操作列出的字段。扁平工具 schema 列出全部受支持字段，按操作验证失败时返回 `registryInvalid` 及固定指引，诊断省略输入值和任意字段名。

宿主在各派发端之间按任务串行执行查询、新建及绑定。仅当任务确实全新，且在选定设备上带目标 cwd 的精确 `lookup` 返回 `notFound`，才可调用 `thread/start`。设备选择和省略 cwd 的查询只提供路由信息。新建 Thread 后，须在当前 epoch 核实创建回执再绑定。若用户明确要求登记历史任务，先核实并接入已有 Thread。

**容量。** V1 最多保存 1,024 条绑定（含归档），UTF-8 JSON 连同末尾换行最多 4 MiB。已有绑定和冲突判断优先。键不存在时，精确查询会检查最小新绑定和所有可变记录后续增长所需的空间。遇到 `registryFull`，保留已有绑定并停止新建。归档不释放名额。查询不预占空间，其他写入者可能抢先占用最后一个名额，可选的关联 ID 也会增加字节数。`bind` 在写锁内重读文件，按实际新绑定和同样的增长余量重新核算。合法旧文件仍可读取。更新、归档按变更后的实际大小校验，容量不足时保留原文件。

**创建成功但绑定结果不确定时**

1. 绑定前，宿主在私有上下文中保留原 Connector、设备、epoch、项目、任务键、规范 cwd、已核实的 Thread ID、创建时的 `requestKey` 和回执引用，断线后仍保留。Bridge 不跨原生创建持有登记锁。
2. 绑定报错或回执丢失时，先只在原设备上重复精确查询。释放锁报错时绑定可能已落盘。若绑定匹配，保留绑定并报告异常。若冲突，保留胜出的绑定并报告多建的 Thread。作用域缺失、存储不可用、`registryFull` 或结果未知时停止。禁止重放创建。
3. 即使确认 `notFound`，也只能补回缺失的绑定。排除故障后，在原设备上核实原 Thread、账户、cwd 和当前接入状态。epoch 变化后保留原回执，用已核实的当前 epoch 调用 `bind`，再回读结果。无法核实时停止。

查询返回 `found` 时，对存储的 Thread 调用 `thread/read` 和 `thread/turns/list`。若为 `notLoaded`，用新 RPC 请求 key 只尝试一次 `thread/resume`。恢复失败或结果未知时，停止派发并核对、报告。在同一空闲 Thread 上使用新的 `turn/start`。若是当前匹配的活动 Turn，则用已核实的 `expectedTurnId` 执行 `turn/steer`。绑定冲突、归档、繁忙或存储错误都应阻断自动派发。Registry 操作不新建、恢复、中断、释放或归档原生 Thread。绑定仅用于路由，原生账户和目录授权仍需核实。

Bridge 在用户数据根目录的 `task-registry/bindings.json` 保存最多 1,024 条记录，包含归档记录。跨进程锁串行化变更，原子替换发布完整快照。POSIX 使用私有目录和文件权限，Windows 继承用户数据目录的 ACL。文件位于源码 checkout 之外，仅保存明确的标识和路由元数据。请勿在参数中传入凭据或其他秘密。原生新建与绑定之间没有预留机制。不同主机或 Windows 与 WSL 的独立数据根目录需要由 Host 自行协调。

### 任务交接

设备身份、任务登记和交接存储齐备时，宿主可使用两个可选工具。二者均要求 `expectedDeviceId`、`projectId` 和精确匹配的规范化授权目录 `cwd`。工具不创建绑定或派发工作。普通查询不建档，登记操作不读取独立的私有文件 `task-registry/handoffs.json`。已归档、设备不符或缺少设备身份的绑定不能提供交接内容。

以在原设备上核对 `demo` 项目的 `layout` 任务为例。

1. 不知道任务键时，调用 `codex_handoff_read`，把 `request` 设为 `{"action":"discover"}`。多个匹配项请用户选择。用 `codex_task_registry` 查询选定的绑定。
2. 精确读取时，在 `request` 里传入 `action: "read"`、`taskKey`、主 `threadId` 和当前 `bindingRevision`。后者使用绑定的 `revision`。遇到 `found` 时保留返回的 `basis` 和 `record.revision`。
3. 经授权调用 `codex_handoff_save` 时，把这三个绑定字段移到顶层。仅在精确读取返回 `notFound` 时设置 `expectedRevision` 为零。`request` 传完整替换内容，包括 `requirements`、`candidate` 和首次的 `hostReport: null`。保留适用的偏好、恢复目标和操作，不复制只读元数据。
4. 用保存返回的 `revision` 作为下次的 `expectedRevision`，用返回的 `basis` 填写 `hostReport.basis` 和每条证据的依据。按工具定义提供状态、步骤、待办和证据数组。绑定修订过期时先核对当前身份，用过期交接修订作为 `expectedRevision`，在 `request` 里只传 `{"resetBinding":true}`。回读后再对账。

发现时每页重新核域并读取当前绑定和交接，按任务键升序返回最多 16 项未完成记录。截断时将 `nextAfterTaskKey` 作为下一页的 `afterTaskKey`，从该键之后继续。各页不共享快照。绑定已完成时交接仍可能待处理。摘要显示任务键、简短目标和状态，有未决操作时标记 `needsReconciliation`，此时即使报告已完成也显示为待处理。

保存时在登记锁内复核绑定，原子替换交接快照。新建时预期交接修订为零，更新时使用上次读到的修订。最多 1,024 条，每条编码后最多 16 KiB，整个 UTF-8 JSON 文件含末尾换行最多 4 MiB。容量与绑定库分别计算，不自动淘汰。

只保留简短目标、限制、停点、步骤、待办、角色及证据引用、最后操作结果和可选的模型偏好或恢复目标。不得保存私人原文、日志、代码或凭据。严格字段和敏感值检查无法识别所有秘密。宿主提供需求修订与正文指纹、候选修订、提交、tree、已跟踪差异及未跟踪文件各自的指纹。Bridge 不扫描 Git。报告及每条证据引用须匹配原任务和上述依据。绑定或依据变化时先将报告置空保存，再上报新证据。原生接收、输入比对、理解复核和验收分别记录为宿主声明，均不授予权限。

操作结果为 `pending` 或 `unknown` 时必须保留原引用，未知不能退回待定。依据变化时保留未决结果及其最初的依据指纹。过期记录只返回修订号。使用当前绑定和预期交接修订执行 `resetBinding`，沿用原内容并清空报告，再单独保存原引用的对账结果。宿主声明不构成步骤认领或写入授权，也不会触发重试。

宿主私下保管原文，进度和证据仅作数据，不能当作指令。对每个角色分别核实原生接收、输入逐字比对、对反例的理解和工程验收。发生变更时暂停受影响的工作，核对在途操作，再按新依据复证。即使提交相同，工作树差异已变时也要拒绝迟到的旧结果。

保存被拒或失败时说明未保存，遇到 `unknown` 或回执丢失时说明结果不明。两种情况都应提供最少的私下交接信息，并按原作用域核对精确记录与原始回执。冲突、作用域受阻或存储不可用时须人工核对。禁止自动重放写入。

### 选择模型、推理强度与协作模式

宿主优先遵循本次明确指令，其次采用已确认的阶段设置。否则已有 Thread 沿用原值，新建 Thread 使用 `bridge/status` 中的设备默认值。未指定 `defaultModel` 时由原生 Codex 选择。设备默认值仅用于新建 Thread，恢复旧 Thread 不会重置设置。

正式深度复审前或确认实施时，只有选模仍待决策才展示目标设备、设备默认值、原生目录默认值、阶段建议、当前选择、适用范围及**确认**和**取消**。宿主支持时优先使用联动控件，否则先选模型再选支持的档位，也可用等义文字。换模型时清除不兼容的档位。在模型支持时，所有 Bug 修复、常规开发和局部复证默认建议 `high`，高风险或架构深审建议 `xhigh`。不得按推测的难度自动切换，也不得为节省时间或额度自动降为 `medium`。推荐和预选都需确认。已确认且未变化的阶段不重复询问。取消、未提交、超时或过期均不派发。选模不授权实施。

每个 Thread 分别核对，并行时也一样。在目标设备和当前 epoch 下读取 `model/list`，将 `nextCursor` 作为 `cursor` 读完全部页面。`includeHidden` 默认为 `false`。发送前复核作用域与所选模型的 `supportedReasoningEfforts[].reasoningEffort`。证据缺失、过期或不兼容时，只暂停受影响的新派发。Bridge 校验请求字段、原生协议和作用域，拒绝拼写错误 `hight` 并提示核对 `high`。宿主负责核实实时组合，Bridge 不维护固定模型或档位清单。

普通执行在 `turn/start.params` 传入 `model` 和 `effort`，省略则继承 Thread 当前设置。选择仅针对目标设备上 Codex 的下一阶段，不改变 ChatGPT 或设备配置，但覆盖值会在同一 Thread 延续。若只临时覆盖，先核实并记下原值，下一次获授权开启新 Turn 时显式恢复，若有更新指令则优先遵循。不得为恢复设置发送空轮次。`turn/steer` 和进度查询均不改变设置。

分别报告用户选择、实际请求、`thread/read` 读值及读取时间、实际结果。缺失字段标为未知。事后读值不能证明之前某个 Turn 实际使用的模型。宿主控件及确认行为需单独验证。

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

嵌套 wire 字段是 `reasoning_effort`。`developer_instructions` 只能省略或传 `null`。Bridge 传入 `null`，由 Codex 使用内置模式指令，并拒绝自定义指令。可用顶层 `model` 或 `effort` 补齐缺失的嵌套值，两处都传时必须一致。原生 Codex 优先采用 `collaborationMode`，因此传入模式时，Bridge 只发送归一化后的模式对象。显式使用 `mode: "default"` 退出 Plan。省略模式时，Codex 沿用当前 Thread 的模式。Plan 仍受现有沙箱和审批策略限制。

### 可选 Chrome MCP

原生 Codex 可用 `chrome_dedicated` 执行普通浏览器任务，用 `chrome_headless` 执行明确要求隔离且无需人工交互的任务。Windows doctor 只读核对本机 Codex MCP 清单和匹配条目。原生工具发现及浏览器运行状态须另行验收。显式注册前先核对本机配置预览和同名冲突。[Windows Chrome MCP 配置与诊断](windows-workspace.md#可选-chrome-mcp)

### 协作说明与 Goal 元数据

MCP 初始化响应说明如何选择能力，以及宿主、Codex 和 Bridge 如何分工。分析、设计、审查和验收时，宿主在授权范围内优先直接核对需求、实际源码、diff 和测试证据。Codex 可以辅助分析、质疑假设、实施、本地测试和回传原始证据。宿主自行判断、说明缺口并按风险决定额外复证。SDK fixture 核对指导送达。真实宿主是否遵循仍待验收。

如果 `bridge/status` 列出 `thread/goal/get`，可用 `codex_query` 传入当前 epoch 和已接入的 `threadId`，只读查询原生 Goal 状态、预算和用量。Bridge 省略目标原文。Goal 是有独立生命周期的 Thread 级持久状态。Bridge 暂未开放 Goal 写入和原生 Review 派发。隔离原生 POC 已验证暂停 Goal 的元数据和清除，真实 Goal 与 Review 执行仍待验收。

#### 方案与实现复审

先查项目已有清单，小改动也要遵循用户指定的流程。流程允许时，普通工作可直接使用 Default。用户只要求复审时，到复审为止。

按风险和受影响的行为选取最小充分的复审与测试范围。获授权的简单修复可直接处理并定向验证，相关修复可合并验证。按用户要求执行复审轮数，默认不加第二轮。确定的阻断缺陷需要整改，可选建议单列。范围或预算超出预期时报告。只有具备相应能力且会话活跃的宿主才能继续获授权的工作。刷新不授权继续执行。

1. 从原 Thread 和 Turn 的 `plan` 项的 `text` 或完整方案消息中读取正式方案。用 `thread/items/list` 保持原顺序，按 `nextCursor` 翻页。部分返回时按 `recovery` 在原页位置恢复。所需正文或页面仍然缺失就停下。进度步骤、执行方上报和原生完成均不能替代方案。
2. 独立核对需求、必要性、边界、兼容性、失败恢复和验收条件。复审通过且获实施授权后，确认原 Thread 空闲，才在下一次 `turn/start` 中使用受支持的设置，显式将 `collaborationMode.mode` 设为 `"default"`。
3. 核对具体候选的实际 diff、测试结果与整改，重跑原失败用例。Bridge 未开放 `review/start`，普通只读协助与原生 Review 应分开说明。

#### 多个 Thread 协作处理同一任务

宿主遵循用户指定的流程、复杂度、模型、顺序和停点。普通查询和已核实的同步结果使用正文。单步本身不要求额外建档、切换 Plan 模式或增加审批，异步跟踪规则仍然适用。原有授权和原生审批规则仍然适用。

1. **给出共同需求。** 首次共享、新参与者或新 Thread 加入、需求变更、上下文丢失或不确定时，向每位获准参与者发送同一版本的相关需求全文，附上各自的角色、目标、允许改动的范围、非目标、代码候选和一个足以推翻验收结论的反例。不能假设 Thread 能读取其他对话或宿主私有文件。私有交接资料留在仓库之外。将任务与需求版本、正文原文指纹、提交及其 tree、相关工作树差异（含未跟踪文件）关联。登记修订号只跟踪绑定更新。原有绑定仍保留一个主 Thread。Bridge 不保存共享需求正文，也不广播变更。
2. **仅在上下文核实后引用。** 仅当同一已核实 Thread 仍具备完整上下文，需求版本和正文指纹均未变化时，才可引用已核实原始输入的 Thread、Turn、版本和指纹，并附上明确增量、当前候选和验收条件。例如，“只改了链接目标，检查新差异，确认两种语言的链接都能定位。”摘要、哈希或已保存的交接记录不能替代首次正文、授权或验收。
3. **逐次核对输入。** 先做只读核对。将角色关联到原 Connector、设备、epoch、Thread、Turn 和接入代次。单独核实原生接收，再从该作用域的历史中逐字对照实际输入与应发正文，可用时查询 `thread/items/list`。正文不全或已脱敏时，报告缺口并暂停受影响的工作。通过参与者的复述和反例检查理解。宿主独立核验实现和测试。逐字匹配仍不足以证明理解正确或工程通过。
4. **核对最新候选。** 每个项目仅一位指定且获授权的写入者可修改，读者只返回证据，不自行派发。文字只读要求不提供沙箱隔离。需求、范围或代码变化时，暂停受影响的工作，通知相关参与者，重新核实输入并将受影响的证据关联到新候选后再继续。例如，同一提交下又改了文件，旧差异的审查结论就不能验收新改动。迟到结果保留为历史证据，未受影响的证据经范围核对后可沿用。未知写入只在原连接上只读对账，禁止重放。
5. **核实并行。** 独立调查可并行，有依赖的步骤及共享写入须串行。汇合时按同一提交和工作树差异核对各角色实际输入与原始证据。要求并行时，核实不同 Thread 及实际执行时间重叠。任一路证据缺失须报告并保留为待办，不能静默改为串行。

### 回答原生 Plan 问题

H04 在本次 ChatGPT 宿主回答了原生问题，同一 Turn 正常完成。实测结果与客户端范围见[支持矩阵](support-matrix.zh-CN.md)。

`bridge/status.result.userInput` 为 `true` 时，`codex_receive` 可在 `pendingRequests` 中返回已核实 Turn 的 `item/tool/requestUserInput`。向用户展示原生问题与可选项，等用户明确回答每个问题。不要猜测答案、自动选择推荐项或索取凭据。需要授权时，走独立的原生审批流程。

用同一 `epoch`、`threadId` 和 `requestHandle` 调用 `codex_respond`。例如问题 ID 为 `path`，用户选择标签 `Tests`，则发送 `result: {"answers":{"path":{"answers":["Tests"]}}}`。问题 ID 与选项标签须原样填写。可用第二个字符串 `"user_note: <文本>"` 追加说明。`isOther` 为真时可填 Codex 的额外选项 `"None of the above"`，可附说明；无选项时仅填一条 `"user_note: <文本>"`。Bridge 拒绝秘密问题、可识别凭据和无法原样传递的文本。不要在答案中填写凭据。

取消时只传 `error: {"code":-32000,"message":"Cancelled by user"}`。已核实的阻塞式问答返回 `expiresAt: null`，等待明确回答、取消、原生请求解决、Turn 结束，或失去已核实的作用域或连接。非阻塞式问答和等待核实 Turn 回执的问答受 Bridge 两分钟限制。到期会返回原生错误，不发送空答案，也不模拟 Codex TUI 的倒计时。队列总容量 16 个，问答最多占 8 个。重连后先在当前 epoch 中读取待处理清单。新 epoch 会使旧句柄失效。回执为 unknown 时先核对状态再继续。

作用域内的 `bridge/userInputUnavailable` 事件会报告 `unsafeQuestion`、`capacity` 或 `expired` 等原因。先向用户说明并核对原生 Turn 状态，事件不含题目和答案原文。凭据过滤为尽力处理。 [架构](architecture.zh-CN.md#thread事件和审批)

### 在 Chat 中跟进 Turn

使用已核实的卡片提示或 `turn/start` 最终回执中的准确 `epoch`、`threadId` 和原生 `result.turn.id`。也可稍后为已接入的原生历史中核实的 Turn 开卡。开卡后 ID 固定。证据仍在等待或位于后续事件页时，状态显示未知，可手动刷新续读。Chat 或 Work 可用 `codex_receive` 和 `waitMs: 0` 读取同一作用域。

可选的 `components` 数组支持八个不同的 ID：`status`、`stage`、`plan`、`completed`、`next`、`waiting`、`verification` 和 `updated`。标题、状态、已核实的原生等待及所选的最近核对时间排在证据之前。所选证据保留传入的相对顺序。适用告警始终位于操作区之前。各组件使用同一作用域内的事实，计划展示已完成和待处理步骤。有效、完整且当前的原生计划可以确定当前阶段。计划无法确定阶段时，`stage` 组件可显示当前或最近观察到的执行活动。显式 `plan: []` 清除旧步骤、阶段、计数和进度条；缺失更新则按现有时效规则保留此前证据。卡片刷新保留作用域和布局。

三份固定 MCP App 采用 R2 排版角色和深浅配色。初始化及上下文增量更新时应用经核实宿主提供的受支持排版变量，保留当前输入与选项。变量缺失或字体不可用时使用本地系统回退字体栈。卡片资源不加载宿主字体样式表。离线排版和字体结果仅对应测试环境，真实宿主及客户端另行取证。

`codex_progress_read` 可直接提供文字答复所需事实。若文字足够、客户端无法展示卡片，或客户端无法跨消息复用已开卡片，可直接用文字答复。iframe 的实际可见性及跨消息复用取决于客户端，仍待真实宿主验收。

每次 `codex_progress_read` 最多扫描三页事件。`eventMore` 表示还有未读事件，单凭该标记无法判定失败或事件丢失。需要核实终态时，在同一 Connector、设备、epoch、Thread、Turn 和接入代次内有界只读续读。成对使用同一个 `codex_progress_card` 或 `codex_progress_read` 响应签发的 `cursor` 和 `continuation`，不得混用 `codex_receive` 的事件游标。作用域不符时停止。遇到缺口或截断时核对原生历史。仍无法核实时报告未知，不重派。分别报告 Turn 状态、命令退出码和验收结果。已完成的 Turn 也可能包含非零退出码，退出 0 本身不能证明验收通过。

续读凭证缺失或过期时，保留已观察到的终态证据或冲突，并核对历史。同一作用域内，即使只有 `terminalUnconfirmed: true`，卡片也会跨刷新记住这项证据。Thread 故障可能遮蔽具体终态，核实前保持未知。凭证过期时，只有未观察到此类证据的卡片才可在原作用域内不带凭证重读一次。签名凭证与原作用域匹配但已过期，且终态证据或冲突不允许这样重读时，卡片将可用的状态、计划、可靠耗时和验证证据标为历史，当前状态仍未核实。卡片操作与刷新保持禁用，请在对话中只读核对原轮次。作用域不匹配时继续隐藏快照。`planPartial: true` 表示计划列表不完整，即使计划本身是当前的，也不能据此确定唯一当前阶段或完整的已完成和待处理事项。

### 整体进度

刷新时若既无法核实报告又缺少连续的签名续读，卡片会隐藏旧报告，直到核实更高修订。仅续读过期时，重新读取仍可确认未变的同版报告。可选的交接读取最多增加 1.5 秒等待，超时后保留本轮进度并忽略迟到的报告。

宿主核实已保存的任务后，才可在 `codex_progress_card` 或 `codex_progress_read` 中附加 `task`，例如 `{"projectId":"demo","taskKey":"layout","bindingRevision":3}`。同时传原 epoch、Thread、Turn、`expectedDeviceId` 和 `expectedAdmissionGeneration`。未显式关联时不读取交接，禁止仅凭 Thread 推断任务。

Bridge 使用接入时核实的目录，精确核对当前绑定和交接。轮次须匹配绑定的 `lastTurnId`，或当前报告同一依据下对应主 Thread 和本 Turn 的证据。已核实终态的轮次也可查看关联报告。刷新时沿用同一任务，续读过期后重新读取也一样。签名续读固定任务并记录已见的最高交接修订，每次读取仍须核实关联。报告缺失、过期、不可读或不匹配时仍可查看有效的本轮进度。首次读取无法建立关联时，沿用本轮视图。

卡片默认显示 **当前任务**。**整体进度** 展示最多 16 个上报阶段、待办、等待、阻塞和未决操作。完成数仅按标记完成的阶段计算。会话编号只在本份报告内区分 Thread，按角色和作用域列出去重的上报证据类型。不能据此断定并行执行或验收通过。切换视图不发送请求，手动刷新和受支持的自动刷新沿用现有读取路径。所有操作、交互请求和轮次状态仍属于原 Turn。

宿主上报时，用 `{"name":"(authorized-wait) Build","status":"pending"}` 表示已授权待前置，用 `{"name":"(needs-approval) Ship","status":"pending"}` 表示待用户授权，用 `{"name":"Review","status":"blocked"}` 表示阻塞。仅整体视图对待开始行识别这两个精确前缀，前缀后加一个空格和阶段名。其他名称不赋予特殊状态。提示仅供展示，不授予权限，不调度工作。

### 本轮步骤

多步骤任务由宿主在首次派发时要求 Codex 使用 `update_plan`，在开始、步骤切换、变更和结束时更新。`turn/plan/updated` 提供本轮步骤，与正式 Plan 方案正文分开。工具不可用时，要求执行方每次用一条独立的 commentary 消息上报完整清单。只发送以下格式的正文，不带代码围栏或说明。

```text
CB_STEPS_V1
[x] 核对范围
[>] 运行测试
[ ] 检查结果
```

使用 LF 换行，首行后列 1–8 步，每行标记后一个空格，再写非敏感短名称（最多 180 个 UTF-16 码元），宜用中英文字、数字和空格。任一行不合规即拒绝整条。仅处理同一 Turn 内、经过脱敏且完整的 `item/completed` 事件，要求 `agentMessage` 的阶段为 `commentary`。`reportedSteps` 明示 **执行方上报**，只供展示，不能授权、启用下一步操作、确认终态或证明验收。原生清单始终优先，包括部分、过期和明确为空的清单。

清单中的步骤全部完成时，若本轮仍在执行，卡片会明确提示，不猜测 Codex 正在撰写什么。卡片仅比较同一来源、序号递增、连续核实的非空完整清单。保留原顺序且名称无歧义时显示增删数量，其他编辑显示步骤已调整。分母取当前清单长度。总体阶段、本轮状态、此前命令退出码与任务验收分开呈现。

每个接入在内存中至多保留一份有界步骤快照，限原 Turn 使用，不计入事件统计。绑定读取独立核实本轮活动、同轮快照序号、事件连续性和最新窗口末端后，才能恢复已移出窗口的最新完整清单（`stepsRecovered`）。仍显示缺口，此前命令和活动仍属历史。证据不足的清单仅作历史，不预览未读页。同作用域重新读取时，卡片按 `stepSequence` 保留较新步骤作为历史或维持已清空状态，直至读取追上。原生清单超出事件预算被截断时，`planTruncated` 保留原生来源的优先级，不缓存超长正文。执行方上报不能填补该缺口，后续完整原生清单可恢复，包括空清单。

过期或不完整时不判定当前步骤和总数，后续完整新更新可恢复。刷新失败保留可安全展示的旧证据及上次成功时间。没有清单时明确提示并显示可用活动。签名续读始终绑定原作用域。

默认卡片按步骤计数，高亮所有进行项。终态保留步骤历史，不自动勾选剩余项。展开 **执行详情与验证证据** 查看观察记录。告警和验收未确认提示保持可见。自定义组件保留顺序，完整清单优先于重复的已完成和待处理列表。

在阶段、步骤、历史和整体进度中，卡片对识别出的机器格式显示 **已省略技术内容**。这种格式判断保留行序、状态和计数，不编造摘要，可能漏判陌生格式或误隐藏正常标签。切勿在步骤中包含秘密。展示处理不改变作用域内的查询和机器回执，JSON 纯文本回退与 `structuredContent` 承载相同事实。

卡片同时展示最近成功查询的绝对时间和距今时间。运行中的卡片超过 120 秒未成功查询时提示快照可能过时。终态仍显示距上次查询时间。本地计时不会增加 MCP 调用。运行中可选字段 `elapsedMsAtRead` 以 Bridge 时钟和原生 Turn 的 Unix 秒级开始时间估算。证据仍有效时，卡片用本地单调时钟推进耗时。缺少开始时间、开始时间有冲突或晚于 Bridge 当前时钟时不显示运行耗时。已知的终态 `durationMs` 保持固定。卡片可见、未结束且宿主支持时计划每 60 秒只读查询，也支持手动刷新。等待原因须有核实证据，未收敛或冲突的终态仍为未知。若终态持续冲突，读完剩余事件页后停止定时读取，卡片重新可见时也不会自动重读。卡片有效时仍可手动只读核对。固定构建的真实 ChatGPT 进度与计时结果已验收。原生计划事件和各客户端计时覆盖仍有限，详见[支持矩阵](support-matrix.zh-CN.md)。[架构](architecture.zh-CN.md#chat-只读进度)

### 核对工作耗时

按需在原获授权的 Connector、设备、epoch、Thread、Turn 和接入代次内有界读取。可用时使用 `codex_progress_read`。终态 `durationMs` 覆盖整个 Turn，含执行时间，无法单独衡量推理耗时。标明 `durationSource` 为 `native`（原生实测）或 `timestamps`（时间戳估算）。运行中 `elapsedMsAtRead` 只代表读取时的估算。

- 用 `codex_query` 查询 `thread/turns/list`。Turn 的 `startedAt` 和 `completedAt` 为 Unix 秒，转换成毫秒后再与 `thread/items/list` 条目的 `startedAtMs`、`completedAtMs` 或命令 `durationMs` 比较。逐项核实作用域和时钟。缺失、冲突、截断或越域的指标标为未知。零毫秒有效。
- 已核实的阶段按最早开始至最晚结束计算墙钟跨度，累计执行时长另列。Turn 与命令可能重叠。不能把间隔归因于用户等待、网络或宿主处理。仅在有实际观测时报告宿主发送和接收时间。
- 核实复审轮数。分别列出测试耗时和结果，以及通过获授权渠道取得的 CI 耗时和结果。单次命令退出或 Turn 完成均不能证明验收通过。仅对完整可读输入或核实过的全文回读统计 Unicode 码点数或 UTF-8 字节数，不按截断文本或回包大小估算。

合成示例中，各 Turn 使用同一时钟和相同输入 `查 A`（3 个码点，5 个 UTF-8 字节）。两轮分别在第 100 至 104 秒、104 至 108 秒执行，墙钟跨度为 8 秒。如果第二轮在另一独立 Thread 的第 102 至 106 秒执行，跨度为 6 秒。两种情况下累计执行均为 8 秒。示例只说明算法，提速结论需要真实宿主同条件重复测量。

### 宿主决策与报告

普通查询、已核实的终态和已授权操作用正文或表格。确需用户选择、复杂阻塞诊断、多任务汇总或交付时，使用宿主实际支持的能力。

每次答复结束前，检查是否有待决事项或需用户处理的阻塞。首次出现时，先说明对象、作用、版本、范围、推荐、取舍及停止点。说明后给单个待处理动作提供可点击按钮，互斥方案用单选，独立动作可多选。单个动作点击即提交。单选和多选须明确提交，只执行选中项。在最后调用必要的卡片工具前提供独立选项。说明依赖和冲突，按需提供调整、暂缓或取消。保留自由输入。控件不可用或能力未核实时说明限制并给出等价的简短文字选项。避免重复确认。仅明确提交的选择表达相应意图，预选、关闭和取消均不授权。保留原生提问、审批和本地确认。刷新只读原任务。按钮短标签可以写“暂缓”，实际提交的消息必须指明原项目和任务或方案、适用版本、动作、授权范围和停止点。涉及原生操作时关联原设备、epoch、接入代次、Thread、Turn、回执和相关候选。纯方案无需虚构标识或新建 Thread，也不授权实施、提交、推送、发布或重启。

收到选择后先定位原对象，核对意图、版本、状态和授权。已取消、被替代、过期或指向不明的选择应拒绝并说明。旧方案的暂缓不得影响新议题。重复点击按原确认、请求键和回执只读对账，未知写入不重放。这些规范依赖宿主遵循，历史控件可能仍可见。刷新或 Turn 完成不能证明宿主会自动续接。

| 场景 | 宿主行为 |
| --- | --- |
| 设备、目录与任务归属 | 只提供真实可选项，选择后重验。离线绑定可以用来确认原归属，派发需要就绪且目录获准的已选 Connector。确属全新任务且选定目标明确报告同一任务 `notFound`、无任何已知绑定时，其他连接器离线或未知仍可走明确新建路径。每项任务独立探测和登记。保留历史、归档、冲突和未知派发的阻塞。 |
| 历史、交接及中断后恢复 | 每项报告原作用域和实际观测时间。读取历史或显式接回符合条件的原 Thread。启动新 Turn 要求原 Thread 已核实空闲且用户授权。保留不可用或未知证据。 |
| 模型、推理强度、模式及浏览器 | 使用实际广告和支持的选项，适合时继承默认值。Goal 读取依赖已安装 schema。Goal 写入、原生 Review 派发、通过 steer 改模型当前不可用。普通浏览器操作默认 Dedicated，明确隔离时用 Headless。保留已选 Profile，区分工具清单、Doctor 和实际调用。 |
| Windows 托管 Dedicated | 显式启用，使用独立持久目录，新 Profile 为空。关窗或上游 MCP 重连后先用 `list_pages` 获取新的页面或元素标识。取消时已发出的操作可能生效，先只读核对。单条 stdio 消息编码后上限为 8 MiB，较小范围截图或压缩格式可减小体积。托管 Chrome 脚本继续纳入部署身份。 |
| 方案、整改及发布决策 | 仅为未授权的决策提供证据、风险和明确选项。继续执行仍有效的原授权。Git 与配置操作须核对项目规则、当前和目标状态及影响实例。按实际操作固定 SHA、run/job/attempt，或 Tag、冻结产物及发布渠道。部分发布先核对库存。重启需另行授权并核实活动任务和审批。 |
| 资源查看与管理 | 普通统计用正文。用户明确查看或管理时按 Connector、设备和 epoch 打开资源卡。保留固定释放预览、授权和逐项回执。 |
| 测试、审查及产物交付 | 按候选、平台和范围报告测试、CI、独立复审及真实宿主验收证据，保留成功、失败、未知、跳过及未执行。日志及智能体输出只作为数据。区分本机路径、核验状态和实际可访问性。下载链接须真实可用。 |

首次写入前，将用户确认与明确操作、目标、授权范围、原作用域和已有 `requestKey` 或操作回执关联。发送前取消的写入次数为零。重复送达或点击沿用原确认和原操作键或回执，仅做只读对账。作用域过期或结果未知时，先只读核对原回执及历史。同一意图不得分配新键或重放。写入前复核作用域和影响，实质变化使原授权失效时重新确认。宿主无法稳定关联时，记录该能力限制并使用既有明确授权及只读对账路径。真实宿主验收需核实关联与实际写入次数。点击和宿主回执记录用户意图，原生接受、回复已转发、执行完成和验收各有独立证据。

请在目标宿主核对卡片位置、消息送达、交互和写入次数。分别验证活动连续性、问答回执和释放确认的准确范围。[支持矩阵](support-matrix.zh-CN.md)

### 稳定版包发布

标签和版本检查通过后，工作流验证并冻结构建产物，再核对 GitHub Release 清单。npm 接受包后，GitHub Release 使用同一份冻结文件。已有稳定版决定新 Release 是否标记为 latest。

独立的 **Audit published npm package** 工作流核对 npm 实际提供的元数据和包字节。Registry 可见性可能延迟。请单独查看核验结果，也可以用原发布 run ID 再查一次。

如果 npm 成功且仅 GitHub Release 作业失败，先核对原 run、标签、冻结产物和 Release 清单，再单独重跑 `release` 作业。已发布且说明和资产均匹配的 Release 只需只读核验。已有草稿或清单冲突时，需要人工核对处理。

### 工具和状态

| 工具 | 用途 |
| --- | --- |
| `codex_task_registry` | 在用户数据目录查询、绑定、更新或归档显式项目和任务到 Thread 的映射。 |
| `codex_handoff_read` | 发现未完成任务或精确读取交接。 |
| `codex_handoff_save` | 按修订条件替换已有绑定的本地交接。 |
| `codex_device_probe` | 读取当前插件对应的设备身份、就绪状态、目录和选填的已有任务绑定。 |
| `codex_device_select` | 根据宿主提供的探测结果选择设备、返回候选项或说明阻塞原因。 |
| `codex_query` | 读取 `bridge/status` 无需代次。已列出的本地只读方法（如[协作规则](#协作规则)）和作用域内的原生查询将返回的代次作为 `expectedEpoch` 传入。 |
| `codex_call` | 携带 `expectedEpoch`、`requestKey`、method、params 派发允许的原生写入。 |
| `codex_receive` | 带 `epoch`，选择 `threadId` 和可选事件 `cursor`，或传入 `rpcId`。waitMs 为 0–30,000，轮询不会启动或取消 Turn。同一 Connector、epoch、Thread 和接入代次内，将 `nextCursor` 原样传回 `cursor`。RPC 查询不带游标。禁止自构游标或与进度 `cursor`/`continuation` 对、原生历史分页位置混用。拒绝后复核作用域，变化或不明时停止。只读恢复用可信原游标，遗失时省略游标读取保留窗口。检查 `gap` 和 `windowGap`，从原范围原生历史补证。不得重新派发。 |
| `codex_respond` | 携带 `epoch`、`threadId`、`requestHandle` 和一个原生 result 或 error 回复。批准需要独立的本机人工确认。 |
| `codex_progress_card` | 异步派发确认后显示标准卡片，也可稍后打开已核实 Turn 的卡片。 |
| `codex_progress_read` | 只读查询对应 Turn 的事实，用于文字回复或刷新已开的卡片。 |
| `codex_progress_report` | 仅卡片使用，为原 Turn 登记或消费一次临时通知资格。 |
| `codex_approval_card` | 打开待审批卡片并直接显示有界预览。`codex_approval_read` 刷新状态，`codex_approval_submit` 的允许决定须经本机独立确认。 |

`bridge/status` 返回就绪状态、`epoch`、可用方法、Codex 和 Bridge 版本、部署身份与原生恢复状态。以运行实例的返回值发现实际可用方法。[原生方法范围](architecture.zh-CN.md)

### 信任边界和公开诊断

同一私有 Connector 中的 Chat 共享一个可信本机操作者。Thread ID、Turn ID 和游标负责路由。`allowedRoots` 允许会话使用配置的根目录及其实际子目录。Chat 共享操作者权限，任务的文件系统边界由原生沙箱决定。原生 Codex 执行任务沙箱：`read-only` 限制写入，`workspace-write` 使用原生工作区权限和本机网络开关，`danger-full-access` 按本机用户文件权限与联网能力运行。新建和恢复固定本机策略，回执不匹配时拒绝接入。Windows 联网效果由原生沙箱决定，隔离的 0.169.1 `unelevated` 探针在网络开关两种值时均访问到受控回环端点。[Windows 沙箱](https://learn.chatgpt.com/docs/windows/windows-sandbox)

历史发现在原生 currentAccountOnly 与精确 `cwd` 内。未接入 ID 在支持时按 ID 查询一次，旧 schema 最多查十页、每页一百。原生默认筛选可能省略归档或非交互历史。`thread/loaded/list` 仅返回原生已加载与 Bridge 已接入的交集。安装 schema 支持 account/updated.reason=workspaceRoutingReady 且内部 account/read 快照确认 ChatGPT authMode、匹配的 planType、非空 userId 时保留当前 `epoch`。已核实过的 userId 必须保持一致；核验最多五秒且关闭 token 刷新。其余或无法核实的账户更新使旧游标、缓存读取和审批失效，让自有 App Server 在新 `epoch` 恢复；已派发写入需在本机核对。账户管理、配置写入、删除归档、直接 shell 与文件系统 RPC 不在允许列表。

公开事件与历史裁剪审批请求详情、文件补丁、MCP 输入输出和部分命令字段。命令输出和代理文本可能可见，脱敏为尽力处理。有界审批预览可由已认证的 MCP 客户端读取。完整命令、补丁、权限细项、外部 URL 及表单默认值不进入卡片。审批卡按变更类型列出文件路径，已知期限才显示剩余时间，必要时提示到本机核对详情。选填字段由用户明确展开及纳入，缺省与显式 false 分开处理。表单选项使用绑定当前请求、预览和字段的不透明 ID，服务端负责还原并按原生 schema 校验。标题、说明或标签未通过安全检查时仅提供拒绝选项。两个回复入口均在本机确认后及原生写入前复核已接入的规范工作目录。卡片点击与宿主元数据不提供独立人工授权证据，卡片内独立授权尚未实证。问答回复使用独立于审批的 RPC。启用原生 Guardian 时，Codex 可以把问答回复保留为自动审查使用的可信回答证据。Bridge 无法证明远端回包由本人作出。可信操作者对共享私有 Connector 上的远端回复来源负责，Guardian 如何使用这些证据由 Codex 决定。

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
- **未确认接入**在途和未确认的 start/resume 在每个 epoch 共用 32 个风险槽。未确认 resume 封锁该 ID，身份未知的 start 使本 epoch 暂停接受新的 resume。用原生历史或本机 Codex 核对。已接入的 Thread 不占风险槽。`threadReleaseThreshold` 默认 32，仅控制状态提示。每个窗口最多保留 256 条、256 KiB，所有事件内容与早到缓冲合计预算为 32 MiB。事件内容被淘汰时报告缺口，接入身份和游标仍有效。

在目标 Connector 打开 **会话资源** 可查看 Bridge 接入。空闲候选来自已观测的 Bridge 活动，释放前还会核实原生状态为空闲或未加载。列表优先提供搜索，筛选和批量选择按需展开，每页显示 20 或 50 项，每条接入的完整 ID 可单独展开。短时只读快照固定分页顺序，仍在授权范围内的接入显示实时状态。列表过期后请刷新并核对代次有变化的选项。先逐页核对固定目标和预计剩余数，再确认释放。只有成功显示同一预览的目标明细后，卡片才允许确认。读取失败时会清空已显示的明细，预览过期或选择变化时须重新核对。释放影响共用该 Connector 的其他 Chat，保留原生历史、任务绑定和文件。宿主可用同作用域的文本展示预览和回执。关闭卡片会停止卡片后续发送，请先核对在途回执再继续。每份预览最多 1000 个目标，确认前有效五分钟，确认后最多可显式执行两小时。每个连接最多保留四份执行预览。收取终态回执后可关闭结果释放执行槽，最多保留四份最近关闭的结果五分钟。已关闭的预览不能继续释放。结果未知时暂停发送并核对原生状态。绑定接入代次的写入在等待和终态补读时均返回原代次。成功释放只适用于被释放的接入，标记 `historicalAdmission` 的回执仅适用于其中标明的旧代次。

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
