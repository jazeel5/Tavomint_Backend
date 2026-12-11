$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Install Node.js 22 or newer from https://nodejs.org/, then reopen PowerShell.' }
$NodeVersion = & node --version
$NodeMajor = [int](($NodeVersion -replace '^v', '').Split('.')[0])
if ($NodeMajor -lt 22) { throw 'Node.js 22 or newer is required.' }
& npm.cmd ci --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed.' }
& npx.cmd playwright install chromium
if ($LASTEXITCODE -ne 0) { throw 'Chromium installation failed.' }
if (-not (Test-Path -LiteralPath '.env')) { Copy-Item -LiteralPath '.env.example' -Destination '.env' }
$CurrentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$EnvPath = Join-Path $PSScriptRoot '.env'
& icacls.exe $EnvPath /inheritance:r /grant:r "*$($CurrentSid):F" '*S-1-5-18:F' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not restrict access to .env. Review its Security properties before adding the service key.' }
Write-Host ''
Write-Host 'Installed. Edit the .env file now:'
Write-Host '1. Paste your PRINT_AGENT_TOKEN from Tavomint printer settings.'
Write-Host '2. Enter the KOT printer LAN IP in KOT_PRINTER_HOST.'
Write-Host '3. Enter the bill printer LAN IP in BILL_PRINTER_HOST.'
Write-Host '4. For more kitchens, add KITCHEN_PRINTERS as the one-line JSON example shows. Match the printer keys in Tavomint settings.'
Write-Host 'For a separate company on this PC, set a unique PRINT_AGENT_PROFILE and a separate absolute local PRINT_AGENT_STATE_DIR. See README.'
Write-Host '5. Save, close Notepad, then run .\Start.ps1. The service runs in the background without a taskbar window.'
Write-Host '6. Run .\Install-Startup.ps1 to start hidden when you sign in. Use .\Status.ps1 -Logs to check it and .\Stop.ps1 to stop safely.'
Start-Process notepad.exe -ArgumentList ('"' + $EnvPath + '"') -Wait
$IdentityJson = & node (Join-Path $PSScriptRoot 'src\control.js') identity
if ($LASTEXITCODE -ne 0) { throw 'Correct PRINT_AGENT_PROFILE and PRINT_AGENT_STATE_DIR in .env, then run Setup.ps1 again.' }
$Identity = $IdentityJson | ConvertFrom-Json
$StateDirectory = $Identity.stateDir
New-Item -ItemType Directory -Force -Path $StateDirectory | Out-Null
& icacls.exe $StateDirectory /inheritance:r /grant:r "*$($CurrentSid):(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Could not restrict access to $StateDirectory. Review its Security properties before starting the agent." }
Write-Host ('Private state folder: ' + $StateDirectory)
