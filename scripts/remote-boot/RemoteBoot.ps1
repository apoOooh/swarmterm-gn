# Windows PowerShell 5.1+ or PowerShell 7. Windows asks for the password itself; this script never sees it.
[CmdletBinding(SupportsShouldProcess, ConfirmImpact='Medium')]
param(
    [ValidateSet('Plan','Stage','Install','Disable')][string]$Mode = 'Plan',
    [string]$InstallDirectory = (Join-Path $env:LOCALAPPDATA 'Swarmterm GN'),
    [string]$Node,
    [string]$Codex,
    [string]$Claude,
    [string]$OutputDirectory,
    [int]$StopTimeoutSec = 90,
    [switch]$ConfirmDisable
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-BootFile([string]$Path, [string]$Name) {
    if ($Path -notmatch '^[A-Za-z]:\\' -or $Path.Contains('%') -or
        [IO.Path]::GetFileName($Path) -ine $Name) {
        throw "Provide a local absolute path to $Name."
    }
    $file = Get-Item -LiteralPath $Path
    if ($file -isnot [IO.FileInfo] -or !$file.Length) { throw "Missing or empty $Name." }
    return $file.FullName
}

function New-BootDefinition([bool]$Background) {
    $escaped = [Security.SecurityElement]::Escape($exe)
    $folder = [Security.SecurityElement]::Escape([IO.Path]::GetDirectoryName($exe))
    if ($Background) {
        $trigger = '<BootTrigger><Enabled>true</Enabled><Delay>PT30S</Delay></BootTrigger>'
        $logon = 'Password'
        $arguments = '<Arguments>--remote-boot</Arguments>'
        $restart = '<RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>'
    } else {
        $trigger = "<LogonTrigger><Enabled>true</Enabled><UserId>$sid</UserId></LogonTrigger>"
        $logon = 'InteractiveToken'
        $arguments = ''
        $restart = ''
    }
    return @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Swarmterm GN Remote ($logon) for $sid</Description></RegistrationInfo>
  <Triggers>$trigger</Triggers>
  <Principals><Principal id="Owner"><UserId>$sid</UserId><LogonType>$logon</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
    $restart
  </Settings>
  <Actions Context="Owner"><Exec><Command>$escaped</Command>$arguments<WorkingDirectory>$folder</WorkingDirectory></Exec></Actions>
</Task>
"@
}

function Write-NewBootFile($Path, $Text, $Encoding) {
    $bytes = $Encoding.GetPreamble() + $Encoding.GetBytes($Text)
    $stream = [IO.File]::Open($Path, 'CreateNew', 'Write', 'None')
    try { $stream.Write($bytes, 0, $bytes.Length) }
    finally { $stream.Dispose() }
}

# The supervisor holds remote-boot.running open until it has handed its
# sessions over and ended. The file can be deleted only when none runs.
function Stop-BootWorker {
    if (![IO.Directory]::Exists($dir)) { return }
    $running = Join-Path $dir 'remote-boot.running'
    $stop = Join-Path $dir 'remote-boot.stop'
    $end = [DateTime]::UtcNow.AddSeconds($StopTimeoutSec)
    try {
        while ($true) {
            try { [IO.File]::Delete($running); return }
            catch [IO.IOException], [UnauthorizedAccessException] { }
            if ([DateTime]::UtcNow -ge $end) { throw 'The background worker did not stop in time. Nothing was removed. Try again.' }
            # Repeated: a supervisor that has just started removes older requests.
            try { [IO.File]::WriteAllBytes($stop, [byte[]]@()) } catch [IO.IOException], [UnauthorizedAccessException] { }
            Start-Sleep -Milliseconds 500
        }
    } finally { [IO.File]::Delete($stop) }
}

# The definition of a task, or nothing if there is none. schtasks reports a
# missing task and any other failure alike, so ask the service itself.
function Get-BootTask([string]$Name) {
    $service = New-Object -ComObject 'Schedule.Service'
    $service.Connect()
    try { return $service.GetFolder('\').GetTask($Name).Xml }
    catch {
        if ($_.Exception.GetBaseException().HResult -eq 0x80070002) { return }
        throw "Cannot check the task '$Name'. Nothing was changed. $($_.Exception.Message)"
    }
}

# Bind the actual operation to the signed-in user's known folder, never
# the service account, an environment override or a supplied profile.
$owner = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $owner.User.Value
if ($owner.IsSystem -or !$owner.IsAuthenticated -or ![Environment]::UserInteractive) {
    throw 'Run this helper in the paired user desktop.'
}
$dir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'com.apooooh.swarmterm.gn'
$config = Join-Path $dir 'remote-boot.json'
$admin = ([Security.Principal.WindowsPrincipal]$owner).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$tasks = [ordered]@{ 'Swarmterm GN Boot' = 'Swarmterm-Boot.xml'; 'Swarmterm GN Desktop' = 'Swarmterm-Desktop.xml' }
if ($Mode -eq 'Plan') {
    "Owner $($owner.Name) ($sid). No writes or task registration."
    "Stage requires the matching Swarmterm build, Node 24+, and direct codex.exe or claude.exe paths."
    "Stage creates $config and two task XML files in a new output directory."
    "Install registers both from an administrator console of the same user. Windows asks for the password once."
    "Boot runs after 30 seconds with a password logon and limited rights."
    "Desktop takeover runs at owner sign-in. No password is stored by this helper."
    "Use only after pairing, opting into startup workspaces and arranging independent recovery."
    return
}

if ($Mode -eq 'Disable') {
    if (!$ConfirmDisable) { throw 'This removes both tasks and the startup configuration. Specify -ConfirmDisable.' }
    # Only an administrator sees every task. Without that a remaining one could look like none.
    if (!$admin) { throw 'Disable needs an administrator console. Open one as the user who set this up.' }
    $present = @($tasks.Keys | Where-Object {
        $xml = Get-BootTask $_
        if ($xml -and !$xml.Contains("<UserId>$sid</UserId>")) {
            throw "'$_' belongs to another user. Run Disable as that user. Nothing was changed."
        }
        $xml
    })
    if ($PSCmdlet.ShouldProcess($dir, 'Stop the worker and remove both tasks and the startup configuration')) {
        Stop-BootWorker
        $left = @()
        foreach ($name in $present) {
            $null = & schtasks.exe /Delete /TN $name /F
            if ($LASTEXITCODE) { $left += $name }
        }
        # A desktop that is open keeps its lock files. They mean nothing without the rest.
        foreach ($name in 'remote-boot.json','remote-boot.bin','remote-boot.pending','remote-boot.tmp','remote-boot.status',
                'boot-quit','boot-quit.tmp','boot-drained.json','boot-owner.lock','boot-desktop.lock','boot-worker.lock','boot-ready.lock') {
            $path = Join-Path $dir $name
            try { [IO.File]::Delete($path) }
            catch [IO.IOException], [UnauthorizedAccessException] { if ($name -notlike '*.lock') { throw } }
        }
        if ($left) { throw "Startup is off, but these tasks remain: $($left -join ', '). Run Disable again." }
        'Remote before sign-in is off. The pairing is unchanged.'
    }
    return
}

if ($Mode -eq 'Install') {
    if (![IO.File]::Exists($config)) { throw 'Stage first.' }
    if (!$OutputDirectory) { throw 'Specify the -OutputDirectory used with Stage.' }
    if (!$admin) { throw 'A task that starts with Windows needs an administrator console. Open one as this same user.' }
    # Another administrator's console has another profile and another pairing.
    foreach ($file in $tasks.Values) {
        $xml = [IO.File]::ReadAllText((Join-Path $OutputDirectory $file))
        if (!$xml.Contains("<UserId>$sid</UserId>")) { throw "$file belongs to another user." }
    }
    foreach ($name in $tasks.Keys) { if (Get-BootTask $name) { throw "'$name' exists already. Use Disable first." } }
    if ($PSCmdlet.ShouldProcess($owner.Name, 'Register both tasks')) {
        foreach ($name in $tasks.Keys) {
            $arguments = @('/Create', '/TN', $name, '/XML', (Join-Path $OutputDirectory $tasks[$name]))
            # The asterisk makes schtasks ask on the console.
            if ($tasks[$name] -eq 'Swarmterm-Boot.xml') { $arguments += '/RU', $owner.Name, '/RP', '*' }
            & schtasks.exe @arguments
            if ($LASTEXITCODE) { throw "Could not register '$name'. Run Disable to clean up." }
        }
        'Both tasks are registered. Keep another way into this PC until you have tested a restart.'
    }
    return
}

if (!$OutputDirectory -or [IO.Directory]::Exists($OutputDirectory)) { throw 'Choose a new -OutputDirectory.' }
if (!$Codex -and !$Claude) { throw 'Supply -Codex or -Claude or both.' }
$exe = Get-BootFile (Join-Path $InstallDirectory 'swarmterm.exe') 'swarmterm.exe'
foreach ($name in 'swarmterm-host.exe','swarmterm-boot.mjs') {
    $null = Get-BootFile (Join-Path $InstallDirectory $name) $name
}
$settings = [ordered]@{ node = Get-BootFile $Node 'node.exe' }
# The worker is built for Node 24. An older one would fail only after a restart.
if ((Get-Item -LiteralPath $settings.node).VersionInfo.FileMajorPart -lt 24) {
    throw 'This node.exe is older than Node 24 or has no version. Install Node 24 or later and specify its node.exe.'
}
if ($Codex) { $settings.codex = Get-BootFile $Codex 'codex.exe' }
if ($Claude) { $settings.claude = Get-BootFile $Claude 'claude.exe' }
$null = Get-BootFile (Join-Path $dir 'remote-control.bin') 'remote-control.bin'
if ([IO.File]::Exists($config) -or [IO.File]::Exists((Join-Path $dir 'remote-boot.bin'))) {
    throw 'Existing boot state found. Disable it explicitly before staging again.'
}
if ($OutputDirectory -notmatch '^[A-Za-z]:\\') { throw 'Use an absolute local output path.' }
if ($PSCmdlet.ShouldProcess($dir, "Create config and export task definitions to $OutputDirectory")) {
    $out = New-Item -ItemType Directory -Path $OutputDirectory
    Write-NewBootFile (Join-Path $out.FullName 'Swarmterm-Boot.xml') (New-BootDefinition $true) ([Text.Encoding]::Unicode)
    Write-NewBootFile (Join-Path $out.FullName 'Swarmterm-Desktop.xml') (New-BootDefinition $false) ([Text.Encoding]::Unicode)
    Write-NewBootFile $config ($settings | ConvertTo-Json -Compress) ([Text.UTF8Encoding]::new($false))
    'Staged only. No tasks registered. Restart Swarmterm, check that Remote is paired, then run Install.'
}
