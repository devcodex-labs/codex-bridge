# Changelog

## Unreleased

- Unify the npm and source CLI, verify Tunnel credentials before committing them, and add the Ubuntu systemd user-service candidate. Windows retains DPAPI and Job Object ownership. Ubuntu host and Connector acceptance remain open.
- 统一 npm 与源码命令。连接凭据经验证与清理后提交。Ubuntu 候选使用 systemd 用户服务，Windows 保留 DPAPI 和 Job Object。Ubuntu 真机与 Connector 验收待完成。
- Report invalid authorized directories and missing native Codex separately. Offer to install a verified Codex CLI during interactive Linux startup.
- 分别报告无效授权目录和原生 Codex 缺失。Linux 交互启动时可选择安装经校验的官方 Codex CLI。

## 1.0.2

- Clarify installation, first-time setup and troubleshooting in the English and Chinese user guides.

## 1.0.1

- Prepare public npm distribution as `@devcodex/codex-bridge`, with the `codex-bridge` Windows CLI. Document manual source startup for the cross-platform Node.js core.
- Verify one immutable tarball before tag-driven npm and GitHub publishing. npm uses Trusted Publishing, with no long-lived token.
- 以 `@devcodex/codex-bridge` 准备 npm 公开分发，保留 `codex-bridge` Windows CLI，补充跨平台 Node.js 核心的源码手动启动说明。
- 从稳定版本标签核验同一份 tarball，再通过可信发布提交 npm 和 GitHub。

## 1.0.0

- Document the approved fixed-source and offline Windows installation paths. That release was distributed on GitHub.
- Add the Windows launcher and installed CLI configuration workflow, including the advanced-template editor, bundled lock and package identity checks.
- Check the pinned Tunnel Runtime identity and local health before reusing its readiness or saving credentials.
- Keep native terminal durations stable, retain verified plan steps, and refresh scoped progress without resubmitting work. Document the measured H03 and H04 host results separately from deferred acceptance.
- Show bounded approval previews and require independent local confirmation before forwarding supported accept decisions.

- Ship the `1.0.0` package metadata and document installation from a verified Git checkout.

- Add an optional read-only Chat progress card for a verified Codex Turn, with manual refresh, scoped native events and plans, and terminal state.
- Give the progress and approval cards a shared bilingual design with light and dark themes, and show verified blocking questions separately from approvals.

- Present Bridge as the development collaboration link between ChatGPT Chat and local Codex. The first release was `v1.0.0`.
- Discover native models and reasoning efforts, set them on `turn/start`, and use Plan or Default when the installed schema supports native collaboration presets.
- Forward scoped native Plan questions and validated user answers through the existing receive and respond tools, separately from approvals.
- Keep verified blocking questions open without the approval deadline, reserve queue slots for approvals, and report scoped reasons when questions cannot be forwarded.
- Declare the Codex Bridge source code under the MIT License.
- Add English and Simplified Chinese approval card labels, with in-place language switching that preserves native previews and form input.
- Run all maintained Node suites once through `npm test` in local development and CI. Keep the Windows launcher and native smoke as separate checks.

- Document the Bridge and native Codex responsibilities, installation and Windows operations, supported environments, recovery, and approval behavior in English and Simplified Chinese.
- Move the G01 marker-only procedure to maintainer documentation. Replace native correlation IDs and host paths in the current historical evidence with placeholders.
- Add contribution and private vulnerability reporting guidance and clarify the private development package description.
