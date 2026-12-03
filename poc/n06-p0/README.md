# N06-P0 安全登录交接 / Safe login handoff

本 POC 验证本地浏览器中的人工登录交接与同标签页任务续接。账号固定为 `poc-user`，假密码只检查非空。范围限于合成数据，不含密码强度或真实身份验证、真实账号、OAuth 与 MFA。

This POC exercises a manual login handoff and task continuation in the same local browser tab. Use `poc-user` and a throwaway fake password of your own choosing. The server checks only that the fake password is nonempty. Identity verification, password strength, real accounts, OAuth and MFA are outside its scope.

## 启动 / Run

从仓库根目录运行以下命令。终端打印唯一访问 URL（`http://127.0.0.1:<port>/n06-p0/`）。可在命令尾部指定空闲端口。按 Ctrl+C 关闭本次服务并清空内存会话。

Run from the repo root. The service prints its loopback URL. Append a free port if needed. Ctrl+C stops this instance and clears its in-memory sessions.

```powershell
node poc/n06-p0/server.mjs
node --test poc/n06-p0/server.test.mjs
```

## 手动验收 / Manual acceptance

1. 使用全新的可见 Chrome 实例和专用 `--user-data-dir` 打开终端打印的地址。预定目录为 `D:\Worker\codex-bridge-n06-p0\chrome-profile`。创建前先检查路径，若已存在则选一个带唯一后缀的新目录。保持此标签页，直到完成验收。
2. 代理看到 `LOGIN_REQUIRED` 后暂停。用户在同一标签页输入 `poc-user` 和自己临时编造的非空假密码，点击登录。用户只需告诉代理“已完成”。代理仅查看可见的 `SIGNED_IN` 和 `Synthetic user`。
3. 代理在同一标签页点击 `Continue`，核验可见的 `TASK_COMPLETE` 和 `n06-p0-synthetic-task`。关闭本次测试窗口及服务。刷新或新开页面会得到新的任务，不能续接原任务。

1. Open the printed URL in a visible Chrome instance with a fresh, separate `--user-data-dir`. Check that the path is unused before creating it. If the intended directory already exists, pick a new one with a unique suffix. Keep the same tab open throughout.
2. The agent pauses at `LOGIN_REQUIRED`. The user signs in manually and confirms completion without sharing the fake password. The agent reads only the visible `SIGNED_IN` and `Synthetic user` markers.
3. Click `Continue` in the same tab and verify `TASK_COMPLETE` and `n06-p0-synthetic-task`. Close the test window and service. Reloading or opening a new page creates a different task.

## 安全限制 / Safety limits

服务仅监听 `127.0.0.1`，校验精确 Host 与同源 Origin，POST 必须带 Origin。资源只从本地同源加载。请求体上限为 1 KiB，响应禁止缓存。随机 HttpOnly、SameSite=Strict Cookie 绑定服务内存中的任务会话，从打开页面起有效期 15 分钟。日志只含启停和固定错误分类。浏览器验收时只读可见状态，不检查密码输入值、Cookie、存储、网络请求或响应头。

The listener is loopback only. It checks the exact Host and same-origin Origin, requires Origin on POST, serves local assets, caps bodies at 1 KiB and disables response caching. An opaque HttpOnly, SameSite=Strict session cookie binds the browser to its task for up to 15 minutes from page load. Logs contain startup, shutdown and fixed error classes. Browser acceptance observes visible markers only.
