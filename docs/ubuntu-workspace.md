# 在 Ubuntu 上使用 Codex Bridge

[English](en/ubuntu-workspace.md) · [支持矩阵](support-matrix.zh-CN.md)

跨平台候选以 Ubuntu Server 和 Desktop 22.04、24.04 LTS 为目标。目标 Ubuntu Server 的后台服务、最后一个 SSH 会话注销后持续运行及 ChatGPT Connector 仍需真机验收。

## 环境要求

- Node.js 22.13 或以上及 npm。安装官方 Codex CLI，以运行 Bridge 的用户身份执行 `codex login`。
- 系统提供 `flock` 和 `unzip`。Bridge 校验固定版本的 OpenAI Tunnel Runtime 并安装到本地缓存。
- 后台运行需要 `systemctl --user` 可用，且 `loginctl show-user "$(id -u)" --property=Linger --value` 返回 `yes`。获授权的本机用户或管理员可执行 `loginctl enable-linger`。启用 linger 后，用户管理器可在最后一个 SSH 会话结束后继续运行服务。前台可在没有用户管理器时运行。

用 `npm install -g @devcodex/codex-bridge` 安装，通过 `codex-bridge --version` 核对版本。源码 checkout 先执行 `npm ci`，再使用等价的 npm 命令，例如 `npm run configure` 和 `npm run start -- --foreground`。

## 首次连接

1. 在 [Platform Tunnels](https://platform.openai.com/settings/organization/tunnels) 选择已获 [Secure MCP Tunnels](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) 授权的组织和项目。创建或选择 Tunnel，复制 `tunnel_...` ID，将 Tunnel 关联到目标 ChatGPT 工作区。建立连接的用户需要目标 Tunnel 的 **Read + Use** 权限。
2. 在组织的 [API keys](https://platform.openai.com/settings/organization/api-keys) 创建 **Restricted** Runtime Key，只授予 **Tunnels Read + Use**。密钥对应主体也须有目标 Tunnel 的相应权限。使用独立 Tunnel，或确认该 Tunnel 的其他 Runtime 均已停止。同一 Tunnel 的 Runtime 共享轮询队列。
3. 可选执行 `codex-bridge config edit` 配置授权目录与原生策略。执行 `codex-bridge configure`，在本机输入 Tunnel ID 和以 `*` 逐字符遮罩显示的 Runtime Key。非交互运行时为该命令提供完整的 `CONTROL_PLANE_TUNNEL_ID` 和 `CONTROL_PLANE_API_KEY` 环境变量对。命令核实新鲜成功轮询、清理临时进程及监听后保存。
4. 执行 `codex-bridge start`，再用 `codex-bridge status` 和 `codex-bridge doctor` 检查。CLI 分别报告 Bridge/native、Tunnel 本机就绪和 OpenAI 轮询。绑定后用真实工具调用核对 Connector。
5. 在已获授权的 ChatGPT 工作区打开 [Plugins](https://chatgpt.com/plugins)，选 **+**、**Add custom MCP server**，再选择 **Tunnel**、目标 Tunnel 和 ChatGPT-MCP 传输的 **No authentication**。Runtime 会给本机 Bridge 附加独立回环 token。保存前检查工具列表。 [完整首次连接步骤](windows-workspace.md#首次连接)

## 配置与服务命令

默认配置为 `~/.local/share/CodexBridge/config.json`。文件缺失时使用专用 `workspace/` 和只读策略。`config edit` 支持单个本机 `VISUAL` 或 `EDITOR` 可执行文件，也会查找可用终端编辑器。使用高级模板时，将 `allowedRoots` 换成真实绝对目录。每个 Thread 的工作目录必须精确匹配一项。`danger-full-access` 授予当前用户的文件及网络访问能力。

实例相关命令始终使用同一个 `--config PATH`。相对路径从调用目录解析。`status` 对比当前配置和运行快照。核对进行中的任务和审批后，使用 `restart` 应用有效的配置变更。用 `stop` 结束所属后台实例，用 `logs` 查看近期生命周期事件。

`start --foreground` 使用当前终端，在同一终端按 Ctrl+C 停止。前台可请求独立 TTY 确认。后台无本机人工确认通道时，可以拒绝或取消人工审批。Plan 问答仍可进行。

需要出站代理时，在运行 `configure` 或 `start --foreground` 的终端环境中设置 `HTTPS_PROXY`。后台服务从 systemd 用户管理器的环境读取代理，终端里的 `export` 只对该终端及其子进程有效。Bridge 仅向 Tunnel Runtime 传递 `HTTP_PROXY`、`HTTPS_PROXY` 和 `NO_PROXY`，每项优先取非空的大写值，再取小写值。Runtime v0.0.21 使用 Go 的 HTTP 传输语义，支持 HTTP、HTTPS 和 SOCKS5 代理 URL。Bridge 在内存中传递代理值。请避免在命令参数、诊断或截图中暴露含凭据的 URL。

`autostart enable` 登记用户管理器启动时运行。`autostart status` 查询登记，`autostart disable` 取消登记。登记操作不改变当前服务运行状态。卸载前对同一实例执行 `autostart disable` 和 `stop`。需要保留配置、凭据或工作区时，保留本机数据目录。

## 排错

- 用 `doctor` 检查包完整性、Codex、配置、端口、凭据、systemd 与 linger，用 `logs` 查看生命周期事件。用户管理器不可用时，可用前台命令排查。
- 核对是否可以出站访问 `api.openai.com:443`。授权失败时检查受限 Key 主体、Tunnel 归属及其权限。更新凭据前先停止该实例。
- Linux 凭据保存在当前用户的私有目录和文件中，权限分别为 `0700` 和 `0600`。保护本机账号、磁盘和备份。避免在聊天、命令参数、诊断或截图中暴露密钥或回环 token。
