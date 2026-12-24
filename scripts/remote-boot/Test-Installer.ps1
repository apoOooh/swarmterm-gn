#Requires -Version 7.0
# Compiles the installer hooks into a tiny installer and runs it against a temporary folder.
# Needs the NSIS that `tauri build` downloads, and `npm run remote:boot:build`.
param([string]$MakeNsis = (Join-Path $env:LOCALAPPDATA 'tauri\NSIS\makensis.exe'))
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
function Assert-Hook($Test) { if (!$Test) { throw "Installer assertion failed at $($MyInvocation.ScriptLineNumber)" } }
if (!(Test-Path $MakeNsis)) { throw "No makensis at $MakeNsis. Pass -MakeNsis or run a Tauri installer build first." }
$root = Join-Path ([IO.Path]::GetTempPath()) ('boot-nsis-' + [guid]::NewGuid())
$hooks = Join-Path $PSScriptRoot '..\..\src-tauri\nsis\hooks.nsh' | Resolve-Path

function New-Setup([string]$Id, [string]$Name) {
    $script = Join-Path $root "$Name.nsi"
    # The parts of Tauri's template that the hooks use, in its order.
    Set-Content $script @"
Unicode true
RequestExecutionLevel user
SilentInstall silent
SilentUnInstall silent
!include LogicLib.nsh
!define SWARMTERM_BOOT_DATA "$root\data"
!define SWARMTERM_BOOT_POLLS 3
!include "$hooks"
!define BUNDLEID "$Id"
!define MAINBINARYNAME "swarmterm"
!define MAINBINARYSRCPATH "$root\bin\swarmterm.exe"
Name "fixture"
OutFile "$root\$Name.exe"
InstallDir "$root\$Name"
Section Install
  SetOutPath `$INSTDIR
  !insertmacro NSIS_HOOK_PREINSTALL
  !insertmacro NSIS_HOOK_POSTINSTALL
  WriteUninstaller "`$INSTDIR\uninstall.exe"
SectionEnd
Section Uninstall
  !insertmacro NSIS_HOOK_PREUNINSTALL
SectionEnd
"@
    & $MakeNsis /V2 /WX $script | Out-Host
    if ($LASTEXITCODE) { throw 'makensis failed' }
    Join-Path $root "$Name.exe"
}
function Invoke-Setup([string]$Path, [string[]]$Arguments = @('/S')) {
    $process = Start-Process $Path -ArgumentList $Arguments -PassThru
    if (!$process.WaitForExit(60000)) { $process.Kill(); throw 'Fixture installer hangs' }
    Assert-Hook ($process.ExitCode -eq 0)
}

try {
    $null = New-Item -ItemType Directory "$root\bin", "$root\data"
    foreach ($name in 'host', 'task') { Set-Content "$root\bin\swarmterm-$name.exe" 'fixture' }
    $running = "$root\data\remote-boot.running"
    $stop = "$root\data\remote-boot.stop"
    $setup = New-Setup 'com.apooooh.swarmterm.gn' 'standard'
    $bundle = "$root\standard\swarmterm-boot.mjs"

    # No supervisor, or the leftover of one after a power loss: no waiting, nothing left behind.
    Set-Content $running ''
    Invoke-Setup $setup
    Assert-Hook ((Test-Path $bundle) -and !(Test-Path $running) -and !(Test-Path $stop))

    # A live one is asked to stop and is waited for.
    $job = Start-ThreadJob -ArgumentList $running, $stop {
        param($running, $stop)
        $file = [IO.File]::Open($running, 'Create', 'Write', 'None')
        'ready'
        while (![IO.File]::Exists($stop)) { Start-Sleep -Milliseconds 20 }
        $file.Dispose()
        'stopped'
    }
    while ($job.Output -notcontains 'ready') { Start-Sleep -Milliseconds 20 }
    Invoke-Setup $setup
    Assert-Hook ((Receive-Job $job -Wait) -contains 'stopped')
    Assert-Hook (!(Test-Path $running) -and !(Test-Path $stop))

    # One that never answers cannot block the installation for good.
    $held = [IO.File]::Open($running, 'Create', 'Write', 'None')
    try { Invoke-Setup $setup } finally { $held.Dispose() }
    Assert-Hook (!(Test-Path $stop))

    # `_?=` keeps the uninstaller in place, so its end can be awaited.
    Invoke-Setup "$root\standard\uninstall.exe" '/S', "_?=$root\standard"
    Assert-Hook (!(Test-Path $bundle) -and !(Test-Path $running))

    # Corp has no Remote, so neither the file nor the wait.
    Set-Content $running ''
    Invoke-Setup (New-Setup 'com.apooooh.swarmterm.gn.corp' 'corp')
    Assert-Hook ((Test-Path "$root\corp\swarmterm-host.exe") -and !(Test-Path "$root\corp\swarmterm-boot.mjs") -and (Test-Path $running))
    'PASS installer hooks'
} finally {
    if ((Split-Path $root -Leaf) -match '^boot-nsis-[a-f0-9-]{36}$') { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
}
