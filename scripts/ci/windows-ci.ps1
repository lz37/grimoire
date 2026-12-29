# Windows-hosted verification. setup uses the runner's Git, PowerShell and MSVC.
param([Parameter(Mandatory)][string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = (Resolve-Path -LiteralPath "$PSScriptRoot\..\..").Path
Set-Location -LiteralPath $root
$out = [IO.Path]::GetFullPath($OutputDirectory, $root)
$relative = [IO.Path]::GetRelativePath($root, $out)
if (-not [IO.Path]::IsPathRooted($relative) -and $relative -notlike '..\*') {
    throw 'Place archive outputs outside the checkout.'
}

function Invoke-Dev {
    & "$PSHOME\pwsh.exe" -NoLogo -NoProfile -File "$root\scripts\windows\dev.ps1" @args
}

& "$PSHOME\pwsh.exe" -NoLogo -NoProfile -File scripts/windows/setup.ps1 -SkipMachine
& "$PSHOME\pwsh.exe" -NoLogo -NoProfile -File scripts/windows/doctor.ps1
Invoke-Dev cargo clippy --locked -p weaved -p magehand -p familiar-kernel --all-targets '--' '-D' 'warnings'
Invoke-Dev cargo test --locked -p magehand -p weaved -p familiar-kernel
Invoke-Dev "$root\scripts\windows\package.ps1" $out

$unpacked = Join-Path $env:RUNNER_TEMP "unpacked $([char]0x63A7)$([char]0x5236) $env:GITHUB_RUN_ATTEMPT"
$null = New-Item -ItemType Directory -Path $unpacked
$identity = Get-Content -LiteralPath $env:GRIMOIRE_CANDIDATE -Raw | ConvertFrom-Json
foreach ($product in 'weaved', 'grimoire') {
    $dir = Join-Path $unpacked $product
    [IO.Compression.ZipFile]::ExtractToDirectory("$out\$product-windows-x64.zip", $dir)
    foreach ($file in 'LICENSE', 'THIRD_PARTY_NOTICES.md') {
        if (!(Test-Path -LiteralPath "$dir\$file" -PathType Leaf)) { throw "Missing $product/$file" }
    }
    $build = Get-Content -LiteralPath "$dir\build.json" -Raw | ConvertFrom-Json
    if ($build.commit -ne $env:GITHUB_SHA -or $build.version -ne $identity.version) {
        throw "Unexpected source identity for $product"
    }
}

$node = Join-Path $unpacked 'weaved'
foreach ($item in 'node.exe', 'node_modules', 'grimoire-controller.cmd', 'launch.mjs') {
    if (Test-Path -LiteralPath "$node\$item") { throw "Controller content in node ZIP: $item" }
}
& "$node\weaved.exe" --version
$null = (& "$node\weaved.exe" identity $node) | ConvertFrom-Json

$env:DSH_HOME = Join-Path $unpacked 'state'
Set-Location -LiteralPath "$unpacked\grimoire"
if ((& .\node.exe --version) -ne "v$($identity.node)") { throw 'Unexpected bundled Node version.' }
if (!(Test-Path -LiteralPath 'node_modules\dsh-grimoire\lib\kernel\familiar-kernel.exe')) {
    throw 'Missing Windows kernel.'
}
# --help never invokes dsh. Use its actual headless entry and both package exports.
$config = (& .\grimoire-controller.cmd headless --dump-config) -join "`n"
if ($config -notmatch 'dsh-grimoire') { throw 'Host did not compose Grimoire.' }
& .\node.exe --input-type=module --eval "await import('dsh-grimoire'); await import('dsh-scribe')"
Write-Host "Verified unpacked Windows archives for $($identity.version)"
