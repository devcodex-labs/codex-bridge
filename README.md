# Codex Bridge

Lightweight MCP ↔ Codex App Server communication adapter. [R2](docs/Codex-Bridge-V1.0-R2-Final.md) defines the architecture and acceptance gates. See the [G01–G09 evidence](docs/evidence/R2-verification.md) for the measured coverage.

## Start the Bridge on Windows 11

Use PowerShell 7 and a supported Node.js LTS version (minimum 22.13). Locate the installed, trusted native `codex.exe` and confirm its existing local login. If `Get-Command codex` finds a `.cmd` shim, locate the actual executable from that installation.

```powershell
node --version
npm --version
Copy-Item config.example.json config.local.json
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run test:core
npm run test:integration
```

Edit `config.local.json` with the native executable and exact authorized project directories. The listener uses `127.0.0.1` and defaults to port `8765`. The default sandbox is `read-only`. Choose `workspace-write` for authorized modifications. Keep credentials out of the local config. The Bridge uses native `on-request` approval and rejects remote policy overrides.

Create one loopback token and open two private PowerShell windows so they inherit it without printing it.

```powershell
$env:CODEX_BRIDGE_TOKEN = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"
$bridgeShell = (Get-Process -Id $PID).Path
Start-Process -FilePath $bridgeShell -ArgumentList '-NoProfile' -WorkingDirectory (Get-Location).Path
Start-Process -FilePath $bridgeShell -ArgumentList '-NoProfile' -WorkingDirectory (Get-Location).Path
Remove-Item Env:CODEX_BRIDGE_TOKEN
```

Run the following commands in the first window to start the Bridge in the foreground.

```powershell
$native = (Get-Content .\config.local.json -Raw | ConvertFrom-Json).codexExecutable
& $native --version
node src/index.mjs .\config.local.json
```

The Bridge generates stable schemas from that executable in a private temporary directory, validates native initialization, then listens. Keep this terminal open for approvals. A positive response requires typing the displayed confirmation text after inspecting the native request. The prompt lasts at most 20 seconds. Headless, expired, or mismatched confirmation fails closed.

### Bind the private Tunnel

Install the official Windows Runtime-only archive for your architecture from [v0.0.21](https://github.com/openai/tunnel-client/releases/tag/v0.0.21). Compare the ZIP's `Get-FileHash -Algorithm SHA256` output with the matching entry in `SHA256SUMS.txt` before extracting it. Stop the previous G01 client in its own terminal before reusing the Tunnel. Use the existing owner-only connector. Run these commands in the second PowerShell window.

```powershell
$runtime = 'C:\path\to\tunnel-client-runtime.exe'
& $runtime --version
$env:CONTROL_PLANE_TUNNEL_ID = Read-Host 'Existing private Tunnel ID'
$env:CONTROL_PLANE_API_KEY = Read-Host -MaskInput 'Existing restricted Tunnel Runtime key'
$bridgePort = (Get-Content .\config.local.json -Raw | ConvertFrom-Json).port
if (-not $bridgePort) { $bridgePort = 8765 }
$runtimeHealth = Join-Path $env:TEMP ('codex-bridge-health-' + [Guid]::NewGuid() + '.url')
try {
  & $runtime run `
    --mcp.server-url "channel=main,url=http://127.0.0.1:$bridgePort/mcp" `
    --mcp.extra-headers 'X-Codex-Bridge-Token: env:CODEX_BRIDGE_TOKEN' `
    --mcp.discovery-extra-headers 'X-Codex-Bridge-Token: env:CODEX_BRIDGE_TOKEN' `
    --mcp.oauth-discovery=disabled `
    --health.listen-addr '127.0.0.1:0' `
    --health.url-file $runtimeHealth
} finally {
  Remove-Item Env:CONTROL_PLANE_API_KEY -ErrorAction SilentlyContinue
}
```

Check the Runtime's reported loopback `/readyz` and refresh the private ChatGPT connector. Its tools are `codex_query`, `codex_call`, `codex_receive`, and `codex_respond`. The loopback token authenticates the Runtime to the Bridge. The private connector controls remote access.

### Call and observe

1. Call `codex_query` with `{"method":"bridge/status"}` and record readiness, Codex version, epoch, and methods. Discovery and status do not create a Thread.
2. Call `codex_call` with the current `expectedEpoch`, a fresh `requestKey`, `method: "thread/start"`, and `params: {cwd: "<authorized directory>"}`. Use the returned native Thread ID and a new key for `turn/start`.
3. Read `codex_receive` with the epoch, explicit Thread ID, and its cursor. For a pending RPC, supply its `rpcId` instead. Check the actual native terminal event and status. For long Turns, use the same Thread ID and cursor in a later Chat turn. Each receive waits at most 30 seconds.
4. On a gap, truncation, or unknown outcome, use scoped native history to reconcile. The request-key retention applies to one epoch. Avoid replaying a write after its RPC record expires or the Bridge restarts. Previously unseen Threads require installed native account-scoping fields for history and resume.
5. For an active Turn, `turn/steer` requires its expected ID and `turn/interrupt` requires its explicit ID. `codex_respond` takes a pending Thread-bound handle and a native decision. Check the native event or final Turn state after the reply.
6. Stop the Runtime and the Bridge with Ctrl+C in their respective terminals. If the native connection closes, `bridge/status` reports `ready: false`. A manual Bridge restart gives a new epoch. Query native history before resuming. Record PIDs and epochs for restart acceptance.

The Bridge uses one native process across multiple Threads and retains bounded communication records. See the [acceptance record](docs/evidence/R2-verification.md) for the Windows, concurrency, approval, and restart evidence.


## G01: local preparation (Windows PowerShell)

Use a trusted private connector that only the owner can access. The loopback token below authenticates the Tunnel Runtime to the local HTTP service, not the remote ChatGPT identity. Do not use a public/shared connector or bypass an account restriction. Start the probe only with the local owner's permission to create temporary test files.


### Optional single-terminal startup helper

For G01 only, the local owner can use the checked-in helper. Stop the previous embedded demo client first (Ctrl+C in its own terminal); then run from the repository root:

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
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run test:mcp
```

Use the committed `package-lock.json` for reproduction. Do not proceed to the remote test if dependency installation or the local MCP integration test fails.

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
