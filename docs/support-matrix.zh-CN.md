# 支持矩阵

[English](support-matrix.md) · [中文主页](../README.zh-CN.md) · [架构](architecture.zh-CN.md)

「原生实测」表示实际运行过相应原生配置或 smoke 测试。「仅 CI」表示工作流回归。启动器固定版本、schema 探针和 fixture 的证据范围均小于端到端部署。

| 环境或能力 | 证据状态 | 范围与限制 |
| --- | --- | --- |
| Windows 11、Node.js 22.13.0、Codex CLI 0.169.1 | 原生实测 | 已安装 App Server 与生成 schema、作用域内 Thread 操作和隔离 smoke。历史私有 Connector 结果只适用于当时部署；真实 ChatGPT 宿主中的人工批准尚未验收。 |
| Windows、Codex CLI 0.172.0 | 原生 smoke | 隔离启动与策略、Thread RPC 验证。Windows CI 固定该可执行文件运行四项 smoke，不启动模型 Turn。 |
| Windows、Node.js 24.22.2、Codex CLI 0.173.0 | R10 隔离本机验收 | 干净 Git 安装、带认证的回环 MCP、一个作用域内的只读 Thread，以及使用回环合成模型的原生 Turn。远程 Connector 首次配置和真实托管模型 Turn 仍未验收。 |
| 任务设置与 Plan/Default 预设查询 | 生成 schema、fixture 和原生只读 smoke | 核对 0.169.1 稳定和实验 schema，实际通过 stdio 查询预设。固定 0.172.0 的 CI smoke 也经 Bridge 检查预设查询。真实模型 Turn 和 ChatGPT 宿主端到端使用尚未验收。 |
| 通过 MCP 处理原生 Plan 问答 | 已安装 schema、作用域 fixture 和隔离原生问答 | 0.169.1 与 0.172.0 的 schema 生成器无需实验参数即可包含 `item/tool/requestUserInput`，上游仍将其标为实验性。两版 Windows 原生程序使用回环模拟模型完成了阻塞式 Plan 和非阻塞式 Default 往返。模拟时钟验证了超过审批期限仍可回答。ChatGPT 宿主展示与回复尚未验收。 |
| Windows 与 Ubuntu GitHub Runner、Node.js 22.16.0 | CI 已验证 | `npm test` 一次运行全部八个 Node 套件，包含 G01 marker 和 MCP。Windows 另跑启动器和固定原生版本的 smoke。Ubuntu CI 不代表 Linux 原生端到端已验证。 |
| 其他发行版、macOS、ARM64 端到端、其他 CLI 版本 | 未验证 | 运行环境的安装 schema 决定可用方法。新环境待实测。 |
| 官方 Tunnel Runtime-only v0.0.21 | 启动器固定；完整部署未验证 | Windows 启动器选择并校验该二进制。启动器本机检查与独立 marker POC 不证明 Runtime-only 完整部署或当前宿主验收。需要已有且获授权的私有 Connector。 |
| ChatGPT Web、iOS 和 Android 审批验收 | 未验证 | 有模拟 MCP Apps 及原生拒绝记录。人工单次批准、实际补丁和 elicitation、各宿主表现需独立验收。 |
| Chat 进度卡 V0.1 | SDK 与浏览器宿主 fixture | 只读绑定、原生格式事件与历史、刷新、关闭均有 fixture 覆盖。真实 ChatGPT 宿主渲染及真实 Turn 端到端链路尚未验收。 |
| Windows 沙箱参数，Bridge 契约（R20-B1） | 已验证的原生版本通过 | Bridge 固定本机 start/resume 策略并验证回执。工作区网络字段经安装 schema 传递；可写会话回执不一致则拒绝接入。 |
| Windows 沙箱实际执行（R20-B2） | 平台依赖；部分原生证据 | Windows unelevated 隔离探针中，网络开关两种值均可访问受控回环。外部 HTTPS、DNS、TCP 和 elevated 后端未验证。回环或代理观测不保证外网隔离。 |
| 密钥签发、撤销及轮换（R20-C） | 外部运维职责 | Windows 启动器可替换本机保存的凭据。在线轮换契约和隔离上游身份轮换均未实测。 |

包要求带 npm 的 Node.js 22.13.0 或以上。[已核验的 Windows 安装路径](../README.zh-CN.md#在-windows-11-启动-bridge)要求 Git 加入 PATH、PowerShell 7.2+ 及已安装的本机 Codex CLI。超过本文实测范围的版本，需核对安装 schema 并做回归。

证据见 [CI 工作流](../.github/workflows/verify.yml)、[原生 smoke 测试](../tests/startup.test.mjs)、[历史 Windows 验收](evidence/R2-verification.md) 和 [Windows 审批验证](windows-workspace.md#本机验证与真实客户端验收)。
