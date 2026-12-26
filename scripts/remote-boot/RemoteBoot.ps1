# Remote before sign-in: set up, check, rehearse, switch off (docs/remote-before-login.md).
# Windows PowerShell 5.1+ or PowerShell 7, as the paired user, without administrator rights: only one short step
# asks Windows for them. No password is needed or stored.
[CmdletBinding(SupportsShouldProcess, ConfirmImpact='Medium')]
param(
    [ValidateSet('Plan','Install','Status','Check','Rehearse','Disable','RehearseTask')][string]$Mode = 'Plan',
    [string]$InstallDirectory = (Join-Path $env:LOCALAPPDATA 'Swarmterm GN'),
    # The CLI prefers bundled Node, then PATH. Explicit CLI paths take precedence.
    [string]$Node,
    [string]$Codex,
    [string]$Claude,
    [ValidateRange(2, 30)][int]$Minutes = 5,
    [int]$CopyTimeoutSec = 90,
    [int]$CheckTimeoutSec = 150,
    [int]$StopTimeoutSec = 90,
    # Only the tests name another one.
    [string]$ServiceLog = (Join-Path $env:ProgramFiles 'Swarmterm GN Boot\service.log'),
    [switch]$ConfirmRehearse,
    [switch]$ConfirmDisable,
    # The desktop supplies its own installation directory and runtime.
    [switch]$FromSettings
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$serviceName = 'SwarmtermGNBoot'
$contract = 'swarmterm-remote-boot-contract:1;'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
# The name the uninstaller removes.
$runName = 'Swarmterm GN'
$rehearsal = 'Swarmterm GN Remote rehearsal'
$rehearsalBack = 'Swarmterm GN Remote rehearsal, way back'

# ---------------------------------------------------------------- Windows, replaced in the tests

function Get-BootService { Get-Service -Name $serviceName -ErrorAction SilentlyContinue }

function Get-BootRegistration {
    Get-ItemProperty -LiteralPath "HKLM:\SYSTEM\CurrentControlSet\Services\$serviceName\Parameters" -ErrorAction SilentlyContinue
}

function Test-StartupAllowed {
    $key = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run' -ErrorAction SilentlyContinue
    if (!$key -or !$key.PSObject.Properties[$runName]) { return $true }
    $entry = $key.$runName
    return ($entry -is [byte[]] -and $entry.Length -gt 0 -and $entry[0] -in 2,6)
}

# Runs the service program once with administrator rights. Its exit code is a Windows error code.
function Invoke-Elevated([string]$Program, [string]$Arguments) {
    $process = Start-Process -FilePath $Program -ArgumentList $Arguments -Verb RunAs -WindowStyle Hidden -PassThru -Wait
    return $process.ExitCode
}

# Where this account comes from: 'Local', 'MicrosoftAccount', 'ActiveDirectory', 'AzureAD' or nothing.
function Get-AccountSource {
    $user = Get-LocalUser -SID $sid -ErrorAction SilentlyContinue
    if ($user) { "$($user.PrincipalSource)" }
}

function Get-MainApp([string]$Exe) {
    $session = (Get-Process -Id $PID).SessionId
    # Helpers of running agents (--mcp-stdio, --hook) use the same program.
    @(Get-CimInstance Win32_Process -Filter "Name='swarmterm.exe'" | Where-Object {
        $_.SessionId -eq $session -and $_.ExecutablePath -ieq $Exe -and "$($_.CommandLine)" -notmatch '\s--[a-z]'
    } | ForEach-Object ProcessId)
}

function Start-MainApp([string]$Exe) {
    # Through Explorer, so that it does not belong to this console or task.
    Start-Process -FilePath (Join-Path $env:SystemRoot 'explorer.exe') -ArgumentList "`"$Exe`""
}

# One-time task of this user. It removes itself some time after it was due.
function Register-Once([string]$Name, [datetime]$At, [string]$Program, [string]$Arguments) {
    $trigger = New-ScheduledTaskTrigger -Once -At $At
    $trigger.EndBoundary = $At.AddHours(2).ToString('s')
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
        -ExecutionTimeLimit (New-TimeSpan -Hours 1) -DeleteExpiredTaskAfter (New-TimeSpan -Minutes 1)
    $null = Register-ScheduledTask -TaskName $Name -Force -Trigger $trigger -Settings $settings `
        -Action (New-ScheduledTaskAction -Execute $Program -Argument $Arguments) `
        -Principal (New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited)
    $task = Get-ScheduledTask -TaskName $Name
    if ("$($task.State)" -ne 'Ready' -or !($task | Get-ScheduledTaskInfo).NextRunTime) { throw "Windows does not plan to run '$Name'." }
}

function Remove-Once([string]$Name) {
    Unregister-ScheduledTask -TaskName $Name -Confirm:$false -ErrorAction SilentlyContinue
}

# ---------------------------------------------------------------- end of Windows

function Get-BootFile([string]$Path, [string]$Name) {
    if ($Path -notmatch '^[A-Za-z]:\\' -or $Path.Contains('%') -or [IO.Path]::GetFileName($Path) -ine $Name) {
        throw "Provide a local absolute path to $Name."
    }
    $file = Get-Item -LiteralPath $Path -ErrorAction SilentlyContinue
    if ($file -isnot [IO.FileInfo] -or !$file.Length) { throw "Missing or empty: $Path" }
    return $file.FullName
}

function Find-Program([string]$Given, [string]$Name) {
    if ($Given) { return Get-BootFile $Given $Name }
    foreach ($found in @(Get-Command $Name -CommandType Application -All -ErrorAction SilentlyContinue)) {
        try { return Get-BootFile $found.Source $Name } catch { continue }
    }
}

function Write-BootConfig([byte[]]$Bytes) {
    $new = "$config.new"
    [IO.File]::WriteAllBytes($new, $Bytes)
    if ([IO.File]::Exists($config)) { [IO.File]::Replace($new, $config, [NullString]::Value) } else { [IO.File]::Move($new, $config) }
}

function Remove-BootFile([string]$Name) {
    # Never the boot-*.lock files: an open desktop holds a lock on them that Windows keeps when the name is deleted, and a
    # new supervisor would then lock a new file of the same name and run beside the desktop. They are empty.
    if ($Name -like '*.lock') { return }
    [IO.File]::Delete((Join-Path $dir $Name))
}

function Wait-Until([scriptblock]$Test, [int]$Seconds) {
    $end = [DateTime]::UtcNow.AddSeconds($Seconds)
    while ($true) {
        if (& $Test) { return $true }
        if ([DateTime]::UtcNow -ge $end) { return $false }
        Start-Sleep -Milliseconds 500
    }
}

function Invoke-ServiceStep([string]$Program, [string]$Arguments, [string]$What) {
    Write-Host 'Windows may now ask for administrator rights, on the screen of this PC.'
    # Nothing may exchange the file between this moment and its end.
    $lock = [IO.File]::Open($Program, 'Open', 'Read', 'Read')
    try { $code = Invoke-Elevated $Program $Arguments }
    catch { throw "$What needs administrator rights, and Windows did not grant them. $($_.Exception.Message)" }
    finally { $lock.Dispose() }
    if ($code) { throw "$What failed. Windows reports: $(([ComponentModel.Win32Exception][int]$code).Message) ($code)" }
}

function Get-RunEntry {
    $key = Get-ItemProperty -LiteralPath $runKey -ErrorAction SilentlyContinue
    if ($key -and $key.PSObject.Properties[$runName]) { $key.$runName }
}

function Get-CheckReport { try { Get-Content -LiteralPath (Join-Path $dir 'remote-boot.check') -Raw | ConvertFrom-Json } catch { } }

function Get-WorkerStatus {
    try { @(Get-Content -LiteralPath (Join-Path $dir 'remote-boot.status') -ErrorAction Stop) } catch { @() }
}

# The words the worker uses while its connection to the gateway is up.
function Test-WorkerOnline { "$(Get-WorkerStatus | Select-Object -First 1)" -match '^(online|partial|recovery|terminal host unavailable)\b' }

$texts = @{
    'elevated' = 'It would run with administrator rights and refuses to.'
    'switched-off' = 'It is switched off: no set-up file, or an administrator policy.'
    'pairing' = 'The encrypted copy of the pairing is missing or unreadable.'
    'node' = 'Node.js 24 or later was not found.'
    'gateway' = 'The gateway did not answer.'
    'terminal-host' = 'Terminals do not start in the background.'
    'worker' = 'The background worker did not answer.'
    'installation' = 'Files of the installation are missing.'
    'no-cli' = 'Neither Claude Code nor Codex starts in the background.'
    'login' = 'No Claude Code or Codex account is signed in.'
    'files' = 'The account list or the set-up file is damaged.'
    'sessions' = 'Some saved sessions would not open again.'
    'cli:codex' = 'Codex does not start in the background.'
    'cli:claude-code' = 'Claude Code does not start in the background.'
}
function Get-Text([string]$Code) { if ($texts.ContainsKey($Code)) { $texts[$Code] } else { $Code } }

# Inspect the recorded runtime, including paths from earlier CLI installations.
# Do not run any program from the settings file.
function Test-SettingsConfig {
    try {
        $stored = [IO.File]::ReadAllText($config) | ConvertFrom-Json
        $nodePath = [string]$stored.node
        return ($nodePath -match '^[A-Za-z]:\\' -and [IO.Path]::GetFileName($nodePath) -ieq 'node.exe' -and [IO.File]::Exists($nodePath))
    } catch { return $false }
}

# Settings reads only fixed messages. Never echo a report field, log, path or exception.
function Get-SettingsStatus {
    $service = Get-BootService
    $registered = Get-BootRegistration
    $hasConfig = [IO.File]::Exists($config)
    $hasCopy = [IO.File]::Exists((Join-Path $dir 'remote-boot.bin'))
    $hasRun = (Get-RunEntry) -eq "`"$exe`""
    $state = [ordered]@{
        installed = [bool]($service -or $registered -or $hasConfig -or $hasCopy -or $hasRun)
        enabled = $false
        running = [bool]($service -and "$($service.Status)" -eq 'Running')
        ready = $null
        message = 'Remote before sign-in is off.'
    }
    if (!$state.installed) { return [pscustomobject]$state }
    $state.ready = $false
    if (!$service -or !$registered -or !$hasConfig) {
        $state.message = 'Setup is incomplete. Enable again to repair it or disable to remove it.'
    } elseif (!$registered.PSObject.Properties['Owner'] -or $registered.Owner -ne $sid) {
        $state.message = 'This service belongs to another Windows account or has no owner.'
    } elseif (!$registered.PSObject.Properties['App'] -or $registered.App -ne $exe -or "$($service.StartType)" -ne 'Automatic') {
        $state.message = 'The service startup settings need repair. Enable again.'
    } elseif (!$hasRun) {
        $state.message = 'Swarmterm is missing from startup at sign-in. Enable again to repair it.'
    } elseif (!(Test-StartupAllowed)) {
        $state.message = 'Allow Swarmterm GN in Windows Startup apps.'
    } elseif (!(Test-SettingsConfig)) {
        $state.message = 'The startup configuration or Node runtime is missing or damaged. Enable again to repair it.'
    } elseif (!$hasCopy) {
        $state.message = 'The encrypted pairing copy is missing. Check pairing and enable again.'
    } else {
        $state.enabled = $true
        if (!$state.running) {
            $state.message = 'The service is stopped. Run Check to start it.'
        } else {
            $state.ready = $null
            $state.message = 'Run Check to verify readiness.'
            $report = Get-CheckReport
            try {
                $age = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - [long]$report.at
                if ($age -ge 0 -and $age -lt 172800 -and $report.problems -is [array] -and $report.warnings -is [array]) {
                    $state.ready = $report.problems.Count -eq 0
                    $state.message = 'The last background check passed.'
                    if ($report.problems.Count -or $report.warnings.Count) {
                        $code = [string](@($report.problems) + @($report.warnings))[0]
                        $state.message = if ($texts.ContainsKey($code)) { $texts[$code] } else { 'Review the background check.' }
                    }
                }
            } catch { $state.ready = $null; $state.message = 'Run Check to verify readiness.' }
        }
    }
    [pscustomobject]$state
}

# A rehearsal where the worker would run. It opens no connection to the phone and disturbs nothing.
function Invoke-Check {
    $service = Get-BootService
    if (!$service) { throw 'Not set up. Run Install first.' }
    if ($FromSettings) {
        $registered = Get-BootRegistration
        if (!$registered -or $registered.Owner -ne $sid -or $registered.App -ne $exe) {
            throw 'Not set up for this account and installation. Run Install first.'
        }
    }
    if ("$($service.Status)" -ne 'Running') { $service.Start(); $service.WaitForStatus('Running', [TimeSpan]::FromSeconds(20)) }
    $file = Join-Path $dir 'remote-boot.check'
    if ($FromSettings) { Remove-BootFile 'remote-boot.check' }
    $before = [IO.File]::GetLastWriteTimeUtc($file)
    $service.ExecuteCommand(200)
    Write-Host 'Checking in the background, up to two minutes ...'
    if (!(Wait-Until { [IO.File]::GetLastWriteTimeUtc($file) -ne $before } $CheckTimeoutSec)) {
        # 0xc000015b: Windows does not grant this account a network logon, which the service needs. Local security policy:
        # "Access this computer from the network" must include it and "Deny access to this computer from the network" must not.
        $why = if ([IO.File]::Exists($log) -and (Get-Content -LiteralPath $log -Tail 5 -ErrorAction SilentlyContinue) -match '0xc000015b') {
            ' Windows does not allow this account a network logon (local security policy: Access this computer from the network).'
        }
        throw "The check gave no answer.$why See $log"
    }
    Get-CheckReport
}
function Show-Check($Report) {
    if (!$Report) { 'Check: none yet.'; return }
    $at = [DateTimeOffset]::FromUnixTimeSeconds([long]$Report.at).LocalDateTime
    "Check of $($at.ToString('yyyy-MM-dd HH:mm')), version $($Report.version): $($Report.sessions) saved sessions would open again, $($Report.left_out) would not."
    foreach ($code in @($Report.problems)) { "PROBLEM: $(Get-Text $code)" }
    foreach ($code in @($Report.warnings)) { "Note: $(Get-Text $code)" }
    if (@($Report.problems).Count) { 'NOT READY. Do not restart this PC before the problem is solved.' } else { 'Ready.' }
}

# ---------------------------------------------------------------- who and where

# Bind the operation to the signed-in user's known folder, never the
# service account, an environment override or a supplied profile.
$owner = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $owner.User.Value
if ($owner.IsSystem -or !$owner.IsAuthenticated) { throw 'Run this as the user who paired the phone.' }
$dir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'com.apooooh.swarmterm.gn'
$config = Join-Path $dir 'remote-boot.json'
$log = $ServiceLog
$exe = Join-Path $InstallDirectory 'swarmterm.exe'
$setup = Join-Path $InstallDirectory 'swarmterm-boot-service.exe'
$interactive = [Environment]::UserInteractive
if ($Mode -notin 'Plan','Status','Check' -and !$interactive) {
    throw 'This pane began before sign-in, where Windows cannot show its question. Open a new pane after signing in.'
}

if ($Mode -eq 'Plan') {
    "Owner $($owner.Name) ($sid). Nothing is written or installed in this mode."
    'Install    puts a small Windows service into Program Files (administrator rights, no password), starts Swarmterm at'
    '           sign-in, and checks everything in the background. Run it again after an update of the service.'
    'Status     shows the service, the worker and the last check.'
    'Check      runs the check again. It disturbs nothing.'
    'Rehearse   closes the app for some minutes, so that you can try the phone without a restart (-ConfirmRehearse).'
    'Disable    removes all of it (-ConfirmDisable). The pairing and your sessions stay.'
    return
}

if ($Mode -eq 'Status') {
    if ($FromSettings) { Get-SettingsStatus; return }
    $service = Get-BootService
    "Service: $(if ($service) { $service.Status } else { 'not installed' })"
    "Set-up file: $(if ([IO.File]::Exists($config)) { 'present' } else { 'missing' })"
    "Start at sign-in: $(if (Get-RunEntry) { 'yes' } else { 'no' })"
    "Worker: $((Get-WorkerStatus) -join ' | ')"
    Show-Check (Get-CheckReport)
    if ([IO.File]::Exists($log)) { 'Service log:'; Get-Content -LiteralPath $log -Tail 5 -ErrorAction SilentlyContinue }
    $last = Join-Path $dir 'remote-boot.rehearsal'
    if ([IO.File]::Exists($last)) { 'Last rehearsal:'; Get-Content -LiteralPath $last }
    return
}

if ($Mode -eq 'Check') {
    $report = Invoke-Check
    if ($FromSettings) { return }
    Show-Check $report
    if (@($report.problems).Count) { throw 'Remote before sign-in is not ready.' }
    return
}

if ($Mode -eq 'Disable') {
    if (!$ConfirmDisable) { throw 'After this the phone cannot reach the PC before sign-in. Specify -ConfirmDisable.' }
    if ($PSCmdlet.ShouldProcess($dir, 'Remove the service, the start at sign-in and the set-up files')) {
        # First what can be refused. Then nothing has changed.
        if (Get-BootService) {
            if (![IO.File]::Exists($setup)) { throw "Missing: $setup. Install Swarmterm again, then run Disable." }
            Invoke-ServiceStep $setup "remove $sid" 'Removing the service'
        }
        $running = Join-Path $dir 'remote-boot.running'
        # The supervisor holds it open until it has handed its sessions over.
        if (!(Wait-Until { try { [IO.File]::Delete($running); $true } catch { ![IO.Directory]::Exists($dir) } } $StopTimeoutSec)) {
            throw 'The service is gone, but its worker still runs. Run Disable again in a minute.'
        }
        if ((Get-RunEntry) -eq "`"$exe`"") { Remove-ItemProperty -LiteralPath $runKey -Name $runName }
        # The set-up file first: without it the app writes no new copy.
        foreach ($name in 'remote-boot.json','remote-boot.json.new','remote-boot.bin','remote-boot.tmp','remote-boot.status',
                'remote-boot.check','remote-boot.check.tmp','remote-boot.hold','remote-boot.relaunched','remote-boot.rehearsal',
                'boot-quit','boot-quit.tmp','boot-drained.json') {
            Remove-BootFile $name
        }
        Remove-Once $rehearsal
        Remove-Once $rehearsalBack
        'Remote before sign-in is off. The pairing and your sessions are unchanged.'
    }
    return
}

if ($Mode -eq 'RehearseTask') {
    # Runs as a task of its own, outside every pane: it ends the app, and it has to bring it back whatever happens.
    $result = Join-Path $dir 'remote-boot.rehearsal'
    function Write-Result([string]$Text) { "$([DateTime]::Now.ToString('HH:mm:ss')) $Text" | Add-Content -LiteralPath $result }
    [IO.File]::WriteAllText($result, '')
    try {
        $closed = [DateTime]::UtcNow
        # Like a crash: no Quit is recorded, and the terminals stay in their host.
        foreach ($id in Get-MainApp $exe) { Stop-Process -Id $id -Force }
        Write-Result 'The app is closed. The service takes over.'
        $status = Join-Path $dir 'remote-boot.status'
        if (Wait-Until { [IO.File]::GetLastWriteTimeUtc($status) -gt $closed -and (Test-WorkerOnline) } 90) {
            Write-Result "The phone is connected to the background worker for $Minutes minutes. Send a prompt now."
            Start-Sleep -Seconds ($Minutes * 60)
        } else { Write-Result "FAILED: no connection within 90 seconds. Last state: $((Get-WorkerStatus) -join ' | ')" }
    } catch { Write-Result "FAILED: $($_.Exception.Message)" }
    finally {
        for ($try = 0; $try -lt 5; $try++) {
            Start-MainApp $exe
            if (Wait-Until { @(Get-MainApp $exe).Count } 30) { break }
        }
        if (@(Get-MainApp $exe).Count) { Write-Result 'The app runs again.'; Remove-Once $rehearsalBack }
        else { Write-Result 'FAILED: the app did not start. The service keeps the connection.' }
    }
    return
}

$exe = Get-BootFile $exe 'swarmterm.exe'

if ($Mode -eq 'Rehearse') {
    if (!$ConfirmRehearse) { throw 'This closes the app and the desktop''s connection to the phone for some minutes. Specify -ConfirmRehearse.' }
    $report = Invoke-Check
    Show-Check $report
    if (@($report.problems).Count) { throw 'Not ready, so nothing was closed.' }
    if (!@(Get-MainApp $exe).Count) { throw 'Start Swarmterm first.' }
    if ($PSCmdlet.ShouldProcess($exe, "Close the app for up to $Minutes minutes")) {
        $shell = (Get-Process -Id $PID).Path
        $now = [DateTime]::Now
        # The way back first. Starting an app that runs already only shows its window.
        Register-Once $rehearsalBack $now.AddMinutes($Minutes + 5) (Join-Path $env:SystemRoot 'explorer.exe') "`"$exe`""
        Register-Once $rehearsal $now.AddSeconds(20) $shell ("-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`"" +
            " -Mode RehearseTask -Minutes $Minutes -InstallDirectory `"$([IO.Path]::GetDirectoryName($exe))`"")
        "In 20 seconds the app closes for $Minutes minutes, or for 90 seconds if the phone cannot be reached."
        'Then the phone shows new sessions and a session named Recovery. Send a prompt there. Your open sessions keep'
        'running meanwhile, they are not shown. Afterwards the app comes back by itself. Result: -Mode Status'
    }
    return
}

# ---------------------------------------------------------------- Install

foreach ($name in 'swarmterm-host.exe','swarmterm-boot.mjs','swarmterm-boot-service.exe') {
    $null = Get-BootFile (Join-Path $InstallDirectory $name) $name
}
if (![Text.Encoding]::GetEncoding(28591).GetString([IO.File]::ReadAllBytes($exe)).Contains($contract)) {
    throw 'This Swarmterm is too old for Remote before sign-in. Install the current version.'
}
$bundledNode = Join-Path $InstallDirectory 'boot-runtime\node.exe'
if ($FromSettings -or (!$Node -and [IO.File]::Exists($bundledNode))) { $Node = $bundledNode }
$settings = [ordered]@{}
$settings.node = Find-Program $Node 'node.exe'
# The worker is built for Node 24. An older one would fail only after a restart.
if (!$settings.node -or (Get-Item -LiteralPath $settings.node).VersionInfo.FileMajorPart -lt 24) {
    throw 'Node 24 or later is needed. Install it, or name its node.exe with -Node.'
}
foreach ($cli in @{ codex = $Codex; claude = $Claude }.GetEnumerator()) {
    $path = Find-Program $cli.Value "$($cli.Key).exe"
    if ($path) { $settings[$cli.Key] = $path }
}
if (!$settings.Contains('codex') -and !$settings.Contains('claude')) {
    throw 'Found neither codex.exe nor claude.exe. Name one with -Codex or -Claude. Launchers such as claude.cmd do not work.'
}
if (![IO.File]::Exists((Join-Path $dir 'remote-control.bin'))) { throw 'Pair a phone first (Settings, Remote).' }
if (!@(Get-MainApp $exe).Count) { throw 'Start Swarmterm first. It has to hand its pairing over.' }
$source = Get-AccountSource
if ($source -ne 'Local') {
    throw "Only a local account of this PC can be started without a password. This one is: $(if ($source) { $source } else { 'not of this PC' })."
}
$settings.GetEnumerator() | ForEach-Object { "$($_.Key): $($_.Value)" }
if ([Security.Principal.WindowsIdentity]::GetCurrent().Groups.Value -contains 'S-1-5-32-544') {
    Write-Warning ('This account is an administrator. Windows cannot limit a password-free logon to the rights of the desktop: a program in the worker (also an agent ' +
        'the phone starts) can reach administrator rights through the PC''s own network share. A desktop is held back only by the question Windows asks. ' +
        'Disabling the Windows service "Server" (LanmanServer) closes this path, but other devices can then no longer open folders or printers this PC shares. ' +
        'This set-up does not change that service. A paired phone stays as trusted as an administrator of this PC. See docs/remote-before-login.md, "Rights of the worker".')
}
if (!$PSCmdlet.ShouldProcess($serviceName, "Install the service for $($owner.Name), start Swarmterm at sign-in")) { return }

$first = !(Get-BootService)
$oldConfig = if ([IO.File]::Exists($config)) { [IO.File]::ReadAllBytes($config) }
$oldRun = Get-RunEntry
# First what can be refused. Then nothing has changed. An earlier service keeps running if the new one does not.
# An open app starts a stopped service again within a minute. Not while the service file is replaced.
$holdFile = Join-Path $dir 'remote-boot.hold'
# One older than the app's 15 minutes is a leftover of an aborted run and counts as nobody's.
$ownHold = !$first -and (![IO.File]::Exists($holdFile) -or ((Get-Date) - [IO.File]::GetLastWriteTime($holdFile)).TotalMinutes -ge 15)
if (!$first) { [IO.File]::WriteAllBytes($holdFile, [byte[]]@()) }
try { Invoke-ServiceStep $setup "install $sid `"$exe`"" 'Installing the service' }
finally { if ($ownHold) { Remove-BootFile 'remote-boot.hold' } }
try {
    Write-BootConfig ([Text.UTF8Encoding]::new($false).GetBytes(($settings | ConvertTo-Json -Compress)))
    if (!(Test-Path -LiteralPath $runKey)) { $null = New-Item -Path $runKey -Force }
    Set-ItemProperty -LiteralPath $runKey -Name $runName -Value "`"$exe`""
    Write-Host 'Waiting for the app to save its encrypted copy of the pairing ...'
    if (!(Wait-Until { [IO.File]::Exists((Join-Path $dir 'remote-boot.bin')) } $CopyTimeoutSec)) {
        throw 'The app did not save the copy. Check that Remote is paired and switched on, restart Swarmterm and try again.'
    }
} catch {
    $why = $_.Exception.Message
    if ($oldRun) { Set-ItemProperty -LiteralPath $runKey -Name $runName -Value $oldRun }
    else { Remove-ItemProperty -LiteralPath $runKey -Name $runName -ErrorAction SilentlyContinue }
    if ($oldConfig) { Write-BootConfig $oldConfig }
    else { foreach ($name in 'remote-boot.json','remote-boot.json.new','remote-boot.bin','remote-boot.tmp') { Remove-BootFile $name } }
    if ($first) { Invoke-ServiceStep $setup "remove $sid" 'Removing the service again' }
    throw "Set back to what it was: $why"
}
# From here on it is set up. What the check finds can be repaired and checked again.
$report = Invoke-Check
if ($FromSettings) { return }
Show-Check $report
if (@($report.problems).Count) { throw 'Set up, but not ready. Solve the problem and run Check, or run Disable.' }
'Next: -Mode Rehearse -ConfirmRehearse tries it with the phone without a restart.'
