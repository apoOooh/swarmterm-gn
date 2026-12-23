# Windows PowerShell 5.1+ or PowerShell 7. No task registration or password handling.
[CmdletBinding(SupportsShouldProcess, ConfirmImpact='Medium')]
param(
    [ValidateSet('Plan','Stage','Disable')][string]$Mode = 'Plan',
    [string]$InstallDirectory = (Join-Path $env:LOCALAPPDATA 'Swarmterm GN'),
    [string]$Node,
    [string]$Codex,
    [string]$Claude,
    [string]$OutputDirectory,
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

# Bind the actual operation to the signed-in user's known folder, never
# the service account, an environment override or a supplied profile.
$owner = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $owner.User.Value
if ($owner.IsSystem -or !$owner.IsAuthenticated -or ![Environment]::UserInteractive) {
    throw 'Run this helper in the paired user desktop.'
}
$dir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'com.apooooh.swarmterm.gn'
$config = Join-Path $dir 'remote-boot.json'
if ($Mode -eq 'Plan') {
    "Owner $($owner.Name) ($sid). No writes or task registration."
    "Stage requires the matching Swarmterm build, Node 24+, and direct codex.exe or claude.exe paths."
    "Stage creates $config and two task XML files in a new output directory."
    "Import manually in Task Scheduler. Boot runs after 30 seconds with Password and limited rights."
    "Desktop takeover runs at owner sign-in. No password is stored by this helper."
    "Use only after pairing, opting into startup workspaces and arranging independent recovery."
    return
}

if ($Mode -eq 'Disable') {
    if (!$ConfirmDisable) { throw 'Disable both imported tasks first, then specify -ConfirmDisable.' }
    if ($PSCmdlet.ShouldProcess($dir, 'Remove Remote boot config and encrypted boot snapshot')) {
        foreach ($name in 'remote-boot.json','remote-boot.bin','remote-boot.pending','remote-boot.tmp') {
            $path = Join-Path $dir $name
            if ([IO.File]::Exists($path)) { [IO.File]::Delete($path) }
        }
        'Config removed. This does not stop running processes or remove registered tasks.'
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
    'Staged only. No tasks registered. Restart the matching desktop and verify a fresh boot snapshot and paired Remote before importing.'
}
