# Intune (Win32 app) install command:  powershell.exe -NoProfile -ExecutionPolicy Bypass -File install.ps1
# Package this folder with the MSI and the two values below filled in (or pass them as arguments from your packaging pipeline).
param(
  [string]$ControlUrl = 'https://vantageprobe.example.com',
  [string]$EnrollToken = 'enr_REPLACE_ME',
  [string]$Msi = "$PSScriptRoot\vantageprobe-agent_windows_amd64.msi"
)
$ErrorActionPreference = 'Stop'
if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -and (Test-Path "$PSScriptRoot\vantageprobe-agent_windows_arm64.msi")) { $Msi = "$PSScriptRoot\vantageprobe-agent_windows_arm64.msi" }
$log = "$env:ProgramData\VantageProbe\install.log"
New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null
# The token is hidden from the installer log (it is a Hidden property); /l* without v does not print command lines.
$p = Start-Process msiexec.exe -Wait -PassThru -ArgumentList @('/i', "`"$Msi`"", '/qn', '/norestart', '/l*', "`"$log`"", "CONTROL_URL=$ControlUrl", "ENROLL_TOKEN=$EnrollToken")
exit $p.ExitCode
