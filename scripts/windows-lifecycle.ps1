# Windows Job Object owns the children created by this supervisor, including App Server.
# Its non-inheritable handle stays open until this PowerShell process exits.
function Initialize-BridgeProcessNative {
    if ('BridgeProcessJob' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class BridgeProcessJob {
    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfo {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, Width, Height, XChars, YChars, Fill, Flags;
        public short ShowWindow, ReservedSize;
        public IntPtr ReservedBytes, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo {
        public IntPtr Process, Thread;
        public int Pid, Tid;
    }
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcess(string executable, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment,
        string directory, ref StartupInfo startup, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr data, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    public static Process Start(string executable, string encodedCommand, string directory) {
        var startup = new StartupInfo { Size = Marshal.SizeOf<StartupInfo>() };
        var command = new StringBuilder("\"" + executable + "\" -NoLogo -NoProfile -NonInteractive -EncodedCommand " + encodedCommand);
        // CREATE_NO_WINDOW and no inherited handles. In particular, no caller's
        // console or npm/stdout pipes are kept open by the managed process.
        if (!CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, false, 0x08000000,
                           IntPtr.Zero, directory, ref startup, out var info))
            throw new Win32Exception();
        try {
            var process = Process.GetProcessById(info.Pid);
            try { _ = process.Handle; return process; }
            catch { process.Dispose(); throw; }
        } finally {
            CloseHandle(info.Thread);
            CloseHandle(info.Process);
        }
    }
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
}

function Enter-BridgeJob {
    Initialize-BridgeProcessNative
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

function Show-ManagedTunnelControlPlane($Config, [string]$Directory, $Record) {
    $runtime = $null
    try {
        $runtime = Get-LifecycleProcess $Record.runtime
        $state = if (!$runtime) { 'stopped' } else {
            Get-TunnelControlPlaneState (Join-Path $Directory 'health-url') (Get-TunnelRuntimeSpec $Config.dataRoot) $Config.port $runtime.Id
        }
    } catch { $state = 'unknown' }
    finally { if ($runtime) { $runtime.Dispose() } }
    Show-TunnelControlPlaneState $state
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

function Open-LifecycleLock([string]$Path) {
    try { [IO.File]::Open($Path, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::Write, [IO.FileShare]::None) }
    catch [IO.IOException] { if (($_.Exception.HResult -band 65535) -ne 32) { throw } }
}

function Use-LifecycleLaunchIntent([string]$Directory, [string]$Run) {
    $intent = Join-Path $Directory 'launch-intent'
    $item = Get-Item -LiteralPath $intent -ErrorAction SilentlyContinue
    if (!$item -or $item.Length -ne 32 -or $item.PSIsContainer -or
        ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        [IO.File]::ReadAllText($intent) -cne $Run) { throw 'Managed launch intent was cancelled or replaced.' }
    [IO.File]::Delete($intent)
}

function Invoke-BridgeLifecycle([string]$Action, $Config, [string]$Directory, [string]$Launcher, [string]$Caller) {
    $commandLock = $null
    try {
        if ($Action -in 'start', 'stop', 'restart') {
            New-Item -ItemType Directory -Path $Directory -Force | Out-Null
            $deadline = [Diagnostics.Stopwatch]::StartNew()
            while (!($commandLock = Open-LifecycleLock (Join-Path $Directory 'commands.lock'))) {
                if ($deadline.ElapsedMilliseconds -ge 4000) {
                    throw 'Managed Bridge lifecycle is busy (starting or stopping). Check status and retry.'
                }
                Start-Sleep -Milliseconds 100
            }
        }
        Invoke-BridgeLifecycleCommand $Action $Config $Directory $Launcher $Caller ([ref]$commandLock)
    } finally { if ($commandLock) { $commandLock.Dispose() } }
}

function Invoke-BridgeLifecycleCommand([string]$Action, $Config, [string]$Directory, [string]$Launcher, [string]$Caller, [ref]$CommandLock) {
    $record = Get-LifecycleState $Config $Directory
    if ($Action -eq 'logs') {
        foreach ($entry in $record.events) {
            if ($entry.time -is [long] -and $entry.time -ge 0 -and $entry.time -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -and
                $entry.event -cin @('startup', 'ready', 'shutdown', 'startup-failed', 'child-exited', 'runtime-exited',
                    'control-plane-unknown', 'control-plane-connecting', 'control-plane-connected', 'control-plane-retrying',
                    'control-plane-authorization-failed', 'control-plane-stopped')) {
                Write-Host "$([DateTimeOffset]::FromUnixTimeMilliseconds($entry.time).ToString('u')) $($entry.event)"
            }
        }
        if (!$record) { Write-Host 'No managed Bridge lifecycle log for this configuration.' }
        return 0
    }
    $owner = Get-LifecycleOwner $record
    try {
        if ($CommandLock.Value -and !$owner) {
            $deadline = [Diagnostics.Stopwatch]::StartNew()
            while (!$owner) {
                $idle = Open-LifecycleLock (Join-Path $Directory 'launcher.lock')
                if ($idle) {
                    try {
                        if ($Action -eq 'stop') { [IO.File]::Delete((Join-Path $Directory 'launch-intent')) }
                    } finally { $idle.Dispose() }
                    break
                }
                if ($deadline.ElapsedMilliseconds -ge 4000) {
                    throw 'Bridge launcher is busy (starting or unmanaged). Cannot verify a managed owner.'
                }
                Start-Sleep -Milliseconds 100
                $record = Get-LifecycleState $Config $Directory
                $owner = Get-LifecycleOwner $record
            }
        }
        if ($Action -eq 'status' -or ($Action -eq 'start' -and $owner)) {
            if (!$owner) {
                Write-Host 'Managed Bridge is not running.'
                Show-TunnelControlPlaneState 'stopped'
                return 1
            }
            if ($record.phase -eq 'ready' -and (Test-ManagedReadiness $Config $Directory $record) -and !$owner.HasExited) {
                if ($Action -eq 'start') {
                    Write-Host 'Already running and ready locally. No new instance was started. Use status or doctor for Tunnel connectivity.'
                } else {
                    Write-Host 'Managed Bridge and Tunnel are ready locally.'
                    Show-ManagedTunnelControlPlane $Config $Directory $record
                }
                return 0
            }
            Write-Host 'Managed Bridge is starting, stopping, or not ready. Use logs or doctor for details.'
            if ($Action -eq 'status') { Show-ManagedTunnelControlPlane $Config $Directory $record }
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
    $command += " -NodeExecutable '$($node.Replace("'", "''"))'"
    if ($ScheduledStart) { $command += ' -ScheduledStart' }
    if ($Config.installed) { $command += ' -Installed' }
    if ($Config.configPath) { $command += " -Config '$($Config.configPath.Replace("'", "''"))'" }
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    Initialize-BridgeProcessNative
    # Stop can revoke an unclaimed launch even if this command exits before handoff.
    Write-LocalState (Join-Path $Directory 'launch-intent') $run -Replace
    $child = [BridgeProcessJob]::Start((Get-Process -Id $PID).Path, $encoded, $Caller)
    try {
        $null = $child.Handle
        $deadline = [DateTime]::UtcNow.AddMinutes(5)
        while (!$child.HasExited -and [DateTime]::UtcNow -lt $deadline) {
            $record = Get-LifecycleState $Config $Directory
            if ($record.run -ceq $run -and $record.pid -eq $child.Id -and
                $record.started -eq $child.StartTime.ToUniversalTime().Ticks) {
                if ($CommandLock.Value) { $CommandLock.Value.Dispose(); $CommandLock.Value = $null }
                if ($record.phase -ceq 'ready') {
                    Write-Host 'Started successfully in the background. The services are ready locally; you can close this terminal. Use status or doctor for Tunnel connectivity.'
                    return 0
                }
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
