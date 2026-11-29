# Windows 工作目录与沙箱配置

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

也可以从 [config.example.json](../config.example.json) 开始。现有配置中的其他选项可以继续保留。启动器会自动查找 Codex 可执行文件。`config.local.json` 由 Git 忽略。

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
| `approvalPolicy` | 默认 `on-request`。如果本机希望关闭 Codex 原生审批提示，可以选择 `never`。沙箱规则和 ChatGPT 宿主的工具审查仍各自生效。 |
| `workspaceWrite.networkAccess` | 仅用于 `workspace-write`，默认 `false`。需要从工作区运行联网命令时显式设为 `true`。 |
| `defaultModel` | 可选，只用于新建会话。使用 `model/list` 返回的 `model` 值。省略时由原生 Codex 选择。 |

以下示例允许工作区任务联网，并指定新会话模型。

```json
{
  "allowedRoots": ["D:/Worker"],
  "sandbox": "workspace-write",
  "approvalPolicy": "on-request",
  "workspaceWrite": { "networkAccess": true },
  "defaultModel": "gpt-6.2-sol"
}
```

模型的推理强度和供应商由 Codex 原生配置决定。运行在 `danger-full-access` 下时，配置中省略 `workspaceWrite`。想确认实际使用的模型，可在创建会话的返回结果中查看 `result.model`。

Windows 上使用 `workspace-write` 时，先在 Codex 原生配置中启用[受支持的 Windows 沙箱](https://learn.chatgpt.com/docs/windows/windows-sandbox)。原生 Codex 如果将会话降级为只读，Bridge 会拒绝把该会话作为可写会话使用。

## 生效和验证

1. 保存配置。在启动脚本窗口和 Bridge 窗口分别按 `Ctrl+C`，然后在仓库根目录重新执行 `.\scripts\start-windows.ps1`。只重启 Tunnel 可能会复用仍在运行的 Bridge。
2. 检查 Bridge 窗口中的 `Authorized directories`，确认目录和括号内显示的沙箱模式。
3. 在 ChatGPT 中用 `codex_query` 调用 `bridge/status`，确认 `ready: true` 与预期的 `sandbox`、`approvalPolicy` 和 `defaultModel`。`workspace-write` 还会显示 `workspaceWrite.networkAccess`。后续请求使用新的 `epoch`。
4. 用 `codex_query` 调用 `thread/list`，在 `params.cwd` 中传入该目录，核对返回的历史会话。空的 `result.data` 表示该目录下没有可见的匹配记录。

```json
{
  "method": "thread/list",
  "expectedEpoch": "<bridge/status 返回的 epoch>",
  "params": { "cwd": "D:/workspace/project-a", "limit": 10 }
}
```
