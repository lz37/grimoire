# StdIn stays at EOF. The parent authenticates this pipe before sending source.
$ErrorActionPreference = 'Stop'
$name = $env:WEAVED_RESIDENT_PIPE
$env:WEAVED_RESIDENT_PIPE = $null
$pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $name, [IO.Pipes.PipeDirection]::InOut, [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::Identification)
$pipe.Connect()
try {
    $encoding = [Text.UTF8Encoding]::new($false, $true)
    try {
        $reader = [IO.BinaryReader]::new($pipe, $encoding, $true)
        try { $source = $encoding.GetString($reader.ReadBytes($reader.ReadInt32())) }
        finally { $reader.Dispose() }
        Microsoft.PowerShell.Utility\Add-Type -TypeDefinition $source
    } catch {
        $failure = $encoding.GetBytes($_.Exception.Message)
        $writer = [IO.BinaryWriter]::new($pipe, $encoding, $true)
        try {
            $writer.Write([byte]70)
            $writer.Write([int]$failure.Length)
            $writer.Write([byte[]]$failure)
            $writer.Flush()
        } finally { $writer.Dispose() }
        exit 1
    }
    exit ([Weaved.Resident.Driver]::Run($pipe))
} finally {
    $pipe.Dispose()
}
