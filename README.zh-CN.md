# Codex Bridge

[English](README.md) · [快速开始](#快速开始) · [协作流程图](#workflow) · [配置项目](#project) · [开发示例](#example-from-design-to-review) · [跟进工作](#follow) · [常用命令](#commands) · [支持矩阵](docs/support-matrix.zh-CN.md)

**在 ChatGPT 里定方案，让 Codex 在你的设备上执行，再在原对话里核对结果。**

Codex Bridge 是一款开源协作工具，通过私有 MCP 连接，把 ChatGPT 中讨论好的要求交给指定设备上的原生 Codex。你可以检查还没提交的代码、分析服务器日志，或用本地工具核对业务报表。

## 先看一个例子

假设你刚在 ChatGPT 里定好导出规则，开发机上的代码还没提交。接入项目后，先做一次只读检查。

> 按刚才的规则，检查开发机上还没提交的改动。找出可能影响现有用户的地方，先别改文件。

确认问题并为[目标项目](#project)开启写入权限后，在同一段对话中继续。

> 只修复确认的问题，补上回归测试，排查相关失败并复测。最后告诉我哪些通过了，哪些还没验证。先别提交。

**一台设备、一个会话就能开始。** 首次安装前确认[接入权限](#环境要求)。已经连接的用户可以直接[验证设备和工作目录](#first-task)。

在支持卡片的客户端，你可以跟进执行步骤。下图中，Codex 已修复空结果的输出，正在补回归测试。这时可以补充要求、请求中断，或让它在对话里汇报。

<p align="center"><img src="docs/assets/codex-bridge-progress.zh-CN.png" width="600" alt="订单导出进行中，已完成四步中的两步，正在补充 CSV 与 JSON 回归测试。"></p>

*本文的卡片均由项目组件使用示例数据离线渲染。图片中的按钮仅作展示，实际操作取决于客户端。*

## 核心能力

| 你想做什么 | 可以怎样使用 |
| --- | --- |
| 延续讨论 | 让 ChatGPT 提取已确认的需求、约束和验收标准，交给 Codex。 |
| 使用现有环境 | 直接检查本地文件、未提交的改动和已有服务，访问范围取决于配置和权限。 |
| 指定设备 | 在一段对话里协调多台电脑和服务器，各台设备分别保留会话。 |
| 分开实施与复审 | 让另一个会话按相同标准独立检查同一份改动。 |
| 连续完成多步工作 | 在授权范围内，让同一项任务完成修改、测试、修复和复测。 |
| 跟进多项任务 | 查看步骤、等待事项和执行结果。支持的客户端还可以同屏查看多项进度。 |
| 中途参与 | 回答问题、补充要求或请求中断正在运行的任务。 |
| 隔天继续 | 找回原设备上的会话，结合已保存的交接摘要和实际执行记录决定下一步。 |

<details>
<summary>并行进度卡 · 同时看两项检查</summary>

让同一台设备上的两个会话分别核对 CSV 兼容性和空结果的 JSON 输出。每项检查都有自己的步骤和汇报入口。

<p align="center"><img src="docs/assets/codex-bridge-parallel.zh-CN.png" width="600" alt="一张卡片内的两个会话分别核对 CSV 默认行为和 JSON 空结果。"></p>

</details>

<a name="为什么选择-codex-bridge"></a>
<a name="适用场景与选择建议"></a>
<a name="已经有-codex为什么还要用-bridge"></a>

<a name="workflow"></a>

## 已经在用 Codex，为什么还需要 Bridge？

我经常在 ChatGPT 里推敲需求和架构，而代码、测试服务和数据都在自己的设备上。我开发 Bridge，是想让这些讨论直接指导实施，再按原先定好的标准检查结果，省去换个客户端重新交代背景的过程。

如果你习惯直接在原生 Codex 或[远程连接](https://learn.chatgpt.com/docs/remote-connections)里完成工作，可以沿用现有方式。希望留在 ChatGPT 里协调设备上的多个会话时，Bridge 尤其有用。

下面用同一项导出需求对比两种做法。两边都可以安排独立复审。使用 Bridge 时，ChatGPT 在原对话里整理要求、协调不同会话并汇总结果。

![直接在 Codex 中组织工作，或让 ChatGPT 通过 Bridge 协调设备上的实施、测试和复审。](docs/assets/codex-bridge-workflow.zh-CN.svg)

<a name="与-codex-cloud-有什么区别"></a>

<a name="codex-bridge-与-codex-cloud"></a>

<details>
<summary>与 Codex Cloud 的五项区别</summary>

| 对比项 | Codex Bridge | [Codex Cloud](https://learn.chatgpt.com/docs/cloud) |
| --- | --- | --- |
| 执行环境 | 自己管理的电脑或服务器 | OpenAI 托管的环境 |
| 工作空间 | 已有项目、工作目录和工具 | 为云端任务准备的工作空间 |
| 网络与浏览器 | 受设备配置、沙箱及站点权限约束 | 受云端网络、浏览器及站点权限约束 |
| 协作方式 | 在 ChatGPT 中协调指定设备上的原生会话 | 回到云端任务查看进展和结果 |
| 在线要求 | 保持设备、Codex、Bridge 和 Tunnel 可用 | 本地电脑离线时云端任务仍可运行 |

</details>

<a name="安装前确认"></a>

## 快速开始

<a name="环境要求"></a>
<a name="使用前确认"></a>

### 1. 确认权限和设备环境

- **ChatGPT 与 Platform**　你需要可用的 [Secure MCP Tunnel](https://github.com/openai/tunnel-client#readme)，以及在 ChatGPT 工作区添加和使用私有自定义 MCP 服务器的权限。请确认工作区允许启动任务。仅能查询状态还不够。ChatGPT、Codex 及其他服务各自的条款和费用仍然适用。
- **设备**　先核对[最低环境要求](docs/support-matrix.zh-CN.md#stable)。准备 Node.js、npm 和原生 Codex CLI，执行 `codex login` 登录。Windows 还需要 PowerShell。Ubuntu 需要 `flock`、`unzip` 和 `tar`。Ubuntu 或 WSL 的交互式启动可提示安装缺少的 Codex CLI。参见 [Windows 指南](docs/windows-workspace.md)、[Ubuntu 与 WSL 指南](docs/ubuntu-workspace.md)或 [macOS 预览指南](docs/macos-workspace.md)。
- **隐私**　每条连接只交给一位可信操作者使用。共用连接的对话可访问同一实例。任务指令和执行结果会通过连接传输。代码、路径和日志可能离开设备，请限制访问范围并脱敏。

<a name="安装"></a>

### 2. 在设备上安装

在 Windows 或 Ubuntu 上，可通过 [npm 包](https://www.npmjs.com/package/@devcodex/codex-bridge)安装。

```sh
npm install -g @devcodex/codex-bridge
codex-bridge --version
```

**从源码运行**　已安装 Git 的用户也可在仓库根目录执行 `npm ci`，之后始终在同一份源码中使用[源码命令](#commands)。到第 4 步再启动。

### 3. 获取 Tunnel ID 和受限密钥

1. 在 [Platform Tunnels](https://platform.openai.com/settings/organization/tunnels) 选择正确的组织，创建或选择专用 Tunnel，核对关联的 ChatGPT 工作区并复制 `tunnel_id`。创建或编辑 Tunnel 需要 **Tunnels Read + Manage**，选择或使用它需要 **Tunnels Read + Use**。
2. 在该组织的 [API keys](https://platform.openai.com/settings/organization/api-keys) 创建 **Restricted** 类型的 Runtime 密钥，只授予 **Tunnels Read + Use**。密钥所属身份也要有目标 Tunnel 的相应权限。请勿使用管理员密钥或全权限密钥。

只在设备本地提示时输入密钥。Runtime 密钥和 Bridge 单独生成的令牌 `CODEX_BRIDGE_TOKEN`都不要放进聊天、插件设置、命令行、截图或日志。

### 4. 在本地启动

首次只读验证时，如果还没有[配置文件](#project)，保持现状即可。如果已有配置，启动前请确认沙箱为 `read-only`，并检查 `allowedRoots`。

```sh
codex-bridge start
```

从源码运行时请改用 `npm run start`。启动器会按需下载并校验 Tunnel Runtime。每台设备单独使用一个 Tunnel，同一个 Tunnel 只运行一个 Runtime。出现提示时，确认没有其他 Runtime 在使用它，输入小写 `yes`，再输入 Tunnel ID 和 Runtime 密钥。密钥输入时会隐藏，验证通过后凭据保存在本地。

执行 `codex-bridge status` 和 `codex-bridge doctor` 检查本机状态。如需前台运行，可用 `codex-bridge start --foreground` 启动并保持终端打开，在该终端按 Ctrl+C 停止。Ubuntu 后台运行需要可用的用户级 systemd 和 linger。

<a name="在-chatgpt-中连接-codex-bridge"></a>

### 5. 连接 ChatGPT，运行首次只读任务

1. 在 ChatGPT 网页端切换到目标工作区，打开[插件](https://chatgpt.com/plugins) → **+** → **Add custom MCP server**，取一个方便识别的名称，例如 **Ubuntu Bridge**。如果显示 **Apps**，请参考[工作区说明](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)。
2. 将 **Connection** 设为 **Tunnel**，选择目标 Tunnel 或填写其 ID。此表单的认证方式选 **No authentication**。Runtime 会在工具发现和调用时附加 `X-Codex-Bridge-Token` 请求头，由本机 Bridge 校验。保持 Bridge 仅监听本机回环地址，无需开放公网端口。
3. 阅读风险提示并核对工具。确认同意后，选择 **Create as a plugin**，启用插件，在新对话中选中它。

<a name="first-task"></a>
<a name="在-chatgpt-中使用"></a>
<a name="首次只读任务"></a>

**在 ChatGPT 里试一下**

> 帮我确认连上了哪台设备，在那台设备上执行一条只读命令，显示当前工作目录。把实际路径和命令执行结果告诉我，别改文件。

核对设备和返回的路径。没有配置项目时，Windows 和 Ubuntu 默认使用下方数据目录里的 `workspace`，macOS 默认使用 `~/workspace`。如果只收到“已连接”，还没有验证命令能否执行。

<details>
<summary>没有返回路径，怎么排查和验证连接？</summary>

先查原任务是否还在运行、等待答复或已经失败。结果不明时不要重复派发。工作区可能允许读取状态却限制启动任务。

**检查连接。** 请 ChatGPT 用该插件实际发现的状态工具查询 `bridge/status`。工具列表提供 `codex_runtime_query` 时使用它。`ready: true` 只表示连接就绪。

**单独验证执行。** 确认原任务已结束且允许启动新任务后，可以让 ChatGPT 用插件提供的启动工具（如 `codex_turn_start`）做一次只读回显。Windows PowerShell 用 `Write-Output 'BRIDGE-HELLO'`，Ubuntu 或 macOS 用 `printf '%s\n' BRIDGE-HELLO`。核对同一轮的实际输出 `BRIDGE-HELLO`、命令退出码 0 和最终状态 `completed`。[连接与排错指南](docs/windows-workspace.md#首次连接)

</details>

<a name="project"></a>
<a name="配置自己的项目"></a>
<a name="配置项目和权限"></a>

## 配置项目

没有配置文件时，首次验证使用默认工作目录。**从项目目录启动 Bridge，不会自动选中该项目。** 请编辑设备数据目录中的 `config.json`。

| 设备 | 默认数据目录 |
| --- | --- |
| Windows | `%LOCALAPPDATA%\CodexBridge` |
| Ubuntu | `~/.local/share/CodexBridge` |
| macOS 预览 | `~/Library/Application Support/CodexBridge` |

已有配置请先备份，再合并需要的字段。运行 `codex-bridge config edit` 可打开配置。当前源码会在文件不存在时创建空配置 `{}`。部分旧版可能创建全权限模板，版本不确定时请先手动创建空配置。[高级配置示例](config.example.json)会启用 `danger-full-access` 和自动审查。

将路径换成设备上已有项目的绝对路径，例如 Windows 的 `D:/Work/demo` 或 Ubuntu 的 `/home/alex/demo`。

```json
{
  "allowedRoots": ["D:/Work/demo"],
  "sandbox": "read-only"
}
```

`allowedRoots` 限制可选的工作目录。实际访问范围由操作系统、原生沙箱及工具权限决定。

- **需要写文件时**，可将 `sandbox` 改为 `workspace-write`。只读环境中，生成缓存或构建产物的测试也可能失败。
- **需要访问内网时**，先核对具体工具和目标服务。只读沙箱下的原生命令不能联网，项目写入模式默认也不联网。仅在授权后为写入模式配置 `workspaceWrite.networkAccess`。浏览器工具有自己的访问条件。

处理完进行中的任务和审批后，后台实例用 `codex-bridge restart` 重启，前台实例在原终端停止后按原方式启动。配置不会自动重载。确认新配置生效后，可以先做一次项目检查。

> 只读查看这个项目，列出可用的测试命令和还没提交的改动，先别运行测试。

<a name="示例从设计到审查"></a>
<a name="示例--对照原始需求验收一次改动"></a>
<a name="example-from-design-to-review"></a>
<a name="开发示例--增加-json-导出同时保留原来的-csv-行为"></a>

## 开发示例 · 增加 JSON 导出

**1. 先确定验收标准。** 设备支持 Plan 模式时，可以先讨论方案。

> 默认导出 CSV。只有明确要求 JSON 才返回 JSON，JSON 结果为空时返回 `[]`。先检查当前实现和测试，列出差距及改动计划，等我确认。

<details>
<summary>提问卡 · 如果还没决定默认格式</summary>

如果只说了“增加 JSON 导出”，Codex 可能会询问如何处理没有指定格式的请求。选择“保留 CSV”并提交回答，就能明确旧调用方的预期行为。

<p align="center"><img src="docs/assets/codex-bridge-question.zh-CN.png" width="600" alt="提问卡询问未指定格式时应保留 CSV 还是改用 JSON。"></p>

</details>

**2. 在确认的范围内执行。** 核对项目有写入权限。前一步用了 Plan 模式时，切回 Default 执行。

> 按确认的方案继续，保留现有 CSV 行为。补回归测试，修复相关失败并复测。列出改动、测试命令、退出码和未验证项。不要提交或发布。

<details>
<summary>完成卡 · 怎么核对这轮的结果</summary>

卡片显示“本轮已完成”后，点“在对话中查看结果”，或直接问哪些测试实际跑过。

<p align="center"><img src="docs/assets/codex-bridge-complete.zh-CN.png" width="600" alt="订单导出本轮四步已完成，可在原对话查看结果。"></p>

**示例汇报**

> 已修复空订单返回空对象的问题。运行 `npm test -- export`，退出码为 `0`。默认 CSV、显式 JSON 和空结果 `[]` 三项测试通过。尚未在目标服务器验证，也未提交或发布。

</details>

**3. 独立复审同一份改动。**

> 把这三条规则交给另一个 Codex 会话做只读复审。先确认能看到同一份改动，重点查没传格式的旧调用方。把读代码的结论和实际运行的测试分开列。

如果还想在另一台设备验证，先让 ChatGPT 比对提交、暂存、未暂存和未跟踪文件。Bridge 不自动同步代码。只有目标设备实际跑过的测试，才算该环境的验证结果。

<a name="use-cases"></a>
<a name="更多场景"></a>

## 更多使用场景

以下示例依赖设备上已有的工具、数据和访问权限。

<details>
<summary>展开九个例子，涵盖运维、办公、数据分析和业务自动化</summary>

| 场景 | 可以这样问 ChatGPT |
| --- | --- |
| 服务器运维 | 看看磁盘、内存和系统负载有没有异常。别重启服务，也别删文件。 |
| 日志分析 | 分析昨天的脱敏日志，按超时次数列出接口排名。 |
| 网站检查 | 用测试环境的浏览器检查访客结账流程，到下单前停下。 |
| 文件与文档 | 对照术语表检查本地文档，按文件和行号列出不一致的地方。 |
| 数据分析 | 按之前定的去重规则核对订单和月报，省略个人信息。 |
| 电商运营 | 对比商品目录和库存导出表，列出数据不一致的 SKU。 |
| 内容创作 | 按主题整理本地素材清单，拟一份发布时间表。 |
| 办公与个人事务 | 找出指定目录里的重复发票，保留所有原件。 |
| 内部业务自动化 | 从已授权的业务后台整理周报草稿，别修改业务记录。 |

</details>

<a name="与其他-codex-使用方式的区别"></a>
<a name="工作流程"></a>
<a name="资料和执行记录在哪里"></a>

## 工作原理

![ChatGPT 通过各自独立的私有连接协调设备上的 Codex 会话，执行结果返回原对话供核对。](docs/assets/codex-bridge-development.zh-CN.svg)

ChatGPT 可以参考当前能访问的[项目资料](https://help.openai.com/en/articles/10169521-projects-in-chatgpt)和[记忆](https://help.openai.com/en/articles/8590148-memory-in-chatgpt)。启动任务和补充要求时，Bridge 传递的是文本。长文本仍受客户端、传输和原生 Codex 限制。Bridge 不会自动复制聊天记录、记忆或附件。需要原文件时，请提供设备上允许访问的路径。

对于已登记的任务，Bridge 会保留设备和会话的关联。原生会话和工作文件保留在设备上。新会话不会自动共享其他会话的上下文。每个参与者都需要拿到同一份要求。ChatGPT 与 Codex 可以分别选择模型和推理强度。

<a name="可以做什么"></a>
<a name="follow"></a>

## 在 ChatGPT 中跟进工作

### 日常协作

| 你想做什么 | 可以直接说 |
| --- | --- |
| 选模型 | 这台设备支持哪些模型和推理强度？先列出来，暂时别启动任务。 |
| 只查进度 | 导出修复做到哪了？有没有需要我决定的事？ |
| 补充要求 | 给正在做的导出修复补一条，保留原来的文件名规则。 |
| 中断 | 停下这项任务，检查还有没有命令在跑，告诉我已经改了哪些文件。 |
| 交接 | 把这个项目已确认的目标、当前改动、剩余工作和停止条件保存为交接摘要。 |

有些问题需要回答后才能继续，有些可以稍后处理。支持的客户端可用卡片作答或处理部分审批表单。明确提交后再查原任务是否采用了答复。需要本人批准时，仍须在 Windows 本机窗口或交互式前台终端确认。Ubuntu 和 macOS 后台实例没有交互式终端。不要在卡片或聊天中填写凭据。

### 自动执行、进度和汇报

- **连续执行**　同一次原生执行可以按授权完成修改、测试、修复和复测。关掉进度卡不会取消任务。遇到新权限、阻塞或范围变化时，可能需要你决定如何继续。
- **查看进度**　支持的客户端可显示步骤、等待事项、耗时和命令结果。没有步骤清单时，可以查看近期活动。执行进度卡可切换中英文。卡片可见时，通常每 30 秒查询一次进度，确认任务结束后停止定期查询。同一设备、同一次连接下，最多可将四个不同会话的执行进度放在一张卡中。
- **查看整个计划**　如果任务已登记，且已确认的计划保存在交接摘要中，可用一张只读总进度卡跟踪多轮工作的阶段和待办。总卡只负责展示。步骤全部完成后，仍要检查命令结果和验收标准。
- **收到结果**　符合条件的卡片可请求完成汇报，同一组的多项结果有时会合并。切走页面可能影响刷新和送达。没有卡片或没收到消息时，直接问原任务的结果。查询结果不会启动下一轮。

<details>
<summary>任务总进度卡 · 实施结束后还剩哪些工作</summary>

上面的实施任务已经结束。看整个计划，独立复审仍在进行，目标环境验证还没开始。

<p align="center"><img src="docs/assets/codex-bridge-plan.zh-CN.png" width="700" alt="四个阶段已完成两个，第三阶段独立复审进行中，第四阶段等待验证。"></p>

</details>

<details>
<summary>进阶集成：带确认的三阶段执行</summary>

默认 Tunnel 使用 `/mcp`。能保持会话并展示服务端确认表单的客户端可单独连接 `/mcp/plan`。同一台设备上的三个已登记会话分别负责实施、独立只读复审和验证。Bridge 依次核对指定文件、约定命令及复审结论。计划卡自动推进需要页面可见、在线且会话有效。停止后续阶段后，仍需核对当前执行状态。最终验收由你决定。

</details>

### 隔天回来或换了对话

> 在原设备上找昨天的导出任务。如果有几条匹配记录，先让我选。核对实际改动、测试结果和未完成项，先别重新执行。

保存过的交接摘要能帮助新对话找到未结工作。可以再查原会话的执行记录核对结果。已归档任务保留原有记录，不会自动继续。摘要不代表新的授权，没找到记录也不能证明任务没有执行。设备支持时，还可以查询原生会话已有的目标。

<a name="使用多台设备"></a>

**多台设备**　分别配置 Tunnel 和私有插件，例如 **Windows Bridge** 和 **Ubuntu Bridge**。多个设备都可用时，先确认目标设备和目录。已跟踪的任务与原设备和会话关联。原设备离线时，等它重新上线再查。不同设备上的结果可在对话里汇总。

**管理会话**　可以按目录、状态或空闲时间筛选会话，先预览再确认释放。释放空闲会话会影响共用连接的其他对话，但保留文件、任务关联和历史。[会话管理](docs/architecture.zh-CN.md#释放和恢复-thread)

<details>
<summary>会话资源卡 · 释放前核对工作目录和最近活动</summary>

示例中的 JSON 导出会话被列为空闲候选。先确认没有其他工作依赖它，再选中并预览释放范围。

<p align="center"><img src="docs/assets/codex-bridge-sessions.zh-CN.png" width="700" alt="会话资源列表显示 JSON 导出实现为空闲候选，尚未选中任何会话。"></p>

</details>

<a name="接入-chrome-devtools-mcp"></a>
<a name="可选的浏览器任务"></a>

### 用设备上的浏览器检查网站

在运行 Codex 的同一账户和环境中配置 Chrome DevTools MCP。需要看见页面时使用专用 Chrome 配置，无需人工交互时可以选择隔离的无头浏览器。Windows 还提供专用 Chrome 的注册和托管。浏览器重连后，先重新确认标签页和页面内容。

专用浏览器不会自动继承个人浏览器的登录状态。网站限制仍然适用，标准连接不提供远程页面接管或登录交接。[浏览器配置与支持范围](docs/support-matrix.zh-CN.md#browser)

<a name="commands"></a>
<a name="停止升级或卸载"></a>

## 常用命令

| 操作 | 全局安装 | 源码运行 |
| --- | --- | --- |
| 启动 | `codex-bridge start` | `npm run start` |
| 为已停止的实例更换凭据并启动 | `codex-bridge configure` | `npm run configure` |
| 查看状态 | `codex-bridge status` | `npm run status` |
| 本地诊断 | `codex-bridge doctor` | `npm run doctor` |
| 查看日志 | `codex-bridge logs` | `npm run logs` |
| 编辑配置 | `codex-bridge config edit` | `npm run config:edit` |
| 查看登录自启状态 | `codex-bridge autostart status` | `npm run autostart -- status` |
| 重启 | `codex-bridge restart` | `npm run restart` |
| 停止 | `codex-bridge stop` | `npm run stop` |

管理同一实例时，请始终使用原安装方式和配置路径。自定义路径示例为 `codex-bridge status --config "./bridge-config.json"` 或 `npm run status -- --config "./bridge-config.json"`。

<a name="candidate-update"></a>
<a name="npm-upgrade"></a>
<a name="110-升级与回退"></a>
<a name="120-的-cli-更新"></a>
<a name="历史-110-升级与回退示例"></a>
<a name="升级或移除已安装的包"></a>
<a name="如何升级回退或卸载"></a>

### 升级全局安装

<details>
<summary>检查更新、升级与回退</summary>

用 `codex-bridge update --check` 检查更新。对于支持自更新的个人 npm 全局安装，先备份配置，处理完任务和审批。如已启用登录自启，先执行 `codex-bridge autostart disable` 临时禁用。换包前用原启动器和原配置停止所有受影响的实例，无法确认已停止时暂停升级。执行 `codex-bridge update` 后，按需用 `codex-bridge autostart enable` 恢复原有自启设置，然后启动需要运行的实例。用 `codex-bridge status` 核对实际运行的构建，刷新插件工具，再做一次[只读验证](#first-task)。

需要回退时，先检查配置兼容性，按[回退指南](docs/support-matrix.zh-CN.md#rollback)核实目标版本并在本地确认降级。源码用户通过 Git 更新，单纯重启只会使用本地文件。[更新与恢复](docs/support-matrix.zh-CN.md#candidate-update) · [卸载与历史 npm 示例](docs/support-matrix.zh-CN.md#npm-upgrade)

</details>

## 常见问题

**本地检查通过，为什么还要从 ChatGPT 试一次？** `doctor` 检查配置、登录状态、平台依赖和服务连接。Windows 上还可检查部分浏览器与 Windows MCP 配置。它不能证明工作区能派发任务或网站操作成功。

**为什么能查状态，却无法启动任务？** 工作区可能允许查询，但限制启动任务。请检查所选插件的工具和权限，保留原有沙箱与审批设置。

**找不到 Tunnel，或遇到 HTTP 403 怎么办？** 核对组织、工作区关联，以及操作者和密钥所属身份对目标 Tunnel 的权限。检查设备能否向外连接 `api.openai.com:443`，并运行本地诊断。

**生成的报告在哪里？** 让 ChatGPT 返回原设备上的实际保存路径。可以配置临时文件目录 `tempArtifactsDir`，但仍须具备写入权限。若要在其他设备打开，请使用你已获授权的文件传输方式。

**设备离线后还能继续吗？** 你仍可在 ChatGPT 中讨论方案。等设备重新上线后，再核对原任务。Bridge 在原生服务断开后会尝试有限次数的恢复。重新连通不能证明任务已继续或已完成。结果不明时，先检查原任务记录、仍在运行的命令和文件变化，避免重复执行。

<a name="支持范围与文档"></a>
<a name="更多文档"></a>
<a name="贡献与许可证"></a>

## 文档与许可

[支持矩阵](docs/support-matrix.zh-CN.md) · [架构说明](docs/architecture.zh-CN.md) · [变更记录](CHANGELOG.md) · [发行记录](https://github.com/devcodex-labs/codex-bridge/releases) · [参与贡献](CONTRIBUTING.md) · [安全问题反馈](SECURITY.md)

Codex Bridge 采用 [MIT 许可证](LICENSE)。独立分发的 [OpenAI Tunnel Runtime](https://github.com/openai/tunnel-client) 使用其自身的 [Apache 许可证](https://www.apache.org/licenses/LICENSE-2.0)。
