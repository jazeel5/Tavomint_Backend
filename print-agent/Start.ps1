$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
if (-not (Test-Path -LiteralPath '.env')) { throw 'Run .\Setup.ps1 and complete .env first.' }
if (-not (Test-Path -LiteralPath 'node_modules')) { throw 'Run .\Setup.ps1 first.' }
& node src/index.js
if ($LASTEXITCODE -ne 0) {
    Write-Host 'The print service stopped. Read the message above, check the print queue, then restart.'
    Read-Host 'Press Enter to close'
    exit 1
}
