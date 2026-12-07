# Codex Bridge

[English](README.md) · [Windows 指南](docs/windows-workspace.md) · [支持矩阵](docs/support-matrix.zh-CN.md)

Codex Bridge 是通用 AI 助手与本机 Codex 之间的开发协作桥梁。你可以在 ChatGPT 中讨论需求、推敲方案并作出决定，再让本机 Codex 到已授权的仓库里执行。命令输出、测试结果和任务状态会回到同一对话，供你审查和决定下一步。

如果一项开发工作需要反复讨论、实现和验证，你无需在不同窗口之间来回复制提示和结果。可以沿用原生 Codex 会话追问进展、补做测试，也可以另开会话独立审查。目前实际验证的宿主是 ChatGPT。在哪里做规划、实现和审查，由你根据任务选择。

## 可以做什么

- **在现有仓库中工作。** 让本机 Codex 在原生权限范围内查看代码、实现变更和运行测试，并在证据可用时回读真实任务状态、命令输出和测试结果。
- **跟进和续接原生任务。** 新建或续接 Codex 会话和任务轮次，选择本机 Codex 支持的模型、推理强度和协作模式，并在 ChatGPT 中回答受支持的原生 Plan 提问。进度卡片可以刷新任务状态，在原生耗时可用时显示耗时。刷新行为取决于宿主和客户端。
- **分开实现和审查。** 可以请宿主分别使用不同的 Codex 会话做开发和独立验证。如何分工由宿主或用户决定，Bridge 负责转发作用域内的请求和结果。
- **在 Windows 后台运行。** 托管启动器提供状态查询、日志和可选的登录后自启。受支持的原生审批请求会转发，需要人工确认时仍须在本机独立确认。

## 与其他 Codex 使用方式的区别

| 如果你使用… | Bridge 适合的场景 |
| --- | --- |
| Codex CLI、App 或 IDE 集成 | 这些是直接使用 Codex 的界面。Bridge 适合在 ChatGPT 中继续当前对话，同时调用本机 Codex。 |
| Codex 原生远程访问或云端执行 | 原生远程访问用于跨设备使用 Codex，云端执行在托管环境中运行任务。Bridge 通过已授权的私有连接，把 ChatGPT 中的任务交给你自己电脑上的 Codex App Server。 |
| SSH 或远程桌面 | 它们提供通用的终端或桌面访问。Bridge 提供作用域内的 Codex 任务、会话和执行证据。 |
| 文件或命令类 MCP 服务 | 这类服务提供具体的文件或命令工具。Bridge 对接 Codex 原生会话、任务轮次、请求和状态。 |
| Codex MCP、SDK 或 App Server | 它们是构建客户端与自动化的原生接口。Bridge 使用 App Server，把私有 MCP 宿主接到本机 Codex。 |

## 工作流程

你负责作决定，ChatGPT 可以协助规划和审查，本机 Codex 在仓库中执行。看完结果后，可以在同一对话中要求补充证据或调整方向。

```mermaid
flowchart TD
    User["用户：提出需求并作出决定"] --> Host["ChatGPT：讨论、规划和派发"]
    Host --> Bridge["Bridge：转发作用域内的请求和结果"]
    Bridge --> Codex["本机 Codex：在仓库中执行和测试"]
    Codex -->|输出、状态和测试证据| Bridge
    Bridge --> Review["ChatGPT：审查结果或发起独立验证"]
    Review --> User
    Review -->|可选：用另一 Codex 会话验证| Bridge
```

连接面向单一可信操作者。私有 Connector 在 ChatGPT 工作区内授权，官方 Tunnel Runtime 连接本机 Bridge MCP 端点，Bridge 通过 stdio 与 Codex App Server 通信。执行权限和审批由原生 Codex 与操作系统控制。

```mermaid
flowchart TD
    subgraph Hosted["已授权的 ChatGPT 工作区与 OpenAI 服务"]
        Chat["ChatGPT 与私有 MCP Connector"] <--> Tunnel["OpenAI Secure MCP Tunnel"]
    end
    subgraph Local["本机及当前用户权限范围"]
        Runtime["官方 Tunnel Runtime"] <-->|回环 MCP| MCP["Bridge MCP 端点"]
        MCP <-->|stdio 上的 JSON-RPC| App["Codex App Server"]
        App <--> Tools["Codex 原生工具与本机工作区"]
    end
    Tunnel <-->|已授权的 Tunnel 连接| Runtime
```

Bridge 不实现 Agent Loop、执行引擎、远程桌面或独立文件系统沙箱。`allowedRoots` 校验请求的工作目录，Codex 能做什么由原生沙箱和审批决定。连接需要符合条件的 ChatGPT 工作区与 Platform 组织、使用私有自定义 MCP 插件的权限，以及已获授权的 Secure MCP Tunnel。参见[首次连接指南](docs/windows-workspace.md#首次连接)。

## 环境要求

- 核心需要 Node.js 22.13 或以上及 npm。Windows 启动器使用 PowerShell 7.2 或以上，已在 Windows 11 上测试。
- 已安装并登录本机 Codex CLI。
- 连接 ChatGPT 需要已获授权的 Secure MCP Tunnel，并有权在目标工作区添加和使用私有自定义 MCP 服务器。

## 安装

Windows 用户可以通过 [npm](https://www.npmjs.com/package/@devcodex/codex-bridge) 全局安装 Codex Bridge。安装后的 CLI 命令为 `codex-bridge`。

```powershell
npm install -g @devcodex/codex-bridge
codex-bridge --version
```

首次使用请按下方快速开始完成配置。该实例已有保存的 Tunnel 凭据时，可直接运行 `codex-bridge start`。

Windows 启动器会在缓存缺失时下载固定版本的 Tunnel Runtime。连接已获授权的上游服务需要联网。Linux 等非 Windows 平台请[从源码运行核心](docs/architecture.zh-CN.md#在非-windows-平台从源码运行核心)。安装版 CLI 的 `start` 和生命周期命令目前需要 Windows。

## 快速开始

以下步骤使用 Windows 启动器。

1. **启动前核对配置。** 未传入 `--config` 时，若 `%LOCALAPPDATA%\CodexBridge\config.json` 存在，Bridge 会读取它。使用前先核对其沙箱和 `allowedRoots`。文件不存在且未传入 `--config` 时，才使用内建 `read-only` 沙箱和 `%LOCALAPPDATA%\CodexBridge\workspace`。
2. **配置并启动。** 首次使用时，在本机 PowerShell 运行 `codex-bridge configure`，输入按[首次连接指南](docs/windows-workspace.md#首次连接)获取的 Tunnel ID 和 Runtime API Key。启动器确认凭据已保存后，分别在两个前台控制台按 Ctrl+C 停止 Tunnel 和 Bridge。再运行 `codex-bridge start`，以后台托管方式启动。该实例已有保存的凭据时，可跳过 `configure`。使用独立配置文件时，每条命令均传入相同的 `--config` 路径。
3. **检查并连接。** 运行 `codex-bridge status` 和 `codex-bridge doctor` 检查本机服务及 Tunnel 连接。在 ChatGPT 中添加或选择私有插件，请它用 `codex_query` 调用 `bridge/status`，确认返回 `ready: true`。这是验证 ChatGPT 能否访问本机 Bridge 的实际检查；本机就绪并不代表 ChatGPT 已连接成功。
4. **试运行第一个任务。** 从配置的 `allowedRoots` 中选一个路径。使用内置默认配置时，选 `%LOCALAPPDATA%\CodexBridge\workspace`。请 ChatGPT「用本机 Codex 在 `<已授权路径>` 中运行 `Write-Output 'BRIDGE-HELLO'`，并报告任务是否完成」。

## 在 ChatGPT 中使用

- **审查改动：**「查看我项目中未提交的差异，指出正确性风险并建议测试。保持文件不变。」
- **开发和测试：**「修复已授权项目中失败的测试，运行相关测试套件并总结结果。」此操作需要可写沙箱。
- **跟进已有任务：**「检查现有任务的进展和耗时，继续使用同一个 Codex 会话。」运行中可刷新进度卡；原生耗时可用时会显示。
- **先规划再修改：**「用 Plan 模式提出迁移方案，继续前问我保留哪种兼容路径。」如果原生 Codex 提问，可在 ChatGPT 中选择或填写答案。

你可以指定本机 Codex 支持的原生模型和推理强度。从审批卡发起确认后，托管模式会在本机 Windows 桌面打开确认窗口。核对操作、键入窗口提示的确认指令，再点击 **Allow**。关闭、取消或超时均不会批准。前台模式继续使用本机控制台。若已配置原生自动审查，符合条件的请求可能由 Codex 自动处理。

## 配置自己的项目

以下步骤使用 Windows 编辑器和启动器。非 Windows 平台请参考[源码手动配置](docs/architecture.zh-CN.md#在非-windows-平台从源码运行核心)。

未显式指定配置时，若文件存在，Bridge 会读取 `%LOCALAPPDATA%\CodexBridge\config.json`。可用编辑器打开它。

```powershell
codex-bridge config edit
```

该命令用记事本打开配置，保留已有文件。缺少文件时会创建高级模板，采用 `danger-full-access`、`on-request`、`auto_review` 和 `high`。**启动前请核对并调整。** 高级模板见 [config.example.json](config.example.json)。

- 将 `allowedRoots` 设为已存在的绝对项目目录。Bridge 校验精确的规范工作目录。文件和网络权限由原生沙箱决定。
- 仅检查代码时用 `read-only`。按原生工作区规则修改时用 `workspace-write`。只有明确需要授予当前 Windows 用户的文件和网络访问能力时才用 `danger-full-access`。
- 新会话默认使用 `high` 推理强度。仅在原生 Codex 支持时显式设为 `xhigh`。

编辑或切换正在使用的配置之前，先完成或核对进行中的任务及待处理审批，再按原配置停止旧实例。配置不会热加载，更改配置文件路径或端口会选中另一个实例。

使用独立配置文件时，全程使用同一个 `--config` 路径。相对路径从调用目录解析。先打开并核对所选文件。

```powershell
codex-bridge config edit --config .\bridge-config.json
```

核对并保存配置后再启动。在另一个 PowerShell 中从同一目录运行 doctor。

```powershell
codex-bridge start --config .\bridge-config.json
codex-bridge doctor --config .\bridge-config.json
```

若此实例尚未保存凭据，先使用同一个 `--config` 运行 `codex-bridge configure`。再使用同一个 `--config` 运行 doctor，核对 `Sandbox`。从配置的 `allowedRoots` 中选择项目路径。

如需更换已保存的 Tunnel 凭据，运行 `codex-bridge configure`。显式指定配置时沿用同一个 `--config` 路径。配置凭据过程可能启动 Bridge 和 Tunnel。详见 [Windows 配置](docs/windows-workspace.md#选择工作目录)。

例如，使用独立配置文件更换凭据：

```powershell
codex-bridge configure --config .\bridge-config.json
```

## 停止、升级或卸载

以下生命周期命令适用于 Windows 启动器。本机就绪与 OpenAI Tunnel 轮询状态分别显示。若登录时暂时无法连接所需的 OpenAI 服务，请检查网络，并通过 `codex-bridge status` 或 `doctor` 查看已验证状态。Runtime 报告临时轮询失败时会自行重试。若服务拒绝轮询，请核对 Tunnel 访问权限，需要更新配置或凭据时运行 `configure`。

用 `codex-bridge status` 检查本机就绪状态，用 `codex-bridge logs` 查看近期启停事件。在同一 Windows 登录会话中，使用相同的 `--config` 运行 `codex-bridge stop` 或 `codex-bridge restart`。这两个命令会结束托管的 Bridge、Tunnel 及其子进程，请先完成或核对进行中的任务和审批。

使用 `codex-bridge start --foreground` 做交互排查。前台或 configure 模式下，分别在启动器和 Bridge 控制台按 **Ctrl+C** 停止。生命周期命令管理由普通 `start` 创建的实例。

可选：运行 `codex-bridge autostart enable`，让该实例在你登录 Windows 时启动。默认关闭，需先在本机用 `configure` 保存凭据。用 `codex-bridge autostart status` 检查状态，用 `codex-bridge autostart disable` 取消注册。各命令均使用同一个 `--config`。详见 [Windows 登录自启](docs/windows-workspace.md#windows-登录自启)。

搬移、升级或卸载前，请先完成进行中的任务，取消已启用的自启并停止托管实例。使用默认配置的 npm 安装版可按以下步骤升级：

```powershell
codex-bridge autostart disable
codex-bridge stop
npm install -g @devcodex/codex-bridge@latest
codex-bridge --version
codex-bridge start
codex-bridge doctor
```

使用独立配置文件时，每条 Bridge 命令均附上原有 `--config` 路径。需要自启时，可再次运行 `codex-bridge autostart enable`。从源码版切换到 npm 安装版时，先在原仓库目录用 `npm run autostart -- disable` 和 `npm run stop`（使用原配置）取消自启并停止旧实例，再启动安装版。

卸载 npm 安装版：

```powershell
codex-bridge autostart disable
codex-bridge stop
npm uninstall -g @devcodex/codex-bridge
```

保留 `%LOCALAPPDATA%\CodexBridge`，以及要继续使用的独立配置、项目或产物目录。Codex CLI、Codex 历史和私有 Connector 独立管理。详见 [Windows 升级与移除指南](docs/windows-workspace.md#升级和移除)。

## 支持范围与文档

- Node.js 核心采用跨平台架构。目前已在 Windows 上验证端到端连接，核心也通过了 Ubuntu 回归测试。Linux 和 macOS 的端到端连接（包括手动连接 Tunnel）尚未验证。
- 托管启动器、DPAPI 凭据存储、任务计划程序自启、Notepad 编辑器及桌面审批窗口为 Windows 功能。已在 Windows 实测已有私有 Connector 的连接，全新绑定和旧版本安装升级尚未验证。
- 可选浏览器和桌面工具取决于本机 Codex 环境。Windows MCP 已实测启动应用；完整桌面控制和真实浏览器登录后的任务续接尚未验证。
- 审批卡不能单独完成远程批准。进度计时和 Plan 行为可能随 ChatGPT 客户端及原生 Codex 版本而异。

[支持矩阵](docs/support-matrix.zh-CN.md) · [Windows 指南](docs/windows-workspace.md) · [架构与高级集成参考](docs/architecture.zh-CN.md#高级集成参考)

## 贡献与许可证

开发和测试见[贡献指南](https://github.com/devcodex-labs/codex-bridge/blob/main/CONTRIBUTING.md)，漏洞请按[安全策略](https://github.com/devcodex-labs/codex-bridge/blob/main/SECURITY.md)私下报告。Codex Bridge 源码采用 [MIT 许可证](LICENSE)。单独分发的 [Tunnel Runtime](https://github.com/openai/tunnel-client/releases/tag/v0.0.21)继续采用其 [Apache-2.0 许可证](https://www.apache.org/licenses/LICENSE-2.0)。
