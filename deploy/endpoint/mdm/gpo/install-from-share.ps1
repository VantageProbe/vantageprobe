# Group Policy: Computer Configuration > Windows Settings > Scripts > Startup > PowerShell Scripts.
# Idempotent: installs the MSI from a read-only share when the agent is not there, and does nothing otherwise.
$Share = '\\fileserver\software\vantageprobe'
$ControlUrl = 'https://vantageprobe.example.com'
$EnrollToken = 'enr_REPLACE_ME'
$installed = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*' | Where-Object { $_.DisplayName -eq 'VantageProbe endpoint agent' }
if ($installed) { return }
$msi = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { "$Share\vantageprobe-agent_windows_arm64.msi" } else { "$Share\vantageprobe-agent_windows_amd64.msi" }
if (-not (Test-Path $msi)) { return }
Start-Process msiexec.exe -Wait -ArgumentList @('/i', "`"$msi`"", '/qn', '/norestart', "CONTROL_URL=$ControlUrl", "ENROLL_TOKEN=$EnrollToken")
