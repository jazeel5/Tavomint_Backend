$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot '.env'))) { throw 'Run .\Setup.ps1 and configure .env first.' }
$ScriptPath = Join-Path $PSScriptRoot 'Start.ps1'
$PowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$Command = '"' + $PowerShell + '" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "' + $ScriptPath + '"'
if ($Command.Length -gt 260) { throw 'Move the agent to a shorter permanent path, such as C:\Tavomint\print-agent, then install startup again. Windows Run entries allow 260 characters.' }
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if (-not (Test-Path -Path $RunKey)) { New-Item -Path $RunKey -Force | Out-Null }
New-ItemProperty -Path $RunKey -Name 'TavomintPrintAgent' -PropertyType String -Value $Command -Force | Out-Null
Write-Host 'Tavomint will start in the background without a taskbar window when this Windows user signs in.'
Write-Host 'This replaces the old minimized startup entry. Run .\Start.ps1 to start it now.'
Write-Host 'It does not run before sign-in. Keep the PC awake and signed in.'
Write-Host 'To remove automatic startup, run .\Remove-Startup.ps1.'
Write-Host 'Use .\Status.ps1 -Logs to check it and .\Stop.ps1 to stop safely.'
