param([Parameter(Mandatory)][string]$Helper)
$ErrorActionPreference = 'Stop'

# Load the production task code without invoking the command dispatcher or COM.
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($Helper, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'Invalid production helper syntax' }
foreach ($item in $ast.EndBlock.Statements) {
    if ($item -is [Management.Automation.Language.FunctionDefinitionAst] -and
        $item.Name -in 'Test-TaskAccount','Schedule-Task') {
        . ([scriptblock]::Create($item.Extent.Text))
    }
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
$otherSid = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-546')
$machine = [Environment]::MachineName

function Resolve-TaskAccountSid([Security.Principal.NTAccount]$Account) {
    switch ($Account.Value) {
        'bridge-fixture-local' { return $sid }
        "$machine\bridge-fixture-local" { return $sid }
        'bridge-fixture-ambiguous' { return $sid }
        "$machine\bridge-fixture-ambiguous" { return $otherSid }
        'FIXTURE\bridge-fixture-local' { return $otherSid }
        'FIXTURE\unmapped' { throw 'Fixture lookup failed' }
        default { return $Account.Translate([Security.Principal.SecurityIdentifier]) }
    }
}

function New-EntryCollection {
    $list = [pscustomobject]@{ Count = 0; Value = $null }
    $list | Add-Member ScriptMethod Item { param($Index); if ($Index -ne 1) { throw 'Unexpected index' }; $this.Value }
    $list | Add-Member ScriptMethod Create {
        param($Type)
        $this.Count = 1
        $this.Value = [pscustomobject]@{ Type = $Type; UserId = ''; Enabled = $false; Path = ''; Arguments = ''; WorkingDirectory = '' }
        $this.Value
    }
    $list
}

$folder = [pscustomobject]@{ Task = $null; Created = 0; Deleted = 0; Sid = $sid.Value }
$folder | Add-Member ScriptMethod GetTask { param($Name); $this.Task }
$folder | Add-Member ScriptMethod RegisterTaskDefinition {
    param($Name, $Definition, $Flags, $User, $Password, $Logon)
    if ($this.Task -or $Flags -ne 2 -or $User -cne $this.Sid -or $null -ne $Password -or $Logon -ne 3) {
        throw 'Unexpected registration scope or flags'
    }
    $this.Created++
    $this.Task = [pscustomobject]@{ Definition = $Definition; Enabled = $true }
    $this.Task
}
$folder | Add-Member ScriptMethod DeleteTask { param($Name, $Flags); $this.Deleted++; $this.Task = $null }
$scheduler = [pscustomobject]@{ Folder = $folder }
$scheduler | Add-Member ScriptMethod Connect { }
$scheduler | Add-Member ScriptMethod GetFolder { param($Path); if ($Path -cne '\') { throw 'Unexpected task folder' }; $this.Folder }
$scheduler | Add-Member ScriptMethod NewTask {
    param($Flags)
    [pscustomobject]@{
        RegistrationInfo = @{ Description = '' }; Principal = @{ UserId = ''; LogonType = 0; RunLevel = 0 }; Settings = @{}
        Triggers = New-EntryCollection; Actions = New-EntryCollection
    }
}

function New-Object([string]$ComObject) {
    if ($ComObject -cne 'Schedule.Service') { throw 'Unexpected fixture service' }
    $scheduler
}

$inputRecord = @{ name = 'CodexBridge-isolated-fixture'; action = 'enable'; definition = @{
    node = 'C:\fixture\node.exe'; cwd = 'C:\fixture\launcher'; arguments = '"fixture.mjs" "--autostart-windows" "fixture.json"'
} }
function Task-Action([string]$Action) {
    $inputRecord.action = $Action
    Schedule-Task $inputRecord
}
function Expect([string]$Actual, [string]$Expected, [string]$Check) {
    if ($Actual -cne $Expected) { throw "Unexpected result for $Check ($Actual)" }
}

Expect (Task-Action 'enable') 'enabled' 'ordinary creation'
$definition = $folder.Task.Definition
$trigger = $definition.Triggers.Item(1)
$action = $definition.Actions.Item(1)
Expect (Task-Action 'status') 'enabled' 'direct SIDs'
$definition.Principal.UserId = $identity.Name
Expect (Task-Action 'status') 'enabled' 'native qualified account lookup'
$definition.Principal.UserId = 'bridge-fixture-local'
$trigger.UserId = 'bridge-fixture-local'
if ($definition.Principal.UserId -ieq $identity.Name -or $definition.Principal.UserId -ieq $sid.Value) {
    throw 'Fixture does not reproduce the old short-name mismatch'
}
$enabled = Task-Action 'status'
Expect $enabled 'enabled' 'short names on both identities'
$folder.Task.Enabled = $false
Expect (Task-Action 'enable') 'enabled' 'enable existing short-name registration'

foreach ($wrong in $otherSid.Value,'FIXTURE\bridge-fixture-local','FIXTURE\unmapped','bridge-fixture-ambiguous','') {
    foreach ($part in $definition.Principal,$trigger) {
        $part.UserId = $wrong
        $mismatch = Task-Action 'status'
        Expect $mismatch 'mismatch' 'unverified principal or trigger'
        Expect (Task-Action 'disable') 'mismatch' 'refuse deletion with unverified account'
        Expect (Task-Action 'enable') 'mismatch' 'refuse enabling foreign account'
        $part.UserId = 'bridge-fixture-local'
    }
}
foreach ($change in @(@($action,'Path','C:\other.exe'),@($action,'Arguments','"other"'),@($action,'WorkingDirectory','C:\other'),
    @($action,'Type',1),@($trigger,'Type',1),@($trigger,'Enabled',$false),@($definition.Principal,'LogonType',2),
    @($definition.Principal,'RunLevel',1),@($definition.Actions,'Count',2),@($definition.Triggers,'Count',2))) {
    $object,$property,$wrong = $change
    $original = $object.$property
    $object.$property = $wrong
    Expect (Task-Action 'disable') 'mismatch' "refuse altered $property"
    $object.$property = $original
}

Expect (Task-Action 'disable') 'disabled' 'disable short-name registration'
$disabled = Task-Action 'status'
Expect $disabled 'disabled' 'status after deletion'
if ($folder.Created -ne 1 -or $folder.Deleted -ne 1) { throw 'Unexpected task writes' }
if ($identity.Name.StartsWith($machine + '\', [StringComparison]::OrdinalIgnoreCase)) {
    $short = $identity.Name.Substring($machine.Length + 1)
    if (!(Test-TaskAccount $short $sid)) { throw 'Native local account lookup failed' }
}
[Console]::Out.WriteLine((ConvertTo-Json -InputObject @{ enabled = $enabled; disabled = $disabled; mismatch = $mismatch } -Compress))
