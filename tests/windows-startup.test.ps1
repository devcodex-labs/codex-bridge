#Requires -Version 7.2
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../scripts/start-windows.ps1') -InitializeFunctionsOnly

$root = Join-Path ([IO.Path]::GetTempPath()) ("bridge-launcher-test-" + [Guid]::NewGuid())
$script:prompts = 0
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
} finally {
    if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
