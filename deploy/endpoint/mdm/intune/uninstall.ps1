# Intune uninstall command:  powershell.exe -NoProfile -ExecutionPolicy Bypass -File uninstall.ps1
$ErrorActionPreference = 'Stop'
$app = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*' | Where-Object { $_.DisplayName -eq 'VantageProbe endpoint agent' } | Select-Object -First 1
if (-not $app) { exit 0 }
$p = Start-Process msiexec.exe -Wait -PassThru -ArgumentList @('/x', $app.PSChildName, '/qn', '/norestart')
exit $p.ExitCode
