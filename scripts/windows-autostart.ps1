function Get-BridgeAutostartTask($Folder, [string]$Name) {
    try { $Folder.GetTask($Name) }
    catch {
        # Only an explicit file-not-found HRESULT means the named task is absent.
        if ($_.Exception.GetBaseException().HResult -ne -2147024894) { throw }
    }
}

function New-BridgeAutostartDefinition($Scheduler, [string]$Name, [string]$Sid, $Config,
    [string]$Launcher, [string]$Node, [string]$Project) {
    $shell = (Get-Process -Id $PID).Path
    foreach ($pathValue in @($shell, $Launcher, $Node, $Project, $Config.localAppData) +
        @($Config.canonicalConfigPath | Where-Object { $_ })) {
        if (!$pathValue -or ![IO.Path]::IsPathFullyQualified($pathValue) -or $pathValue -match '[%\x00-\x1f]') {
            throw 'Cannot verify absolute paths for the scheduled Bridge instance.'
        }
    }
    if ($Config.configPath -and !$Config.canonicalConfigPath) { throw 'Cannot resolve the selected Bridge configuration.' }
    $command = ('$env:LOCALAPPDATA = ''{0}''; ' -f $Config.localAppData.Replace("'", "''")) +
        "& '$($Launcher.Replace("'", "''"))' -Lifecycle start -ScheduledStart -ExpectedInstance '$($Config.instanceId)' " +
        "-NodeExecutable '$($Node.Replace("'", "''"))'"
    if ($Config.installed) { $command += ' -Installed' }
    if ($Config.canonicalConfigPath) { $command += " -Config '$($Config.canonicalConfigPath.Replace("'", "''"))'" }
    $command += '; exit $LASTEXITCODE'
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))

    $definition = $Scheduler.NewTask(0)
    $definition.RegistrationInfo.URI = "\$Name"
    $definition.RegistrationInfo.Author = $Sid
    $definition.RegistrationInfo.Description = 'Codex Bridge current-user login launcher v1'
    $definition.Principal.Id = 'BridgeUser'
    $definition.Principal.UserId = $Sid
    $definition.Principal.LogonType = 3 # TASK_LOGON_INTERACTIVE_TOKEN
    $definition.Principal.RunLevel = 0 # TASK_RUNLEVEL_LUA
    $trigger = $definition.Triggers.Create(9) # TASK_TRIGGER_LOGON
    $trigger.UserId = $Sid
    $action = $definition.Actions.Create(0) # TASK_ACTION_EXEC
    $definition.Actions.Context = 'BridgeUser'
    $action.Path = $shell
    $action.Arguments = "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand $encoded"
    $action.WorkingDirectory = $Project
    $definition.Settings.DisallowStartIfOnBatteries = $false
    $definition.Settings.StopIfGoingOnBatteries = $false
    $definition.Settings.ExecutionTimeLimit = 'PT10M'
    $definition
}

function Test-BridgeAutostartDefinition($Registered, $Expected) {
    if (!$Registered.Enabled) { return $false }
    $actualXml = [xml]$Registered.Definition.XmlText
    $expectedXml = [xml]$Expected.XmlText
    $ns = [Xml.XmlNamespaceManager]::new($actualXml.NameTable)
    $ns.AddNamespace('t', 'http://schemas.microsoft.com/windows/2004/02/mit/task')
    $user = $actualXml.SelectSingleNode('/t:Task/t:Triggers/t:LogonTrigger/t:UserId', $ns)
    if (!$user) { return $false }
    # Scheduler may serialize a logon trigger SID as DOMAIN\Username.
    if ($user.InnerText -notmatch '^S-1-') {
        $user.InnerText = [Security.Principal.NTAccount]::new($user.InnerText).Translate([Security.Principal.SecurityIdentifier]).Value
    }
    return $actualXml.DocumentElement.OuterXml -ceq $expectedXml.DocumentElement.OuterXml
}

function Test-CurrentBridgeAutostart($Config, [string]$Launcher, [string]$Node, [string]$Project) {
    try {
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $name = "CodexBridge-$sid-$($Config.instanceId)"
        $scheduler = New-Object -ComObject 'Schedule.Service'
        $scheduler.Connect()
        $task = Get-BridgeAutostartTask ($scheduler.GetFolder('\')) $name
        return [bool]($task -and (Test-BridgeAutostartDefinition $task (New-BridgeAutostartDefinition $scheduler $name $sid $Config $Launcher $Node $Project)))
    } catch { return $false }
}

function Start-BridgeNetworkNotice([string]$Message) {
    if (![Environment]::UserInteractive) { return }
    $owner = Get-Process -Id $PID
    try {
        if (!$owner.SessionId -or !$owner.Path) { return }
        $body = @'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class NoticeWindow {
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int command);
}
"@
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
# SW_SHOWNOACTIVATE avoids stealing focus from the active application.
$null = [NoticeWindow]::ShowWindow($form.Handle, 4)
[Windows.Forms.Application]::Run()
$timer.Dispose()
$form.Dispose()
'@
        $script = '$message = ''' + $Message.Replace("'", "''") + "'`n" + $body
        $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
        $start = [Diagnostics.ProcessStartInfo]::new($owner.Path)
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        foreach ($name in 'CODEX_BRIDGE_TOKEN','CONTROL_PLANE_API_KEY','CONTROL_PLANE_TUNNEL_ID') {
            $null = $start.Environment.Remove($name)
        }
        foreach ($argument in '-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',$encoded) {
            $start.ArgumentList.Add($argument)
        }
        [Diagnostics.Process]::Start($start)
    } finally { $owner.Dispose() }
}

function Update-BridgeNetworkNotice($Notice, [string]$State, [double]$Elapsed, $Config,
    [string]$Launcher, [string]$Node, [string]$Project) {
    try {
        if ($Notice.process) {
            if (!$Notice.process.HasExited -and $Elapsed -lt $Notice.deadline) { return }
            if (!$Notice.process.HasExited) { $Notice.process.Kill() }
            $Notice.process.Dispose()
            $Notice.process = $null
        }
        $kind, $message = switch -CaseSensitive ($State) {
            'connected' {
                if ($Notice.delayed) { 'recovered', 'Connection recovered. OpenAI Tunnel polling is working.' }
                else { 'connected', 'OpenAI Tunnel polling is working.' }
            }
            'authorization-failed' { 'failed', 'OpenAI rejected the Tunnel poll. Check Tunnel access and run configure if needed.' }
            default {
                if ($Elapsed -lt 30) { return }
                if ($State -ceq 'retrying') { 'waiting', 'Tunnel connection delayed. Check network access to OpenAI. Runtime is retrying.' }
                else { 'waiting', 'Tunnel polling is not confirmed. Check network access to OpenAI or use doctor.' }
            }
        }
        if ($Notice.sent[$kind]) { return }
        $Notice.sent[$kind] = $true
        if (!(Test-CurrentBridgeAutostart $Config $Launcher $Node $Project)) { return }
        if ($kind -cin 'waiting','failed') { $Notice.delayed = $true }
        $Notice.process = Start-BridgeNetworkNotice $message
        $Notice.deadline = $Elapsed + 15
    } catch { return }
}

function Invoke-BridgeAutostart([string]$Action, $Config, [string]$Directory,
    [string]$Launcher, [string]$Node, [string]$Project) {
    $lock = $null
    try {
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        if ($sid -notmatch '^S-1-5-21(?:-\d+){4}$' -and $sid -notmatch '^S-1-12-1(?:-\d+){4}$') {
            throw 'A supported Windows user identity is required.'
        }
        if ($Config.instanceId -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid instance identity.' }
        $name = "CodexBridge-$sid-$($Config.instanceId)"
        if ($Action -ne 'status') {
            New-Item -ItemType Directory -Path $Directory -Force | Out-Null
            $lock = Open-LifecycleLock (Join-Path $Directory 'autostart.lock')
            if (!$lock) {
                Write-Host 'Auto-start: a registration change is in progress.'
                return 1
            }
        }
        $scheduler = New-Object -ComObject 'Schedule.Service'
        $scheduler.Connect()
        $folder = $scheduler.GetFolder('\')
        $task = Get-BridgeAutostartTask $folder $name
        if (!$task -and $Action -ne 'enable') {
            Write-Host 'Auto-start: not enabled for this instance.'
            return 0
        }
        $definition = New-BridgeAutostartDefinition $scheduler $name $sid $Config $Launcher $Node $Project
        if ($task -and !(Test-BridgeAutostartDefinition $task $definition)) {
            Write-Host "Auto-start: task definition or identity differs ($name). No task was changed."
            return 1
        }
        if ($Action -eq 'disable') {
            $folder.DeleteTask($name, 0)
            Write-Host 'Auto-start: disabled. The running instance was left alone.'
            return 0
        }
        if ($Action -eq 'enable') {
            $credential = Get-Item -LiteralPath (Join-Path $Directory 'tunnel.local.json') -ErrorAction SilentlyContinue
            if (!$credential -or $credential.PSIsContainer -or !$credential.Length -or
                ($credential.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                Write-Host 'Auto-start requires saved Tunnel credentials. Run configure in a local terminal first.'
                return 1
            }
            try {
                $saved = Get-TunnelCredentials -Directory $Directory -SavedOnly
                $saved.credential.Password.Dispose()
            } catch {
                Write-Host 'Auto-start requires saved Tunnel credentials that can be loaded. Run configure in a local terminal first.'
                return 1
            }
        }
        if (!$task) {
            # TASK_CREATE rejects a competing registration instead of overwriting it.
            $task = $folder.RegisterTaskDefinition($name, $definition, 2, $sid, $null, 3, $null)
            if (!(Test-BridgeAutostartDefinition $task $definition)) {
                Write-Host "Auto-start: the registered task could not be verified ($name)."
                return 1
            }
        }
        Write-Host "Auto-start: enabled at Windows sign-in ($name)."
        return 0
    } catch {
        Write-Host 'Auto-start: task state unknown or operation failed. Check Task Scheduler access and the selected configuration.'
        return 1
    } finally { if ($lock) { $lock.Dispose() } }
}
