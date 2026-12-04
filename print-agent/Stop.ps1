$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
& node.exe src/control.js stop
if ($LASTEXITCODE -ne 0) { throw 'Could not stop the print service. Check the message above.' }
