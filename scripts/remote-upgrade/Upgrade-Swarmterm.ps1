#Requires -Version 7.0
<#
.SYNOPSIS
  Unattended in-place upgrade of a current-user Swarmterm GN install that keeps the remote link: for a
  machine that is only reachable through Swarmterm remote. Rolls back automatically on any failure.

.DESCRIPTION
  Procedure, findings and user steps: docs/remote-upgrade.md. Tests: Test-Upgrade.ps1 next to this file.

  Required (except with -Mode Library): -OldVersion, -NewVersion, -Installer, -InstallerSha256,
  -RollbackInstaller (the installer of the exact build that is installed now), -RollbackInstallerSha256.
  -Mode Schedule writes every effective parameter to <run dir>\params.json; the task's -Mode Run reads
  it back with -ParamFile, so nothing given to -Schedule is lost. The expected installed files before and
  after are read from the two installers' payloads (7-Zip, -SevenZip) unless -OldHashes / -NewHashes are given.

  -Mode DryRun    (default) Preflight + backup into a new run folder. Changes nothing else.
  -Mode Schedule  Preflight, then registers a one-time Task Scheduler task (current user, interactive,
                  limited) that runs this script with -Mode Run -RunDir <dir> after -DelaySeconds.
  -Mode Run       Preflight, backup, quiet moment, install, verify, wait for the user's confirmation,
                  roll back on any failure. Started by the scheduled task, never from a Swarmterm pane.
  -Mode Library   Dot-source to load the functions only (tests).

  The user confirms from the phone through the remote link; then <RunDir>\confirmed is created (by the
  agent session the user talks to, or by the user in any pane).
  No confirmation within -ConfirmMinutes = the remote does not work for the user = automatic rollback.

  Every run writes upgrade.log and result.json into its run folder. Outcomes: dry-run-ok, scheduled,
  schedule-error, aborted-preflight, aborted-lock-held, aborted-not-quiet, awaiting-confirmation (intermediate), upgraded,
  rolled-back, rolled-back-installer, rollback-failed.
#>
[CmdletBinding()]
param(
    [ValidateSet('DryRun', 'Schedule', 'Run', 'Library')]
    [string]$Mode = 'DryRun',
    [int]$DelaySeconds = 120,
    [string]$RunDir,
    # Parameters saved by -Mode Schedule (params.json in the run dir); read before anything else.
    [string]$ParamFile,

    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Swarmterm GN'),
    [string]$DataDir = (Join-Path $env:LOCALAPPDATA 'com.apooooh.swarmterm.gn'),
    [string]$RunRoot = (Join-Path $env:LOCALAPPDATA 'Swarmterm GN upgrade runs'),
    [string]$OldVersion,
    [string]$NewVersion,
    [string]$Installer,
    [string]$InstallerSha256,
    # Installer of the build that is installed now: the last-resort rollback.
    [string]$RollbackInstaller,
    [string]$RollbackInstallerSha256,
    # Installed files before and after, checked by exact hash. Empty = read from the installers' payloads.
    [hashtable]$OldHashes = @{},
    [hashtable]$NewHashes = @{},
    [string]$SevenZip = '7z',
    [string]$UninstallKey = 'HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Swarmterm GN',
    [string]$BootService = 'SwarmtermGNBoot',
    [string]$ProductKey = 'HKCU\Software\apooooh\Swarmterm GN',
    [string[]]$Shortcuts = @(
        (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Swarmterm GN.lnk'),
        (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Swarmterm GN.lnk')
    ),
    [string]$GatewayHost = 'swarmterm.rudelbruder.de',
    [int]$InstallerTimeoutSec = 300,
    [int]$AppStartTimeoutSec = 30,
    # The host closes every surviving pane 120 s after boot if the renderer never reports `keep`
    # (host_client/mod.rs KEEP_DEADLINE). A new app without a link by this time is killed at once.
    [int]$FirstLinkDeadlineSec = 75,
    [int]$KeepCheckSec = 180,
    [int]$LinkStableSec = 60,
    [int]$LinkPollSec = 3,
    [int]$RollbackLinkTimeoutSec = 600,
    [double]$ConfirmMinutes = 30,
    [int]$QuietSec = 10,
    [int]$QuietTimeoutSec = 600,
    [int]$ExitTimeoutSec = 30,
    [int]$BootStopTimeoutSec = 90,
    [int]$WebViewExitTimeoutSec = 20,
    [string]$TaskName = "Swarmterm GN upgrade $NewVersion"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# Never saved or restored: they describe this invocation, not the upgrade.
$script:InvocationParams = 'Mode', 'RunDir', 'DelaySeconds', 'ParamFile'
if ($ParamFile) {
    try {
        $saved = Get-Content -LiteralPath $ParamFile -Raw | ConvertFrom-Json -AsHashtable
        foreach ($k in $saved.Keys) {
            if ($script:InvocationParams -contains $k) { continue }
            $v = $saved[$k]
            if ($v -is [System.Collections.IDictionary]) { $h = @{}; foreach ($e in $v.GetEnumerator()) { $h[$e.Key] = $e.Value }; $v = $h }
            Set-Variable -Name $k -Value $v
        }
    } catch {
        # Nothing has run yet: leave a result the caller can find, then stop.
        if ($RunDir) {
            New-Item -ItemType Directory -Path $RunDir -Force | Out-Null
            [ordered]@{ outcome = 'aborted-preflight'; detail = "cannot read $ParamFile ($($_.Exception.Message)); nothing changed"; mode = $Mode; finished = (Get-Date).ToString('o') } |
                ConvertTo-Json | Set-Content -LiteralPath (Join-Path $RunDir 'result.json') -Encoding utf8
        }
        exit 1
    }
}
$InstallerSha256 = "$InstallerSha256".ToLowerInvariant()
$RollbackInstallerSha256 = "$RollbackInstallerSha256".ToLowerInvariant()

$script:ScriptPath = $PSCommandPath
$script:ExeName = 'swarmterm.exe'
$script:RunnerName = 'swarmterm-task.exe'
$script:Payload = @($script:ExeName, 'swarmterm-host.exe', $script:RunnerName)
# Remote before sign-in: present only in the Standard edition from the first build that has it.
$script:BootFiles = 'swarmterm-boot.mjs', 'swarmterm-boot-service.exe', 'boot-runtime\node.exe', 'boot-runtime\LICENSE.txt'
$script:HelperFlags = @('--mcp-stdio', '--hook', '--statusline', '--codex-session-hook', '--dump-ui')
$script:Steps = [System.Collections.Generic.List[string]]::new()
$script:GatewayIps = @()
$script:LogFile = $null
$script:LinkSince = [datetime]::MinValue   # only sockets created after this count
$script:RestoreNonce = $null
$script:PanePids = @()          # @{ Id; Created } of pane processes at preflight
$script:Changed = $false        # set before the first change to the installation
$script:RollbackStarted = $false
$script:AwaitingSince = $null

# ---------------------------------------------------------------- logging

function Write-Log([string]$Message) {
    $line = '{0:yyyy-MM-dd HH:mm:ss.fff} {1}' -f (Get-Date), $Message
    try { if ($script:LogFile) { Add-Content -LiteralPath $script:LogFile -Value $line -Encoding utf8 } } catch { }
    try { Write-Host $line } catch { }
}

function Add-Step([string]$Step) {
    $script:Steps.Add($Step)
    Write-Log "STEP $Step"
}

# Never throws. Writes result.json atomically (temp file + rename) so a reader never sees a partial file.
function Write-Result([string]$Outcome, [string]$Detail) {
    Write-Log "RESULT $Outcome - $Detail"
    $link = $null; $ver = $null; $hashes = $null
    try { $link = [bool](Test-Link) } catch { }
    try { $ver = Get-InstalledVersion } catch { }
    try { $hashes = Get-FileHashes $InstallDir $script:Payload } catch { }
    $result = [ordered]@{
        outcome          = $Outcome
        detail           = $Detail
        mode             = $Mode
        finished         = (Get-Date).ToString('o')
        installedVersion = $ver
        installedHashes  = $hashes
        linkUp           = $link
        steps            = @($script:Steps)
    }
    for ($i = 0; $i -lt 10; $i++) {
        try {
            $final = Join-Path $script:RunDir 'result.json'
            $tmp = "$final.tmp"
            $result | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $tmp -Encoding utf8 -ErrorAction Stop
            Move-Item -LiteralPath $tmp -Destination $final -Force -ErrorAction Stop
            return
        } catch { Write-Log "result write retry: $($_.Exception.Message)"; Start-Sleep -Milliseconds 300 }
    }
}

# ---------------------------------------------------------------- facts

# The installed runner first shipped in 1.35.14. A missing runner must never
# make a damaged new package look like a valid earlier release.
function Assert-PayloadHashes([string]$Version, [hashtable]$Hashes) {
    if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "invalid package version: $Version" }
    $required = if ([version]$Version -ge [version]'1.35.14') { $script:Payload } else { $script:Payload[0..1] }
    foreach ($n in $required) {
        if ($Hashes[$n] -isnot [string] -or $Hashes[$n] -notmatch '^[a-f0-9]{64}$') {
            throw "$Version missing or invalid SHA-256 for $n"
        }
    }
    if ($Hashes.Count -ne $required.Count) { throw "$Version has unexpected executable hashes" }
}

# Read only installed payload names from the root of the verified NSIS installer.
function Get-PayloadHashes([string]$Setup) {
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ('swarmterm-payload-' + [guid]::NewGuid().ToString('n'))
    try {
        # `x` without -r extracts only these names at the archive root, where the NSIS payload keeps them,
        # so a same-named file in a subfolder can never stand in for them.
        & $SevenZip x -y "-o$tmp" $Setup $script:Payload 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "7-Zip could not read $Setup (exit $LASTEXITCODE)" }
        $h = @{}
        foreach ($n in $script:Payload) {
            $f = Join-Path $tmp $n
            if ($n -eq $script:RunnerName -and -not (Test-Path -LiteralPath $f)) { continue }
            if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { throw "$n not found in $Setup" }
            $h[$n] = (Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash.ToLowerInvariant()
        }
        $h
    } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
}

# Fills -OldHashes / -NewHashes from the installers when they were not given. The installers are
# hash-checked first, so the expected files come from exactly the verified packages.
function Resolve-ExpectedHashes {
    foreach ($n in 'OldVersion', 'NewVersion', 'Installer', 'InstallerSha256', 'RollbackInstaller', 'RollbackInstallerSha256') {
        if (-not (Get-Variable -Name $n -ValueOnly)) { throw "missing parameter -$n" }
    }
    foreach ($pair in @(@($Installer, $InstallerSha256), @($RollbackInstaller, $RollbackInstallerSha256))) {
        if ((Get-Sha256 $pair[0]) -ne $pair[1].ToLowerInvariant()) { throw "installer missing or hash mismatch: $($pair[0])" }
    }
    if ($script:NewHashes.Count -eq 0) { $script:NewHashes = Get-PayloadHashes $Installer }
    if ($script:OldHashes.Count -eq 0) { $script:OldHashes = Get-PayloadHashes $RollbackInstaller }
    Assert-PayloadHashes $NewVersion $NewHashes
    Assert-PayloadHashes $OldVersion $OldHashes
    $short = { param($h) @($h.Values | ForEach-Object { "$_".Substring(0, [Math]::Min(12, "$_".Length)) }) -join ',' }
    Write-Log "expected files: old $(& $short $OldHashes) new $(& $short $NewHashes)"
}

function Get-Sha256([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-FileHashes([string]$Dir, [string[]]$Names) {
    $h = [ordered]@{}
    foreach ($n in $Names) { $h[$n] = Get-Sha256 (Join-Path $Dir $n) }
    $h
}

function Test-Hashes([string]$Dir, [hashtable]$Expected) {
    # Refuse a stray runner on a legacy install. This also ensures rollback
    # never silently leaves a newly installed executable on a two-file build.
    if (-not $Expected.ContainsKey($script:RunnerName) -and
        (Test-Path -LiteralPath (Join-Path $Dir $script:RunnerName))) { return $false }
    foreach ($n in $Expected.Keys) {
        if ((Get-Sha256 (Join-Path $Dir $n)) -ne $Expected[$n].ToLowerInvariant()) { return $false }
    }
    $true
}

function Get-InstalledVersion {
    $p = 'Registry::' + $UninstallKey
    if (-not (Test-Path -LiteralPath $p)) { return $null }
    $i = Get-ItemProperty -LiteralPath $p -ErrorAction SilentlyContinue
    if ($i -and $i.PSObject.Properties['DisplayVersion']) { return [string]$i.DisplayVersion }
    $null
}

function Get-SessionId { (Get-Process -Id $PID).SessionId }

# All swarmterm.exe of this install dir in this logon session, with role. Matching is by full path,
# so a renamed-aside old exe still counts.
function Get-AppProcesses {
    $exe = Join-Path $InstallDir $script:ExeName
    $sid = Get-SessionId
    @(Get-CimInstance Win32_Process | Where-Object {
            $_.SessionId -eq $sid -and $_.ExecutablePath -and
            $_.ExecutablePath.StartsWith($exe, [StringComparison]::OrdinalIgnoreCase)
        } | ForEach-Object {
            $cmd = [string]$_.CommandLine
            $helper = $false
            foreach ($f in $script:HelperFlags) { if ($cmd -match "(^|\s)$([regex]::Escape($f))(\s|$)") { $helper = $true } }
            [pscustomobject]@{ Id = [int]$_.ProcessId; Main = -not $helper; CommandLine = $cmd; Created = $_.CreationDate }
        })
}

function Get-MainProcesses { @(Get-AppProcesses | Where-Object Main) }

# Helpers that are not long-lived MCP servers: hooks, statusline, dump-ui. They can lock the exe.
function Get-TransientHelpers {
    @(Get-AppProcesses | Where-Object { -not $_.Main -and $_.CommandLine -notmatch '(^|\s)--mcp-stdio(\s|$)' })
}

# WebView2 processes of this app's profile (they are parented to explorer.exe, not to the app).
function Get-AppWebViews {
    $profileDir = [regex]::Escape((Join-Path $DataDir 'EBWebView'))
    $sid = Get-SessionId
    @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object {
            $_.SessionId -eq $sid -and ([string]$_.CommandLine) -match ('--user-data-dir="?' + $profileDir + '"?(\s|$)')
        })
}

# Pane shells: direct children of every swarmterm-host.exe of this data dir, without conhost.exe.
function Get-PanePids {
    $hostRoot = Join-Path $DataDir 'host'
    $hosts = @(Get-CimInstance Win32_Process -Filter "Name='swarmterm-host.exe'" | Where-Object {
            $_.ExecutablePath -and $_.ExecutablePath.StartsWith($hostRoot, [StringComparison]::OrdinalIgnoreCase)
        } | ForEach-Object { [int]$_.ProcessId })
    if (-not $hosts) { return @() }
    @(Get-CimInstance Win32_Process | Where-Object { $hosts -contains [int]$_.ParentProcessId -and $_.Name -ne 'conhost.exe' } |
        ForEach-Object { [pscustomobject]@{ Id = [int]$_.ProcessId; Created = $_.CreationDate } })
}

# Recorded pane processes still running (same pid AND same start time, so a reused pid does not count).
function Get-AlivePanes {
    @($script:PanePids | Where-Object {
            $rec = $_
            $now = Get-CimInstance Win32_Process -Filter "ProcessId=$($rec.Id)" -ErrorAction SilentlyContinue
            $now -and $now.CreationDate -eq $rec.Created
        })
}

function Resolve-GatewayIps {
    $ips = @()
    foreach ($t in 'A', 'AAAA') {
        try {
            $ips += @(Resolve-DnsName -Name $GatewayHost -Type $t -DnsOnly -ErrorAction Stop |
                Where-Object { $_.PSObject.Properties['IPAddress'] -and $_.IPAddress } | ForEach-Object IPAddress)
        } catch { }
    }
    @($ips | Sort-Object -Unique)
}

function ConvertTo-PlainIp([string]$Address) {
    if ($Address -match '^::ffff:(\d+\.\d+\.\d+\.\d+)$') { return $Matches[1] }
    $Address
}

# Gateway reachable: anonymous device list answers 401.
function Test-Gateway {
    try {
        $r = Invoke-WebRequest -Uri "https://$GatewayHost/api/devices" -Method Get -SkipHttpErrorCheck -TimeoutSec 15 -MaximumRedirection 0
        return [int]$r.StatusCode -eq 401
    } catch { return $false }
}

# Established TCP connections on 443 to the gateway owned by this app's WebView2 processes,
# created after $script:LinkSince, while a main swarmterm.exe runs.
function Get-LinkConnections {
    if (-not @(Get-MainProcesses)) { return @() }
    $ips = @(@($script:GatewayIps) + @(Resolve-GatewayIps) | Sort-Object -Unique)
    if (-not $ips) { return @() }
    $exeArg = '--webview-exe-name="?' + [regex]::Escape($script:ExeName) + '(\s|"|$)'
    $webviews = @(Get-AppWebViews | Where-Object { ([string]$_.CommandLine) -match $exeArg } | ForEach-Object { [int]$_.ProcessId })
    if (-not $webviews) { return @() }
    @(Get-NetTCPConnection -State Established -RemotePort 443 -ErrorAction SilentlyContinue | Where-Object {
            $webviews -contains [int]$_.OwningProcess -and $ips -contains (ConvertTo-PlainIp $_.RemoteAddress) -and
            $_.CreationTime -ge $script:LinkSince
        })
}

function Test-Link { @(Get-LinkConnections).Count -gt 0 }

# Waits until the link is up; returns $true at the first positive sample before the deadline.
function Wait-LinkUp([datetime]$Deadline) {
    while ((Get-Date) -lt $Deadline) {
        if (Test-Link) { Write-Log 'link up'; return $true }
        Start-Sleep -Seconds $LinkPollSec
    }
    [bool](Test-Link)
}

function Get-LinkKeys { @(Get-LinkConnections | ForEach-Object { "$($_.LocalPort)|$($_.CreationTime.Ticks)" }) }

# One and the same socket must stay up for $Seconds. The gateway drops an unauthenticated desktop socket
# within 8 s (relay.mjs), so a socket that lives this long was accepted.
# -Reconnects: how often a closed socket may be replaced by a new one (rollback only: the app's own
# reconnect backoff is 1, 2, 4 ... s); each replacement restarts the window.
function Test-LinkStable([int]$Seconds, [int]$Reconnects = 0) {
    $keys = @(Get-LinkKeys)
    if (-not $keys -and $Reconnects -gt 0 -and (Wait-LinkUp (Get-Date).AddSeconds(30))) { $Reconnects--; $keys = @(Get-LinkKeys) }
    if (-not $keys) { Write-Log 'no link at the start of the stability check'; return $false }
    $end = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $end) {
        Start-Sleep -Seconds $LinkPollSec
        $now = @(Get-LinkKeys)
        $keys = @($keys | Where-Object { $now -contains $_ })
        if (-not $keys) {
            if ($Reconnects -gt 0 -and (Wait-LinkUp (Get-Date).AddSeconds(30))) {
                $Reconnects--
                $keys = @(Get-LinkKeys)
                if ($keys) { Write-Log 'link socket replaced by a reconnect; restarting the stability window'; $end = (Get-Date).AddSeconds($Seconds); continue }
            }
            Write-Log 'link socket closed during stability check'; return $false
        }
    }
    Write-Log "link socket $($keys[0]) stable for $Seconds s"
    $true
}

# ---------------------------------------------------------------- actions

function Wait-Until([scriptblock]$Condition, [int]$TimeoutSec, [int]$PollMs = 500) {
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        if (& $Condition) { return $true }
        Start-Sleep -Milliseconds $PollMs
    }
    [bool](& $Condition)
}

# ---- Remote before sign-in: a Windows service starts the supervisor from the same exe, in session 0.

function Get-BootService { Get-Service -Name $BootService -ErrorAction SilentlyContinue }

# The service refuses an app without this text, so such a build would cut the phone off after a restart.
function Test-BootContract([string]$Exe) {
    [Text.Encoding]::Latin1.GetString([IO.File]::ReadAllBytes($Exe)).Contains('swarmterm-remote-boot-contract:1;')
}

# Keeps the service away from the files while they change. The app would start a stopped service again, so it
# has to be gone before, and a new one respects the hold file. Windows restarts only a service that failed.
function Stop-BootService {
    [IO.File]::WriteAllBytes((Join-Path $DataDir 'remote-boot.hold'), [byte[]]@())
    $service = Get-BootService
    if (-not $service) { return }
    if ($service.Status -ne 'Stopped') {
        Write-Log 'stopping the service of Remote before sign-in'
        # Repeated: a service that is still starting takes no request.
        $stopped = Wait-Until {
            $service.Refresh()
            if ($service.Status -eq 'Running') { try { $service.Stop() } catch { Write-Log "stop service: $($_.Exception.Message)" } }
            $service.Status -eq 'Stopped'
        } $BootStopTimeoutSec
        if (-not $stopped) { throw 'the service of Remote before sign-in did not stop' }
    }
    # Held open by the supervisor until it has handed its sessions over.
    $running = Join-Path $DataDir 'remote-boot.running'
    if (-not (Wait-Until { try { [IO.File]::Delete($running); $true } catch { $false } } 10)) {
        throw 'the worker of Remote before sign-in still runs'
    }
    Add-Step 'stopped the service of Remote before sign-in'
}

# On every way out: also without a running app the phone then still reaches this PC.
function Start-BootService {
    Remove-Item -LiteralPath (Join-Path $DataDir 'remote-boot.hold') -Force -ErrorAction SilentlyContinue
    $service = Get-BootService
    if (-not $service -or $service.Status -ne 'Stopped') { return }
    try { $service.Start(); Add-Step 'started the service of Remote before sign-in' }
    catch { Add-Step "WARNING: the service of Remote before sign-in did not start: $($_.Exception.Message)" }
}

# Stops every swarmterm.exe of this install in this session (what the installer does too), then waits
# for the app's WebView2 processes to exit (killing leftovers). Never touches swarmterm-host.exe.
function Stop-App {
    foreach ($p in @(Get-AppProcesses)) {
        try { Stop-Process -Id $p.Id -Force -ErrorAction Stop; Write-Log "stopped pid $($p.Id) main=$($p.Main)" }
        catch { Write-Log "stop pid $($p.Id): $($_.Exception.Message)" }
    }
    if (-not (Wait-Until { @(Get-MainProcesses).Count -eq 0 } $ExitTimeoutSec)) { throw 'main swarmterm.exe still running after stop' }
    if (-not (Wait-Until { @(Get-AppWebViews).Count -eq 0 } $WebViewExitTimeoutSec)) {
        foreach ($w in @(Get-AppWebViews)) { try { Stop-Process -Id $w.ProcessId -Force -ErrorAction Stop } catch { } }
        Write-Log 'killed leftover WebView2 processes of the app profile'
        Wait-Until { @(Get-AppWebViews).Count -eq 0 } 10 | Out-Null
    }
    Stop-BootService
}

# Renames the installed exe aside. Windows allows renaming an exe that a process runs from, so a hook
# helper started at the wrong moment cannot block the installer or the restore from writing a fresh file.
function Move-ExeAside([string]$Tag) {
    # The staged copies under the data directory keep running. Move only
    # the installed names, including a runner absent in the old installer.
    foreach ($n in $script:ExeName, $script:RunnerName) {
        $exe = Join-Path $InstallDir $n
        if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { continue }
        $aside = "$exe.$Tag-$(Get-Date -Format 'HHmmssfff')"
        Move-Item -LiteralPath $exe -Destination $aside
        Write-Log "renamed exe aside to $(Split-Path $aside -Leaf)"
    }
}

# Renamed-aside copies only: exact regex, never Get-ChildItem -Filter (a trailing '.*' wildcard also
# matches the bare swarmterm.exe under Windows rules).
function Get-AsideExes {
    $re = '^(swarmterm\.exe|swarmterm-host\.exe|swarmterm-task\.exe|uninstall\.exe)\.(pre-upgrade|failed|locked)-[0-9]+$'
    @(Get-ChildItem -LiteralPath $InstallDir -File | Where-Object { $_.Name -match $re })
}

function Remove-AsideExes {
    foreach ($f in @(Get-AsideExes)) {
        try { Remove-Item -LiteralPath $f.FullName -Force -ErrorAction Stop; Write-Log "removed $($f.Name)" }
        catch { Write-Log "left $($f.Name) in place: $($_.Exception.Message)" }
    }
}

# Starts the app through Explorer so it runs with the shell's environment and outside this task.
# Only installers with the restore handshake can produce a receipt.
# Write after installation so a still-running old renderer cannot consume it.
function Request-WorkspaceRestore {
    if ([version]$NewVersion -le [version]'1.37.0') { return }
    $script:RestoreNonce = [guid]::NewGuid().ToString('N')
    $request = Join-Path $DataDir 'workspace-upgrade.request'
    [IO.File]::WriteAllText($request, "$NewVersion $script:RestoreNonce", [Text.Encoding]::ASCII)
}

function Test-WorkspaceRestore([int]$Alive) {
    if (-not $script:RestoreNonce) { return $true }
    $receipt = Join-Path $DataDir "workspace-upgrade-$script:RestoreNonce.ready"
    if (-not [IO.File]::Exists($receipt)) { return $false }
    $text = [IO.File]::ReadAllText($receipt)
    if ($text -notmatch '\A([0-9]{1,6}) ([0-9]{1,6})\z') { return $false }
    $count = [int]$Matches[1]
    $attached = [int]$Matches[2]
    Add-Step "renderer restored $count workspaces and verified $attached original pane generations"
    return ($Alive -eq 0 -or ($count -gt 0 -and $attached -ge $Alive))
}

function Clear-WorkspaceRestore {
    if (-not $script:RestoreNonce) { return }
    Remove-Item -LiteralPath (Join-Path $DataDir 'workspace-upgrade.request') -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath (Join-Path $DataDir "workspace-upgrade-$script:RestoreNonce.ready") -Force -ErrorAction SilentlyContinue
    $script:RestoreNonce = $null
}

function Start-App {
    # Rollback also makes a last-resort restart attempt from finally. Never
    # launch an unknown mixture of app, host and runner after a failed copy.
    if (-not (Test-Hashes $InstallDir $OldHashes) -and -not (Test-Hashes $InstallDir $NewHashes)) {
        Write-Log 'refusing to start an unverified installation'
        return $false
    }
    $exe = Join-Path $InstallDir $script:ExeName
    $script:LinkSince = (Get-Date).AddSeconds(-1)
    Write-Log "starting $exe via explorer"
    Start-Process -FilePath (Join-Path $env:WINDIR 'explorer.exe') -ArgumentList "`"$exe`""
    $up = Wait-Until { @(Get-MainProcesses).Count -gt 0 } $AppStartTimeoutSec
    # After the app, so that the worker finds a desktop and waits. Without one it takes over the connection.
    Start-BootService
    if (-not $up) { Write-Log 'app did not start'; return $false }
    $true
}

function Wait-Quiet {
    Write-Log "waiting for $QuietSec s without transient swarmterm.exe helpers"
    $deadline = (Get-Date).AddSeconds($QuietTimeoutSec)
    $since = Get-Date
    while ((Get-Date) -lt $deadline) {
        if (@(Get-TransientHelpers).Count -gt 0) { $since = Get-Date }
        elseif (((Get-Date) - $since).TotalSeconds -ge $QuietSec) { return $true }
        Start-Sleep -Milliseconds 250
    }
    $false
}

# Silent install without /R: the app is started by Start-App afterwards, never as the installer's child.
function Invoke-Installer([string]$Path, [string]$Expected) {
    if ((Get-Sha256 $Path) -ne $Expected) { throw "installer hash mismatch: $Path" }
    Write-Log "running $Path /S"
    $p = Start-Process -FilePath $Path -ArgumentList '/S' -PassThru
    if (-not $p.WaitForExit($InstallerTimeoutSec * 1000)) {
        Write-Log "installer still running after $InstallerTimeoutSec s, killing it"
        try { Stop-Process -Id $p.Id -Force } catch { }
        return $false
    }
    Write-Log "installer exit code $($p.ExitCode)"
    $p.ExitCode -eq 0
}

function Backup-State([string]$Dir) {
    $files = Join-Path $Dir 'install'
    New-Item -ItemType Directory -Path $files -Force | Out-Null
    foreach ($n in @($OldHashes.Keys) + 'uninstall.exe') {
        Copy-Item -LiteralPath (Join-Path $InstallDir $n) -Destination $files
    }
    if (-not (Test-Hashes $files $OldHashes)) { throw 'backup does not match rollback payload' }
    foreach ($n in $script:BootFiles) {
        $boot = Join-Path $InstallDir $n
        if (Test-Path -LiteralPath $boot) {
            $copy = Join-Path $files $n
            New-Item -ItemType Directory -Force -Path (Split-Path $copy) | Out-Null
            Copy-Item -LiteralPath $boot -Destination $copy
        }
    }
    $cred = Join-Path $DataDir 'remote-control.bin'
    Copy-Item -LiteralPath $cred -Destination (Join-Path $Dir 'remote-control.bin')
    # Start menu and desktop shortcuts share a file name: back them up by position.
    for ($i = 0; $i -lt $Shortcuts.Count; $i++) {
        if (Test-Path -LiteralPath $Shortcuts[$i]) { Copy-Item -LiteralPath $Shortcuts[$i] -Destination (Join-Path $Dir "shortcut-$i.lnk") }
    }
    & reg.exe export $UninstallKey (Join-Path $Dir 'uninstall-key.reg') /y | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'reg export uninstall key failed' }
    & reg.exe export $ProductKey (Join-Path $Dir 'product-key.reg') /y | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'reg export product key failed' }
    $manifest = [ordered]@{}
    foreach ($f in Get-ChildItem -LiteralPath $files -File -Recurse) {
        $relative = [IO.Path]::GetRelativePath($files, $f.FullName)
        $manifest[$relative] = Get-Sha256 $f.FullName
        if ($manifest[$relative] -ne (Get-Sha256 (Join-Path $InstallDir $relative))) { throw "backup copy differs: $relative" }
    }
    $manifest['remote-control.bin'] = Get-Sha256 (Join-Path $Dir 'remote-control.bin')
    if ($manifest['remote-control.bin'] -ne (Get-Sha256 $cred)) { throw 'credential backup differs' }
    $manifest | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Dir 'backup-manifest.json') -Encoding utf8
    Write-Log "backup done: $($manifest.Keys -join ', ')"
}

# Restores the backed-up credential when it is missing or differs; a changed file is kept aside.
function Restore-Credential {
    $cred = Join-Path $DataDir 'remote-control.bin'
    $backup = Join-Path $script:RunDir 'remote-control.bin'
    $want = Get-Sha256 $backup
    if (-not $want) { Add-Step 'no credential backup to restore'; return }
    $have = Get-Sha256 $cred
    if ($have -eq $want) { return }
    if ($have) { Move-Item -LiteralPath $cred -Destination "$cred.changed-$(Get-Date -Format 'HHmmssfff')"; Add-Step 'credential differed, kept aside' }
    Copy-Item -LiteralPath $backup -Destination $cred
    if ((Get-Sha256 $cred) -ne $want) { throw 'credential restore verify failed' }
    Add-Step 'credential restored from backup'
}

function Restore-State([string]$Dir) {
    Stop-App
    Move-ExeAside 'failed'
    $files = Join-Path $Dir 'install'
    $manifest = Get-Content -LiteralPath (Join-Path $Dir 'backup-manifest.json') -Raw | ConvertFrom-Json -AsHashtable
    if (-not (Test-Hashes $files $OldHashes)) { throw 'backup does not match rollback payload' }
    # The worker refuses to run with an app of another version, so these files go back with the app.
    $names = @($OldHashes.Keys) + 'uninstall.exe'
    foreach ($n in $script:BootFiles) {
        if (Test-Path -LiteralPath (Join-Path $files $n)) { $names += $n }
        else { Remove-Item -LiteralPath (Join-Path $InstallDir $n) -Force -ErrorAction SilentlyContinue }
    }
    foreach ($name in $names) {
        $f = Get-Item -LiteralPath (Join-Path $files $name)
        $dest = Join-Path $InstallDir $name
        New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
        $deadline = (Get-Date).AddSeconds(60)
        while ($true) {
            try { Copy-Item -LiteralPath $f.FullName -Destination $dest -Force -ErrorAction Stop; break }
            catch {
                if ((Get-Date) -ge $deadline) { throw }
                Write-Log "copy $($f.Name) retry: $($_.Exception.Message)"
                if (Test-Path -LiteralPath $dest) { try { Move-Item -LiteralPath $dest -Destination "$dest.locked-$(Get-Date -Format 'HHmmssfff')" } catch { } }
                Start-Sleep -Milliseconds 500
            }
        }
        if ((Get-Sha256 $dest) -ne $manifest[$name]) { throw "restore verify failed: $($f.Name)" }
    }
    for ($i = 0; $i -lt $Shortcuts.Count; $i++) {
        $b = Join-Path $Dir "shortcut-$i.lnk"
        if ((Test-Path -LiteralPath $b) -and -not (Test-Path -LiteralPath $Shortcuts[$i])) { Copy-Item -LiteralPath $b -Destination $Shortcuts[$i] }
    }
    foreach ($r in 'uninstall-key.reg', 'product-key.reg') {
        & reg.exe import (Join-Path $Dir $r) 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { Write-Log "reg import $r failed ($LASTEXITCODE)" }
    }
    Write-Log "files restored, registry version now $(Get-InstalledVersion)"
    Restore-Credential   # last, so a credential error cannot skip the shortcut and registry restore
}

# ---------------------------------------------------------------- preflight

function Test-Preflight {
    $errors = [System.Collections.Generic.List[string]]::new()
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    if (([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        $errors.Add('running elevated; run as the normal user')
    }
    if ((Get-SessionId) -eq 0) { $errors.Add('running before sign-in; an upgrade needs the desktop. Sign in first') }
    if ((Get-BootService) -and -not (Test-BootContract (Join-Path $InstallDir $script:ExeName))) {
        $errors.Add('the installed build does not know the service of Remote before sign-in, so it cannot be the way back; run RemoteBoot.ps1 -Mode Disable first')
    }
    $v = Get-InstalledVersion
    if ($v -ne $OldVersion) { $errors.Add("installed version is '$v', expected $OldVersion") }
    if (-not (Test-Hashes $InstallDir $OldHashes)) { $errors.Add("installed files do not match the $OldVersion build of the rollback installer") }
    if (@(Get-AsideExes).Count) { $errors.Add('renamed-aside exe from an earlier run is present') }
    if ((Get-Sha256 $Installer) -ne $InstallerSha256) { $errors.Add("new installer missing or hash mismatch: $Installer") }
    if ((Get-Sha256 $RollbackInstaller) -ne $RollbackInstallerSha256) { $errors.Add("rollback installer missing or hash mismatch: $RollbackInstaller") }
    if (-not (Test-Path -LiteralPath (Join-Path $DataDir 'remote-control.bin'))) { $errors.Add('remote-control.bin missing') }
    $mains = @(Get-MainProcesses)
    if ($mains.Count -ne 1) { $errors.Add("expected 1 main swarmterm.exe, found $($mains.Count)") }
    $script:GatewayIps = @(Resolve-GatewayIps)
    $script:LinkSince = [datetime]::MinValue
    if (-not $script:GatewayIps) { $errors.Add("cannot resolve $GatewayHost") }
    else {
        $n = @(Get-LinkConnections).Count
        # Exactly one socket: the desktop WebSocket. More could be previews of other sites on the same server,
        # which would make the post-install check ambiguous.
        if ($n -ne 1) { $errors.Add("expected exactly 1 app connection to the gateway, found $n") }
    }
    if (-not (Test-Gateway)) { $errors.Add('gateway did not answer 401 on /api/devices') }
    $script:PanePids = @(Get-PanePids)
    Write-Log "pane processes now: $($script:PanePids.Count) ($(@($script:PanePids | ForEach-Object Id) -join ','))"
    $drive = (Get-Item -LiteralPath $RunRoot).PSDrive
    if ($drive.Free -lt 500MB) { $errors.Add('less than 500 MB free for backups') }
    if (-not (Get-Process -Name RustDesk -ErrorAction SilentlyContinue)) { Write-Log 'WARNING: RustDesk is not running (fallback access)' }
    foreach ($e in $errors) { Write-Log "PREFLIGHT FAIL: $e" }
    if ($errors.Count -eq 0) { Write-Log "preflight ok (gateway $($script:GatewayIps -join ','))" }
    $errors.Count -eq 0
}

# ---------------------------------------------------------------- flows

# Writes every effective script parameter (given or default, after hash resolution) to <Dir>\params.json.
function Save-RunParams([string]$Dir) {
    New-Item -ItemType Directory -Path $Dir -Force | Out-Null
    $common = [System.Management.Automation.PSCmdlet]::CommonParameters + [System.Management.Automation.PSCmdlet]::OptionalCommonParameters
    $out = [ordered]@{}
    foreach ($n in (Get-Command -Name $script:ScriptPath).Parameters.Keys) {
        if ($common -contains $n -or $script:InvocationParams -contains $n) { continue }
        $out[$n] = Get-Variable -Name $n -ValueOnly
    }
    $f = Join-Path $Dir 'params.json'
    $out | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $f -Encoding utf8
    $f
}

function Register-UpgradeTask {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { throw "task '$TaskName' already exists" }
    $runFor = Join-Path $RunRoot ("run-" + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    $paramFile = Save-RunParams $runFor
    $pwsh = (Get-Process -Id $PID).Path
    $taskArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$($script:ScriptPath)`" -Mode Run -RunDir `"$runFor`" -ParamFile `"$paramFile`""
    $action = New-ScheduledTaskAction -Execute $pwsh -Argument $taskArgs -WorkingDirectory (Split-Path $script:ScriptPath)
    $at = (Get-Date).AddSeconds($DelaySeconds)
    $trigger = New-ScheduledTaskTrigger -Once -At $at
    $user = "$env:USERDOMAIN\$env:USERNAME"
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
        -ExecutionTimeLimit (New-TimeSpan -Hours 3) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
    Write-Log "scheduled task '$TaskName' for $($at.ToString('HH:mm:ss')) as $user, run dir $runFor"
    $runFor
}

function Invoke-Rollback([string]$Reason) {
    if ($script:RollbackStarted) { Write-Log "rollback already ran; not starting another ($Reason)"; return }
    $script:RollbackStarted = $true
    try { Invoke-RollbackSteps $Reason }
    catch {
        Write-Log "UNEXPECTED in rollback: $($_.Exception.Message)"
        try { if (-not @(Get-MainProcesses)) { Start-App | Out-Null } } catch { }
        Write-Result 'rollback-failed' "upgrade failed ($Reason); rollback hit an error: $($_.Exception.Message)"
    }
}

function Invoke-RollbackSteps([string]$Reason) {
    Add-Step "rollback: $Reason"
    try {
        Restore-State $script:RunDir
        if (-not (Test-Hashes $InstallDir $OldHashes) -or (Get-InstalledVersion) -ne $OldVersion) {
            throw 'restored installation does not match rollback version and payload'
        }
        Add-Step "restored $OldVersion files"
        if (Start-App) {
            if ((Wait-LinkUp (Get-Date).AddSeconds($RollbackLinkTimeoutSec)) -and (Test-LinkStable 20 -Reconnects 2)) {
                Remove-AsideExes
                Write-Result 'rolled-back' "upgrade failed ($Reason); $OldVersion restored, link up"
                return
            }
        }
        Add-Step 'no link after file restore'
    } catch {
        Add-Step "file restore error: $($_.Exception.Message)"
    }
    $oldInPlace = Test-Hashes $InstallDir $OldHashes
    if ($oldInPlace -and -not @(Get-MainProcesses)) { Start-App | Out-Null }
    if ($oldInPlace -and @(Get-MainProcesses) -and -not (Test-Gateway)) {
        # The old build is in place and running but the gateway is down: reinstalling cannot help.
        Write-Result 'rollback-failed' "upgrade failed ($Reason); $OldVersion restored and running, gateway unreachable: outage, retry later"
        return
    }
    try {
        Add-Step 'running rollback installer'
        Stop-App
        Move-ExeAside 'failed'
        $ok = Invoke-Installer $RollbackInstaller $RollbackInstallerSha256
        Add-Step "rollback installer ok=$ok"
        Restore-Credential
        if ($ok -and (Test-Hashes $InstallDir $OldHashes) -and (Get-InstalledVersion) -eq $OldVersion -and (Start-App) -and
            (Wait-LinkUp (Get-Date).AddSeconds($RollbackLinkTimeoutSec)) -and (Test-LinkStable 20 -Reconnects 2)) {
            Remove-AsideExes
            Write-Result 'rolled-back-installer' "upgrade failed ($Reason); pilot reinstalled, link up"
            return
        }
    } catch {
        Add-Step "rollback installer error: $($_.Exception.Message)"
    }
    if (-not @(Get-MainProcesses)) { Start-App | Out-Null }
    Write-Result 'rollback-failed' "upgrade failed ($Reason) and rollback did not bring the link back"
}

function Install-New {
    for ($attempt = 1; $attempt -le 2; $attempt++) {
        Add-Step "install attempt $attempt"
        $script:Changed = $true
        Stop-App
        Move-ExeAside 'pre-upgrade'
        $ok = $false
        try { $ok = Invoke-Installer $Installer $InstallerSha256 } catch { Add-Step "installer error: $($_.Exception.Message)" }
        if ($ok -and (Get-BootService) -and -not (Test-BootContract (Join-Path $InstallDir $script:ExeName))) {
            Add-Step "$NewVersion does not know the service of Remote before sign-in"
            return $false
        }
        if ($ok -and (Test-Hashes $InstallDir $NewHashes) -and (Get-InstalledVersion) -eq $NewVersion) { return $true }
        Add-Step "attempt $attempt failed: ok=$ok newFiles=$(Test-Hashes $InstallDir $NewHashes) version=$(Get-InstalledVersion)"
    }
    $false
}

function Invoke-Upgrade {
    Add-Step 'backup'
    Backup-State $script:RunDir
    if (-not (Wait-Quiet)) { Write-Result 'aborted-not-quiet' 'no quiet moment without hook helpers; nothing changed'; return }
    if (-not (Install-New)) { return Invoke-Rollback "installer did not produce $NewVersion" }
    Request-WorkspaceRestore
    if (-not (Start-App)) { return Invoke-Rollback 'new app did not start' }
    $appStart = Get-Date
    Add-Step 'new app started'
    # Renderer health: without a link by the deadline the app is killed before the host's keep deadline.
    if (-not (Wait-LinkUp $appStart.AddSeconds($FirstLinkDeadlineSec))) {
        Stop-App
        return Invoke-Rollback "no link within $FirstLinkDeadlineSec s of the new app's start (gateway 401: $(Test-Gateway))"
    }
    if (-not (Test-LinkStable $LinkStableSec)) { return Invoke-Rollback 'link not stable' }
    $wait = $appStart.AddSeconds($KeepCheckSec) - (Get-Date)
    if ($wait.TotalSeconds -gt 0) { Start-Sleep -Milliseconds ([int]$wait.TotalMilliseconds) }
    $alive = @(Get-AlivePanes)
    Add-Step "pane processes alive after keep deadline: $($alive.Count) of $($script:PanePids.Count)"
    $aliveIds = @($alive | ForEach-Object { $_.Id })
    foreach ($m in @($script:PanePids | Where-Object { $aliveIds -notcontains $_.Id })) { Add-Step "WARNING: pane process $($m.Id) is gone" }
    if ($script:PanePids.Count -gt 0 -and $alive.Count -eq 0) { return Invoke-Rollback 'all panes closed: the new renderer did not report keep' }
    if (-not (Test-Path -LiteralPath (Join-Path $DataDir 'remote-control.bin'))) { return Invoke-Rollback 'credential deleted after connect' }
    if (-not (Test-WorkspaceRestore $alive.Count)) {
        return Invoke-Rollback 'desktop did not verify workspace restore and pane reattachment'
    }
    Clear-WorkspaceRestore
    Add-Step "waiting up to $ConfirmMinutes min for $(Join-Path $script:RunDir 'confirmed')"
    $script:AwaitingSince = Get-Date
    Write-Result 'awaiting-confirmation' "$NewVersion running, link up; waiting for the user"
    $deadline = (Get-Date).AddMinutes($ConfirmMinutes)
    $confirm = Join-Path $script:RunDir 'confirmed'
    while ((Get-Date) -lt $deadline) {
        # Only a file written after awaiting-confirmation counts.
        if ((Test-Path -LiteralPath $confirm) -and (Get-Item -LiteralPath $confirm).LastWriteTime -gt $script:AwaitingSince) {
            if (-not (Test-Hashes $InstallDir $NewHashes) -or (Get-InstalledVersion) -ne $NewVersion) {
                return Invoke-Rollback 'installation changed while waiting for confirmation'
            }
            Add-Step 'user confirmed'
            Remove-AsideExes
            Write-Result 'upgraded' "$NewVersion installed, remote confirmed by the user"
            return
        }
        Start-Sleep -Seconds 5
    }
    Invoke-Rollback "no user confirmation within $ConfirmMinutes min"
}

function Invoke-Main {
    if (-not $script:RunDir) { $script:RunDir = Join-Path $RunRoot (Get-Date -Format 'yyyyMMdd-HHmmss') }
    New-Item -ItemType Directory -Path $script:RunDir -Force | Out-Null
    $script:LogFile = Join-Path $script:RunDir 'upgrade.log'
    Write-Log "mode $Mode, pid $PID, session $(Get-SessionId), run dir $($script:RunDir)"
    $lockPath = Join-Path $RunRoot 'upgrade.lock'
    $lock = $null
    $scheduled = $false
    try {
        # Exclusive handle (share None); the file is deleted when the handle closes or the process dies.
        try { $lock = [IO.FileStream]::new($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose) }
        catch {
            Write-Log "another run holds $lockPath; this run does nothing"
            # Never overwrite the result of a run that owns this folder.
            if (-not (Test-Path -LiteralPath (Join-Path $script:RunDir 'result.json')) -and
                -not (Test-Path -LiteralPath (Join-Path $script:RunDir 'backup-manifest.json'))) {
                Write-Result 'aborted-lock-held' "another upgrade run holds $lockPath; nothing changed"
            }
            return
        }
        Resolve-ExpectedHashes
        if (-not (Test-Preflight)) { Write-Result 'aborted-preflight' 'preflight failed; nothing changed'; return }
        switch ($Mode) {
            'DryRun' { Backup-State $script:RunDir; Write-Result 'dry-run-ok' 'preflight and backup ok; nothing changed' }
            'Schedule' {
                if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
                    Write-Result 'aborted-preflight' "task '$TaskName' already exists (left over from an earlier run, it will not fire again); remove it first. Nothing changed"
                    return
                }
                $d = Register-UpgradeTask; $scheduled = $true; Write-Result 'scheduled' "task '$TaskName' in $DelaySeconds s, run dir $d" }
            'Run' { Invoke-Upgrade }
        }
    } catch {
        Write-Log "UNEXPECTED: $($_.Exception.Message) at $($_.InvocationInfo.PositionMessage)"
        if ($Mode -eq 'Run' -and $script:Changed) {
            Invoke-Rollback "unexpected error: $($_.Exception.Message)"
        } elseif ($Mode -eq 'Schedule' -and ($scheduled -or (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue))) {
            Write-Result 'schedule-error' "error after the task was registered (it will run): $($_.Exception.Message)"
        } else {
            Write-Result 'aborted-preflight' "unexpected error before any change: $($_.Exception.Message)"
        }
    } finally {
        if ($lock) {
            Clear-WorkspaceRestore
            try { if ($Mode -eq 'Run' -and $script:Changed -and @(Get-MainProcesses).Count -eq 0) { Start-App | Out-Null } } catch { }
            # Also after an error between the two. The service itself checks what it starts.
            try { if ($Mode -eq 'Run' -and $script:Changed) { Start-BootService } } catch { }
            $lock.Dispose()
        }
        # The task is left registered (it never triggers again); the lead removes it after reading the result.
    }
}

if ($Mode -ne 'Library') { Invoke-Main }
