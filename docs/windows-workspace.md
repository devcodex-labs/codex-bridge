# Windows 工作目录与沙箱配置

## 启动与 Tunnel 凭据

在仓库根目录执行 `npm run start`。首次启动输入一次现有的 ChatGPT Tunnel ID 和 Runtime Key，之后自动复用。凭据保存在当前 Windows 用户的 `%LOCALAPPDATA%\CodexBridge\tunnel.local.json`。ID 为普通文本，Runtime Key 由 Windows DPAPI 加密。

需要换 Tunnel 或轮换 Key 时，执行 `npm run start:configure`。通过 `CONTROL_PLANE_TUNNEL_ID`、`CONTROL_PLANE_API_KEY` 提供的凭据优先用于本次启动。只提供一个环境变量时，会提示补齐另一个。Bridge 的本机通信令牌由启动器自动生成并加密保存。

首次从旧启动方式升级时，先结束旧 Tunnel 和 Bridge 的两个窗口，再执行 npm 命令。

## 启动诊断

在仓库根目录的另一个 Windows 终端运行 `npm run doctor`。它依次检查原生 Codex CLI 版本、Bridge 的本机认证和 App Server 状态，以及 Tunnel Runtime 本机 `/readyz`。运行中的 Bridge 会显示已加载的沙箱、默认模型和推理等级。三项就绪时退出码为 `0`，任一失败时为 `1`。

旧启动器可能尚未记录 Tunnel 的本机健康地址。用新版 `npm run start` 启动 Tunnel 后可查看此项。若本机检查通过但 ChatGPT 工具调用失败，用 ChatGPT 的 `bridge/status` 验证连接。诊断命令只执行本机版本查询和健康探测，无需输入凭据。

在 Codex Bridge 仓库根目录创建或编辑 `config.local.json`，就能指定 Codex 可以操作的项目目录。目录授权由 Windows 本机配置。远程对话用 `cwd` 选择已授权的目录。

## 选择工作目录

首次使用 [Windows 启动脚本](../README.md#start-the-bridge-on-windows-11)时，可以省略配置文件。Bridge 会创建 `%LOCALAPPDATA%\CodexBridge\workspace` 作为测试目录，并以 `read-only` 启动。Bridge 窗口的 `Authorized directories (read-only)` 一行会显示实际路径。

使用真实项目时，把 `allowedRoots` 设为 1 到 32 个已存在的绝对目录。下面的两个路径是示例，请按本机情况替换。每次调用 `thread/start` 或 `thread/list` 时，通过 `params.cwd` 传入要使用的项目目录。授权匹配使用解析后的目录，父目录的授权不会自动允许把任意子目录作为独立的 `cwd`。

```json
{
  "allowedRoots": ["D:/workspace/project-a", "D:/workspace/project-b"],
  "sandbox": "read-only"
}
```

第一次配置可以把 `config.example.json` 复制为 `config.local.json`，再把示例目录改为本机路径。已有 `config.local.json` 时，在原文件中加入需要的字段。仓库更新会同步模板，`config.local.json` 通过 Git 忽略以保留本机配置。示例模型和推理等级可替换，也可省略以沿用 Codex 的选择。启动器会自动查找 Codex 可执行文件。[配置模板](../config.example.json)

## 指定任务产物的位置

在现有 `config.local.json` 内加入可选的 `tempArtifactsDir`，使用本机绝对目录：

```json
{
  "tempArtifactsDir": "D:/CodexBridge/temp-artifacts"
}
```

Bridge 把每个 Codex 会话对应的子目录作为临时报告、预览、截图和日志的默认目的地。一个任务跨多轮时复用同一会话，不同任务可开独立会话。Codex 在任务需要产物时创建目录，检查文件已生成后回传绝对路径。单次任务明确指定路径时优先用该路径。写入仍取决于当前沙箱和审批策略，例如 `workspace-write` 下应选择该策略允许写入的路径。[Windows 真机写入和独立回读证据](evidence/R2-verification.md#windows-temporary-artifact-handoff)

项目代码和需要随仓库交付的文件使用会话的 `cwd`。相对路径以该工作目录为起点，项目可以在 `AGENTS.md` 约定自己的交付路径。`CODEX_HOME` 用于 Codex 自己的配置和会话历史。[Codex 本机配置与历史](https://learn.chatgpt.com/docs/config-file/config-advanced)

## 选择沙箱模式

| 模式 | 适用场景 | 使用条件 |
| --- | --- | --- |
| `read-only` | 查询授权目录对应的 Codex 历史、运行只读任务、验证连接 | 默认模式。可以新建 Thread、启动 Turn 和读取事件，任务中的项目文件写入受沙箱限制。 |
| `workspace-write` | 在已授权的项目中修改代码并运行测试 | 必须显式列出 `allowedRoots`。当前 Bridge 实例中的项目共用这一模式，任务仍受 Codex 原生沙箱和审批策略约束。 |
| `danger-full-access` | 从指定工作目录发起任务，访问 Windows 当前用户有权读写的其他目录及工具 | 仅通过 Windows 本机 `config.local.json` 显式启用，仍需列出会话工作目录。仅用于本人控制的私有连接。 |

要单独验证一个项目的写入，可以先只授权该项目目录。

```json
{
  "allowedRoots": ["D:/workspace/project-a"],
  "sandbox": "workspace-write"
}
```

如果 `D:\Worker` 是会话的工作目录，并且任务需要访问当前 Windows 用户权限范围内的其他目录，使用以下配置。

```json
{
  "allowedRoots": ["D:/Worker"],
  "sandbox": "danger-full-access"
}
```

在 ChatGPT 发起会话时使用 `cwd: "D:/Worker"`。此模式由原生 Codex 按当前 Windows 用户的权限运行，包含网络访问。

## 配置审批、联网和新会话模型

| 字段 | 设置 |
| --- | --- |
| `approvalPolicy` | 默认 `on-request`，Codex 按需请求审批。显式设置 `never` 会关闭原生提示，需要审批的操作可能被拒绝。 |
| `approvalsReviewer` | 默认 `user`，由本机操作者确认。设为 `auto_review` 后，符合条件的请求由 Codex 原生审查代理处理，要求 `approvalPolicy` 为 `on-request`。 |
| `workspaceWrite.networkAccess` | 仅用于 `workspace-write`，默认 `false`。需要从工作区运行联网命令时显式设为 `true`。 |
| `defaultModel` | 可选，只用于新建会话。使用 `model/list` 返回的 `model` 值。省略时由原生 Codex 选择。 |
| `defaultReasoningEffort` | 可选，只用于新建会话。选择对应模型在 `model/list` 中的 `supportedReasoningEfforts[].reasoningEffort`。省略时由 Codex 选择。 |

以下示例启用原生自动审查，允许工作区任务联网，并指定新会话模型和推理等级。

```json
{
  "allowedRoots": ["D:/Worker"],
  "sandbox": "workspace-write",
  "approvalPolicy": "on-request",
  "approvalsReviewer": "auto_review",
  "workspaceWrite": { "networkAccess": true },
  "defaultModel": "gpt-6.2-sol",
  "defaultReasoningEffort": "high"
}
```

已有 `config.local.json` 时，直接修改其中的审批字段。显式填写的 `approvalPolicy` 优先于新版默认值。原生自动审查可能批准或拒绝操作，ChatGPT 对 MCP 写工具的确认独立生效。[Codex 官方自动审查说明](https://learn.chatgpt.com/docs/sandboxing/auto-review)

模型供应商由 Codex 原生配置决定。运行在 `danger-full-access` 下时，配置中省略 `workspaceWrite`。在创建会话的返回结果中查看 `result.model` 和 `result.reasoningEffort`，可确认实际选用的值。

Windows 上使用 `workspace-write` 时，先在 Codex 原生配置中启用[受支持的 Windows 沙箱](https://learn.chatgpt.com/docs/windows/windows-sandbox)。原生 Codex 如果将会话降级为只读，Bridge 会拒绝把该会话作为可写会话使用。

## 在网页会话里批准命令

1. 关闭现有的启动器和 Bridge 窗口，在仓库根目录运行 `npm run start`。交互式启动默认提供网页审批，沿用本机配置的沙箱和审批人。`auto_review` 继续自动处理符合条件的请求，剩余的人工请求仍可用网页审批。`approvalPolicy: never` 时关闭网页审批。旧参数 `--web-approvals` 暂时兼容，仍会将本次进程切换为 `on-request` 和 `user`。
2. Runtime 就绪后，在 ChatGPT 刷新现有的私有连接，让 ChatGPT 发现 `codex_approval_card` 及其界面。用 `bridge/status` 核对 `browserApprovals: true`。
3. 启动一项会触发 Codex 原生审批的任务。ChatGPT 调用 `codex_receive` 获取待审批请求，再用对应的 epoch、Thread ID 和句柄调用 `codex_approval_card`。核对卡片展示的完整原生请求。
4. 首次在卡片里输入 Bridge 终端显示的配对码，然后选择「批准本次」或「拒绝」。只在卡片的配对码输入框粘贴。浏览器通过 Web Crypto 为具体请求和操作签名。允许浏览器存储时，卡片在同一个 Bridge 进程启动周期内复用已配对的浏览器密钥。
5. 卡片显示「批准已转发」后，通过 `codex_receive` 或原生历史查询命令结果。直接在对话里回复「同意」时仍使用原有的终端确认路径。

网页入口适用于能完整展示命令和工作目录的普通命令审批。网络审批、附加权限、文件变更和经过脱敏的命令保留终端确认路径。Bridge 重启后生成新配对码，旧请求和签名随旧 epoch 失效。如果网页显示不出卡片，或宿主不支持浏览器签名，使用原有的终端确认。

## 生效和验证

1. 保存配置。在启动器窗口和 Bridge 窗口分别按 `Ctrl+C`，然后在仓库根目录重新执行 `npm run start`。只重启 Tunnel 会尝试复用仍在运行的 Bridge。
2. 检查 Bridge 窗口中的 `Authorized directories`，确认目录和括号内显示的沙箱模式。
3. 在 ChatGPT 中用 `codex_query` 调用 `bridge/status`，确认 `ready: true` 和已配置的字段。`tempArtifactsDir` 显示临时产物根目录，省略时为 `null`。`workspace-write` 还会显示 `workspaceWrite.networkAccess`。后续请求使用新的 `epoch`。
4. 用 `codex_query` 调用 `thread/list`，在 `params.cwd` 中传入该目录，核对返回的历史会话。空的 `result.data` 表示该目录下没有可见的匹配记录。

```json
{
  "method": "thread/list",
  "expectedEpoch": "<bridge/status 返回的 epoch>",
  "params": { "cwd": "D:/workspace/project-a", "limit": 10 }
}
```
