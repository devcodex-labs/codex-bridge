# Codex Bridge

[English](README.md) · [Windows 指南](docs/windows-workspace.md) · [Ubuntu 指南](docs/ubuntu-workspace.md) · [支持矩阵](docs/support-matrix.zh-CN.md) · [macOS 候选指南](docs/macos-workspace.md)

Codex Bridge 是面向开发者的开源 AI 任务协作工具。**在 ChatGPT 里用自己设备上的 Codex。** 指定仓库，在同一对话中跟进进度、处理审批，检查实际代码差异与测试结果。

**先跑一个只读任务。** 在 Windows 或 Ubuntu [安装](#安装)后，按[快速开始](#快速开始)连接并核对输出。需要 Node.js 22.13+、npm、本机 Codex 登录、Tunnel 访问权和 ChatGPT 工作区权限。Windows 还需要 PowerShell 7.2+。

[1.2.0 版](docs/support-matrix.zh-CN.md#stable) 新增重启预检、全局 CLI 更新、任务交接摘要、可选整体进度和符合条件的 v2 卡片一次性汇报请求。使用前请核对运行构建及[平台与宿主限制](docs/support-matrix.zh-CN.md#candidate)。macOS 启动器为预览功能。

[安装](#安装) · [首次获取 ID 和密钥](#快速开始) · [协作示例](#示例从设计到审查) · [支持范围](#支持范围与文档) · [npm](https://www.npmjs.com/package/@devcodex/codex-bridge) · [发行版本](https://github.com/devcodex-labs/codex-bridge/releases) · [MIT](LICENSE)

## 为什么选择 Codex Bridge？

1. **把分析和执行结合起来。** 在 ChatGPT 中讨论需求、比较方案和评估风险，再用本机 Codex 查代码、改文件、跑测试。两边都能参与规划，具体分工由你按任务决定。
2. **独立核对实现。** 请宿主在授权范围内直接核对已确认的需求、实际源码差异和测试证据。Codex 可以回传原始证据并提出技术异议。宿主自行判断，说明证据缺口，按风险决定是否增加复证。
3. **把积累的项目知识变成任务。** 将 ChatGPT 当前实际可用的历史对话、记忆、项目资料、偏好和既有决策整理成明确任务，派发前由你确认关键约束。Codex 也可有自己的记忆。Bridge 不读取或保存 ChatGPT 记忆，也不自动同步所有历史。
4. **让开发、审查和验证各有上下文。** 宿主可以把不同职责交给不同原生会话。需要并行时，由宿主或你协调，必要时隔离工作区以避免冲突。Bridge 负责转发请求和结果。
5. **用本机真实证据作判断。** 按需查看当前仓库、未提交的 diff、依赖和环境、命令输出、测试结果以及原生任务状态。摘要不足以支持结论时，请求回读原始证据。证据可能不完整。
6. **让任务、整改和验证接得上。** 沿用原生会话跟进修复或补做验证，减少来回复制粘贴。何时授权、暂停或继续由你决定，更新和恢复取决于当前客户端和会话实际支持的能力。

### 适用场景与选择建议

如果你长期在 ChatGPT 里讨论设计、维护本机项目，又需要审查变更，Bridge 适合独立开发者、维护者和技术负责人。简单的一次性修改，直接用 Codex 通常就够了。如果只想远程使用 Codex，优先考虑原生远程能力。没有私有 Tunnel 权限、不愿将任务输出交给宿主，或需要多用户隔离时，Bridge 不适用。

## 可以做什么

- **在现有仓库中工作。** 让本机 Codex 在原生权限范围内查看代码、实现变更和运行测试，并在证据可用时回读真实任务状态、命令输出和测试结果。
- **跟进和续接原生任务。** 新建或续接 Codex 会话和任务轮次，选择本机 Codex 支持的模型、推理强度和协作模式，并在 ChatGPT 中回答受支持的原生 Plan 提问。进度卡片可以刷新任务状态，在原生耗时可用时显示耗时。刷新行为取决于宿主和客户端。
- **组织实现和审查。** 宿主或用户按任务需要决定是否使用不同的 Codex 会话。Bridge 转发作用域内的请求和结果。
- **跟进本机服务中的任务。** 查询状态和日志，按需启用登录自启。原生审批可能还需本机独立确认。即使服务一直运行，关闭或隐藏卡片后也无法保证收到答复。

## 与其他 Codex 使用方式的区别

| 如果你使用… | Bridge 适合的场景 |
| --- | --- |
| Codex CLI、App 或 IDE 集成 | 这些是直接使用 Codex 的界面。Bridge 适合在 ChatGPT 中继续当前对话，同时调用本机 Codex。 |
| Codex 原生远程访问或云端执行 | 原生远程访问用于跨设备使用 Codex，云端执行在托管环境中运行任务。Bridge 通过已授权的私有连接，把 ChatGPT 中的任务交给你自己电脑上的 Codex App Server。 |
| SSH 或远程桌面 | 它们提供通用的终端或桌面访问。Bridge 提供作用域内的 Codex 任务、会话和执行证据。 |
| 文件或命令类 MCP 服务 | 这类服务提供具体的文件或命令工具。Bridge 对接 Codex 原生会话、任务轮次、请求和状态。 |
| Codex MCP、SDK 或 App Server | 它们是构建客户端与自动化的原生接口。Bridge 使用 App Server，把私有 MCP 宿主接到本机 Codex。 |

## 工作流程

在对话里指定仓库和停点。例如，“用 Windows 连接，检查已授权仓库的解析器，解释失败用例，先别改代码。”授权修改后，可以要求查看实际差异、测试命令、退出码和运行用例数。

```mermaid
flowchart TD
    User["开发者选择仓库、范围和停点"] --> Host["ChatGPT 协调任务"]
    Host -->|已授权请求| Bridge["Codex Bridge 核对设备和范围"]
    Bridge --> Dev["设备上的 Codex 实现并测试"]
    Bridge --> Check["按需使用独立 Thread 复审"]
    Dev --> Evidence["代码差异、命令结果和测试证据"]
    Check --> Evidence
    Evidence -->|经 Bridge 按范围回查| Host
    Host -->|进度、审批和结果| User
```

**哪些设置会生效？** 在同一对话里继续即可。调整 ChatGPT 的推理档位只影响宿主。设备上的 Codex 沿用原模型、推理强度、Plan 或 Default 模式和任务绑定。切换档位不会重发任务。

| 使用位置 | 能力边界 |
| --- | --- |
| ChatGPT 网页 | 管理对话、工具权限和卡片展示。云端浏览器在设备之外运行，登录状态需单独核实。 |
| 桌面客户端或独立 Codex CLI | 内置浏览器由提供它的客户端管理。独立 CLI 使用自己可用的工具，需分别核实。 |
| 你的设备 | Codex 受本机沙箱和审批约束。日常 Chrome 的扩展需另行安装和授权。连接 Bridge 不会获得这些标签页的访问权。 |

```mermaid
flowchart TD
    subgraph Hosted["ChatGPT 工作区与 OpenAI 服务"]
        Chat["ChatGPT 与私有 MCP 连接"] <--> Tunnel["Secure MCP Tunnel"]
        Chat -.-> Cloud["可选宿主浏览器"]
    end
    subgraph Local["你的设备"]
        Runtime["Tunnel Runtime"] <-->|回环 MCP| MCP["Codex Bridge"]
        MCP <-->|stdio 上的 JSON-RPC| App["Codex App Server"]
        App <--> Tools["原生工具与仓库"]
        App -.-> Chrome["可选专用可见或无头 Chrome"]
    end
    Tunnel <--> Runtime
```

Bridge 不实现 Agent Loop、执行引擎、远程桌面或独立文件系统沙箱。`allowedRoots` 校验请求的工作目录，Codex 能做什么由原生沙箱和审批决定。连接需要符合条件的 ChatGPT 工作区与 Platform 组织、使用私有自定义 MCP 插件的权限，以及已获授权的 Secure MCP Tunnel。参见[首次连接指南](docs/windows-workspace.md#首次连接)。

### 示例：从设计到审查

> 沿用已确认的架构约束，列出需要我确认的缺项。先用授权资料自行比较方案，必要时请本机 Codex 回传原始证据或提出技术异议。我选定方案后，由 Codex 实现和测试。你直接核对实际 diff 和测试结果，按风险或证据缺口决定是否追加复证。汇报实际命令、结果和未决问题。提交或发布须等我授权。

### 使用前确认

- **权限和费用。** Bridge 采用 MIT 许可证，可免费使用。ChatGPT、Codex 和上游服务各有访问条件和用量规则。按[首次连接指南](docs/windows-workspace.md#首次连接)核对工作区和 Platform 权限、已授权的 Tunnel、私有插件及受限的 Runtime API Key。
- **本机可用性。** 电脑需要开机联网，Bridge 和 Tunnel Runtime 需要保持运行。Windows 启动器需要 Node.js、npm、PowerShell，以及已在本机登录的 Codex CLI。原生审批需要人工时，请在本机独立确认。
- **数据和权限边界。** 代码在本机执行，但选定的请求、源码片段、命令输出和测试结果可能经私有连接进入宿主。仅供单一可信操作者使用，缩小授权项目范围，避免传入秘密，进一步分享前先核查输出。Bridge 监听回环地址，通过 Windows DPAPI 或 Ubuntu 私有文件权限保护已保存的秘密。建议从最小权限开始。没有配置文件且未指定路径时，内建策略为只读。使用高级模板的完全访问权限前请先审查。

## 环境要求

- 核心需要 Node.js 22.13 或以上及 npm。Windows 启动器使用 PowerShell 7.2 或以上，已在 Windows 11 上测试。
- 已登录的本机原生 Codex CLI。Ubuntu 和 WSL 可在交互配置时选择由 Bridge 安装。 [Ubuntu 安装说明](docs/ubuntu-workspace.md#环境要求)
- 连接 ChatGPT 需要已获授权的 Secure MCP Tunnel，并有权在目标工作区添加和使用私有自定义 MCP 服务器。

## 安装

在 PowerShell 或 Ubuntu 终端安装 [npm 包](https://www.npmjs.com/package/@devcodex/codex-bridge)。

```powershell
npm install -g @devcodex/codex-bridge
codex-bridge --version
```

**从源码运行。** 在 Git 仓库根目录先执行 `npm ci`。到启动步骤时使用 `npm run start`。其他命令与参数转发见[命令对照表](#commands)。

启动器在缓存缺失时下载并校验固定版本的 OpenAI Tunnel Runtime。Windows 与 Ubuntu 使用同一包和命令。[Ubuntu 指南](docs/ubuntu-workspace.md)说明 systemd 和原生 Codex 前提。

## 快速开始

以下步骤使用已安装的 `codex-bridge` 命令。首次验证先跳过 `config edit`。1.1.2 可能创建完全访问模板。已有配置时先确认只读权限。

1. **确认组织和工作区权限。** 确认哪个 OpenAI Platform 组织拥有或管理 Tunnel，以及将在哪个 ChatGPT 工作区使用它。创建或编辑 Tunnel 需要 **Tunnels Read + Manage**，运行 Runtime 或在 ChatGPT 中选择 Tunnel 需要 **Tunnels Read + Use**。请 Platform 组织所有者或 RBAC 管理员授予对应权限。能否添加和使用私有自定义 MCP 服务器，还取决于账号开放情况、ChatGPT 工作区权限和安全设置。
2. **获取 Tunnel ID。** 打开 [Platform Tunnels](https://platform.openai.com/settings/organization/tunnels)，创建或复用已获授权的 Tunnel。确认它关联到正确的 Platform 组织和目标 ChatGPT 工作区，然后复制 `tunnel_id`。
3. **创建受限 Runtime API Key。** 在对应组织的 [API keys](https://platform.openai.com/settings/organization/api-keys) 创建 **Restricted** 密钥，只授予 **Tunnels Read + Use**。密钥对应的主体也必须对目标 Tunnel 有这些权限。不要使用 Admin API Key、**Manage** 或 **All** 权限。这是 Runtime 向 OpenAI 认证的 `CONTROL_PLANE_API_KEY`，与模型调用的 API Key 用途不同。Bridge 自动生成独立的本机 `CODEX_BRIDGE_TOKEN`，并使用 Windows DPAPI 或 Ubuntu 私有文件权限保护已保存的秘密，无需手工创建本机 token。Runtime 密钥只在本机交互提示中输入。不要把两个密钥放入 ChatGPT、插件表单、命令行、截图或日志。
4. **启动前核对配置。** 若默认 `config.json` 已存在，核对它的沙箱和 `allowedRoots`。Windows 数据目录为 `%LOCALAPPDATA%\CodexBridge`，Ubuntu 为 `~/.local/share/CodexBridge`。默认文件不存在且未传入 `--config` 时，Bridge 使用内建 `read-only` 策略和数据目录下的 `workspace/`。
5. **在本机启动。** 执行 `codex-bridge start`。没有已保存的凭据时，确认使用独立 Tunnel，或确认同一 Tunnel 的其他 Runtime 均已停止。核实后在该提示下输入小写 `yes`，再输入 Tunnel ID 和用 `*` 遮罩显示的 Runtime Key。Bridge 验证 Tunnel、清理临时验证资源，保存凭据后继续启动。`codex-bridge configure` 可显式设置或更换已停止实例的凭据，之后同样会启动。用 `codex-bridge status` 和 `codex-bridge doctor` 检查本机状态。
6. **添加并验证私有插件。** 按下文的[在 ChatGPT 中连接 Codex Bridge](#在-chatgpt-中连接-codex-bridge)操作。
7. **验证一个只读任务。** 先用 `codex_query` 核对目标设备的 `bridge/status` 返回 `ready: true`。启动轮次还需宿主允许调用 `codex_call`，即使只打印一行文字也一样。请 ChatGPT 在允许目录中仅运行 Windows 的 `Write-Output 'BRIDGE-HELLO'` 或 Ubuntu 的 `printf '%s\n' BRIDGE-HELLO`。核对实际输出 `BRIDGE-HELLO`、命令退出码 0 和同一轮的原生终态 `completed`。缺少任一项时，只查原轮次和待处理请求，不重复派发。

### 在 ChatGPT 中连接 Codex Bridge

在 ChatGPT 网页版切换到目标工作区，打开 [Plugins](https://chatgpt.com/plugins)。以下步骤对应 Plugins 界面。若显示 **Apps** 或操作入口不同，请查阅该工作区适用的帮助说明。

1. Bridge 运行后，选择 **+** → **Add custom MCP server**。名称示例为 **Codex Bridge (private)**，描述示例为「在已授权的项目目录使用本机 Codex」。
2. 将 **Connection** 设为 **Tunnel**。选择已获授权的 Secure MCP Tunnel，或在 Tunnel 字段填入实际 `tunnel_id`（`tunnel_<your-id>` 是占位符）。认证选 **No authentication**。Runtime 为工具发现和调用附加 `X-Codex-Bridge-Token`，本机 Bridge 会校验。
3. 阅读并接受风险提示后，选择 **Create as a plugin**。检查工具，并按工作区要求启用插件。打开新对话，选用该插件，或在支持时通过 `@` 提及它。请 ChatGPT 用 `codex_query` 调用 `{"method":"bridge/status"}`，预期返回 `ready: true`。本机 `codex-bridge doctor` 通过不能验证 ChatGPT 连接。

Runtime Key 只在本机 Bridge 的 `start` 或 `configure` 流程中输入，避免填入 ChatGPT、发送到聊天或放入截图。ChatGPT 中使用 Tunnel 字段，本机 Bridge 保持回环监听。不要在 ChatGPT 填 localhost URL 或开放公网端口。

**能查状态却不能启动任务时**，先核对所选插件是否提供 `codex_call`，以及宿主是否允许调用。实际能力取决于账号、工作区策略和客户端，不能只凭套餐名称判断。请工作区管理员核对缺少的权限，保留本机沙箱与审批设置。

[完整连接与排错指南](docs/windows-workspace.md#首次连接) · [OpenAI 自定义 MCP 帮助](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

**首次连接失败时：** 设置入口缺失或权限不足，请向 Platform 或工作区管理员核对。ChatGPT 找不到 Tunnel 时，检查工作区关联和自己的 **Read + Use** 权限。Runtime 返回 HTTP 403 时，核对受限密钥及其主体对目标 Tunnel 的权限。连接失败时，检查能否出站访问 `api.openai.com:443`、托管实例是否仍在运行，以及 `--config` 路径、插件的 Tunnel 和认证设置是否一致。项目已实测已有私有连接，全新绑定尚未验收。详见 [Windows 首次连接与排错指南](docs/windows-workspace.md#首次连接)。

### 使用多台设备

每台设备使用独立的 Secure MCP Tunnel 和私有 ChatGPT 插件。给插件取容易识别的名字，例如 **Windows Bridge** 和 **Ubuntu Bridge**。每条 Tunnel 只运行一个 Bridge Runtime。多台设备共用同一条 Tunnel 时，前后请求可能到达不同的 Bridge 实例。

在能访问各设备插件的对话中，让 ChatGPT 为任务选择设备。只有一台设备匹配，或只有一台设备有该项目已核验的历史目录时，可以自动选择。若仍有多个候选，宿主可以显示设备和目录供你选择。已有任务沿用原设备和 Thread。设备离线时，等它恢复后再续接。

如果当前对话只能访问一个插件，请在 ChatGPT 中选中目标设备的插件。路由工具使用宿主实际可调用的插件。 [多设备派发](docs/architecture.zh-CN.md#多设备派发)

## 在 ChatGPT 中使用

任务复杂度、流程、角色、设备模型和推理强度、顺序、复审次数、串行或并行及停点由你决定。例如，“按项目清单对这个小改动复审两轮，改文件前停下。”即使没有外部流程工具，宿主也应遵循明确要求。只有实质决策尚未确定时，才通过宿主选项卡或等义文字提供直接处理、方案与复审、实施与复验、自定义四种选择。选择本身不授权写入或提交。查询状态不会启动新任务。[方案与实现复审](docs/architecture.zh-CN.md#方案与实现复审)

普通查询和已核实的同步结果直接用正文答复。长任务确需持续跟踪时，宿主在原生接受后核对原 Turn 和待处理请求。即使只有一条命令，“启动后简报进度，完成后汇报”也表示需要异步跟踪，无需明确要求开卡。宿主先简报已核实状态，最后调用必要的进度卡工具。内嵌卡片会显示在生成的答复正文之前。跟进时沿用原项目和任务键。 [进度与任务路由](docs/architecture.zh-CN.md#chat-只读进度)

已核实仍在运行且需要异步跟踪的原轮次，宿主应复用可用的进度卡，或按原有条件开一张卡。卡片可用性或通知送达情况未核实时，从首答起在可见正文中保留只读回查方式，例如“若进度卡未显示，可回复‘只读核对本轮进度’”。同时跟踪多个任务时要指明任务。已知卡片不可用时，宿主支持按钮就提供针对原轮次的刷新按钮，否则沿用文字回查。即使没有待决事项，也应保留只读入口。刷新不授权继续执行。

**自动请求汇报结果（1.2.0）**　符合条件的新异步任务，宿主会按你的偏好请求自动汇报。你可以要求只手动汇报。已登记的跟踪任务须核实与本次已接受轮次的关联。提出请求或取得候选引用都不能证明卡片已登记。只有核实登记成功后，卡片才可在定时检查确认原生轮次正常完成时尝试发送一次汇报请求，即使命令执行失败。原生失败或中断仍手动核对。

**已核实的范围。** 在已有的 Windows 连接上，ChatGPT 网页端已验证重启后读取原生历史、恢复原 Thread 和显示新轮次进度卡。重连后先核对当前设备和 epoch，查回原历史再续接。旧卡不能控制新轮次。这次检查未覆盖全新插件接入、无人干预的汇报或手机接管。

卡片的汇报请求可能显示为用户消息，不授权继续工作。宿主接收请求不能证明已答复或已验收，请查看同一对话中包含核实结果的新助手答复。若无法登记、卡片曾隐藏、已关闭或无法发送，请用 **在对话中汇报** 或要求只读核对原轮次。请在实际宿主核对[客户端条件与限制](docs/architecture.zh-CN.md#自动请求汇报结果)。卡片可请求一次只读汇报，送达和助手答复需分别核实。

多步骤任务可在首条指令中写明：“开始时用 `update_plan` 列出本轮步骤，切换、变更和结束时更新。工具不可用时，每次用独立消息发送完整的[执行方上报](docs/architecture.zh-CN.md#本轮步骤)。”单步任务无需清单，也不要求切换到 Plan 模式。

默认卡片优先显示待处理请求和警告，再列本轮步骤。**执行方上报** 标明步骤来自执行者自述。没有清单时可查看已观察到的活动。展开 **执行详情与验证证据** 查看命令结果。卡片识别到原始 JSON、日志等机器格式时，显示 **已省略技术内容**，保留步骤及其状态。计数只表示步骤数，验收、提交和发布需另行核实。

对于已保存的任务，可以请宿主核对任务并在开卡时附上[整体进度](docs/architecture.zh-CN.md#整体进度)。默认打开 **当前任务**。有匹配的宿主报告时，切换到 **整体进度** 可查看上报的阶段、待办和各会话的证据类型。切换只改变显示，状态和操作仍对应原轮次。验收需另行核实。同一任务只由一个会话推进，其他会话可复核证据。Bridge 不会跨会话自动认领步骤。

打开或重开卡片先显示历史快照。首次可见时只读核对原 Turn，包括已完成的快照。未核实时可用顶部 **刷新进度** 或请宿主在对话中只读核对。中断等操作需要已核实的活动状态。卡片标记最近一次已核实查询来自初始、自动或手动读取。卡片可见且宿主支持时计划每 60 秒检查，核实终态后停止。底部 **在对话中汇报** 按钮请求支持卡片文本消息的宿主用用户当前语言在正文或表格简报。过程和终态汇报应简述已核实状态、进展、证据、阻塞、风险和下一步，单列验收结论。需要诊断时请明确提出，宿主只提供授权范围内必要、有限且脱敏的细节。客户端可能显示含作用域的请求消息和单独的工具轨迹。请求沿用原作用域，授权新增卡片、Turn 和写入均为零。fixture、SDK 和 iframe 模拟覆盖本地路径，真实宿主报告呈现及 Android 自动送达仍待验证。 [支持矩阵](docs/support-matrix.zh-CN.md)

当前状态变为未知时，卡片把上次已核实的终态证据标为历史。耗时记录冲突时，卡片会隐藏当前和历史耗时。终态本身有冲突时，卡片也会隐藏有争议的结果。请让宿主核对原 Turn。还有未读事件时，宿主可在原作用域内续读。已观察到终态但无法确认时，续读凭证过期后卡片会停止刷新，需要核对历史。

**中断后，已启动的命令可能仍在运行。** 重试或续接前，请核对命令结果、文件改动和其他副作用。继续执行需要授权，并须确认原 Thread 已空闲。

用自然语言描述任务即可。宿主在既有授权范围内推进，确需用户决策时使用宿主支持的控件或文字。已核实的原生阻塞审批、问答及表单优先处理，并遵循原有确认要求。卡片可以发送补充、中断、查看待处理请求或核对结果的意图。宿主先核对当前作用域和授权，再按原生回执报告实际执行状态。关闭卡片后任务继续运行。1.2.0 的卡片位置、复用、消息送达及原生交互呈现仍待真实宿主验证。 [支持矩阵](docs/support-matrix.zh-CN.md)

- **审查改动：**「查看我项目中未提交的差异，指出正确性风险并建议测试。保持文件不变。」
- **开发和测试：**「修复已授权项目中失败的测试，运行相关测试套件并总结结果。」此操作需要可写沙箱。
- **比较阶段效率** — “只读核对这项任务的经过时间、重叠执行、复审轮数和可核实的输入长度。缺失项标为未知。”[计时示例](docs/architecture.zh-CN.md#核对工作耗时)
- **跟进已有任务：**「检查现有任务的进展和耗时，继续使用同一个 Codex 会话。」运行中可刷新进度卡；原生耗时可用时会显示。
- **找回已保存的任务** — “在原设备上列出 demo 项目未完成的任务。等我选定后，核对该任务的原始证据，修改前停下。”支持[任务交接](docs/architecture.zh-CN.md#任务交接)时，宿主可用 `codex_handoff_read` 查询，经授权后用 `codex_handoff_save` 保存。普通查询不建档，摘要不授予继续执行的权限。保存失败或结果不明时，宿主应说明情况，提供简短的私下交接信息，先核对原始回执，禁止重放结果不明的写入。
- **先规划再修改：**「用 Plan 模式提出迁移方案，继续前问我保留哪种兼容路径。」如果原生 Codex 提问，可在 ChatGPT 中选择或填写答案。

如果当前构建列出了[协作规则](docs/architecture.zh-CN.md#协作规则)，宿主可以通过 `codex_query` 的 `bridge/collaboration_rules` 读取。宿主先判断问题归属，按需采用适用契约，在授权范围内继续到你指定的停止点。首次需要你决定或处理阻塞时，支持的宿主应在当次答复中提供可用的动作按钮或选项。单个动作点击即提交。互斥方案单选后提交，独立事项只提交你选中的各项。其他客户端可用简短文字选项。每项选择只对原任务或方案及适用版本有效。旧的暂缓操作不能暂停新议题。刷新只读原任务。发现规则不能证明宿主已遵循、能自动续接或强制校验项目契约。

在原生模型支持时，宿主默认建议修复所有 Bug、常规开发和局部复证用 `high`，高风险或架构深审用 `xhigh`。你的选择和已确认设置优先。相关修复可合并验证。除非所选流程有要求，简单修复无需额外复审。

你可以为某个阶段选择目标设备的 Codex 模型和推理强度。例如，“本轮复审若支持就用 `xhigh`，下一次获授权的新轮次恢复原设置。”确认选模不授权实施，也不改变 ChatGPT 或设备配置。[阶段选模与恢复](docs/architecture.zh-CN.md#选择模型推理强度与协作模式)

从审批卡发起确认后，托管模式会在本机 Windows 桌面打开确认窗口。核对操作、键入窗口提示的确认指令，再点击 **Allow**。关闭、取消或超时均不会批准。前台模式继续使用本机控制台。若已配置原生自动审查，符合条件的请求可能由 Codex 自动处理。若请求仍挂起，请核对原作用域和本机提示。无法安全确认时拒绝或取消。

### 接入 Chrome DevTools MCP

如需在设备上操作浏览器，请在运行 Bridge 所用 Codex CLI 的同一台机器或容器、同一操作系统账号和同一 `CODEX_HOME` 下注册 Chrome DevTools MCP。由 Codex 选择并调用浏览器工具。需要可见的独立浏览器配置时选 `chrome_dedicated`，明确要求隔离且无需人工交互时选 `chrome_headless`。需要登录时，暂停并由用户在已授权的可见界面完成。不要把凭据粘贴到对话中。

1. 在该环境运行 `codex mcp list --json`。如果已有同名条目，先核对并复用。`codex mcp add` 会替换同名条目。
2. Ubuntu 上可注册 `chrome_headless`，用于无需人工交互的隔离任务。以下命令要求浏览器、Node.js 和 Bridge 使用的同一个 `codex` 已在 `PATH` 中。Windows 和有界面专用浏览器的接入方式见 [Chrome MCP 配置指南](docs/windows-workspace.md#可选-chrome-mcp)。

   ```bash
   chrome=$(command -v google-chrome || command -v chromium || command -v chrome-headless-shell)
   node_bin=$(command -v node)
   mcp_dir="$HOME/.local/share/CodexBridge/chrome-mcp"
   npm install --prefix "$mcp_dir" --ignore-scripts chrome-devtools-mcp@1.14.0
   mcp_entry=$(realpath "$mcp_dir/node_modules/.bin/chrome-devtools-mcp")
   codex mcp add --env CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1 chrome_headless -- \
     "$node_bin" "$mcp_entry" "--executablePath=$chrome" \
     --headless --isolated --no-usage-statistics --no-performance-crux
   codex mcp list --json
   ```

3. 用原配置重启 Bridge。前台运行时，在原终端停止后重新启动。然后在 ChatGPT 发起新任务，例如「用 `chrome_headless` 打开 `https://example.com/`，读取页面快照并告诉我标题」。目标地址需要从浏览器所在环境访问。已配置图形桌面和专用 profile 时，普通浏览器任务可用 `chrome_dedicated`。

`codex mcp list` 用来确认注册。验收时检查派发的 Codex 任务是否实际调用 Chrome MCP，并返回页面中的结果。在隔离 Ubuntu 中，通过 Bridge 1.0.4 的本地 MCP 接口派发任务，Codex CLI 0.172.0-alpha.2 使用 Chrome DevTools MCP 1.14.0 和 Chrome for Testing Headless Shell 158.0.8127.91，成功启动浏览器、打开本地测试页、点击按钮并读取更新后的结果。此次 root 容器测试启动 Chrome 时使用了临时 profile，并关闭了浏览器沙箱。日常使用请用能正常启用 Chrome 沙箱的账号运行浏览器。图形桌面操作和真实站点登录需另行验证。

## 配置自己的项目

**先核对版本。** 已发布的 1.1.2 在所选文件缺失时会先写入高级模板，即使退出编辑器时未保存，文件也已写入。要沿用只读默认值，可不建默认文件，或先新建仅含 `{}` 的文件再编辑。不要覆盖已有配置。

未指定路径时打开平台默认的 `config.json`。Windows 使用记事本，Ubuntu 和 macOS 候选使用 `VISUAL`、`EDITOR` 或可用终端编辑器。

```powershell
codex-bridge config edit
```

在 1.2.0 中，`config edit` 仅在文件缺失时创建 `{}`，沿用 `read-only`、平台默认工作区和新会话的 `high` 推理强度，不指定模型或审批偏好。即使 JSON 无效，已有文件也原样打开。可选的[高级示例](config.example.json) 启用 `danger-full-access` 和符合条件的请求自动审查，复制前请核对路径、权限和模型。JSON 无效或显式路径缺失时，先修复文件或路径，再按相同配置运行 doctor 检查。

- 如需其他工作区，将 `allowedRoots` 设为已存在的绝对目录。Thread 可以使用列表中的根目录，或实际路径位于其中的子目录。文件和网络权限由原生沙箱决定。
- 仅检查代码时用 `read-only`。按原生工作区规则修改时用 `workspace-write`。只有明确需要授予当前用户的文件和网络访问能力时才用 `danger-full-access`。
- 新会话默认使用 `high` 推理强度。仅在原生 Codex 支持时显式设为 `xhigh`。

编辑器返回后请核对文件。Bridge 无法确认文件已保存，也不会自动重载配置或重启。要应用配置或端口变更，先核对进行中的任务及待处理审批，再重启同一实例。更换配置路径会选择另一实例，切换前请用原配置停止旧实例。

使用独立配置文件时，全程使用同一个 `--config` 路径。相对路径从调用目录解析。先打开并核对所选文件。

```powershell
codex-bridge config edit --config .\bridge-config.json
```

核对并保存配置后再启动。在另一个 PowerShell 中从同一目录运行 doctor。

```powershell
codex-bridge start --config .\bridge-config.json
codex-bridge doctor --config .\bridge-config.json
```

首次启动时按提示输入凭据。使用同一个 `--config` 运行 `codex-bridge doctor`，核对沙箱，并从配置的 `allowedRoots` 中选择项目路径。Ubuntu shell 使用相应的路径写法，例如 `codex-bridge status --config ./bridge-config.json`。

用 `codex-bridge configure` 设置或更换 Tunnel 凭据并启动 Bridge。若实例正在运行，先检查任务和审批，再停止实例。显式指定配置时沿用同一个 `--config` 路径。验证成功并清理临时进程和监听后，命令保存凭据并继续启动。详见 [Windows 配置](docs/windows-workspace.md#选择工作目录)。

例如，使用独立配置文件更换凭据：

```powershell
codex-bridge configure --config .\bridge-config.json
```

## 停止、升级或卸载

本机就绪与 OpenAI Tunnel 轮询状态分别显示。若暂时无法连接所需的 OpenAI 服务，请检查网络，并运行 `codex-bridge status` 或 `codex-bridge doctor`。Runtime 会重试临时轮询失败。若 OpenAI 拒绝轮询，请核对 Tunnel 访问权限，再用 `codex-bridge configure` 更换凭据。

请沿用原启动入口和本机用户。停止或重启会结束托管的 Bridge、Tunnel 及其子进程，可能中断任务和审批，请先核对。前台会话请在原终端按 Ctrl+C 停止。实例已停止时，重启走普通启动流程。

<a name="commands"></a>

| 操作 | 全局安装 | 源码目录 |
| --- | --- | --- |
| 启动 | `codex-bridge start` | `npm run start` |
| 更换凭据并启动 | `codex-bridge configure` | `npm run configure` |
| 诊断 | `codex-bridge doctor` | `npm run doctor` |
| 查询自启登记 | `codex-bridge autostart status` | `npm run autostart -- status` |
| 编辑配置 | `codex-bridge config edit` | `npm run config:edit` |
| 查询状态 | `codex-bridge status` | `npm run status` |
| 查看启停事件 | `codex-bridge logs` | `npm run logs` |
| 重启 | `codex-bridge restart` | `npm run restart` |
| 停止 | `codex-bridge stop` | `npm run stop` |

指定配置时，全局命令追加 `--config PATH`，npm 脚本追加 `-- --config PATH`。将 PATH 换成同一条路径并加引号。全局入口只运行已安装的包，不会运行仓库中尚未安装的改动。源码重启使用本地文件，包括已保存的未提交改动，不会拉取 `main`。登录自启实例重启后以手动模式运行。用 `codex-bridge autostart status` 或 `npm run autostart -- status` 单独核对自启登记，这两条命令如需指定配置均追加 `--config PATH`。

例如，已有配置可用 `codex-bridge status --config "./bridge-config.json"` 或 `npm run status -- --config "./bridge-config.json"` 查询。查询自启用 `npm run autostart -- status --config "./bridge-config.json"`。

**以下重启检查适用于1.2.0。** 1.1.2 用户请在停机前自行核对原入口和登记，无法核实时保留运行实例。

比较重启前后的 `runId`，重启结果中的 `runChanged` 表示运行标识是否变化。将核实的运行构建摘要 `runningBuildSha256` 与目标构建对照。值为 `null` 表示证据不足。仅凭磁盘版本无法判断运行构建。在 `bridge` 就绪时，用 `config` 核对当前有效配置、构建及原生可执行文件是否与启动快照一致。分别查看本机 `bridge`、`tunnel` 和上游 `controlPlane`。Tunnel 已连接也不能证明宿主可用。

沿用同一 Node 可执行文件和数据目录。停止运行中的服务前，`restart` 会核实当前服务归属和手动启动目标。Windows 会核对当前工作进程，登录自启时还会核对计划任务。预检失败会保留原服务。停止结果不明或停机后启动失败时，请查看 `status` 和 `logs`。先解决问题，确认实例已停止后再启动。不能假定已回滚，也不要重放被中断的任务。

Linux 和 macOS 即使当前是登录自启，也需要能核实手动启动登记。如果此前只登记过登录自启，请先用原启动入口和原配置核对 `status` 和 `autostart status`。仅在已确认归属、处理完待办并允许停机后，才用原入口执行 `stop`，确认已停止后再用 `start` 建立手动启动登记。归属不明时请保留原服务，排查登记问题。

`codex-bridge start` 和 `codex-bridge configure` 默认使用托管后台模式。在 Windows 上，关闭终端前先检查[后台运行警告](docs/windows-workspace.md#管理运行实例)。外层 Windows Job 可能在宿主退出时结束整个进程树。Ubuntu 无法使用 systemd 用户服务或 linger 时，交互命令会询问是否改用前台，按 Enter 同意。非交互启动会报告缺少的条件。也可通过 `codex-bridge start --foreground` 主动选择前台。前台运行时请保持终端打开，在原终端按 Ctrl+C 停止。Ubuntu 后台没有独立人工确认通道，Plan 问答可继续使用。

可选自启在 Windows 登录时或 Ubuntu 用户管理器启动时触发。用 `codex-bridge autostart status`、`codex-bridge autostart enable` 或 `codex-bridge autostart disable` 管理同一实例。Ubuntu 需要用户管理器和 linger。 [Windows 指南](docs/windows-workspace.md#windows-登录自启) · [Ubuntu 指南](docs/ubuntu-workspace.md)

<a name="candidate-update"></a>

### 1.2.0 的 CLI 更新

1.2.0 新增 `codex-bridge update`（快捷别名 `--update`）。`codex-bridge update --check` 只读查询 npm 官方 latest。`codex-bridge update --version 1.1.2` 可在兼容的 Windows 或 Linux 安装中选择上一版。回退需在本机终端确认。交互启动时可能提示有新版本。

自动更新会在修改安装前验证目标发行包对当前操作系统、架构和 Node.js 的支持。已核验的历史包只能用于其启动器支持的平台。例如官方 1.1.0 不能作为 macOS 的回退目标。

通过私有、可写 prefix 中已核实的全局 npm shim 更新。先处理待审批和任务，正常停止受影响实例，并临时禁用该安装的登录自启。已核实属于其他 npm 安装且空闲的登录注册可以继续启用。目标安装的登录注册绑定旧构建，更新后可按原意重新启用。Linux 仅前台运行的实例如能核实进程已退出、从未有托管注册，可在没有用户服务管理器时更新。

在 Windows 上，更新器只读取 npm 的 `.cmd`、PowerShell 和 shell 入口文件，不执行它们。三者都须从自身所在目录相对定位本次安装的 `@devcodex/codex-bridge` CLI。入口格式无法识别、指向其他 prefix 或与暂存入口不一致时，更新会停止。请先核对命令所属的 npm 安装。

经核实的全局安装需要手工维护时，`update` 可为兼容的正式目标输出命令。命令使用 Node 和 npm 的绝对路径、实际 prefix 和精确版本。根据提示将命令复制到 POSIX shell 或 Windows PowerShell。维护前协调所有受影响账号，完成任务与审批，正常停止实例，并暂时禁用目标安装已启用的登录自启。维护期间避免其他操作同时修改该安装。完成后通过平时使用的 shim 核对版本，按原意恢复登录自启和运行状态。证据不足时会提示无法核实的条件。源码工作区通过 Git 更新。

更新器使用已校验的 npm 官方归档，暂存时禁用生命周期脚本。出现 `update-rolled-back` 表示旧版 CLI 和 shim 已复验。进程中断后保留报告的暂存路径和日志，直到验证恢复。出现 `update-recovery-required` 时保留报告的日志和备份，确认受影响实例全部停止，然后检查 `PREFIX/.codex-bridge-update/transaction.json`。按日志检查现有包或备份是否为原版本。必要时移开不完整的包，将备份恢复到 `packageRoot`。将暂存的 shim 移回日志记录的空缺位置，再通过该 prefix 的 CLI 检查 `--version`。旧包或 shim 无法恢复时，用日志记录的原稳定版本重新安装。

执行前用记录中的安装前缀和版本替换 `YOUR_PREFIX` 和 `PREVIOUS_VERSION`。

```sh
npm install --global --prefix "YOUR_PREFIX" --ignore-scripts --registry https://registry.npmjs.org/ @devcodex/codex-bridge@PREVIOUS_VERSION
```

核对 prefix、稳定版和 CLI 后移除升级日志，保留 Bridge 数据目录。

<a name="110-升级与回退"></a>

### 历史 1.1.0 升级与回退示例

以下示例只适用于标明的版本。其他版本请先看[支持矩阵](docs/support-matrix.zh-CN.md)和[当前升级步骤](#npm-upgrade)。

1. 记录当前可用安装版本、配置路径和设备身份，备份配置。停止前检查共用该 Bridge 的所有 Chat，确认没有在途 RPC 或待审批请求。结果未知的写入先按原生回执或历史核对。已启用自启时先取消登记，再用原有 `--config`（如适用）执行 `codex-bridge stop`；前台模式在原终端按 Ctrl+C。
2. 安装已经核验的目标版本包。历史 1.1.0 的 npm 命令为 `npm install -g @devcodex/codex-bridge@1.1.0`。继续使用原配置和已保存的 Tunnel 凭据。省略 `threadReleaseThreshold` 时默认在 32 个接入时给出释放建议，Bridge 不会自动修改配置文件。
3. 按原配置启动，用 `codex-bridge --version` 和 `codex-bridge status` 核对本机。通过 `codex_query` 调用 `bridge/status`，核对 `bridgeVersion`、包构建与清单 `sourceBase` 是否对应目标包、`deviceId` 是否一致、`epoch` 是否为新代次。刷新宿主工具清单，并为新 epoch 重新开卡。
4. 回退前做同样的核对并停止实例。从可信 registry 或已验证的旧包恢复 1.0.6，例如 `npm install -g @devcodex/codex-bridge@1.0.6`。恢复配置备份；若只新增了 `threadReleaseThreshold`，也可移除该字段，因为 1.0.6 会拒绝未知配置字段。保留 Task Registry、原生 Codex 历史、已保存的 Tunnel 凭据和用户数据。使用兼容配置启动并重复身份检查，继续使用原 Connector 和凭据。

<a name="npm-upgrade"></a>

### 升级或移除已安装的包

1.2.0 发布后，可通过 npm 从 1.1.2 升级。Windows 或 Ubuntu 回退时，按相同步骤停机和复核，将安装命令换成 `npm install -g @devcodex/codex-bridge@1.1.2` 并使用兼容配置。

记录当前版本，备份配置，核对各对话中的在途操作。以下默认后台实例命令请逐行执行，已启用自启时才关闭自启。停机失败或归属不明时，先查状态和日志，暂停更换或移除安装包。升级失败时核对实际版本，恢复已验证的旧包和兼容配置后再启动。

```powershell
codex-bridge autostart disable
codex-bridge stop
npm install -g @devcodex/codex-bridge@1.2.0
codex-bridge --version
codex-bridge start
codex-bridge doctor
```

启动后核对状态，复查宿主就绪和只读命令输出。使用独立配置文件时，仅实例命令附上原有 `--config` 路径，`--version` 不带路径。需要自启时，可再次运行 `codex-bridge autostart enable`。从源码版切换到 npm 安装版时，先在原仓库目录用 `npm run autostart -- disable` 和 `npm run stop`（使用原配置）取消自启并停止旧实例，再启动安装版。

卸载 npm 安装版：

```powershell
codex-bridge autostart disable
codex-bridge stop
npm uninstall -g @devcodex/codex-bridge
```

保留 Bridge 数据目录（Windows 为 `%LOCALAPPDATA%\CodexBridge`，Ubuntu 为 `~/.local/share/CodexBridge`），以及要继续使用的独立配置、项目或产物目录。Codex CLI、Codex 历史和私有 Connector 独立管理。详见 [Windows 升级与移除指南](docs/windows-workspace.md#升级和移除)。卸载失败时核对 npm 安装前缀与残留自启登记，保留数据目录。

## 支持范围与文档

- Windows 有历史私有 Connector 和原生证据。Ubuntu 以 22.04 和 24.04 LTS 为目标。支持矩阵区分自动化检查与实际部署验证。
- [Chrome DevTools MCP 接入与浏览器验证](#接入-chrome-devtools-mcp)。Windows MCP 已实测启动应用；完整桌面控制和真实浏览器登录后的任务续接尚未验证。
- 审批卡不能单独完成远程批准。进度计时和 Plan 行为可能随 ChatGPT 客户端及原生 Codex 版本而异。

[支持矩阵](docs/support-matrix.zh-CN.md) · [Windows 指南](docs/windows-workspace.md) · [架构与高级集成参考](docs/architecture.zh-CN.md#高级集成参考)

## 贡献与许可证

开发和测试见[贡献指南](https://github.com/devcodex-labs/codex-bridge/blob/main/CONTRIBUTING.md)，漏洞请按[安全策略](https://github.com/devcodex-labs/codex-bridge/blob/main/SECURITY.md)私下报告。Codex Bridge 源码采用 [MIT 许可证](LICENSE)。单独分发的 [Tunnel Runtime](https://github.com/openai/tunnel-client/releases/tag/v0.0.21)继续采用其 [Apache-2.0 许可证](https://www.apache.org/licenses/LICENSE-2.0)。
