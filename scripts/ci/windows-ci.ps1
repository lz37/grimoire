# Native code tests and packaging use the runner's Git, PowerShell and MSVC.
param([string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = (Resolve-Path -LiteralPath "$PSScriptRoot\..\..").Path
Set-Location -LiteralPath $root
if ($OutputDirectory) {
    $out = [IO.Path]::GetFullPath($OutputDirectory, $root)
    $relative = [IO.Path]::GetRelativePath($root, $out)
    if (-not [IO.Path]::IsPathRooted($relative) -and $relative -notlike '..\*') {
        throw 'Place archive outputs outside the checkout.'
    }
}

function Invoke-Dev {
    & "$PSHOME\pwsh.exe" -NoLogo -NoProfile -File "$root\scripts\windows\dev.ps1" @args
}

& "$PSHOME\pwsh.exe" -NoLogo -NoProfile -File scripts/windows/setup.ps1 -SkipMachine
& "$PSHOME\pwsh.exe" -NoLogo -NoProfile -File scripts/windows/doctor.ps1
Invoke-Dev cargo clippy --locked -p weaved -p magehand -p familiar-kernel --all-targets '--' '-D' 'warnings'
Invoke-Dev cargo test --locked -p magehand -p weaved -p familiar-kernel
if ($OutputDirectory) { Invoke-Dev "$root\scripts\windows\package.ps1" $out }
