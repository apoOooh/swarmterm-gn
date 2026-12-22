#Requires -Version 7.0
# Harmless probe: run once via Task Scheduler exactly like the upgrade task (same principal and settings)
# to prove the task context. Writes probe-result.json under %TEMP%\swarmterm-upgrade-test\probe. Changes nothing.
#   pwsh -File Probe-TaskContext.ps1 -Register     registers and starts the probe task, waits for the result
param([switch]$Register)
$ErrorActionPreference = 'Stop'
$out = Join-Path ([IO.Path]::GetTempPath()) 'swarmterm-upgrade-test\probe'
$name = 'Swarmterm GN upgrade probe'
if ($Register) {
    New-Item -ItemType Directory -Force -Path $out | Out-Null
    Remove-Item (Join-Path $out 'probe-result.json') -ErrorAction SilentlyContinue
    $pwsh = (Get-Process -Id $PID).Path
    $action = New-ScheduledTaskAction -Execute $pwsh -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`"" -WorkingDirectory $PSScriptRoot
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddSeconds(5)
    $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
        -ExecutionTimeLimit (New-TimeSpan -Minutes 45) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    $f = Join-Path $out 'probe-result.json'
    for ($i = 0; $i -lt 90 -and -not (Test-Path $f); $i++) { Start-Sleep 1 }
    Start-Sleep 2
    $info = Get-ScheduledTaskInfo -TaskName $name
    "task last result: $($info.LastTaskResult)  state: $((Get-ScheduledTask -TaskName $name).State)"
    if (Test-Path $f) {
        Get-Content $f
        $j = Get-Content $f -Raw | ConvertFrom-Json
        for ($i = 0; $i -lt 30 -and (Get-ScheduledTask -TaskName $name).State -eq 'Running'; $i++) { Start-Sleep 1 }
        Start-Sleep 5
        $alive = [bool](Get-Process -Id $j.launchedPid -ErrorAction SilentlyContinue)
        "task state after run: $((Get-ScheduledTask -TaskName $name).State); explorer-launched app alive after task ended: $alive"
        Unregister-ScheduledTask -TaskName $name -Confirm:$false
        Start-Sleep 3
        "alive after task unregistered: $([bool](Get-Process -Id $j.launchedPid -ErrorAction SilentlyContinue))"
        Get-Process -Id $j.launchedPid -ErrorAction SilentlyContinue | Stop-Process -Force
    } else { 'no probe result within 90 s' }
    Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
    "probe task registered after cleanup: $([bool](Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue))"
    exit
}

# --- inside the task
$r = [ordered]@{}
try {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $r.user = $id.Name
    $r.elevated = ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $r.session = (Get-Process -Id $PID).SessionId
    $r.parent = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId
    $r.parentName = (Get-Process -Id $r.parent -ErrorAction SilentlyContinue).Name
    $r.interactiveDesktop = [Environment]::UserInteractive
    . (Join-Path $PSScriptRoot 'Upgrade-Swarmterm.ps1') -Mode Library -OldVersion x -NewVersion x -Installer x -InstallerSha256 x -RollbackInstaller x -RollbackInstallerSha256 x
    $script:GatewayIps = @(Resolve-GatewayIps)
    $r.gatewayIps = $script:GatewayIps
    $r.mainPids = @(Get-MainProcesses | ForEach-Object Id)
    $r.realLinkUp = Test-Link
    # Start a fake windowless exe through explorer, as Start-App does, and check it runs in our session.
    $fake = Join-Path ([IO.Path]::GetTempPath()) 'swarmterm-upgrade-test\bin\old.exe'  # built by Test-Upgrade.ps1
    $copy = Join-Path $out 'probe-app.exe'
    Copy-Item $fake $copy -Force
    Start-Process -FilePath (Join-Path $env:WINDIR 'explorer.exe') -ArgumentList "`"$copy`""
    $p = $null
    for ($i = 0; $i -lt 20 -and -not $p; $i++) {
        Start-Sleep -Milliseconds 500
        $p = Get-CimInstance Win32_Process -Filter "Name='probe-app.exe'" | Where-Object ExecutablePath -eq $copy | Select-Object -First 1
    }
    $r.explorerLaunch = [bool]$p
    if ($p) {
        $r.launchedSession = $p.SessionId
        $r.launchedParent = (Get-Process -Id $p.ParentProcessId -ErrorAction SilentlyContinue).Name
        $r.launchedPid = [int]$p.ProcessId
        Add-Type -Namespace P -Name K -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool IsProcessInJob(System.IntPtr p, System.IntPtr j, out bool r);'
        $inJob = $false; [P.K]::IsProcessInJob((Get-Process -Id $p.ProcessId).Handle, [IntPtr]::Zero, [ref]$inJob) | Out-Null
        $r.launchedInAnyJob = $inJob
        $self = $false; [P.K]::IsProcessInJob((Get-Process -Id $PID).Handle, [IntPtr]::Zero, [ref]$self) | Out-Null
        $r.taskProcessInAnyJob = $self
        # Left running on purpose: the caller checks that it survives the end of this task.
    }
    $r.netTcpWorks = [bool](Get-NetTCPConnection -State Established -ErrorAction SilentlyContinue | Select-Object -First 1)
    & reg.exe export 'HKCU\Software\apooooh\Swarmterm GN' (Join-Path $out 'probe.reg') /y | Out-Null
    $r.regExport = $LASTEXITCODE -eq 0
} catch { $r.error = $_.Exception.Message }
$r | ConvertTo-Json | Set-Content (Join-Path $out 'probe-result.json')
