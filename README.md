# Codex Bridge

Lightweight MCP ↔ Codex App Server communication adapter. Private development; not released or end-to-end verified.

## Development baseline

[Codex Bridge V1.0 R2](docs/Codex-Bridge-V1.0-R2-Final.md) is the authoritative design. G01 has passed for the current private ChatGPT connection, including an independent Windows disk readback. This development branch contains the disposable G01 probe plus internal G02–G07 communication primitives. The four production MCP tool handlers and their official SDK registrations are now implemented as source. There is no production startup entry yet. Do not expose this branch as a remote execution service until native startup, dependencies, local approval confirmation, and integration tests are verified. No task manager or database is introduced.

## G01: local preparation (Windows PowerShell)

Use a trusted private connector that only the owner can access. The loopback token below authenticates the Tunnel Runtime to the local HTTP service, not the remote ChatGPT identity. Do not use a public/shared connector or bypass an account restriction. Start the probe only with the local owner's permission to create temporary test files.


### Optional single-terminal startup helper

The implementation owner is Chat. Codex is reserved for the final independent review and merge decision, not intermediate development. For G01 only, the local owner can use the checked-in helper instead of handing the task to Codex. Stop the previous embedded demo client first (Ctrl+C in its own terminal); then run from the repository root:

```powershell
.\scripts\g01-local.ps1 -TunnelClientPath '<verified official Windows executable>' -PreviousTunnelStopped
```

The helper installs the exact declared dependencies, runs the two test commands, starts the marker-only MCP service, checks a read-only initialization response, then runs the Tunnel Client in the foreground. It prompts for the existing Tunnel ID/key when absent and avoids passing the control-plane key to the marker process or npm. It does not download a Tunnel binary, stop an existing client, write a marker, change connector permissions, or start Codex. Prefer the official Runtime-only binary; the already verified Full Client can be used **only for this feasibility diagnostic**, without exposing its admin UI, if its installed version supports the documented HTTP flags. Runtime-only compatibility remains a separate formal deployment gate. Keep the terminal open and refresh the private connector. Return to Chat for the genuine authorized write and readback. If PowerShell blocks the script under local policy, use the manual commands below rather than bypassing the policy. Retain the generated lockfile and actual test output for Chat to review; do not merge.

The helper has been reviewed as source but not executed on Windows in this Chat environment; it is an optional convenience, not evidence of G01.

### Manual startup

From the checked-out `develop` branch, with Node.js 22.13+ and npm:

```powershell
node --version
npm --version
npm install --ignore-scripts --no-audit --no-fund
npm test
npm run test:mcp
```

Commit the generated `package-lock.json` after review before marking the POC ready for merge; use `npm ci` for subsequent clean reproduction. Direct dependency versions are pinned. Do not proceed to the remote test if dependency installation or the local MCP integration test fails.

Start the probe in its own local process:

```powershell
$env:G01_POC_TOKEN = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"
$env:G01_POC_PORT = '8765'
Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList 'poc/g01/server.mjs' -WorkingDirectory (Get-Location).Path -PassThru
```

Record the evidence directory printed by the new process locally. Keep it running. The server binds only `127.0.0.1`, has no shell/file-path tool, and creates at most ten random marker files in a fresh temporary directory. The token must not appear in Git, logs, screenshots or the Chat prompt.

Stop the previous embedded demo Tunnel client first. Use the verified official Runtime-only binary (not the Full Client admin UI). In the same parent PowerShell session, set the existing `CONTROL_PLANE_TUNNEL_ID` and `CONTROL_PLANE_API_KEY` privately if needed. Set `$runtime` to the actual installed `tunnel-client-runtime.exe` path, then run:

```powershell
& $runtime run `
  --control-plane.tunnel-id $env:CONTROL_PLANE_TUNNEL_ID `
  --mcp.server-url 'channel=main,url=http://127.0.0.1:8765/mcp' `
  --mcp.extra-headers 'X-G01-Token: env:G01_POC_TOKEN' `
  --mcp.discovery-extra-headers 'X-G01-Token: env:G01_POC_TOKEN' `
  --health.listen-addr 127.0.0.1:0
```

Check the binary's help and readiness at its reported local health address. Runtime-only compatibility and the installed version remain to be verified. Reuse the existing tunnel; do not run two clients on it. Refresh the private ChatGPT connector's tool definitions through the supported UI. Verify the actual metadata: `g01_write_marker` is a write tool (`readOnlyHint: false`); `g01_read_marker` is read-only. No authorization workarounds.

## Real ChatGPT acceptance

1. Ask the user to explicitly authorize one temporary marker write. Generate a fresh 32-character lowercase hexadecimal challenge.
2. From the actual Chat session call `g01_write_marker` with that challenge. Record the returned `id`, `challenge` and `createdAt`.
3. Call `g01_read_marker` with the returned ID. Compare the returned fields. Independently open the matching JSON file in the local evidence directory; verify its content matches both results. A successful local test alone is not G01.
4. Record the versions, tool annotations, actual tool calls, local file evidence and any authorization errors. Never record credentials. If the host hides, rejects or prohibits the write tool, G01 is BLOCKED; do not relabel it read-only or route a write through another tool.
5. Stop the probe and the temporary tunnel binding. After evidence has been recorded, the local owner may delete only the printed POC evidence directory and clear the POC token, then restore the original demo binding if needed.

## Initial verification evidence

- Chat environment: Linux, Node.js v22.16.0, npm 10.9.2.
- `node --check poc/g01/server.mjs` and `node --check poc/g01/mcp.test.mjs`: passed (syntax only).
- `npm test`: 3 tests passed (actual local marker write/read, invalid input and isolation, concurrent write cap).
- `npm view @modelcontextprotocol/sdk version`: blocked by `EAI_AGAIN` resolving registry.npmjs.org. The SDK and Zod could not be installed, so no lockfile or SDK integration result is claimed.
- MCP SDK 1.32.2 package and transport example reviewed against its [official release source](https://github.com/modelcontextprotocol/typescript-sdk/tree/1.32.2). Tunnel configuration checked against [v0.0.21](https://github.com/openai/tunnel-client/blob/v0.0.21/docs/configuration.md).
- The original environment limitations above are historical. G01 functional verification subsequently passed, including a separate Windows disk readback. See [G01/G02 evidence](docs/evidence/G01-G02.md).
- The core remains under development. Run `npm run test:core` for dependency-free Node tests of native transport and communication boundaries. See [current implementation evidence](docs/evidence/core-boundary-messages.md). Actual Windows App Server, installed-version schema, full MCP integration and G02–G09 acceptance remain unverified. Keep PR #1 draft/unmerged until final independent verification.


## Current core increment

- `src/protocol.mjs` loads generated native request, response and notification schemas. Production uses Ajv; the injected fixture compiler is only for tests. The actual schema must be generated by the installed native Codex executable at startup, not copied from upstream main. Older versions that cannot verify scoped saved Threads reject their history/resume access.
- `src/bridge.mjs`, `src/approvals.mjs`, `src/mcp.mjs` connect the communication primitives to the four tool contracts. Only the currently owned active Turn can receive an approval reply; command/file/elicitation acceptance requires a local human confirmation callback. Additional permission grants, persistent approval, automatic acceptance and unhandled requests are not supported. Local terminal confirmation and startup wiring remain to implement; without a local callback positive approval is refused.
- `npm run test:core` runs all three dependency-free test files. `npm run test:integration` additionally needs the official SDK, Zod and Ajv installed. The integration tests in this increment are present but blocked by the Chat environment's npm DNS restriction.
- The current controller tests use native protocol fixtures, not a real Codex process. See [core integration evidence](docs/evidence/core-controller.md). Native-version verification, Windows launch, real local approval, final deploy, dependency lockfile, and G02–G09 real acceptance remain outstanding. PR #1 stays draft/unmerged.
