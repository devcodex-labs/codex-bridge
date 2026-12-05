#Requires -Version 7.2
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or ![Environment]::UserInteractive) { exit 1 }

[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json -AsHashtable
if ($request.nonce -cnotmatch '^[0-9a-f]{32}$' -or $request.details -isnot [string] -or
    $request.details.Length -gt 65536 -or $request.expiresAt -isnot [long]) { exit 1 }
$now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
if ($request.expiresAt -le $now -or $request.expiresAt -gt $now + 20000) { exit 1 }

Add-Type -AssemblyName System.Windows.Forms
$form = [Windows.Forms.Form]::new()
$timer = [Windows.Forms.Timer]::new()
try {
    $form.Text = 'Codex Bridge | Local approval ' + $request.nonce.Substring(0, 8)
    $form.Width = 690
    $form.Height = 480
    $form.StartPosition = 'CenterScreen'
    $form.Tag = $false
    $details = [Windows.Forms.TextBox]::new()
    $details.Multiline = $true
    $details.ReadOnly = $true
    $details.ScrollBars = 'Both'
    $details.Text = $request.details
    $details.Dock = 'Fill'

    $buttons = [Windows.Forms.FlowLayoutPanel]::new()
    $buttons.Dock = 'Bottom'
    $buttons.Height = 64
    $challenge = 'approve ' + $request.nonce.Substring(0, 8)
    $label = [Windows.Forms.Label]::new()
    $label.Text = 'To allow this action, type: ' + $challenge
    $label.AutoSize = $true
    $entry = [Windows.Forms.TextBox]::new()
    $entry.Width = 135
    $entry.MaxLength = $challenge.Length
    $approve = [Windows.Forms.Button]::new()
    $approve.Text = 'Allow'
    $approve.Enabled = $false
    $entry.Add_TextChanged({ $approve.Enabled = $entry.Text -ceq $challenge })
    $approve.Add_Click({
        if ($entry.Text -ceq $challenge -and [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $request.expiresAt) {
            $form.Tag = $true
            $form.Close()
        }
    })
    $cancel = [Windows.Forms.Button]::new()
    $cancel.Text = 'Cancel'
    $cancel.Add_Click({ $form.Close() })
    $form.CancelButton = $cancel
    $buttons.Controls.AddRange(@($label, $entry, $approve, $cancel))
    $form.Controls.Add($details)
    $form.Controls.Add($buttons)
    $timer.Interval = 100
    $timer.Add_Tick({
        if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $request.expiresAt) { $form.Close() }
    })
    if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $request.expiresAt) { exit 1 }
    $timer.Start()
    [Windows.Forms.Application]::Run($form)
    if ($form.Tag -eq $true -and [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $request.expiresAt) {
        [Console]::Out.Write($request.nonce)
        exit 0
    }
    exit 1
} finally {
    $timer.Dispose()
    $form.Dispose()
}
