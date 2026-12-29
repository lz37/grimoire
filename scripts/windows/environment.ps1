# Internal entry point for dev.ps1. Only setup requests installation.
$command = $args[0]

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot\..\..").Path
Set-Location -LiteralPath $root
. "$PSScriptRoot\portable.ps1"

function Invoke-Checked {
    param([string]$Program)
    & $Program @args
    if ($LASTEXITCODE -ne 0) { throw "$Program failed ($LASTEXITCODE)." }
}

function Read-Pin($File, $Pattern) {
    if ((Get-Content -LiteralPath $File -Raw) -notmatch $Pattern) {
        throw "Cannot read the version pin from $File."
    }
    return $Matches[1]
}

$package = Get-Content -LiteralPath package.json -Raw | ConvertFrom-Json
$portable = @{
    ToolsRoot = Join-Path $env:LOCALAPPDATA 'Grimoire\toolchains'
    NodeVersion = $package.engines.node
    PnpmVersion = $package.devEngines.packageManager.version
    WasmVersion = Read-Pin 'Cargo.toml' '(?m)^wasm-bindgen\s*=\s*"=([\d.]+)"'
}
$paths = Get-PortablePaths @portable
$pklVersion = $package.devDependencies.'@pkl-community/pkl'
$pklPath = Join-Path $portable.ToolsRoot "pkl-$pklVersion"
# Store PowerShell can launch native children outside weaved's Job Object.
$pwshVersion = $PSVersionTable.PSVersion.ToString()
$storeShell = $PSHOME -like '*\WindowsApps\*'
$pwshPath = if ($storeShell) { Join-Path $portable.ToolsRoot "pwsh-$pwshVersion" } else { $PSHOME }
$channel = Read-Pin 'rust-toolchain.toml' '(?m)^channel\s*=\s*"([^"]+)"'

$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
if (-not (Test-Path -LiteralPath $vswhere)) { throw 'Visual Studio Build Tools missing. Run setup.ps1.' }
$vs = Invoke-Checked $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vs) { throw 'MSVC x64 tools missing. Run setup.ps1.' }
& "$vs\Common7\Tools\Launch-VsDevShell.ps1" -Arch amd64 -HostArch amd64 -SkipAutomaticLocation | Out-Null

# The login shell may predate the WinGet installs. Keep the compiler and pinned tools first.
$cargoHome = $env:CARGO_HOME ?? "$HOME\.cargo"
$env:PATH = @($paths.Node, $paths.Pnpm, $paths.Wasm, $pklPath, "$cargoHome\bin", $pwshPath,
    $env:PATH, [Environment]::GetEnvironmentVariable('Path', 'Machine'),
    [Environment]::GetEnvironmentVariable('Path', 'User')) -join ';'
$env:DSH_HOME = Join-Path $root '.dsh-dev'
$env:RUSTUP_AUTO_INSTALL = '0'
$env:PKL_EXEC = 'pkl.exe'

if ($command -eq '-Install') {
    Invoke-Checked rustup.exe toolchain install --no-self-update
    Install-PortableTools @portable
    # The npm wrapper for Pkl does not ship a Windows executable.
    Install-ReleaseTool $portable.ToolsRoot apple/pkl $pklVersion pkl-windows-amd64.exe $pklPath pkl.exe
    if ($storeShell) {
        Install-ReleaseTool $portable.ToolsRoot PowerShell/PowerShell "v$pwshVersion" `
            "PowerShell-$pwshVersion-win-x64.zip" $pwshPath pwsh.exe
    }
}

foreach ($tool in "$($paths.Node)\node.exe", "$($paths.Pnpm)\pnpm.cmd", "$($paths.Wasm)\wasm-bindgen.exe", "$pwshPath\pwsh.exe") {
    if (-not (Test-Path -LiteralPath $tool -PathType Leaf)) { throw "Missing $tool. Run setup.ps1." }
}

if ($command -in '-Install', '-Check') {
    Invoke-Checked git.exe --version
    $active = Invoke-Checked rustup.exe show active-toolchain
    if ($active.Split(' ')[0] -ne "$channel-x86_64-pc-windows-msvc") {
        throw "Expected the pinned Windows MSVC toolchain ($channel), got $active."
    }
    Invoke-Checked rustc.exe --version
    Invoke-Checked cargo.exe --version
    $targets = Invoke-Checked rustup.exe target list --installed
    if ($targets -notcontains 'wasm32-unknown-unknown') { throw 'Missing wasm32 target. Run setup.ps1.' }
    $node = Invoke-Checked node.exe --version
    if ($node -ne "v$($portable.NodeVersion)") { throw "Unexpected Node version: $node" }
    $pnpm = Invoke-Checked pnpm.cmd --version
    if ($pnpm -ne $portable.PnpmVersion) { throw "Unexpected pnpm version: $pnpm" }
    Write-Host "Node $node, pnpm $pnpm, PowerShell $($PSVersionTable.PSVersion)"
    Invoke-Checked node.exe conformance/check-wasm-toolchain.ts
    $pkl = Invoke-Checked pkl.exe --version
    if (-not $pkl.StartsWith("Pkl $pklVersion ")) { throw "Unexpected Pkl version: $pkl" }
    Write-Host $pkl

    # Exercise the SDK and native linker, not just the compiler's version command.
    $temp = [IO.Directory]::CreateTempSubdirectory('grimoire-')
    try {
        $source = Join-Path $temp.FullName 'probe.rs'
        $exe = Join-Path $temp.FullName 'probe.exe'
        'fn main() { assert!(cfg!(all(target_arch="x86_64", windows, target_env="msvc"))); }' | Set-Content -LiteralPath $source
        Invoke-Checked rustc.exe $source -o $exe
        Invoke-Checked $exe
        Write-Host 'Native x64 MSVC compile, link and execution passed.'
    } finally {
        Remove-Item -LiteralPath $temp.FullName -Recurse -Force
    }
    if ($command -eq '-Install') { Invoke-Checked pnpm.cmd install --frozen-lockfile }
    exit 0
}

if ($command) {
    $parameters = @($args | Select-Object -Skip 1)
    & $command @parameters
} else {
    & "$pwshPath\pwsh.exe" -NoLogo -NoProfile
}
exit $LASTEXITCODE
