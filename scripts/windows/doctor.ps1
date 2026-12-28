# Use the same tool resolution as both interactive and one-shot commands.
& "$PSScriptRoot\dev.ps1" -Check
exit $LASTEXITCODE
