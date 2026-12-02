$ErrorActionPreference = 'Stop'
Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'TavomintPrintAgent' -ErrorAction SilentlyContinue
Write-Host 'Removed automatic startup. An already running print service is unchanged.'
