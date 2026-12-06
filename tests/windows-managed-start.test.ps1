#Requires -Version 7.2
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../scripts/start-windows.ps1') -InitializeFunctionsOnly
. (Join-Path $PSScriptRoot '../scripts/windows-lifecycle.ps1')

# Simulate the launcher/supervisor hand-off without starting Bridge or Tunnel.
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Text.RegularExpressions;
public sealed class BridgeProcessJob : IDisposable {
    public static string Run;
    public int Id => 9123;
    public DateTime StartTime => DateTime.UnixEpoch;
    public IntPtr Handle => IntPtr.Zero;
    public bool HasExited => false;
    public void Dispose() {}
    public static BridgeProcessJob Start(string shell, string encoded, string cwd) {
        var command = Encoding.Unicode.GetString(Convert.FromBase64String(encoded));
        Run = Regex.Match(command, "-ManagedRun '([a-f0-9]{32})'").Groups[1].Value;
        return new BridgeProcessJob();
    }
}
'@

$results = [Collections.Generic.List[object]]::new()
& {
    $node = (Get-Process -Id $PID).Path
    function Write-LocalState {}
    function Test-ManagedCredentialInput { $true }
    function Test-ManagedReadiness { $true }
    function Get-LifecycleState {
        if ([BridgeProcessJob]::Run) {
            @{ run = [BridgeProcessJob]::Run; phase = 'ready'; pid = 9123; started = [datetime]::UnixEpoch.Ticks }
        }
    }
    function Get-LifecycleOwner { if ($alreadyRunning) { [BridgeProcessJob]::new() } }
    function Show-ManagedTunnelControlPlane { $counter.calls++; Start-Sleep -Milliseconds 1200 }
    foreach ($case in 'first', 'repeat', 'scheduled', 'scheduled-repeat') {
        $alreadyRunning = $case -like '*repeat'
        $ScheduledStart = $case -like 'scheduled*'
        [BridgeProcessJob]::Run = if ($alreadyRunning) { '0' * 32 } else { $null }
        $counter = @{ calls = 0 }
        $lock = $null
        $timer = [Diagnostics.Stopwatch]::StartNew()
        $exitCode = Invoke-BridgeLifecycleCommand 'start' @{ instanceId = 'fixture' } 'unused' 'launcher.ps1' 'unused' ([ref]$lock) 6>$null
        $results.Add(@{ case = $case; exitCode = $exitCode; diagnosticCalls = $counter.calls; elapsedMs = $timer.ElapsedMilliseconds })
    }
    $counter.calls = 0
    $status = Invoke-BridgeLifecycleCommand 'status' @{ instanceId = 'fixture' } 'unused' 'launcher.ps1' 'unused' ([ref]$lock) 6>$null
    if ($status -ne 0 -or $counter.calls -ne 1) { throw 'Status must retain the live diagnostic.' }
}

& {
    $ScheduledStart = $true
    $bridge = @{ HasExited = $false }
    $managed = @{ phase = 'starting' }
    $events = [Collections.Generic.List[string]]::new()
    $stop = [pscustomobject]@{ stopped = $false }
    $stop | Add-Member ScriptMethod WaitOne { param($milliseconds) $this.stopped }
    $counts = @{ readiness = 0 }
    function Test-ManagedReadiness { $counts.readiness++; $events.Add('local-check'); return ($counts.readiness -eq 2) }
    function Set-LifecyclePhase($record, $file, $phase, $event) { $record.phase = $phase; $events.Add($event) }
    function Get-TunnelControlPlaneState {
        $events.Add('diagnostic-' + $managed.phase)
        Start-Sleep -Milliseconds 1200
        return 'retrying'
    }
    function Update-BridgeNetworkNotice { if ($managed.phase -eq 'ready') { $events.Add('notice'); $stop.stopped = $true } }
    $credential = [PSCredential]::new('synthetic', (ConvertTo-SecureString 'synthetic' -AsPlainText))
    $shell = (Get-Process -Id $PID).Path
    $args = @('-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 30')
    Invoke-TunnelRuntime @{ path = $shell } $args @{ credential = $credential; save = $false } 'unused' 12345 $managed $stop $bridge 'unused' @{} 'unused'
    $results.Add(@{ case = 'supervisor'; events = @($events) })
    if (($events -join ',') -cne 'local-check,local-check,ready,diagnostic-ready,control-plane-retrying,notice') {
        $script:wrongWorkerOrder = $true
    }
}

$results | ConvertTo-Json -Depth 5 -Compress
if ($wrongWorkerOrder -or ($results | Where-Object { $_.case -ne 'supervisor' -and
        ($_.exitCode -ne 0 -or $_.diagnosticCalls -ne 0 -or $_.elapsedMs -ge 1200) })) {
    throw 'Start is blocked by the control-plane diagnostic or the supervisor reads it before local readiness.'
}
