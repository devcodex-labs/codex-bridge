# 在 Ubuntu 上使用 Codex Bridge

[English](en/ubuntu-workspace.md) · [支持矩阵](support-matrix.zh-CN.md)

启动器面向 Ubuntu Server 和 Desktop 22.04、24.04 LTS。后台服务取决于本机 systemd 用户管理器和 linger 设置。自动回归测试无法确认某一主机在最后一个 SSH 会话注销后持续运行，或连通 ChatGPT。

## 环境要求

- Node.js 22.13 或以上、npm，以及已登录的 Linux 原生 Codex CLI。可以先安装官方版本，也可在交互终端由 Bridge 安装。
- 系统提供 `flock`、`unzip` 和 `tar`。Bridge 校验固定版本的 OpenAI Tunnel Runtime 并安装到本地缓存。
- 后台运行需要 `systemctl --user` 可用，且 `loginctl show-user "$(id -u)" --property=Linger --value` 返回 `yes`。获授权的本机用户或管理员可执行 `loginctl enable-linger`。启用 linger 后，用户管理器可在最后一个 SSH 会话结束后继续运行服务。前台可在没有用户管理器时运行。

WSL 中的 Linux 启动器使用同一套用户服务。[微软文档](https://learn.microsoft.com/en-us/windows/wsl/systemd)说明，仅靠 systemd 服务无法让 WSL 实例持续运行。启用 linger 也无法阻止宿主停止发行版。重连后请重新核实实例状态。

在 Ubuntu 或 WSL 中执行 `npm install -g @devcodex/codex-bridge`，再用 `codex-bridge --version` 核对版本。下文使用安装后的 `codex-bridge` 命令。

从 Git 仓库根目录先执行 `npm ci`。启动用 `npm run start`，前台用 `npm run start -- --foreground`。已有独立配置时可用 `npm run status -- --config "./bridge-config.json"` 查询。[源码命令](../README.zh-CN.md#commands)

在 Linux x86_64 或 arm64 上，交互执行 `codex-bridge start` 或 `codex-bridge configure` 时，如果缺少原生 Codex，Bridge 会询问是否安装固定版本。在 `[y/N]` 提示下回车默认不安装，输入 `y` 后从 GitHub Releases 下载，校验压缩包和可执行文件，将验证后的文件保存在用户数据目录并显示绝对路径。在 WSL 中，如需登录，请以 WSL 用户身份运行该 Linux 可执行文件并传入 `login`。无人值守命令可使用已有安装或已验证的缓存。也可用 `codexExecutable` 显式指定绝对路径。 [官方 Codex CLI](https://github.com/openai/codex#installing-and-running-codex-cli)

## 首次连接

1. 在 [Platform Tunnels](https://platform.openai.com/settings/organization/tunnels) 选择已获 [Secure MCP Tunnels](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) 授权的组织和项目。创建或选择 Tunnel，复制 `tunnel_...` ID，将 Tunnel 关联到目标 ChatGPT 工作区。建立连接的用户需要目标 Tunnel 的 **Read + Use** 权限。
2. 在组织的 [API keys](https://platform.openai.com/settings/organization/api-keys) 创建 **Restricted** Runtime Key，只授予 **Tunnels Read + Use**。密钥对应主体也须有目标 Tunnel 的相应权限。使用独立 Tunnel，或确认该 Tunnel 的其他 Runtime 均已停止。同一 Tunnel 的 Runtime 共享轮询队列。
3. 首次只读验证可不建配置，已有配置请先核对权限。执行 `codex-bridge start`，没有已保存的凭据时会引导配置。也可用 `codex-bridge configure` 为已停止的实例设置或更换凭据。确认使用独立 Tunnel 或同一 Tunnel 的其他 Runtime 均已停止，在该提示下键入小写 `yes`，然后在本机输入 Tunnel ID 和以 `*` 遮罩显示的 Runtime Key。启动器验证轮询、清理临时进程及监听后保存凭据，再继续启动 Bridge。非交互运行 `codex-bridge configure` 时，在本机提供完整的 `CONTROL_PLANE_TUNNEL_ID` 和 `CONTROL_PLANE_API_KEY` 环境变量对，并确保满足后台运行条件。
4. 用 `codex-bridge status` 和 `codex-bridge doctor` 检查本机状态。CLI 分别报告 Bridge/native、Tunnel 本机就绪和 OpenAI 轮询。

### 在 ChatGPT 中连接 Codex Bridge

在 ChatGPT 网页版切换到目标工作区，打开 [Plugins](https://chatgpt.com/plugins)。当前流程无需开启 Developer Mode。若仍显示旧版 **Apps** 界面，请参阅 OpenAI 帮助。

1. Bridge 运行后，选择 **+** → **Add custom MCP server**。名称示例为 **Codex Bridge (private)**，描述示例为「在已授权的项目目录使用本机 Codex」。
2. 将 **Connection** 设为 **Tunnel**。选择已获授权的 Secure MCP Tunnel，或在 Tunnel 字段填入实际 `tunnel_id`（`tunnel_<your-id>` 是占位符）。认证选 **No authentication**。Runtime 为工具发现和调用附加 `X-Codex-Bridge-Token`，本机 Bridge 会校验。
3. 阅读并接受风险提示后，选择 **Create as a plugin**。检查工具，并按工作区要求启用插件。打开新对话，选用该插件，或在支持时通过 `@` 提及它。请 ChatGPT 使用该插件实际发现的状态工具调用 `{"method":"bridge/status"}`。工具列表提供 `codex_runtime_query` 时使用它。预期返回 `ready: true`。本机 `codex-bridge doctor` 通过不能验证 ChatGPT 连接。

Runtime Key 只在本机 Bridge 的 `start` 或 `configure` 流程中输入，避免填入 ChatGPT、发送到聊天或放入截图。ChatGPT 中使用 Tunnel 字段，本机 Bridge 保持回环监听。不要在 ChatGPT 填 localhost URL 或开放公网端口。

Business 由管理员或所有者创建和发布。Enterprise/Edu 的管理员和所有者可以创建、测试，管理员可用 RBAC 授权成员创建。Pro 只支持 read/fetch。完整 MCP 工具需要 Business、Enterprise 或 Edu，并受账号和工作区当前权限约束。

[完整连接与排错指南](windows-workspace.md#首次连接) · [OpenAI 自定义 MCP 帮助](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

看到 `ready: true` 后，请 ChatGPT 在允许的工作区仅运行 `printf '%s\n' BRIDGE-HELLO`。核对原命令输出与该轮完成回执。若缺失，先查原任务。

## 配置与服务命令

在 ChatGPT 中通过卡片顶部 **刷新进度** 原地读取原 Turn。宿主支持卡片消息时，底部按钮请求正文汇报。宿主须只读处理，禁止新增卡片或 Turn。实际送达及工具轨迹需在所用宿主核实。跟进时沿用原项目和任务键。 [宿主路由与进度](architecture.zh-CN.md#chat-只读进度)

默认配置为 `~/.local/share/CodexBridge/config.json`。文件缺失时使用专用 `workspace/` 和只读策略。`codex-bridge config edit` 支持单个本机 `VISUAL` 或 `EDITOR` 可执行文件，也会查找可用终端编辑器。文件缺失时，1.2.0 创建 `{}`，1.1.2 写入完全访问的高级模板，启动前务必检查。两者均不覆盖已有文件。若自行使用高级示例，请将 `allowedRoots` 和指定的产物目录改为本机绝对路径，并核对模型与审批设置。Thread 可以使用列表中的根目录，或实际路径位于其中的子目录。`danger-full-access` 授予当前用户的文件及网络访问能力。

实例相关命令始终使用同一配置，例如 `codex-bridge status --config ./bridge-config.json`。相对路径从调用目录解析。`codex-bridge status` 对比当前配置和运行快照。核对进行中的任务和审批后，用 `codex-bridge restart` 应用有效的配置变更。用 `codex-bridge stop` 结束所属后台实例，用 `codex-bridge logs` 查看近期生命周期事件。

systemd 用户服务可用且已启用 linger 时，`codex-bridge start` 和 `codex-bridge configure` 使用后台服务，启动成功后可以关闭终端。任一条件不满足时，交互终端会询问是否改用前台 `[Y/n]`，直接按 Enter 默认同意。非交互启动会报告具体缺少的条件。也可用 `codex-bridge start --foreground` 直接选择前台。前台运行时请保持终端打开，在同一终端按 Ctrl+C 停止。前台可请求独立 TTY 确认。后台无本机人工确认通道时，可以拒绝或取消人工审批。Plan 问答仍可进行。

需要出站代理时，在首次启动验证凭据、执行 `codex-bridge configure` 或前台运行所用的终端环境中设置 `HTTPS_PROXY`。后台服务从 systemd 用户管理器的环境读取代理，终端里的 `export` 只对该终端及其子进程有效。Bridge 向 Tunnel Runtime 传递 `HTTP_PROXY`、`HTTPS_PROXY` 和 `NO_PROXY`，每项优先取非空的大写值，再取小写值。Runtime v0.0.21 使用 Go 的 HTTP 传输语义，支持 HTTP、HTTPS 和 SOCKS5 代理 URL。

任务网络权限已开启且启动环境中的代理 URL 不含凭据时，Bridge 默认向原生 Codex App Server 和任务 Shell 传递代理，Git 和 curl 等工具可继承这组变量。现有的 Codex Shell 环境策略仍然生效。启动环境中的 `NODE_EXTRA_CA_CERTS` 也会传递给 Node.js 子进程，供 npm 等工具校验 HTTPS。`danger-full-access` 允许任务联网，`workspace-write` 需要启用 `workspaceWrite.networkAccess`。设置 `"nativeAppServerProxy": false` 可关闭 Bridge 向 App Server 和任务传递代理。

如果 App Server 需要使用含凭据的代理，或者任务的网络权限关闭，可以显式设置 `"nativeAppServerProxy": true` 供模型连接使用。Bridge 在内存中传递代理值，并在新建或续接 Thread 时从任务 Shell 环境中排除这组变量。使用仅 App Server 的代理时，请移除 `shell_environment_policy.set` 中冲突的代理项。代理配置变更需要重启 Bridge。

`codex-bridge autostart enable` 登记用户管理器启动时运行。`codex-bridge autostart status` 查询登记，`codex-bridge autostart disable` 取消登记。登记操作不改变当前服务运行状态。卸载前，对同一实例执行 `codex-bridge autostart disable` 和 `codex-bridge stop`。需要保留配置、凭据或工作区时，保留本机数据目录。

## 升级与回退

请按版本选择 [npm 升级](../README.zh-CN.md#npm-upgrade)、[1.2.0 的 CLI 更新](../README.zh-CN.md#candidate-update)或[历史 1.1.0 回退示例](../README.zh-CN.md#110-升级与回退)。备份配置，沿用原用户、数据目录和 Tunnel 凭据。回退至 1.0.6 时恢复不含 `threadReleaseThreshold` 的兼容配置。前台模式在原终端按 Ctrl+C 停止。[Ubuntu 验收范围](support-matrix.zh-CN.md#stable)

## 排错

- 用 `codex-bridge doctor` 检查包完整性、Codex、配置、端口、凭据、systemd 与 linger，用 `codex-bridge logs` 查看生命周期事件。用户管理器不可用时，可用 `codex-bridge start --foreground` 排查。
- 遇到 `allowed-root-missing` 或 `allowed-root-not-directory` 时，将提示中的 `allowedRoots` 条目改为已存在的绝对目录。`codex-bridge doctor` 分别报告授权目录和原生 Codex 的错误。
- 核对是否可以出站访问 `api.openai.com:443`。授权失败时检查受限 Key 主体、Tunnel 归属及其权限。更新凭据前先停止该实例。
- Linux 凭据保存在当前用户的私有目录和文件中，权限分别为 `0700` 和 `0600`。保护本机账号、磁盘和备份。避免在聊天、命令参数、诊断或截图中暴露密钥或回环 token。
