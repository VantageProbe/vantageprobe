# Windows: run once in an elevated PowerShell.
#
# Install: downloads the agent from the latest release (checksum verified) unless -Exe already exists, enrolls this device and starts the
# agent at every sign-in, restarting it if it stops. The agent updates itself from the release location unless you pass -NoAutoUpdate.
#   .\install-windows.ps1 -ControlUrl https://vantageprobe.example.com -EnrollToken enr_...
#   .\install-windows.ps1 -ControlUrl http://10.0.0.5:8080 -EnrollToken enr_... -AllowHttp   (a lab without TLS)
#   .\install-windows.ps1 -ControlUrl ... -EnrollToken ... -Exe C:\Tools\vantageprobe-agent.exe     (use a binary you built or distribute yourself)
#   .\install-windows.ps1 -ControlUrl ... -EnrollToken ... -UpdateBase https://mirror.corp/vantageprobe   (releases from your own mirror)
#
# Uninstall: stops the agent, removes the scheduled task, the launcher and the program, and (with -RemoveData) the device's credential.
#   .\install-windows.ps1 -Uninstall [-RemoveData]
[CmdletBinding(DefaultParameterSetName = 'Install')]
param(
  [Parameter(Mandatory, ParameterSetName = 'Install')][string]$ControlUrl,
  [Parameter(Mandatory, ParameterSetName = 'Install')][string]$EnrollToken,
  [Parameter(ParameterSetName = 'Install')][string]$Version = 'latest',
  [Parameter(ParameterSetName = 'Install')][string]$UpdateBase = '',
  [Parameter(ParameterSetName = 'Install')][switch]$NoAutoUpdate,
  [Parameter(ParameterSetName = 'Install')][switch]$AllowHttp,
  [Parameter(Mandatory, ParameterSetName = 'Uninstall')][switch]$Uninstall,
  [Parameter(ParameterSetName = 'Uninstall')][switch]$RemoveData,
  [string]$Exe = "$env:ProgramFiles\VantageProbe\vantageprobe-agent.exe"
)
$ErrorActionPreference = 'Stop'
$runner = "$env:ProgramData\VantageProbe\run-endpoint.ps1"
$task = 'VantageProbe endpoint'

if ($Uninstall) {
  if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $task -Confirm:$false
  }
  # the launcher loop and the agent it started
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*run-endpoint.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  $name = [IO.Path]::GetFileNameWithoutExtension($Exe)
  Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Exe } | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 1
  Remove-Item $runner -Force -ErrorAction SilentlyContinue
  foreach ($f in @($Exe, "$Exe.old", "$Exe.new")) { Remove-Item $f -Force -ErrorAction SilentlyContinue }
  if ((Test-Path (Split-Path $Exe)) -and -not (Get-ChildItem (Split-Path $Exe) -Force -ErrorAction SilentlyContinue)) { Remove-Item (Split-Path $Exe) -Force -ErrorAction SilentlyContinue }
  if ($RemoveData) { Remove-Item "$env:APPDATA\vantageprobe" -Recurse -Force -ErrorAction SilentlyContinue }
  if ((Test-Path (Split-Path $runner)) -and -not (Get-ChildItem (Split-Path $runner) -Force -ErrorAction SilentlyContinue)) { Remove-Item (Split-Path $runner) -Force -ErrorAction SilentlyContinue }
  Write-Host "Removed.$(if (-not $RemoveData) { " The device's credential stays in $env:APPDATA\vantageprobe (run again with -RemoveData to delete it)." })"
  return
}

if ($ControlUrl -notmatch '^https://') {
  if (-not $AllowHttp) { throw 'ControlUrl must be https:// (an enrollment token is a credential). For a lab without TLS, add -AllowHttp.' }
  Write-Warning 'The control plane is reached over http: the enrollment token and the device credential travel unencrypted.'
}
if (-not (Test-Path $Exe)) {
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
  $asset = "vantageprobe-agent_windows_$arch.zip"
  $base = if ($UpdateBase) { $UpdateBase.TrimEnd('/') } elseif ($Version -eq 'latest') { 'https://github.com/VantageProbe/vantageprobe/releases/latest/download' } else { "https://github.com/VantageProbe/vantageprobe/releases/download/$Version" }
  $tmp = Join-Path $env:TEMP "vantageprobe-$([guid]::NewGuid())"; New-Item -ItemType Directory $tmp | Out-Null
  Invoke-WebRequest "$base/$asset" -OutFile "$tmp\$asset" -UseBasicParsing
  Invoke-WebRequest "$base/SHA256SUMS" -OutFile "$tmp\SHA256SUMS" -UseBasicParsing
  $want = ((Get-Content "$tmp\SHA256SUMS" | Where-Object { $_ -match " $([regex]::Escape($asset))$" }) -split ' ')[0]
  $got = (Get-FileHash "$tmp\$asset" -Algorithm SHA256).Hash.ToLower()
  if (-not $want -or $want -ne $got) { throw 'checksum mismatch: refusing to install' }
  Expand-Archive "$tmp\$asset" -DestinationPath $tmp
  New-Item -ItemType Directory -Force (Split-Path $Exe) | Out-Null
  Copy-Item "$tmp\vantageprobe-agent.exe" $Exe -Force; Remove-Item $tmp -Recurse -Force
}
New-Item -ItemType Directory -Force (Split-Path $runner) | Out-Null
$auto = if ($NoAutoUpdate) { 'false' } else { 'true' }
$upd = if ($UpdateBase) { "`$env:UPDATE_BASE = '$UpdateBase'; " } else { '' }
@"
`$env:AGENT_MODE = 'endpoint'; `$env:CONTROL_URL = '$ControlUrl'; `$env:ENROLL_TOKEN = '$EnrollToken'; `$env:AUTO_UPDATE = '$auto'; $upd
while (`$true) { & '$Exe'; Start-Sleep -Seconds 15 }
"@ | Set-Content -Encoding UTF8 $runner
# The agent runs as the signed-in user, so users must be able to read this launcher. It holds the team enrollment token (it can enroll
# devices, nothing more): revoke it under Endpoints -> Enroll devices once your rollout is done. Each device keeps its own credential.
icacls $runner /inheritance:r /grant:r "SYSTEM:(R)" "Administrators:(F)" "BUILTIN\Users:(RX)" | Out-Null
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-WindowStyle Hidden -NoProfile -ExecutionPolicy Bypass -File `"$runner`""
$trigger = New-ScheduledTaskTrigger -AtLogOn
$principal = New-ScheduledTaskPrincipal -GroupId 'BUILTIN\Users' -RunLevel Limited
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Principal $principal -Force | Out-Null
Write-Host "Installed. It starts at the next sign-in; run it now with: Start-ScheduledTask '$task'"
