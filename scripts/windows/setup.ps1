# Run from Windows PowerShell or PowerShell 7. Only WinGet provisions machine tools.
param([switch]$SkipMachine)

$ErrorActionPreference = 'Stop'
if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw 'Use 64-bit PowerShell on x64 Windows.' }
if (-not $SkipMachine) {
    $file = Join-Path $PSScriptRoot '..\..\.config\configuration.winget'
    winget.exe configure -f $file --accept-configuration-agreements --disable-interactivity
    if ($LASTEXITCODE -ne 0) { throw "WinGet configuration failed ($LASTEXITCODE)." }
}

& "$PSScriptRoot\dev.ps1" -Install
exit $LASTEXITCODE
