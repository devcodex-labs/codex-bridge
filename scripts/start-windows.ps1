#Requires -Version 7.2
[CmdletBinding()]
param([switch]$Configure, [switch]$Doctor, [switch]$Help, [switch]$WebApprovals, [switch]$InitializeFunctionsOnly, [switch]$Installed,
    [Alias('Config')][string]$ConfigurationPath,
    [ValidateSet('start', 'stop', 'restart', 'status', 'logs')][string]$Lifecycle,
    [ValidateSet('enable', 'disable', 'status')][string]$Autostart,
    [string]$NodeExecutable, [switch]$ScheduledStart,
    [ValidatePattern('^[a-f0-9]{32}$')][string]$ManagedRun,
    [ValidatePattern('^[a-f0-9]{64}$')][string]$ExpectedInstance)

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

function Get-TunnelCredentials([string]$Directory, [string]$TunnelId, [string]$SuppliedKey, [switch]$Configure, [switch]$SavedOnly) {
    $path = Join-Path $Directory 'tunnel.local.json'
    if ($Configure) { $TunnelId = $null; $SuppliedKey = $null }
    $fromEnvironment = $TunnelId -or $SuppliedKey
    if ($SavedOnly -or (!$Configure -and !$fromEnvironment -and (Test-Path -LiteralPath $path))) {
        try {
            $saved = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
            if ($saved.tunnelId -isnot [string] -or $saved.tunnelId -cnotmatch '^tunnel_([a-z0-9]{4}_)?[a-z0-9]{32}$') { throw 'Invalid Tunnel ID.' }
            $key = ConvertTo-SecureString -String $saved.runtimeKeyDpapi
            if (!$key.Length) { throw 'Empty Tunnel Runtime Key.' }
            return @{ credential = [PSCredential]::new($saved.tunnelId, $key); save = $false }
        } catch { throw 'Cannot load saved Tunnel credentials. Run npm run start:configure.' }
    }

    if (!$TunnelId) { $TunnelId = Read-Host 'Existing ChatGPT Tunnel ID' }
    if ($TunnelId -cnotmatch '^tunnel_([a-z0-9]{4}_)?[a-z0-9]{32}$') { throw 'Invalid Tunnel ID.' }
    $key = if ($SuppliedKey) { ConvertTo-SecureString -String $SuppliedKey -AsPlainText }
        else { Read-Host 'Existing ChatGPT Tunnel Runtime Key' -AsSecureString }
    $credential = [PSCredential]::new($TunnelId, $key)
    if ([string]::IsNullOrWhiteSpace($credential.GetNetworkCredential().Password)) { throw 'Tunnel Runtime Key is required.' }
    return @{ credential = $credential; save = !$fromEnvironment }
}

function Get-LoopbackToken([string]$Directory, [switch]$ReadOnly) {
    $path = Join-Path $Directory 'bridge-token'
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

function Get-TunnelRuntimeSpec([string]$StateDirectory) {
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
    $directory = Join-Path $StateDirectory "runtime\$version\$arch"
    return @{ version = $version; arch = $arch; directory = $directory
        path = Join-Path $directory 'tunnel-client-runtime.exe'; zipHash = $zipHashes[$arch]; exeHash = $exeHashes[$arch] }
}

function Get-TunnelRuntimeIdentity($Spec) {
    try {
        $file = Get-Item -LiteralPath $Spec.path -ErrorAction Stop
        if ($file.PSIsContainer) { return 'unknown' }
        if ((Get-FileHash -Algorithm SHA256 -LiteralPath $Spec.path -ErrorAction Stop).Hash -ne $Spec.exeHash) { return 'mismatch' }
        return 'match'
    } catch {
        if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { return 'missing' }
        return 'unknown'
    }
}

function Test-TunnelProcessScope([int]$ProcessId, [string]$HealthFile, [int]$BridgePort) {
    # Called only after checking the listener PID, image path and pinned file digest.
    # The target command line stays in local memory and is never returned or logged.
    $process = @(Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $ProcessId" `
        -Property ProcessId,CommandLine -OperationTimeoutSec 2 -ErrorAction Stop)
    if ($process.Count -ne 1 -or $process[0].ProcessId -ne $ProcessId -or !$process[0].CommandLine) { return $false }
    if (!('CodexBridge.TunnelLaunchArguments' -as [type])) {
        Add-Type -ErrorAction Stop -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace CodexBridge {
    public static class TunnelLaunchArguments {
        [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern IntPtr CommandLineToArgvW(string commandLine, out int count);
        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern IntPtr LocalFree(IntPtr memory);

        public static bool Match(string commandLine, string endpoint, string healthFile) {
            if (String.IsNullOrWhiteSpace(commandLine) || Char.IsWhiteSpace(commandLine[0])) return false;
            // The native parser tolerates an open quote at end of input. Refuse it
            // here rather than accepting arguments from an ambiguous launch string.
            bool quoted = false;
            int slashes = 0;
            foreach (char c in commandLine) {
                if (c == '\\') { slashes++; continue; }
                if (c == '"' && slashes % 2 == 0) quoted = !quoted;
                if (c == '\0' || c == '\r' || c == '\n') return false;
                slashes = 0;
            }
            if (quoted) return false;

            IntPtr arguments = CommandLineToArgvW(commandLine, out int count);
            if (arguments == IntPtr.Zero) return false;
            try {
                bool endpointSeen = false, healthSeen = false;
                for (int i = 1; i < count; i++) {
                    string argument = Marshal.PtrToStringUni(Marshal.ReadIntPtr(arguments, i * IntPtr.Size));
                    if (argument == "--") return false;
                    int equals = argument.IndexOf('=');
                    string name = equals < 0 ? argument : argument.Substring(0, equals);
                    if (name.Equals("--mcp.server-url", StringComparison.OrdinalIgnoreCase) ||
                        name.Equals("-mcp.server-url", StringComparison.OrdinalIgnoreCase)) {
                        if (endpointSeen || !argument.Equals("--mcp.server-url=" + endpoint, StringComparison.Ordinal)) return false;
                        endpointSeen = true;
                    } else if (name.Equals("--health.url-file", StringComparison.OrdinalIgnoreCase) ||
                               name.Equals("-health.url-file", StringComparison.OrdinalIgnoreCase)) {
                        if (healthSeen || name != "--health.url-file" || equals < 0 ||
                            !argument.Substring(equals + 1).Equals(healthFile, StringComparison.OrdinalIgnoreCase)) return false;
                        healthSeen = true;
                    }
                }
                return endpointSeen && healthSeen;
            } finally { LocalFree(arguments); }
        }
    }
}
'@
    }
    return [CodexBridge.TunnelLaunchArguments]::Match($process[0].CommandLine,
        "channel=main,url=http://127.0.0.1:$BridgePort/mcp", [IO.Path]::GetFullPath($HealthFile))
}

function Get-TunnelListenerIdentity([int]$HealthPort, $Spec, [string]$HealthFile, [int]$BridgePort) {
    $unknown = @{ state = 'unknown' }
    try {
        # An IPv4 wildcard or a dual-stack listener could answer the IPv4 request.
        $listeners = @(Get-NetTCPConnection -LocalPort $HealthPort -State Listen -ErrorAction Stop | Where-Object {
            $ip = $null
            if (![Net.IPAddress]::TryParse($_.LocalAddress, [ref]$ip)) { return $true }
            if ($ip.IsIPv4MappedToIPv6) { $ip = $ip.MapToIPv4() }
            $ip.Equals([Net.IPAddress]::Loopback) -or $ip.Equals([Net.IPAddress]::Any) -or $ip.Equals([Net.IPAddress]::IPv6Any)
        })
        if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1' -or $listeners[0].OwningProcess -le 0) {
            return $unknown
        }
        $owner = Get-Process -Id $listeners[0].OwningProcess -ErrorAction Stop
        if (!$owner.Path -or !$owner.StartTime) { return $unknown }
        if ($owner.Path -ine $Spec.path) { return @{ state = 'mismatch' } }
        $disk = Get-TunnelRuntimeIdentity $Spec
        if ($disk -ne 'match') { return @{ state = $(if ($disk -eq 'mismatch') { 'mismatch' } else { 'unknown' }) } }
        if (!(Test-TunnelProcessScope $owner.Id $HealthFile $BridgePort)) { return $unknown }
        return @{ state = 'match'; id = $owner.Id; started = $owner.StartTime.ToUniversalTime() }
    } catch { return $unknown }
}

function Install-TunnelRuntime([string]$StateDirectory) {
    $spec = Get-TunnelRuntimeSpec $StateDirectory
    $version = $spec.version
    $arch = $spec.arch
    $directory = $spec.directory
    $runtime = $spec.path
    if (Test-Path -LiteralPath $runtime -PathType Leaf) {
        if ((Get-TunnelRuntimeIdentity $spec) -ne 'match') {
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
        if ((Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash -ne $spec.zipHash) {
            throw 'Downloaded Tunnel Runtime archive checksum mismatch.'
        }
        Expand-Archive -LiteralPath $zip -DestinationPath $staging
        $extracted = Join-Path $staging 'tunnel-client-runtime.exe'
        if ((Get-FileHash -Algorithm SHA256 -LiteralPath $extracted).Hash -ne $spec.exeHash) {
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

function Get-LauncherConfig([string]$Node, [string]$Project, [string[]]$ConfigArguments) {
    # Run before Push-Location so Node resolves relative paths against the caller's directory.
    $json = & $Node (Join-Path $Project 'src/index.mjs') --launcher-config @ConfigArguments
    if ($LASTEXITCODE -ne 0) { throw 'Cannot load the Bridge configuration.' }
    return ($json | ConvertFrom-Json -AsHashtable)
}

function Get-BridgeCommand([string]$Node, [string]$Project, $Config) {
    $entry = (Join-Path $Project 'src/index.mjs').Replace("'", "''")
    $command = '$env:CODEX_BRIDGE_EXPECT_INSTANCE = ''{0}''; & ''{1}'' ''{2}''' -f
        $Config.instanceId, $Node.Replace("'", "''"), $entry
    if ($Config.installed) { $command += ' --installed' }
    if ($Config.configPath) { $command += " '$($Config.configPath.Replace("'", "''"))'" }
    return [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
}

function Get-TunnelHealthAddress([string]$HealthFile) {
    try {
        $record = Get-Item -LiteralPath $HealthFile -ErrorAction Stop
        if ($record.PSIsContainer -or $record.LinkType -or $record.Length -gt 64) {
            return @{ ready = $false; detail = 'Invalid local Tunnel health record. Check the launcher state.' }
        }
        $address = (Get-Content -LiteralPath $HealthFile -Raw -ErrorAction Stop).Trim()
    } catch {
        if ($_.CategoryInfo.Category -eq 'ObjectNotFound') {
            return @{ ready = $false; detail = 'No health address recorded. Launch the Tunnel with npm run start.' }
        }
        return @{ ready = $false; detail = 'Cannot read the saved Tunnel health address.' }
    }
    if ($address -cnotmatch '^http://127\.0\.0\.1:([1-9][0-9]{0,4})/?$' -or [int]$Matches[1] -gt 65535) {
        return @{ ready = $false; detail = 'Invalid loopback Tunnel health address. Restart the Tunnel.' }
    }
    return @{ port = [int]$Matches[1] }
}

function Get-TunnelReadiness([string]$HealthFile, $Spec, [int]$BridgePort, [int]$ExpectedRuntimePid) {
    $health = Get-TunnelHealthAddress $HealthFile
    if (!$health.port) { return $health }
    $healthPort = $health.port
    $before = Get-TunnelListenerIdentity $healthPort $Spec $HealthFile $BridgePort
    if ($ExpectedRuntimePid -and $before.id -ne $ExpectedRuntimePid) {
        return @{ ready = $false; binding = 'unknown'; detail = 'The Tunnel listener is not owned by this launcher.' }
    }
    if ($before.state -ne 'match') {
        $detail = if ($before.state -eq 'mismatch') { 'Loopback listener does not match the pinned Tunnel Runtime.' }
            else { 'Tunnel readiness unknown: cannot verify the loopback listener and its launch scope.' }
        return @{ ready = $false; binding = $before.state; detail = $detail }
    }
    try {
        $response = Invoke-WebRequest -Uri "http://127.0.0.1:$healthPort/readyz" -NoProxy -MaximumRedirection 0 -DisableKeepAlive -TimeoutSec 2 -SkipHttpErrorCheck
        $status = [int]$response.StatusCode
    } catch {
        $status = [int]$_.Exception.Response.StatusCode
        if ($status -lt 100 -or $status -gt 599) {
            return @{ ready = $false; binding = 'unknown'; detail = 'Tunnel health request did not complete. Check the Tunnel window.' }
        }
        return @{ ready = $false; binding = 'unknown'; httpStatus = $status; detail = "Tunnel health request stopped at HTTP $status." }
    }
    $after = Get-TunnelListenerIdentity $healthPort $Spec $HealthFile $BridgePort
    if ($after.state -ne 'match' -or $after.id -ne $before.id -or $after.started -ne $before.started) {
        return @{ ready = $false; binding = 'unknown'; httpStatus = $status
            detail = "Tunnel readiness unknown: listener identity changed or could not be reverified after HTTP $status." }
    }
    if ($status -eq 200) { return @{ ready = $true; binding = 'match'; httpStatus = $status; detail = 'Verified local Tunnel listener returned HTTP 200.' } }
    return @{ ready = $false; binding = 'match'; httpStatus = $status; detail = "Verified local Tunnel listener returned HTTP $status. Check the Tunnel window." }
}

function Read-TunnelPollObservation([int]$Port) {
    try {
        $response = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health/control-plane" -NoProxy -MaximumRedirection 0 `
            -DisableKeepAlive -TimeoutSec 2 -SkipHttpErrorCheck
        if ($response.StatusCode -ne 200 -or $response.Content.Length -gt 8192) { return }
        $poll = ConvertFrom-Json -InputObject $response.Content -AsHashtable
        if ($poll -is [Collections.IDictionary] -and $poll.schema_version -is [long] -and $poll.schema_version -eq 1 -and
            $poll.component -ceq 'control-plane' -and $poll.details -is [Collections.IDictionary] -and !$poll.limited) { return $poll }
    } catch {}
}

function Get-TunnelSuccessfulPollTime($Observation, [datetime]$Started, [datetime]$Now) {
    $count = $Observation.details.consecutive_failures
    if ($Observation.status -cne 'ok' -or $Observation.state -cnotin 'idle','polling','backpressured' -or
        ($count -isnot [long] -and $count -isnot [int]) -or $count -ne 0) { return }
    $success = ConvertFrom-TunnelHealthTime $Observation.details.last_success
    if ($success -and $success -ge $Started -and $success -le $Now) { return $success }
}

function Confirm-TunnelPollListener([int]$Port, $Before, [string]$HealthFile, $Spec, [int]$BridgePort) {
    $after = Get-TunnelListenerIdentity $Port $Spec $HealthFile $BridgePort
    return ($after.state -eq 'match' -and $after.id -eq $Before.id -and $after.started -eq $Before.started -and
        (Get-TunnelHealthAddress $HealthFile).port -eq $Port)
}

function Save-VerifiedTunnelCredentials($Candidate, [string]$HealthFile, $Spec, [int]$BridgePort,
    $RuntimeProcess, [double]$TimeoutSeconds = 90) {
    if (!$Candidate.save) { return 'not-requested' }
    if ($RuntimeProcess.HasExited) { return 'unverified' }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $started = $RuntimeProcess.StartTime.ToUniversalTime()
    $boundPort = $null
    while (!$RuntimeProcess.HasExited -and $timer.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
        $port = (Get-TunnelHealthAddress $HealthFile).port
        $before = if ($port) { Get-TunnelListenerIdentity $port $Spec $HealthFile $BridgePort }
        $ownsListener = $before.state -eq 'match' -and $before.id -eq $RuntimeProcess.Id -and $before.started -eq $started
        if ($boundPort -and ($port -ne $boundPort -or !$ownsListener)) { return 'listener-changed' }
        if ($ownsListener) {
            $boundPort = $port
            $poll = Read-TunnelPollObservation $port
            if (!$poll) { return 'health-unavailable' }
            if ($poll.details.http_status -in 401,403,404) { return 'authorization-failed' }
            if ($poll.state -eq 'stopped') { return 'runtime-stopped' }
            $success = Get-TunnelSuccessfulPollTime $poll $started ([datetime]::UtcNow)
            if ($success) {
                # The component response has no runtime metadata. Read it from the same listener.
                try {
                    $http = @{ NoProxy = $true; MaximumRedirection = 0; DisableKeepAlive = $true; TimeoutSec = 2; SkipHttpErrorCheck = $true }
                    $ready = Invoke-WebRequest -Uri "http://127.0.0.1:$port/readyz" @http
                    $response = Invoke-WebRequest -Uri "http://127.0.0.1:$port/health" @http
                    if ($response.StatusCode -ne 200) { return 'health-unavailable' }
                    $health = ConvertFrom-Json -InputObject $response.Content -AsHashtable
                    $runtimeStarted = ConvertFrom-TunnelHealthTime $health.runtime.started_at
                } catch { return 'health-unavailable' }
                if ($ready.StatusCode -ne 200 -or $health.ready -ne $true -or
                    $health.schema_version -ne 1 -or !$runtimeStarted -or $runtimeStarted -lt $started -or
                    $success -lt $runtimeStarted) { return 'unverified' }
                $credential = $Candidate.credential
                $state = @{ tunnelId = $credential.UserName
                    runtimeKeyDpapi = (ConvertFrom-SecureString -SecureString $credential.Password) }
                if (!(Confirm-TunnelPollListener $port $before $HealthFile $Spec $BridgePort)) { return 'listener-changed' }
                if ($RuntimeProcess.HasExited -or $timer.Elapsed.TotalSeconds -ge $TimeoutSeconds) { break }
                $path = Join-Path (Split-Path -Parent $HealthFile) 'tunnel.local.json'
                Write-LocalState -Path $path -Content ($state | ConvertTo-Json -Compress) -Replace
                return 'saved'
            }
        }
        Start-Sleep -Milliseconds 250
    }
    return 'unverified'
}

function ConvertFrom-TunnelHealthTime($Value) {
    if ($Value -is [datetime]) { return $Value.ToUniversalTime() }
    $time = [DateTimeOffset]::MinValue
    if ($Value -is [string] -and $Value -cmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$' -and
        [DateTimeOffset]::TryParse($Value, [Globalization.CultureInfo]::InvariantCulture,
        [Globalization.DateTimeStyles]::AssumeUniversal, [ref]$time)) { return $time.UtcDateTime }
}

function Get-TunnelPollState($Observation, [datetime]$Started, [datetime]$Now) {
    if (!$Observation) { return 'unknown' }
    $details = $Observation.details
    $failures = $details.consecutive_failures
    if ($failures -isnot [long] -or $failures -lt 0) { return 'unknown' }
    if ($Observation.state -ceq 'stopped') { return 'stopped' }
    $success = ConvertFrom-TunnelHealthTime $details.last_success
    if ($details.last_success -and (!$success -or $success -lt $Started -or $success -gt $Now)) { return 'unknown' }
    if ($failures -eq 0 -and $Observation.state -cin 'starting','idle','polling','backpressured') {
        if (!$success -and $Observation.status -ceq 'unknown') { return 'connecting' }
        # v0.0.21 defaults to a 30s long-poll plus a 5s deadline guardrail.
        if ($success -and ($Now - $success).TotalSeconds -le 75 -and (Get-TunnelSuccessfulPollTime $Observation $Started $Now)) { return 'connected' }
    }
    if ($failures -gt 0 -and $Observation.status -ceq 'degraded' -and $Observation.state -cin 'backoff','polling') {
        $failure = ConvertFrom-TunnelHealthTime $details.last_error
        if (!$failure -or $failure -lt $Started -or $failure -gt $Now -or ($Now - $failure).TotalSeconds -gt 75) { return 'unknown' }
        $code = $details.http_status
        if ($details.failure_category -ceq 'http_error' -and $code -is [long] -and $code -in 401,403,404) { return 'authorization-failed' }
        if (($details.failure_category -cin 'timeout','network_error' -and !$code) -or
            ($details.failure_category -ceq 'http_error' -and $code -is [long] -and ($code -in 408,429 -or ($code -ge 500 -and $code -le 599)))) {
            return 'retrying'
        }
    }
    return 'unknown'
}

function Get-TunnelControlPlaneState([string]$HealthFile, $Spec, [int]$BridgePort, [int]$ExpectedRuntimePid) {
    try {
        $port = (Get-TunnelHealthAddress $HealthFile).port
        if (!$port) { return 'unknown' }
        $before = Get-TunnelListenerIdentity $port $Spec $HealthFile $BridgePort
        if ($before.state -ne 'match' -or ($ExpectedRuntimePid -and $before.id -ne $ExpectedRuntimePid)) { return 'unknown' }
        $poll = Read-TunnelPollObservation $port
        if (!$poll -or !(Confirm-TunnelPollListener $port $before $HealthFile $Spec $BridgePort)) { return 'unknown' }
        return (Get-TunnelPollState $poll $before.started ([datetime]::UtcNow))
    } catch { return 'unknown' }
}

function Show-TunnelControlPlaneState([string]$State) {
    $message = switch -CaseSensitive ($State) {
        'connected' { 'Connected (recent successful poll). ChatGPT Connector reachability is separate.' }
        'connecting' { 'Connecting (waiting for the first successful poll).' }
        'retrying' { 'Retrying after a temporary failure. If OpenAI services are unreachable, check your network connection.' }
        'authorization-failed' { 'Failed (the service rejected the poll). Check Tunnel access and run configure if credentials or configuration need updating.' }
        'stopped' { 'Stopped.' }
        default { 'Unknown (no verified fresh polling state). Check logs and network access if this persists.' }
    }
    Write-Host "[INFO] Tunnel control plane: $message"
}

function Invoke-TunnelRuntime($Spec, [string[]]$RuntimeArguments, $Candidate, [string]$HealthFile, [int]$BridgePort,
    $Managed, $StopEvent, $Bridge, [string]$LifecycleFile, $Config, [string]$InstanceDirectory) {
    $start = [Diagnostics.ProcessStartInfo]::new($Spec.path)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = [bool]$Managed
    $start.WorkingDirectory = (Get-Location).ProviderPath
    foreach ($argument in $RuntimeArguments) { $start.ArgumentList.Add($argument) }
    $start.Environment['CONTROL_PLANE_API_KEY'] = $Candidate.credential.GetNetworkCredential().Password
    $start.Environment['CONTROL_PLANE_TUNNEL_ID'] = $Candidate.credential.UserName
    # Share the launcher's console and standard handles so output streams live and Ctrl+C reaches the Runtime.
    $runtime = [Diagnostics.Process]::Start($start)
    try {
        if ($Managed) {
            $Managed.runtime = @{ pid = $runtime.Id; started = $runtime.StartTime.ToUniversalTime().Ticks }
        }
        if ($Candidate.save) {
            Write-Host 'Waiting for a successful Tunnel control-plane poll before saving credentials.'
            try { $result = Save-VerifiedTunnelCredentials $Candidate $HealthFile $Spec $BridgePort $runtime }
            catch { $result = 'verification-error' }
            if ($result -eq 'saved') { Write-Host 'Saved Tunnel credentials for this Windows user.' }
            else { Write-Host "Tunnel credentials were not saved ($result)." }
        }
        if ($Managed) {
            $deadline = [DateTime]::UtcNow.AddSeconds(90)
            $pollCheck = [Diagnostics.Stopwatch]::StartNew()
            $nextPollCheck = 0
            $notice = @{ sent = @{}; delayed = $false }
            while (!$StopEvent.WaitOne(250) -and !$Bridge.HasExited -and !$runtime.HasExited) {
                if ($Managed.phase -eq 'starting' -and
                    (Test-ManagedReadiness $Config $InstanceDirectory $Managed)) {
                    Set-LifecyclePhase $Managed $LifecycleFile 'ready' 'ready'
                }
                if ($Managed.phase -eq 'starting' -and [DateTime]::UtcNow -ge $deadline) {
                    throw 'Bridge and Tunnel did not become ready.'
                }
                if ($Managed.phase -eq 'ready' -and $pollCheck.Elapsed.TotalSeconds -ge $nextPollCheck) {
                    $control = Get-TunnelControlPlaneState $HealthFile $Spec $BridgePort $runtime.Id
                    if ($StopEvent.WaitOne(0) -or $Bridge.HasExited -or $runtime.HasExited) { break }
                    if ($Managed.controlPlane -cne $control) {
                        $Managed.controlPlane = $control
                        try { Set-LifecyclePhase $Managed $LifecycleFile $Managed.phase "control-plane-$control" } catch {}
                    }
                    if ($ScheduledStart) { Update-BridgeNetworkNotice $notice $control $pollCheck.Elapsed.TotalSeconds $Config $PSCommandPath $node $project }
                    $nextPollCheck = $pollCheck.Elapsed.TotalSeconds + 10
                }
            }
            if ($StopEvent.WaitOne(0)) { return }
            if ($runtime.HasExited) { throw 'The managed Tunnel Runtime exited. Check logs and doctor.' }
            throw 'The managed Bridge process exited. Check logs and doctor.'
        }
        while (!$runtime.HasExited) { Start-Sleep -Milliseconds 250 }
        if ($runtime.ExitCode -ne 0) { throw "Tunnel Runtime exited with code $($runtime.ExitCode)." }
    } finally {
        try {
            # Give the shared console's Ctrl+C event time to stop this child gracefully.
            if (!$runtime.WaitForExit(1500)) {
                try { $runtime.Kill() } catch [InvalidOperationException] { if (!$runtime.HasExited) { throw } }
            }
        } finally { $runtime.Dispose() }
    }
}

function Show-TunnelRuntimeDiagnostics([string]$Directory, [string]$HealthFile, [int]$BridgePort) {
    $spec = $null
    try {
        $spec = Get-TunnelRuntimeSpec $Directory
        $identity = Get-TunnelRuntimeIdentity $spec
        Write-Host "[INFO] Tunnel Runtime cache v$($spec.version) ($($spec.arch)): $identity"
    } catch {
        Write-Host '[INFO] Tunnel Runtime cache: unknown'
    }
    $readiness = Get-TunnelReadiness $HealthFile $spec $BridgePort
    Write-Host "[INFO] Tunnel Runtime listener identity: $($readiness.binding ?? 'unknown')"
    $label = if ($readiness.ready) { 'OK' } else { 'FAIL' }
    Write-Host "[$label] Tunnel Runtime local readiness: $($readiness.detail)"
    Show-TunnelControlPlaneState (Get-TunnelControlPlaneState $HealthFile $spec $BridgePort)
    Write-Host '[INFO] ChatGPT Connector reachability: not checked'
    return $readiness
}

function Get-DeploymentProbe([string]$Node, $Config, [switch]$WithChrome) {
    $options = @{ codexExecutable = $Config.codexExecutable; installed = [bool]$Config.installed }
    if ($WithChrome) {
        $options.chrome = @(
            foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA)) {
                if (!$base) { continue }
                $file = Get-Item -LiteralPath (Join-Path $base 'Google\Chrome\Application\chrome.exe') -ErrorAction SilentlyContinue
                if ($file -and !$file.PSIsContainer) { @{ path = $file.FullName; version = $file.VersionInfo.ProductVersion } }
            }
        )
    }
    $probeScript = @'
import path from 'node:path';
import { filteredEnvironment } from './src/app-server.mjs';
import { pinNativeExecutable, resolveCodexExecutable } from './src/codex-executable.mjs';
import { bridgeVersion, readDeployment } from './src/deployment.mjs';

const options = JSON.parse(process.argv[2]);
const { build } = await readDeployment(undefined, { installed: options.installed });
let native = null;
let browser;
let windowsMcp;
try {
  const configured = options.codexExecutable || undefined;
  if (configured && !path.isAbsolute(configured)) throw new Error();
  const executable = await resolveCodexExecutable(configured);
  const env = filteredEnvironment();
  native = await pinNativeExecutable(executable, { cwd: process.cwd(), env });
  if (options.chrome) {
    const { inspectOptionalMcp } = await import('./scripts/chrome-doctor.mjs');
    ({ browser, windowsMcp } = await inspectOptionalMcp(executable, { env, chrome: options.chrome }));
  }
} catch { /* The launcher reports local diagnostics without command stderr or paths. */ }
console.log(JSON.stringify({ bridgeVersion, build, native, browser, windowsMcp }));
'@
    $json = $probeScript | & $Node --input-type=module - ($options | ConvertTo-Json -Compress) 2>$null
    if ($LASTEXITCODE -ne 0 -or !$json) { return $null }
    try { return ($json | ConvertFrom-Json) } catch { return $null }
}

function Show-BridgeDeployment($Running, $Expected) {
    Write-Host "  Running Bridge: $($Running.bridgeVersion ?? 'unknown'), Codex: $($Running.codexVersion ?? $Running.version ?? 'unknown')"
    Write-Host "  Running build: $($Running.build.state ?? 'unknown') $($Running.build.commit ?? '-') $($Running.build.sha256 ?? '-')"
    Write-Host "  Expected Bridge: $($Expected.bridgeVersion ?? 'unknown'), Codex: $($Expected.native.version ?? 'unknown')"
    Write-Host "  Expected build: $($Expected.build.state ?? 'unknown') $($Expected.build.commit ?? '-') $($Expected.build.sha256 ?? '-')"
    $comparable = $Running.bridgeVersion -and $Running.build.sha256 -and $Expected.build.sha256
    $localMismatch = ($Running.bridgeVersion -and $Expected.bridgeVersion -and
        $Running.bridgeVersion -cne $Expected.bridgeVersion) -or ($comparable -and
        ($Running.build.sha256 -cne $Expected.build.sha256 -or ($Running.build.commit -and $Expected.build.commit -and
        $Running.build.commit -cne $Expected.build.commit)))
    $nativeComparable = $Running.nativeIdentity.sha256 -and $Expected.native.sha256
    $runningCodex = $Running.codexVersion ?? $Running.version
    $nativeMismatch = ($runningCodex -and $Expected.native.version -and $runningCodex -cne $Expected.native.version) -or
        ($nativeComparable -and $Running.nativeIdentity.sha256 -cne $Expected.native.sha256)
    if ($localMismatch) { Write-Warning 'Running Bridge deployment differs from the expected installation. Arrange a manual restart when safe.' }
    if ($nativeMismatch) { Write-Warning 'Running Codex identity differs from the configured executable. Arrange a manual update when safe.' }
    if ($Running.recovery.failure -in 'native-identity-mismatch', 'native-identity-unavailable') {
        Write-Warning "Native recovery stopped ($($Running.recovery.failure)). Check the intended executable before restarting Bridge manually."
    }
    if (!$comparable -or !$nativeComparable -or $Running.build.state -eq 'unknown' -or $Expected.build.state -eq 'unknown') {
        Write-Warning 'Deployment identity is unknown or only partly verifiable.'
    }
    if ($Running.build.state -in 'dirty', 'mismatch' -or $Expected.build.state -in 'dirty', 'mismatch') {
        Write-Warning 'Deployment source or dependency metadata does not match its recorded baseline.'
    }
    $packageMode = $Expected.build.mode -eq 'package'
    if ($packageMode) { Write-Host '  Package source provenance: unverified' }
    $sameMode = ($Running.build.mode -eq 'package') -eq $packageMode
    $requiredState = if ($packageMode) { 'package-match' } else { 'clean' }
    return ($comparable -and $nativeComparable -and !$localMismatch -and !$nativeMismatch -and $sameMode -and
        $Running.build.state -eq $requiredState -and $Expected.build.state -eq $requiredState)
}

function Invoke-BridgeDoctor([string]$Node, [string]$Directory, $Config) {
    $expected = Get-DeploymentProbe $Node $Config -WithChrome
    $instanceDirectory = Join-Path $Directory ("instances/" + $Config.instanceId)
    $codexReady = [bool]$expected.native.version
    if ($codexReady) { Write-Host "[OK] Codex: $($expected.native.version)" }
    else { Write-Host '[FAIL] Codex: cannot verify the native CLI identity. Check PATH or codexExecutable.' }
    $port = $Config.port
    $endpoint = "http://127.0.0.1:$port/mcp"
    $bridgeReady = $false
    $identityReady = $false
    try {
        $token = $env:CODEX_BRIDGE_TOKEN
        if (!$token) { $token = Get-LoopbackToken $instanceDirectory -ReadOnly }
        if ($token -cnotmatch '^[A-Za-z0-9_-]{32,128}$') {
            Write-Host '[FAIL] Bridge: no usable loopback credential. Run npm run start.'
        } else {
            $probe = Get-BridgeProbe $endpoint $token
            $bridgeReady = $probe.status.ready -eq $true -and $probe.status.build.instanceId -ceq $Config.instanceId
            if ($probe.status) { $identityReady = Show-BridgeDeployment $probe.status $expected }
            if ($bridgeReady) {
                Write-Host "[OK] Bridge: $endpoint"
                Write-Host "  Sandbox: $($probe.status.sandbox)"
                Write-Host "  Default model: $($probe.status.defaultModel ?? 'Codex-managed')"
                Write-Host "  Default reasoning effort: $($probe.status.defaultReasoningEffort ?? 'Codex-managed')"
            } elseif ($probe.status -and $probe.status.build.instanceId -cne $Config.instanceId) {
                Write-Host '[FAIL] Bridge: loopback listener belongs to another or unverified instance.'
            } elseif ($probe.status) {
                Write-Host '[FAIL] Bridge: listener is reachable, but its Codex App Server is not ready.'
            } elseif ($probe.http) {
                Write-Host "[FAIL] Bridge: HTTP $($probe.http) without an authenticated bridge/status response."
            } else {
                Write-Host "[FAIL] Bridge: no response from $endpoint. Check the Bridge window."
            }
        }
    } catch { Write-Host '[FAIL] Bridge: cannot read the saved loopback credential.' }

    $healthFile = Join-Path $instanceDirectory 'health-url'
    $tunnel = Show-TunnelRuntimeDiagnostics $Directory $healthFile $port
    $browser = $expected.browser
    Write-Host "[OPTIONAL] Chrome MCP inventory: $($browser.inventory ?? 'unavailable'); native discovery and runtime health not checked"
    foreach ($entry in $browser.entries) {
        Write-Host "  $($entry.name): $($entry.configuration), $($entry.action); entry=$($entry.entry)"
        if ($entry.version) {
            Write-Host "    MCP $($entry.version); source=$($entry.source); $($entry.location); Chrome=$($entry.chromeVersion ?? 'unknown'); $($entry.compatibility)"
        }
    }
    $windows = $expected.windowsMcp
    Write-Host "[OPTIONAL] Windows MCP: inventory=$($windows.inventory ?? 'unavailable'); configuration=$($windows.configuration ?? 'unknown'); entry=$($windows.entry ?? 'not-checked'); resolution=$($windows.resolution ?? 'not-checked')"
    Write-Host "  Package version: $($windows.version ?? 'unknown'); source=$($windows.source ?? 'unknown'); native discovery, startup and desktop operation not checked"
    if ($codexReady -and $bridgeReady -and $tunnel.ready -and $identityReady) { return 0 }
    return 1
}

if ($InitializeFunctionsOnly) { return }
if ($WebApprovals) {
    throw 'Usage: --web-approvals is no longer supported. Set approvalPolicy and approvalsReviewer in the Bridge configuration.'
}
if ($Help) {
    Write-Output 'Usage: npm run start, npm run start:configure, or npm run doctor, with optional -- --config <path>'
    return
}

$project = Split-Path $PSScriptRoot -Parent
$node = if ($NodeExecutable) {
    if (![IO.Path]::IsPathFullyQualified($NodeExecutable) -or !(Test-Path -LiteralPath $NodeExecutable -PathType Leaf)) {
        throw 'The pinned Node executable is unavailable.'
    }
    $NodeExecutable
} else { (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source }
if ($ScheduledStart) {
    if (!$ExpectedInstance -or !$NodeExecutable -or ($Lifecycle -ne 'start' -and !$ManagedRun)) {
        throw 'Invalid scheduled Bridge launch.'
    }
    Remove-Item Env:CONTROL_PLANE_TUNNEL_ID, Env:CONTROL_PLANE_API_KEY, Env:CODEX_BRIDGE_TOKEN, Env:NODE_OPTIONS, Env:NODE_PATH -ErrorAction SilentlyContinue
}
$nodeVersion = & $node --version
if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v(\d+\.\d+\.\d+)' -or [version]$Matches[1] -lt [version]'22.13.0') {
    throw 'Install Node.js 22.13.0 or later.'
}
$configArguments = if ($PSBoundParameters.ContainsKey('ConfigurationPath')) {
    if (!$ConfigurationPath) { throw 'An explicit configuration path cannot be empty.' }
    ,@($ConfigurationPath)
}
$config = Get-LauncherConfig $node $project $configArguments
$config.installed = $Installed.IsPresent
if ($Installed -and !$Doctor) {
    $build = & $node (Join-Path $project 'src/index.mjs') --package-check
    if ($LASTEXITCODE -ne 0 -or ($build | ConvertFrom-Json).state -ne 'package-match') {
        throw 'Cannot verify the installed Bridge package and dependencies. Reinstall the approved package with npm.'
    }
}
$stateDirectory = $config.dataRoot
$instanceDirectory = Join-Path $stateDirectory ("instances/" + $config.instanceId)
$caller = (Get-Location).ProviderPath
if ($ScheduledStart -and $config.instanceId -cne $ExpectedInstance) { throw 'The scheduled Bridge instance changed.' }
if ($Lifecycle -or $ManagedRun -or $Autostart) {
    . (Join-Path $PSScriptRoot 'windows-lifecycle.ps1')
    if ($Autostart -or $Lifecycle -eq 'status' -or $ScheduledStart) {
        . (Join-Path $PSScriptRoot 'windows-autostart.ps1')
        if ($Autostart) { exit (Invoke-BridgeAutostart $Autostart $config $instanceDirectory $PSCommandPath $node $project) }
    }
    if ($Lifecycle) {
        try {
            $code = Invoke-BridgeLifecycle $Lifecycle $config $instanceDirectory $PSCommandPath $caller
        } catch {
            if ($ScheduledStart) {
                try {
                    $failed = Get-LifecycleState $config $instanceDirectory
                    if ($failed.phase -ceq 'failed' -and (Test-CurrentBridgeAutostart $config $PSCommandPath $node $project)) {
                        $popup = Start-BridgeNetworkNotice 'Codex Bridge did not start. Use status, logs or doctor to check this instance.'
                        if ($popup) { $popup.Dispose() }
                    }
                } catch {}
            }
            throw
        } finally {
            if ($Lifecycle -eq 'status') { $null = Invoke-BridgeAutostart 'status' $config $instanceDirectory $PSCommandPath $node $project }
        }
        exit $code
    }
    if ($config.instanceId -cne $ExpectedInstance) { throw 'The Bridge instance changed before managed startup.' }
}
$suppliedTunnelId = $env:CONTROL_PLANE_TUNNEL_ID
$suppliedKey = $env:CONTROL_PLANE_API_KEY
Remove-Item -LiteralPath Env:CONTROL_PLANE_API_KEY, Env:CONTROL_PLANE_TUNNEL_ID -ErrorAction SilentlyContinue
Push-Location $project
$launcherLock = $null
$managed = $null
$stopEvent = $null
$lifecycleFile = Join-Path $instanceDirectory 'lifecycle.json'
try {
    if ($Doctor) { exit (Invoke-BridgeDoctor $node $stateDirectory $config) }
    New-Item -ItemType Directory -Path $instanceDirectory -Force | Out-Null
    try {
        $launcherLock = [IO.File]::Open((Join-Path $instanceDirectory 'launcher.lock'),
            [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::Write, [IO.FileShare]::None)
    } catch [IO.IOException] { throw 'Cannot acquire the Bridge instance launcher lock. Check for another launcher.' }
    $port = $config.port
    $endpoint = "http://127.0.0.1:$port/mcp"
    if ($ManagedRun) {
        Use-LifecycleLaunchIntent $instanceDirectory $ManagedRun
        Enter-BridgeJob
        $owner = Get-Process -Id $PID
        $managed = @{ instance = $config.instanceId; run = $ManagedRun; pid = $PID
            started = $owner.StartTime.ToUniversalTime().Ticks; events = @() }
        $newEvent = $false
        $stopEvent = [Threading.EventWaitHandle]::new($false, [Threading.EventResetMode]::ManualReset,
            (Get-LifecycleEventName $managed), [ref]$newEvent)
        if (!$newEvent) { throw 'Cannot establish managed Bridge shutdown control.' }
        Set-LifecyclePhase $managed $lifecycleFile 'starting' 'startup'
        if ($ScheduledStart -and !(Test-CurrentBridgeAutostart $config $PSCommandPath $node $project)) { throw 'Scheduled startup was removed or could not be verified.' }
        if (!(Test-ManagedBridgePort $port 0)) { throw 'The Bridge port is already in use. Managed mode cannot adopt an existing listener.' }
        if (!(Test-ManagedCredentialInput $instanceDirectory $suppliedTunnelId $suppliedKey)) {
            throw 'Managed startup requires saved Tunnel credentials. Run configure in a local terminal first.'
        }
        $candidate = Get-TunnelCredentials $instanceDirectory $suppliedTunnelId $suppliedKey
    }
    if (!$env:CODEX_BRIDGE_TOKEN) {
        $env:CODEX_BRIDGE_TOKEN = Get-LoopbackToken $instanceDirectory
    }
    $probe = if (!$managed) { Get-BridgeProbe $endpoint $env:CODEX_BRIDGE_TOKEN }
    $status = $probe.status
    if (!$status -and $probe.http) { throw "Another loopback listener answered HTTP $($probe.http) without an authenticated Bridge status." }
    if ($managed -and $status) { throw 'Managed mode cannot adopt an existing Bridge listener.' }
    if (!$status) {
        if (!$Installed) {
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
        }

        if ($managed) {
            if ($stopEvent.WaitOne(0)) { throw 'Managed startup was cancelled.' }
            if (!(Test-ManagedBridgePort $port 0)) { throw 'The Bridge port is already in use.' }
            $start = [Diagnostics.ProcessStartInfo]::new($node)
            $start.UseShellExecute = $false
            $start.CreateNoWindow = $true
            $start.Environment['CODEX_BRIDGE_EXPECT_INSTANCE'] = $config.instanceId
            $start.Environment['CODEX_BRIDGE_LOCAL_APPROVAL_PWSH'] = (Get-Process -Id $PID).Path
            $start.ArgumentList.Add((Join-Path $project 'src/index.mjs'))
            if ($Installed) { $start.ArgumentList.Add('--installed') }
            if ($config.configPath) { $start.ArgumentList.Add($config.configPath) }
            $bridge = [Diagnostics.Process]::Start($start)
            $managed.bridge = @{ pid = $bridge.Id; started = $bridge.StartTime.ToUniversalTime().Ticks }
        } else {
            # Legacy foreground operation keeps Bridge available after Tunnel exits.
            $shell = (Get-Process -Id $PID).Path
            $bridgeArgs = '-NoLogo -NoProfile -NoExit -EncodedCommand ' + (Get-BridgeCommand $node $project $config)
            $bridge = Start-Process -FilePath $shell -ArgumentList $bridgeArgs -WorkingDirectory $project -PassThru
        }
        $deadline = [DateTime]::UtcNow.AddSeconds(90)
        do {
            Start-Sleep -Milliseconds 250
            if (!$managed -or (!$bridge.HasExited -and (Test-ManagedBridgePort $port $bridge.Id))) {
                $status = (Get-BridgeProbe $endpoint $env:CODEX_BRIDGE_TOKEN).status
            }
        } while (!$status -and !$bridge.HasExited -and (!$managed -or !$stopEvent.WaitOne(0)) -and [DateTime]::UtcNow -lt $deadline)
    }
    if ($status) {
        if ($status.build.instanceId -cne $config.instanceId) { throw 'The loopback listener belongs to another or unverified Bridge instance.' }
        $deploymentMatches = Show-BridgeDeployment $status (Get-DeploymentProbe $node $config)
        if ($Installed -and !$deploymentMatches) { throw 'The running Bridge does not match this installation.' }
    }
    if (!$status.ready) {
        throw 'Bridge did not become ready. Check the other PowerShell window for the Codex startup error, then close it after reading the error.'
    }
    if ($managed) {
        if ($stopEvent.WaitOne(0)) { throw 'Managed startup was cancelled.' }
        if (!(Test-ManagedBridgePort $port $bridge.Id)) { throw 'Cannot verify the managed Bridge listener.' }
    } else {
        Write-Host 'Bridge ready. The Bridge window stays open when the Tunnel stops.'
        $candidate = Get-TunnelCredentials $instanceDirectory $suppliedTunnelId $suppliedKey -Configure:$Configure
    }
    $null = Install-TunnelRuntime $stateDirectory
    $spec = Get-TunnelRuntimeSpec $stateDirectory

    $healthFile = Join-Path $instanceDirectory 'health-url'
    if (!$managed) { Write-Host 'Keep this window available and refresh the existing private ChatGPT connector when the Runtime is ready.' }
    if ($managed -and $stopEvent.WaitOne(0)) { throw 'Managed startup was cancelled.' }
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
    Invoke-TunnelRuntime $spec $runtimeArgs $candidate $healthFile $port $managed $stopEvent $bridge $lifecycleFile $config $instanceDirectory
} catch {
    if ($managed -and $stopEvent) {
        if ($stopEvent.WaitOne(0)) { Set-LifecyclePhase $managed $lifecycleFile 'stopped' 'shutdown' }
        else {
            $event = if ($_.Exception.Message -clike 'The managed Tunnel Runtime exited.*') { 'runtime-exited' }
                elseif ($managed.phase -eq 'ready') { 'child-exited' } else { 'startup-failed' }
            Set-LifecyclePhase $managed $lifecycleFile 'failed' $event
        }
    }
    throw
} finally {
    if ($stopEvent) {
        if ($managed.phase -eq 'ready' -and $stopEvent.WaitOne(0)) {
            Set-LifecyclePhase $managed $lifecycleFile 'stopped' 'shutdown'
        }
        $stopEvent.Dispose()
    }
    if ($launcherLock) { $launcherLock.Dispose() }
    if ($null -ne $suppliedKey) { $env:CONTROL_PLANE_API_KEY = $suppliedKey }
    else { Remove-Item Env:CONTROL_PLANE_API_KEY -ErrorAction SilentlyContinue }
    if ($null -ne $suppliedTunnelId) { $env:CONTROL_PLANE_TUNNEL_ID = $suppliedTunnelId }
    else { Remove-Item Env:CONTROL_PLANE_TUNNEL_ID -ErrorAction SilentlyContinue }
    Pop-Location
}
