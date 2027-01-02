# Run with scripts/windows/dev.ps1 ./scripts/windows/package.ps1 <new output directory>.
param([Parameter(Mandatory)][string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = (Resolve-Path -LiteralPath "$PSScriptRoot\..\..").Path
Set-Location -LiteralPath $root
$plan = node.exe scripts/portable/inputs.mjs windows | ConvertFrom-Json
if (-not ($plan.node -or $plan.controller -or $plan.kernelInput)) { return }
$dest = [IO.Path]::GetFullPath($OutputDirectory, $root)
$stage = [IO.Directory]::CreateTempSubdirectory('grimoire-win-').FullName
try {
    $null = New-Item -ItemType Directory -Path $dest
    $target = [IO.Path]::GetFullPath(($env:CARGO_TARGET_DIR ?? 'target'), $root)
    $env:CARGO_TARGET_DIR = $target
    # Both native executables and WASM retain source paths in panic locations.
    $separator = [char]31
    $env:CARGO_ENCODED_RUSTFLAGS = @(
        if ($env:CARGO_ENCODED_RUSTFLAGS) {
            $env:CARGO_ENCODED_RUSTFLAGS -split $separator
        } elseif ($env:RUSTFLAGS) { -split $env:RUSTFLAGS }
        "--remap-path-prefix=$HOME=/builder"
        if ($env:CARGO_HOME) { "--remap-path-prefix=$env:CARGO_HOME=/cargo" }
        if ($env:RUSTUP_HOME) { "--remap-path-prefix=$env:RUSTUP_HOME=/rustup" }
    ) -join $separator
    # The OS provides UCRT, but a clean machine need not have VCRUNTIME140.dll.
    # Apply static CRT linkage to the shipped binaries, not proc macros or WASM.
    $triple = 'x86_64-pc-windows-msvc'
    $release = Join-Path $target "$triple\release"
    $native = @(
        if ($plan.node) { '-p'; 'weaved' }
        if ($plan.controller -or $plan.kernelInput) { '-p'; 'familiar-kernel' }
    )
    $portableFlags = $env:CARGO_ENCODED_RUSTFLAGS
    try {
        $env:CARGO_ENCODED_RUSTFLAGS += "${separator}-Ctarget-feature=+crt-static"
        cargo.exe build --locked --release --target $triple @native
    } finally {
        $env:CARGO_ENCODED_RUSTFLAGS = $portableFlags
    }

    $stages = [ordered]@{}
    $node = '-'
    $controller = '-'
    $plugin = '-'
    if ($plan.node) {
        $node = Join-Path $stage 'weaved'
        $null = New-Item -ItemType Directory -Path $node
        Copy-Item -LiteralPath (Join-Path $release 'weaved.exe') -Destination $node
        $stages[$plan.node] = $node
    }
    if ($plan.controller) {
        $controller = Join-Path $stage 'grimoire'
        $env:GRIMOIRE_BUILD_KERNEL = Join-Path $release 'familiar-kernel.exe'
        $filters = @(foreach ($name in $plan.plugins) { '--filter'; "$name..." })
        pnpm.cmd @filters run build
        node.exe scripts/portable/prepare.mjs $controller
        pnpm.cmd --dir $controller install --frozen-lockfile --ignore-scripts --prefer-offline
        node.exe scripts/portable/assemble.mjs $controller
        $stages[$plan.controller] = $controller
    } elseif ($plan.kernelInput) {
        $plugin = Join-Path $stage 'plugin'
        $kernel = Join-Path $plugin 'node_modules\dsh-grimoire\lib\kernel'
        $null = New-Item -ItemType Directory -Path $kernel
        Copy-Item -LiteralPath (Join-Path $release 'familiar-kernel.exe') -Destination $kernel
        $stages[$plan.kernelInput] = $plugin
    }
    node.exe scripts/portable/notices.mjs $node $controller $plugin
    $directories = @($stages.Values)
    node.exe scripts/ci/candidate.mjs stamp @directories

    foreach ($file in $stages.Keys) {
        $archive = Join-Path $dest $file
        [IO.Compression.ZipFile]::CreateFromDirectory(
            $stages[$file], $archive, [IO.Compression.CompressionLevel]::Fastest, $false
        )
        Get-FileHash -LiteralPath $archive -Algorithm SHA256
    }
} finally {
    Remove-Item -LiteralPath $stage -Recurse -Force
}
