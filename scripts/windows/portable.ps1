function Get-PortablePaths {
    param(
        [Parameter(Mandatory)][string]$ToolsRoot,
        [Parameter(Mandatory)][string]$NodeVersion,
        [Parameter(Mandatory)][string]$PnpmVersion,
        [Parameter(Mandatory)][string]$WasmVersion
    )

    [pscustomobject]@{
        Node = Join-Path $ToolsRoot "node-v$NodeVersion-win-x64"
        Pnpm = Join-Path $ToolsRoot "pnpm-$PnpmVersion\node_modules\.bin"
        Wasm = Join-Path $ToolsRoot "wasm-bindgen-$WasmVersion-x86_64-pc-windows-msvc"
    }
}

function Install-ReleaseTool($ToolsRoot, $Repo, $Tag, $Name, $Directory, $Executable) {
    if (Test-Path -LiteralPath (Join-Path $Directory $Executable) -PathType Leaf) { return }
    $release = Invoke-RestMethod "https://api.github.com/repos/$Repo/releases/tags/$Tag"
    $asset = $release.assets | Where-Object name -eq $Name
    if ($asset.digest -notmatch '^sha256:[0-9a-f]{64}$') { throw "Missing checksum for $Name." }
    $file = Join-Path $ToolsRoot "downloads\$name"
    $download = -not (Test-Path -LiteralPath $file -PathType Leaf)
    if ($download) { $file = Join-Path $ToolsRoot ([guid]::NewGuid().ToString('N')) }
    try {
        if ($download) { Invoke-WebRequest $asset.browser_download_url -OutFile $file }
        if ("sha256:$((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash)" -ne $asset.digest) {
            throw "SHA-256 mismatch for $name."
        }
        $stage = Join-Path $ToolsRoot ([guid]::NewGuid().ToString('N'))
        $null = [IO.Directory]::CreateDirectory($stage)
        try {
            $exe = Join-Path $stage $Executable
            if ($Name.EndsWith('.zip')) {
                Invoke-Checked tar.exe -xf $file -C $stage
                if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "Missing $Executable in $Name." }
            } else {
                [IO.File]::Copy($file, $exe)
            }
            [IO.Directory]::Move($stage, $Directory)
        } finally {
            if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
        }
    } finally {
        if ($download) { [IO.File]::Delete($file) }
    }
}

function Install-PortableTools {
    param(
        [Parameter(Mandatory)][string]$ToolsRoot,
        [Parameter(Mandatory)][string]$NodeVersion,
        [Parameter(Mandatory)][string]$PnpmVersion,
        [Parameter(Mandatory)][string]$WasmVersion
    )

    function Expand-VerifiedArchive($BaseUri, $ArchiveName, $ChecksumName, $Destination) {
        $checksum = Join-Path $Destination $ChecksumName
        Invoke-WebRequest -UseBasicParsing -Uri "$BaseUri/$ChecksumName" -OutFile $checksum
        # wasm-bindgen's checksum file records a gh-release/ path.
        $pattern = '^(?<hash>[0-9a-fA-F]{64})[ \t]+\*?(?:gh-release/)?' +
            [regex]::Escape($ArchiveName) + '$'
        $digests = @(foreach ($line in (Get-Content -LiteralPath $checksum)) {
            if ($line -match $pattern) { $Matches['hash'] }
        })
        if ($digests.Count -ne 1) {
            throw "Expected exactly one SHA-256 entry for $ArchiveName in $ChecksumName."
        }

        $archive = Join-Path $ToolsRoot "downloads\$ArchiveName"
        if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) {
            $archive = Join-Path $Destination $ArchiveName
            Write-Host "Downloading $ArchiveName"
            Invoke-WebRequest -UseBasicParsing -Uri "$BaseUri/$ArchiveName" -OutFile $archive
        }
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $digests[0]) {
            throw "SHA-256 mismatch for $archive."
        }
        Invoke-Checked tar.exe -xf $archive -C $Destination
    }

    function Assert-PortableFiles($Directory, $Files) {
        foreach ($file in $Files) {
            $path = Join-Path $Directory $file
            if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
                throw "Missing portable tool file: $path. Existing tool directories are not replaced."
            }
        }
    }

    $paths = Get-PortablePaths $ToolsRoot $NodeVersion $PnpmVersion $WasmVersion
    $roots = [ordered]@{
        Node = $paths.Node
        Pnpm = Split-Path -Parent (Split-Path -Parent $paths.Pnpm)
        Wasm = $paths.Wasm
    }
    $files = @{
        Node = @('node.exe', 'npm.cmd', 'node_modules\npm\bin\npm-cli.js')
        Pnpm = @('pnpm.cmd')
        Wasm = @('wasm-bindgen.exe')
    }
    $missing = @(foreach ($tool in $roots.Keys) {
        if (Test-Path -LiteralPath $roots[$tool]) {
            Assert-PortableFiles $paths.$tool $files[$tool]
        } else {
            $tool
        }
    })
    if ($missing.Count -eq 0) { return }

    # Stage on the same volume so publication is a rename that cannot overwrite a destination.
    $stage = Join-Path $ToolsRoot ('.portable-' + [guid]::NewGuid().ToString('N'))
    $null = [IO.Directory]::CreateDirectory($stage)
    $ProgressPreference = 'SilentlyContinue'
    try {
        $staged = Get-PortablePaths $stage $NodeVersion $PnpmVersion $WasmVersion
        $node = $paths.Node
        if ($missing -contains 'Node') {
            $archiveName = (Split-Path -Leaf $staged.Node) + '.zip'
            Expand-VerifiedArchive "https://nodejs.org/dist/v$NodeVersion" $archiveName 'SHASUMS256.txt' $stage
            Assert-PortableFiles $staged.Node $files.Node
            $node = $staged.Node
        }

        if ($missing -contains 'Pnpm') {
            $prefix = Join-Path $stage (Split-Path -Leaf $roots.Pnpm)
            $null = [IO.Directory]::CreateDirectory($prefix)
            $savedPrefix = $env:NPM_CONFIG_PREFIX
            $savedPath = $env:Path
            Push-Location -LiteralPath $prefix
            try {
                # npm.cmd otherwise prefers an npm installed under the configured global prefix.
                $env:NPM_CONFIG_PREFIX = $prefix
                $env:Path = "$node;$savedPath"
                $npm = Join-Path $node 'npm.cmd'
                Invoke-Checked $npm install --prefix $prefix --no-global --bin-links --include=optional `
                    --no-save --ignore-scripts --no-package-lock --no-audit --no-fund "pnpm@$PnpmVersion"
                $pnpm = Join-Path $staged.Pnpm 'pnpm.cmd'
                if ((Invoke-Checked $pnpm --version) -ne $PnpmVersion) {
                    throw "Expected pnpm $PnpmVersion in $prefix."
                }
            } finally {
                $env:Path = $savedPath
                $env:NPM_CONFIG_PREFIX = $savedPrefix
                Pop-Location
            }
        }

        if ($missing -contains 'Wasm') {
            $archiveName = (Split-Path -Leaf $staged.Wasm) + '.tar.gz'
            Expand-VerifiedArchive "https://github.com/wasm-bindgen/wasm-bindgen/releases/download/$WasmVersion" `
                $archiveName "$archiveName.sha256sum" $stage
            Assert-PortableFiles $staged.Wasm $files.Wasm
        }

        foreach ($tool in $missing) {
            $source = Join-Path $stage (Split-Path -Leaf $roots[$tool])
            [IO.Directory]::Move($source, $roots[$tool])
        }
    } finally {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
}
