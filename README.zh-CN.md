# Codex Bridge

[English](README.md) · [为什么使用 Bridge](#为什么选择-codex-bridge) · [开发示例](#example-from-design-to-review) · [更多场景](#use-cases) · [安装前确认](#环境要求) · [安装](#安装) · [获取 Tunnel ID 和密钥](#快速开始) · [首次只读任务](#first-task) · [支持矩阵](docs/support-matrix.zh-CN.md)

**让 ChatGPT 连接你自己的真实工作环境。**

Codex Bridge 是通过私有 MCP 连接 ChatGPT 与电脑或服务器上原生 Codex 的开源协作工具。你可以延续 ChatGPT 中已有的工作讨论，将确认的目标、要求、工作偏好和验收标准交给指定设备上的 Codex 执行，而不必重新解释工作背景。

Bridge 保留任务与设备、原生会话的关联，让你在原对话中跟进进度、续接任务、核对执行证据，并按需组织多设备与多会话协作。

充分复用自己的文件、工具、网络、浏览器与运行环境，适用于软件开发、服务器运维、新媒体、商业运营、企业办公、数据分析及个人工作自动化。接入前请核对[工作区与 Secure MCP Tunnel 权限](#环境要求)。

![ChatGPT 组织工作目标与任务，通过独立私有 MCP 连接和 Codex Bridge 管理原生 Codex 会话；任务执行、独立复审与验收的证据返回 ChatGPT，供核对与后续决策。](docs/assets/codex-bridge-development.zh-CN.svg)

**单台设备、单个会话即可使用。** 图中展示可选流程和角色；可按需扩展多设备与多会话。具体交互、进度和汇报能力取决于安装构建与客户端支持情况。

<a name="为什么选择-codex-bridge"></a>
<a name="适用场景与选择建议"></a>
<a name="已经有-codex为什么还要用-bridge"></a>

## 已经有 Codex，为什么还要用 Bridge？

我开发 Codex Bridge，是因为我习惯在 ChatGPT 里审查需求、做架构取舍，也在这里积累了项目决策和长期工程偏好。方案确定后，我希望直接让 Codex 在真实仓库中工作，而不必切换到另一个对话重新解释背景和约束。之后，我仍然可以按照最初确定的标准验收实际结果。

**项目上下文与长期记忆。** 在设置和上下文允许时，[ChatGPT 记忆](https://help.openai.com/en/articles/8590148-memory-in-chatgpt) 可以参考过往相关偏好，[Projects](https://help.openai.com/en/articles/10169521-projects-in-chatgpt) 可以利用项目内的资料和历史讨论，而[本地 Codex](https://learn.chatgpt.com/docs/customization/memories) 使用独立的记忆存储和控制机制。

Bridge 不直接读取或同步 ChatGPT 的记忆、聊天记录或附件。在项目上下文交接时，只传递 ChatGPT 明确整理进本次任务的相关背景、要求及适用偏好。当前明确要求优先于历史偏好。

**独立的模型与执行环境。** ChatGPT 和 Codex 可以在双方支持的情况下使用同一个模型，但可用上下文、工具与执行环境不同。两边的模型与推理设置可以分别选择。（[官方模型说明](https://learn.chatgpt.com/docs/whats-new/gpt-62-astra-sol) · [ChatGPT 与 Codex 的产品入口说明](https://learn.chatgpt.com/docs/whats-new/chat-and-work)）

### 与 Codex Cloud 有什么区别？

[Codex Cloud](https://learn.chatgpt.com/docs/cloud) 提供由 OpenAI 管理的云端开发环境，适合独立开发任务和无需本地设备持续在线的工作。

Codex Bridge 面向希望自主掌控执行环境、复用现有项目及基础设施，并在 ChatGPT 中组织实际工作的用户，软件开发是其中一个场景。协作指引从用户意图出发，仅在任务确有需要且用户已授权时使用原生 Codex 执行。

| 对比维度 | Codex Cloud | Codex Bridge |
| --- | --- | --- |
| 执行环境 | OpenAI 托管的云端虚拟机 | 用户自行管理的电脑或服务器 |
| 工作区与生命周期 | 新任务使用独立工作区，已保存的虚拟机状态存在恢复期限 | 使用指定设备上的现有工作区，其生命周期由用户管理 |
| 工具与计算资源 | 按云端环境配置依赖、工具、服务及计算资源 | 复用设备已有的开发工具、依赖、MCP、Skills 和硬件资源 |
| 网络与浏览器 | 受云端网络配置、浏览器能力及网站访问条件约束 | 使用设备已有的授权网络环境，以及已配置的专用或无头浏览器 |
| 开发与验收 | 在云端任务环境中开发和验证 | 在指定设备与目标运行环境中开发、审查、测试和验收 |
| 多会话与多设备 | 组织和续接独立的云端任务 | 在原有 ChatGPT 对话中按需组织不同设备上的原生 Codex 会话 |
| 运行条件 | 用户电脑离线后仍可继续执行 | 目标设备、原生 Codex、Bridge 及 Tunnel 连接需要保持可用 |

根据官方[云端环境说明](https://learn.chatgpt.com/docs/environments/cloud-environments)，Codex Cloud 支持保存和恢复任务状态，但不等同于永久保留同一个运行实例，浏览器及 Computer Use 的可用性也因任务而异。[ChatGPT 云端浏览器](https://learn.chatgpt.com/docs/browser) 使用独立的浏览器环境，不会自动继承本机登录会话，部分网站可能限制自动化访问。

Codex Bridge 允许你复用自己管理的执行环境，例如尚未提交的代码、正在运行的开发服务、企业内部测试环境以及设备端浏览器工具。实际执行能力仍取决于设备配置、访问权限、沙箱及相关工具支持情况。参见[浏览器支持范围](docs/support-matrix.zh-CN.md#browser)。

**如何选择？** 如果原生 Codex、Codex Cloud 或官方[远程连接](https://learn.chatgpt.com/docs/remote-connections)已经满足你的需求，直接使用官方能力即可。Bridge 尤其适合希望在 ChatGPT 中延续项目讨论和技术决策，并由指定设备上的原生 Codex 执行、审查与验证的用户。

<a name="示例从设计到审查"></a>
<a name="示例--对照原始需求验收一次改动"></a>
<a name="example-from-design-to-review"></a>

## 开发示例 · 增加 JSON 导出，同时保留原来的 CSV 行为

假设团队约定了三条规则：不指定格式时继续导出 CSV，明确指定 JSON 时返回 JSON，JSON 空结果返回 `[]`。测试人员发来一张空结果报错的截图。

**先查清现状**

> 把刚才的三条规则和截图中的报错整理成检查清单。让指定设备上的 Codex 只读查看指定仓库的实现和测试，逐条说明现有行为与预期的差异。先不改文件。

**确认范围后修改**

> 沿用原会话，只修复已确认的导出问题，补上对应的回归测试。运行相关测试，列出改动文件、测试命令、退出码和未覆盖项。提交前停下。

**独立审查同一份改动**

> 把同样的三条规则发给另一个 Codex 会话。先确认它能看到相同的代码和未提交改动，再只读检查实现与测试。特别核对原有 CSV 调用有没有受到影响。把审查意见和实际跑过的测试分开列出。

如果还要在另一台设备或其他运行环境验证，先确认验证会话能访问同一份改动，并核对提交和工作区差异。Bridge 不自动同步代码。只有在目标环境实际运行过的检查才算在该环境验证过。

<a name="use-cases"></a>

## 更多场景

| 场景 | 可以直接交给 ChatGPT 的任务 |
| --- | --- |
| 文件与文档 | 按刚确认的术语表，检查授权目录里的 Markdown 手册。列出冲突的文件、行号和建议改法，先不改原文。 |
| 数据与报表 | 用已确认的去重和排除规则核对本地订单明细与月报。按渠道返回差额，冲突记录单独计数，不返回个人信息。 |
| 网页验收 | 使用已配置 Chrome DevTools MCP 的测试环境，按验收清单检查游客下单流程。记录实际表现，提交订单前停下。 |
| 日志排查 | 只读分析服务器上指定时段的脱敏日志，列出超时最多的接口和次数，不重启服务。 |
| 服务器运维 | 检查服务器的 CPU、内存、磁盘和服务状态，分析异常并提出维护建议，暂不删除文件或重启服务。 |
| 新媒体与内容创作 | 整理本地文章、图片和视频素材，使用已有工具处理文件，生成内容清单及待发布草稿。 |
| 商业运营与电商 | 核对授权目录中的商品资料、销售及运营数据，生成差异报告和处理建议。 |
| 企业办公与个人工作 | 批量整理文件和表格、转换文档格式、汇总工作资料，并生成报告。 |
| 内网与业务自动化 | 使用设备上已配置的浏览器工具访问授权的内部业务系统，查询数据并生成报表，修改正式业务数据前停下。 |

这些任务由设备端 Codex 使用可用工具和权限执行。

<a name="与其他-codex-使用方式的区别"></a>
<a name="工作流程"></a>

## 资料和执行记录在哪里？

| 位置 | 可以利用的内容 | 如何保持一致 |
| --- | --- | --- |
| ChatGPT | 项目文件、截图、历史讨论、记忆和偏好 | 确认当前能访问哪些原始材料。由 ChatGPT 提取相关信息，写进每个会话的任务说明。 |
| Codex Bridge | 设备、工作目录、任务与会话的关联、进度、执行回执和可选的交接摘要 | 按原设备和会话查回记录。新会话需要单独收到要求和验收标准。 |
| 设备端 Codex | 原生会话、仓库、依赖、工具和命令输出 | 对照实际改动和测试结果，列出仍缺少的证据。 |

私有 MCP 连接传递已授权的任务文本和执行结果，不会自动转移原始资料（参见[项目上下文与长期记忆](#为什么选择-codex-bridge)）。Codex 需要原文件时，请提供设备上可访问的授权路径。只有文件名或旧摘要时，请先补齐原始资料。

<a name="使用前确认"></a>
<a name="环境要求"></a>

## 安装前确认

- **账号权限**　你需要有权使用 OpenAI Platform 的 Secure MCP Tunnel，并能在目标 ChatGPT 工作区添加和使用私有自定义 MCP 服务器。这两处权限分别管理。ChatGPT、Codex 和上游服务各有使用条件和费用。
- **设备环境**　准备 Node.js、npm 和已登录的原生 Codex CLI（`codex login`）。Windows 还需要 PowerShell，从源码运行需要 Git。Ubuntu 和 WSL 可在交互配置时选择安装 Codex CLI。请先核对[最低要求及发行包差异](docs/support-matrix.zh-CN.md#stable)。
- **访问范围**　供单个可信用户使用。共用连接的对话可以访问同一实例。任务和返回的代码、日志等内容可能离开设备，请限制目录并移除敏感数据。执行时设备须联网，Bridge 和 Tunnel Runtime 须保持运行。

[Windows 指南](docs/windows-workspace.md) · [Ubuntu 指南](docs/ubuntu-workspace.md) · [macOS 源码预览](docs/macos-workspace.md)

## 安装

选择一种安装方式，后续启停和检查沿用同一个入口。

**使用发行版**　在 PowerShell 或 Ubuntu 终端安装 [npm 包](https://www.npmjs.com/package/@devcodex/codex-bridge)。

```powershell
npm install -g @devcodex/codex-bridge
codex-bridge --version
```

**从源码运行**　在仓库根目录安装依赖。先完成下方快速开始的前四步，再执行启动命令。后续沿用同一仓库的 [npm 脚本](#commands)。

```sh
npm ci
npm run start
```

缓存缺失时，启动器会下载并校验 OpenAI Tunnel Runtime。每台设备使用独立的 Tunnel 和私有插件，同一条 Tunnel 只运行一个 Runtime。

## 快速开始

首次连接先跳过 `config edit`。部分发行包会在配置文件缺失时立即写入完全访问模板。已有配置请先确认只读权限。

1. **核对权限。** 创建或编辑 Tunnel 需要 **Tunnels Read + Manage**。运行 Runtime 或在 ChatGPT 中选择 Tunnel 需要 **Tunnels Read + Use**。缺少权限时，请联系 Platform 组织所有者或权限管理员。
2. **获取 Tunnel ID。** 在 [Platform Tunnels](https://platform.openai.com/settings/organization/tunnels) 创建或复用已授权的 Tunnel，核对所属组织与关联的 ChatGPT 工作区，复制 `tunnel_id`。
3. **获取受限 Runtime API Key。** 在同一组织的 [API keys](https://platform.openai.com/settings/organization/api-keys) 创建 **Restricted** 密钥，只勾选 **Tunnels Read + Use**。密钥所属主体也需要该 Tunnel 的相应权限。不要使用 Admin API Key、**Manage** 或 **All**。这个 `CONTROL_PLANE_API_KEY` 只在本机交互提示中输入。Bridge 会自动生成独立的 `CODEX_BRIDGE_TOKEN`。已保存的密钥由 Windows DPAPI 或 Ubuntu 私有文件权限保护。两者都不要放进对话、插件表单、命令行、截图或日志。
4. **启动前核对配置。** 若默认 `config.json` 已存在，核对它的沙箱和 `allowedRoots`。Windows 数据目录为 `%LOCALAPPDATA%\CodexBridge`，Ubuntu 为 `~/.local/share/CodexBridge`。默认文件不存在且未传入 `--config` 时，Bridge 使用内建 `read-only` 策略和数据目录下的 `workspace/`。
5. **在本机启动。** 执行 `codex-bridge start`。没有已保存的凭据时，确认使用独立 Tunnel，或确认同一 Tunnel 的其他 Runtime 均已停止。核实后在该提示下输入小写 `yes`，再输入 Tunnel ID 和用 `*` 遮罩显示的 Runtime Key。Bridge 验证 Tunnel、清理临时验证资源，保存凭据后继续启动。`codex-bridge configure` 可显式设置或更换已停止实例的凭据，之后同样会启动。用 `codex-bridge status` 和 `codex-bridge doctor` 检查本机状态。

源码用户在第 5 步执行 `npm run start`，用 `npm run status` 和 `npm run doctor` 检查。macOS 预览的路径及启动方式见[专用指南](docs/macos-workspace.md)。

### 在 ChatGPT 中连接 Codex Bridge

在 ChatGPT 网页版切换到目标工作区，打开 [Plugins](https://chatgpt.com/plugins)。以下步骤对应 Plugins 界面。若显示 **Apps** 或操作入口不同，请查阅该工作区适用的帮助说明。

1. Bridge 运行后，选择 **+** → **Add custom MCP server**。名称示例为 **Codex Bridge (private)**，描述示例为「在已授权的项目目录使用本机 Codex」。
2. 将 **Connection** 设为 **Tunnel**。选择已获授权的 Secure MCP Tunnel，或在 Tunnel 字段填入实际 `tunnel_id`（`tunnel_<your-id>` 是占位符）。认证选 **No authentication**。Runtime 为工具发现和调用附加 `X-Codex-Bridge-Token`，本机 Bridge 会校验。
3. 阅读并接受风险提示后，选择 **Create as a plugin**。检查工具，并按工作区要求启用插件。打开新对话，选用该插件，或在支持时通过 `@` 提及它。请 ChatGPT 使用该插件实际发现的状态工具调用 `{"method":"bridge/status"}`。工具列表提供 `codex_runtime_query` 时使用它。预期返回 `ready: true`。本机 `codex-bridge doctor` 通过不能验证 ChatGPT 连接。

在 ChatGPT 的 Tunnel 字段只填 Tunnel ID。保持本机 Bridge 回环监听，无需开放公网端口或填写 localhost 地址。

<a name="first-task"></a>
<a name="在-chatgpt-中使用"></a>

### 首次只读任务

连接就绪后，把这段话发给 ChatGPT。

> 先用发现的状态工具确认目标设备的 `bridge/status` 返回 `ready: true`。确认允许使用发现的轮次启动工具后（若列表提供 `codex_turn_start` 就使用它），在只读工作区按目标系统只运行一条命令。Windows 用 `Write-Output 'BRIDGE-HELLO'`，Ubuntu 用 `printf '%s\n' BRIDGE-HELLO`。核对同一轮的实际输出 `BRIDGE-HELLO`、命令退出码 0 和原生终态 `completed`。如果证据不全，只查询原轮次和待处理请求，不要重复派发。

<a name="可以做什么"></a>

## 在 ChatGPT 中跟进工作

说明设备、项目目录、允许的操作和停止点。可以只做一次静态检查，也可以指定 Plan 模式、会话分工、复审轮次、设备端模型和推理强度。模型和推理选项以设备上的 Codex 为准。

| 你想做什么 | 可以这样说 |
| --- | --- |
| 先规划 | “先用 Plan 模式列迁移方案。遇到取舍先问我，确认前不改文件。” |
| 跟进长任务 | “启动后简报，完成后汇报。现在只读查看原任务的进度和待处理请求，不要重复派发。” |
| 核对改动 | “按文件检查 git diff、暂存区和新增文件，列出测试命令、退出码和未覆盖的场景。” |
| 换对话继续 | “列出原设备上 demo 项目未完成的任务。等我选定后，查回原会话和执行结果，修改前停下。” |

在支持的安装和客户端中，可以保存任务交接摘要，查看步骤与进度。符合条件的进度卡在核实任务结束后可以请求一次只读汇报，消息送达取决于客户端。汇报不会启动下一轮任务。[支持矩阵](docs/support-matrix.zh-CN.md#candidate)

- **进度与结果**　支持的客户端在卡片可见时进行只读检查，核实终态后停止。当前源码候选每 30 秒安排一次常规读取。关闭卡片不会取消任务。没有步骤清单时看已核实的活动。`completed` 只表示本轮结束，命令仍可能失败。卡片不含完整补丁。
- **问答与审批**　可以回答原生提问、补充说明或请求中断。需要本人批准时，按本机窗口或前台终端提示确认。点击卡片后以原生回执为准。
- **恢复**　失败、中断或结果不明时，先在原设备查回执、文件变化和待处理请求，避免重复执行。
- **管理会话**　达到释放建议阈值后可预览并释放空闲会话，保留历史和文件。共用连接的其他对话也会受影响。[会话释放](docs/architecture.zh-CN.md#释放和恢复-thread)

### 使用多台设备

给各设备的私有插件起易辨认的名字，例如 **Windows Bridge** 和 **Ubuntu Bridge**。在能调用这两个插件的对话中，按[开发示例](#example-from-design-to-review)核对两边是否有同一份改动。会话保留在原设备上。原任务需等原设备上线后续接。[多设备派发](docs/architecture.zh-CN.md#多设备派发)

<a name="接入-chrome-devtools-mcp"></a>

### 可选的浏览器任务

在设备的 Codex 环境配置 Chrome DevTools MCP 后，可选择可见的专用 Chrome 或隔离的无头浏览器。请用实际页面结果确认操作成功。页面接管、本人登录交接和手机接管延期。[浏览器配置与支持范围](docs/support-matrix.zh-CN.md#browser)

<a name="配置自己的项目"></a>

## 配置项目和权限

启动目录不会自动成为项目目录。首次只读检查通过后，再为实际项目配置 `allowedRoots`。先备份已有文件。若要创建配置，请先在选定位置新建只包含 `{}` 的 `config.json`，再运行 `codex-bridge config edit`。不要覆盖已有文件。直接复制[高级示例](config.example.json)会启用 `danger-full-access` 和自动审查。

例如，只允许选择一个已有项目及其子目录。Ubuntu 用户把路径换成项目的绝对路径。

```json
{
  "allowedRoots": ["D:/Work/demo"],
  "sandbox": "read-only"
}
```

`allowedRoots` 限定可选工作目录。文件与网络权限由原生沙箱和操作系统执行。需要修改项目时，按需改为 `workspace-write`。保存后核对文件，确认在途任务和审批已处理，再重启原实例。配置不会自动重载。

<a name="commands"></a>
<a name="停止升级或卸载"></a>

## 常用命令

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

独立配置文件要始终使用同一路径，例如 `codex-bridge status --config "./bridge-config.json"` 或 `npm run status -- --config "./bridge-config.json"`。切换路径前先用原配置停止旧实例。源码重启使用本地文件，不会拉取远端提交。

后台运行及可选自启条件见各平台指南。使用 `codex-bridge start --foreground` 时保持终端打开，在原终端按 Ctrl+C 停止。后台实例停止或重启前先核对用户、安装来源、配置路径及待处理任务。

## 常见问题

**必须使用多台设备或多个会话吗？** 不需要。一台设备、一个会话便可执行任务。只有需要独立审查、不同执行环境或独立任务分工时，才按需增加会话或设备。

**生成的文件或报告在哪里？** Codex 将文件保存在任务指定且允许写入的设备端路径。请让它返回实际路径、摘要和相关证据。Bridge 不会自动把原文件传到 ChatGPT 或其他设备。

**ChatGPT 找不到 Tunnel，或者 Runtime 返回 HTTP 403？** 核对组织、工作区关联、用户和密钥主体的权限。检查网络是否允许出站访问 `api.openai.com:443`，再检查本机状态、日志及诊断结果。

**能查状态，为什么启动不了任务？** 核对工作区是否允许调用目标插件实际发现的轮次启动工具（列表提供 `codex_turn_start` 时使用它）。本机诊断、连接就绪和实际派发分别验证。不要通过扩大本机权限来解决插件授权问题。

[完整连接与排错指南](docs/windows-workspace.md#首次连接) · [OpenAI 自定义 MCP 帮助](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

<a name="candidate-update"></a>
<a name="npm-upgrade"></a>
<a name="110-升级与回退"></a>
<a name="120-的-cli-更新"></a>
<a name="历史-110-升级与回退示例"></a>
<a name="升级或移除已安装的包"></a>

### 如何升级、回退或卸载？

先记录安装来源和配置，核对任务及审批。换包前用原启动器和原配置核实并停止旧实例，无法确认已停止时暂停升级。支持自更新的全局安装可先用 `codex-bridge update --check` 查询。源码用户通过 Git 更新。保留数据目录，回退时使用兼容配置。重新启动后核对运行构建，用插件当前发现的状态工具核实 `ready: true`，再做[首次只读任务](#first-task)。

[CLI 更新与恢复](docs/support-matrix.zh-CN.md#candidate-update) · [npm 升级与卸载](docs/support-matrix.zh-CN.md#npm-upgrade) · [历史回退示例](docs/support-matrix.zh-CN.md#rollback)

<a name="支持范围与文档"></a>

## 更多文档

[支持矩阵](docs/support-matrix.zh-CN.md) · [架构与高级集成](docs/architecture.zh-CN.md) · [变更记录](CHANGELOG.md) · [GitHub Releases](https://github.com/devcodex-labs/codex-bridge/releases)

## 贡献与许可证

开发和测试见[贡献指南](https://github.com/devcodex-labs/codex-bridge/blob/main/CONTRIBUTING.md)，漏洞请按[安全策略](https://github.com/devcodex-labs/codex-bridge/blob/main/SECURITY.md)私下报告。Codex Bridge 源码采用 [MIT 许可证](LICENSE)。单独分发的 [Tunnel Runtime](https://github.com/openai/tunnel-client)继续采用其 [Apache 许可证](https://www.apache.org/licenses/)。
