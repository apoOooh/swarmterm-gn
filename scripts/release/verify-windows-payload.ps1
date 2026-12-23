#Requires -Version 7.0
# Inspect the NSIS archive without launching the installer. Compare every
# shipped executable against the exact release files scanned by CI.
param(
    [Parameter(Mandatory)][string]$SetupPath,
    [Parameter(Mandatory)][string]$ReleaseVersion,
    [string]$BinaryDir = (Join-Path $PSScriptRoot '../../src-tauri/target/release'),
    [string]$SevenZipPath = '7z'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../remote-upgrade/Upgrade-Swarmterm.ps1') -Mode Library -SevenZip $SevenZipPath -Shortcuts @()
$payloadHashes = Get-PayloadHashes $SetupPath
Assert-PayloadHashes $ReleaseVersion $payloadHashes
foreach ($name in $script:Payload) {
    $expected = Get-Sha256 (Join-Path $BinaryDir $name)
    if (-not $expected -or $expected -ne $payloadHashes[$name]) {
        throw "$name in the installer does not match the release binary"
    }
    Write-Output "$expected  $name"
}
