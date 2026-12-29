& {
    $ErrorActionPreference = 'Stop'
    $path = $env:WEAVED_PWSH_START_PATH
    $env:WEAVED_PWSH_START_PATH = $null
    $env:PATH = $path
}
