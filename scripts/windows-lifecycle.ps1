# Windows Job Object owns the children created by this supervisor, including App Server.
# Its non-inheritable handle stays open until this PowerShell process exits.
function Enter-BridgeJob {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class BridgeProcessJob {
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr data, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    public static void Enter() {
        var job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception();
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, zero initialized, LimitFlags at byte 16.
        int size = IntPtr.Size == 8 ? 144 : 112;
        IntPtr info = Marshal.AllocHGlobal(size);
        try {
            for (int i = 0; i < size; i++) Marshal.WriteByte(info, i, 0);
            Marshal.WriteInt32(info, 16, 0x2000); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (!SetInformationJobObject(job, 9, info, (uint)size) ||
                !AssignProcessToJobObject(job, GetCurrentProcess())) {
                int error = Marshal.GetLastWin32Error();
                CloseHandle(job);
                throw new Win32Exception(error);
            }
        } finally { Marshal.FreeHGlobal(info); }
    }
}
'@
    [BridgeProcessJob]::Enter()
}

function Get-LifecycleProcess($Record) {
    if (($Record.pid -isnot [int] -and $Record.pid -isnot [long]) -or
        $Record.pid -le 0 -or $Record.pid -gt [int]::MaxValue -or $Record.started -isnot [long]) { return }
    $process = [Diagnostics.Process]::GetProcessById([int]$Record.pid)
    try {
        if ($process.StartTime.ToUniversalTime().Ticks -eq $Record.started -and !$process.HasExited) {
            return $process
        }
    } catch {}
    $process.Dispose()
}

function Get-LifecycleState($Config, [string]$Directory) {
    $file = Join-Path $Directory 'lifecycle.json'
    if (!(Test-Path -LiteralPath $file)) { return }
    $item = Get-Item -LiteralPath $file
    if (!$item.PSIsContainer -and $item.Length -le 16384 -and !($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        $record = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json -AsHashtable
        if ($record.instance -ceq $Config.instanceId -and $record.run -cmatch '^[a-f0-9]{32}$' -and
            $record.phase -cin @('starting', 'ready', 'stopped', 'failed')) { return $record }
    }
    throw 'Cannot verify the local Bridge lifecycle record.'
}

function Get-LifecycleEventName($Record) { "Local\CodexBridge-$($Record.instance)-$($Record.run)" }

function Set-LifecyclePhase($Record, [string]$File, [string]$Phase, [string]$Event) {
    $Record.phase = $Phase
    $Record.events = @(@($Record.events) + @{ time = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); event = $Event } | Select-Object -Last 16)
    $json = $Record | ConvertTo-Json -Depth 4 -Compress
    for ($attempt = 0; ; $attempt++) {
        try { Write-LocalState $File $json -Replace; break }
        catch [IO.IOException] {
            if ($attempt -ge 8) { throw }
            Start-Sleep -Milliseconds 25
        }
    }
}

function Get-LifecycleOwner($Record) {
    if (!$Record) { return }
    try { Get-LifecycleProcess $Record } catch [ArgumentException] {}
}

function Stop-ManagedBridge($Record) {
    $owner = Get-LifecycleOwner $Record
    if (!$owner) { return }
    try {
        if ($Record.phase -cin @('starting', 'ready')) {
            try {
                $stopEvent = [Threading.EventWaitHandle]::OpenExisting((Get-LifecycleEventName $Record))
                try {
                    if (!$owner.HasExited) { $null = $stopEvent.Set() }
                } finally { $stopEvent.Dispose() }
            } catch [Threading.WaitHandleCannotBeOpenedException] {
                if (!$owner.WaitForExit(1000)) { throw 'Cannot reach the Bridge supervisor in this Windows session.' }
            }
        }
        if (!$owner.WaitForExit(30000)) { throw 'Bridge is still stopping. Check status before trying again.' }
    } finally { $owner.Dispose() }
}

function Test-ManagedBridgePort([int]$Port, [int]$Owner) {
    $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -eq $Port)
    if (!$Owner) { return $listeners.Count -eq 0 }
    return $listeners.Count -eq 1 -and $listeners[0].LocalAddress -eq '127.0.0.1' -and $listeners[0].OwningProcess -eq $Owner
}

function Test-ManagedReadiness($Config, [string]$Directory, $Record) {
    try {
        $bridge = Get-LifecycleProcess $Record.bridge
        $runtime = Get-LifecycleProcess $Record.runtime
        if (!$bridge -or !$runtime -or !(Test-ManagedBridgePort $Config.port $bridge.Id)) { return $false }
        $token = $env:CODEX_BRIDGE_TOKEN
        if (!$token) { $token = Get-LoopbackToken $Directory -ReadOnly }
        if (!$token) { return $false }
        $endpoint = "http://127.0.0.1:$($Config.port)/mcp"
        $status = (Get-BridgeProbe $endpoint $token).status
        if (!$status.ready -or $status.build.instanceId -cne $Config.instanceId) { return $false }
        $healthFile = Join-Path $Directory 'health-url'
        $spec = Get-TunnelRuntimeSpec $Config.dataRoot
        return (Get-TunnelReadiness $healthFile $spec $Config.port $runtime.Id).ready -and !$bridge.HasExited -and !$runtime.HasExited -and
            (Test-ManagedBridgePort $Config.port $bridge.Id)
    } catch { return $false }
    finally {
        if ($bridge) { $bridge.Dispose() }
        if ($runtime) { $runtime.Dispose() }
    }
}

function Invoke-BridgeLifecycle([string]$Action, $Config, [string]$Directory, [string]$Launcher, [string]$Caller) {
    $record = Get-LifecycleState $Config $Directory
    if ($Action -eq 'logs') {
        foreach ($entry in $record.events) {
            if ($entry.time -is [long] -and $entry.time -ge 0 -and $entry.time -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -and
                $entry.event -cin @('startup', 'ready', 'shutdown', 'startup-failed', 'child-exited')) {
                Write-Host "$([DateTimeOffset]::FromUnixTimeMilliseconds($entry.time).ToString('u')) $($entry.event)"
            }
        }
        if (!$record) { Write-Host 'No managed Bridge lifecycle log for this configuration.' }
        return 0
    }
    $owner = Get-LifecycleOwner $record
    try {
        if ($Action -eq 'status' -or ($Action -eq 'start' -and $owner)) {
            if (!$owner) { Write-Host 'Managed Bridge is not running.'; return 1 }
            if ($record.phase -eq 'ready' -and (Test-ManagedReadiness $Config $Directory $record) -and !$owner.HasExited) {
                Write-Host 'Managed Bridge and Tunnel are ready. Keep the independent approval window available.'
                return 0
            }
            Write-Host 'Managed Bridge is starting, stopping, or not ready. Use logs or doctor for details.'
            return 1
        }
        if ($Action -ne 'stop' -and !(Test-ManagedCredentialInput $Directory $env:CONTROL_PLANE_TUNNEL_ID $env:CONTROL_PLANE_API_KEY)) {
            throw 'Managed startup requires saved Tunnel credentials or both credential environment variables. Run configure in a local terminal first.'
        }
        if ($Action -in @('stop', 'restart') -and $owner) { Stop-ManagedBridge $record }
        if ($Action -eq 'stop') {
            if ($owner) { Write-Host 'Managed Bridge is stopped.' }
            else { Write-Host 'No verified managed Bridge instance to stop.' }
            return 0
        }
    } finally { if ($owner) { $owner.Dispose() } }

    $run = [Guid]::NewGuid().ToString('N')
    $command = "& '$($Launcher.Replace("'", "''"))' -ManagedRun '$run' -ExpectedInstance '$($Config.instanceId)'"
    if ($Config.installed) { $command += ' -Installed' }
    if ($Config.configPath) { $command += " -Config '$($Config.configPath.Replace("'", "''"))'" }
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    $child = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList "-NoLogo -NoProfile -EncodedCommand $encoded" -WorkingDirectory $Caller -PassThru
    try {
        $null = $child.Handle
        $deadline = [DateTime]::UtcNow.AddMinutes(5)
        while (!$child.HasExited -and [DateTime]::UtcNow -lt $deadline) {
            $record = Get-LifecycleState $Config $Directory
            if ($record.run -ceq $run -and $record.pid -eq $child.Id -and
                $record.started -eq $child.StartTime.ToUniversalTime().Ticks -and $record.phase -ceq 'ready') {
                Write-Host 'Managed Bridge and Tunnel are ready. Keep the independent approval window available.'
                return 0
            }
            Start-Sleep -Milliseconds 250
        }
        if (!$child.HasExited -and $record.run -ceq $run -and $record.pid -eq $child.Id -and
            $record.started -eq $child.StartTime.ToUniversalTime().Ticks) {
            try { Stop-ManagedBridge $record }
            catch {
                # Only the caller holding the just-created supervisor handle has this fallback.
                # The matching record was created only after the worker entered its Job Object.
                if (!$child.HasExited) { $child.Kill() }
                if (!$child.WaitForExit(5000)) { throw 'Cannot confirm managed startup cleanup.' }
            }
        }
        throw 'Managed Bridge did not become ready. Check logs, doctor or start --foreground for startup details.'
    } finally { $child.Dispose() }
}

function Test-ManagedCredentialInput([string]$Directory, [string]$TunnelId, [string]$Key) {
    if ($TunnelId -or $Key) { return [bool]($TunnelId -and $Key) }
    return Test-Path -LiteralPath (Join-Path $Directory 'tunnel.local.json') -PathType Leaf
}
