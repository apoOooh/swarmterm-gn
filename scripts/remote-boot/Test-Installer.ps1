#Requires -Version 7.0
# Compiles the installer hooks into a tiny installer and runs it against a temporary folder and a stand-in for
# sc.exe, so no service of this PC is touched.
# Needs the NSIS that `tauri build` downloads, and `npm run remote:boot:build`.
param([string]$MakeNsis = (Join-Path $env:LOCALAPPDATA 'tauri\NSIS-3.13\makensis.exe'))
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
function Assert-Hook($Test) { if (!$Test) { throw "Installer assertion failed at $($MyInvocation.ScriptLineNumber)" } }
if (!(Test-Path $MakeNsis)) { throw "No makensis at $MakeNsis. Pass -MakeNsis or run a Tauri installer build first." }
$root = Join-Path ([IO.Path]::GetTempPath()) ('boot-nsis-' + [guid]::NewGuid())
$hooks = Join-Path $PSScriptRoot '..\..\src-tauri\nsis\hooks.nsh' | Resolve-Path

function New-Setup([string]$Id, [string]$Name) {
    $script = Join-Path $root "$Name.nsi"
    # The parts of Tauri's template that the hooks use, in its order. `cancel` stands for its question about a
    # running app, which comes right after the first hook.
    Set-Content $script @"
Unicode true
RequestExecutionLevel user
SilentInstall silent
SilentUnInstall silent
!include LogicLib.nsh
!define SWARMTERM_BOOT_DATA "$root\data"
!define SWARMTERM_BOOT_POLLS 3
!define SWARMTERM_BOOT_SC "$root\sc.exe"
!macro SWARMTERM_READ_RUN
  StrCpy `$0 ""
  `${If} `${FileExists} "$root\run"
    StrCpy `$0 '`$\"`$INSTDIR\swarmterm.exe`$\"'
  `${EndIf}
!macroend
!macro SWARMTERM_RESTORE_RUN
  FileOpen `$0 "$root\run" w
  FileClose `$0
!macroend
!macro SWARMTERM_QUERY_RUNNING
  FileOpen `$0 "$root\state" r
  FileRead `$0 `$1
  FileClose `$0
  `${If} `$1 == "running"
    StrCpy `$SwarmtermBootWasRunning 1
  `${EndIf}
!macroend
!include "$hooks"
; Exercise the actual layout without unpacking a 90 MB runtime on every
; service transition. Release verification compares the full binaries.
!undef SWARMTERM_RUNTIME_SRC
!define SWARMTERM_RUNTIME_SRC "$root\bin"
!define BUNDLEID "$Id"
!define MAINBINARYNAME "swarmterm"
!define MAINBINARYSRCPATH "$root\bin\swarmterm.exe"
Name "fixture"
OutFile "$root\$Name.exe"
InstallDir "$root\placeholder"
!macro CANCEL
  `${If} `${FileExists} "$root\cancel"
    Abort
  `${EndIf}
!macroend
Var PreviousInstallDir
Var UninstallExitCode
!ifmacrodef NSIS_HOOK_PREFINISHPAGE
  !insertmacro NSIS_HOOK_PREFINISHPAGE
!endif
Function GetPreviousInstallLocation
  StrCpy `$PreviousInstallDir "$root\$Name"
FunctionEnd
Section Install
  ; Tauri skips the registered directory lookup when /D= supplies a path.
  `${If} `$INSTDIR == "$root\placeholder"
    Call GetPreviousInstallLocation
    StrCpy `$INSTDIR `$PreviousInstallDir
  `${EndIf}
  !ifdef MUI_CUSTOMFUNCTION_GUIINIT
    Call `${MUI_CUSTOMFUNCTION_GUIINIT}
  !endif
  ; Default upgrade runs the previous uninstaller in a separate process.
  `${If} `${FileExists} "$root\upgrade"
    ExecWait '"`$INSTDIR\uninstall.exe" /S _?=`$INSTDIR' `$UninstallExitCode
    `${If} `$UninstallExitCode != "0"
      Abort
    `${EndIf}
  `${EndIf}
  SetOutPath `$INSTDIR
  !insertmacro NSIS_HOOK_PREINSTALL
  !insertmacro CANCEL
  !insertmacro NSIS_HOOK_POSTINSTALL
  WriteUninstaller "`$INSTDIR\uninstall.exe"
SectionEnd
Section Uninstall
  !insertmacro NSIS_HOOK_PREUNINSTALL
  !insertmacro CANCEL
  Delete "$root\run"
  !ifmacrodef NSIS_HOOK_POSTUNINSTALL
    !insertmacro NSIS_HOOK_POSTUNINSTALL
  !endif
SectionEnd
"@
    & $MakeNsis /V2 /WX $script | Out-Host
    if ($LASTEXITCODE) { throw 'makensis failed' }
    Join-Path $root "$Name.exe"
}
# Returns what the service was asked, in order.
function Invoke-Setup([string]$Path, [string]$State, [string[]]$Arguments = @('/S'), [int]$Code = 0) {
    Set-Content "$root\state" $State -NoNewline
    Set-Content "$root\calls" '' -NoNewline
    $process = Start-Process $Path -ArgumentList $Arguments -PassThru
    if (!$process.WaitForExit(60000)) { $process.Kill(); throw 'Fixture installer hangs' }
    Assert-Hook ($process.ExitCode -eq $Code)
    (Get-Content "$root\calls") -join ' '
}
function Get-State { Get-Content "$root\state" -Raw }

try {
    $null = New-Item -ItemType Directory "$root\bin", "$root\data"
    foreach ($name in 'host', 'task', 'boot-service') { Set-Content "$root\bin\swarmterm-$name.exe" 'fixture' }
    Set-Content "$root\bin\node.exe" 'fixture'
    Set-Content "$root\bin\LICENSE.txt" 'fixture notices'
    # Answers like sc.exe. The state file holds: absent, foreign, stopped, running, starting or stuck.
    Set-Content "$root\sc.cs" @'
using System; using System.IO;
class Sc {
    static int Main(string[] a) {
        string dir = AppDomain.CurrentDomain.BaseDirectory, state = File.ReadAllText(dir + "state");
        bool held = File.Exists(dir + @"data\remote-boot.hold");
        if (a.Length != 2 || a[1] != "SwarmtermGNBoot") return 1;
        File.AppendAllText(dir + "calls", a[0] + (held ? "+hold" : "") + "\n");
        if (state == "absent") return 1060;
        if (a[0] == "query") return 0;
        if (state == "foreign") return 5;
        if (a[0] == "start") { File.WriteAllText(dir + "state", "running"); return 0; }
        if (state == "starting") { File.WriteAllText(dir + "state", "running"); return 1061; }
        if (state == "stopped") return 1062;
        if (state == "stuck") return 0;
        File.WriteAllText(dir + "state", "stopped");
        return 0;
    }
}
'@
    & "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo "/out:$root\sc.exe" "$root\sc.cs" | Out-Host
    Assert-Hook (Test-Path "$root\sc.exe")
    $running = "$root\data\remote-boot.running"
    $hold = "$root\data\remote-boot.hold"
    $setup = New-Setup 'com.apooooh.swarmterm.gn' 'standard'
    $files = 'boot-runtime\node.exe', 'boot-runtime\LICENSE.txt', 'swarmterm-boot.mjs', 'swarmterm-boot-service.exe', 'swarmterm-host.exe', 'swarmterm-task.exe'

    # Not set up, with the leftover of a power loss: no waiting, nothing left behind, nothing started.
    Set-Content $running ''
    Assert-Hook ((Invoke-Setup $setup 'absent') -eq 'query stop')
    foreach ($name in $files) { Assert-Hook (Test-Path "$root\standard\$name") }
    Assert-Hook (!(Test-Path $running) -and !(Test-Path $hold))

    # A running one is stopped behind the hold, its worker is waited for, and it runs again afterwards.
    $job = Start-ThreadJob -ArgumentList $running, "$root\state" {
        param($running, $state)
        $file = [IO.File]::Open($running, 'Create', 'Write', 'None')
        'ready'
        while ([IO.File]::ReadAllText($state) -ne 'stopped') { Start-Sleep -Milliseconds 20 }
        Start-Sleep -Milliseconds 300
        $file.Dispose()
        'ended'
    }
    Set-Content "$root\state" 'running' -NoNewline
    while ($job.Output -notcontains 'ready') { Start-Sleep -Milliseconds 20 }
    Assert-Hook ((Invoke-Setup $setup 'running') -match '^query( stop\+hold){2,} start$')
    Assert-Hook ((Receive-Job $job -Wait) -contains 'ended')
    Assert-Hook ((Get-State) -eq 'running' -and !(Test-Path $running) -and !(Test-Path $hold))
    Assert-Hook ((Invoke-Setup $setup 'starting') -eq 'query stop+hold stop+hold stop+hold start')

    # One that was stopped before stays so, and another user's is left alone.
    foreach ($state in 'stopped', 'foreign') {
        Assert-Hook ((Invoke-Setup $setup $state) -eq 'query stop+hold')
        Assert-Hook ((Get-State) -eq $state -and !(Test-Path $hold))
    }
    # An upgrade script has its own hold, has stopped the service and starts it itself. The hold stays, renewed.
    Set-Content $hold ''
    (Get-Item $hold).LastWriteTime = (Get-Date).AddHours(-1)
    Assert-Hook ((Invoke-Setup $setup 'stopped') -eq 'query+hold stop+hold')
    Assert-Hook ((Test-Path $hold) -and ((Get-Date) - (Get-Item $hold).LastWriteTime).TotalMinutes -lt 5)
    Remove-Item $hold
    # A hold left by an aborted run does not keep a running service stopped: the installer owns the restart.
    Set-Content $hold ''
    (Get-Item $hold).LastWriteTime = (Get-Date).AddHours(-1)
    Assert-Hook ((Invoke-Setup $setup 'running') -match '^query\+hold( stop\+hold){2,} start$')
    Assert-Hook ((Get-State) -eq 'running' -and !(Test-Path $hold))

    # One that never ends cannot block the installation for good.
    Assert-Hook ((Invoke-Setup $setup 'stuck') -match ' start$')
    Assert-Hook (!(Test-Path $hold))

    # Cancelled: the service of the version that stays runs again.
    Set-Content "$root\cancel" ''
    Assert-Hook ((Invoke-Setup $setup 'running' -Code 2) -match ' start$')
    Assert-Hook ((Get-State) -eq 'running' -and !(Test-Path $hold))
    # `_?=` keeps the uninstaller in place, so its end can be awaited.
    $uninstall = "$root\standard\uninstall.exe"
    Assert-Hook ((Invoke-Setup $uninstall 'running' '/S', "_?=$root\standard" 2) -match ' start$')
    foreach ($name in $files) { Assert-Hook (Test-Path "$root\standard\$name") }
    Remove-Item "$root\cancel"
    # Tauri removes the Run entry on uninstall-first. Only the opted-in
    # installation gets its entry back. The two processes share no variables.
    Set-Content "$root\upgrade" ''
    Set-Content "$root\data\remote-boot.json" '{}'
    Set-Content "$root\run" ''
    $null = Invoke-Setup $setup 'running'
    Assert-Hook ((Get-State) -eq 'running' -and !(Test-Path $hold))
    Assert-Hook (Test-Path "$root\run")
    $null = Invoke-Setup $setup 'running' '/S', "/D=$root\standard"
    Assert-Hook ((Get-State) -eq 'running' -and !(Test-Path $hold))
    Assert-Hook (Test-Path "$root\run")
    $null = Invoke-Setup $setup 'stopped'
    Assert-Hook ((Get-State) -eq 'stopped' -and (Test-Path "$root\run"))
    Remove-Item "$root\run"
    $null = Invoke-Setup $setup 'stopped'
    Assert-Hook (!(Test-Path "$root\run"))
    Remove-Item "$root\data\remote-boot.json"
    Set-Content "$root\run" ''
    $null = Invoke-Setup $setup 'absent'
    Assert-Hook (!(Test-Path "$root\run"))
    Remove-Item "$root\upgrade"
    $null = Invoke-Setup $uninstall 'running' '/S', "_?=$root\standard"
    foreach ($name in $files) { Assert-Hook (!(Test-Path "$root\standard\$name")) }
    Assert-Hook ((Get-State) -eq 'stopped' -and !(Test-Path $running))

    Assert-Hook (!(Test-Path "$root\standard\boot-runtime"))
    # Corp has no Remote, so neither the files nor the service.
    Set-Content $running ''
    Assert-Hook (!(Invoke-Setup (New-Setup 'com.apooooh.swarmterm.gn.corp' 'corp') 'running'))
    Assert-Hook ((Test-Path "$root\corp\swarmterm-host.exe") -and !(Test-Path "$root\corp\swarmterm-boot*") -and (Test-Path $running))
    Assert-Hook (!(Test-Path "$root\corp\boot-runtime"))
    'PASS installer hooks'
} finally {
    if ((Split-Path $root -Leaf) -match '^boot-nsis-[a-f0-9-]{36}$') { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
}
