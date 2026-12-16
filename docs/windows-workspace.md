# Windows 工作目录与沙箱配置

[English](en/windows-workspace.md) · [中文主页](../README.zh-CN.md) · [支持矩阵](support-matrix.zh-CN.md)

本指南适用于 Windows。Ubuntu 的安装、systemd 与 SSH 前提见 [Ubuntu 指南](ubuntu-workspace.md)。

## 启动与 Tunnel 凭据

Windows 11 上使用 PowerShell 7.2+、带 npm 的 Node.js 22.13+ 和已登录的本机 Codex CLI。启动器固定使用 Tunnel Runtime-only v0.0.21。项目已用该版本实测已有的授权私有连接。以下步骤依据官方文档编写，项目尚未验收全新绑定。

在 PowerShell 中执行 `npm install -g @devcodex/codex-bridge`，再用 `codex-bridge --version` 核对版本。下文使用安装后的 `codex-bridge` 命令。

从源码运行时，先确保 PATH 中有 Git。在仓库根目录执行 `npm ci`，随后用 `npm run start` 或 `npm run start -- --foreground`。在同一仓库使用 `npm run status`、`npm run doctor`、`npm run stop` 和 `npm run restart`。已有独立配置时可用 `npm run status -- --config "./bridge-config.json"` 查询。[源码命令](../README.zh-CN.md#commands)

先用默认只读工作区验证。若有配置，请先核对原设置。首次检查跳过 `config edit`。文件缺失时，v1.1.2 标签版会创建完全访问模板，源码候选会创建 `{}`。两者都显示 1.1.2，请对照运行构建和可用工具。

### 首次连接

1. **核对访问权限。** 选定拥有或管理 Tunnel 的 OpenAI Platform 组织，以及将使用它的 ChatGPT 工作区。创建或编辑 Tunnel 需要 Platform 组织所有者或 RBAC 管理员授予 **Tunnels Read + Manage**。运行 Runtime 或在 ChatGPT 选择 Tunnel 需要 **Tunnels Read + Use**。添加和使用自定义 MCP 服务器另受 ChatGPT 工作区权限约束。功能是否可用取决于账号开放情况、权限和工作区安全设置。 [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) · [Platform 权限](https://developers.openai.com/api/docs/guides/rbac)
2. **获取 Tunnel ID 和 Runtime API Key。** 在 [Platform Tunnels](https://platform.openai.com/settings/organization/tunnels) 创建或复用已获授权的 Tunnel。关联拥有或管理它的 Platform 组织和目标 ChatGPT 工作区，然后复制 `tunnel_id`。在对应组织的 [API keys](https://platform.openai.com/settings/organization/api-keys) 创建 **Restricted** 运行密钥，授予 **Tunnels Read + Use**。密钥对应的主体也需要对目标 Tunnel 有这些权限。Runtime 配置中不要使用 Admin API Key、**Manage** 或不受限的 **All** 权限。 [官方首次设置指南](https://github.com/openai/tunnel-client/blob/master/docs/onboarding.md) · [Tunnel 角色和密钥](https://github.com/openai/tunnel-client/blob/master/docs/permissions.md#creating-keys)
3. **在本机配置、启动并检查。** 在本机 PowerShell 按下表操作。

   | 步骤 | 命令 |
   | --- | --- |
   | 托管启动 | `codex-bridge start` |
   | 查看状态 | `codex-bridge status` |
   | 本机诊断 | `codex-bridge doctor` |

   首次启动前，核对 Tunnel 为本机独用，或同一 Tunnel 的其他 Runtime 均已停止。确认后在本机提示下输入小写 `yes`，再输入 Tunnel ID 和以 `*` 遮罩显示的 Runtime Key。启动器等待成功轮询并核实临时 Runtime 归属，清理验证资源，保存凭据后启动 Bridge。使用 `--config` 时请全程选择同一文件。

#### 在 ChatGPT 中连接 Codex Bridge

在 ChatGPT 网页版切换到目标工作区，打开 [Plugins](https://chatgpt.com/plugins)。以下步骤对应 Plugins 界面。如入口不同，请查阅工作区的设置说明。向工作区管理员核对谁可以创建、启用和调用私有 MCP 工具。以目标客户端实际允许的工具为准，不能仅凭套餐名称判断。

1. Bridge 运行后，选择 **+** → **Add custom MCP server**。名称可填 **Codex Bridge (private)**，描述可填「在已授权的项目目录使用本机 Codex」。
2. 在 **Connection** 中选择 **Tunnel**。选择已关联到该工作区且获授权的 Secure MCP Tunnel，或在 Tunnel 字段输入其实际 `tunnel_id`（`tunnel_<your-id>` 是占位符）。插件表单中的认证选择 **No authentication**。本机 Runtime 会为工具发现和调用附加 `X-Codex-Bridge-Token`，Bridge 会校验该请求头。
3. 阅读风险提示，接受后选择 **Create as a plugin**。按工作区要求启用私有插件。打开新对话，选用该插件或在界面支持时提及它。请 ChatGPT 用 `codex_query` 调用 `{"method":"bridge/status"}`，确认目标设备及 `ready: true`。仅靠本机诊断无法确认这一点。
4. **验证一条命令。** 即使只打印文字，启动轮次也需宿主允许 `codex_call`。请在允许的工作区仅运行 `Write-Output 'BRIDGE-HELLO'`，核对实际命令输出 `BRIDGE-HELLO`、退出码 0 和同一轮的原生终态 `completed`。证据缺失时，只查原轮次历史和待处理请求，不重复派发。

Runtime Key 只在本机 Bridge 的 `start` 或 `configure` 流程中输入。不要把它填进 ChatGPT 表单、发到聊天中或放入截图。MCP 默认使用无会话的 Streamable HTTP，监听 `http://127.0.0.1:8765/mcp`。保留本机回环监听，在 ChatGPT 中选择 Tunnel，不要填 localhost URL 或开放公网端口来连接。

[OpenAI 自定义 MCP 帮助](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

**区分两个凭据。** Runtime API Key 作为 `CONTROL_PLANE_API_KEY`，用于 Runtime 向 OpenAI 认证。启动器用 Windows DPAPI 保护 ID 和密钥，存放在当前用户的 `%LOCALAPPDATA%\CodexBridge\instances\<instance-id>\tunnel.local.json`。启动器自动生成并加密保存独立的本机 `CODEX_BRIDGE_TOKEN`，供 Runtime 向本机 Bridge 认证。两个秘密都只留在本机受保护的配置流程中，不要放入 ChatGPT、插件表单、命令行、截图或日志。Bridge 保持回环监听。

#### 首次连接排错

- **设置入口缺失或权限不足：** 请 Platform 组织所有者或 RBAC 管理员核对组织与对应权限。Runtime poll 返回 403 时，核对受限密钥的 **Read + Use** 和密钥主体对该 Tunnel 的访问。ChatGPT 自定义 MCP 权限或安全限制请向工作区管理员核实。
- **ChatGPT 中找不到 Tunnel：** 确认已切换至目标工作区，Platform Tunnels 已列出该工作区关联，且创建插件的操作者有 **Read + Use**。只有 Platform 组织关联时，工作区列表可能为空。如果企业组织与工作区无法通过现有设置完成关联，请联系 OpenAI 客户团队，询问经审核的关联方式。 [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels#associate-tunnels-with-the-right-organizations-and-workspaces)
- **连接或工具发现失败。** 核对到 `api.openai.com:443` 的出站 HTTPS、受限密钥的 Tunnel 权限、运行实例和所选插件。本机 `doctor` 通过但状态查询失败时，核对工作区和 Tunnel 选择。只有任务启动失败时，检查 `codex_call` 权限。保留本机文件权限、沙箱和审批设置，继续操作前先核查原回执。

更换凭据前先核对任务和审批，停止对应实例，再运行 `codex-bridge configure`。命令验证并保存新凭据，随后后台启动。凭据提交前失败会保留现有凭据。提交结果未知时先核实持久记录。非交互时，通过本机环境提供完整的 `CONTROL_PLANE_TUNNEL_ID` 与 `CONTROL_PLANE_API_KEY` 对。后续启动、重启和登录自启使用保存的凭据。

### 管理运行实例

宿主支持时，可见卡片每 60 秒计划一次读取，隐藏暂停，核实终态后停止。仅源码候选中符合条件且已登记的 v2 卡片可在定时检查核实原生完成后请求一次只读汇报。手动刷新不会触发领取。送达不明时可回复“只读核对本轮进度，不继续执行”。后台答复没有必达保证。

在 ChatGPT 中通过卡片顶部 **刷新进度** 原地读取原 Turn。宿主支持卡片消息时，底部按钮请求正文汇报。宿主须只读处理，禁止新增卡片或 Turn。实际送达及工具轨迹需在所用宿主核实。跟进时沿用原项目和任务键。 [宿主路由与进度](architecture.zh-CN.md#chat-只读进度)

`codex-bridge start` 在后台启动 Bridge 和 Tunnel，核实本机就绪后退出。关闭终端前请检查后台运行警告。Windows 需要人工审批时使用当前用户交互桌面的独立确认窗口。用 `codex-bridge start --foreground` 在当前终端运行并使用 TTY 确认。前台运行请保持终端打开，并在原终端按 Ctrl+C 停止。

用 `codex-bridge status`、`codex-bridge logs`、`codex-bridge stop` 和 `codex-bridge restart` 管理运行实例。每条命令使用同一配置，例如 `codex-bridge status --config .\config.json`。找不到托管实例或无法确认本机就绪时，status 返回非零。

**源码候选的 Windows Job 诊断。** 托管 worker 按 Windows 许可请求[脱离外层 Job](https://learn.microsoft.com/en-us/windows/win32/procthread/nested-jobs)，在加入自有清理 Job 前检查是否仍属于任何 Job。实例运行时，可查看 `start` 或 `status` 输出的 `windowsOuterJob`，也可查看 `doctor` 的 `checks.background`。

- `none` 表示启动时未检测到外层 Job，通常可关闭终端。断开会话和注销是不同事件，外部清理策略或注销仍可能终止进程。
- `present` 表示仍有外层 Job，可能来自更高层的嵌套限制。`unknown` 包括未做此检查的旧实例。两者均会给出 `backgroundWarning`。启动返回零只说明本机就绪。请保持原宿主运行。即使没有可见控制台，工具或 CI 宿主退出时也可能回收进程树。
- 重复执行 `start` 会保留运行中的实例。更换宿主前请先核对任务、审批和未决写入。确认安全后，停止已核实的实例并确认停机。在独立本机终端使用同一入口和配置执行 `start`，或执行 `start --foreground` 并保持终端打开。不要重放结果未知的写入。

**以下状态诊断适用于源码候选。** 如果 `status` 或 `restart` 失败后的状态输出显示 `state: unknown`、`config: unchecked`，说明启动器无法确认实例状态，也没有可用的配置比对结果。`reason` 为 `worker-identity-unavailable` 或 `identity-unavailable` 时，表示进程身份未能核实。切换源码入口和全局安装入口可能导致这种情况。请先用原启动入口和原配置查询状态，再决定后续操作。

`config: unreadable` 表示无法生成启动快照，工作目录或 Codex 可执行文件异常也可能导致此结果。`config: mismatch` 表示当前快照与运行实例的启动快照不同。

停止或重启会结束托管进程组，请先核对任务及审批。启动期间若在有限等待内无法核实实例归属，命令会失败，可查询状态后重试。托管模式不会接管现有 Bridge 监听。子进程异常退出时，启动器会清理自身进程组，清理后可再次启动。每个实例保留最多 120 条脱敏生命周期事件。组件检查用 `doctor`，需要控制台输出时使用前台模式。

### Windows 登录自启

自启默认关闭。用 `codex-bridge autostart status`、`codex-bridge autostart enable` 和 `codex-bridge autostart disable` 管理自启。若使用显式配置，请在操作后附上启动时相同的 `--config <路径>`。先在本机用 `codex-bridge configure` 保存 Tunnel 凭据。任务使用这些受 DPAPI 保护的凭据，无需在任务中保存密钥，也不依赖临时凭据环境变量。

任务在当前用户登录 Windows 后以普通权限运行，本机审批仍在该用户的交互桌面上进行。启用只注册任务，禁用只取消注册。`stop` 会保留下次登录时的自启注册。普通 `status` 分别显示本机就绪情况和任务注册状态。请在 ChatGPT 中单独确认 Connector 连通性。

搬移、升级或卸载前，请在原安装位置取消注册，之后可从新安装位置重新启用。如果状态显示任务定义不符或未知，请核对所选配置与任务计划程序访问权限。Bridge 会拒绝替换或删除身份或定义不符的任务。

## 启动诊断

`start` 核实本机服务就绪后即返回。请用 `status` 或 `doctor` 单独查看 Tunnel 控制平面状态。**Connected** 需要已验证 Runtime 的近期成功轮询，不代表 ChatGPT Connector 已连通。只有 Runtime 健康信息显示临时轮询失败且处于重试时才显示 **Retrying**。**Unknown** 表示缺少新鲜的可信证据。观察到的 HTTP 401、403 或 404 会单独报告为 Tunnel 访问或配置问题。

若登录时暂时无法连接所需的 OpenAI 服务，请检查网络。在部分网络受限环境中，可能要等已有的代理或 VPN 上线。若本机已就绪，Bridge 会保持运行，交由官方 Runtime 轮询和重试。网络正常时无额外启动延时，也不会增加任务计划程序重试或进程重启。`stop` 会停止实例和轮询。`autostart disable` 取消后续登录启动与提示，保持运行中的实例。

在 Windows 交互会话中，登录启动可在轮询确认后、约 30 秒仍未连接时、发生明确拒绝或连接恢复时显示短提示。提示按每次启动去重并自动关闭。提示不可用时，请查看 `status`、`doctor` 及有界的 `logs` 记录。

在另一个 Windows 终端运行 `codex-bridge doctor`。它依次检查原生 Codex CLI 版本、Bridge 的本机认证和 App Server 状态，以及 Tunnel Runtime 本机 `/readyz`。运行中的 Bridge 会显示已加载的沙箱、默认模型和推理等级。所有检查通过时退出码为 `0`，检查失败或出现部署身份告警时为 `1`。

若本机检查通过但工具调用失败，用 ChatGPT 的 `bridge/status` 验证连接。诊断命令执行只读探测，无需输入凭据。

`bridge/status` 在原生连接关闭后仍可经同一 HTTP/Tunnel 读取。正常运行时 `nativeState` 为 `ready`，`disconnect` 为 `null`。原生连接关闭时，`nativeState` 为 `closed`，`disconnect` 记录首个固定原因码 `reason`、UTC 时间 `at` 和触发阶段 `stage`。

原因码区分 EOF、截断、非法帧、帧超限、进程关闭、读写错误、通知 schema 不匹配、通知处理异常、原生请求处理和审批回包失败。诊断在可用时包含白名单内的方法和 schema 关键字或字段名、收到的帧字节数和上限、退出码或信号。超限发生在帧收齐前时，字节数为已收到部分的大小。EOF 可能先于进程退出信息。Bridge 终端也会输出同一固定诊断对象，其中无原始帧、原生 stderr、请求参数或凭据。

原生连接关闭后，`recovery.state` 为 `recovering`，`phase` 显示等待子进程关闭、退避或初始化。只有 Node 收到当前子进程的 `close` 事件才允许启动替代进程。`recovery.exit` 单独记录最终退出信息，保留 `recovery.disconnect` 的首因。5 秒内无法确认关闭，或恢复次数耗尽，状态为 `failed`，需本机操作者检查。恢复最多尝试 3 次，分别退避 0.5、2、5 秒。每次完整握手最多 15 秒，完成后还需通过启动时生成的已安装版本 schema 校验。单次握手成功后，连接须连续就绪 5 分钟，下一次断连时才重置预算，避免快速反复启动。

原生子进程发出 `exit` 时会立即关闭旧连接的写入口，恢复仍等待 `close` 确认。停止 Bridge 时立即取消恢复，并在 5 秒内等待正在启动的子进程交回及确认关闭。只有收到所有已持有子进程的 `close` 才报告停止成功。超时会报告停机失败并以非零状态退出，Bridge 仅尝试对尚未退出的自有子进程完成清理。

成功发布后，状态的顶层 `epoch` 更新，`recovery.previousEpoch` 保留旧代。恢复期间新的写入不会派发，旧代的 RPC 和审批只可读取原有安全终态。发布后，新的 HTTP 交换拒绝旧 epoch，先前已接收的交换仍绑定原代。原生连接恢复不重放旧写入、不自动接入或中断线程，也不自动批准请求。先用新 epoch 读取原生历史，只有确认线程为空闲或未加载后，才可显式调用 `thread/resume`。旧审批请求随 epoch 失效。

如果异常通知属于已接入的 Thread，且能按通知类型确认归属，Bridge 会在该 Thread 的事件流写入 `bridge/threadUncertain`。该 Thread 的 `codex_receive` 会携带 `threadFault`，跨过异常位置的游标同时得到 `gap: true`。该 Thread 在当前 epoch 仅可读取授权范围内的历史和已记录事件。尚未发往原生连接的写入会取消，已发出且未收到可靠回执的写入会立即返回 `unknown` 并释放本地等待。其他 Thread 可继续使用同一连接。

隔离会使待审批和文件预览失效。已确认归属且仍待回复的原生审批只收到固定的拒绝回包。原生请求已经结束、已发送过回包或结果不明时，不再发送第二次。原 epoch 的授权查询可以读取已保留的审批终态。原生请求关联达到容量时连接会关闭，仍待结束的 ID 不会被驱逐。

未登记的通知方法、归属不明或冲突的异常、异常的全局状态或原生请求结束通知，以及 JSONL 或进程连接错误会关闭原生连接。安装 schema 已登记但 Bridge 不消费的通知可继续通过。发现 Thread 隔离或连接关闭时，保留 epoch 和固定诊断，读取原生历史核实状态。旧游标、未知写入和审批只适用于原 epoch，不可重放。

编辑 `%LOCALAPPDATA%/CodexBridge/config.json` 或显式指定的配置文件，就能指定 Codex 可以操作的项目目录。目录授权由 Windows 本机配置。远程对话用 `cwd` 选择已授权的目录。

## 可选 Chrome MCP

先确认浏览器在哪里运行。ChatGPT 可能提供云端浏览器，桌面客户端可能提供内置浏览器。两者都不会让独立 CLI 获得日常 Chrome 的访问权。扩展需要另行取得目标配置和标签页的权限。Windows 上的 Codex 可选用独立配置的可见 `chrome_dedicated`，或在明确要求隔离且无需人工交互时选用 `chrome_headless`。遇到登录时暂停交给用户，切换配置前先征得授权。

`codex-bridge doctor` 的浏览器部分在本机只读执行 `codex mcp list --json`，报告标准条目缺失、禁用、冲突或已配置，以及可识别的本地入口是否存在。检查包版本，并核对 npm lock 中是否记录预期 registry 地址和完整性字段。它不认证已安装文件。条目与文件存在不代表原生已发现工具或浏览器健康。浏览器诊断不影响核心 doctor 退出码或 Bridge 启动。临时 npm 缓存中的入口可能失效。

复用匹配的已有配置，包括用户自行管理的 `http://127.0.0.1:<port>` Dedicated 附着方式，地址可以斜杠结尾。仅显式运行 Windows Doctor 时，对符合条件的附着端点做一次有界 `/json/version` 读取。`responsive` 只说明端点响应，profile 归属、原生 MCP 启动及浏览器操作需另行核实。遇到端口冲突时，在本机核对已有的 Dedicated 启动器或占用进程。保留禁用或自定义的同名条目。只有条目缺失时才考虑下面的预览。先准备已批准的本地 **chrome-devtools-mcp 1.14.0**，从已安装包的 manifest 取 bin 的绝对路径，避免依赖临时 npm 缓存。专用 profile 可沿用 `%LOCALAPPDATA%\CodexBridge\chrome-dedicated` 的目录约定，须与个人 Chrome 分开。隔离 POC 使用 Node 24.22.2 和 Chrome 158.0.8127.91，其他版本组合仍须核实。

以下命令供用户明确在本机执行。执行前用 doctor 或原生 CLI 重新核对同名条目，只执行缺失项。原生 `codex mcp add` 会替换同名条目。Bridge 不执行注册，也未提供原子防覆盖。

对于显式指定的 Dedicated 目录，doctor 会解析实际目录和已知个人 profile 根目录，包括 junction。指向个人根目录或其子目录的配置会标为冲突。尚未创建或无法核实归属的目录会保留并标为未核实。

```powershell
$n03Node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$n03Mcp = '<已批准的本地 chrome-devtools-mcp 1.14.0 包的 bin 绝对路径>'
$n03Chrome = Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'
$n03Profile = Join-Path $env:LOCALAPPDATA 'CodexBridge\chrome-dedicated'
codex mcp add --env CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1 chrome_dedicated -- $n03Node $n03Mcp "--executablePath=$n03Chrome" "--userDataDir=$n03Profile" --no-usage-statistics --no-performance-crux
codex mcp add --env CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1 chrome_headless -- $n03Node $n03Mcp "--executablePath=$n03Chrome" --headless --isolated --no-usage-statistics --no-performance-crux
```

普通浏览器任务默认 Dedicated。Headless 用于明确要求隔离且无需人工交互的任务。遵循用户的显式选择，不可用时询问后再切换。共享 Dedicated profile 的任务共享浏览器状态。隔离 POC 通过了 stdio 工具调用、Dedicated 合成标记重启保留及 Headless 状态隔离。原生 Codex 工具发现、端到端路由和真实站点登录仍待验收。桌面控制和可信人工凭据交接属于独立能力。

## 选择工作目录

首次使用 [Windows 安装指南](../README.zh-CN.md#安装)时，可省略配置文件。Bridge 创建 `%LOCALAPPDATA%\CodexBridge\workspace` 并以 `read-only` 启动。后台运行没有可见的 Bridge 控制台。

使用真实项目时，把 `allowedRoots` 设为 1 到 32 个已存在的绝对目录。`workspace-write` 和 `danger-full-access` 都要求显式列出目录。调用 `thread/start` 或 `thread/list` 时，通过 `params.cwd` 传入要使用的绝对目录。例如只授权 `D:/Worker` 时，`D:/Worker` 和 `D:/Worker/vextjs` 都可以作为工作目录。目录联接和符号链接按实际目标检查，目标必须位于授权根目录内。这份列表只限制会话工作目录的选择。`danger-full-access` 下，Codex 可使用当前 Windows 用户的文件和网络权限，包括访问列表之外的目录。

```json
{
  "allowedRoots": ["C:/path/to/project-a", "C:/path/to/project-b"],
  "sandbox": "read-only"
}
```

`config.example.json` 是高级模板，启用 `danger-full-access`，配置符合条件的请求自动审查，以及新会话的模型和推理等级。使用前，必须把 `allowedRoots` 中的 `C:/path/to/your/workspace` 替换为已存在的绝对工作目录。将 `tempArtifactsDir` 改成本机绝对路径，或删除该字段。省略 `codexExecutable` 时，启动器会自动查找。将填写后的模板复制到 `%LOCALAPPDATA%\CodexBridge\config.json`，或显式选择该文件。

运行 `codex-bridge config edit`，即可用记事本打开 `%LOCALAPPDATA%\CodexBridge\config.json`。用 `codex-bridge config edit --config <path>` 编辑其他文件，相对路径以调用目录解析。文件缺失时，1.1.2 在打开编辑器前写入高级模板，使用前请核对权限。源码候选创建 `{}`，保留默认只读工作区和 `high` 推理强度。已有文件原样打开，JSON 无效时也可直接修复。用 `codex-bridge configure` 设置 Tunnel 凭据。

用 `codex-bridge start --config .\config.json` 和 `codex-bridge doctor --config .\config.json`，显式选用当前目录的个人配置。省略该参数时只查 `%LOCALAPPDATA%\CodexBridge\config.json`，该文件不存在时使用内建只读默认值。显式路径缺失或选中的文件无效时启动失败。相对配置路径以调用目录解析，项目目录和自定义产物路径仍须为绝对路径。

用户数据根与规范配置路径决定实例，端口属于启动快照。配置发生变化时，status 报告不一致，start 保持原服务。用 restart 应用有效配置。JSON 损坏时，stop 和 autostart disable 仍可管理已验证的自有对象。

用户使用 npm 安装的 CLI，维护者也可从 checkout 使用源码启动器。有 Git 的部署身份检查继续生效。参见[包身份及隔离验收](#npm-包与维护者打包windows)。省略 `defaultModel` 时由 Codex 选择模型，省略 `defaultReasoningEffort` 时 Bridge 使用 `high`。启动器会自动查找 Codex 可执行文件。[配置模板](../config.example.json)

监听固定为 `127.0.0.1`。可选 `host` 须使用该地址。`port` 默认 `8765`，接受 1–65535。启动器通常自动查找 CLI，也可在 `codexExecutable` 指定本机可执行文件的绝对路径。

## 指定任务产物的位置

在选定的 Bridge 配置中设置可选的 `tempArtifactsDir`，使用本机绝对目录。

```json
{
  "tempArtifactsDir": "C:/path/to/artifacts"
}
```

`bridge/status.result.tempArtifactsDir` 显示全局根目录，未配置时为 `null`。配置后，通过授权校验的 `thread/start`、`thread/read` 和 `thread/resume` 成功响应会在 `result` 同级返回只读字段 `artifactDirectory`。同一原生 Thread 跨轮次和恢复复用该子目录，路径使用 Thread ID 的 SHA-256 前 24 位。获取元数据只计算建议路径，不建目录、授予权限、迁移旧文件或清理产物。

已加载的 Thread 可用 `codex_query` 读取，以下为工具入参示例。

```json
{
  "method": "thread/read",
  "expectedEpoch": "<当前 epoch>",
  "params": { "threadId": "<原生 Thread ID>", "includeTurns": false }
}
```

任务确实需要临时报告、预览、截图或日志时，在实际任务文本里写明保存位置。用户明确指定的路径优先。否则可使用返回的 `artifactDirectory`，例如「请将报告保存到 `<artifactDirectory>\report.md`，完成后核对文件并回传绝对路径。」`turn/start` 和 `turn/steer` 的输入按原文透传。按需建目录和写入仍受当前沙箱与审批策略约束。[Windows 真机写入和独立回读证据](https://github.com/devcodex-labs/codex-bridge/blob/main/docs/evidence/R2-verification.md#windows-temporary-artifact-handoff)

项目代码和需要随仓库交付的文件使用会话的 `cwd`。相对路径以该工作目录为起点，项目可以在 `AGENTS.md` 约定自己的交付路径。`CODEX_HOME` 用于 Codex 自己的配置和会话历史。[Codex 本机配置与历史](https://learn.chatgpt.com/docs/config-file/config-advanced)

## 选择沙箱模式

| 模式 | 适用场景 | 使用条件 |
| --- | --- | --- |
| `read-only` | 查询授权目录对应的 Codex 历史、运行只读任务、验证连接 | 默认模式。可以新建 Thread、启动 Turn 和读取事件，任务中的项目文件写入受沙箱限制。 |
| `workspace-write` | 在已授权的项目中修改代码并运行测试 | 必须显式列出 `allowedRoots`。当前 Bridge 实例中的项目共用这一模式，任务仍受 Codex 原生沙箱和审批策略约束。 |
| `danger-full-access` | 从指定工作目录发起任务，访问 Windows 当前用户有权读写的其他目录及工具 | 仅通过选定的本机 Bridge 配置显式启用，仍需列出会话工作目录。仅用于本人控制的私有连接。 |

要单独验证一个项目的写入，可以先只授权该项目目录。

```json
{
  "allowedRoots": ["C:/path/to/project-a"],
  "sandbox": "workspace-write"
}
```

如果 `C:\path\to\project` 是会话的工作目录，并且任务需要访问当前 Windows 用户权限范围内的其他目录，使用以下配置。

```json
{
  "allowedRoots": ["C:/path/to/project"],
  "sandbox": "danger-full-access"
}
```

在 ChatGPT 发起会话时使用 `cwd: "C:/path/to/project"`。此模式由原生 Codex 按当前 Windows 用户的权限运行，包含网络访问。

## 信任边界与安全诊断

单个可信的本机操作者拥有 Bridge 和共享的私有连接。Thread ID、Turn ID、游标与审批句柄用于关联请求，不提供逐 Chat 的身份或权限隔离。`allowedRoots` 核对会话的实际工作目录是否为授权根目录或其子目录。任务的文件与网络权限由 Codex 原生 sandbox 执行。read-only 限制任务写入，workspace-write 使用原生工作区权限与本机网络开关，full access 使用本机用户的文件权限与联网能力。新建与恢复使用固定的本机策略，原生回执与策略不符时 Bridge 拒绝接入。隔离的 0.169.1 Windows `unelevated` 探针中，网络开关为开、关时均访问到了受控回环端点。该探针不证明外部 HTTPS、DNS、TCP 或 elevated 后端的隔离效果。[原生 Windows 沙箱说明](https://learn.chatgpt.com/docs/windows/windows-sandbox)

历史发现按原生 `currentAccountOnly` 和精确 cwd 过滤。尚未接入的 Thread 需要在该原生列表中核验 ID。支持按 ID 查找时只查一次，旧 schema 最多查十页、每页一百，原生默认筛选可能省略已归档或非交互历史。`thread/loaded/list` 只返回原生已加载 ID 和 Bridge 已接入 ID 的交集。安装 schema 明确支持 `account/updated.reason=workspaceRoutingReady` 且内部 account/read 快照核对 ChatGPT authMode、匹配的 planType 和非空 userId 时，Bridge 保留当前 epoch 和已接入会话。同一 epoch 已核验过的 userId 必须继续匹配。核验最多等待五秒，关闭主动刷新 token。其他或无法核验的账户更新使旧游标、缓存读取和审批句柄失效，再由自有 App Server 恢复路径建立新 epoch。账户登录、登出及管理仍由本机 Codex 负责。已派发且结果不明的写入须本机核对，避免重放。

公开事件和原生历史均经过作用域与字段裁剪，省略审批详情、文件补丁、MCP 输入输出和部分命令元数据。命令输出和模型文本仍可能出现，脱敏是尽力处理。预览按 epoch、Thread、Turn 与句柄限定作用域。允许操作须在本机独立确认，后台用独立弹窗，前台用原终端。支持的原生 Plan 问答使用限定作用域的接收与回复工具。无法识别的实验请求走原生连接的失败关闭路径。 [问答回包格式](architecture.zh-CN.md#回答原生-plan-问题)

调用方以结果的 `state` 为准。`requestRejected` 表示本机拒绝该请求，`scopeRejected` 表示作用域陈旧或不获授权，`rpcBusy`、`nativeBusy`、`threadCapacity` 表示容量限制。通过作用域核验的原生失败会回传 `category: "nativeError"` 和安全数字码。`stage: "preflight"` 表示 Thread 核验失败，请求的操作尚未派发。无法证明作用域的 Thread 使用统一结果，省略可能透露记录是否存在的数字码。已授权 cwd 的 thread/list 在原生失败时保留安全数字码和 RPC ID，成功的空列表则返回空结果。无法核验的读取回执与意外异常分别使用固定诊断 `nativeResponseInvalid` 和 `bridgeError`。pending 可继续查询同一 RPC，unknown 应先核对，截断按响应内的指引继续。审批 forwarded 只说明回包已写入原生连接，任务是否执行以原生事件或历史为准。

## 配置审批、联网和新会话模型

| 字段 | 设置 |
| --- | --- |
| `approvalPolicy` | 默认 `on-request`，Codex 按需请求审批。显式设置 `never` 会关闭原生提示，需要审批的操作可能被拒绝。 |
| `approvalsReviewer` | 默认 `user`，由本机操作者确认。设为 `auto_review` 后，符合条件的请求由 Codex 原生审查代理处理，要求 `approvalPolicy` 为 `on-request`。 |
| `workspaceWrite` | 可选对象，仅用于 `workspace-write`。其中 `networkAccess` 是布尔值，默认 `false`。需要按原生策略联网时显式设为 `true`。 |
| `defaultModel` | 可选，只用于新建会话。使用 `model/list` 返回的 `model` 值。省略时由原生 Codex 选择。 |
| `defaultReasoningEffort` | 可选，只用于新建会话，省略时为 `high`。显式设置时，选择对应模型在 `model/list` 中的 `supportedReasoningEfforts[].reasoningEffort`。 |

以下示例启用原生自动审查并允许工作区任务联网。请替换占位目录。省略 defaultModel 时，模型和供应商由 Codex 原生配置选择。Bridge 对新 Thread 默认使用 high 推理等级，可通过 defaultReasoningEffort 显式覆盖。

```json
{
  "allowedRoots": ["C:/path/to/project"],
  "sandbox": "workspace-write",
  "approvalPolicy": "on-request",
  "approvalsReviewer": "auto_review",
  "workspaceWrite": { "networkAccess": true }
}
```

直接修改选定的 Bridge 配置中的审批字段。显式填写的 `approvalPolicy` 优先于新版默认值。原生自动审查可能批准或拒绝操作，ChatGPT 对 MCP 写工具的确认独立生效。[Codex 官方自动审查说明](https://learn.chatgpt.com/docs/sandboxing/auto-review)

模型供应商由 Codex 原生配置决定。运行在 `danger-full-access` 下时，配置中省略 `workspaceWrite`。在创建会话的返回结果中查看 `result.model` 和 `result.reasoningEffort`，可确认实际选用的值。

Windows 上使用 `workspace-write` 时，先在 Codex 原生配置中启用[受支持的 Windows 沙箱](https://learn.chatgpt.com/docs/windows/windows-sandbox)。原生 Codex 如果将会话降级为只读，Bridge 会拒绝把该会话作为可写会话使用。

### 在 ChatGPT 中为任务选择设置

调整 ChatGPT 推理档位不会改变设备模型、强度、Plan 或 Default 模式或任务绑定。优先按你最新的明确选择，其次沿用已确认的阶段设置。其余情况保留原 Thread 参数，新 Thread 使用设备默认值。无需因调整对话设置重发任务。

通过 `model/list` 选择模型及支持的推理强度。用 `turn/start` 发送 `model` 与 `effort`，设置用于当前 Turn 并成为同一 Thread 后续 Turn 的默认值。`turn/steer` 不修改它们。选择 Plan 前，先在 `bridge/status.methods` 中检查是否有 `collaborationMode/list`。上述本机模型偏好仍用于新建 Thread。[请求示例和模式行为](architecture.zh-CN.md#选择模型推理强度与协作模式)

## 在 ChatGPT 会话里处理审批

卡片优先使用 MCP Apps 初始化返回的宿主 locale，否则使用浏览器语言，非中文使用英文。可在 English 与简体中文间切换，当前请求、原生内容、表单输入和审批状态保持原样，无须重新加载。

1. 停止旧实例后，使用原配置运行 `codex-bridge start`。Bridge 沿用现有沙箱和审批人设置。`auto_review` 继续自动处理符合条件的请求。`approvalPolicy: never` 时关闭网页审批。启动器和手工入口均拒绝已停用的 `--web-approvals` 参数。
2. 部署更新后刷新 ChatGPT 私有插件。通过 `bridge/status` 核对 `browserApprovals: true`，确认 `codex_approval_card` 和 `codex_interaction_card` 使用 `ui://codex-bridge/approval-v4.html`，并核对 `codex_approval_read` 已注册。
3. 启动一项会触发原生审批的任务。ChatGPT 调用 `codex_receive` 获取待审批请求，再用对应的 epoch、Thread ID 和句柄调用 `codex_approval_card`。
4. 在卡片核对预览后点击「批准一次」，再在本机 Windows 桌面核对原生详情。托管模式下，在弹窗键入确认指令并点击 **Allow**。前台模式下，在 Bridge 控制台键入确认。关闭、取消、超时或本机确认通道不可用均不会批准。若原请求仍待处理，可以再次发起确认。
5. 如果卡片未加载审批详情，检查 ChatGPT 连接后点「重新查询状态」。这一步只读取详情。卡片显示「已过期」或「已处理」时，审批按钮不可用。看到「已批准」「已拒绝」或「已取消」表示对应回复已转发给 Codex，可用 `codex_receive` 或原生历史确认后续执行结果。
6. 如果卡片显示「提交结果未知」，点「重新查询状态」或回到会话查看原生历史。即使查询时请求仍待处理，卡片也会禁用再次提交。

Bridge 使用已安装 Codex 的非实验 schema 校验原生请求、通知及回包。四类请求复用同一张卡。卡片在 MCP Apps `2026-01-26` 握手完成后才处理请求，绑定宿主父窗口及握手来源。opaque origin 仍校验父窗口及 `"null"` 来源，发送目标使用浏览器支持的通配值。Bridge 重启或 epoch 变化会使旧请求失效。

| 原生请求 | 卡片与回复 |
| --- | --- |
| `item/commandExecution/requestApproval` | 展示操作位置，网络请求另展示原生主机及协议。按原生可用决定与本机策略提供单次批准、拒绝或取消。网络单次批准要求本机已允许联网。附加权限、不可核验的环境或内容仅提供原生可用的拒绝选项。 |
| `item/fileChange/requestApproval` | 按同一 epoch、Thread、Turn 和 item 关联原生 `item/started.item.changes` 或 `item/fileChange/patchUpdated.changes`，展示路径及变更类型，完整补丁由本机确认时核对。原生新增或删除请求明确包含空字符串 `diff` 时，卡片显示空文件及变更类型。缺少完整补丁、超过预览限制、脱敏、item 已结束或请求含 `grantRoot` 时仅可拒绝或取消。补丁更新后，必须刷新卡片并核对最新版本才能批准。Bridge 在写入原生管道前再检查一次。 |
| `item/permissions/requestApproval` | 展示权限请求类别和 `turn` 范围。V1 禁止额外授予权限，所以当前只提供拒绝，由 Bridge 构造 `{permissions:{},scope:"turn"}`。原生 schema 还定义 `session`。 |
| `mcpServer/elicitation/request` | 按下表展示受支持的非敏感表单或 URL 限制状态。批准、拒绝或取消通过 `action` 回复。 |

`writeStdin` 与 `humanCommand` 分别显示为终端输入审批和人工命令确认。0.169.1 的 `writeStdin` 请求没有可核验的完整输入字段。`terminalInteraction` 的 `stdin` 通知没有可绑定该审批回调的 `approvalId`。`humanCommand` 需要 Bridge 当前未协商的 `requiredHumanApproval`。这两种请求仅提供原生可用的拒绝选项。

Elicitation 模式如下。四类回包均使用 Codex 原始 JSON-RPC ID。

| 模式 | 卡片与回复 |
| --- | --- |
| `form`、`openai/form`、`openaiForm` | 支持顶层对象及字符串、数字、整数、布尔、单选枚举和多选枚举。原生 schema 允许为 `null` 的可选字段按缺省处理，保留原始请求和非空约束。批准返回 `{action:"accept",content:{...}}`。卡片省略预填默认值。空表单使用 `content:{}`，应用访问授权等表单仍须本机确认。超出表单子集时可拒绝或取消。 |
| `url` | 仅可拒绝或取消。当前没有可验证的外部授权交接。 |

已认证 MCP 客户端可读卡片的有界摘要。卡片省略完整命令、补丁、权限细项、URL 和表单默认值。完整适用的原生内容在本机确认窗口核对。两种回复入口均执行相同的表单和预览校验。

原生历史无法可靠地将 MCP 工具项与某次 URL 授权关联。模型可见的 MCP 工具项仅包含类型、关联 ID、状态和时间，工具进度仅包含关联 ID。参数、结果、进度正文和原生错误明细均从公开事件、查询及重读结果省略。

当原生 schema 声明布尔能力 `mcpServerOpenaiFormElicitation` 并具备 elicitation 请求和回包时，Bridge 通过该 legacy opt-in 声明 `openai/form`，保持 `experimentalApi:false`。两类 MCP 卡片的拒绝和取消均返回 `content:null`。

V1 禁止额外权限、会话级批准和持久策略修改。实验性 `openai/userVerification` 需要 App Server 的原生设备证明。Bridge 拒绝该模式及未知模式。`item/tool/requestUserInput` 走独立问答流程，旧版 `applyPatchApproval` 和 `execCommandApproval` 留在当前四类审批范围之外。

### 本机验证与真实客户端验收

以下是历史审批验证记录，测试数量对应当时的 checkout，早于 `npm test` 成为统一全量入口。Windows 上使用本机 Codex CLI 0.169.1 生成非实验 schema。JSONL fixture 核对实际发送的初始化字段，模拟 MCP Apps 宿主覆盖错误版本、握手前消息、来源隔离及配对签名。独立的 `unelevated` 临时配置通过四种原生启动检查，测试止于初始化和 Thread RPC，没有启动模型 Turn 或实际批准操作。

| 检查 | 通过 / 失败 / 跳过 | 退出码 |
| --- | --- | --- |
| `node --check`（含卡片内联脚本） | 12 / 0 / 0 | 0 |
| `git diff --check` | 1 / 0 / 0 | 0 |
| `npm test` | 3 / 0 / 0 | 0 |
| `npm run test:mcp` | 1 / 0 / 0 | 0 |
| `npm run test:core`（含本机 schema） | 58 / 0 / 0 | 0 |
| `npm run test:integration`（默认） | 7 / 0 / 5 | 0 |
| integration（隔离 Windows 原生启动） | 11 / 0 / 1 | 0 |

H05 无副作用命令未产生人工审批，H07 本机 TTY 正向验收并入 H05 延期。远程卡内独立批准（R08-B）仍阻塞。URL elicitation 当前仅限拒绝或取消，HTTPS 授权交接不属于现行流程。详见[当前支持矩阵](support-matrix.zh-CN.md)。

## 生效和验证

1. 先核对在途任务和挂起审批。按原配置停止旧实例。托管模式用 `codex-bridge stop`，前台模式在原终端按 Ctrl+C。保存新配置后重新执行 `codex-bridge start`。
2. 核对配置中的 `allowedRoots` 或默认工作区，按同一配置用 `codex-bridge status` 和 `codex-bridge doctor` 检查就绪状态与沙箱。
3. 在 ChatGPT 中用 `codex_query` 调用 `bridge/status`，确认 `ready: true` 和已配置的字段。`tempArtifactsDir` 显示临时产物根目录，省略时为 `null`。`workspace-write` 还会显示 `workspaceWrite.networkAccess`。后续请求使用新的 `epoch`。
4. 用 `thread/list` 查询所选目录。结果为空只说明没有可见的匹配记录。回查旧任务时，核实原设备、绑定和范围内的原生历史。启动只读检查前，先确认宿主允许 `codex_call`，再执行一次[首条任务](#在-chatgpt-中连接-codex-bridge)，核实输出、终态和退出码。

```json
{
  "method": "thread/list",
  "expectedEpoch": "<bridge/status 返回的 epoch>",
  "params": { "cwd": "C:/path/to/project-a", "limit": 10 }
}
```

## 升级和移除

请按版本选择 [npm 升级](../README.zh-CN.md#npm-upgrade)、[候选版更新](../README.zh-CN.md#candidate-update)或[历史 1.1.0 回退示例](../README.zh-CN.md#110-升级与回退)。备份配置，沿用原用户、数据目录和 Tunnel 凭据。回退至 1.0.6 时恢复不含 `threadReleaseThreshold` 的兼容配置。[Windows 宿主验收范围](support-matrix.zh-CN.md#stable)

更换版本前，记录当前可用的 Bridge 和 Codex CLI 版本，完成或核对待处理的原生操作，按原配置运行 `codex-bridge stop`。前台模式在原终端按 Ctrl+C。执行 `npm install -g @devcodex/codex-bridge@latest` 升级，再使用原配置运行 `codex-bridge start` 和 `codex-bridge doctor`。源码维护者可回到记录的 checkout 和匹配的 CLI。详见[构建身份说明](architecture.zh-CN.md#构建身份和升级)。新的 Bridge epoch 会使旧游标和审批失效。恢复任务或处理结果未知的写入前，先读取原生历史。

移除前将需保留的私有 `config.json`和产物保存到 checkout 之外。停止相关进程后，移除不再使用的 checkout 与依赖目录。%LOCALAPPDATA%\CodexBridge 下的启动器缓存、保存的凭据及默认工作区应分别处理，保留所需任务数据。Codex CLI、本机 Codex 配置及历史和上游私有 Connector 按其各自流程管理。

## N07 外部依赖与健康诊断

Windows 源码版需要 PowerShell 7.2+、Node.js 22.13+、npm、已安装并可用的 Codex CLI。通过私有 ChatGPT Connector 访问还需要授权的 Secure MCP Tunnel。Chrome 浏览器、Chrome DevTools MCP 和 Windows MCP 是可选能力，诊断失败不会改变核心 doctor 的退出判定。

`codex-bridge doctor` 分别显示 Tunnel 固定版本的缓存摘要、本机进程路径证据和本机 `/readyz`。缓存可能缺失、匹配、不匹配或未知；就绪要求 IPv4 回环 TCP 监听者在请求前后保持相同 PID 和启动时间，并核对实际可执行路径、固定缓存摘要及进程启动范围。归属有歧义或证据无从读取时，就绪状态未知。HTTP 200 本身不足以证明就绪。只读 Connector 请求用于单独核对远端连通性。缓存或摘要异常时，先核对已批准的 Runtime 及对应手工处置。doctor 不会下载、修复或重启。

Chrome 检查沿用 N03。临时 npm `_npx` 缓存可能被清理。入口丢失时，从用户已批准的固定版本安装选择持久入口，保留现有条目与 Dedicated 专用 profile。Windows MCP 只读取 native CLI 的配置清单和可识别的本机 uv 包元数据。裸命令的解析只反映诊断进程的 PATH；自定义入口或缺少对应证据时，版本保持未知。优先核对用户原有安装和启动环境，再决定是否手工指定绝对路径。本机可见的版本和缓存元数据不能认证软件供应链，也不能证明实际工具调用可用。

配置、入口、启动、原生发现和实际操作是不同状态。N04 已验证一次合成 WinForms 窗口的原生 `App` 启动及模型选路，窗口内操作和通用选路延期。H06 仍延期，固定端口 9222 的运行配置文件归属未证实，原生工具没有端点覆盖参数。详见[支持矩阵](support-matrix.zh-CN.md)。


## npm 包与维护者打包（Windows）

用户安装请参阅 [npm 安装](../README.zh-CN.md#安装)。以下离线打包说明供维护者复核发行资产。

安装后运行 `codex-bridge --help` 获取统一命令契约。源码和 npm 安装版使用同一解析器。文件名以短横线开头时，给相对路径加 `.\` 前缀。

在源码 checkout 运行 `node scripts/prepare-package.mjs <新暂存目录>`，目标须在 checkout 之外，先在新暂存目录针对固定 npm registry tarball 执行 `npm ci --omit=dev --ignore-scripts --no-audit --no-fund`，再执行 `npm pack --offline --ignore-scripts`。npm 将暂存目录中的生产依赖一并打包。应使用全新隔离前缀离线安装复核候选包。准备脚本按允许清单复制文件，由源码锁逐字节生成 npm-shrinkwrap.json，保留所有解析版本，并生成 package-integrity.json，记录格式、版本、构建基线及每个包文件的 SHA-256。正式构建基线为干净且核验过的版本提交。相同文件可复现同一份清单。包内匹配与外部来源证明独立，本地包身份仍将来源标为不可验证。npm 的来源证明与本地匹配独立。

安装版核对包内锁定依赖的名称、版本和解析路径。缺失、不一致或布局无法核实会停止启动，由用户通过 npm 修复。核验覆盖清单中的包文件与锁定 bundle 的依赖名称、版本和解析路径，对依赖文件级篡改有已知限制。匹配包返回 `package-match`、`source: unverified`、`commit: null`。清单内基线是标签，外部来源需独立核验。doctor 区分 package-match 和 Git clean，并继续核对运行与预期包身份、原生身份和 Tunnel 实际就绪。用户数据仍使用现有根目录及固定 Tunnel Runtime 缓存/初始化流程。升级或卸载前由用户择机停止对应进程，再使用 npm 标准升级或卸载，保留 %LOCALAPPDATA%/CodexBridge、选定配置和产物。R10 实测了隔离 Windows 离线安装及 shim、单独的只读解包运行（合成回环模型）和隔离卸载（保留合成用户数据）。这些试次不证明最新包全局运行或真实旧版升级。Ubuntu 启动器及其前提见 [Ubuntu 指南](ubuntu-workspace.md)。

### Windows 可选的托管 Dedicated Chrome

多个独立 MCP 会话可共享同一个 Chrome 和持久 Profile。可选 Bridge 持有或兼容旧版计划任务，窗口可以跨 Thread、MCP 或 App Server 退出继续运行。首次浏览器工具调用才启动 Chrome。浏览器关窗或上游 MCP 重建后，先调用 `list_pages`，再使用重新获取的页面或元素标识。取消只停止本次请求链路，已发出的操作可能已生效。适配器不会重放操作。单条 MCP stdio 消息最多 8 MiB（含 Base64 等编码），超限时返回错误。如需减小截图，可截取较小范围或使用压缩格式。标签页、Cookie 和站点存储会共享。

已配置托管 `chrome_dedicated` 时，正常 `npm run start` 即可观察同轮标签关联。任务用新的 `isolatedContext` 调用 `new_page`，再对该页的明确 `pageId` 调用 `take_snapshot`。若原生事件保留适配器元数据，`codex_receive`（`detail: "all"`）的 `item/completed` 可在 `params.item.pageObservation` 显示 `created` 或 `sameTab`，仅关联本轮最近一次创建。适配器内部的结构化响应计入 8 MiB 限制。缺少标记时关联未知。同一标签可以换文档，标记无法证明页面安全、独占或本人授权。

仅在本人授权分享公开文档时，原任务可在创建后 60 秒内调用 `handoff_page`，带原 `pageId`、新的 `requestKey`（UUID）和 `publicDocument: true`，等待工具返回。限新建独立上下文中的公开静态 HTTP(S) 网页，不能用登录页、凭据、私密数据、带查询参数的链接、跳转、脚本、嵌入页面、图片或表单。页面必须保持可见且未滚动。仅允许页面内原生折叠区、表单外的复选框和单选框。服务端只改变展开或选择状态，不派发通用输入、提交或跳转。无法从网页结构判断任意文字的保密性，分享前须独立确认内容可公开。

原生确认仍由本人处理。原轮 v2 进度卡首读、手动刷新或 60 秒可见刷新可发现请求。也可用原线程 `codex_receive` 返回的 `pageRequest.scope` 打开 `codex_page_card`。任选一个入口，接管前可取消，接管后才显示左上方最多 720 × 540 CSS 像素的真实画面。可逐次选择可见控件、核对回图并交还。绑定后等待接管最多 150 秒，控制最多 90 秒、12 次操作，自工具到达转发器起总计最多 220 秒（先到为准）。上游超时可能更短，关卡后最迟到期释放。原任务核对回执和同页快照后再继续，未知不重试。

普通直连保留原用途，不提供 `handoff_page`。`--browserUrl` 即使指向回环，也不能证明浏览器由本项目启动、使用指定专用 Profile 或受同一标签锁保护。仅为 Bridge 子进程替换 MCP 命令无法补齐这些证明，也不能约束其他直连客户端。托管入口拒绝 `_npx`、`npm-cache` 中的程序。

迁移需本人确认保留原配置，再按下方托管说明注册并让 Codex 使用本版转发器。同路径升级已托管的条目无需重新注册计划任务。所有相关旧会话退出后，从独立终端用原配置 `npm run restart`，刷新网页连接并在新任务核对 `handoff_page`。普通启动不修改 Codex 配置。若限定工具清单，须允许 `new_page`、`handoff_page` 和 `take_snapshot`。若原生工具超时过短，可由本人在现有 `[mcp_servers.chrome_dedicated]` 中设置 `tool_timeout_sec = 300`，保留原审批策略。

交接前须在页面创建资格有效时取得标签锁。Bridge 从原生 `item/started` 起等绑定最多 55 秒（可能含审批），转发器从收到 `tools/call` 起等通道和标签占用最多 18 秒。两者分别计时，不能相加。绑定成功后即改用上述接管等待期限，55 秒与 18 秒不会继续倒计时。超过任一前置期限就停止，刷新卡片不会重新授权。

验证时用事先确认的公开静态说明页（直达、无片段、无外链样式或动画），让两个折叠标题和表单外选框位于左上角。依次展开第二项、勾选、交还，让原任务对原 `pageId` 调用 `take_snapshot` 核对内容及勾选状态。最多 32 个候选控件，单帧 PNG 编码上限 128 KiB。缺少条件时停止，不换页重试。

实时事件、Windows 进程归属、原文档或短期凭据缺失时停止。授权限单人可信连接上的本次持卡者，无法验证聊天或个人身份。图片和一次性凭据只经组件元数据传递，宿主隔离与留存仍需核实。

托管转发器提供进程内的 `pauseManagedPage`，仅限本连接新建的独立单页，创建后 60 秒内可交出一次。所有转发器需使用同一受保护注册目录和新版代码。各连接的 `pageId` 可以不同。转发器核对 Chrome 标签、上下文和文档代次，用短期 `.managed-tab.*` 文件协调在途调用。有冲突即拒绝，不排队重放。暂停期间，`list_pages` 仅列出已核实的其他上下文页面。可显式选择和读写这些页面，也可用 `background: true` 在默认或全新上下文开页。目标不明、抢前台、跨页影响不明的调用会被拒绝。交还、断开或到期释放，换文档使原凭据失效。此内部接口没有开放给模型，不授予人工操作权限，不约束外部 CDP 客户端。

#### 由 Bridge 持有，无须 Chrome 计划任务

使用当前交互用户、默认用户数据目录和一个 Windows Bridge。Bridge 按需启动持有进程，替换 App Server 不会替换持有进程。完整停止或重启 Bridge 会结束该 Job 内的托管浏览器，未保存的页面可能丢失，请先保存工作。磁盘数据保留。无需修改 Bridge 自启动。先关闭原专用窗口，退出使用它的直连客户端。停用旧启动入口，避免其他客户端绕过转发器。

可直接复用经批准、路径稳定、依赖自包含的 Chrome DevTools MCP 1.14.0，无须全局安装或重新下载。如果只有已核实来源的缓存包，先按下例保护新目录，再由本人将完整包目录无链接地复制到新建的私有 `$dir\node_modules\chrome-devtools-mcp`。不直接执行缓存或临时测试副本。注册核对清单、入口、权限和整包摘要，拒绝内容不符、缺文件或公共可写的副本。摘要一致不能证明发布者身份。

在源码根目录用 PowerShell 选择空闲的回环端口，填写 `$package`。仅在明确采用下列已有专用目录时保留 `profile`，省略则创建新私有 Profile。拒绝个人目录、路径重定向、占用冲突和不安全权限。仅当本人接受本机 Codex 沙箱用户已能读取该专用目录时，才在 `profile` 旁增加 `allowSandboxRead = $true`，仅容许本机 `CodexSandboxUsers` 组继承的只读和执行权限。不授予新权限，不改原 ACL。独立接管上下文不会继承普通任务登录态。

```powershell
$dir = Join-Path $env:LOCALAPPDATA 'CodexBridge\managed-chrome\worker'
New-Item -ItemType Directory -Path $dir -ErrorAction Stop | Out-Null
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
icacls.exe $dir /inheritance:r /grant:r ('*'+$sid+':(OI)(CI)F') '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'
if ($LASTEXITCODE) { throw 'Unable to protect the new worker directory' }
$config = Join-Path $dir 'managed-chrome.json'
$dedicated = Join-Path $env:LOCALAPPDATA 'CodexChromeMCP\profiles\dedicated'
$package = '<approved stable node_modules\chrome-devtools-mcp directory>'
$bin = Join-Path $package 'out\Default\gen\src\bin\chrome-devtools-mcp.js'
[IO.File]::WriteAllText($config, (@{
    owner = 'bridge'
    chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
    port = 19222
    mcp = $bin
    profile = $dedicated
} | ConvertTo-Json))
npm run chrome-dedicated -- register --config $config
if ($LASTEXITCODE) { throw 'Registration refused' }
npm run chrome-dedicated -- status --config $config
$cli = (Resolve-Path .\scripts\cli.mjs).Path
'args = ' + (ConvertTo-Json -Compress -InputObject @($cli,'chrome-dedicated','mcp','--config',$config))
```

本人在本机保留原注册。进入实际生效的 Codex 配置，保留 `[mcp_servers.chrome_dedicated]` 的 Node 绝对路径和其他设置，仅将原直连 `args` 换成上面打印的一行，保留审批和超时策略。安装版使用已安装的 `scripts/cli.mjs` 绝对路径，把 `npm run chrome-dedicated --` 换成 `codex-bridge chrome-dedicated`。程序不会自动改 Codex 配置。原 Bridge 安全停止后，正常 `npm run start`，使用新的 MCP 会话。首次配置后已运行的 Bridge 需要重新加载。

替换 App Server 后先调用 `list_pages`，用原 `new_page` 或 `list_pages` 的 `tabRef` 对应新 `pageId`，只读复核文档。不能按 URL 猜测或复用旧元素、凭据和授权。缺失、歧义、暂停时过滤或超过 64 页时不能据此确认连续性。标签标识不提供接管授权。

回退时先保存工作并在安全时段停止持有方 Bridge，运行 `npm run chrome-dedicated -- unregister --config $config`，恢复原 `args` 并使用原启动入口。保留 Profile 和登记记录，重新注册同一份定义可恢复托管。

#### 兼容旧版计划任务（三字段配置）

使用新建的私有目录、未占用的回环端口，以及临时 npm 缓存之外已批准安装的 Chrome DevTools MCP 1.14.0。明确选择迁移前先保留原条目与 Profile。新 Profile 从空白开始，既有登录状态不会自动导入。目录及计划任务仅授权当前 Windows 用户、SYSTEM 和管理员。使用此模式需要信任本机的 CDP 访问边界。

```powershell
$dir = Join-Path $env:LOCALAPPDATA 'CodexBridge\managed-chrome\dedicated'
New-Item -ItemType Directory -Path $dir -ErrorAction Stop | Out-Null
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
icacls.exe $dir /inheritance:r /grant:r ('*'+$sid+':(OI)(CI)F') '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'
if ($LASTEXITCODE) { throw 'Unable to protect the Dedicated directory' }
$config = Join-Path $dir 'managed-chrome.json'
[IO.File]::WriteAllText($config, (@{
    chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
    mcp = '<absolute installed chrome-devtools-mcp bin from its manifest>'
    port = 19222
} | ConvertTo-Json))
codex-bridge chrome-dedicated register --config $config
codex-bridge chrome-dedicated status --config $config
# 仅预览。明确决定添加或替换原条目后再执行。
# codex mcp add chrome_dedicated -- <absolute-node.exe> <absolute-Bridge-scripts\cli.mjs> chrome-dedicated mcp --config $config
```

注册和 Doctor 均不启动 Chrome。回退时恢复原 Codex 条目，关闭托管 Chrome 窗口，再运行 `codex-bridge chrome-dedicated unregister --config $config`。注销验证并删除计划任务，保留新 Profile。Chrome 或上游 MCP 文件缺失时，仍可注销归属明确且闲置的任务。浏览器或启动方仍在运行时会拒绝注销。卸载或更换 npm 安装路径前先关闭 Chrome，再从旧安装注销。需要时从新路径注册。npm 卸载不会移除 Windows 计划任务或 Profile，同路径升级保留注册。原有外部附着、Headless、自定义及禁用条目沿用现有行为。
