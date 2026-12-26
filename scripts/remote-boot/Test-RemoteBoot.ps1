# A temporary profile and registry key, and fakes for everything the script asks of Windows.
param([switch]$SimulatedOnly)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
function Assert-Boot($Test) { if (!$Test) { throw "Boot assertion failed at $($MyInvocation.ScriptLineNumber)" } }
function Assert-Refused([string]$Why, [scriptblock]$Test) {
    $message = ''
    try { $null = & $Test } catch { $message = $_.Exception.Message }
    if (!$message -or $message -notmatch $Why) { throw "Expected '$Why' at $($MyInvocation.ScriptLineNumber), got '$message'" }
}
$id = [guid]::NewGuid()
$root = Join-Path ([IO.Path]::GetTempPath()) "boot-$id"
$testKey = "HKCU:\Software\SwarmtermBootTest-$id"
$source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'RemoteBoot.ps1'))
$part = [regex]::Match($source, '(?ms)^# -+ Windows, replaced in the tests\r?\n(.+?)^# -+ end of Windows')
Assert-Boot $part.Success
$isolated = $source.Remove($part.Index, $part.Length)
foreach ($pair in @(
        @("[Environment]::GetFolderPath('LocalApplicationData')", '$root'),
        @("'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'", '$testKey'),
        @('[Environment]::UserInteractive', '$fake.Interactive'),
        # Set by the rehearsal's own task.
        @('$PSCommandPath', 'C:\x\RemoteBoot.ps1'),
        @('($Minutes * 60)', '1'))) {
    Assert-Boot ($isolated.Contains($pair[0]))
    $isolated = $isolated.Replace($pair[0], $pair[1])
}
Assert-Boot ($isolated -notmatch 'GetFolderPath|CurrentVersion\\Run|Start-Process|ScheduledTask|Get-CimInstance|Get-Service')
$run = [scriptblock]::Create($isolated)

# The real ones that need no rights: a task is planned and removed again, and no app runs from an unknown path.
$real = [scriptblock]::Create($part.Groups[1].Value + @'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$name = "SwarmtermBootTest-$id"
try {
    Register-Once $name ([DateTime]::Now.AddHours(3)) "$env:SystemRoot\System32\where.exe" 'cmd'
    $task = Get-ScheduledTask -TaskName $name
    Assert-Boot ("$($task.Principal.RunLevel) $($task.Principal.LogonType)" -eq 'Limited Interactive')
    Assert-Boot ($task.Settings.DeleteExpiredTaskAfter -eq 'PT1M')
} finally { Remove-Once $name }
Assert-Boot (!(Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue))
Assert-Boot (@(Get-MainApp 'C:\none\swarmterm.exe').Count -eq 0)
$serviceName = $name
Assert-Boot (!(Get-BootService))
$null = Get-AccountSource
'@)

$install = Join-Path $root 'App & Host'
$data = Join-Path $root 'com.apooooh.swarmterm.gn'
$config = Join-Path $data 'remote-boot.json'
$copy = Join-Path $data 'remote-boot.bin'
$check = Join-Path $data 'remote-boot.check'
$fake = @{ StartupBlocked = $false; Held = @(); Interactive = $true; Account = 'Local'; Service = $null; Elevated = @(); Code = 0; Refuse = $false
    Apps = @(1); AppStarts = 0; Copy = $true; Tasks = @{}; Report = $null; Order = @() }

function New-FakeService {
    $service = [pscustomobject]@{ Status = 'Running'; StartType = 'Automatic' }
    $service | Add-Member ScriptMethod Start { $this.Status = 'Running' }
    $service | Add-Member ScriptMethod WaitForStatus { }
    $service | Add-Member ScriptMethod ExecuteCommand {
        Assert-Boot ($args[0] -eq 200)
        if ($fake.Report) { [IO.File]::WriteAllText($check, $fake.Report) }
    }
    $service
}
function Get-BootService { $fake.Service }
function Get-BootRegistration {
    if ($fake.Service) { [pscustomobject]@{ Owner = $sid; App = $exe } }
}
function Test-StartupAllowed { !$fake.StartupBlocked }
function Get-AccountSource { $fake.Account }
function Get-MainApp([string]$Exe) { $fake.Apps }
function Start-MainApp([string]$Exe) { $fake.AppStarts++; $fake.Apps = @(2) }
function Stop-Process { $fake.Apps = @() ; if ($fake.Online) { Start-Sleep -Milliseconds 30; Set-Content (Join-Path $data 'remote-boot.status') $fake.Online } }
function Register-Once([string]$Name, [datetime]$At, [string]$Program, [string]$Arguments) { $fake.Order += $Name; $fake.Tasks[$Name] = "$Program $Arguments" }
function Remove-Once([string]$Name) { $fake.Tasks.Remove($Name) }
function Invoke-Elevated([string]$Program, [string]$Arguments) {
    $swapped = try { [IO.File]::WriteAllText($Program, 'other'); $true } catch { $false }
    Assert-Boot (!$swapped)
    if ($fake.Refuse) { throw 'The operation was canceled by the user.' }
    $fake.Elevated += "$([IO.Path]::GetFileName($Program)) $Arguments"
    # The app must be held back while an existing service file is replaced, and never on a first set-up.
    if ($Arguments -like 'install *') { $fake.Held += [string](Test-Path (Join-Path $data 'remote-boot.hold')) }
    if ($fake.Code) { return $fake.Code }
    if ($Arguments -like 'install *') {
        $fake.Service = New-FakeService
        # The app notices the set-up file. Here it is quicker than the script.
        if ($fake.Copy) { [IO.File]::WriteAllText($copy, 'sealed') }
    } else { $fake.Service = $null }
    0
}
function Get-Report([string[]]$Problems = @(), [string[]]$Warnings = @()) {
    [ordered]@{ at = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds(); version = '1.2.3'; sessions = 2; left_out = 1; problems = $Problems; warnings = $Warnings } | ConvertTo-Json -Compress
}
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
try {
    if (!$SimulatedOnly) { & $real }
    $null = New-Item -ItemType Directory -Path $install, $data
    foreach ($n in 'swarmterm-host.exe','swarmterm-boot.mjs','swarmterm-boot-service.exe','codex.exe','claude.exe') {
        Set-Content -LiteralPath (Join-Path $install $n) -Value 'fixture'
    }
    $exe = Join-Path $install 'swarmterm.exe'
    Set-Content -LiteralPath $exe -Value 'an older app'
    # Never started. Only its version is read.
    Copy-Item -LiteralPath (& node.exe -p process.execPath) -Destination (Join-Path $install 'node.exe')
    $params = @{ InstallDirectory = $install; Node = (Join-Path $install 'node.exe'); Codex = (Join-Path $install 'codex.exe'); Claude = (Join-Path $install 'claude.exe')
        CopyTimeoutSec = 1; CheckTimeoutSec = 1; StopTimeoutSec = 1 }
    $set = @{ Mode = 'Install' }
    function Assert-Untouched { Assert-Boot (!(Test-Path $config) -and !(Test-Path $testKey) -and !$fake.Elevated.Count) }

    # Looking changes nothing.
    $null = & $run @params
    Assert-Boot ((& $run @params -Mode Status) -contains 'Service: not installed')
    $off = & $run @params -Mode Status -FromSettings
    Assert-Boot (!$off.installed -and !$off.enabled -and !$off.running -and $null -eq $off.ready)
    Assert-Untouched

    # Everything that would fail only after a restart is refused before.
    Assert-Refused 'too old' { & $run @params @set }
    Add-Content -LiteralPath $exe -Value 'swarmterm-remote-boot-contract:1;'
    Assert-Refused 'Pair a phone' { & $run @params @set }
    Set-Content -LiteralPath (Join-Path $data 'remote-control.bin') -Value 'pairing'
    foreach ($bad in (Join-Path $install 'codex.exe'), "$env:SystemRoot\System32\where.exe") {
        $old = New-Item -ItemType Directory -Path (Join-Path $root ([guid]::NewGuid()))
        Copy-Item -LiteralPath $bad -Destination (Join-Path $old.FullName 'node.exe')
        $wrong = $params.Clone()
        $wrong.Node = Join-Path $old.FullName 'node.exe'
        Assert-Refused 'Node 24' { & $run @wrong @set }
    }
    $wrong = $params.Clone(); $wrong.Codex = Join-Path $install 'codex.cmd'
    Assert-Refused 'codex.exe' { & $run @wrong @set }
    foreach ($account in 'MicrosoftAccount', 'AzureAD', $null) {
        $fake.Account = $account
        Assert-Refused 'Only a local account' { & $run @params @set }
    }
    $fake.Account = 'Local'
    $fake.Apps = @()
    Assert-Refused 'Start Swarmterm' { & $run @params @set }
    $fake.Apps = @(1)
    $fake.Interactive = $false
    foreach ($mode in 'Install', 'Rehearse', 'Disable') { Assert-Refused 'Open a new pane' { & $run @params -Mode $mode } }
    $fake.Interactive = $true
    $null = & $run @params @set -WhatIf
    Assert-Untouched

    # Refused rights and a failed step leave nothing.
    $fake.Refuse = $true
    Assert-Refused 'did not grant' { & $run @params @set }
    $fake.Refuse = $false
    Assert-Untouched
    $fake.Code = 1053
    Assert-Refused '1053' { & $run @params @set }
    $fake.Code = 0; $fake.Elevated = @()
    Assert-Untouched

    # An app that writes no copy: a first set-up is taken back completely.
    $fake.Copy = $false
    Assert-Refused 'did not save the copy' { & $run @params @set }
    Assert-Boot (($fake.Elevated -join '|') -eq "swarmterm-boot-service.exe install $sid `"$exe`"|swarmterm-boot-service.exe remove $sid")
    Assert-Boot (!(Test-Path (Join-Path $data 'remote-boot.hold')))
    Assert-Boot (!(Test-Path $config) -and !(Get-Item $testKey).GetValue('Swarmterm GN') -and !$fake.Service)
    $fake.Copy = $true; $fake.Elevated = @()

    # Findings of the check are shown, and the set-up stays so that they can be repaired.
    $fake.Report = Get-Report 'login' 'cli:codex'
    Assert-Refused 'not ready' { & $run @params @set }
    Assert-Boot ($fake.Service -and (Test-Path $config))
    $fake.Report = Get-Report
    $said = & $run @params @set
    Assert-Boot ($said -contains 'Ready.')
    $parsed = Get-Content $config -Raw | ConvertFrom-Json
    Assert-Boot ($parsed.node -eq $params.Node -and $parsed.codex -eq $params.Codex -and $parsed.claude -eq $params.Claude)
    Assert-Boot ([IO.File]::ReadAllBytes($config)[0] -eq 123)
    Assert-Boot ((Get-Item $testKey).GetValue('Swarmterm GN') -eq "`"$exe`"")

    # Settings must not fall back to a supplied Node or PATH.
    Assert-Refused 'node.exe' { & $run @params @set -FromSettings }
    $runtime = New-Item -ItemType Directory -Path (Join-Path $install 'boot-runtime')
    $bundled = Join-Path $runtime.FullName 'node.exe'
    Copy-Item -LiteralPath $params.Node -Destination $bundled
    $null = & $run @params @set -FromSettings
    Assert-Boot ((Get-Content $config -Raw | ConvertFrom-Json).node -eq $bundled)
    $cliParams = $params.Clone()
    $cliParams.Remove('Node')
    $null = & $run @cliParams @set
    Assert-Boot ((Get-Content $config -Raw | ConvertFrom-Json).node -eq $bundled)
    $state = & $run @params -Mode Status -FromSettings
    Assert-Boot ($state.installed -and $state.enabled -and $state.running -and $state.ready)
    Set-Content -LiteralPath $check -Value (Get-Report 'private-detail')
    $badCheck = & $run @params -Mode Status -FromSettings
    Assert-Boot ($badCheck.ready -eq $false -and $badCheck.message -notmatch 'private-detail')
    $null = & $run @params -Mode Check -FromSettings
    Assert-Boot ((& $run @params -Mode Status -FromSettings).ready)
    $savedConfig = [IO.File]::ReadAllText($config)
    [IO.File]::WriteAllText($config, 'broken')
    Assert-Boot (!(& $run @params -Mode Status -FromSettings).enabled)
    [IO.File]::WriteAllText($config, $savedConfig)
    $fake.StartupBlocked = $true
    Assert-Boot (!(& $run @params -Mode Status -FromSettings).enabled)
    $fake.StartupBlocked = $false
    Remove-ItemProperty -LiteralPath $testKey -Name 'Swarmterm GN'
    $partial = & $run @params -Mode Status -FromSettings
    Assert-Boot ($partial.installed -and !$partial.enabled -and $partial.ready -eq $false)
    Set-ItemProperty -LiteralPath $testKey -Name 'Swarmterm GN' -Value "`"$exe`""
    $fake.Service.Status = 'Stopped'
    $stopped = & $run @params -Mode Status -FromSettings
    Assert-Boot ($stopped.enabled -and !$stopped.running -and !$stopped.ready)
    Assert-Boot ($fake.Service.Status -eq 'Stopped')
    $fake.Service.Status = 'Running'

    # A failed repetition keeps the earlier set-up.
    $before = [IO.File]::ReadAllText($config)
    Remove-Item -LiteralPath $copy
    $fake.Copy = $false; $fake.Elevated = @()
    $other = $params.Clone(); $other.Remove('Claude'); $other.Codex = Join-Path $install 'codex.exe'
    Assert-Refused 'Set back' { & $run @other @set }
    Assert-Boot ([IO.File]::ReadAllText($config) -eq $before -and $fake.Elevated.Count -eq 1 -and $fake.Service)
    $fake.Copy = $true
    Set-Content -LiteralPath $copy -Value 'sealed'

    # Check: starts a stopped service, waits for a new answer and never shows an old one as new.
    $fake.Service.Status = 'Stopped'
    $said = & $run @params -Mode Check
    Assert-Boot ($fake.Service.Status -eq 'Running' -and $said -match '2 saved sessions would open again, 1 would not')
    $fake.Report = $null
    Assert-Refused 'gave no answer' { & $run @params -Mode Check }
    # A policy that refuses the network logon is named, not left to the log.
    $refusal = Join-Path $root 'service.log'
    Set-Content -LiteralPath $refusal -Value '2026-12-25 00:00:00 +1s worker: logon failed (0xc000015b)'
    Assert-Refused 'network logon' { & $run @params -Mode Check -ServiceLog $refusal }
    Remove-Item -LiteralPath $refusal
    Start-Sleep -Milliseconds 50
    $fake.Report = Get-Report 'gateway'
    Assert-Refused 'not ready' { & $run @params -Mode Check }
    Assert-Boot ((& $run @params -Mode Status) -contains 'PROBLEM: The gateway did not answer.')

    # Rehearse: only with consent, only when ready, and the way back is planned first.
    Assert-Refused 'ConfirmRehearse' { & $run @params -Mode Rehearse }
    Assert-Refused 'nothing was closed' { & $run @params -Mode Rehearse -ConfirmRehearse }
    Assert-Boot (!$fake.Tasks.Count)
    Start-Sleep -Milliseconds 50
    $fake.Report = Get-Report
    $null = & $run @params -Mode Rehearse -ConfirmRehearse
    Assert-Boot (($fake.Order -join '|') -eq 'Swarmterm GN Remote rehearsal, way back|Swarmterm GN Remote rehearsal')
    Assert-Boot ($fake.Tasks['Swarmterm GN Remote rehearsal'].Contains("-Mode RehearseTask -Minutes 5 -InstallDirectory `"$install`""))
    Assert-Boot ($fake.Tasks['Swarmterm GN Remote rehearsal, way back'].EndsWith("explorer.exe `"$exe`""))
    # Its task closes the app, sees the worker online and starts the app again.
    Set-Content (Join-Path $data 'remote-boot.status') 'waiting'
    $fake.Online = 'recovery'
    $null = & $run @params -Mode RehearseTask -Minutes 2
    $told = Get-Content (Join-Path $data 'remote-boot.rehearsal') -Raw
    Assert-Boot ($told -match 'is connected' -and $told -notmatch 'FAILED' -and $fake.AppStarts -eq 1 -and $fake.Apps[0] -eq 2)
    Assert-Boot (!$fake.Tasks.ContainsKey('Swarmterm GN Remote rehearsal, way back'))

    # Disable: consent, then the step that can be refused, then the files.
    Assert-Refused 'ConfirmDisable' { & $run @params -Mode Disable }
    $fake.Refuse = $true
    Assert-Refused 'did not grant' { & $run @params -Mode Disable -ConfirmDisable }
    $fake.Refuse = $false
    Assert-Boot ((Test-Path $config) -and $fake.Service)
    $held = [IO.File]::Open((Join-Path $data 'remote-boot.running'), 'Create', 'Write', 'None')
    try { Assert-Refused 'still runs' { & $run @params -Mode Disable -ConfirmDisable } } finally { $held.Dispose() }
    Assert-Boot ((Test-Path $config) -and !$fake.Service)
    $partial = & $run @params -Mode Status -FromSettings
    Assert-Boot ($partial.installed -and !$partial.enabled -and !$partial.running)
    # Like the app: shared for reading, writing and deleting. The name must survive Disable, or a new lock file would be a second lock.
    $lease = [IO.File]::Open((Join-Path $data 'boot-owner.lock'), 'OpenOrCreate', 'ReadWrite', 'ReadWrite, Delete')
    try { $null = & $run @params -Mode Disable -ConfirmDisable } finally { $lease.Dispose() }
    $left = @(Get-ChildItem -LiteralPath $data | ForEach-Object Name | Sort-Object)
    Assert-Boot (($left -join '|') -eq 'boot-owner.lock|remote-control.bin')
    Assert-Boot (!(Get-Item $testKey).GetValue('Swarmterm GN'))
    Assert-Boot (!(& $run @params -Mode Status -FromSettings).installed)
    # Again, with nothing there.
    $fake.Elevated = @()
    $null = & $run @params -Mode Disable -ConfirmDisable
    Assert-Boot (!$fake.Elevated.Count)
    Assert-Boot ($fake.Held[0] -eq 'False' -and $fake.Held -contains 'True')
    'PASS Remote before sign-in: set-up, check, rehearsal and removal.'
} finally {
    if (Test-Path $testKey) { Remove-Item -LiteralPath $testKey -Recurse }
    if ((Split-Path $root -Leaf) -match '^boot-[a-f0-9-]{36}$') { Remove-Item -LiteralPath $root -Force -Recurse -ErrorAction SilentlyContinue }
}
