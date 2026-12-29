#Requires -Version 7.0
<#
  Scenario tests for Upgrade-Swarmterm.ps1. Touches only a fake install under
  %TEMP%\swarmterm-upgrade-test\ and the registry key HKCU\Software\SwarmtermUpgradeTest
  (removed at the end). Fake processes are matched and killed by their path under the sandbox only,
  never by name, so the real Swarmterm GN app is never affected. Live checks (live-*) only read and need
  a running, remote-connected Swarmterm GN (skipped with -SkipLive). Needs csc.exe (.NET Framework 4).

  pwsh -File Test-Upgrade.ps1            runs every scenario, each in its own pwsh process
  pwsh -File Test-Upgrade.ps1 -Scenario happy
  pwsh -File Test-Upgrade.ps1 -Scenario payload   file-only release and rollback fixtures
#>
param([string]$Scenario, [switch]$SkipLive)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$sandbox = Join-Path ([IO.Path]::GetTempPath()) 'swarmterm-upgrade-test'
$regRoot = 'HKCU\Software\SwarmtermUpgradeTest'
$scenarios = 'payload', 'workspace-ok', 'workspace-hidden', 'workspace-stale', 'happy', 'locked-exe', 'second-attempt', 'no-confirm', 'bad-install', 'installer-exit-code',
'installer-hang', 'new-link-down', 'all-links-down', 'gateway-down', 'cred-deleted', 'panes-closed',
'preflight-no-link', 'preflight-two-sockets', 'not-quiet', 'aside-safe', 'link-swap', 'restore-fails-gw-down',
'rollback-throws', 'rollback-reconnect', 'lock-held', 'cred-changed', 'early-confirm', 'error-before-change', 'error-after-change', 'task-run',
'boot-service', 'boot-stuck', 'boot-old-app', 'boot-new-app', 'boot-added', 'live-foreign-profile', 'live-link'

function Stop-Fakes {
    Get-CimInstance Win32_Process | Where-Object {
        $_.ExecutablePath -and $_.ExecutablePath.StartsWith($sandbox, [StringComparison]::OrdinalIgnoreCase)
    } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if (-not $Scenario) {
    $fail = 0
    foreach ($s in $scenarios) {
        if ($SkipLive -and $s -like 'live-*') { "SKIP $s"; continue }
        $out = & (Get-Process -Id $PID).Path -NoProfile -File $PSCommandPath -Scenario $s 2>&1
        $last = @($out | Where-Object { "$_" -match '^(PASS|FAIL) ' }) | Select-Object -Last 1
        if (-not $last) { $last = "FAIL $s (no verdict)" }
        $last
        if ("$last" -like 'FAIL*') { $fail++; $out | Select-Object -Last 30 | ForEach-Object { "    $_" } }
    }
    Stop-Fakes
    & reg.exe delete $regRoot /f 2>&1 | Out-Null
    if ($fail) { "FAILED $fail of $($scenarios.Count)"; exit 1 }
    "ALL PASSED"; exit 0
}

if ($Scenario -eq 'payload') {
    & (Join-Path $here 'Test-Payload.ps1')
    'PASS payload'
    exit
}

# ------------------------------------------------------------ live read-only checks
$script:Upgrade = Join-Path $here 'Upgrade-Swarmterm.ps1'
if ($Scenario -like 'live-*') {
    if ($Scenario -eq 'live-foreign-profile') {
        # Real check against the real app but a profile folder no WebView uses: must see no link.
        . $script:Upgrade -Mode Library -OldVersion 1.35.13 -NewVersion 1.35.14 -Installer x -InstallerSha256 x -RollbackInstaller x -RollbackInstallerSha256 x -DataDir (Join-Path $sandbox 'nope')
        $script:GatewayIps = @(Resolve-GatewayIps)
        if (@(Get-LinkConnections).Count -eq 0) { "PASS $Scenario" } else { "FAIL $Scenario matched a foreign profile" }
    } else {
        . $script:Upgrade -Mode Library -OldVersion 1.35.13 -NewVersion 1.35.14 -Installer x -InstallerSha256 x -RollbackInstaller x -RollbackInstallerSha256 x
        $script:GatewayIps = @(Resolve-GatewayIps)
        $all = @(Get-LinkConnections).Count
        $script:LinkSince = Get-Date
        $fresh = @(Get-LinkConnections).Count
        "live: connections=$all newerThanNow=$fresh gateway401=$(Test-Gateway) mains=$(@(Get-MainProcesses).Count)"
        if ($all -eq 1 -and $fresh -eq 0 -and (Test-Gateway) -and @(Get-MainProcesses).Count -eq 1) { "PASS $Scenario" } else { "FAIL $Scenario" }
    }
    exit
}

# ------------------------------------------------------------ fixture
$root = Join-Path $sandbox $Scenario
Stop-Fakes
if (Test-Path $root) { Remove-Item $root -Recurse -Force }
$bin = Join-Path $sandbox 'bin'
$inst = Join-Path $root 'Swarmterm GN'
$data = Join-Path $root 'data'
$runs = Join-Path $root 'runs'
$runDir = Join-Path $runs 'run'
$sc = Join-Path $root 'shortcuts'
New-Item -ItemType Directory -Force -Path $bin, $inst, $data, $runs, (Join-Path $sc 'a'), (Join-Path $sc 'b') | Out-Null

# Fake app: a windowless .NET Framework exe that just sleeps; OLD and NEW differ by a constant.
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path (Join-Path $bin 'new.exe'))) {
    foreach ($v in 'old', 'new') {
        Set-Content (Join-Path $bin "$v.cs") "class P { static void Main(string[] a) { string v = `"$v`"; System.Threading.Thread.Sleep(300000); } }"
        & $csc /nologo /target:winexe "/out:$(Join-Path $bin "$v.exe")" (Join-Path $bin "$v.cs") | Out-Null
        if ($LASTEXITCODE) { throw 'csc failed' }
        # Appended text does not change how the program runs.
        Copy-Item (Join-Path $bin "$v.exe") (Join-Path $bin "$v-contract.exe")
        Add-Content (Join-Path $bin "$v-contract.exe") 'swarmterm-remote-boot-contract:1;'
        Set-Content (Join-Path $bin "$v-host.exe") "host-$v"
    }
}
Set-Content (Join-Path $bin 'new-task.exe') 'runner-new'
# Which builds know the service of Remote before sign-in.
$oldApp = if ($Scenario -in 'boot-service', 'boot-stuck', 'boot-new-app') { 'old-contract.exe' } else { 'old.exe' }
$newApp = if ($Scenario -in 'boot-service', 'boot-stuck', 'boot-old-app') { 'new-contract.exe' } else { 'new.exe' }
function Get-H($p) { (Get-FileHash $p -Algorithm SHA256).Hash.ToLowerInvariant() }
Copy-Item (Join-Path $bin $oldApp) (Join-Path $inst 'swarmterm.exe')
Copy-Item (Join-Path $bin 'old-host.exe') (Join-Path $inst 'swarmterm-host.exe')
Set-Content (Join-Path $inst 'uninstall.exe') 'uninstaller-old'
Set-Content (Join-Path $data 'remote-control.bin') 'sealed-credential'
$credHash = Get-H (Join-Path $data 'remote-control.bin')
$shortcuts = @((Join-Path $sc 'a\Swarmterm GN.lnk'), (Join-Path $sc 'b\Swarmterm GN.lnk'))
Set-Content $shortcuts[0] 'lnk-a'; Set-Content $shortcuts[1] 'lnk-b'

$uninstKey = "$regRoot\$Scenario\Uninstall"
$prodKey = "$regRoot\$Scenario\Product"
& reg.exe delete "$regRoot\$Scenario" /f 2>&1 | Out-Null
& reg.exe add $uninstKey /v DisplayVersion /d 1.35.13 /f | Out-Null
& reg.exe add $prodKey /ve /d $inst /f | Out-Null

# A fake pane process (stands in for a shell under swarmterm-host.exe).
Copy-Item (Join-Path $bin 'old.exe') (Join-Path $root 'pane.exe')
$pane = Start-Process (Join-Path $root 'pane.exe') -PassThru

# Fake installers: pwsh scripts behind a .cmd, behaviour chosen by the scenario.
function New-FakeInstaller([string]$Name, [string]$Body) {
    $ps = Join-Path $root "$Name.ps1"
    Set-Content $ps @"
`$inst = '$inst'; `$bin = '$bin'; `$data = '$data'; `$key = '$uninstKey'; `$root = '$root'
function Stop-ByPath { Get-CimInstance Win32_Process | Where-Object { `$_.ExecutablePath -eq (Join-Path `$inst 'swarmterm.exe') } | ForEach-Object { Stop-Process -Id `$_.ProcessId -Force }; Start-Sleep -Milliseconds 500 }
function Install([string]`$v, [string]`$ver) {
  Copy-Item (Join-Path `$bin @{ old = '$oldApp'; new = '$newApp' }[`$v]) (Join-Path `$inst 'swarmterm.exe') -Force
  Copy-Item (Join-Path `$bin "`$v-host.exe") (Join-Path `$inst 'swarmterm-host.exe') -Force
  if ('$Scenario' -like 'boot-*' -and `$v -eq 'new') { Set-Content (Join-Path `$inst 'swarmterm-boot.mjs') 'boot-new'
    New-Item -ItemType Directory -Path (Join-Path `$inst 'boot-runtime') -Force | Out-Null
    Set-Content (Join-Path `$inst 'boot-runtime/node.exe') 'node-new'
  }
  if (`$v -eq 'new') { Copy-Item (Join-Path `$bin 'new-task.exe') (Join-Path `$inst 'swarmterm-task.exe') -Force }
  Set-Content (Join-Path `$inst 'uninstall.exe') "uninstaller-`$v"
  & reg.exe add `$key /v DisplayVersion /d `$ver /f | Out-Null
}
`$count = Join-Path `$root "$Name.count"; `$n = 1 + [int](Get-Content `$count -ErrorAction SilentlyContinue); Set-Content `$count `$n
$Body
"@
    $cmd = Join-Path $root "$Name.cmd"
    Set-Content $cmd "@`"$((Get-Process -Id $PID).Path)`" -NoProfile -File `"$ps`" %*`r`nexit /b %ERRORLEVEL%"
    $cmd
}
$newBody = switch ($Scenario) {
    'bad-install' { 'Stop-ByPath' }                                   # exit 0 but files not written
    'second-attempt' { 'Stop-ByPath; if ($n -ge 2) { Install new 1.35.14 }' }
    'locked-exe' { 'Install new 1.35.14' }                              # no kill: relies on the rename
    'cred-deleted' { "Stop-ByPath; Install new 1.35.14; Remove-Item (Join-Path `$data 'remote-control.bin')" }
    'cred-changed' { "Stop-ByPath; Install new 1.35.14; Set-Content (Join-Path `$data 'remote-control.bin') 'changed-by-new'" }
    'installer-hang' { 'Stop-ByPath; Start-Sleep 60' }
    'installer-exit-code' { 'Stop-ByPath; Install new 1.35.14; exit 2' }
    { $_ -like 'workspace-*' } { 'Stop-ByPath; Install new 1.37.1' }
    default { 'Stop-ByPath; Install new 1.35.14' }
}
$newInst = New-FakeInstaller 'new-setup' $newBody
$oldInst = New-FakeInstaller 'old-setup' 'Stop-ByPath; Install old 1.35.13'

# The "running" old app.
Start-Process (Join-Path $inst 'swarmterm.exe')
if ($Scenario -eq 'not-quiet') { Start-Process (Join-Path $inst 'swarmterm.exe') -ArgumentList '--hook' }
Start-Sleep -Milliseconds 800

# Remote before sign-in: a service whose worker holds its file open, and that file from the old build.
$workerFile = Join-Path $inst 'swarmterm-boot.mjs'
$worker = $null
if ($Scenario -in 'boot-service', 'boot-stuck', 'boot-old-app', 'boot-new-app') {
    Set-Content $workerFile 'boot-old'
    New-Item -ItemType Directory -Path (Join-Path $inst 'boot-runtime') -Force | Out-Null
    Set-Content (Join-Path $inst 'boot-runtime/node.exe') 'node-old'
    $worker = [pscustomobject]@{ Status = 'Running'; Log = [System.Collections.Generic.List[string]]::new(); File = $null }
    $worker.File = [IO.File]::Open((Join-Path $data 'remote-boot.running'), 'Create', 'Write', 'None')
    $worker | Add-Member ScriptMethod Refresh { }
    $worker | Add-Member ScriptMethod Stop {
        if ($Scenario -eq 'boot-stuck') { throw 'simulated refusal' }
        # Order: the app is gone and may not come back before the service stops.
        $held = Test-Path (Join-Path $data 'remote-boot.hold')
        $this.Log.Add("stop apps=$(@(Get-MainProcesses).Count) held=$held")
        $this.File.Dispose()
        $this.Status = 'Stopped'
    }
    $worker | Add-Member ScriptMethod Start {
        $this.Log.Add("start apps=$(@(Get-MainProcesses).Count) held=$(Test-Path (Join-Path $data 'remote-boot.hold'))")
        $this.File = [IO.File]::Open((Join-Path $data 'remote-boot.running'), 'Create', 'Write', 'None')
        $this.Status = 'Running'
    }
}

# ------------------------------------------------------------ load script with fake paths
. $script:Upgrade -Mode Library -OldVersion 1.35.13 -NewVersion 1.35.14 -InstallDir $inst -DataDir $data -RunRoot $runs -RunDir $runDir `
    -Installer $newInst -InstallerSha256 (Get-H $newInst) -RollbackInstaller $oldInst -RollbackInstallerSha256 (Get-H $oldInst) `
    -OldHashes @{ 'swarmterm.exe' = (Get-H (Join-Path $bin $oldApp)); 'swarmterm-host.exe' = (Get-H (Join-Path $bin 'old-host.exe')) } `
    -NewHashes @{ 'swarmterm.exe' = (Get-H (Join-Path $bin $newApp)); 'swarmterm-host.exe' = (Get-H (Join-Path $bin 'new-host.exe')); 'swarmterm-task.exe' = (Get-H (Join-Path $bin 'new-task.exe')) } `
    -UninstallKey $uninstKey -ProductKey $prodKey -Shortcuts $shortcuts -TaskName "SwarmtermUpgradeTest-$Scenario" `
    -InstallerTimeoutSec 8 -AppStartTimeoutSec 8 -FirstLinkDeadlineSec 4 -KeepCheckSec 6 -LinkStableSec 2 -LinkPollSec 1 `
    -RollbackLinkTimeoutSec 4 -ConfirmMinutes 0.1 -QuietSec 1 -QuietTimeoutSec 4 -ExitTimeoutSec 8 -WebViewExitTimeoutSec 2 `
    -BootStopTimeoutSec 2 -BootService 'swarmterm-upgrade-test-none'
$Mode = 'Run'
$script:RunDir = $runDir

if ($Scenario -eq 'aside-safe') {
    foreach ($n in 'swarmterm.exe.pre-upgrade-123456', 'swarmterm.exe.failed-1', 'swarmterm.exe.locked-123', 'swarmterm.exe.bak', 'swarmterm.exe2',
        'swarmterm-task.exe.locked-123456789', 'swarmterm-task.exe.old', 'swarmterm-host.exe.locked-123456789', 'uninstall.exe.locked-1', 'swarmterm-host.exe.old') {
        Set-Content (Join-Path $inst $n) 'x'
    }
    Get-Process | Where-Object { $_.Path -eq (Join-Path $inst 'swarmterm.exe') } | Stop-Process -Force
    Start-Sleep -Milliseconds 300
    Remove-AsideExes
    $left = @(Get-ChildItem $inst -File | ForEach-Object Name | Sort-Object)
    "left: $($left -join ',')"
    $want = @('swarmterm-host.exe', 'swarmterm-host.exe.old', 'swarmterm-task.exe.old', 'swarmterm.exe', 'swarmterm.exe.bak', 'swarmterm.exe2', 'uninstall.exe')
    Stop-Fakes
    if (-not (Compare-Object $left $want)) { "PASS $Scenario" } else { "FAIL $Scenario" }
    exit
}

if ($Scenario -eq 'task-run') {
    # The real path: Register-UpgradeTask saves params.json, Task Scheduler starts -Mode Run -ParamFile, the
    # run loads every parameter and runs the REAL preflight against this sandbox. The sandbox's app profile
    # has no link, so preflight must stop it with nothing changed (not "missing parameter").
    $DelaySeconds = 3
    $d = Register-UpgradeTask
    $rf = Join-Path $d 'result.json'
    for ($i = 0; $i -lt 120 -and -not (Test-Path $rf); $i++) { Start-Sleep 1 }
    for ($i = 0; $i -lt 30 -and (Get-ScheduledTask -TaskName $TaskName).State -eq 'Running'; $i++) { Start-Sleep 1 }
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    $log = if (Test-Path (Join-Path $d 'upgrade.log')) { Get-Content (Join-Path $d 'upgrade.log') -Raw } else { '' }
    $log -split "`n" | ForEach-Object { "  log: $_" }
    $res = if (Test-Path $rf) { Get-Content $rf -Raw | ConvertFrom-Json } else { $null }
    $oldShort = $OldHashes['swarmterm.exe'].Substring(0, 12)
    $ok = $res -and $res.outcome -eq 'aborted-preflight' -and $log -match 'mode Run' -and $log -notmatch 'missing parameter' -and
        $log.Contains($oldShort) -and $log -match 'expected exactly 1 app connection' -and
        (Test-Hashes $InstallDir $OldHashes) -and @(Get-MainProcesses).Count -eq 1 -and
        -not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)
    "state: outcome=$($res.outcome) old=$(Test-Hashes $InstallDir $OldHashes) mains=$(@(Get-MainProcesses).Count)"
    Stop-Fakes
    if ($ok) { "PASS $Scenario" } else { "FAIL $Scenario" }
    exit
}

# Replaced environment probes. Link "up" = one fake socket while a fake main runs, per scenario.
$script:Calls = 0
$script:GwCalls = 0
function Resolve-GatewayIps { '127.0.0.1' }
if ($worker) { function Get-BootService { $worker } }
if ($Scenario -like 'workspace-*') { $NewVersion = '1.37.1' }
function Get-LinkConnections {
    $script:Calls++
    if (@(Get-MainProcesses).Count -eq 0) { return @() }
    $isNew = Test-Hashes $InstallDir $NewHashes
    if ($isNew -and $Scenario -like 'workspace-*') {
        $request = [IO.File]::ReadAllText((Join-Path $data 'workspace-upgrade.request'))
        if ($request -notmatch '^1\.37\.1 ([0-9a-f]{32})$') { throw 'missing deployment request' }
        $token = if ($Scenario -eq 'workspace-stale') { '0' * 32 } else { $Matches[1] }
        $report = if ($Scenario -eq 'workspace-hidden') { '1 0' } else { '2 1' }
        [IO.File]::WriteAllText((Join-Path $data "workspace-upgrade-$token.ready"), $report)
    }
    $up = switch ($Scenario) {
        'preflight-no-link' { $false }
        { $_ -in 'boot-service', 'boot-stuck', 'boot-added', 'new-link-down', 'cred-changed', 'rollback-reconnect' } { -not $isNew }
        { $_ -in 'all-links-down', 'gateway-down', 'restore-fails-gw-down', 'rollback-throws' } { $script:Calls -eq 1 }
        default { $true }
    }
    if (-not $up) { return @() }
    # One socket per app instance (port = main pid, created at its start), like the real WebSocket.
    $m = @(Get-MainProcesses)[0]
    $sock = [pscustomobject]@{ LocalPort = $m.Id; CreationTime = $m.Created }
    if ($Scenario -eq 'rollback-reconnect' -and $script:RollbackStarted) {
        # The restored app's first socket closes after a few polls and is replaced once by a reconnect.
        if (-not (Test-Path variable:script:SwapAt)) { $script:SwapAt = $script:Calls + 4 }
        if ($script:Calls -ge $script:SwapAt) { $sock = [pscustomobject]@{ LocalPort = 1 + $m.Id; CreationTime = $m.Created } }
    }
    if ($Scenario -eq 'link-swap' -and $isNew) { $sock = [pscustomobject]@{ LocalPort = 50000 + $script:Calls; CreationTime = Get-Date } }
    if ($Scenario -eq 'preflight-two-sockets') { return @($sock, [pscustomobject]@{ LocalPort = 1; CreationTime = Get-Date }) }
    @($sock)
}
function Test-Gateway {
    $script:GwCalls++
    if ($Scenario -eq 'rollback-throws' -and $script:RollbackStarted) { throw 'simulated failure inside rollback' }
    if ($Scenario -in 'gateway-down', 'restore-fails-gw-down') { return $script:GwCalls -eq 1 }
    $true
}
function Get-PanePids { @(Get-CimInstance Win32_Process -Filter "ProcessId=$($pane.Id)" | ForEach-Object { [pscustomobject]@{ Id = [int]$_.ProcessId; Created = $_.CreationDate } }) }
if ($Scenario -eq 'restore-fails-gw-down') { function Restore-State { throw 'simulated restore failure' } }
if ($Scenario -eq 'error-before-change') { function Backup-State { throw 'simulated backup failure' } }
if ($Scenario -eq 'error-after-change') {
    $origStable = ${function:Test-LinkStable}
    function Test-LinkStable([int]$Seconds) { if (-not $script:RollbackStarted) { throw 'simulated error after install' }; & $origStable $Seconds }
}
$heldLock = $null
if ($Scenario -eq 'lock-held') {
    $heldLock = [IO.File]::Open((Join-Path $runs 'upgrade.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq (Join-Path $inst 'swarmterm.exe') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
    Start-Sleep -Milliseconds 500
}
if ($Scenario -eq 'early-confirm') { New-Item -ItemType Directory -Force $runDir | Out-Null; Set-Content (Join-Path $runDir 'confirmed') 'too early' }
if ($Scenario -eq 'panes-closed') {
    $orig = ${function:Start-App}
    function Start-App { $r = & $orig; if (Test-Hashes $InstallDir $NewHashes) { Stop-Process -Id $pane.Id -Force -ErrorAction SilentlyContinue }; $r }
}
if ($Scenario -eq 'locked-exe') {
    # A hook helper starts from the exe right after the app was stopped: it holds the file open.
    $origStop = ${function:Stop-App}
    $script:Locked = $false
    function Stop-App {
        & $origStop
        if (-not $script:Locked) {
            $script:Locked = $true
            Start-Process (Join-Path $InstallDir 'swarmterm.exe') -ArgumentList '--hook'
            Start-Sleep -Milliseconds 500
        }
    }
}
$confirmJob = $null
if ($Scenario -notin 'no-confirm', 'early-confirm', 'workspace-hidden', 'workspace-stale') {
    $confirmJob = Start-Job { param($d) for ($i = 0; $i -lt 120; $i++) { if (Test-Path (Join-Path $d 'result.json')) { $r = Get-Content (Join-Path $d 'result.json') -Raw; if ($r -match 'awaiting-confirmation') { Set-Content (Join-Path $d 'confirmed') 'ok'; break } }; Start-Sleep -Milliseconds 300 } } -ArgumentList $runDir
}

Invoke-Main
if ($heldLock) { $heldLock.Dispose() }
if ($worker) { $worker.File.Dispose(); $worker.Log | ForEach-Object { "  service: $_" } }
if ($confirmJob) { Stop-Job $confirmJob -ErrorAction SilentlyContinue; Remove-Job $confirmJob -Force -ErrorAction SilentlyContinue }

# ------------------------------------------------------------ assertions
$resFile = Join-Path $runDir 'result.json'
$res = if (Test-Path $resFile) { Get-Content $resFile -Raw | ConvertFrom-Json } else { [pscustomobject]@{ outcome = 'none'; detail = ''; steps = @() } }
$isOld = Test-Hashes $InstallDir $OldHashes
$isNew = Test-Hashes $InstallDir $NewHashes
$ver = Get-InstalledVersion
$mains = @(Get-MainProcesses).Count
$credSame = (Test-Path (Join-Path $data 'remote-control.bin')) -and ((Get-H (Join-Path $data 'remote-control.bin')) -eq $credHash)
$lnk = ((Get-Content $shortcuts[0]) -eq 'lnk-a') -and ((Get-Content $shortcuts[1]) -eq 'lnk-b')
$uninst = Get-Content (Join-Path $InstallDir 'uninstall.exe')
$steps = @($res.steps) -join ' | '
$asideLeft = @(Get-AsideExes).Count
$ranPilot = $steps.Contains('running rollback installer')
$rollbacks = ([regex]::Matches($steps, 'rollback: ')).Count
$logText = Get-Content (Join-Path $runDir 'upgrade.log') -Raw
$credAside = @(Get-ChildItem $data -Filter 'remote-control.bin.changed-*').Count
$expect = @{
    'workspace-ok' = { $res.outcome -eq 'upgraded' -and $steps -match 'renderer restored 2 workspaces' -and -not (Test-Path (Join-Path $data 'workspace-upgrade*')) }
    'workspace-hidden' = { $res.outcome -eq 'rolled-back' -and $isOld -and $steps -match 'did not verify workspace' }
    'workspace-stale' = { $res.outcome -eq 'rolled-back' -and $isOld -and $steps -match 'did not verify workspace' }
    'happy'                 = { $res.outcome -eq 'upgraded' -and $isNew -and $ver -eq '1.35.14' -and $mains -eq 1 -and $credSame -and $asideLeft -eq 0 }
    'locked-exe'            = { $res.outcome -eq 'upgraded' -and $isNew -and $mains -eq 1 }
    'second-attempt'        = { $res.outcome -eq 'upgraded' -and $isNew -and $steps -match 'install attempt 2' }
    'no-confirm'            = { $res.outcome -eq 'rolled-back' -and $isOld -and $ver -eq '1.35.13' -and $mains -eq 1 -and $credSame -and $steps -match 'no user confirmation' }
    'bad-install'           = { $res.outcome -eq 'rolled-back' -and $isOld -and $ver -eq '1.35.13' -and $mains -eq 1 -and $credSame -and $steps -match 'install attempt 2' }
    'installer-exit-code'   = { $res.outcome -eq 'rolled-back' -and $isOld -and $ver -eq '1.35.13' -and $mains -eq 1 }
    'installer-hang'        = { $res.outcome -eq 'rolled-back' -and $isOld -and $mains -eq 1 }
    'new-link-down'         = { $res.outcome -eq 'rolled-back' -and $isOld -and $ver -eq '1.35.13' -and $uninst -eq 'uninstaller-old' -and $mains -eq 1 -and $credSame -and $lnk -and -not $ranPilot }
    'all-links-down'        = { $res.outcome -eq 'rollback-failed' -and $isOld -and $mains -eq 1 -and $credSame -and $ranPilot }
    'gateway-down'          = { $res.outcome -eq 'rollback-failed' -and $isOld -and $mains -eq 1 -and -not $ranPilot -and $res.detail -match 'gateway unreachable' }
    'link-swap'             = { $res.outcome -eq 'rolled-back' -and $isOld -and $mains -eq 1 -and $steps -match 'link not stable' }
    'restore-fails-gw-down' = { $res.outcome -eq 'rollback-failed' -and $isOld -and $mains -eq 1 -and $ranPilot -and $credSame }
    'rollback-throws'       = { $res.outcome -eq 'rollback-failed' -and $isOld -and $mains -eq 1 -and $rollbacks -eq 1 -and $res.detail -match 'rollback hit an error' }
    'rollback-reconnect'    = { $res.outcome -eq 'rolled-back' -and $isOld -and $mains -eq 1 -and -not $ranPilot -and $logText -match 'replaced by a reconnect' }
    'lock-held'             = { $res.outcome -eq 'aborted-lock-held' -and $isOld -and $mains -eq 0 }
    'cred-changed'          = { $res.outcome -eq 'rolled-back' -and $isOld -and $credSame -and $credAside -eq 1 }
    'early-confirm'         = { $res.outcome -eq 'rolled-back' -and $isOld -and $mains -eq 1 -and $steps -match 'no user confirmation' }
    'error-before-change'   = { $res.outcome -eq 'aborted-preflight' -and $isOld -and $mains -eq 1 -and $rollbacks -eq 0 }
    'error-after-change'    = { $res.outcome -eq 'rolled-back' -and $isOld -and $mains -eq 1 -and $rollbacks -eq 1 -and $steps -match 'unexpected error' }
    # Stopped for the new build, again for the way back, and running at the end.
    'boot-service'          = { $res.outcome -eq 'rolled-back' -and $isOld -and $mains -eq 1 -and (Get-Content $workerFile) -eq 'boot-old' -and (Get-Content (Join-Path $inst 'boot-runtime/node.exe')) -eq 'node-old' -and
        ($worker.Log -join '|') -eq ((@('stop apps=0 held=True', 'start apps=1 held=False') * 2) -join '|') -and -not (Test-Path (Join-Path $data 'remote-boot.hold')) }
    # A service that does not let go of the files: nothing is copied, and the old app comes back.
    'boot-stuck'            = { $isOld -and $mains -eq 1 -and $worker.Status -eq 'Running' -and -not (Test-Path (Join-Path $data 'remote-boot.hold')) -and
        -not (Test-Path (Join-Path $root 'new-setup.count')) }
    'boot-old-app'          = { $res.outcome -eq 'aborted-preflight' -and $isOld -and $mains -eq 1 -and $logText -match 'cannot be the way back' -and -not $worker.Log.Count }
    'boot-new-app'          = { $res.outcome -eq 'rolled-back' -and $isOld -and $mains -eq 1 -and $steps -match 'does not know the service' -and $worker.Status -eq 'Running' }
    'boot-added'            = { $res.outcome -eq 'rolled-back' -and $isOld -and -not (Test-Path $workerFile) -and -not (Test-Path (Join-Path $inst 'boot-runtime/node.exe')) -and $steps -notmatch 'of Remote before' }
    'cred-deleted'          = { $res.outcome -eq 'rolled-back' -and $isOld -and $credSame -and $mains -eq 1 }
    'panes-closed'          = { $res.outcome -eq 'rolled-back' -and $isOld -and $steps -match 'all panes closed' }
    'preflight-no-link'     = { $res.outcome -eq 'aborted-preflight' -and $isOld -and $mains -eq 1 -and -not (Test-Path (Join-Path $runDir 'backup-manifest.json')) }
    'preflight-two-sockets' = { $res.outcome -eq 'aborted-preflight' -and $isOld -and $mains -eq 1 }
    'not-quiet'             = { $res.outcome -eq 'aborted-not-quiet' -and $isOld -and $mains -eq 1 }
}
$ok = & $expect[$Scenario]
Get-Content (Join-Path $runDir 'upgrade.log') | ForEach-Object { "  log: $_" }
"state: outcome=$($res.outcome) old=$isOld new=$isNew ver=$ver mains=$mains cred=$credSame lnk=$lnk uninst=$uninst aside=$asideLeft"
Stop-Fakes
if ($ok) { "PASS $Scenario" } else { "FAIL $Scenario" }
