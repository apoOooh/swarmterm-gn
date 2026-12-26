#Requires -Version 7.0
# Inspect the NSIS archive without launching the installer. Compare every
# shipped executable against the exact release files scanned by CI.
param(
    [Parameter(Mandatory)][string]$SetupPath,
    [Parameter(Mandatory)][string]$ReleaseVersion,
    [string]$BinaryDir = (Join-Path $PSScriptRoot '../../src-tauri/target/release'),
    [string]$SevenZipPath = '7z',
    # The bundle of Remote before sign-in. Leave it out for Corp, which must contain nothing of it.
    [string]$BootBundle
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../remote-upgrade/Upgrade-Swarmterm.ps1') -Mode Library -SevenZip $SevenZipPath -Shortcuts @()
$payloadHashes = Get-PayloadHashes $SetupPath
Assert-PayloadHashes $ReleaseVersion $payloadHashes
foreach ($name in $payloadHashes.Keys) {
    $expected = Get-Sha256 (Join-Path $BinaryDir $name)
    # Tauri restores the generic marker on disk after creating the NSIS archive.
    # Derive the exact packaged hash without changing the release executable.
    if ($expected -and $name -eq $script:ExeName -and $expected -ne $payloadHashes[$name]) {
        $bytes = [IO.File]::ReadAllBytes((Join-Path $BinaryDir $name))
        $marker = '__TAURI_BUNDLE_TYPE_VAR_UNK'
        $text = [Text.Encoding]::ASCII.GetString($bytes)
        $index = $text.IndexOf($marker, [StringComparison]::Ordinal)
        if ($index -lt 0 -or $index -ne $text.LastIndexOf($marker, [StringComparison]::Ordinal)) {
            throw 'Missing or ambiguous Tauri bundle type marker'
        }
        [Text.Encoding]::ASCII.GetBytes('NSS').CopyTo($bytes, $index + $marker.Length - 3)
        $expected = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
    }
    if (-not $expected -or $expected -ne $payloadHashes[$name]) {
        throw "$name in the installer does not match the release binary"
    }
    Write-Output "$expected  $name"
}

$temp = Join-Path ([IO.Path]::GetTempPath()) ('swarmterm-boot-' + [guid]::NewGuid().ToString('n'))
try {
    & $SevenZipPath x -y "-o$temp" $SetupPath @script:BootFiles | Out-Null
    if ($LASTEXITCODE) { throw "7-Zip could not read $SetupPath" }
    foreach ($name in $script:BootFiles) {
        $packed = Get-Sha256 (Join-Path $temp $name)
        if (-not $BootBundle) {
            if ($packed) { throw "$name must not be in this edition" }
            continue
        }
        $built = if ($name -like '*.mjs') { $BootBundle }
        elseif ($name.StartsWith('boot-runtime\')) { Join-Path (Split-Path $BootBundle) $name }
        else { Join-Path $BinaryDir $name }
        if (-not $packed -or $packed -ne (Get-Sha256 $built)) { throw "$name in the installer does not match the build" }
        Write-Output "$packed  $name"
    }
} finally { Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue }
# The service starts only an app that carries this marker, and Corp must never be started by it.
if ([bool]$BootBundle -ne (Test-BootContract (Join-Path $BinaryDir $script:ExeName))) {
    throw "$script:ExeName has the wrong start contract for this edition"
}
