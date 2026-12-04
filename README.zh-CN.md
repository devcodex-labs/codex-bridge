# Codex Bridge

[English](README.md) · [Windows 指南](docs/windows-workspace.md) · [支持矩阵](docs/support-matrix.zh-CN.md)

Codex Bridge 是采用 MIT 许可证的开源协作开发工具。你可以用 ChatGPT 讨论需求、规划和审查，让本机 Codex 读取真实仓库、运行命令、修改代码并执行测试。

**安装前请确认：** 你已有获授权的私有 ChatGPT Connector 和对应 Tunnel。Bridge 无法开通这两项服务。缺少任一访问权限便无法完成 ChatGPT 连接。

**连接方式：** ChatGPT ↔ 私有 Connector 和 Tunnel ↔ Bridge ↔ 本机 Codex App Server。共享连接由一位可信操作者管理。Codex 和操作系统负责执行、原生审批和沙箱。Bridge 转发限定作用域的请求和结果，不另设智能体循环、执行引擎或 OS 沙箱。

## 环境要求

- Windows 11、PowerShell 7.2 或以上、Node.js 22.13 或以上及 npm。
- 已安装并登录本机 Codex CLI。
- 已配置私有 Connector 和 Tunnel，并持有可在本机输入的 Tunnel ID 和 Runtime Key。
- 从源码安装时，Git 须位于 PATH 中。

## 安装

### 从 GitHub Releases 安装（推荐）

前往 [GitHub Releases](https://github.com/devcodex-labs/codex-bridge/releases)。选择页面列出的版本及对应的 tarball 和 SHA-256。以下以 v1.0.0 的文件名为例。

下载 tarball，在下载目录执行命令。安装前将计算结果与发布页上的 SHA-256 比对。

```powershell
Get-FileHash -Algorithm SHA256 .\codex-bridge-1.0.0.tgz
```

```powershell
npm install -g --offline --ignore-scripts .\codex-bridge-1.0.0.tgz
codex-bridge --version
```

离线安装仅涵盖 npm 包。若尚未缓存固定版本的 Tunnel Runtime，启动器会在首次启动时下载它。连接仍需访问已获授权的上游服务。

### 从发布标签安装源码

使用发布页上的标签。以 v1.0.0 为例：

```powershell
git clone --branch v1.0.0 https://github.com/devcodex-labs/codex-bridge.git
cd codex-bridge
```

下方源码命令均在该 checkout 中运行。启动时，启动器会按需安装锁定的依赖。

## 快速开始

1. **启动前核对配置。** 未传入 `--config` 时，若 `%LOCALAPPDATA%\CodexBridge\config.json` 存在，Bridge 会读取它。使用前先核对其沙箱和 `allowedRoots`。只有该文件不存在且未传入 `--config`，才使用内建 `read-only` 沙箱和 `%LOCALAPPDATA%\CodexBridge\workspace`。核对后，tarball 安装运行 `codex-bridge start`，源码安装从 checkout 运行 `npm run start`。
2. **在本机输入 Tunnel 凭据。** 首次出现 PowerShell 提示时，输入已有的 Tunnel ID 和 Runtime Key，请勿在 ChatGPT 中输入。核实 Runtime 就绪后，启动器会在当前 Windows 用户目录保存凭据供下次复用，密钥由 Windows DPAPI 保护。
3. **连接并检查。** 在 ChatGPT 中启用已有私有 Connector。在另一个 PowerShell 运行 `codex-bridge doctor`（tarball 安装）或 `npm run doctor`（源码安装）。再请 ChatGPT「检查我的 Codex Bridge 是否就绪」。前者检查本机组件，后者确认已有 Connector 能访问 Bridge。工具不可见或就绪检查失败时，参阅 [Windows 启动诊断](docs/windows-workspace.md#启动诊断)。
4. **试运行第一个任务。** 从 Bridge 启动输出的 `Authorized directories` 中选一个路径。请 ChatGPT「用本机 Codex 在 `<已授权路径>` 中运行 `Write-Output 'BRIDGE-HELLO'`，并报告任务是否完成」。核对返回的标记和完成状态。

## 在 ChatGPT 中使用

- **审查改动：**「查看我项目中未提交的差异，指出正确性风险并建议测试。保持文件不变。」
- **开发和测试：**「修复已授权项目中失败的测试，运行相关测试套件并总结结果。」此操作需要可写沙箱。
- **跟进已有任务：**「检查现有任务的进展和耗时，继续使用同一个 Codex 会话。」运行中可刷新进度卡；原生耗时可用时会显示。
- **先规划再修改：**「用 Plan 模式提出迁移方案，继续前问我保留哪种兼容路径。」如果原生 Codex 提问，可在 ChatGPT 中选择或填写答案。

你可以指定本机 Codex 支持的原生模型和推理强度。若 Codex 发出人工审批请求，审批卡会显示可用选项。允许操作前，请核对内容并在本机 Bridge 控制台独立确认。若已配置原生自动审查，符合条件的请求可能由 Codex 自动处理。

## 配置自己的项目

未显式指定配置时，若文件存在，Bridge 会读取 `%LOCALAPPDATA%\CodexBridge\config.json`。使用 tarball 安装时，可用编辑器打开它。

```powershell
codex-bridge config edit
```

该命令用记事本打开配置，保留已有文件。缺少文件时会创建高级模板，采用 `danger-full-access`、`on-request`、`auto_review` 和 `high`。**启动前请核对并调整。** 源码方式可参考高级模板 [config.example.json](config.example.json)，在本机编辑自己的 JSON 配置。

- 将 `allowedRoots` 设为已存在的绝对项目目录。Bridge 校验精确的规范工作目录。文件和网络权限由原生沙箱决定。
- 仅检查代码时用 `read-only`。按原生工作区规则修改时用 `workspace-write`。只有明确需要授予当前 Windows 用户的文件和网络访问能力时才用 `danger-full-access`。
- 新会话默认使用 `high` 推理强度。仅在原生 Codex 支持时显式设为 `xhigh`。

切换配置之前，先完成或核对进行中的任务及待处理审批。**分别在旧启动器和 Bridge 控制台按 Ctrl+C**，确认两者均已停止。配置不会热加载，旧实例仍可能占用同一端口。

使用独立配置文件时，全程使用同一个 `--config` 路径。相对路径从调用目录解析。使用 tarball 安装时，先打开并核对所选文件。

```powershell
codex-bridge config edit --config .\bridge-config.json
```

核对并保存配置后再启动。在另一个 PowerShell 中从同一目录运行 doctor。

```powershell
codex-bridge start --config .\bridge-config.json
codex-bridge doctor --config .\bridge-config.json
```

源码方式在本机编辑 JSON 后，从 checkout 运行：

```powershell
npm run start -- --config .\bridge-config.json
npm run doctor -- --config .\bridge-config.json
```

启动时如提示输入 Tunnel 凭据，只在本机终端输入。使用同一个 `--config` 运行 doctor，核对 `Sandbox`。再从 Bridge 启动输出的 `Authorized directories` 核对实际项目路径。

如需更换已保存的 Tunnel 凭据，运行 `codex-bridge configure`，源码方式用 `npm run start:configure`。显式指定配置时沿用同一个 `--config` 路径（npm 脚本在 `--` 后传入）。配置凭据过程可能启动 Bridge 和 Tunnel。详见 [Windows 配置](docs/windows-workspace.md#选择工作目录)。

例如，使用独立配置文件更换凭据：

tarball 安装：

```powershell
codex-bridge configure --config .\bridge-config.json
```

源码安装：

```powershell
npm run start:configure -- --config .\bridge-config.json
```

## 停止、升级或卸载

完成或核对进行中的任务和审批，再**分别在启动器和 Bridge 控制台按 Ctrl+C**。仅停止启动器或 Tunnel 可能留下仍运行的 Bridge。

升级 tarball 安装时，下载并核对较新版本的 tarball，换成新文件名再次执行离线安装命令。核对版本，使用相同配置启动并运行 doctor。源码方式使用新的发布标签 checkout。有回滚需要时，保留旧 checkout 或 tarball。

核对新版 tarball 的 SHA-256 后运行（输入已下载文件的路径）：

```powershell
$tarball = Read-Host '新版 tarball 的本地路径'
npm install -g --offline --ignore-scripts "$tarball"
codex-bridge --version
```

要删除安装的 CLI，停止后运行：

```powershell
npm uninstall -g codex-bridge
```

源码方式先保留需要的本机文件，再删除不再使用的 checkout。保留 `%LOCALAPPDATA%\CodexBridge`，以及要继续使用的独立配置、项目或产物目录。Codex CLI、Codex 历史和私有 Connector 独立管理。详见 [Windows 升级与移除指南](docs/windows-workspace.md#升级和移除)。

## 支持范围与文档

- 首发面向 Windows 11。已有私有 Connector 的连接已实测，全新绑定和旧版本安装升级尚未验证。
- 可选浏览器和桌面工具取决于本机 Codex 环境。Windows MCP 已实测启动应用；完整桌面控制和真实浏览器登录后的任务续接尚未验证。
- 审批卡不能单独完成远程批准。进度计时和 Plan 行为可能随 ChatGPT 客户端及原生 Codex 版本而异。

[支持矩阵](docs/support-matrix.zh-CN.md) · [Windows 指南](docs/windows-workspace.md) · [架构与高级集成参考](docs/architecture.zh-CN.md#高级集成参考)

## 贡献与许可证

开发和测试见[贡献指南](https://github.com/devcodex-labs/codex-bridge/blob/main/CONTRIBUTING.md)，漏洞请按[安全策略](https://github.com/devcodex-labs/codex-bridge/blob/main/SECURITY.md)私下报告。Codex Bridge 源码采用 [MIT 许可证](LICENSE)。单独分发的 [Tunnel Runtime](https://github.com/openai/tunnel-client/releases/tag/v0.0.21)继续采用其 [Apache-2.0 许可证](https://www.apache.org/licenses/LICENSE-2.0)。
