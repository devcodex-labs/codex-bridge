#Requires -Version 7.2
[CmdletBinding()]
param([switch]$Configure, [switch]$Help, [switch]$InitializeFunctionsOnly)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Run this launcher on Windows in PowerShell 7.2 or later.' }

function Write-LocalState([string]$Path, [string]$Content, [switch]$Replace) {
    $directory = Split-Path -Parent $Path
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
    $temporary = Join-Path $directory ([IO.Path]::GetRandomFileName())
    try {
        [IO.File]::WriteAllText($temporary, $Content)
        [IO.File]::Move($temporary, $Path, $Replace.IsPresent)
    } finally {
        [IO.File]::Delete($temporary)
    }
}

function Get-TunnelCredentials([string]$Directory, [string]$TunnelId, [string]$SuppliedKey, [switch]$Configure) {
    $path = Join-Path $Directory 'tunnel.local.json'
    if ($Configure) { $TunnelId = $null; $SuppliedKey = $null }
    $fromEnvironment = $TunnelId -or $SuppliedKey
    if (!$Configure -and !$fromEnvironment -and (Test-Path -LiteralPath $path)) {
        try {
            $saved = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
            if ($saved.tunnelId -isnot [string] -or $saved.tunnelId -cnotmatch '^tunnel_([a-z0-9]{4}_)?[a-z0-9]{32}$') { throw 'Invalid Tunnel ID.' }
            $key = ConvertTo-SecureString -String $saved.runtimeKeyDpapi
            if (!$key.Length) { throw 'Empty Tunnel Runtime Key.' }
            return [PSCredential]::new($saved.tunnelId, $key)
        } catch { throw 'Cannot load saved Tunnel credentials. Run npm run start:configure.' }
    }

    if (!$TunnelId) { $TunnelId = Read-Host 'Existing ChatGPT Tunnel ID' }
    if ($TunnelId -cnotmatch '^tunnel_([a-z0-9]{4}_)?[a-z0-9]{32}$') { throw 'Invalid Tunnel ID.' }
    $key = if ($SuppliedKey) { ConvertTo-SecureString -String $SuppliedKey -AsPlainText }
        else { Read-Host 'Existing ChatGPT Tunnel Runtime Key' -AsSecureString }
    $credential = [PSCredential]::new($TunnelId, $key)
    if ([string]::IsNullOrWhiteSpace($credential.GetNetworkCredential().Password)) { throw 'Tunnel Runtime Key is required.' }
    if (!$fromEnvironment) {
        $state = @{ tunnelId = $TunnelId; runtimeKeyDpapi = (ConvertFrom-SecureString -SecureString $key) }
        Write-LocalState -Path $path -Content ($state | ConvertTo-Json -Compress) -Replace
        Write-Host 'Saved Tunnel credentials for this Windows user.'
    }
    return $credential
}

function Get-LoopbackToken([string]$Directory, [string]$Project, [int]$Port) {
    $scope = [Text.Encoding]::UTF8.GetBytes("$($Project.ToUpperInvariant())|$Port")
    $digest = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($scope))
    $path = Join-Path $Directory "bridge-token-$digest"
    if (!(Test-Path -LiteralPath $path)) {
        $token = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
        $token = $token.TrimEnd('=').Replace('+', '-').Replace('/', '_')
        $protected = ConvertFrom-SecureString -SecureString (ConvertTo-SecureString -String $token -AsPlainText)
        try { Write-LocalState -Path $path -Content $protected }
        catch [IO.IOException] { if (!(Test-Path -LiteralPath $path)) { throw } }
    }
    try {
        $secret = ConvertTo-SecureString -String (Get-Content -LiteralPath $path -Raw)
        $entry = [PSCredential]::new('bridge', $secret)
        $token = $entry.GetNetworkCredential().Password
        if ($token -cnotmatch '^[A-Za-z0-9_-]{32,128}$') { throw 'Invalid loopback token.' }
        return $token
    } catch { throw "Cannot read the saved loopback token. Stop the Bridge before removing this file: $path" }
}

function Install-TunnelRuntime {
    $version = '0.0.21'
    $arch = switch ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()) {
        'X64' { 'amd64' }
        'Arm64' { 'arm64' }
        default { throw 'The official Tunnel Runtime requires Windows x64 or ARM64.' }
    }
    # Archive checksums are from v0.0.21. Executable checksums are from those verified archives.
    $zipHashes = @{
        amd64 = 'd991623bd171049e2100b402d72af7ebc8edf558051ae8fc924173373d1611a8'
        arm64 = '8a69df74b05d1ef64815b3ed21bb8d1fa49b10795ae4d32c369621d666ca3158'
    }
    $exeHashes = @{
        amd64 = 'db590a52993c830a4c806108c3f25345ea986c6248210b86df640e5081ff6a0b'
        arm64 = 'c0a761e328ed9c60ed92688a31013c647af222be1e7fecd700f41cd661c9b8e1'
    }
    $directory = Join-Path $env:LOCALAPPDATA "CodexBridge\runtime\$version\$arch"
    $runtime = Join-Path $directory 'tunnel-client-runtime.exe'
    if (Test-Path -LiteralPath $runtime -PathType Leaf) {
        if ((Get-FileHash -Algorithm SHA256 -LiteralPath $runtime).Hash -ne $exeHashes[$arch]) {
            throw "Cached Tunnel Runtime checksum mismatch. Inspect or remove the file at $runtime before trying again."
        }
        return $runtime
    }

    $asset = "tunnel-client-runtime-v$version-windows-$arch.zip"
    $staging = Join-Path ([IO.Path]::GetTempPath()) ('codex-bridge-runtime-' + [Guid]::NewGuid())
    New-Item -ItemType Directory -Path $staging | Out-Null
    try {
        Write-Host "Downloading official Tunnel Runtime-only v$version ($arch)."
        $zip = Join-Path $staging $asset
        Invoke-WebRequest -Uri "https://github.com/openai/tunnel-client/releases/download/v$version/$asset" -OutFile $zip -TimeoutSec 120
        if ((Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash -ne $zipHashes[$arch]) {
            throw 'Downloaded Tunnel Runtime archive checksum mismatch.'
        }
        Expand-Archive -LiteralPath $zip -DestinationPath $staging
        $extracted = Join-Path $staging 'tunnel-client-runtime.exe'
        if ((Get-FileHash -Algorithm SHA256 -LiteralPath $extracted).Hash -ne $exeHashes[$arch]) {
            throw 'Extracted Tunnel Runtime executable checksum mismatch.'
        }
        New-Item -ItemType Directory -Force -Path $directory | Out-Null
        Copy-Item -LiteralPath $extracted -Destination $runtime
        return $runtime
    } finally {
        Remove-Item -LiteralPath $staging -Recurse -Force
    }
}

function Get-BridgeStatus($Endpoint, $Token) {
    $headers = @{
        'Accept' = 'application/json, text/event-stream'
        'MCP-Protocol-Version' = '2025-06-18'
        'X-Codex-Bridge-Token' = $Token
    }
    $body = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"codex_query","arguments":{"method":"bridge/status"}}}'
    try {
        $reply = Invoke-RestMethod -Uri $Endpoint -Method Post -Headers $headers -ContentType 'application/json' -Body $body -NoProxy -TimeoutSec 2
        return $reply.result.structuredContent.result
    } catch {
        return $null
    }
}

if ($InitializeFunctionsOnly) { return }
if ($Help) {
    Write-Output 'Usage: npm run start or npm run start:configure'
    return
}

$project = Split-Path $PSScriptRoot -Parent
$stateDirectory = Join-Path $env:LOCALAPPDATA 'CodexBridge'
$suppliedTunnelId = $env:CONTROL_PLANE_TUNNEL_ID
$suppliedKey = $env:CONTROL_PLANE_API_KEY
Remove-Item -LiteralPath Env:CONTROL_PLANE_API_KEY, Env:CONTROL_PLANE_TUNNEL_ID -ErrorAction SilentlyContinue
Push-Location $project
try {
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
    $nodeVersion = & $node --version
    if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v(\d+\.\d+\.\d+)' -or [version]$Matches[1] -lt [version]'22.13.0') {
        throw 'Install Node.js 22.13.0 or later.'
    }
    $port = 8765
    if (Test-Path -LiteralPath 'config.local.json') {
        $config = Get-Content -LiteralPath 'config.local.json' -Raw | ConvertFrom-Json
        if ($null -ne $config.port) { $port = $config.port }
        if (($port -isnot [long] -and $port -isnot [int]) -or $port -lt 1 -or $port -gt 65535) {
            throw 'The local Bridge port must be an integer from 1 to 65535.'
        }
    }
    $credentials = Get-TunnelCredentials $stateDirectory $suppliedTunnelId $suppliedKey -Configure:$Configure
    $stamp = 'node_modules/.codex-bridge-lock'
    $lockHash = (Get-FileHash -Algorithm SHA256 -LiteralPath 'package-lock.json').Hash
    if (!(Test-Path -LiteralPath $stamp -PathType Leaf) -or
        !(Test-Path -LiteralPath 'node_modules/@modelcontextprotocol/sdk/package.json' -PathType Leaf) -or
        (Get-Content -LiteralPath $stamp -Raw).Trim() -ne $lockHash) {
        $npm = (Get-Command npm.cmd -CommandType Application -ErrorAction Stop).Source
        & $npm ci --ignore-scripts --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw 'Could not install the locked Bridge dependencies.' }
        Set-Content -LiteralPath $stamp -Value $lockHash
    }

    $runtime = Install-TunnelRuntime
    $endpoint = "http://127.0.0.1:$port/mcp"
    if (!$env:CODEX_BRIDGE_TOKEN) {
        $env:CODEX_BRIDGE_TOKEN = Get-LoopbackToken $stateDirectory $project $port
    }
    $status = Get-BridgeStatus $endpoint $env:CODEX_BRIDGE_TOKEN
    if (!$status) {
        # A separate console keeps the Bridge and its local approval prompt alive when the Tunnel stops.
        $shell = (Get-Process -Id $PID).Path
        $bridge = Start-Process -FilePath $shell -ArgumentList '-NoLogo -NoProfile -NoExit -Command node.exe src/index.mjs' -WorkingDirectory $project -PassThru
        $deadline = [DateTime]::UtcNow.AddSeconds(90)
        do {
            Start-Sleep -Milliseconds 250
            $status = Get-BridgeStatus $endpoint $env:CODEX_BRIDGE_TOKEN
        } while (!$status -and !$bridge.HasExited -and [DateTime]::UtcNow -lt $deadline)
    }
    if (!$status.ready) {
        throw 'Bridge did not become ready. Check the other PowerShell window for the Codex startup error, then close it after reading the error.'
    }
    Write-Host "Bridge ready ($($status.version)). The Bridge window stays open when the Tunnel stops."

    $env:CONTROL_PLANE_API_KEY = $credentials.GetNetworkCredential().Password
    $env:CONTROL_PLANE_TUNNEL_ID = $credentials.UserName
    Write-Host 'Keep this window open and refresh the existing private ChatGPT connector when the Runtime is ready.'
    $runtimeArgs = @(
        'run'
        "--mcp.server-url=channel=main,url=$endpoint"
        '--control-plane.api-key=env:CONTROL_PLANE_API_KEY'
        '--mcp.extra-headers=X-Codex-Bridge-Token: env:CODEX_BRIDGE_TOKEN'
        '--mcp.discovery-extra-headers=X-Codex-Bridge-Token: env:CODEX_BRIDGE_TOKEN'
        '--mcp.oauth-discovery=disabled'
        '--health.listen-addr=127.0.0.1:0'
    )
    & $runtime @runtimeArgs
    if ($LASTEXITCODE -ne 0) { throw "Tunnel Runtime exited with code $LASTEXITCODE." }
} finally {
    if ($null -ne $suppliedKey) { $env:CONTROL_PLANE_API_KEY = $suppliedKey }
    else { Remove-Item Env:CONTROL_PLANE_API_KEY -ErrorAction SilentlyContinue }
    if ($null -ne $suppliedTunnelId) { $env:CONTROL_PLANE_TUNNEL_ID = $suppliedTunnelId }
    else { Remove-Item Env:CONTROL_PLANE_TUNNEL_ID -ErrorAction SilentlyContinue }
    Pop-Location
}
