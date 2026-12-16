# macOS 启动器候选

1.2.0 的 macOS 启动器预览版面向 Intel 和 Apple Silicon，要求 Node.js 22.13.0 或以上。隔离模拟已覆盖启动器相关边界，macOS 原生和 ChatGPT 宿主验收仍待完成。

从 Git 仓库根目录先执行 `npm ci`。启动用 `npm run start`，前台用 `npm run start -- --foreground`。已有独立配置时可用 `npm run status -- --config "./bridge-config.json"` 查询。[源码命令](../README.zh-CN.md#commands)下文的 `codex-bridge` 入口仅适用于已安装的 1.2.0 包。1.1.2 发行包没有 macOS 启动器。

在本机安装官方 Codex CLI 并登录。Bridge 可识别官方 npm 的原生组件、Homebrew 或绝对 `PATH` 目录中的原生二进制。可以用 `codexExecutable` 指定绝对路径。所选二进制须支持当前运行的 Node 架构，建议使用 Mac 对应的原生架构。使用 `codex login` 登录。

按[首次连接说明](../README.zh-CN.md#快速开始)配置独立 Tunnel。启动器使用固定的 Tunnel Runtime-only 0.0.21。Bridge 私有状态保存在 `~/Library/Application Support/CodexBridge`，内建配置启动时创建并使用 `~/workspace`。选择其他实例时，所有命令使用同一个 `--config PATH`。

- `codex-bridge configure` 本地验证凭据并启动实例。`codex-bridge config edit` 按 `VISUAL`、`EDITOR` 和可用的终端编辑器顺序打开配置。 仅在文件缺失时创建 `{}`。默认配置 `~/Library/Application Support/CodexBridge/config.json` 此时仍使用 `~/workspace` 和只读策略。
- `codex-bridge start` 在当前用户的 launchd 域请求 `Background` 会话，临时任务在关闭 shell 后仍可运行。用户域不可用时，在本机终端运行 `codex-bridge start --foreground`，在原终端按 Ctrl+C 停止。
- 使用上一版手动启动 plist 的任务通过归属核验后，仍可查看和停止。下次手动启动时，程序确认任务已卸载后才升级该文件。若看到 `registration-unconfirmed`，请先用原启动入口和相同配置检查 `status` 和 `logs`，再决定是否重试。登录自启仍使用图形会话。
- 需要替换任务时，如果新的手动启动 plist 将超过 8192 字节，`start` 和 `restart` 会在卸载原任务前报 `unsafe-state-file`。上限按完整 XML 文件的字节数计算，包含转义后的路径。
- 用 `codex-bridge status`、`logs`、`doctor` 查看实例。确认待处理任务和审批后，再对已核实的后台实例执行 `stop` 或 `restart`。
- 默认关闭登录自启。`codex-bridge autostart enable` 为下次图形登录准备私有 LaunchAgent。`autostart status` 查看注册，`autostart disable` 移除登录注册。需要停止已运行任务时另行使用 `stop`。
- 后台人工审批不可用，前台审批须使用本机交互终端。Chrome Dedicated 仍仅适用于 Windows。

候选使用系统的 `launchctl`、`lsof`、`unzip` 和 Ruby。Ruby 用于读取内核进程身份及持有锁。后台任务留在当前用户域，无需更改系统服务或 Gatekeeper。
