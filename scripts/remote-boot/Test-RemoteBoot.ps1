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
$run = [scriptblock]::Create($isolated)
$install = Join-Path $root 'App & Host'
$profilePath = Join-Path $root 'com.apooooh.swarmterm.gn'
$out = Join-Path $root 'xml'
$config = Join-Path $profilePath 'remote-boot.json'
$pair = Join-Path $profilePath 'remote-control.bin'
try {
    $null = New-Item -ItemType Directory -Path $install,$profilePath
    foreach ($n in 'swarmterm.exe','swarmterm-host.exe','swarmterm-boot.mjs','node.exe','codex.exe','claude.exe') {
        Set-Content -LiteralPath (Join-Path $install $n) -Value 'fixture'
    }
    $params = @{InstallDirectory=$install; OutputDirectory=$out; Node=(Join-Path $install 'node.exe'); Codex=(Join-Path $install 'codex.exe')}
    $null = & $run @params
    Assert-Boot (!(Test-Path $out) -and !(Test-Path $config))
    $blocked = $false
    try { & $run @params -Mode Stage } catch { $blocked = $true }
    Assert-Boot ($blocked -and !(Test-Path $out))
    Set-Content -LiteralPath $pair -Value 'private-fixture'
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
        Assert-Boot ($task.Settings.ExecutionTimeLimit -eq 'PT0S')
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
    $blocked = $false
    try { & $run -Mode Disable } catch { $blocked = $true }
    Assert-Boot ($blocked -and (Test-Path $config))
    Set-Content -LiteralPath (Join-Path $profilePath 'remote-boot.bin') -Value 'snapshot'
    Set-Content -LiteralPath (Join-Path $profilePath 'remote-boot.pending') -Value 'guard'
    Set-Content -LiteralPath (Join-Path $profilePath 'remote-boot.tmp') -Value 'partial'
    & $run -Mode Disable -ConfirmDisable
    Assert-Boot (!(Test-Path (Join-Path $profilePath 'remote-boot.pending')) -and !(Test-Path (Join-Path $profilePath 'remote-boot.tmp')))
    Assert-Boot (!(Test-Path $config) -and (Test-Path $pair) -and !(Test-Path (Join-Path $profilePath 'remote-boot.bin')))
    'PASS isolated Remote Boot config and in-memory Task Scheduler XML.'
} finally {
    if ((Split-Path $root -Leaf) -match '^boot-[a-f0-9-]{36}$' -and
        (Split-Path $root -Parent) -eq [IO.Path]::GetTempPath().TrimEnd('\')) {
        Remove-Item -LiteralPath $root -Force -Recurse
    }
}
