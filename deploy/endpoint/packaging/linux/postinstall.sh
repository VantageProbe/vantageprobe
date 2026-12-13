#!/bin/sh
set -e
chmod 0640 /etc/vantageprobe/endpoint.env 2>/dev/null || true
systemctl daemon-reload >/dev/null 2>&1 || true
# Start only when it has been told where to enroll, so a package installed by a fleet tool before its configuration does not loop on errors.
if [ -s /etc/vantageprobe/endpoint.env ] && grep -q '^CONTROL_URL=.\+' /etc/vantageprobe/endpoint.env; then
  systemctl enable --now vantageprobe-endpoint >/dev/null 2>&1 || true
else
  echo "vantageprobe-agent: set CONTROL_URL and ENROLL_TOKEN in /etc/vantageprobe/endpoint.env, then run: systemctl enable --now vantageprobe-endpoint"
fi
