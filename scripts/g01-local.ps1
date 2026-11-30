# G01 only. Run on the owner's Windows computer, not inside a cloud workspace.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$TunnelClientPath,
    [string]$TunnelId = $env:CONTROL_PLANE_TUNNEL_ID,
    [ValidateRange(1, 65535)][int]$Port = 8765,
    [Parameter(Mandatory = $true)][switch]$PreviousTunnelStopped
)
$ErrorActionPreference = 'Stop'
if (-not $PreviousTunnelStopped) {
    throw 'Stop the previous Tunnel client first; never run two clients on the same tunnel.'
}
if (-not $TunnelId) { $TunnelId = Read-Host 'Existing Tunnel ID' }
if ($TunnelId -notmatch '^tunnel_([a-z0-9]{4}_)?[a-z0-9]{32}$') {
    throw 'Invalid Tunnel ID.'
}
$runtime = (Resolve-Path -LiteralPath $TunnelClientPath).Path
if ([IO.Path]::GetExtension($runtime) -ne '.exe') {
    throw 'Supply the verified official Windows Tunnel Client executable.'
}
$node = (Get-Command node.exe -ErrorAction Stop).Source
$npm = (Get-Command npm.cmd -ErrorAction Stop).Source
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$names = @('CONTROL_PLANE_API_KEY', 'OPENAI_API_KEY', 'OPENAI_ADMIN_KEY', 'G01_POC_TOKEN')
$saved = @{}
$probe = $null
$pushed = $false
try {
    # Do not pass Tunnel/OpenAI credentials to npm, tests, or the marker process.
    foreach ($name in $names) {
        $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
    }
    foreach ($name in $names) {
        [Environment]::SetEnvironmentVariable($name, $null, 'Process')
    }
    Push-Location $root
    $pushed = $true
    & $node --version
    if ($LASTEXITCODE -ne 0) { throw 'Node version check failed.' }
    & $npm --version
    if ($LASTEXITCODE -ne 0) { throw 'npm version check failed.' }
    if (Test-Path -LiteralPath 'package-lock.json') {
        & $npm ci --ignore-scripts --no-audit --no-fund
    } else {
        & $npm install --ignore-scripts --no-audit --no-fund
    }
    if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed; G01 is not verified.' }
    & $npm test
    if ($LASTEXITCODE -ne 0) { throw 'Marker tests failed.' }
    & $npm run test:mcp
    if ($LASTEXITCODE -ne 0) { throw 'Local MCP integration failed.' }

    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $token = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $node
    $start.Arguments = 'poc/g01/server.mjs'
    $start.WorkingDirectory = $root
    $start.UseShellExecute = $false
    $start.EnvironmentVariables['G01_POC_TOKEN'] = $token
    $start.EnvironmentVariables['G01_POC_PORT'] = [string]$Port
    $probe = [Diagnostics.Process]::Start($start)
    if ($null -eq $probe) { throw 'Could not start marker server.' }
    $endpoint = "http://127.0.0.1:$Port/mcp"
    $headers = @{ 'Accept' = 'application/json, text/event-stream'; 'X-G01-Token' = $token }
    $body = @{ jsonrpc = '2.0'; id = 1; method = 'initialize'; params = @{
        protocolVersion = '2025-06-18'; capabilities = @{}; clientInfo = @{
            name = 'g01-local-probe'; version = '0.0.0'
        }
    }} | ConvertTo-Json -Depth 8 -Compress
    $ready = $false
    for ($i = 0; $i -lt 20; $i++) {
        if ($probe.HasExited) { throw 'Marker process exited before initialization.' }
        try {
            $reply = Invoke-RestMethod -Uri $endpoint -Method Post -Headers $headers -ContentType 'application/json' -Body $body -TimeoutSec 2 -UseBasicParsing
            if ($reply.result.serverInfo.name -eq 'codex-bridge-g01') {
                $ready = $true
                break
            }
        } catch {
            # Local startup probe only. Never retry a write operation.
        }
        Start-Sleep -Milliseconds 250
    }
    if (-not $ready -or $probe.HasExited) { throw 'Local marker MCP initialization failed.' }

    $runtimeKey = $saved['CONTROL_PLANE_API_KEY']
    if (-not $runtimeKey) {
        $secure = Read-Host 'Existing restricted Tunnel Runtime API Key (not a model API key)' -AsSecureString
        $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try {
            $runtimeKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
        } finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
            $secure.Dispose()
        }
    }
    if ([string]::IsNullOrWhiteSpace($runtimeKey)) { throw 'Runtime key is required.' }
    $env:CONTROL_PLANE_API_KEY = $runtimeKey
    $env:G01_POC_TOKEN = $token
    Write-Host 'Local MCP initialization passed. No marker has been written by this startup check.'
    Write-Host "Marker process PID: $($probe.Id). Keep this terminal open."
    Write-Host 'Refresh the private connector tools in ChatGPT and return to the Chat for the real write test.'
    & $runtime run --control-plane.tunnel-id $TunnelId `
        --mcp.server-url "channel=main,url=$endpoint" `
        --mcp.extra-headers 'X-G01-Token: env:G01_POC_TOKEN' `
        --mcp.discovery-extra-headers 'X-G01-Token: env:G01_POC_TOKEN' `
        --health.listen-addr '127.0.0.1:0'
    if ($LASTEXITCODE -ne 0) { throw 'Tunnel client exited with an error.' }
} finally {
    # Only stop the exact child created by this script. Do not delete evidence.
    if ($null -ne $probe) {
        try {
            if (-not $probe.HasExited) { $probe.Kill(); [void]$probe.WaitForExit(3000) }
        } catch {
            Write-Warning 'Could not stop the marker process; verify the printed PID locally.'
        } finally { $probe.Dispose() }
    }
    foreach ($name in $names) {
        [Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process')
    }
    if ($pushed) { Pop-Location }
}
