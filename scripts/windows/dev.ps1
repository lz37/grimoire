# Start a fresh process so the caller keeps its PATH, DSH_HOME and working directory.
$ErrorActionPreference = 'Stop'
$pwsh = Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe'
if (-not (Test-Path -LiteralPath $pwsh)) {
    $pwsh = Get-Command pwsh.exe -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1 -ExpandProperty Source
    if (-not $pwsh) { throw 'PowerShell 7 is missing. Run scripts\windows\setup.ps1 first.' }
}
& $pwsh -NoLogo -NoProfile -File "$PSScriptRoot\environment.ps1" @args
exit $LASTEXITCODE
