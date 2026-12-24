# Tests use a temporary profile, fixtures and in-memory COM definitions.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
function Assert-Boot($Test) { if (!$Test) { throw "Boot assertion failed at $($MyInvocation.ScriptLineNumber)" } }
$root = Join-Path ([IO.Path]::GetTempPath()) ('boot-' + [guid]::NewGuid())
$source = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'RemoteBoot.ps1') -Raw
$literal = "[Environment]::GetFolderPath('LocalApplicationData')"
Assert-Boot ($source.Contains($literal))
$isolated = $source.Replace($literal, '$root')
Assert-Boot (!$isolated.Contains('GetFolderPath'))
# Tests never need or use real administrator rights.
$role = '$admin = ([Security.Principal.WindowsPrincipal]$owner).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)'
Assert-Boot ($isolated.Contains($role))
$isolated = $isolated.Replace($role, '$admin = $fakeAdmin')
$fakeAdmin = $true
$registered = @{}
$denyDelete = $false
# The real service must report a missing task the way the script expects.
$create = "New-Object -ComObject 'Schedule.Service'"
Assert-Boot ($isolated.Contains($create))
$lookup = [regex]::Match($source, '(?ms)^function Get-BootTask.+?^\}').Value
$missing = & ([scriptblock]::Create("$lookup; Get-BootTask 'swarmterm-test-$([guid]::NewGuid())'"))
Assert-Boot ($null -eq $missing)
$isolated = $isolated.Replace($create, '$scheduler')
$queryError = 0
$scheduler = [pscustomobject]@{}
$scheduler | Add-Member ScriptMethod Connect { }
$scheduler | Add-Member ScriptMethod GetFolder { $this }
$scheduler | Add-Member ScriptMethod GetTask {
    param($name)
    if ($queryError) { throw [Runtime.InteropServices.COMException]::new('fixture', $queryError) }
    if (!$registered.ContainsKey($name)) { throw [Runtime.InteropServices.COMException]::new('missing', 0x80070002) }
    $file = $registered[$name][[array]::IndexOf($registered[$name], '/XML') + 1]
    [pscustomobject]@{ Xml = [IO.File]::ReadAllText($file) }
}
# A function named like the program is found before the program.
function schtasks.exe {
    $name = $args[[array]::IndexOf($args, '/TN') + 1]
    $global:LASTEXITCODE = 0
    switch ($args[0]) {
        '/Create' { $registered[$name] = $args }
        '/Delete' { if ($denyDelete) { $global:LASTEXITCODE = 1 } else { $registered.Remove($name) } }
        default { throw "Unexpected schtasks $args" }
    }
}
function Assert-Refused([scriptblock]$Test) {
    $refused = $false
    try { $null = & $Test } catch { $refused = $true }
    if (!$refused) { throw "Expected a refusal at $($MyInvocation.ScriptLineNumber)" }
}
$run = [scriptblock]::Create($isolated)
$install = Join-Path $root 'App & Host'
$profilePath = Join-Path $root 'com.apooooh.swarmterm.gn'
$out = Join-Path $root 'xml'
$config = Join-Path $profilePath 'remote-boot.json'
$pair = Join-Path $profilePath 'remote-control.bin'
try {
    $null = New-Item -ItemType Directory -Path $install,$profilePath
    foreach ($n in 'swarmterm.exe','swarmterm-host.exe','swarmterm-boot.mjs','codex.exe','claude.exe') {
        Set-Content -LiteralPath (Join-Path $install $n) -Value 'fixture'
    }
    # Never started. Only its version is read.
    Copy-Item -LiteralPath (& node.exe -p process.execPath) -Destination (Join-Path $install 'node.exe')
    $params = @{InstallDirectory=$install; OutputDirectory=$out; Node=(Join-Path $install 'node.exe'); Codex=(Join-Path $install 'codex.exe')}
    $null = & $run @params
    Assert-Boot (!(Test-Path $out) -and !(Test-Path $config))
    $blocked = $false
    try { & $run @params -Mode Stage } catch { $blocked = $true }
    Assert-Boot ($blocked -and !(Test-Path $out))
    Set-Content -LiteralPath $pair -Value 'private-fixture'
    # No version, and one that is too old.
    foreach ($source in (Join-Path $install 'codex.exe'), "$env:SystemRoot\System32\where.exe") {
        $old = New-Item -ItemType Directory -Path (Join-Path $root ([guid]::NewGuid()))
        Copy-Item -LiteralPath $source -Destination (Join-Path $old.FullName 'node.exe')
        $wrong = $params.Clone()
        $wrong.Node = Join-Path $old.FullName 'node.exe'
        Assert-Refused { & $run @wrong -Mode Stage }
        Assert-Boot (!(Test-Path $out) -and !(Test-Path $config))
    }
    & $run @params -Mode Stage -WhatIf
    Assert-Boot (!(Test-Path $config))
    & $run @params -Mode Stage
    $parsed = Get-Content $config -Raw | ConvertFrom-Json
    Assert-Boot ($parsed.node -eq $params.Node -and $parsed.codex -eq $params.Codex)
    Assert-Boot ([IO.File]::ReadAllBytes($config)[0] -eq 123)
    $svc = New-Object -ComObject 'Schedule.Service'
    $svc.Connect()
    foreach ($type in 'Boot','Desktop') {
        $raw = Get-Content (Join-Path $out "Swarmterm-$type.xml") -Raw
        Assert-Boot (!$raw.Contains('private-fixture'))
        $task = $svc.NewTask(0)
        $task.XmlText = $raw
        Assert-Boot ($task.Principal.RunLevel -eq 0 -and $task.Settings.MultipleInstances -eq 2)
        Assert-Boot ($task.Settings.ExecutionTimeLimit -eq 'PT0S' -and $task.Settings.Priority -eq 5)
        Assert-Boot ($task.Actions.Item(1).Path -eq (Join-Path $install 'swarmterm.exe'))
        if ($type -eq 'Boot') {
            Assert-Boot ($task.Principal.LogonType -eq 1 -and $task.Triggers.Item(1).Type -eq 8)
            Assert-Boot ($task.Actions.Item(1).Arguments -eq '--remote-boot')
            Assert-Boot ($task.Settings.RestartCount -eq 3)
        } else {
            Assert-Boot ($task.Principal.LogonType -eq 3 -and $task.Triggers.Item(1).Type -eq 9)
            Assert-Boot (!$task.Actions.Item(1).Arguments)
        }
    }
    $fakeAdmin = $false
    Assert-Refused { & $run -Mode Install -OutputDirectory $out }
    $fakeAdmin = $true
    Assert-Refused { & $run -Mode Install }
    $null = & $run -Mode Install -OutputDirectory $out -WhatIf
    Assert-Boot ($registered.Count -eq 0)
    $foreign = Join-Path $root 'foreign'
    $null = New-Item -ItemType Directory -Path $foreign
    foreach ($type in 'Boot','Desktop') {
        $xml = [IO.File]::ReadAllText((Join-Path $out "Swarmterm-$type.xml")) -replace '<UserId>[^<]+', '<UserId>S-1-5-21-1'
        [IO.File]::WriteAllText((Join-Path $foreign "Swarmterm-$type.xml"), $xml)
    }
    Assert-Refused { & $run -Mode Install -OutputDirectory $foreign }
    Assert-Boot ($registered.Count -eq 0)
    $null = & $run -Mode Install -OutputDirectory $out
    # Only the boot task has a password, and Windows asks for it.
    $boot = $registered['Swarmterm GN Boot'] -join ' '
    Assert-Boot ($registered.Count -eq 2 -and $boot.EndsWith('/RP *') -and $boot.Contains('Swarmterm-Boot.xml'))
    Assert-Boot (($registered['Swarmterm GN Desktop'] -join ' ') -notmatch '/R[UP]')
    Assert-Refused { & $run -Mode Install -OutputDirectory $out }

    $blocked = $false
    try { & $run -Mode Disable } catch { $blocked = $true }
    Assert-Boot ($blocked -and (Test-Path $config))
    Set-Content -LiteralPath (Join-Path $profilePath 'remote-boot.bin') -Value 'snapshot'
    Set-Content -LiteralPath (Join-Path $profilePath 'remote-boot.pending') -Value 'guard'
    Set-Content -LiteralPath (Join-Path $profilePath 'remote-boot.tmp') -Value 'partial'
    # A worker that does not end in time keeps everything as it is.
    $running = Join-Path $profilePath 'remote-boot.running'
    $stop = Join-Path $profilePath 'remote-boot.stop'
    $held = [IO.File]::Open($running, 'Create', 'Write', 'None')
    try { Assert-Refused { & $run -Mode Disable -ConfirmDisable -StopTimeoutSec 1 } } finally { $held.Dispose() }
    Assert-Boot ((Test-Path $config) -and $registered.Count -eq 2 -and !(Test-Path $stop))
    # One that ends on request is waited for.
    $worker = Start-Job -ArgumentList $running,$stop {
        param($running, $stop)
        $file = [IO.File]::Open($running, 'Create', 'Write', 'None')
        'ready'
        while (![IO.File]::Exists($stop)) { Start-Sleep -Milliseconds 50 }
        $file.Dispose()
        'stopped'
    }
    while (!($worker.ChildJobs[0].Output -contains 'ready')) {
        if ($worker.State -ne 'NotStarted' -and $worker.State -ne 'Running') { throw 'Fixture worker failed' }
        Start-Sleep -Milliseconds 50
    }
    # An unanswered question, another user's task or a missing right is no "none".
    $queryError = 0x80070005
    Assert-Refused { & $run -Mode Disable -ConfirmDisable }
    Assert-Refused { & $run -Mode Install -OutputDirectory $out }
    $queryError = 0
    $fakeAdmin = $false
    Assert-Refused { & $run -Mode Disable -ConfirmDisable }
    $fakeAdmin = $true
    $own = $registered['Swarmterm GN Boot']
    $registered['Swarmterm GN Boot'] = @('/XML', (Join-Path $foreign 'Swarmterm-Boot.xml'))
    Assert-Refused { & $run -Mode Disable -ConfirmDisable }
    $registered['Swarmterm GN Boot'] = $own
    Assert-Boot ((Test-Path $config) -and $registered.Count -eq 2 -and $worker.State -eq 'Running')
    $denyDelete = $true
    Assert-Refused { & $run -Mode Disable -ConfirmDisable -StopTimeoutSec 20 }
    Assert-Boot ((Receive-Job $worker -Wait) -contains 'stopped')
    Remove-Job $worker
    Assert-Boot (!(Test-Path $config) -and $registered.Count -eq 2 -and !(Test-Path $running) -and !(Test-Path $stop))
    $denyDelete = $false
    $null = & $run -Mode Disable -ConfirmDisable
    Assert-Boot ($registered.Count -eq 0)
    Assert-Boot (!(Test-Path (Join-Path $profilePath 'remote-boot.pending')) -and !(Test-Path (Join-Path $profilePath 'remote-boot.tmp')))
    Assert-Boot (!(Test-Path $config) -and (Test-Path $pair) -and !(Test-Path (Join-Path $profilePath 'remote-boot.bin')))
    'PASS isolated Remote Boot config and in-memory Task Scheduler XML.'
} finally {
    if ((Split-Path $root -Leaf) -match '^boot-[a-f0-9-]{36}$' -and
        (Split-Path $root -Parent) -eq [IO.Path]::GetTempPath().TrimEnd('\')) {
        Remove-Item -LiteralPath $root -Force -Recurse
    }
}
