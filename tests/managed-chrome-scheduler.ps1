$ErrorActionPreference='Stop'
$issues=$null
$ast=[Management.Automation.Language.Parser]::ParseFile($args[0],[ref]$null,[ref]$issues)
if($issues.Count){throw 'PowerShell parser failed'}
$observer=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Observe-Task'},$true)
$gate=$ast.Find({param($n) $n -is [Management.Automation.Language.IfStatementAst] -and
  $n.Clauses[0].Item1.Extent.Text -ceq '$Operation -eq ''demand'''},$true)
function Refuse($code){throw "managed-$code"}
. ([scriptblock]::Create($observer.Extent.Text))
$body=$gate.Clauses[0].Item2.Extent.Text
$demand=[scriptblock]::Create($body.Substring(1,$body.Length-2))
$rows=foreach($state in 0..4){
  foreach($instanceState in @($null,2,4)){
    $instance=[pscustomobject]@{Count=[int]($null -ne $instanceState);InstanceState=$instanceState}
    $instance|Add-Member ScriptMethod Item {param($i) if($i -ne 1){throw 'index'};[pscustomobject]@{State=$this.InstanceState}}
    $task=[pscustomobject]@{Enabled=$true;State=$state;Running=$instance;Runs=0}
    $task|Add-Member ScriptMethod GetInstances { $this.Running }
    $task|Add-Member ScriptMethod Run { $this.Runs++ }
    $seen=@{state='idle'}
    try{$observed=Observe-Task $task; & $demand}
    catch{$observed=$_.Exception.Message}
    $expect=switch($state){
      0 {'managed-task-state-unknown'}
      1 {'managed-task-disabled'}
      3 {if($null -eq $instanceState){'ready'}else{'starting'}}
      4 {if($instanceState -eq 4){'running'}else{'starting'}}
      default {'starting'}
    }
    if($observed -cne $expect -or $task.Runs -ne [int]($expect -eq 'ready')){throw "Bad transition $state / $instanceState"}
    [pscustomobject]@{state=$state;instance=$instanceState;observation=$observed;runs=$task.Runs}
  }
}
$task=[pscustomobject]@{Enabled=$false;State=3}
try{[void](Observe-Task $task);throw 'disabled unexpectedly accepted'}catch{if($_.Exception.Message -ne 'managed-task-disabled'){throw}}
$rows|ConvertTo-Json -Compress
