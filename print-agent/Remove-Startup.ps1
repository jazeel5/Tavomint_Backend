$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
if (-not (Test-Path -LiteralPath '.env')) { throw 'Keep the configured .env file so the correct profile can be removed.' }
$Node = (Get-Command node.exe -ErrorAction Stop).Source
$IdentityJson = & $Node (Join-Path $PSScriptRoot 'src\control.js') identity
if ($LASTEXITCODE -ne 0) { throw 'Correct the profile and state folder in .env before removing startup.' }
$Identity = $IdentityJson | ConvertFrom-Json
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$Existing = Get-ItemProperty -Path $RunKey -Name $Identity.startupEntry -ErrorAction SilentlyContinue
if ($Existing) {
    $ScriptPath = Join-Path $PSScriptRoot 'Start.ps1'
    if (-not ([string]$Existing.($Identity.startupEntry)).Contains(('"' + $ScriptPath + '"'))) {
        throw 'This startup entry belongs to a different installation folder. Run Remove-Startup.ps1 from that original folder.'
    }
    Remove-ItemProperty -Path $RunKey -Name $Identity.startupEntry -ErrorAction Stop
}
Write-Host ('Removed automatic startup for ' + $Identity.startupEntry + '. Running print services and other profiles are unchanged.')
