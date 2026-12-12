# 支持矩阵

[English](support-matrix.md) · [中文主页](../README.zh-CN.md) · [架构](architecture.zh-CN.md)

<a name="stable"></a>

## 稳定版 1.1.2

[版本说明](../CHANGELOG.md#112) · [源码候选](#candidate) · [历史证据](#history)

已发布的启动器面向 Windows 和 Ubuntu，支持 `restart`、限定轮次的进度和只读刷新。请分别核对安装版本和运行构建。全新 ChatGPT 连接、Android 刷新、人工审批和 Ubuntu 端到端运行仍待验证。

<a name="candidate"></a>

## v1.2.0 启动器候选

| 构建 | 范围 | 证据 | 验收 |
| --- | --- | --- | --- |
| v1.2.0 候选 | macOS Intel 与 Apple Silicon 启动器 | Ubuntu 模拟和上游归档校验 | macOS 原生与宿主验收 UNVERIFIED |
| v1.2.0 候选 | npm 全局 CLI 更新 | Ubuntu 隔离 fixture 与官方回退包暂存 | Windows 和 macOS 原生更新 UNVERIFIED |
| 源码候选 | 首次编辑保留只读默认值，重启前核对归属 | 启动器隔离测试 | 需核验目标安装 |
| 源码候选 | 任务交接、本轮步骤和可选整体进度 | 本机存储、SDK 与卡片模拟测试 | 真实送达、交互顺序与原生步骤事件待验。每个任务只由一个会话推进。 |

版本字段仍为 1.1.2。回归目标包括 Ubuntu、Windows 和两种 macOS 架构。工作流覆盖本身不能证明原生支持。

<a name="history"></a>

## 历史证据

「原生实测」表示实际运行过相应原生配置或 smoke 测试。「仅 CI」表示工作流回归。启动器固定版本、schema 探针和 fixture 的证据范围均小于端到端部署。

**历史 1.1.0 源码候选。** 下表既有验收仅适用于记录中的构建。提交 `108324be7efa1d8dea1f39c2f07bb5422126db74` 的 push CI [48250586418](https://github.com/devcodex-labs/codex-bridge/actions/runs/48250586418) 中，Windows job `148119693622` 为 348 通过、3 失败、13 跳过；Ubuntu job `148119694084` 为 342 通过、4 失败、18 跳过。这次运行早于测试契约修正。1.1.0 安装包、Ubuntu 端到端运行、真实宿主消息回传和原生审批均待验收。Chrome 回环诊断不证明 profile 归属或真实 MCP 操作可用。

| 环境或能力 | 证据状态 | 范围与限制 |
| --- | --- | --- |
| Windows 11、Node.js 22.13.0、Codex CLI 0.169.1 | 原生实测 | 已安装 App Server 与生成 schema、作用域内 Thread 操作和隔离 smoke。历史私有 Connector 结果只适用于当时部署；真实 ChatGPT 宿主中的人工批准尚未验收。 |
| Windows、Codex CLI 0.172.0 | 原生 smoke | 隔离启动与策略、Thread RPC 验证。Windows CI 固定该可执行文件运行四项 smoke，不启动模型 Turn。 |
| Windows、Node.js 24.22.2、Codex CLI 0.173.0（R10） | 隔离本机验收 | 较早的 Windows 候选通过离线全局安装及两种 shim。解包候选从只读安装树使用合成回环模型运行。隔离 npm 卸载移除了包和 shim，保留合成用户数据。上述试次不证明最新包全局运行、真实旧版本升级、跨机器支持或全新 Connector 绑定。 |
| 任务设置与 Plan/Default 预设查询 | 生成 schema、fixture 和原生 smoke | 原生预设查询已验证。固定 0.172.0 的 CI smoke 不启动模型 Turn。原生协作模式与 Plan 问答独立于智能体的 `update_plan`。 |
| 原生 Plan 问答（H04） | ChatGPT 宿主实测往返 | 在原生 `item/tool/requestUserInput` 问答选择标记 A，收到 `serverRequest/resolved`，同一 Turn 返回 `H04-ANSWER-A` 后完成。只覆盖本次宿主及场景。iOS、Android 和其他模式仍未验证。 |
| Windows 与 Ubuntu GitHub Runner、Node.js 22.16.0 | CI 已验证 | `npm test` 运行维护中的 Node 套件，包含 G01 marker 和 MCP。Windows 另跑启动器和固定原生版本的 smoke。Ubuntu CI 不代表 Linux 原生端到端已验证。 |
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

证据见 [CI 工作流](https://github.com/devcodex-labs/codex-bridge/blob/main/.github/workflows/verify.yml)、[原生 smoke 测试](https://github.com/devcodex-labs/codex-bridge/blob/main/tests/startup.test.mjs)、[历史 Windows 验收](https://github.com/devcodex-labs/codex-bridge/blob/main/docs/evidence/R2-verification.md) 和 [Windows 审批验证](windows-workspace.md#本机验证与真实客户端验收)。

Codex Bridge 可通过 [npm](https://www.npmjs.com/package/@devcodex/codex-bridge) 和 [GitHub Releases](https://github.com/devcodex-labs/codex-bridge/releases) 获取。标为尚未验证的功能仍缺少相应的端到端验证。
