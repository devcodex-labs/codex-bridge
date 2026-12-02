# Support matrix

[简体中文](support-matrix.zh-CN.md) · [README](../README.md) · [Architecture](architecture.md)

“Native verified” means a measured native configuration or smoke test. “CI only” denotes workflow regression coverage. The startup launcher pin, a schema probe and a fixture each have narrower scope than end-to-end deployment.

| Environment or capability | Evidence status | Scope and limits |
| --- | --- | --- |
| Windows 11, Node.js 22.13.0, Codex CLI 0.169.1 | Native verified | Installed native App Server and generated schema, scoped Thread operations and isolated smoke. Historical private-connector observations apply to the tested deployment. Real human approval through a ChatGPT host remains unverified. |
| Windows, Codex CLI 0.172.0 | Native smoke | Isolated startup and policy/Thread RPC checks. Windows CI pins this executable for four smoke cases without starting a model Turn. |
| Windows, Node.js 24.22.2, Codex CLI 0.173.0 | Isolated R10 local acceptance | Clean Git install, authenticated loopback MCP, one scoped read-only Thread and a native Turn using a synthetic loopback model. First-time remote connector setup and a real hosted model Turn remain unverified. |
| Task settings and Plan/Default discovery | Generated schema, fixtures and native read-only smoke | 0.169.1 stable and experimental schemas, with real stdio preset discovery. The pinned 0.172.0 CI smoke also checks preset discovery through Bridge. Real model Turns and ChatGPT Host end-to-end use remain unverified. |
| Native Plan questions over MCP | Installed schemas, scoped fixtures and isolated native round trips | 0.169.1 and 0.172.0 include `item/tool/requestUserInput` without the schema generator's experimental flag, although upstream still labels it experimental. Both Windows binaries completed blocking Plan and non-blocking Default round trips with a synthetic loopback model. A simulated clock verified waiting past the approval deadline. ChatGPT Host presentation and reply remain unverified. |
| Windows and Ubuntu GitHub runners, Node.js 22.16.0 | CI verified | All eight maintained Node suites via `npm test`, including the G01 marker and MCP suites. Windows adds launcher and pinned native smoke; Ubuntu CI alone does not establish Linux native end-to-end support. |
| Other distributions, macOS, ARM64 end-to-end, other CLI versions | Unverified | Installed-version schema controls method support. Treat additional environments as unverified until measured. |
| Official Tunnel Runtime-only v0.0.21 | Launcher pin; full deployment unverified | The Windows launcher selects and verifies the pinned binary. Local launcher checks and the separate marker-only POC do not establish complete Runtime-only deployment or current host acceptance. An existing authorized private connector is required. |
| ChatGPT Web, iOS and Android approval acceptance | Unverified | Simulated MCP Apps and native refusal cases exist. Human one-time approval, real patch and elicitation cases, and host-specific behavior require independent acceptance. |
| Chat Progress Card V0.1 | SDK and browser-host fixtures | Read-only binding, native-shaped events/history, refresh and teardown are tested with fixtures. Real ChatGPT Host rendering and the end-to-end path with a real Turn remain unverified. |
| Windows sandbox flags, Bridge contract (R20-B1) | Verified for the tested native versions | Bridge pins local start/resume policy and validates native receipts. Workspace network settings are passed via the installed schema. A native writable-session mismatch fails admission. |
| Windows sandbox enforcement (R20-B2) | Platform dependency; partial native evidence | With Windows unelevated, controlled loopback was reachable at both network flag values in isolated checks. External HTTPS/DNS/TCP and the elevated backend were not verified. Loopback and proxy observations give no external isolation guarantee. |
| Key issuance, revocation and rotation (R20-C) | External operational responsibility | The Windows launcher can replace saved local credentials. No online rotation contract or isolated upstream identity rotation was verified. |

The package requires Node.js 22.13.0 or later with npm. The [verified Windows installation path](../README.md#start-the-bridge-on-windows-11) requires Git on PATH, PowerShell 7.2+ and a locally installed Codex CLI. Supported version ranges beyond measured cases should be confirmed with the installed schema and regression tests.

Evidence is available in the [workflow](../.github/workflows/verify.yml), [native smoke tests](../tests/startup.test.mjs), [historical Windows checks](evidence/R2-verification.md) and [Windows approval notes](en/windows-workspace.md#local-validation-and-real-host-acceptance).
