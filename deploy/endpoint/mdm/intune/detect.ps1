# Intune detection rule (custom script): the agent is installed, and at least this version.
$min = [version]'0.0.0'
$app = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*' | Where-Object { $_.DisplayName -eq 'VantageProbe endpoint agent' } | Select-Object -First 1
if ($app -and ([version]$app.DisplayVersion -ge $min)) { Write-Output 'installed'; exit 0 }
exit 1
