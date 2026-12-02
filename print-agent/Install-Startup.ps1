$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot '.env'))) { throw 'Run .\Setup.ps1 and configure .env first.' }
$ScriptPath = Join-Path $PSScriptRoot 'Start.ps1'
$Command = 'powershell.exe -NoProfile -WindowStyle Minimized -ExecutionPolicy RemoteSigned -File "' + $ScriptPath + '"'
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if (-not (Test-Path -Path $RunKey)) { New-Item -Path $RunKey -Force | Out-Null }
New-ItemProperty -Path $RunKey -Name 'TavomintPrintAgent' -PropertyType String -Value $Command -Force | Out-Null
Write-Host 'Tavomint will start in a minimized window when this Windows user signs in.'
Write-Host 'It does not run before sign-in. Keep the PC awake and signed in.'
Write-Host 'To remove automatic startup, run .\Remove-Startup.ps1.'
