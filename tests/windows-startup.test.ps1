#Requires -Version 7.2
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../scripts/start-windows.ps1') -InitializeFunctionsOnly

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
    if ($first.UserName -cne $script:tunnelId -or $first.GetNetworkCredential().Password -cne $script:fixtureKey) {
        throw 'First launch did not use the entered credentials.'
    }
    $path = Join-Path $root 'tunnel.local.json'
    $saved = Get-Content -LiteralPath $path -Raw
    if ($saved.Contains($script:fixtureKey) -or $script:prompts -ne 2) {
        throw 'Credential storage must protect the key and prompt once for each field.'
    }
    $again = Get-TunnelCredentials $root
    if ($again.GetNetworkCredential().Password -cne $script:fixtureKey -or $again.UserName -cne $first.UserName -or $script:prompts -ne 2) {
        throw 'Saved credentials were not loaded on the second start.'
    }
    $envId = 'tunnel_' + ('b' * 32)
    $envKey = 'fixture-runtime-key-from-environment'
    $environment = Get-TunnelCredentials $root $envId $envKey
    if ($environment.UserName -cne $envId -or $environment.GetNetworkCredential().Password -cne $envKey -or
        (Get-Content -LiteralPath $path -Raw) -cne $saved -or $script:prompts -ne 2) {
        throw 'Environment credentials must take precedence without replacing saved credentials.'
    }
    $script:fixtureKey = 'fixture-runtime-key-rotated'
    $null = Get-TunnelCredentials $root $envId $envKey -Configure
    if ($script:prompts -ne 4 -or (Get-TunnelCredentials $root).GetNetworkCredential().Password -cne $script:fixtureKey) {
        throw 'Configure did not refresh the saved credentials.'
    }

    $token = Get-LoopbackToken $root $PSScriptRoot 8765
    if ($token -cnotmatch '^[A-Za-z0-9_-]{43}$' -or (Get-LoopbackToken $root $PSScriptRoot 8765) -cne $token -or
        (Get-LoopbackToken $root $PSScriptRoot 8766) -ceq $token) {
        throw 'Loopback token reuse or port isolation failed.'
    }
    foreach ($file in (Get-ChildItem -LiteralPath $root -Filter 'bridge-token-*')) {
        if ((Get-Content -LiteralPath $file.FullName -Raw).Contains($token)) { throw 'Loopback token was stored unencrypted.' }
    }
    Write-Output 'Windows launcher credential persistence, rotation and loopback identity passed.'

    $unused = Join-Path $root 'unused'
    if ((Get-LoopbackToken $unused $PSScriptRoot 8765 -ReadOnly) -or (Test-Path -LiteralPath $unused)) {
        throw 'A diagnostic probe must not generate a loopback token.'
    }
    if ((Get-LoopbackToken $root $PSScriptRoot 8765 -ReadOnly) -cne $token) {
        throw 'A diagnostic probe must use the saved loopback token.'
    }

    $healthFile = Join-Path $root 'health-url'
    if ((Get-TunnelReadiness $healthFile).ready) { throw 'There should be no readiness signal before startup.' }
    $script:probeCount = 0
    $script:healthCode = 503
    function Invoke-WebRequest([string]$Uri, [switch]$NoProxy, [int]$MaximumRedirection, [int]$TimeoutSec, [switch]$SkipHttpErrorCheck) {
        $script:probeCount++
        if ($Uri -cne 'http://127.0.0.1:8123/readyz' -or !$NoProxy -or $MaximumRedirection -ne 0) {
            throw 'Doctor must probe the exact local endpoint without proxy or redirects.'
        }
        return @{ StatusCode = $script:healthCode }
    }
    foreach ($invalid in @('https://127.0.0.1:8123', 'http://example.com:8123', 'http://127.0.0.1:8123/other', 'http://127.0.0.1:65536')) {
        Set-Content -LiteralPath $healthFile -Value $invalid
        if ((Get-TunnelReadiness $healthFile).ready -or $script:probeCount -ne 0) {
            throw 'Invalid health address reached the probe.'
        }
    }
    Set-Content -LiteralPath $healthFile -Value 'http://127.0.0.1:8123/'
    $unready = Get-TunnelReadiness $healthFile
    if ($unready.ready -or $unready.detail -notmatch 'HTTP 503') { throw 'HTTP 503 must remain unready.' }
    $script:healthCode = 200
    if (!(Get-TunnelReadiness $healthFile).ready -or $script:probeCount -ne 2) {
        throw 'HTTP 200 must report local Tunnel readiness.'
    }
    Write-Output 'Windows doctor read-only state and Tunnel readiness probes passed.'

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
    if (!(Get-TunnelReadiness $healthFile).ready) { throw 'The loopback HTTP readiness probe failed.' }
    Write-Output 'Windows doctor authenticated Bridge and local readiness HTTP probes passed.'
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
