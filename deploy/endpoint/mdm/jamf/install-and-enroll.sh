#!/bin/sh
# Jamf Pro policy script. Add the package vantageprobe-agent_macos_universal.pkg to the same policy (it installs /usr/local/bin/vantageprobe-agent),
# then run this script After. Parameters:  $4 = control plane URL (https://vantageprobe.example.com)   $5 = enrollment token (enr_...)
# It writes a LaunchDaemon so the agent runs for the whole machine, whoever is signed in, and starts it. Safe to run again.
set -eu
CONTROL_URL="${4:-}"; ENROLL_TOKEN="${5:-}"
[ -n "$CONTROL_URL" ] || { echo "parameter 4 (control plane URL) is required" >&2; exit 1; }
[ -x /usr/local/bin/vantageprobe-agent ] || { echo "the agent package is not installed" >&2; exit 1; }
plist=/Library/LaunchDaemons/com.vantageprobe.endpoint.plist
state=/Library/Application\ Support/vantageprobe
mkdir -p "$state"
tmp=$(mktemp)
cat > "$tmp" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.vantageprobe.endpoint</string>
  <key>ProgramArguments</key><array><string>/usr/local/bin/vantageprobe-agent</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>AGENT_MODE</key><string>endpoint</string>
    <key>CONTROL_URL</key><string>$CONTROL_URL</string>
    <key>ENROLL_TOKEN</key><string>$ENROLL_TOKEN</string>
    <key>ENDPOINT_STATE</key><string>/Library/Application Support/vantageprobe/endpoint.json</string>
  </dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>/var/log/vantageprobe-endpoint.log</string>
</dict></plist>
PLIST
install -m 0600 -o root -g wheel "$tmp" "$plist"; rm -f "$tmp"
launchctl bootout system/com.vantageprobe.endpoint 2>/dev/null || true
launchctl bootstrap system "$plist"
