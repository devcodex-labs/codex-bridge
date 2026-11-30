#Requires -Version 7.2
[CmdletBinding()]
param([switch]$Configure, [switch]$Doctor, [switch]$Help, [switch]$WebApprovals, [switch]$InitializeFunctionsOnly)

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

function Get-LaunchScope([string]$Project, [int]$Port) {
    $scope = [Text.Encoding]::UTF8.GetBytes("$($Project.ToUpperInvariant())|$Port")
    return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($scope))
}

function Get-LoopbackToken([string]$Directory, [string]$Project, [int]$Port, [switch]$ReadOnly) {
    $path = Join-Path $Directory ("bridge-token-" + (Get-LaunchScope $Project $Port))
    if (!(Test-Path -LiteralPath $path)) {
        if ($ReadOnly) { return $null }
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

function Get-BridgeProbe($Endpoint, $Token) {
    $headers = @{
        'Accept' = 'application/json, text/event-stream'
        'MCP-Protocol-Version' = '2025-06-18'
        'X-Codex-Bridge-Token' = $Token
    }
    $body = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"codex_query","arguments":{"method":"bridge/status"}}}'
    try {
        $reply = Invoke-RestMethod -Uri $Endpoint -Method Post -Headers $headers -ContentType 'application/json' -Body $body -NoProxy -MaximumRedirection 0 -TimeoutSec 2 -SkipHttpErrorCheck -StatusCodeVariable http
        $status = if ($http -eq 200) { $reply.result.structuredContent.result }
        return @{ http = $http; status = $status }
    } catch {
        return $null
    }
}

function Get-LauncherConfig {
    $config = @{ port = 8765 }
    if (Test-Path -LiteralPath 'config.local.json') {
        try {
            $loaded = Get-Content -LiteralPath 'config.local.json' -Raw | ConvertFrom-Json -AsHashtable
            if ($loaded -isnot [Collections.IDictionary]) { throw 'Expected a JSON object.' }
        } catch { throw 'Cannot read config.local.json as a JSON object.' }
        if ($loaded.Contains('port')) { $config.port = $loaded.port }
        if (($config.port -isnot [long] -and $config.port -isnot [int]) -or $config.port -lt 1 -or $config.port -gt 65535) {
            throw 'The local Bridge port must be an integer from 1 to 65535.'
        }
        if ($loaded.Contains('codexExecutable') -and ($loaded.codexExecutable -isnot [string] -or !$loaded.codexExecutable)) {
            throw 'The local codexExecutable must be an absolute path to the native executable.'
        }
        $config.codexExecutable = $loaded.codexExecutable
    }
    return $config
}

function Get-TunnelReadiness([string]$HealthFile) {
    if (!(Test-Path -LiteralPath $HealthFile -PathType Leaf)) {
        return @{ ready = $false; detail = 'No health address recorded. Launch the Tunnel with npm run start.' }
    }
    try { $address = (Get-Content -LiteralPath $HealthFile -Raw).Trim() }
    catch { return @{ ready = $false; detail = 'Cannot read the saved Tunnel health address.' } }
    if ($address -cnotmatch '^http://127\.0\.0\.1:([1-9][0-9]{0,4})/?$' -or [int]$Matches[1] -gt 65535) {
        return @{ ready = $false; detail = 'Invalid loopback Tunnel health address. Restart the Tunnel.' }
    }
    try {
        $response = Invoke-WebRequest -Uri ($address.TrimEnd('/') + '/readyz') -NoProxy -MaximumRedirection 0 -TimeoutSec 2 -SkipHttpErrorCheck
        if ($response.StatusCode -eq 200) { return @{ ready = $true; detail = 'Local readiness endpoint returned HTTP 200.' } }
        return @{ ready = $false; detail = "Local readiness endpoint returned HTTP $($response.StatusCode). Check the Tunnel window." }
    } catch { return @{ ready = $false; detail = 'Tunnel health endpoint is unreachable. Check the Tunnel window.' } }
}

function Invoke-BridgeDoctor([string]$Node, [string]$Project, [string]$Directory, $Config) {
    $probeScript = @'
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { filteredEnvironment } from './src/app-server.mjs';
import { resolveCodexExecutable } from './src/codex-executable.mjs';
try {
  const configured = process.argv[2] || undefined;
  if (configured && !path.isAbsolute(configured)) throw new Error();
  const executable = await resolveCodexExecutable(configured);
  const version = execFileSync(executable, ['--version'], { encoding: 'utf8', timeout: 5000,
    maxBuffer: 65536, windowsHide: true, env: filteredEnvironment() }).trim();
  if (!/^codex(?:-cli)? [\w.+-]+$/.test(version)) throw new Error();
  console.log(version);
} catch { process.exitCode = 1; }
'@
    $codex = $probeScript | & $Node --input-type=module - $Config.codexExecutable 2>$null
    $codexReady = $LASTEXITCODE -eq 0 -and [bool]$codex
    if ($codexReady) { Write-Host "[OK] Codex: $codex" }
    else { Write-Host '[FAIL] Codex: cannot verify the native CLI. Check PATH or codexExecutable.' }

    $port = $Config.port
    $endpoint = "http://127.0.0.1:$port/mcp"
    $bridgeReady = $false
    try {
        $token = $env:CODEX_BRIDGE_TOKEN
        if (!$token) { $token = Get-LoopbackToken $Directory $Project $port -ReadOnly }
        if ($token -cnotmatch '^[A-Za-z0-9_-]{32,128}$') {
            Write-Host '[FAIL] Bridge: no usable loopback credential. Run npm run start.'
        } else {
            $probe = Get-BridgeProbe $endpoint $token
            $bridgeReady = $probe.status.ready -eq $true
            if ($bridgeReady) {
                Write-Host "[OK] Bridge: $endpoint ($($probe.status.version))"
                Write-Host "  Sandbox: $($probe.status.sandbox)"
                Write-Host "  Default model: $($probe.status.defaultModel ?? 'Codex-managed')"
                Write-Host "  Default reasoning effort: $($probe.status.defaultReasoningEffort ?? 'Codex-managed')"
            } elseif ($probe.status) {
                Write-Host '[FAIL] Bridge: listener is reachable, but its Codex App Server is not ready.'
            } elseif ($probe.http) {
                Write-Host "[FAIL] Bridge: HTTP $($probe.http) without an authenticated bridge/status response."
            } else {
                Write-Host "[FAIL] Bridge: no response from $endpoint. Check the Bridge window."
            }
        }
    } catch { Write-Host '[FAIL] Bridge: cannot read the saved loopback credential.' }

    $healthFile = Join-Path $Directory ("tunnel-health-" + (Get-LaunchScope $Project $port))
    $tunnel = Get-TunnelReadiness $healthFile
    $label = if ($tunnel.ready) { 'OK' } else { 'FAIL' }
    Write-Host "[$label] Tunnel Runtime: $($tunnel.detail)"
    if ($codexReady -and $bridgeReady -and $tunnel.ready) { return 0 }
    return 1
}

if ($InitializeFunctionsOnly) { return }
if ($Help) {
    Write-Output 'Usage: npm run start, npm run start:configure, or npm run doctor'
    return
}

$project = Split-Path $PSScriptRoot -Parent
$stateDirectory = Join-Path $env:LOCALAPPDATA 'CodexBridge'
$suppliedTunnelId = $env:CONTROL_PLANE_TUNNEL_ID
$suppliedKey = $env:CONTROL_PLANE_API_KEY
Remove-Item -LiteralPath Env:CONTROL_PLANE_API_KEY, Env:CONTROL_PLANE_TUNNEL_ID -ErrorAction SilentlyContinue
Push-Location $project
try {
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $nodeVersion = & $node --version
    if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v(\d+\.\d+\.\d+)' -or [version]$Matches[1] -lt [version]'22.13.0') {
        throw 'Install Node.js 22.13.0 or later.'
    }
    $config = Get-LauncherConfig
    if ($Doctor) { exit (Invoke-BridgeDoctor $node $project $stateDirectory $config) }
    $port = $config.port
    $credentials = Get-TunnelCredentials $stateDirectory $suppliedTunnelId $suppliedKey -Configure:$Configure
    $stamp = 'node_modules/.codex-bridge-lock'
    $lockHash = (Get-FileHash -Algorithm SHA256 -LiteralPath 'package-lock.json').Hash
    if (!(Test-Path -LiteralPath $stamp -PathType Leaf) -or
        !(Test-Path -LiteralPath 'node_modules/@modelcontextprotocol/sdk/package.json' -PathType Leaf) -or
        (Get-Content -LiteralPath $stamp -Raw).Trim() -ne $lockHash) {
        $npm = (Get-Command npm.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
        & $npm ci --ignore-scripts --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw 'Could not install the locked Bridge dependencies.' }
        Set-Content -LiteralPath $stamp -Value $lockHash
    }

    $runtime = Install-TunnelRuntime
    $endpoint = "http://127.0.0.1:$port/mcp"
    if (!$env:CODEX_BRIDGE_TOKEN) {
        $env:CODEX_BRIDGE_TOKEN = Get-LoopbackToken $stateDirectory $project $port
    }
    $status = (Get-BridgeProbe $endpoint $env:CODEX_BRIDGE_TOKEN).status
    if (!$status) {
        # A separate console keeps the Bridge and its local approval prompt alive when the Tunnel stops.
        $shell = (Get-Process -Id $PID).Path
        $bridgeArgs = '-NoLogo -NoProfile -NoExit -Command node.exe src/index.mjs'
        if ($WebApprovals) { $bridgeArgs += ' --web-approvals' }
        $bridge = Start-Process -FilePath $shell -ArgumentList $bridgeArgs -WorkingDirectory $project -PassThru
        $deadline = [DateTime]::UtcNow.AddSeconds(90)
        do {
            Start-Sleep -Milliseconds 250
            $status = (Get-BridgeProbe $endpoint $env:CODEX_BRIDGE_TOKEN).status
        } while (!$status -and !$bridge.HasExited -and [DateTime]::UtcNow -lt $deadline)
    }
    if (!$status.ready) {
        throw 'Bridge did not become ready. Check the other PowerShell window for the Codex startup error, then close it after reading the error.'
    }
    if ($WebApprovals -and (!$status.browserApprovals -or $status.approvalsReviewer -ne 'user')) {
        throw 'The running Bridge does not use interactive browser approvals. Stop it in its own window before starting with the deprecated override.'
    }
    Write-Host "Bridge ready ($($status.version)). The Bridge window stays open when the Tunnel stops."

    New-Item -ItemType Directory -Path $stateDirectory -Force | Out-Null
    $healthFile = Join-Path $stateDirectory ("tunnel-health-" + (Get-LaunchScope $project $port))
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
        "--health.url-file=$healthFile"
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
