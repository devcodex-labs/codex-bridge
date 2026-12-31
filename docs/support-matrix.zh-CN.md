# 支持矩阵

[English](support-matrix.md) · [中文主页](../README.zh-CN.md) · [架构](architecture.zh-CN.md)

<a name="stable"></a>
<a name="稳定版-120"></a>

## 如何判断正在使用的版本？

核心要求 Node.js 22.13.0 或以上、npm 和已在设备上登录的原生 Codex CLI。Windows 还需要 PowerShell 7.2 或以上。各平台要求见 [Windows](windows-workspace.md)、[Ubuntu](ubuntu-workspace.md) 和 [macOS 预览](macos-workspace.md)指南。

| 核对位置 | 能确认什么 |
| --- | --- |
| [npm 发行包](https://www.npmjs.com/package/@devcodex/codex-bridge) | 用 `npm view @devcodex/codex-bridge dist-tags.latest` 核对发布渠道。在 Windows 或 Ubuntu 上使用历史版本 1.1.2 时，若选定的文件不存在，`config edit` 会在打开编辑器前写入启用 `danger-full-access` 的高级模板。即使退出时不保存，文件也会保留。首次只读检查先跳过编辑，或先新建只包含 `{}` 的文件。保留已有配置。 |
| [源码清单](../package.json)和[变更说明](../CHANGELOG.md#128) | 当前源码首次编辑缺失的配置时创建 `{}`，包含重启归属检查、全局 CLI 更新和 macOS 预览。是否已发布需要分别核对 npm、[标签](https://github.com/devcodex-labs/codex-bridge/tags)和 [GitHub Releases](https://github.com/devcodex-labs/codex-bridge/releases)。 |
| 已安装的 CLI 和运行实例 | `codex-bridge --version` 显示安装包版本。用原启动入口检查 `status` 和 `doctor`，再核对 `bridge/status` 返回的设备、连接代次和构建。运行实例可能仍使用此前的构建。另行核对工具权限和[只读任务](../README.zh-CN.md#first-task)。 |

[平台和宿主验证](#candidate) · [浏览器任务](#browser) · [升级与恢复](#maintenance) · [历史证据](#history)

<a name="candidate"></a>

## 平台和宿主验证

| 构建 | 范围 | 证据 | 验收 |
| --- | --- | --- | --- |
| 1.2.0 源码 | macOS Intel 与 Apple Silicon 启动器预览 | 两种架构的原生 launchd、Codex 与 Tunnel Runtime 冒烟均已通过 [CI 49754760119](https://github.com/devcodex-labs/codex-bridge/actions/runs/49754760119) | 真实宿主验收待完成 |
| 1.2.0 源码 | npm 全局 CLI 更新 | Ubuntu 隔离 fixture 与官方回退包暂存 | Windows 和 macOS 原生更新 UNVERIFIED |
| 1.2.0 源码 | 首次编辑保留只读默认值，重启前核对归属 | 启动器隔离测试 | 需核验目标安装 |
| 1.2.0 源码 | 任务交接、本轮步骤和可选整体进度及 v2 汇报请求 | 本机存储、SDK 与卡片模拟测试 | 真实送达、交互顺序与原生步骤事件待验。每个任务只由一个会话推进。 |

回归目标包括 Ubuntu、Windows 和两种 macOS 架构。工作流覆盖本身不能证明原生支持。

1.2.7 的桌面 Web 检查观察到四个任务的合并汇报。两次旧卡跨代次检查中，一次失败且原因未定，成功一次在刷新页面后呈现。送达、关联和页面同步依赖宿主，须分别核实。卡片中断可能需要第二次确认，Turn 中断后原生可恢复进程仍可能运行。移动 Web、Android 原生客户端及宿主实际 Token 用量不在本次独立验证范围。

### 在 ChatGPT 中使用时的限制

| 能力 | 适用条件 |
| --- | --- |
| 多会话和多设备 | 每台设备分别使用独立 Tunnel、原生历史和工作区。宿主给每个会话提供授权的文本输入，核对两台设备上的改动。可选交接记录将需求和证据关联到特定修订。记忆、文件和原生会话不会自动迁移。 |
| 进度与恢复 | 按原轮次读取状态及待处理请求。没有步骤清单时看已核实的活动。卡片可显示宿主报告的整体进度。达到阈值时仅建议释放空闲会话。 |
| 卡片与汇报 | 1.2.7 在受支持客户端中为可见卡片每 30 秒安排一次常规进度读取。符合条件的 v18 面板在核实完成后可请求只读汇报，每个面板分别核验作用域。汇报不会触发下一轮。 |
| 审批与部署 | 部分请求仍需本机人工确认，远程卡片不能单独批准。在实际环境中另行验证人工审批和 Ubuntu 端到端运行。 |
| 页面接管 | 1.2.0 延期页面接管、本人登录交接和手机接管。 |

<a name="browser"></a>

## 浏览器任务

**Linux 可选的本人接管状态查询**　维护者已为该设备和 Bridge 实例配置匹配的本机网关后，可在 Bridge 启动环境将 `CODEX_BRIDGE_BROWSER_TAKEOVER_ORIGIN` 设为该网关的 HTTPS 源，末尾不带斜杠。重启指定实例并刷新其 Connector 工具。`codex_browser_takeover_status` 只读取固定入口和场次状态。本人打开链接，按提示认证。未设置时工具不出现。网关无法核实时工具报告不可用。npm 包不安装网关、不配置 HTTPS 或开放浏览器控制。本机 Test 原型也不随包分发。

**Windows 托管专用 Chrome**　可以新建专用配置，也可以经本人确认后沿用核验通过的已有专用配置。多个普通会话可以共享其中的标签页和站点数据。关闭浏览器或重连后，先重新列出页面并核对原标签和文档，仅凭网址相同无法确认是原页。

[Windows 托管专用 Chrome 配置](windows-workspace.md#windows-可选的托管-dedicated-chrome)

如需在设备上操作浏览器，请在运行 Bridge 所用 Codex CLI 的同一台机器或容器、同一操作系统账号和同一 `CODEX_HOME` 下注册 Chrome DevTools MCP。由 Codex 选择并调用浏览器工具。需要可见的独立浏览器配置时选 `chrome_dedicated`，明确要求隔离且无需人工交互时选 `chrome_headless`。需要登录时，暂停并由用户在已授权的可见界面完成。不要把凭据粘贴到对话中。

1. 在该环境运行 `codex mcp list --json`。如果已有同名条目，先核对并复用。`codex mcp add` 会替换同名条目。
2. Ubuntu 上可注册 `chrome_headless`，用于无需人工交互的隔离任务。以下命令要求浏览器、Node.js 和 Bridge 使用的同一个 `codex` 已在 `PATH` 中。Windows 和有界面专用浏览器的接入方式见 [Chrome MCP 配置指南](windows-workspace.md#可选-chrome-mcp)。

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

<a name="maintenance"></a>

## 升级、恢复与卸载

**重启检查。** 使用 1.1.2 等历史版本时，请在停机前自行核对原入口和登记，无法核实时保留运行实例。

比较重启前后的 `runId`，重启结果中的 `runChanged` 表示运行标识是否变化。将核实的运行构建摘要 `runningBuildSha256` 与目标构建对照。值为 `null` 表示证据不足。仅凭磁盘版本无法判断运行构建。在 `bridge` 就绪时，用 `config` 核对当前有效配置、构建及原生可执行文件是否与启动快照一致。分别查看本机 `bridge`、`tunnel` 和上游 `controlPlane`。Tunnel 已连接也不能证明宿主可用。

沿用同一 Node 可执行文件和数据目录。停止运行中的服务前，`restart` 会核实当前服务归属和手动启动目标。Windows 会核对当前工作进程，登录自启时还会核对计划任务。预检失败会保留原服务。停止结果不明或停机后启动失败时，请查看 `status` 和 `logs`。先解决问题，确认实例已停止后再启动。不能假定已回滚，也不要重放被中断的任务。

Linux 和 macOS 即使当前是登录自启，也需要能核实手动启动登记。如果此前只登记过登录自启，请先用原启动入口和原配置核对 `status` 和 `autostart status`。仅在已确认归属、处理完待办并允许停机后，才用原入口执行 `stop`，确认已停止后再用 `start` 建立手动启动登记。归属不明时请保留原服务，排查登记问题。

<a name="candidate-update"></a>

<a name="120-的-cli-更新"></a>

### CLI 更新

`codex-bridge update`（快捷别名 `--update`）在 1.2.0 引入。`codex-bridge update --check` 只读查询 npm 官方 latest。兼容的安装从 1.2.8 回退时，可用 `codex-bridge update --version 1.2.7` 选择上一版。回退需在本机终端确认。交互启动时可能提示有新版本。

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

<a name="npm-upgrade"></a>

### 升级或移除已安装的包

确认官方 registry 已提供 1.2.8 后，可在受支持的安装上执行下面的升级步骤。回退到 1.2.7 时，按相同步骤停机和复核，将安装命令换成 `npm install -g @devcodex/codex-bridge@1.2.7` 并使用兼容配置。

记录当前版本，备份配置，核对各对话中的在途操作。以下默认后台实例命令请逐行执行，已启用自启时才关闭自启。更换安装包前，用原启动器和原配置核实并停止旧实例。旧实例停机未确认或归属不明时，暂停操作并核对状态和日志。升级失败时核对实际版本，恢复已验证的旧包和兼容配置后再启动。

```powershell
codex-bridge autostart disable
codex-bridge stop
codex-bridge status
npm install -g @devcodex/codex-bridge@1.2.8
codex-bridge --version
codex-bridge start
codex-bridge doctor
```

启动后用本机状态核对运行构建。用更新后插件实际发现的工具调用 `bridge/status`，核实新实例和 `ready: true`，再重复只读输出检查。重新发现 Connector 的工具。1.2.7 已退役 `codex_query`、`codex_call`、`codex_receive`。固定旧名称的客户端须改用各操作对应的专用工具及其公开输入 Schema。使用独立配置文件时，仅实例命令附上原有 `--config` 路径，`--version` 不带路径。需要自启时，可再次运行 `codex-bridge autostart enable`。从源码版切换到 npm 安装版时，先在原仓库目录用 `npm run autostart -- disable` 和 `npm run stop`（使用原配置）取消自启并停止旧实例，再启动安装版。

卸载 npm 安装版：

```powershell
codex-bridge autostart disable
codex-bridge stop
npm uninstall -g @devcodex/codex-bridge
```

保留 Bridge 数据目录（Windows 为 `%LOCALAPPDATA%\CodexBridge`，Ubuntu 为 `~/.local/share/CodexBridge`），以及要继续使用的独立配置、项目或产物目录。Codex CLI、Codex 历史和私有 Connector 独立管理。详见 [Windows 升级与移除指南](windows-workspace.md#升级和移除)。卸载失败时核对 npm 安装前缀与残留自启登记，保留数据目录。

<a name="rollback"></a>

### 历史 1.1.0 升级与回退示例

以下示例只适用于标明的版本。其他版本请先看[支持矩阵](#stable)和[当前升级步骤](#npm-upgrade)。

1. 记录当前可用安装版本、配置路径和设备身份，备份配置。停止前检查共用该 Bridge 的所有 Chat，确认没有在途 RPC 或待审批请求。结果未知的写入先按原生回执或历史核对。已启用自启时先取消登记，再用原有 `--config`（如适用）执行 `codex-bridge stop`；前台模式在原终端按 Ctrl+C。
2. 安装已经核验的目标版本包。历史 1.1.0 的 npm 命令为 `npm install -g @devcodex/codex-bridge@1.1.0`。继续使用原配置和已保存的 Tunnel 凭据。省略 `threadReleaseThreshold` 时默认在 32 个接入时给出释放建议，Bridge 不会自动修改配置文件。
3. 按原配置启动，用 `codex-bridge --version` 和 `codex-bridge status` 核对本机。通过 `codex_query` 调用 `bridge/status`，核对 `bridgeVersion`、包构建与清单 `sourceBase` 是否对应目标包、`deviceId` 是否一致、`epoch` 是否为新代次。刷新宿主工具清单，并为新 epoch 重新开卡。
4. 回退前做同样的核对并停止实例。从可信 registry 或已验证的旧包恢复 1.0.6，例如 `npm install -g @devcodex/codex-bridge@1.0.6`。恢复配置备份；若只新增了 `threadReleaseThreshold`，也可移除该字段，因为 1.0.6 会拒绝未知配置字段。保留 Task Registry、原生 Codex 历史、已保存的 Tunnel 凭据和用户数据。使用兼容配置启动并重复身份检查，继续使用原 Connector 和凭据。

<a name="history"></a>

## 历史证据

「原生实测」表示实际运行过相应原生配置或 smoke 测试。「仅 CI」表示工作流回归。启动器固定版本、schema 探针和 fixture 的证据范围均小于端到端部署。

**历史 1.1.0 源码候选。** 下表既有验收仅适用于记录中的构建。提交 `108324be7efa1d8dea1f39c2f07bb5422126db74` 的 push CI [48250586418](https://github.com/devcodex-labs/codex-bridge/actions/runs/48250586418) 中，Windows job `148119693622` 为 348 通过、3 失败、13 跳过；Ubuntu job `148119694084` 为 342 通过、4 失败、18 跳过。这次运行早于测试契约修正。1.1.0 安装包、Ubuntu 端到端运行、真实宿主消息回传和原生审批均待验收。Chrome 回环诊断不证明 profile 归属或真实 MCP 操作可用。

| 环境或能力 | 证据状态 | 范围与限制 |
| --- | --- | --- |
| Windows 11、Node.js 22.13.0、Codex CLI 0.169.1 | 原生实测 | 已安装 App Server 与生成 schema、作用域内 Thread 操作和隔离 smoke。历史私有 Connector 结果只适用于当时部署；真实 ChatGPT 宿主中的人工批准尚未验收。 |
| Windows、Codex CLI 0.172.0 | 原生 smoke | 历史四项 smoke 覆盖隔离启动、策略和 Thread RPC，不启动模型 Turn。 |
| Windows、Node.js 24.22.2、Codex CLI 0.173.0（R10） | 隔离本机验收 | 较早的 Windows 候选通过离线全局安装及两种 shim。解包候选从只读安装树使用合成回环模型运行。隔离 npm 卸载移除了包和 shim，保留合成用户数据。上述试次不证明最新包全局运行、真实旧版本升级、跨机器支持或全新 Connector 绑定。 |
| 任务设置与 Plan/Default 预设查询 | 生成 schema、fixture 和原生 smoke | 原生预设查询已验证。CI smoke 不启动模型 Turn。原生协作模式与 Plan 问答独立于智能体的 `update_plan`。 |
| 原生 Plan 问答（H04） | ChatGPT 宿主实测往返 | 在原生 `item/tool/requestUserInput` 问答选择标记 A，收到 `serverRequest/resolved`，同一 Turn 返回 `H04-ANSWER-A` 后完成。只覆盖本次宿主及场景。iOS、Android 和其他模式仍未验证。 |
| Windows 与 Ubuntu GitHub Runner、Node.js 22.16.0 | CI 已验证 | `npm test` 运行维护中的 Node 套件，包含 G01 marker 和 MCP。Ubuntu CI 不代表 Linux 原生端到端已验证。 |
| Windows 托管生命周期 | Windows 隔离进程测试 | 使用合成 Bridge 和 Tunnel 后端，在调用控制台退出后验证真实 CLI、后台进程归属与回环就绪。关闭隔离审批窗口未产生批准，任务继续可用。现有 Connector 的连通性和真实宿主审批仍待验收。 |
| Ubuntu 22.04/24.04 x64 与 arm64 | 实施候选，真机待验收 | 统一 CLI 提供 Ubuntu systemd 用户服务。目标机安装、linger、最后 SSH 注销、真实任务、开机自启和 Connector 仍待验证。 |
| Windows 登录网络 | 固定 Runtime 回环与 Windows 隔离检查 | 本机就绪与新鲜控制平面轮询是独立证据。受控传输中断超过 90 秒，恢复连通后同一 Runtime 自行恢复，无需重启 Bridge。本版真实 VPN、受限网络和用户桌面提示体验仍未验收。 |
| 官方 Tunnel Runtime-only v0.0.21 | 固定 Runtime 与现有私有连接已验证 | 启动器完整性和就绪门禁已实测，本次 ChatGPT 流程使用已有授权连接。全新 Connector 绑定与仅 Tunnel 中断后的待审批续接延期。 |
| Chat 进度（H03/H03-P） | 固定构建 `cdcbe3919b7c3a6febc7cdeff2776b6d86099339` 已验收 | 真实 ChatGPT 卡片显示完成，多次查询的原生耗时稳定为 `158498 ms`。本次没有覆盖所有自动计时路径或客户端。真实 `update_plan` 事件仍未验证，独立探针在初始化阶段结束，执行了零个 Turn。V4-R03 延期。 |
| 卡片交互 | Windows 夹具、SDK 与 iframe 模拟 | 覆盖限定范围刷新、旧状态、迟到终态、待处理请求、跨页与空刷新配对、有界降级及空计划清除。真实位置、复用、消息送达及确认回执需逐宿主核实。 |
| 托管 Dedicated Chrome 请求恢复 | 继承 main `480ba876e4924fee8e5188d1fbb3ee559b3e9440` | Windows 显式启用的独立 Profile。工具清单、Doctor 和实际请求是独立证据。关窗或重连后重新列出页面，已发送但结果未知的操作先只读核对。编码后单条 stdio 消息上限为 8 MiB。候选真实宿主及部署验收待执行。 |
| Windows MCP 0.9.0（N04） | 一次原生启动及模型选路实测通过 | 模型选择原生 `App` 的 `launch_executable` 启动合成 WinForms 应用，已验证窗口归属。应用在 8.898 秒自行退出，退出码 0。窗口内操作和通用自动选路延期。 |
| 原生审批与本机 TTY（H05/H07） | 正向人工批准延期 | 在 `danger-full-access` / `on-request` / `auto_review` 下，无副作用命令退出 0，未生成任何人工审批请求。实际请求及独立本机 TTY 的正向用例合并待验。远程卡内独立批准（R08-B）仍阻塞。 |
| Dedicated 浏览器登录接力（H06/N06） | 延期 | 固定端口 9222 所附着的运行配置文件归属未证实。核对的 33 个工具均无动态端点覆盖参数。同一配置文件中的真实登录及续接未执行。 |
| Windows 沙箱参数，Bridge 契约（R20-B1） | 已验证的原生版本通过 | Bridge 固定本机 start/resume 策略并验证回执。工作区网络字段经安装 schema 传递；可写会话回执不一致则拒绝接入。 |
| Windows 沙箱实际执行（R20-B2） | 平台依赖；部分原生证据 | Windows unelevated 隔离探针中，网络开关两种值均可访问受控回环。外部 HTTPS、DNS、TCP 和 elevated 后端未验证。回环或代理观测不保证外网隔离。 |
| 密钥签发、撤销及轮换（R20-C） | 外部运维职责 | Windows 启动器可替换本机保存的凭据。在线轮换契约和隔离上游身份轮换均未实测。 |

核心要求 Node.js 22.13.0 或以上及本机 Codex CLI，使用 npm 安装锁定的依赖。PowerShell 7.2+ 是 [Windows 启动器](windows-workspace.md#启动与-tunnel-凭据)的要求。非 Windows 平台的入口和验收边界见[Ubuntu 使用指南](ubuntu-workspace.md)。其他版本及架构需核对本机 schema 并做定向实测。

源码工作流在 Ubuntu、Windows 和 macOS Intel 上运行完整 Node 套件和隔离原生 smoke。Apple Silicon 通过[手动工作流](https://github.com/devcodex-labs/codex-bridge/actions/workflows/verify-apple-silicon.yml)运行相同的 macOS 检查，不参与发布门禁。CI 在矩阵开始前解析一次 npm 正式版 `@openai/codex@latest`。各平台安装同一个精确版本，用 doctor 核对并记录到 job 日志。选择性重跑平台沿用已成功解析的版本。完整重跑会为整个矩阵重新解析 `latest`。证据见 [CI 工作流](https://github.com/devcodex-labs/codex-bridge/blob/main/.github/workflows/verify.yml)、[原生 smoke 测试](https://github.com/devcodex-labs/codex-bridge/blob/main/tests/startup.test.mjs)、[历史 Windows 验收](https://github.com/devcodex-labs/codex-bridge/blob/main/docs/evidence/R2-verification.md) 和 [Windows 审批验证](windows-workspace.md#本机验证与真实客户端验收)。

Codex Bridge 可通过 [npm](https://www.npmjs.com/package/@devcodex/codex-bridge) 和 [GitHub Releases](https://github.com/devcodex-labs/codex-bridge/releases) 获取。标为尚未验证的功能仍缺少相应的端到端验证。
