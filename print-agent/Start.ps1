param([switch]$Foreground)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
if (-not (Test-Path -LiteralPath '.env')) { throw 'Run .\Setup.ps1 and complete .env first.' }
if (-not (Test-Path -LiteralPath 'node_modules')) { throw 'Run .\Setup.ps1 first.' }
$Node = Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1
$NodeVersion = & $Node.Source --version
if ([int](($NodeVersion -replace '^v', '').Split('.')[0]) -lt 22) { throw 'Node.js 22 or newer is required.' }
& $Node.Source src/control.js check
if ($LASTEXITCODE -eq 2) { & $Node.Source src/control.js status; return }
if ($LASTEXITCODE -ne 0) { throw 'Correct the configuration error above before starting.' }
if ($Foreground) {
    & $Node.Source src/index.js
    if ($LASTEXITCODE -ne 0) { throw 'Print service stopped. Read the error above.' }
    return
}
# Create the Node process directly without a console. It survives closing this
# terminal, and does not leave a PowerShell or Node window on the taskbar.
# Give the child separate standard handles so it cannot hold the launcher's
# console/output pipes open. Node writes its own bounded file log.
$StartInfo = New-Object System.Diagnostics.ProcessStartInfo
$StartInfo.FileName = $Node.Source
$StartInfo.Arguments = '"' + (Join-Path $PSScriptRoot 'src\index.js') + '" --background'
$StartInfo.WorkingDirectory = $PSScriptRoot
$StartInfo.UseShellExecute = $false
$StartInfo.CreateNoWindow = $true
$StartInfo.RedirectStandardInput = $true
$StartInfo.RedirectStandardOutput = $true
$StartInfo.RedirectStandardError = $true
$AgentProcess = [System.Diagnostics.Process]::Start($StartInfo)
try {
    & $Node.Source src/control.js wait $AgentProcess.Id
    if ($LASTEXITCODE -ne 0) { throw 'Run .\Status.ps1 -Logs for details.' }
} finally {
    $AgentProcess.StandardInput.Close()
    $AgentProcess.StandardOutput.Close()
    $AgentProcess.StandardError.Close()
    $AgentProcess.Dispose()
}
