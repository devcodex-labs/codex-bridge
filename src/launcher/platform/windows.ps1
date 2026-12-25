param([Parameter(Mandatory)][string]$Operation)
$ErrorActionPreference = 'Stop'
$listenerDiagnostics = $Operation -ceq 'listener' -and $env:CODEX_BRIDGE_TEST_WINDOWS_LISTENER_DIAGNOSTICS -ceq '1'

function Write-ListenerDiagnostic([string]$Stage, [hashtable]$Fields = @{}) {
    try {
        $Fields.stage = $Stage
        [Console]::Error.WriteLine('codex-bridge-listener-ps ' + (ConvertTo-Json -InputObject $Fields -Compress))
        [Console]::Error.Flush()
    } catch { }
}

function Write-ListenerQueryError($Record, [long]$ElapsedMs) {
    try {
        $type = $Record.Exception.GetType().FullName
        $id = $Record.FullyQualifiedErrorId
        $category = [string]$Record.CategoryInfo.Category
        $name = $Record.InvocationInfo.MyCommand.Name
        $message = [string]$Record.Exception.Message -replace '[\p{Cc}\p{Cf}]+', ' '
        $message = $message -replace '(?i)["''](?:[A-Z]:[\\/]|\\\\|/)[^"'']+["'']', '[path]'
        $message = $message -replace '(?i)(?:[A-Z]:[\\/]|\\\\|(?<!\w)/)[^\s"''<>|]+', '[path]'
        # Report only known summaries. Free text can contain ports, paths, accounts or secrets.
        $summary = switch -Regex ($id + ' ' + $message) {
            '^(?:CommandNotFoundException|CouldNotAutoLoadModule) |not recognized|command not found|无法识别' { 'Listener query command unavailable.'; break }
            'no .* objects? found|no matching' { 'No listener matched the query.'; break }
            'access (is )?denied|拒绝访问' { 'Access denied.'; break }
            'timed out|timeout|超时' { 'Listener query timed out.'; break }
            'service (is )?unavailable|RPC server is unavailable' { 'Listener query service unavailable.'; break }
            default { 'PowerShell listener query failed.' }
        }
        Write-ListenerDiagnostic 'query-error' @{
            elapsedMs = $ElapsedMs
            exceptionType = if ($type -cin @('Microsoft.Management.Infrastructure.CimException',
                'System.Management.Automation.CommandNotFoundException', 'System.Management.Automation.CmdletInvocationException',
                'System.Management.Automation.ParameterBindingException', 'System.Management.Automation.RuntimeException',
                'System.UnauthorizedAccessException')) { $type } else { 'other' }
            fullyQualifiedErrorId = if ($id -match '^(?:CmdletizationQuery_NotFound(?:_(?:LocalPort|LocalAddress|State|OwningProcess))?,Get-NetTCPConnection|HRESULT 0x[0-9A-F]{8},Get-NetTCPConnection|CommandNotFoundException|CouldNotAutoLoadModule)\z') { $id } else { 'other' }
            categoryInfo = if ($category -cin @('NotSpecified', 'ObjectNotFound', 'InvalidArgument', 'InvalidOperation',
                'PermissionDenied', 'SecurityError', 'ResourceUnavailable', 'OperationTimeout', 'ConnectionError',
                'MetadataError')) { $category } else { 'Other' }
            commandName = if ($name -eq 'Get-NetTCPConnection') { 'Get-NetTCPConnection' } elseif ($name) { 'other' }
            message = $summary
        }
    } catch { }
}

if ($listenerDiagnostics) { Write-ListenerDiagnostic 'start' }

function Process-Identity([int]$ProcessId) {
    $process = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if (!$process) { return $null }
    try {
        $null = $process.Handle
        if ($process.HasExited) { return $null }
        $cim = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId"
        if (!$cim -or !$process.Path) { throw 'Process identity unknown' }
        $owner = Invoke-CimMethod -InputObject $cim -MethodName GetOwnerSid
        if ($process.HasExited) { return $null }
        if ($owner.ReturnValue -ne 0) { throw 'Process owner unknown' }
        @{
            pid = $ProcessId
            parent = [int]$cim.ParentProcessId
            birth = [string]$process.StartTime.ToUniversalTime().Ticks
            image = $process.Path
            user = $owner.Sid
        }
    } catch {
        if (!(Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) { return $null }
        throw
    } finally { $process.Dispose() }
}

function Worker-Command([string]$Descriptor) {
    $script = "$PSScriptRoot/windows-worker.ps1"
    $file64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($script))
    $record64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Descriptor))
    $source = '& ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(''' + $file64 +
        '''))) -Descriptor ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(''' + $record64 + ''')))'
    [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($source))
}

function Test-Worker([int]$ProcessId, [string]$Descriptor) {
    $cim = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId"
    $encoded = Worker-Command $Descriptor
    $cim -and $cim.CommandLine.EndsWith(" -NoLogo -NoProfile -NonInteractive -EncodedCommand $encoded",
        [StringComparison]::Ordinal)
}

function Resolve-TaskAccountSid([Security.Principal.NTAccount]$Account) {
    $Account.Translate([Security.Principal.SecurityIdentifier])
}

function Test-TaskAccount([string]$Account, [Security.Principal.SecurityIdentifier]$Sid) {
    if ([string]::IsNullOrWhiteSpace($Account)) { return $false }
    if ([string]::Equals($Account, $Sid.Value, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    if ($Account -imatch '^S-[0-9]+-') { return $false }
    try {
        $resolved = Resolve-TaskAccountSid ([Security.Principal.NTAccount]::new($Account))
        if (!$Sid.Equals($resolved)) { return $false }
        if ($Account -match '[\\@]') { return $true }
        # Task Scheduler permits an unqualified local name. Require the same SID
        # for the explicit machine account to rule out a conflicting lookup.
        $local = Resolve-TaskAccountSid ([Security.Principal.NTAccount]::new([Environment]::MachineName, $Account))
        return $Sid.Equals($local)
    } catch { return $false }
}

function Schedule-Task($InputRecord) {
    $scheduler = New-Object -ComObject 'Schedule.Service'
    $scheduler.Connect()
    $folder = $scheduler.GetFolder('\')
    $task = $null
    try { $task = $folder.GetTask($InputRecord.name) } catch {
        if ($_.Exception.HResult -ne -2147024894) { throw }
    }
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    if ($task) {
        $definition = $task.Definition
        $action = $definition.Actions.Item(1)
        if (!$InputRecord.definition -or $definition.Actions.Count -ne 1 -or $action.Type -ne 0 -or
            $action.Path -ine $InputRecord.definition.node -or $action.Arguments -cne $InputRecord.definition.arguments -or
            $action.WorkingDirectory -ine $InputRecord.definition.cwd -or $definition.Triggers.Count -ne 1 -or
            $definition.Triggers.Item(1).Type -ne 9 -or !$definition.Triggers.Item(1).Enabled -or
            $definition.Principal.LogonType -ne 3 -or $definition.Principal.RunLevel -ne 0) { return 'mismatch' }
        foreach ($account in @($definition.Principal.UserId, $definition.Triggers.Item(1).UserId)) {
            if (!(Test-TaskAccount $account $sid)) { return 'mismatch' }
        }
        if ($InputRecord.action -eq 'disable') { $folder.DeleteTask($InputRecord.name, 0); return 'disabled' }
        if ($InputRecord.action -eq 'enable' -and !$task.Enabled) { $task.Enabled = $true }
        if ($task.Enabled) { return 'enabled' }
        return 'disabled'
    }
    if ($InputRecord.action -ne 'enable') { return 'disabled' }
    $definition = $scheduler.NewTask(0)
    $definition.RegistrationInfo.Description = 'Codex Bridge managed login trigger'
    $definition.Principal.UserId = $sid.Value
    $definition.Principal.LogonType = 3
    $definition.Principal.RunLevel = 0
    $definition.Settings.AllowDemandStart = $false
    $definition.Settings.DisallowStartIfOnBatteries = $false
    $definition.Settings.StopIfGoingOnBatteries = $false
    $definition.Settings.ExecutionTimeLimit = 'PT0S'
    $definition.Settings.MultipleInstances = 2
    $definition.Settings.RestartCount = 0
    $trigger = $definition.Triggers.Create(9)
    $trigger.UserId = $sid.Value
    $trigger.Enabled = $true
    $action = $definition.Actions.Create(0)
    $action.Path = $InputRecord.definition.node
    $action.Arguments = $InputRecord.definition.arguments
    $action.WorkingDirectory = $InputRecord.definition.cwd
    # TASK_CREATE only. Never replace a task that appeared after inspection.
    $null = $folder.RegisterTaskDefinition($InputRecord.name, $definition, 2, $sid.Value, $null, 3)
    return 'enabled'
}

try {
    $line = [Console]::In.ReadLine()
    $data = $line | ConvertFrom-Json
    $result = switch ($Operation) {
        'lock' {
            $until = [datetime]::UtcNow.AddMilliseconds($data.timeout)
            $handle = $null
            do {
                try { $handle = [IO.File]::Open($data.path, 'OpenOrCreate', 'ReadWrite', 'None') }
                catch [IO.IOException] {
                    if (($_.Exception.HResult -band 0xffff) -notin 32,33) { throw }
                    if ([datetime]::UtcNow -lt $until) { Start-Sleep -Milliseconds 100 }
                }
            } while (!$handle -and [datetime]::UtcNow -lt $until)
            if (!$handle) { exit 75 }
            try { [Console]::Out.WriteLine('locked'); $null = [Console]::In.ReadLine() }
            finally { $handle.Dispose() }
            exit 0
        }
        'private-prefix' {
            $current = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
            $trusted = @($current, 'S-1-5-18', 'S-1-5-32-544')
            $private = $true
            foreach ($location in $data.locations) {
                $acl = Get-Acl -LiteralPath $location
                $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
                if ($owner -notin $trusted) { $private = $false; break }
                $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
                if (!$rules -or @($rules | Where-Object {
                    $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $trusted
                }).Count) { $private = $false; break }
            }
            $private
        }
        'identity' { Process-Identity ([int]$data.pid) }
        'worker-identity' {
            $observed = Process-Identity ([int]$data.pid)
            if ($observed -and !(Test-Worker $data.pid $data.path)) {
                if (Process-Identity ([int]$data.pid)) { throw 'Unknown worker' }
                $observed = $null
            }
            $observed
        }
        'attach-job' {
            $self = Get-CimInstance Win32_Process -Filter "ProcessId = $PID"
            $owner = Process-Identity ([int]$data.pid)
            if (!$owner -or $self.ParentProcessId -ne $owner.pid -or $owner.birth -cne $data.birth) { throw 'Unknown caller' }
            . "$PSScriptRoot/windows-job.ps1"
            Initialize-BridgeProcessNative
            [BridgeProcessJob]::Attach($owner.pid, [long]$owner.birth)
            $true
        }
        'listener' {
            if ($listenerDiagnostics) {
                Write-ListenerDiagnostic 'query-start'
                $queryWatch = [Diagnostics.Stopwatch]::StartNew()
                $queryElapsed = $null
            }
            try {
                $matches = @(NetTCPIP\Get-NetTCPConnection -LocalPort ([uint16]$data.port) -State Listen -ErrorAction Stop)
            } catch {
                if ($listenerDiagnostics) {
                    $queryElapsed = $queryWatch.ElapsedMilliseconds
                    Write-ListenerQueryError $_ $queryElapsed
                }
                if ($_.FullyQualifiedErrorId -notmatch '^CmdletizationQuery_NotFound(?:_[A-Za-z]+)?,Get-NetTCPConnection$') { throw }
                $matches = @()
            }
            $matched = $matches.Count -eq 1 -and $matches[0].LocalAddress -eq '127.0.0.1' -and $matches[0].OwningProcess -eq $data.pid
            if ($listenerDiagnostics) {
                $matchKind = if ($matched) { 'match' } elseif (!$matches.Count) { 'no-match' }
                    elseif ($matches.Count -gt 1) { 'multiple' } elseif ($matches[0].LocalAddress -ne '127.0.0.1') { 'address-mismatch' }
                    else { 'owner-mismatch' }
                Write-ListenerDiagnostic 'query-end' @{
                    elapsedMs = $queryElapsed ?? $queryWatch.ElapsedMilliseconds
                    count = $matches.Count
                    match = $matchKind
                }
            }
            $matched
        }
        'protect' { ConvertFrom-SecureString (ConvertTo-SecureString -String $data.value -AsPlainText -Force) }
        'unprotect' { [Net.NetworkCredential]::new('', (ConvertTo-SecureString -String $data.value)).Password }
        'autostart' { Schedule-Task $data }
        'notice' {
            if (![Environment]::UserInteractive -or !(Get-Process -Id $PID).SessionId) { $false; break }
            $message = switch -CaseSensitive ($data.state) {
                'connected' { 'OpenAI Tunnel polling is working.' }
                'recovered' { 'Connection recovered. OpenAI Tunnel polling is working.' }
                'waiting' { 'Tunnel polling is not confirmed. Check network access to OpenAI or use doctor.' }
                'authorization-failed' { 'OpenAI rejected the Tunnel poll. Check Tunnel access and use configure if needed.' }
                default { throw 'Unsupported notice' }
            }
            Add-Type -AssemblyName System.Windows.Forms
            Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class BridgeNotice { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int command); }'
            $form = [Windows.Forms.Form]::new()
            $form.Text = 'Codex Bridge'
            $form.ShowInTaskbar = $false
            $form.FormBorderStyle = 'FixedToolWindow'
            $form.TopMost = $true
            $form.StartPosition = 'Manual'
            $form.Width = 420
            $form.Height = 116
            $area = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
            $form.Left = $area.Right - $form.Width - 12
            $form.Top = $area.Bottom - $form.Height - 12
            $label = [Windows.Forms.Label]::new()
            $label.Dock = 'Fill'
            $label.Padding = [Windows.Forms.Padding]::new(12)
            $label.Text = $message
            $form.Controls.Add($label)
            $timer = [Windows.Forms.Timer]::new()
            $timer.Interval = 7000
            $timer.Add_Tick({ $form.Close() })
            $form.Add_FormClosed({ [Windows.Forms.Application]::ExitThread() })
            $timer.Start()
            $null = [BridgeNotice]::ShowWindow($form.Handle, 4)
            [Windows.Forms.Application]::Run()
            $timer.Dispose()
            $form.Dispose()
            $true
        }
        'worker' {
            . "$PSScriptRoot/windows-job.ps1"
            Initialize-BridgeProcessNative
            $encoded = Worker-Command $data.path
            $worker = [BridgeProcessJob]::Start((Get-Process -Id $PID).Path, $encoded, $PSScriptRoot)
            @{ pid = $worker.Id; birth = [string]$worker.StartTime.ToUniversalTime().Ticks }
        }
        'kill-worker' {
            $worker = Get-Process -Id ([int]$data.pid) -ErrorAction SilentlyContinue
            if (!$worker) { $true; break }
            $null = $worker.Handle
            $live = Process-Identity $worker.Id
            if (!$live -or $data.birth -cne $live.birth -or $data.user -cne $live.user -or $data.image -ine $live.image -or
                !(Test-Worker $data.pid $data.path)) {
                throw 'Unknown worker'
            }
            $worker.Kill()
            $worker.WaitForExit(10000)
        }
        default { throw 'Unsupported operation' }
    }
    if ($null -eq $result) { [Console]::Out.WriteLine('null'); exit 0 }
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $result -Compress -Depth 5))
} catch {
    exit 1
}
