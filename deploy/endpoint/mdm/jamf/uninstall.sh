#!/bin/sh
# Jamf Pro policy script: remove the agent. Leaves the device's credential in /Library/Application Support/vantageprobe (delete it to forget the device).
launchctl bootout system/com.vantageprobe.endpoint 2>/dev/null || true
rm -f /Library/LaunchDaemons/com.vantageprobe.endpoint.plist /usr/local/bin/vantageprobe-agent
pkgutil --forget com.vantageprobe.agent >/dev/null 2>&1 || true
