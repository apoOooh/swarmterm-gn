#Requires -Version 7.0
# No scheduled tasks, registry, network, running panes or real installers.
# Archives contain only generated text. Exercise the same extraction, backup,
# verification, retry, restore and rollback paths as Upgrade-Swarmterm.ps1.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ('swarmterm-payload-tests-' + [guid]::NewGuid().ToString('n'))
$verify = Join-Path $PSScriptRoot '../release/verify-windows-payload.ps1'
. (Join-Path $PSScriptRoot 'Upgrade-Swarmterm.ps1') -Mode Library -Shortcuts @() -InstallDir (Join-Path $root 'install') -DataDir (Join-Path $root 'data') -RunDir (Join-Path $root 'run') -RunRoot $root -UninstallKey fake-version -ProductKey fake-product

function Assert-True([bool]$Value, [string]$Label) { if (-not $Value) { throw "fixture failed: $Label" } }
function Assert-Rejected([scriptblock]$Operation, [string]$Label) {
    try { & $Operation | Out-Null } catch { return }
    throw "unexpectedly accepted: $Label"
}
function New-Package([string]$Name, [bool]$Runner) {
    $source = Join-Path $root $Name
    New-Item -ItemType Directory -Path $source | Out-Null
    foreach ($n in $script:Payload) {
        if (-not $Runner -and $n -eq $script:RunnerName) { continue }
        Set-Content -LiteralPath (Join-Path $source $n) -Value "$Name-$n"
    }
    # The fixture also contains a decoy with the expected name below the root.
    $nested = New-Item -ItemType Directory -Path (Join-Path $source 'nested')
    Set-Content -LiteralPath (Join-Path $nested.FullName $script:RunnerName) -Value 'decoy'
    Compress-Archive -Path "$source/*" -DestinationPath "$source.zip"
    "$source.zip"
}
function Install-Fixture([string]$Archive, [string]$Version) {
    & $SevenZip x -y "-o$InstallDir" $Archive $script:Payload 2>&1 | Out-Null
    if ($LASTEXITCODE) { throw 'fixture extraction failed' }
    Set-Content -LiteralPath (Join-Path $InstallDir 'uninstall.exe') -Value $Version
    $script:Installed = $Version
}

# These stand-ins are in this script's scope only.
function reg.exe($Operation, $Key, $Path) {
    if ($Operation -eq 'export') { Set-Content -LiteralPath $Path -Value $script:Installed }
    elseif ($Operation -eq 'import') { $script:Installed = Get-Content -LiteralPath $Key }
    else { throw 'unexpected registry operation' }
    $script:LASTEXITCODE = 0
}
function Get-InstalledVersion { $script:Installed }
# These generated legacy packages predate Remote before sign-in. Keep the
# simulated machine independent of the workstation's installed service.
function Get-BootService { $null }
function Stop-App { }
function Start-App { $true }
function Get-MainProcesses { }
function Wait-Quiet { $true }
function Get-AlivePanes { @() }
function Test-Gateway { throw 'unexpected gateway probe' }
function Test-Link { $true }
function Wait-LinkUp { $true }
function Test-LinkStable { $true }
function Invoke-Installer([string]$Path, [string]$Expected) {
    Assert-True ((Get-Sha256 $Path) -eq $Expected) 'installer hash'
    if ($Path -eq $RollbackInstaller) {
        Install-Fixture $Path $OldVersion
    } else {
        Install-Fixture $Path $NewVersion
        if ($script:Damage -eq 'missing') { Remove-Item -LiteralPath $runner }
        if ($script:Damage -eq 'corrupt') { Set-Content -LiteralPath $runner -Value 'corrupt' }
    }
    return $true
}
try {
    New-Item -ItemType Directory -Path $root, $InstallDir, $DataDir | Out-Null
    Set-Content -LiteralPath (Join-Path $DataDir 'remote-control.bin') -Value 'fake'
    $runner = Join-Path $InstallDir $script:RunnerName
    Set-Content -LiteralPath "$runner.old", "$runner.locked-123" -Value 'cleanup-test'
    Remove-AsideExes
    Assert-True ((Test-Path -LiteralPath "$runner.old") -and -not (Test-Path -LiteralPath "$runner.locked-123")) 'exact cleanup names'
    $legacy = New-Package '1.35.13' $false
    $first = New-Package '1.35.14' $true
    New-Package '1.35.15' $true | Out-Null
    $legacyHashes = Get-PayloadHashes $legacy
    $firstHashes = Get-PayloadHashes $first
    Assert-PayloadHashes '1.35.13' $legacyHashes
    Assert-PayloadHashes '1.35.14' $firstHashes
    Assert-Rejected { Assert-PayloadHashes '1.35.14' $legacyHashes } 'missing runner hash'
    Assert-Rejected { Assert-PayloadHashes '1.35.13' $firstHashes } 'unexpected legacy runner'
    $bad = $firstHashes.Clone()
    $bad[$script:RunnerName] = 'invalid'
    Assert-Rejected { Assert-PayloadHashes '1.35.14' $bad } 'malformed explicit digest'
    $binaryDir = Join-Path $root '1.35.14'
    & $verify -SetupPath $first -ReleaseVersion '1.35.14' -BinaryDir $binaryDir
    Assert-Rejected { & $verify -SetupPath $legacy -ReleaseVersion '1.35.14' -BinaryDir $binaryDir } 'nested decoy'
    # Remote before sign-in: exactly the built files and an app the service may start in Standard, nothing in Corp.
    $bundle = Join-Path $root 'swarmterm-boot.mjs'
    $service = Join-Path $root 'swarmterm-boot-service.exe'
    Set-Content -LiteralPath $bundle -Value 'worker'
    Set-Content -LiteralPath $service -Value 'service'
    Copy-Item -LiteralPath $service -Destination $binaryDir
    Assert-Rejected { & $verify -SetupPath $first -ReleaseVersion '1.35.14' -BinaryDir $binaryDir -BootBundle $bundle } 'missing worker'
    $withWorker = Join-Path $root 'worker.zip'
    Copy-Item -LiteralPath $first -Destination $withWorker
    Compress-Archive -LiteralPath $bundle -DestinationPath $withWorker -Update
    Assert-Rejected { & $verify -SetupPath $withWorker -ReleaseVersion '1.35.14' -BinaryDir $binaryDir -BootBundle $bundle } 'missing service'
    Compress-Archive -LiteralPath $service -DestinationPath $withWorker -Update
    Assert-Rejected { & $verify -SetupPath $withWorker -ReleaseVersion '1.35.14' -BinaryDir $binaryDir -BootBundle $bundle } 'app without the start contract'
    $marked = Join-Path $binaryDir $script:ExeName
    $plain = [IO.File]::ReadAllBytes($marked)
    Add-Content -LiteralPath $marked -Value 'swarmterm-remote-boot-contract:1;'
    Compress-Archive -LiteralPath $marked -DestinationPath $withWorker -Update
    Assert-Rejected { & $verify -SetupPath $withWorker -ReleaseVersion '1.35.14' -BinaryDir $binaryDir -BootBundle $bundle } 'missing private runtime'
    $runtime = New-Item -ItemType Directory -Path (Join-Path $root 'boot-runtime')
    Set-Content (Join-Path $runtime 'node.exe') 'test runtime'
    Set-Content (Join-Path $runtime 'LICENSE.txt') 'test notices'
    Compress-Archive -LiteralPath $runtime.FullName -DestinationPath $withWorker -Update
    & $verify -SetupPath $withWorker -ReleaseVersion '1.35.14' -BinaryDir $binaryDir -BootBundle $bundle
    Set-Content (Join-Path $runtime 'node.exe') 'different runtime'
    Assert-Rejected { & $verify -SetupPath $withWorker -ReleaseVersion '1.35.14' -BinaryDir $binaryDir -BootBundle $bundle } 'changed private runtime'
    Set-Content (Join-Path $runtime 'node.exe') 'test runtime'
    Assert-Rejected { & $verify -SetupPath $withWorker -ReleaseVersion '1.35.14' -BinaryDir $binaryDir } 'worker in Corp'
    Set-Content -LiteralPath $bundle -Value 'other build'
    Assert-Rejected { & $verify -SetupPath $withWorker -ReleaseVersion '1.35.14' -BinaryDir $binaryDir -BootBundle $bundle } 'worker of another build'
    [IO.File]::WriteAllBytes($marked, $plain)
    Set-Content -LiteralPath (Join-Path $binaryDir $script:RunnerName) -Value 'changed'
    Assert-Rejected { & $verify -SetupPath $first -ReleaseVersion '1.35.14' -BinaryDir $binaryDir } 'package differs from release runner'

    foreach ($OldVersion in '1.35.13', '1.35.14') {
        $NewVersion = if ($OldVersion -eq '1.35.13') { '1.35.14' } else { '1.35.15' }
        $RollbackInstaller = Join-Path $root "$OldVersion.zip"
        $Installer = Join-Path $root "$NewVersion.zip"
        $RollbackInstallerSha256 = Get-Sha256 $RollbackInstaller
        $InstallerSha256 = Get-Sha256 $Installer
        $OldHashes = @{}
        $NewHashes = $legacyHashes
        Assert-Rejected { Resolve-ExpectedHashes } 'two explicit hashes on a new installer'
        $NewHashes = @{}
        Resolve-ExpectedHashes
        Install-Fixture $RollbackInstaller $OldVersion
        Assert-True (Test-Hashes $InstallDir $OldHashes) 'initial files'
        Set-Content -LiteralPath $runner -Value 'unexpected'
        Assert-True (-not (Test-Hashes $InstallDir $OldHashes)) 'reject wrong or unexpected installed runner'
        Remove-Item -LiteralPath $runner
        Install-Fixture $RollbackInstaller $OldVersion
        foreach ($case in 'missing', 'corrupt', 'restore', 'installer') {
            $script:Damage = $case
            $script:RunDir = Join-Path $root "$OldVersion-$case"
            $script:Steps.Clear()
            $script:RollbackStarted = $false
            Backup-State $script:RunDir
            $saved = Join-Path $script:RunDir 'install'
            Assert-True (Test-Hashes $saved $OldHashes) 'backup contents'
            $ok = Install-New
            Assert-True ($ok -eq ($case -in 'restore', 'installer')) "install $case"
            if ($case -eq 'installer') {
                $damage = if ($OldHashes.ContainsKey($script:RunnerName)) { $script:RunnerName } else { $script:ExeName }
                Set-Content -LiteralPath (Join-Path $saved $damage) -Value 'broken-backup'
            }
            Invoke-Rollback 'injected fixture failure'
            $result = Get-Content -LiteralPath (Join-Path $script:RunDir 'result.json') -Raw | ConvertFrom-Json -AsHashtable
            $expected = if ($case -eq 'installer') { 'rolled-back-installer' } else { 'rolled-back' }
            Assert-True ($result.outcome -eq $expected) "outcome $expected"
            Assert-True (Test-Hashes $InstallDir $OldHashes) 'exact previous payload'
            Assert-True ($result.installedHashes[$script:RunnerName] -eq $OldHashes[$script:RunnerName]) 'reported original runner'
            Assert-True (@(Get-AsideExes).Count -eq 0) 'no orphaned executables'
            "verified $OldVersion -> $NewVersion $case"
        }

        # Simulate the user's confirmation after the link check. All filesystem
        # operations, verification and the final result are the real upgrade path.
        $script:Damage = ''
        $script:RunDir = Join-Path $root "$OldVersion-success"
        $script:Steps.Clear()
        $script:RollbackStarted = $false
        $KeepCheckSec = 0
        $ConfirmMinutes = 0.1
        New-Item -ItemType Directory -Path $script:RunDir | Out-Null
        $confirmed = New-Item -ItemType File -Path (Join-Path $script:RunDir 'confirmed')
        $confirmed.LastWriteTime = (Get-Date).AddSeconds(30)
        Invoke-Upgrade
        $result = Get-Content -LiteralPath (Join-Path $script:RunDir 'result.json') -Raw | ConvertFrom-Json -AsHashtable
        Assert-True ($result.outcome -eq 'upgraded') 'successful upgrade'
        Assert-True (Test-Hashes $InstallDir $NewHashes) 'new payload'
        Assert-True ($result.installedHashes[$script:RunnerName] -eq $NewHashes[$script:RunnerName]) 'reported new runner'
        Assert-True (@(Get-AsideExes).Count -eq 0) 'no old runner left aside'
        "verified $OldVersion -> $NewVersion success"
    }
} finally {
    # Only the fresh, private GUID directory created above.
    if ((Split-Path $root -Leaf) -match '^swarmterm-payload-tests-[a-f0-9]{32}$' -and
        (Split-Path $root -Parent) -eq [IO.Path]::GetTempPath().TrimEnd('\', '/')) {
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}
