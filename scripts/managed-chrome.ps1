param([string]$Operation,[string]$Config)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$script:Sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$script:SafeSids = @($script:Sid, 'S-1-5-18', 'S-1-5-32-544')
$script:Shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

function Refuse([string]$Code) { throw "managed-$Code" }

function Confirm-Private([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Refuse 'redirected-path' }
    $acl = Get-Acl -LiteralPath $Path
    $ownerSid = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($ownerSid -ne $script:Sid) { Refuse 'directory-owner' }
    $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    foreach ($entry in $rules) {
        if ($entry.AccessControlType -eq 'Allow' -and $entry.IdentityReference.Value -notin $script:SafeSids) {
            Refuse 'directory-access'
        }
    }
}

function Read-Record([string]$Path) {
    if (!(Test-Path -LiteralPath $Path)) { return $null }
    Confirm-Private $Path
    $item = Get-Item -LiteralPath $Path
    if ($item.PSIsContainer -or $item.Length -gt 16384) { Refuse 'invalid-record' }
    ([IO.File]::ReadAllText($Path) | ConvertFrom-Json)
}

function Write-Record([string]$Path, $Value) {
    if (Test-Path -LiteralPath $Path) { Confirm-Private $Path }
    $stage = Join-Path $script:Directory ('.managed-' + [guid]::NewGuid().ToString('N'))
    try {
        [IO.File]::WriteAllText($stage, ($Value | ConvertTo-Json -Compress -Depth 5), [Text.UTF8Encoding]::new($false))
        if (Test-Path -LiteralPath $Path) { [IO.File]::Replace($stage, $Path, $stage + '.bak'); [IO.File]::Delete($stage + '.bak') }
        else { [IO.File]::Move($stage, $Path) }
    } finally { if ([IO.File]::Exists($stage)) { [IO.File]::Delete($stage) } }
}

function Get-Task {
    try { $script:Folder.GetTask($script:TaskName) }
    catch { if ($_.Exception.HResult -ne -2147024894) { throw } }
}

function Assert-Task($Task) {
    if (!$Task) { Refuse 'not-registered' }
    $definition = $Task.Definition
    $action = $definition.Actions.Item(1)
    $account = $definition.Principal.UserId
    if ($account -notmatch '^S-1-') { $account = [Security.Principal.NTAccount]::new($account).Translate([Security.Principal.SecurityIdentifier]).Value }
    $settings = $definition.Settings
    if ($definition.Actions.Count -ne 1 -or $action.Type -ne 0 -or
        $action.Path -ine $script:Shell -or $action.Arguments -cne $script:ActionArgs -or
        $action.WorkingDirectory -ine $script:Directory -or $definition.Triggers.Count -ne 0 -or
        $account -ne $script:Sid -or $definition.Principal.LogonType -ne 3 -or
        $definition.Principal.RunLevel -ne 0 -or $settings.MultipleInstances -ne 2 -or
        $settings.RestartCount -ne 0 -or !$settings.AllowDemandStart -or $settings.ExecutionTimeLimit -ne 'PT0S' -or
        $settings.DisallowStartIfOnBatteries -or $settings.StopIfGoingOnBatteries) { Refuse 'task-mismatch' }
    $acl = [Security.AccessControl.RawSecurityDescriptor]::new($Task.GetSecurityDescriptor(5))
    if ($acl.Owner.Value -notin $script:SafeSids -or
        !$acl.DiscretionaryAcl -or !($acl.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclProtected)) { Refuse 'task-access' }
    foreach ($ace in $acl.DiscretionaryAcl) {
        if ($ace.AceType -ne 'AccessAllowed' -or $ace.SecurityIdentifier.Value -notin $script:SafeSids) { Refuse 'task-access' }
    }
}

function Observe-Task($Task) {
    $state = $Task.State
    if (!$Task.Enabled -or $state -eq 1) { Refuse 'task-disabled' }
    if ($state -notin 2,3,4) { Refuse 'task-state-unknown' }
    $running = $Task.GetInstances(0)
    if ($running.Count -gt 1) { Refuse 'task-instances-unknown' }
    if ($state -eq 4 -and $running.Count -eq 1 -and $running.Item(1).State -eq 4) { return 'running' }
    if ($state -eq 3 -and $running.Count -eq 0) { return 'ready' }
    # Task state and instance collection can briefly lag one another.
    return 'starting'
}

function Register-Task {
    $definition = $script:Scheduler.NewTask(0)
    $definition.RegistrationInfo.Description = 'Codex Bridge local on-demand Dedicated Chrome'
    $definition.Principal.UserId = $script:Sid
    $definition.Principal.LogonType = 3
    $definition.Principal.RunLevel = 0
    $definition.Settings.AllowDemandStart = $true
    $definition.Settings.MultipleInstances = 2
    $definition.Settings.ExecutionTimeLimit = 'PT0S'
    $definition.Settings.RestartCount = 0
    $definition.Settings.DisallowStartIfOnBatteries = $false
    $definition.Settings.StopIfGoingOnBatteries = $false
    $action = $definition.Actions.Create(0)
    $action.Path = $script:Shell
    $action.Arguments = $script:ActionArgs
    $action.WorkingDirectory = $script:Directory
    # TASK_CREATE and TASK_DONT_ADD_PRINCIPAL_ACE. Never replace an existing task.
    $descriptor = 'O:{0}D:P(A;;GA;;;{0})(A;;GA;;;SY)' -f $script:Sid
    $null = $script:Folder.RegisterTaskDefinition($script:TaskName, $definition, 18, $script:Sid, $null, 3, $descriptor)
}

function Get-Listeners([int]$Port) {
    try { Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop }
    catch {
        if ($_.FullyQualifiedErrorId -notmatch '^CmdletizationQuery_NotFound(?:_[A-Za-z]+)?,Get-NetTCPConnection$') { throw }
    }
}

function Get-Birth([int]$ProcessId) {
    $process = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if (!$process) { return $null }
    try { if (!$process.HasExited) { [string]$process.StartTime.ToUniversalTime().Ticks } } finally { $process.Dispose() }
}

function Assert-User($Cim) {
    $identity = Invoke-CimMethod -InputObject $Cim -MethodName GetOwnerSid
    if ($identity.ReturnValue -ne 0 -or $identity.Sid -ne $script:Sid) { Refuse 'process-owner' }
}

function Inspect-Browser($Definition) {
    $profilePattern = '(?i)(?:^|\s)--user-data-dir=(?:"' + [regex]::Escape($script:Profile) + '"|' + [regex]::Escape($script:Profile) + ')(?=\s|$)'
    $listeners = @(Get-Listeners $Definition.port)
    $roots = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object {
        $_.CommandLine -match $profilePattern -and $_.CommandLine -notmatch '(?i)(?:^|\s)--type='
    })
    if (!$roots.Count) {
        if ($listeners.Count) {
            # The browser can exit between the TCP and process snapshots.
            # Recheck only the listener. Never read CDP without a verified owner.
            if (@(Get-Listeners $Definition.port).Count) { Refuse 'foreign-listener' }
        }
        # Missing browser with an active task may be early launch or late shutdown.
        return @{ state = 'idle' }
    }
    $instance = Read-Record $script:RuntimePath
    if ($roots.Count -ne 1 -or !$instance -or $instance.token -cnotmatch '^[0-9a-f]{32}$') { Refuse 'unknown-browser' }
    $chrome = $roots[0]
    $tokenPattern = '(?:^|\s)--codex-bridge-managed=' + $instance.token + '(?=\s|$)'
    if ($chrome.ExecutablePath -ine $Definition.chrome -or $chrome.CommandLine -cnotmatch $tokenPattern -or
        $chrome.CommandLine -notmatch ('(?:^|\s)--remote-debugging-port=' + $Definition.port + '(?=\s|$)') -or
        $chrome.ParentProcessId -ne $instance.ownerPid -or ($instance.pid -and $chrome.ProcessId -ne $instance.pid)) { Refuse 'unknown-browser' }
    $taskOwner = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$instance.ownerPid)
    if (!$taskOwner -or $taskOwner.ExecutablePath -ine $script:Shell -or
        !$taskOwner.CommandLine.EndsWith($script:ActionArgs, [StringComparison]::Ordinal) -or
        (Get-Birth $instance.ownerPid) -cne $instance.ownerBirth) { Refuse 'unknown-owner' }
    Assert-User $taskOwner
    Assert-User $chrome
    $birth = Get-Birth $chrome.ProcessId
    if (!$birth -or ($instance.birth -and $birth -cne $instance.birth)) { Refuse 'browser-identity-changed' }
    if (!$listeners.Count) { return @{ state = 'starting' } }
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1' -or
        $listeners[0].OwningProcess -ne $chrome.ProcessId) { Refuse 'foreign-listener' }
    @{ state = 'ready'; pid = [int]$chrome.ProcessId; birth = $birth; ownerPid = [int]$instance.ownerPid }
}

function Start-OwnedBrowser($Definition) {
    $task = Get-Task
    Assert-Task $task
    if ((Get-Process -Id $PID).SessionId -eq 0) { Refuse 'not-interactive-task' }
    $until = [datetime]::UtcNow.AddSeconds(2)
    while ((Observe-Task $task) -ne 'running') {
        if ([datetime]::UtcNow -ge $until) { Refuse 'not-interactive-task' }
        Start-Sleep -Milliseconds 100
        $task = Get-Task
        Assert-Task $task
    }
    if ((Inspect-Browser $Definition).state -ne 'idle') { return }
    Confirm-Private $script:Profile
    $token = [guid]::NewGuid().ToString('N')
    $instance = @{token=$token; ownerPid=$PID; ownerBirth=(Get-Birth $PID)}
    Write-Record $script:RuntimePath $instance
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $Definition.chrome
    $start.WorkingDirectory = $script:Directory
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.Arguments = '--user-data-dir="' + $script:Profile + '" --remote-debugging-address=127.0.0.1 --remote-debugging-port=' +
        $Definition.port + ' --codex-bridge-managed=' + $token + ' --no-first-run --no-default-browser-check --disable-background-networking about:blank'
    # Do not persist Chrome stdout or stderr. Discovery may include a capability URL.
    $child = [Diagnostics.Process]::Start($start)
    try {
        $discardOut = $child.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
        $discardErr = $child.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        $child.WaitForExit()
    } finally { $child.Dispose() }
}

try {
    if ($Operation -ne 'owner') { $inputRecord = [Console]::ReadLine() | ConvertFrom-Json; $Config = $inputRecord.config }
    if ($Config -notmatch '^[A-Za-z]:\\[^"\x00-\x1f]+$' -or [IO.Path]::GetFileName($Config) -cne 'managed-chrome.json') { Refuse 'config-path' }
    $script:Directory = [IO.Path]::GetDirectoryName($Config)
    Confirm-Private $script:Directory
    Confirm-Private $Config
    $script:Profile = Join-Path $script:Directory 'profile'
    $script:Registration = Join-Path $script:Directory 'registration.json'
    $script:RuntimePath = Join-Path $script:Directory 'browser.json'
    $hash = [Security.Cryptography.SHA256]::Create()
    try { $key = [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($script:Sid + ':' + $Config.ToLowerInvariant()))).Replace('-','').Substring(0,32) }
    finally { $hash.Dispose() }
    $script:TaskName = 'CodexBridge-Dedicated-' + $key
    $script:ActionArgs = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "' + $PSCommandPath + '" owner "' + $Config + '"'
    $script:Scheduler = New-Object -ComObject 'Schedule.Service'
    $script:Scheduler.Connect()
    $script:Folder = $script:Scheduler.GetFolder('\')
    $lock = $null
    if ($Operation -in @('register','unregister','demand')) {
        $security = [Security.AccessControl.MutexSecurity]::new()
        $security.SetAccessRuleProtection($true,$false)
        $rule = [Security.AccessControl.MutexAccessRule]::new([Security.Principal.SecurityIdentifier]::new($script:Sid), 'FullControl', 'Allow')
        $security.AddAccessRule($rule)
        $created = $false
        $lock = [Threading.Mutex]::new($false, ('Local\CodexBridge-Dedicated-' + $key), [ref]$created, $security)
        try { $held = $lock.WaitOne(2500) } catch [Threading.AbandonedMutexException] { $held = $true }
        if (!$held) { Refuse 'instance-busy' }
    }
    try {
        $saved = Read-Record $script:Registration
        $task = Get-Task
        if ($task -and $Operation -eq 'register') { Assert-Task $task; $null = Observe-Task $task }
        if ($Operation -eq 'register') {
            if ($saved -and ($saved.chrome -ine $inputRecord.chrome -or $saved.port -ne $inputRecord.port -or $saved.mcp -ine $inputRecord.mcp)) { Refuse 'registration-mismatch' }
            if (!$saved) {
                # A brand-new registration may not adopt any existing profile.
                if ($task -or (Test-Path -LiteralPath $script:Profile) -or (Test-Path -LiteralPath $script:RuntimePath)) { Refuse 'profile-in-use' }
                $saved = @{ chrome=$inputRecord.chrome; mcp=$inputRecord.mcp; port=$inputRecord.port }
                if (@(Get-Listeners $saved.port).Count) { Refuse 'foreign-listener' }
                Write-Record $script:Registration $saved
            }
            if (!(Test-Path -LiteralPath $script:Profile)) { $null = New-Item -ItemType Directory -Path $script:Profile }
            Confirm-Private $script:Profile
            if (!$task) { Register-Task; Assert-Task (Get-Task) }
            @{state='registered'; task=$script:TaskName} | ConvertTo-Json -Compress
        } elseif ($Operation -eq 'status' -and !$task) {
            @{state='unregistered'} | ConvertTo-Json -Compress
        } else {
            if (!$task -or !$saved) { Refuse 'not-registered' }
            if ($Operation -ne 'owner' -and
                ($saved.chrome -ine $inputRecord.chrome -or $saved.mcp -ine $inputRecord.mcp -or $saved.port -ne $inputRecord.port)) { Refuse 'registration-mismatch' }
            Confirm-Private $script:Profile
            if ($Operation -eq 'owner') { Start-OwnedBrowser $saved; exit 0 }
            $seen = Inspect-Browser $saved
            # Reopen the task after the OS process/listener observation. An
            # uncertain transition does not authorize Run, attachment or delete.
            $task = Get-Task
            Assert-Task $task
            $observed = Observe-Task $task
            if ($Operation -eq 'demand') {
                if ($seen.state -eq 'idle' -and $observed -eq 'ready') {
                    if ((Observe-Task $task) -eq 'ready') {
                        try { $null = $task.Run($null) } catch { Refuse 'task-demand-refused' }
                        $seen.requested = $true
                    }
                }
            } elseif ($Operation -eq 'unregister') {
                if ($seen.state -ne 'idle' -or $observed -ne 'ready' -or (Observe-Task $task) -ne 'ready') {
                    Refuse 'close-browser-first'
                }
                $script:Folder.DeleteTask($script:TaskName,0)
                $seen = @{state='unregistered'}
            } elseif ($Operation -ne 'status') { Refuse 'operation' }
            if (($seen.state -eq 'ready' -and $observed -ne 'running') -or
                ($seen.state -eq 'idle' -and $observed -ne 'ready')) { $seen = @{state='starting'} }
            $seen | ConvertTo-Json -Compress
        }
    } finally { if ($lock) { if ($held) { $lock.ReleaseMutex() }; $lock.Dispose() } }
} catch {
    $code = [string]$_.Exception.Message
    if ($code -notmatch '^managed-[a-z-]+$') { $code = 'managed-windows-operation-failed' }
    [Console]::Error.WriteLine($code)
    exit 1
}
