param([switch]$Logs)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
if ($Logs) { & node.exe src/control.js status --logs }
else { & node.exe src/control.js status }
if ($LASTEXITCODE -ne 0) { throw 'Could not read print service status. Check the error above.' }
