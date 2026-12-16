# Codex Bridge

[English](README.md) · [安装](#安装) · [获取 Tunnel ID 和密钥](#快速开始) · [首次只读任务](#first-task) · [支持矩阵](docs/support-matrix.zh-CN.md)

**沿用 ChatGPT 里的项目资料和决定，让你设备上的 Codex 接着做。**

Codex Bridge 是连接 ChatGPT 与设备端 Codex 的开源 AI 任务协作工具。

需求文档、问题截图和设计讨论都在 ChatGPT 里，代码和测试环境在你的电脑或服务器上。让 ChatGPT 结合当前可访问的文件、历史对话和记忆，整理出这次要做的事、不能改的部分和验收标准，交给指定设备上的 Codex。

你可以在对话中跟进进度、回答问题或补充要求。改完后，让另一个 Codex 会话独立复核，或直接请 ChatGPT 对照原始需求检查实际差异和测试结果。需要整改时，再沿用原会话继续。

<a name="为什么选择-codex-bridge"></a>
<a name="适用场景与选择建议"></a>

## 已经有 Codex，为什么还要用 Bridge？

1. **沿用讨论过的决定。** 让 ChatGPT 从当前能访问的最新资料中提取适用的要求和例外，把同一版要求交给开发和复审会话。
2. **在真实环境里验证。** 选择存放仓库、依赖和工具的设备，让 Codex 按授权范围查代码、改文件或运行测试。也可以只做检查。
3. **让结果回到原问题。** 对照需求逐项说明哪些已实现、哪些测试失败、哪些还缺证据。需要整改时，沿用原会话处理。

<a name="示例从设计到审查"></a>

## 示例 · 对照原始需求验收一次改动

假设需求文档最初要求导出 CSV，随后产品讨论决定增加 JSON，同时保留 CSV 默认行为。测试同事又上传了一张空结果报错的截图。

> 请结合最新需求文档、截图和上次确认的兼容性决定，列出验收条件。让 Windows 设备上的 Codex 只读检查仓库中的当前实现，分别核实默认导出、显式 JSON 和空结果。先告诉我差异，暂时不要改文件。

确认范围后可以继续。

> 沿用原会话补上空结果处理，运行相关测试。让另一个会话按刚才的三条标准独立复核同一份改动。把实际结果和未验证项列给我，提交前停下。

<a name="与其他-codex-使用方式的区别"></a>
<a name="工作流程"></a>

## 资料和执行记录在哪里？

| 位置 | 可以利用的内容 | 如何保持一致 |
| --- | --- | --- |
| ChatGPT | 项目文件、截图、历史讨论、记忆和偏好 | 确认当前能访问哪些原始材料。由 ChatGPT 提取相关信息，写进每个会话的任务说明。 |
| Codex Bridge | 设备、工作目录、任务与会话的关联、进度、执行回执和可选的交接摘要 | 按原设备和会话查回记录。新会话需要单独收到要求和验收标准。 |
| 设备端 Codex | 原生会话、仓库、依赖、工具和命令输出 | 对照实际改动和测试结果，列出仍缺少的证据。 |

Bridge 通过私有 MCP 连接传递你授权的任务文本和执行结果，不会自行读取 ChatGPT 记忆、同步历史对话或复制附件。Codex 需要原文件时，请提供设备上可访问的授权路径。只有文件名或旧摘要时，请先补齐原始资料。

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
3. 阅读并接受风险提示后，选择 **Create as a plugin**。检查工具，并按工作区要求启用插件。打开新对话，选用该插件，或在支持时通过 `@` 提及它。请 ChatGPT 用 `codex_query` 调用 `{"method":"bridge/status"}`，预期返回 `ready: true`。本机 `codex-bridge doctor` 通过不能验证 ChatGPT 连接。

在 ChatGPT 的 Tunnel 字段只填 Tunnel ID。保持本机 Bridge 回环监听，无需开放公网端口或填写 localhost 地址。

<a name="first-task"></a>
<a name="在-chatgpt-中使用"></a>

### 首次只读任务

连接就绪后，把这段话发给 ChatGPT。

> 先用 `codex_query` 确认目标设备的 `bridge/status` 返回 `ready: true`。确认允许使用 `codex_call` 后，在只读工作区按目标系统只运行一条命令。Windows 用 `Write-Output 'BRIDGE-HELLO'`，Ubuntu 用 `printf '%s\n' BRIDGE-HELLO`。核对同一轮的实际输出 `BRIDGE-HELLO`、命令退出码 0 和原生终态 `completed`。如果证据不全，只查询原轮次和待处理请求，不要重复派发。

<a name="可以做什么"></a>

## 在 ChatGPT 中跟进工作

说明设备、项目目录、允许的操作和停止点。可以只做一次静态检查，也可以指定 Plan 模式、会话分工、复审轮次、设备端模型和推理强度。模型和推理选项以设备上的 Codex 为准。

| 你想做什么 | 可以这样说 |
| --- | --- |
| 先规划 | “先用 Plan 模式列迁移方案。遇到取舍先问我，确认前不改文件。” |
| 跟进长任务 | “启动后简报，完成后汇报。现在只读查看原任务的进度和待处理请求，不要重复派发。” |
| 核对改动 | “按文件检查 git diff、暂存区和新增文件，列出测试命令、退出码和未覆盖的场景。” |
| 换对话继续 | “列出原设备上 demo 项目未完成的任务。等我选定后，查回原会话和执行结果，修改前停下。” |

任务交接、宿主上报的整体进度和自动只读汇报属于源码候选能力。请核对已安装的构建和客户端支持范围。[支持矩阵](docs/support-matrix.zh-CN.md#candidate)

- **进度与结果**　支持的客户端在卡片可见时每 60 秒只读检查一次，核实终态后停止。关闭卡片不会取消任务。没有步骤清单时看已核实的活动。`completed` 只表示本轮结束，命令仍可能失败。卡片不含完整补丁。
- **问答与审批**　可以回答原生提问、补充说明或请求中断。需要本人批准时，按本机窗口或前台终端提示确认。点击卡片后以原生回执为准。
- **恢复**　失败、中断或结果不明时，先在原设备查回执、文件变化和待处理请求，避免重复执行。
- **管理会话**　达到释放建议阈值后可预览并释放空闲会话，保留历史和文件。共用连接的其他对话也会受影响。[会话释放](docs/architecture.zh-CN.md#释放和恢复-thread)

### 使用多台设备

给各设备的私有插件起易辨认的名字，例如 **Windows Bridge** 和 **Ubuntu Bridge**。在能调用这两个插件的对话中，可以请 Ubuntu 上的 Codex 实施，再由 Windows 上的独立会话验证。先核对两边的代码和未提交改动。Bridge 不同步工作区，也不跨设备迁移会话。原任务需等原设备上线后续接。[多设备派发](docs/architecture.zh-CN.md#多设备派发)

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

**ChatGPT 找不到 Tunnel，或者 Runtime 返回 HTTP 403？** 核对组织、工作区关联、用户和密钥主体的权限。检查网络是否允许出站访问 `api.openai.com:443`，再检查本机状态、日志及诊断结果。

**能查状态，为什么启动不了任务？** 核对目标插件是否提供 `codex_call`，以及工作区是否允许调用。本机诊断、连接就绪和实际派发分别验证。不要通过扩大本机权限来解决插件授权问题。

[完整连接与排错指南](docs/windows-workspace.md#首次连接) · [OpenAI 自定义 MCP 帮助](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

<a name="candidate-update"></a>
<a name="npm-upgrade"></a>
<a name="110-升级与回退"></a>
<a name="120-的-cli-更新"></a>
<a name="历史-110-升级与回退示例"></a>
<a name="升级或移除已安装的包"></a>

### 如何升级、回退或卸载？

先记录安装来源和配置，核对任务及审批，按原入口停止实例。支持自更新的全局安装可先用 `codex-bridge update --check` 查询。源码用户通过 Git 更新。保留数据目录，回退时使用兼容配置。重新启动后核对运行构建，再做[首次只读任务](#first-task)。

[CLI 更新与恢复](docs/support-matrix.zh-CN.md#candidate-update) · [npm 升级与卸载](docs/support-matrix.zh-CN.md#npm-upgrade) · [历史回退示例](docs/support-matrix.zh-CN.md#rollback)

<a name="支持范围与文档"></a>

## 更多文档

[支持矩阵](docs/support-matrix.zh-CN.md) · [架构与高级集成](docs/architecture.zh-CN.md) · [变更记录](CHANGELOG.md) · [GitHub Releases](https://github.com/devcodex-labs/codex-bridge/releases)

## 贡献与许可证

开发和测试见[贡献指南](https://github.com/devcodex-labs/codex-bridge/blob/main/CONTRIBUTING.md)，漏洞请按[安全策略](https://github.com/devcodex-labs/codex-bridge/blob/main/SECURITY.md)私下报告。Codex Bridge 源码采用 [MIT 许可证](LICENSE)。单独分发的 [Tunnel Runtime](https://github.com/openai/tunnel-client)继续采用其 [Apache 许可证](https://www.apache.org/licenses/)。
