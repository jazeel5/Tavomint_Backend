$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot '.env'))) { throw 'Run .\Setup.ps1 and configure .env first.' }
$Node = (Get-Command node.exe -ErrorAction Stop).Source
$IdentityJson = & $Node (Join-Path $PSScriptRoot 'src\control.js') identity
if ($LASTEXITCODE -ne 0) { throw 'Correct the profile and state folder in .env before installing startup.' }
$Identity = $IdentityJson | ConvertFrom-Json
$ScriptPath = Join-Path $PSScriptRoot 'Start.ps1'
$PowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$Command = '"' + $PowerShell + '" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "' + $ScriptPath + '"'
if ($Command.Length -gt 260) { throw 'Move the agent to a shorter permanent path, such as C:\Tavomint\print-agent, then install startup again. Windows Run entries allow 260 characters.' }
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if (-not (Test-Path -Path $RunKey)) { New-Item -Path $RunKey -Force | Out-Null }
$Existing = Get-ItemProperty -Path $RunKey -Name $Identity.startupEntry -ErrorAction SilentlyContinue
if ($Existing) {
    $ExistingCommand = [string]$Existing.($Identity.startupEntry)
    if ($ExistingCommand -and -not $ExistingCommand.Contains(('"' + $ScriptPath + '"'))) {
        throw 'This PRINT_AGENT_PROFILE already has startup installed from another folder. Use a unique profile for each company. To move an existing installation, remove its old startup entry first.'
    }
}
New-ItemProperty -Path $RunKey -Name $Identity.startupEntry -PropertyType String -Value $Command -Force | Out-Null
Write-Host ('Startup entry: ' + $Identity.startupEntry)
Write-Host 'Tavomint will start in the background without a taskbar window when this Windows user signs in.'
Write-Host 'Only this profile is installed or updated. Run .\Start.ps1 to start it now.'
Write-Host 'It does not run before sign-in. Keep the PC awake and signed in.'
Write-Host 'To remove automatic startup, run .\Remove-Startup.ps1.'
Write-Host 'Use .\Status.ps1 -Logs to check it and .\Stop.ps1 to stop safely.'
