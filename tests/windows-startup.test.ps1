#Requires -Version 7.2
$ErrorActionPreference = 'Stop'
& (Get-Process -Id $PID).Path -NoProfile -File (Join-Path $PSScriptRoot 'windows-managed-start.test.ps1')
if ($LASTEXITCODE -ne 0) { throw 'Managed start latency regression failed.' }
. (Join-Path $PSScriptRoot '../scripts/start-windows.ps1') -InitializeFunctionsOnly
. (Join-Path $PSScriptRoot '../scripts/windows-autostart.ps1')

& {
    $now = [datetime]::UtcNow
    $started = $now.AddMinutes(-4)
    $poll = @{ schema_version = [long]1; component = 'control-plane'; status = 'unknown'; state = 'polling'
        details = @{ consecutive_failures = [long]0 } }
    if ((Get-TunnelPollState $poll $started $now) -ne 'connecting') { throw 'No successful poll must remain connecting.' }
    $poll.status = 'ok'
    $poll.details.last_success = $now.AddSeconds(-20)
    if ((Get-TunnelPollState $poll $started $now) -ne 'connected') { throw 'Fresh successful poll was not accepted.' }
    $poll.details.last_success = $now.AddSeconds(-80)
    if ((Get-TunnelPollState $poll $started $now) -ne 'unknown') { throw 'Stale poll was accepted.' }
    foreach ($badTime in @($now.AddSeconds(1), $started.AddSeconds(-1), 'not-a-timestamp')) {
        $poll.details.last_success = $badTime
        if ((Get-TunnelPollState $poll $started $now) -ne 'unknown') { throw 'Invalid poll time was accepted.' }
    }
    $poll.details.last_success = $now.AddSeconds(-20)
    $poll.status = 'degraded'
    $poll.state = 'backoff'
    $poll.details.consecutive_failures = [long]1
    $poll.details.last_error = $now.AddSeconds(-1)
    $poll.details.failure_category = 'network_error'
    if ((Get-TunnelPollState $poll $started $now) -ne 'retrying') { throw 'Temporary poll failure was not reported.' }
    $poll.details.failure_category = 'http_error'
    foreach ($status in 401L,403L,404L) {
        $poll.details.http_status = $status
        if ((Get-TunnelPollState $poll $started $now) -ne 'authorization-failed') { throw 'Explicit HTTP rejection was not classified.' }
    }
    $poll.details.http_status = 400L
    if ((Get-TunnelPollState $poll $started $now) -ne 'unknown') { throw 'An unrecognized HTTP error was guessed.' }
    $poll.limited = $true
    function Invoke-WebRequest { @{ StatusCode = 200; Content = $poll | ConvertTo-Json -Depth 4 } }
    if (Read-TunnelPollObservation 8124) { throw 'Limited health data was accepted.' }
    $poll.limited = $false
    if (!(Read-TunnelPollObservation 8124)) { throw 'A valid observation was rejected by the shared reader.' }

    $seen = [Collections.Generic.List[string]]::new()
    function Start-BridgeNetworkNotice($message) { $seen.Add($message); throw 'Simulated notification failure' }
    function Test-CurrentBridgeAutostart { return $scheduleEnabled }
    $notice = @{ sent = @{}; delayed = $false }
    $scheduleEnabled = $true
    Update-BridgeNetworkNotice $notice 'retrying' 29
    if ($seen.Count) { throw 'Notice was raised too early.' }
    Update-BridgeNetworkNotice $notice 'retrying' 30
    Update-BridgeNetworkNotice $notice 'retrying' 40
    Update-BridgeNetworkNotice $notice 'connected' 50
    Update-BridgeNetworkNotice $notice 'connected' 60
    if ($seen.Count -ne 2 -or $seen[0] -cnotmatch 'retrying' -or $seen[1] -cnotmatch 'recovered') {
        throw 'Notification failure, retry deduplication or recovery was mishandled.'
    }
    $scheduleEnabled = $false
    Update-BridgeNetworkNotice $notice 'authorization-failed' 80
    if ($seen.Count -ne 2) { throw 'Disabled task still sent a notice.' }
}

$root = Join-Path ([IO.Path]::GetTempPath()) ("bridge-launcher-test-" + [Guid]::NewGuid())
$script:prompts = 0
$listener = $null
$script:tunnelId = 'tunnel_' + ('a' * 32)
$script:fixtureKey = 'fixture-runtime-key-first'
function Read-Host([string]$Prompt, [switch]$AsSecureString) {
    $script:prompts++
    if ($AsSecureString) { return (ConvertTo-SecureString -String $script:fixtureKey -AsPlainText) }
    return $script:tunnelId
}

try {
    $first = Get-TunnelCredentials $root
    if (!$first.save -or $first.credential.UserName -cne $script:tunnelId -or
        $first.credential.GetNetworkCredential().Password -cne $script:fixtureKey) {
        throw 'First launch did not use the entered credentials.'
    }
    $path = Join-Path $root 'tunnel.local.json'
    if ((Test-Path -LiteralPath $path) -or $script:prompts -ne 2) {
        throw 'Collecting candidate credentials must leave the store untouched.'
    }
    New-Item -ItemType Directory -Path $root | Out-Null
    $credentialHealthFile = Join-Path $root 'health-url'
    Set-Content -LiteralPath $credentialHealthFile -Value 'http://127.0.0.1:8124'
    $birth = [datetime]::UtcNow.AddSeconds(-5)
    $runtime = @{ Id = 730; StartTime = $birth; HasExited = $false }
    try {
        & {
            $script:credentialScenario = 'success'
            $script:credentialReads = 0
            function Get-TunnelListenerIdentity($HealthPort, $Spec, $HealthFile, $BridgePort) {
                if ($HealthPort -ne 8124 -or $HealthFile -cne $credentialHealthFile -or $BridgePort -ne 8765) {
                    throw 'Credential verification did not bind the expected process and health record.'
                }
                $script:credentialReads++
                if ($script:credentialScenario -eq 'changed' -and $script:credentialReads -eq 2) {
                    return @{ state = 'match'; id = 731; started = $birth }
                }
                return @{ state = 'match'; id = 730; started = $birth }
            }
            function Invoke-WebRequest($Uri, [switch]$NoProxy, $MaximumRedirection, [switch]$DisableKeepAlive, $TimeoutSec, [switch]$SkipHttpErrorCheck) {
                if (!$NoProxy -or $MaximumRedirection -ne 0 -or !$DisableKeepAlive -or !$SkipHttpErrorCheck) {
                    throw 'Credential verification must keep the health request on the bound loopback listener.'
                }
                if ($Uri -ceq 'http://127.0.0.1:8124/readyz') {
                    return @{ StatusCode = $(if ($script:credentialScenario -eq 'unready') { 503 } else { 200 }) }
                }
                if ($Uri -ceq 'http://127.0.0.1:8124/health') {
                    $start = if ($script:credentialScenario -eq 'before-runtime-start') { $birth.AddSeconds(2) } else { $birth }
                    $health = @{ schema_version = 1; ready = ($script:credentialScenario -ne 'unready')
                        runtime = @{ started_at = $start.ToString('o') } }
                    return @{ StatusCode = 200; Content = ($health | ConvertTo-Json -Compress) }
                }
                if ($Uri -cne 'http://127.0.0.1:8124/health/control-plane') { throw 'Unexpected credential health route.' }
                if ($script:credentialScenario -eq 'unavailable') { return @{ StatusCode = 404 } }
                if ($script:credentialScenario -eq 'health-http-401') { return @{ StatusCode = 401 } }
                $body = @{ schema_version = 1; component = 'control-plane'; status = 'ok'; state = 'polling'
                    details = @{ consecutive_failures = 0 } }
                if ($script:credentialScenario -ne 'readiness-only') {
                    $time = if ($script:credentialScenario -eq 'stale') { $birth.AddSeconds(-1) } else { $birth.AddSeconds(1) }
                    $body.details.last_success = $time.ToString('o')
                }
                if ($script:credentialScenario -in '401','403','404','poll-failed') {
                    $body.status = 'degraded'
                    $body.state = 'backoff'
                    $body.details = @{ consecutive_failures = 1 }
                    if ($script:credentialScenario -ne 'poll-failed') { $body.details.http_status = [int]$script:credentialScenario }
                }
                if ($script:credentialScenario -eq 'stopped') { $body.state = 'stopped' }
                if ($script:credentialScenario -eq 'unknown-schema') { $body.schema_version = 2 }
                if ($script:credentialScenario -eq 'limited') { $body.limited = $true }
                if ($script:credentialScenario -eq 'runtime-exited') { $runtime.HasExited = $true }
                return @{ StatusCode = 200; Content = ($body | ConvertTo-Json -Depth 4 -Compress) }
            }
            $script:credentialScenario = 'readiness-only'
            if (!(Get-TunnelReadiness $credentialHealthFile @{} 8765).ready) {
                throw 'The synthetic Tunnel was expected to be locally ready.'
            }
            foreach ($scenario in '401','403','health-http-401') {
                if (Test-Path -LiteralPath $path) { throw "Unexpected credential file before first launch ($scenario)." }
                $script:credentialScenario = $scenario
                $expected = if ($scenario -eq 'health-http-401') { 'health-unavailable' } else { 'authorization-failed' }
                $result = Save-VerifiedTunnelCredentials $first $credentialHealthFile @{} 8765 $runtime
                if ($result -ne $expected -or (Test-Path -LiteralPath $path)) {
                    throw "Rejected first launch returned $result or wrote a credential file ($scenario)."
                }
            }
            $script:credentialScenario = 'success'
            if ((Save-VerifiedTunnelCredentials $first $credentialHealthFile @{} 8765 $runtime) -ne 'saved') {
                throw 'A verified successful poll did not save the candidate.'
            }
            $bytes = [Convert]::ToBase64String([IO.File]::ReadAllBytes($path))
            $script:fixtureKey = 'fixture-runtime-key-rotated'
            $replacement = Get-TunnelCredentials $root -Configure
            foreach ($case in @{
                'readiness-only' = 'unverified'; 'stale' = 'unverified'; 'before-runtime-start' = 'unverified'; '401' = 'authorization-failed'
                '403' = 'authorization-failed'; 'stopped' = 'runtime-stopped'; 'unavailable' = 'health-unavailable'
                'changed' = 'listener-changed'; 'unknown-schema' = 'health-unavailable'; 'runtime-exited' = 'unverified'
                '404' = 'authorization-failed'; 'unready' = 'unverified'; 'poll-failed' = 'unverified'
                'health-http-401' = 'health-unavailable'; 'limited' = 'health-unavailable'
            }.GetEnumerator()) {
                $script:credentialScenario = $case.Key
                $script:credentialReads = 0
                $runtime.HasExited = $false
                $result = Save-VerifiedTunnelCredentials $replacement $credentialHealthFile @{} 8765 $runtime 1
                if ($result -ne $case.Value -or [Convert]::ToBase64String([IO.File]::ReadAllBytes($path)) -cne $bytes) {
                    throw "Unverified replacement changed the credential file or returned the wrong result for $($case.Key): $result."
                }
            }
        }
    } finally {
        Remove-Item -LiteralPath $credentialHealthFile
    }
    $script:fixtureKey = 'fixture-runtime-key-first'
    $saved = Get-Content -LiteralPath $path -Raw
    if ($saved.Contains($script:fixtureKey) -or $script:prompts -ne 4) {
        throw 'Credential storage must protect the key and prompt once for each field.'
    }
    $again = Get-TunnelCredentials $root
    if ($again.save -or $again.credential.GetNetworkCredential().Password -cne $script:fixtureKey -or
        $again.credential.UserName -cne $script:tunnelId -or $script:prompts -ne 4) {
        throw 'Saved credentials were not loaded on the second start.'
    }
    $envId = 'tunnel_' + ('b' * 32)
    $envKey = 'fixture-runtime-key-from-environment'
    $environment = Get-TunnelCredentials $root $envId $envKey
    if ($environment.save -or $environment.credential.UserName -cne $envId -or $environment.credential.GetNetworkCredential().Password -cne $envKey -or
        (Get-Content -LiteralPath $path -Raw) -cne $saved -or $script:prompts -ne 4) {
        throw 'Environment credentials must take precedence without replacing saved credentials.'
    }
    $savedOnly = Get-TunnelCredentials $root $envId $envKey -SavedOnly
    if ($savedOnly.save -or $savedOnly.credential.UserName -cne $script:tunnelId -or
        $savedOnly.credential.GetNetworkCredential().Password -cne $script:fixtureKey) {
        throw 'Saved-only checks must use the persisted credentials.'
    }
    $message = try { $null = Get-TunnelCredentials (Join-Path $root 'missing-instance') $envId $envKey -SavedOnly }
        catch { $_.Exception.Message }
    if ($message -cnotlike 'Cannot load saved Tunnel credentials.*' -or $script:prompts -ne 4 -or
        (Get-Content -LiteralPath $path -Raw) -cne $saved) {
        throw 'Saved-only checks must fail on missing credentials without prompting or writing.'
    }
    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $priorKey = $env:CONTROL_PLANE_API_KEY
    $priorId = $env:CONTROL_PLANE_TUNNEL_ID
    try {
        $env:CONTROL_PLANE_API_KEY = 'fixture-outer-key'
        $env:CONTROL_PLANE_TUNNEL_ID = 'fixture-outer-id'
        $exitMessage = $null
        try {
            Invoke-TunnelRuntime @{ path = $node } @('-e', 'process.exit(process.env.CONTROL_PLANE_API_KEY === "fixture-runtime-key-first" ? 37 : 38)') $first $credentialHealthFile 8765
        } catch { $exitMessage = $_.Exception.Message }
        if ($exitMessage -cne 'Tunnel Runtime exited with code 37.' -or $env:CONTROL_PLANE_API_KEY -cne 'fixture-outer-key' -or
            $env:CONTROL_PLANE_TUNNEL_ID -cne 'fixture-outer-id' -or (Get-Content -LiteralPath $path -Raw) -cne $saved) {
            throw 'Early Runtime exit failed to preserve the saved credentials or restore the environment.'
        }
    } finally {
        $env:CONTROL_PLANE_API_KEY = $priorKey
        $env:CONTROL_PLANE_TUNNEL_ID = $priorId
    }

    $token = Get-LoopbackToken $root
    if ($token -cnotmatch '^[A-Za-z0-9_-]{43}$' -or (Get-LoopbackToken $root) -cne $token -or
        (Get-LoopbackToken (Join-Path $root 'other-instance')) -ceq $token) {
        throw 'Loopback token reuse or port isolation failed.'
    }
    foreach ($file in (Get-ChildItem -LiteralPath $root -Filter 'bridge-token')) {
        if ((Get-Content -LiteralPath $file.FullName -Raw).Contains($token)) { throw 'Loopback token was stored unencrypted.' }
    }
    Write-Output 'Windows launcher credential persistence, rotation and loopback identity passed.'

    $unused = Join-Path $root 'unused'
    if ((Get-LoopbackToken $unused -ReadOnly) -or (Test-Path -LiteralPath $unused)) {
        throw 'A diagnostic probe must not generate a loopback token.'
    }
    if ((Get-LoopbackToken $root -ReadOnly) -cne $token) {
        throw 'A diagnostic probe must use the saved loopback token.'
    }

    & {
        $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
        $repo = Split-Path -Parent $PSScriptRoot
        $previous = $env:LOCALAPPDATA
        $env:LOCALAPPDATA = Join-Path $root 'N02 user data'
        $caller = Join-Path $root "N02 caller's directory"
        $null = New-Item -ItemType Directory -Path $caller
        $legacy = Join-Path $caller 'config.local.json'
        [IO.File]::WriteAllText($legacy, '{"port":18766}')
        Push-Location $caller
        try {
            $default = Get-LauncherConfig $node $repo
            if ($default.port -ne 8765 -or (Test-Path -LiteralPath $default.dataRoot)) {
                throw 'N02 missing default used the caller config or created state.'
            }
            $relative = Get-LauncherConfig $node $repo @('config.local.json')
            $direct = (& $node (Join-Path $repo 'src/index.mjs') --launcher-config $legacy) | ConvertFrom-Json
            if ($relative.port -ne 18766 -or $relative.instanceId -cne $direct.instanceId -or $relative.configPath -cne $legacy) {
                throw 'N02 launcher and direct Node selected different instances.'
            }
            $command = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String((Get-BridgeCommand $node $repo $relative)))
            $tokens = $null
            $errors = $null
            $null = [Management.Automation.Language.Parser]::ParseInput($command, [ref]$tokens, [ref]$errors)
            if ($errors -or !$command.Contains($legacy.Replace("'", "''"))) { throw 'N02 child configuration path did not round trip.' }
            $copy = Join-Path $root 'moved code'
            $null = New-Item -ItemType Directory -Path $copy
            foreach ($item in @('scripts','src')) {
                Copy-Item -LiteralPath (Join-Path $repo $item) -Destination (Join-Path $copy $item) -Recurse -Force
            }
            Copy-Item -LiteralPath (Join-Path $repo 'package.json') -Destination $copy
            if ((Get-LauncherConfig $node $copy @($legacy)).instanceId -cne $relative.instanceId) {
                throw 'N02 moving installed code changed the instance key.'
            }
            $null = New-Item -ItemType Directory -Path $default.dataRoot
            $defaultFile = Join-Path $default.dataRoot 'config.json'
            [IO.File]::WriteAllText($defaultFile, '{"port":18766}')
            $selectedDefault = Get-LauncherConfig $node $repo
            if ($selectedDefault.port -ne 18766 -or $selectedDefault.instanceId -ceq $relative.instanceId) {
                throw 'N02 distinct configs on the same port shared state.'
            }
            [IO.File]::WriteAllText($defaultFile, '{')
            foreach ($arguments in @(@(), @('missing.json'))) {
                $rejected = $false
                try { $null = Get-LauncherConfig $node $repo $arguments 2>$null } catch { $rejected = $true }
                if (!$rejected) { throw 'N02 an invalid selection fell back to a different configuration.' }
            }
            $legacyBytes = [IO.File]::ReadAllBytes($path)
            $instance = Join-Path $root ('instances/' + $relative.instanceId)
            $before = $script:prompts
            $candidate = Get-TunnelCredentials $instance -Configure
            if ($script:prompts -ne ($before + 2) -or
                !$candidate.save -or
                [Convert]::ToBase64String([IO.File]::ReadAllBytes($path)) -cne [Convert]::ToBase64String($legacyBytes) -or
                (Test-Path -LiteralPath (Join-Path $instance 'tunnel.local.json')) -or
                (Test-Path -LiteralPath (Join-Path $instance 'health-url'))) {
                throw 'N02 explicit reconfiguration changed the legacy store, exposed its key or inherited health.'
            }
            Write-Output 'N02 Windows paths, relocation, isolation and explicit DPAPI reconfiguration passed.'
        } finally {
            Pop-Location
            $env:LOCALAPPDATA = $previous
        }
    }

    $healthFile = Join-Path $root 'health-url'
    if ((Get-TunnelReadiness $healthFile).ready) { throw 'There should be no readiness signal before startup.' }
    $script:probeCount = 0
    $script:healthCode = 503
    function Invoke-WebRequest([string]$Uri, [switch]$NoProxy, [int]$MaximumRedirection, [int]$TimeoutSec, [switch]$SkipHttpErrorCheck, [switch]$DisableKeepAlive) {
        $script:probeCount++
        if ($Uri -cne 'http://127.0.0.1:8123/readyz' -or !$NoProxy -or $MaximumRedirection -ne 0 -or !$DisableKeepAlive) {
            throw 'Doctor must probe the exact local endpoint without proxy or redirects.'
        }
        if ($script:healthCode -eq 0) { throw 'Fixture timeout' }
        return @{ StatusCode = $script:healthCode }
    }
    foreach ($invalid in @('https://127.0.0.1:8123', 'http://example.com:8123', 'http://127.0.0.1:8123/other', 'http://127.0.0.1:65536')) {
        Set-Content -LiteralPath $healthFile -Value $invalid
        if ((Get-TunnelReadiness $healthFile).ready -or $script:probeCount -ne 0) {
            throw 'Invalid health address reached the probe.'
        }
    }
    Set-Content -LiteralPath $healthFile -Value 'http://127.0.0.1:8123/'
    & {
        $spec = Get-TunnelRuntimeSpec (Join-Path $root 'listener-fixture')
        New-Item -ItemType Directory -Path $spec.directory | Out-Null
        Set-Content -LiteralPath $spec.path -Value 'fixture Runtime'
        $spec.exeHash = (Get-FileHash -LiteralPath $spec.path -Algorithm SHA256).Hash
        $started = [datetime]::UtcNow
        $script:ownership = @(@{ LocalAddress = '127.0.0.1'; OwningProcess = 730 })
        $script:ownerPath = $spec.path
        $script:scopeMatch = $true
        $script:probeCount = 0
        $script:ownershipReads = 0
        $script:ownershipChange = $false
        $script:restartSamePid = $false
        function Get-NetTCPConnection($LocalPort, $State, $ErrorAction) {
            if ($LocalPort -ne 8123 -or $State -ne 'Listen') { throw 'Unexpected endpoint lookup' }
            $script:ownershipReads++
            if ($script:ownershipChange -and $script:ownershipReads -eq 2) {
                return @{ LocalAddress = '127.0.0.1'; OwningProcess = 731 }
            }
            return $script:ownership
        }
        function Get-Process($Id, $ErrorAction) {
            $birth = if ($script:restartSamePid -and $script:ownershipReads -eq 2) { $started.AddSeconds(1) } else { $started }
            return @{ Id = $Id; Path = $script:ownerPath; StartTime = $birth }
        }
        function Get-CimInstance($ClassName, $Filter, $Property, $OperationTimeoutSec, $ErrorAction) {
            if ($ClassName -ne 'Win32_Process' -or ($Property -join ',') -cne 'ProcessId,CommandLine' -or
                $OperationTimeoutSec -ne 2 -or $Filter -cnotmatch '^ProcessId = (730|731)$') {
                throw 'Scope lookup must request only the verified PID and its command line.'
            }
            if ($script:scopeMatch) {
                return @{ ProcessId = [int]$Matches[1]
                    CommandLine = '"' + $spec.path + '" run --mcp.server-url=channel=main,url=http://127.0.0.1:8765/mcp "--health.url-file=' + $healthFile + '"' }
            }
        }
        $script:healthCode = 503
        $unready = Get-TunnelReadiness $healthFile $spec 8765
        if ($unready.ready -or $unready.httpStatus -ne 503) { throw 'Verified owner must retain raw HTTP 503 and remain unready.' }
        $script:healthCode = 0
        if ((Get-TunnelReadiness $healthFile $spec 8765).ready) { throw 'Timeout enabled readiness.' }
        $script:healthCode = 302
        if ((Get-TunnelReadiness $healthFile $spec 8765).ready) { throw 'Redirect enabled readiness.' }
        $script:healthCode = 200
        if (!(Get-TunnelReadiness $healthFile $spec 8765).ready) { throw 'Verified stable listener did not become ready.' }
        $before = $script:probeCount
        $script:ownerPath = "$($spec.path)-other"
        if ((Get-TunnelReadiness $healthFile $spec 8765).binding -ne 'mismatch') { throw 'Wrong process not rejected.' }
        $script:ownerPath = $null
        if ((Get-TunnelReadiness $healthFile $spec 8765).binding -ne 'unknown') { throw 'Unreadable process was not unknown.' }
        $script:ownerPath = $spec.path
        $script:scopeMatch = $false
        if ((Get-TunnelReadiness $healthFile $spec 8765).binding -ne 'unknown') { throw 'Unverified launch scope was accepted.' }
        $script:scopeMatch = $true
        $script:ownership += @{ LocalAddress = '::'; OwningProcess = 731 }
        if ((Get-TunnelReadiness $healthFile $spec 8765).binding -ne 'unknown') { throw 'Dual stack ambiguity was not rejected.' }
        $script:ownership = @(@{ LocalAddress = '0.0.0.0'; OwningProcess = 730 })
        if ((Get-TunnelReadiness $healthFile $spec 8765).binding -ne 'unknown' -or $script:probeCount -ne $before) {
            throw 'Unverified or wildcard listener reached HTTP.'
        }
        $script:ownership = @(@{ LocalAddress = '127.0.0.1'; OwningProcess = 730 }, @{ LocalAddress = '::1'; OwningProcess = 731 })
        foreach ($change in @('different-pid', 'same-pid-reused')) {
            $script:ownershipReads = 0
            $script:ownershipChange = $change -eq 'different-pid'
            $script:restartSamePid = $change -eq 'same-pid-reused'
            $changed = Get-TunnelReadiness $healthFile $spec 8765
            if ($changed.ready -or $changed.httpStatus -ne 200 -or $changed.binding -ne 'unknown') {
                throw 'Changed listener allowed after an HTTP 200.'
            }
        }
        Remove-Item -LiteralPath $spec.path
    }
    Write-Output 'N07-R01 scoped listener, HTTP failures and before/after ownership checks passed.'

    & {
        $spec = Get-TunnelRuntimeSpec $root
        if ((Get-TunnelRuntimeIdentity $spec) -cne 'missing' -or (Test-Path -LiteralPath $spec.directory)) {
            throw 'N07 must report a missing cache without creating it.'
        }
        New-Item -ItemType Directory -Path $spec.directory | Out-Null
        New-Item -ItemType Directory -Path $spec.path | Out-Null
        if ((Get-TunnelRuntimeIdentity $spec) -cne 'unknown') { throw 'A directory cannot establish runtime identity.' }
        Remove-Item -LiteralPath $spec.path
        Set-Content -LiteralPath $spec.path -Value 'fixture runtime bytes'
        if ((Get-TunnelRuntimeIdentity $spec) -cne 'mismatch') { throw 'A modified fixed binary must be reported as a mismatch.' }
        $spec.exeHash = (Get-FileHash -LiteralPath $spec.path -Algorithm SHA256).Hash
        if ((Get-TunnelRuntimeIdentity $spec) -cne 'match') { throw 'A matching digest must establish disk identity.' }
        Set-Content -LiteralPath $healthFile -Value ('a' * 65)
        $before = $script:probeCount
        if ((Get-TunnelReadiness $healthFile).ready -or $script:probeCount -ne $before) { throw 'Oversized readiness record must not be probed.' }
        Set-Content -LiteralPath $healthFile -Value 'http://127.0.0.1:8123/'
        $env:CODEX_BRIDGE_TOKEN = 'b' * 43
        $script:fixtureRuntimeSpec = $spec
        function Get-TunnelRuntimeSpec { $script:fixtureRuntimeSpec }
        function Get-TunnelListenerIdentity { @{ state = 'match'; id = 730; started = $birth } }
        $birth = [datetime]::UtcNow
        function Get-DeploymentProbe {
            @{ native = @{ version = 'fixture' }; browser = @{ inventory = 'timeout' }; windowsMcp = @{ inventory = 'invalid-output' } }
        }
        function Get-BridgeProbe { @{ status = @{ ready = $true; build = @{ instanceId = 'fixture' } } } }
        function Show-BridgeDeployment { $true }
        $script:healthCode = 200
        $recordPath = Join-Path $root 'instances/fixture/health-url'
        New-Item -ItemType Directory -Path (Split-Path $recordPath -Parent) -Force | Out-Null
        Set-Content -LiteralPath $recordPath -Value 'http://127.0.0.1:8123/'
        if ((Invoke-BridgeDoctor 'unused' $root @{ port = 8765; instanceId = 'fixture' }) -ne 0) { throw 'Optional diagnostic failures changed core success.' }
        function Get-BridgeProbe { @{ status = @{ ready = $true; build = @{ instanceId = 'other-instance' } } } }
        if ((Invoke-BridgeDoctor 'unused' $root @{ port = 8765; instanceId = 'fixture' }) -ne 1) {
            throw 'N02 a different instance on the same port appeared ready.'
        }
        function Get-BridgeProbe { @{ status = @{ ready = $true; build = @{ instanceId = 'fixture' } } } }
        $script:healthCode = 503
        if ((Invoke-BridgeDoctor 'unused' $root @{ port = 8765; instanceId = 'fixture' }) -ne 1) { throw 'Core readiness failure no longer fails doctor.' }
    }
    Write-Output 'N07 Tunnel identity, process, readiness and optional doctor exit probes passed.'

    Remove-Item Function:\Invoke-WebRequest
    @'
const { createServer } = require('node:http');
const { renameSync, writeFileSync } = require('node:fs');
const server = createServer((req, res) => {
  if (req.url === '/readyz' && req.method === 'GET') return res.end('ready');
  if (req.url !== '/mcp' || req.headers['x-codex-bridge-token'] !== 'b'.repeat(43)) {
    res.writeHead(401, { 'content-type': 'application/json' }).end('{}');
    return;
  }
  req.resume().on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
    result: { structuredContent: { result: { ready: true, defaultModel: 'fixture-model', defaultReasoningEffort: 'high' } } }
  })));
});
server.listen(0, '127.0.0.1', () => {
  writeFileSync('port.tmp', String(server.address().port));
  renameSync('port.tmp', 'port');
});
'@ | Set-Content -LiteralPath (Join-Path $root 'http-fixture.cjs')
    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $listener = Start-Process -FilePath $node -ArgumentList 'http-fixture.cjs' -WorkingDirectory $root -NoNewWindow -PassThru
    $portFile = Join-Path $root 'port'
    for ($attempt = 0; $attempt -lt 100 -and !(Test-Path -LiteralPath $portFile); $attempt++) {
        Start-Sleep -Milliseconds 50
    }
    $address = 'http://127.0.0.1:' + (Get-Content -LiteralPath $portFile -Raw)
    $probe = Get-BridgeProbe "$address/mcp" ('b' * 43)
    if ($probe.http -ne 200 -or !$probe.status.ready -or $probe.status.defaultModel -cne 'fixture-model' -or
        $probe.status.defaultReasoningEffort -cne 'high') { throw 'Bridge HTTP probe lost its status or loaded model settings.' }
    $denied = Get-BridgeProbe "$address/mcp" ('c' * 43)
    if ($denied.http -ne 401 -or $denied.status) { throw 'Bridge HTTP probe did not retain the authentication failure.' }
    Set-Content -LiteralPath $healthFile -Value $address
    & {
        $spec = Get-TunnelRuntimeSpec $root
        Set-Content -LiteralPath $spec.path -Value 'owned synthetic cache'
        $spec.exeHash = (Get-FileHash -LiteralPath $spec.path -Algorithm SHA256).Hash
        $script:fixtureRuntimeSpec = $spec
        function Get-TunnelRuntimeSpec { $script:fixtureRuntimeSpec }
        function Get-Process($Name, $Id) {
            if ($Name) { return @{ Id = $listener.Id + 1; Path = $spec.path } }
            Microsoft.PowerShell.Management\Get-Process -Id $Id
        }
        function Get-DeploymentProbe { @{ native = @{ version = 'fixture' } } }
        function Get-BridgeProbe { @{ status = @{ ready = $true; build = @{ instanceId = 'fixture' } } } }
        function Show-BridgeDeployment { $true }
        $ready = Get-TunnelReadiness $healthFile $spec 8765
        if ($ready.ready -or $ready.binding -ne 'mismatch') { throw 'Real unrelated Node listener was not rejected.' }
        $record = Join-Path $root 'instances/fixture/health-url'
        Set-Content -LiteralPath $record -Value $address
        if ((Invoke-BridgeDoctor 'unused' $root @{ port = 8765; instanceId = 'fixture' }) -ne 1) {
            throw 'N07-R01: unrelated real Node listener must not make core doctor succeed.'
        }
    }
    Write-Output 'Windows doctor authenticated Bridge and local readiness HTTP probes passed.'

    & {
        # The fixture uses a real listener, Get-NetTCPConnection, Get-Process and Windows CIM.
        # Only the pinned image and Bridge status are synthetic.
        $nodeImage = (Get-Item -LiteralPath $node).FullName
        $script:argvRuntimeSpec = @{ path = $nodeImage; version = 'fixture'; arch = 'fixture'
            exeHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $nodeImage).Hash }
        function Get-TunnelRuntimeSpec { $script:argvRuntimeSpec }
        function Get-DeploymentProbe { @{ native = @{ version = 'fixture' } } }
        function Get-BridgeProbe { @{ status = @{ ready = $true; build = @{ instanceId = 'fixture' } } } }
        function Show-BridgeDeployment { $true }
        $bridgePort = 18123
        $stateDir = Join-Path $root 'argv scope with spaces'
        $null = New-Item -ItemType Directory -Path $stateDir
        $record = Join-Path $stateDir 'instances/fixture/health-url'
        New-Item -ItemType Directory -Path (Split-Path $record -Parent) -Force | Out-Null
        $good = "--mcp.server-url=channel=main,url=http://127.0.0.1:$bridgePort/mcp"
        $wrong = '--mcp.server-url=channel=main,url=http://127.0.0.1:18124/mcp'
        $healthArg = "--health.url-file=$record"
        $healthOther = "--health.url-file=$record-other"
        $fixtureScript = Join-Path $root 'http-fixture.cjs'
        $cases = @(
            @{ name = 'launcher-format'; want = 0; flags = @($good, '--control-plane.api-key=env:FIXTURE_UNUSED',
                '--mcp.extra-headers=X-Fixture: env:FIXTURE_UNUSED',
                '--health.listen-addr=127.0.0.1:0', $healthArg) }
            @{ name = 'wrong-endpoint'; want = 1; flags = @($wrong, $healthArg) }
            @{ name = 'embedded-endpoint'; want = 1; flags = @($wrong, "--fixture=before $good after", $healthArg) }
            @{ name = 'missing-endpoint'; want = 1; flags = @($healthArg) }
            @{ name = 'same-endpoint-twice'; want = 1; flags = @($good, $good, $healthArg) }
            @{ name = 'conflicting-endpoints'; want = 1; flags = @($good, $wrong, $healthArg) }
            @{ name = 'endpoint-prefixed'; want = 1; flags = @("prefix$good", $healthArg) }
            @{ name = 'endpoint-suffixed'; want = 1; flags = @("$good/other", $healthArg) }
            @{ name = 'unsupported-separate-endpoint'; want = 1; flags = @($good, '--mcp.server-url', $healthArg) }
            @{ name = 'single-dash-duplicate'; want = 1; flags = @($good, $good.Substring(1), $healthArg) }
            @{ name = 'missing-health'; want = 1; flags = @($good) }
            @{ name = 'health-prefixed'; want = 1; flags = @($good, "prefix$healthArg") }
            @{ name = 'wrong-health'; want = 1; flags = @($good, $healthOther) }
            @{ name = 'same-health-twice'; want = 1; flags = @($good, $healthArg, $healthArg) }
            @{ name = 'conflicting-health'; want = 1; flags = @($good, $healthOther, $healthArg) }
            @{ name = 'options-ended'; want = 1; flags = @('--', $good, $healthArg) }
            @{ name = 'unterminated-quote'; want = 1; raw = '"' + $fixtureScript + '" run ' + $good + ' "' + $healthArg + '" --fixture="open' }
        )
        foreach ($case in $cases) {
            $caseDir = Join-Path $stateDir $case.name
            $null = New-Item -ItemType Directory -Path $caseDir
            $start = [Diagnostics.ProcessStartInfo]::new($nodeImage)
            $start.UseShellExecute = $false
            $start.CreateNoWindow = $true
            $start.WorkingDirectory = $caseDir
            if ($case.raw) { $start.Arguments = $case.raw }
            else { foreach ($value in (@($fixtureScript, 'run') + $case.flags)) { $start.ArgumentList.Add($value) } }
            $child = [Diagnostics.Process]::Start($start)
            try {
                $childPort = Join-Path $caseDir 'port'
                for ($i = 0; $i -lt 100 -and !(Test-Path -LiteralPath $childPort); $i++) {
                    if ($child.HasExited) { throw 'Owned argv fixture exited before listening.' }
                    Start-Sleep -Milliseconds 30
                }
                $address = 'http://127.0.0.1:' + (Get-Content -LiteralPath $childPort -Raw)
                Set-Content -LiteralPath $record -Value $address
                $exitCode = Invoke-BridgeDoctor 'unused' $stateDir @{ port = $bridgePort; instanceId = 'fixture' }
                Write-Output "N07-R01 real CIM argv: $($case.name) exit=$exitCode expected=$($case.want)"
                if ($exitCode -ne $case.want) { throw "N07-R01 argv case $($case.name) returned $exitCode." }
            } finally {
                if (!$child.HasExited) { $child.Kill(); $null = $child.WaitForExit(5000) }
                $child.Dispose()
            }
        }
    }
    $expected = @{ bridgeVersion = '0.0.0'; build = @{ state = 'clean'; commit = ('a' * 40); sha256 = ('c' * 64) }
        native = @{ version = 'codex-cli 0.169.1'; sha256 = ('d' * 64) } }
    $running = @{ bridgeVersion = '0.0.0'; codexVersion = 'codex-cli 0.169.1'; build = $expected.build
        nativeIdentity = @{ sha256 = $expected.native.sha256 }; recovery = @{} }
    if (!(Show-BridgeDeployment $running $expected)) { throw 'A matching deployment must verify.' }
    if (Show-BridgeDeployment $probe.status $expected 3>$null) { throw 'Ready legacy response lacks build identity.' }
    $running.nativeIdentity.sha256 = 'e' * 64
    if (Show-BridgeDeployment $running $expected 3>$null) { throw 'Different bytes at the same native version must report drift.' }
    $running.nativeIdentity.sha256 = $expected.native.sha256
    $running.build = @{ state = 'dirty'; commit = $expected.build.commit; sha256 = $expected.build.sha256 }
    if (Show-BridgeDeployment $running $expected 3>$null) { throw 'A dirty runtime must report an unverifiable deployment.' }
    Write-Output 'Windows identity check distinguishes matching, legacy, dirty and same-version native drift.'
    $entry = Join-Path $PSScriptRoot '../scripts/start.mjs'
    $legacyError = Join-Path $root 'legacy.stderr'
    $legacy = Start-Process -FilePath $node -ArgumentList ('"{0}" --web-approvals' -f $entry) `
        -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardError $legacyError -Wait -PassThru
    if ($legacy.ExitCode -ne 1 -or (Get-Content -LiteralPath $legacyError -Raw) -notmatch '--web-approvals is no longer supported') {
        throw 'Windows launcher did not reject the obsolete approval flag.'
    }
    Write-Output 'Windows launcher rejects the obsolete approval flag before probing or starting a Bridge.'
} finally {
    if ($listener -and !$listener.HasExited) { $listener.Kill(); $null = $listener.WaitForExit(5000) }
    if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
