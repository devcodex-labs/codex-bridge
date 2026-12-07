param([Parameter(Mandatory)][string]$Descriptor)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/windows-job.ps1"

try {
    $inputRecord = [IO.File]::ReadAllText($Descriptor) | ConvertFrom-Json
    if ($inputRecord.runId -cnotmatch '^[0-9a-f-]{36}$' -or
        $inputRecord.instanceId -cnotmatch '^[0-9a-f]{64}$' -or
        ![IO.Path]::IsPathFullyQualified($inputRecord.node) -or
        ![IO.Path]::IsPathFullyQualified($inputRecord.entry)) { throw 'Invalid worker request' }
    Enter-BridgeJob
    $start = [Diagnostics.ProcessStartInfo]::new($inputRecord.node)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.Environment.Clear()
    foreach ($property in $inputRecord.environment.PSObject.Properties) {
        $start.Environment[$property.Name] = [string]$property.Value
    }
    foreach ($argument in @($inputRecord.entry, $Descriptor)) { $start.ArgumentList.Add($argument) }
    $child = [Diagnostics.Process]::Start($start)
    if (![BridgeProcessJob]::Contains($child.Id)) { throw 'Supervisor is outside its Job' }
    $child.WaitForExit()
    exit $child.ExitCode
} catch {
    exit 1
}
