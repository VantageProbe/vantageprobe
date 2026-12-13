#!/bin/sh
# Installs the VantageProbe endpoint agent for the current user on Linux or macOS and enrolls this device.
#
#   curl -fsSL https://github.com/VantageProbe/vantageprobe/releases/latest/download/install-endpoint.sh | \
#     CONTROL_URL=https://vantageprobe.example.com ENROLL_TOKEN=enr_... sh
#
# Or, from a checkout, with a binary you built yourself:  AGENT_BIN=./vantageprobe-agent ./install.sh
# Variables: CONTROL_URL and ENROLL_TOKEN (required), VERSION (default: latest), AGENT_BIN (use this file instead of downloading),
#   RELEASE_BASE (download from your own mirror instead of GitHub, for air-gapped sites), NO_START=1 (install and configure, do not start),
#   ALLOW_HTTP=1 (accept an http:// control plane, for a lab without TLS),
#   AUTO_UPDATE=false (do not let the agent update itself; it does by default, checking RELEASE_BASE or the latest GitHub release every 6 hours).
# Removal: sh install.sh --uninstall
set -eu

REPO="VantageProbe/vantageprobe"
say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

os=$(uname -s | tr '[:upper:]' '[:lower:]')
case "$os" in linux|darwin) ;; *) die "unsupported system '$os' (Windows: use install-windows.ps1)";; esac
case "$(uname -m)" in x86_64|amd64) arch=amd64;; aarch64|arm64) arch=arm64;; *) die "unsupported CPU '$(uname -m)'";; esac

if [ "$os" = darwin ]; then
  bin_dir="$HOME/.local/bin"; conf_dir="$HOME/Library/Application Support/vantageprobe"; unit="$HOME/Library/LaunchAgents/com.vantageprobe.endpoint.plist"
else
  bin_dir="$HOME/.local/bin"; conf_dir="$HOME/.config/vantageprobe"; unit="$HOME/.config/systemd/user/vantageprobe-endpoint.service"
fi

if [ "${1:-}" = "--uninstall" ]; then
  if [ "$os" = darwin ]; then launchctl unload "$unit" 2>/dev/null || true; else systemctl --user disable --now vantageprobe-endpoint 2>/dev/null || true; fi
  rm -f "$unit" "$bin_dir/vantageprobe-agent"; say "Removed. Configuration and the device's token remain in $conf_dir (delete it to forget this device)."; exit 0
fi

[ -n "${CONTROL_URL:-}" ] || die "set CONTROL_URL, for example https://vantageprobe.example.com"
[ -n "${ENROLL_TOKEN:-}" ] || die "set ENROLL_TOKEN (Endpoints → Enroll devices in the web interface)"
case "$CONTROL_URL" in https://*|http://localhost*|http://127.*) ;; http://*) [ "${ALLOW_HTTP:-}" = 1 ] || die "CONTROL_URL must be https:// (an enrollment token is a credential). For a lab without TLS run again with ALLOW_HTTP=1"; say "warning: the control plane is reached over http, so the enrollment token and the device credential travel unencrypted";; *) die "CONTROL_URL must be https:// or http://";; esac

mkdir -p "$bin_dir" "$conf_dir"
if [ -n "${AGENT_BIN:-}" ]; then
  [ -x "$AGENT_BIN" ] || die "$AGENT_BIN is not an executable file"
  cp "$AGENT_BIN" "$bin_dir/vantageprobe-agent"
else
  command -v curl >/dev/null || die "curl is required"
  tag="${VERSION:-latest}"
  if [ -n "${RELEASE_BASE:-}" ]; then base="${RELEASE_BASE%/}"
  elif [ "$tag" = latest ]; then base="https://github.com/$REPO/releases/latest/download"; else base="https://github.com/$REPO/releases/download/$tag"; fi
  asset="vantageprobe-agent_${os}_${arch}.tar.gz"
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  say "Downloading $asset ($tag)"
  curl -fsSL -o "$tmp/$asset" "$base/$asset" || die "download failed"
  curl -fsSL -o "$tmp/SHA256SUMS" "$base/SHA256SUMS" || die "could not fetch SHA256SUMS"
  want=$(grep " $asset\$" "$tmp/SHA256SUMS" | cut -d' ' -f1); [ -n "$want" ] || die "$asset is not listed in SHA256SUMS"
  if command -v sha256sum >/dev/null; then got=$(sha256sum "$tmp/$asset" | cut -d' ' -f1); else got=$(shasum -a 256 "$tmp/$asset" | cut -d' ' -f1); fi
  [ "$want" = "$got" ] || die "checksum mismatch: refusing to install"
  tar -xzf "$tmp/$asset" -C "$tmp" vantageprobe-agent
  install -m 0755 "$tmp/vantageprobe-agent" "$bin_dir/vantageprobe-agent"
fi
"$bin_dir/vantageprobe-agent" --version

umask 077
if [ "$os" = darwin ]; then
  mkdir -p "$(dirname "$unit")"
  cat > "$unit" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.vantageprobe.endpoint</string>
  <key>ProgramArguments</key><array><string>$bin_dir/vantageprobe-agent</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>AGENT_MODE</key><string>endpoint</string>
    <key>CONTROL_URL</key><string>$CONTROL_URL</string>
    <key>ENROLL_TOKEN</key><string>$ENROLL_TOKEN</string>
    <key>AUTO_UPDATE</key><string>${AUTO_UPDATE:-true}</string>
$( [ -n "${RELEASE_BASE:-}" ] && printf '    <key>UPDATE_BASE</key><string>%s</string>\n' "$RELEASE_BASE" )  </dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/vantageprobe-endpoint.log</string>
</dict></plist>
PLIST
  launchctl unload "$unit" 2>/dev/null || true
  [ -n "${NO_START:-}" ] || launchctl load "$unit"
  if [ -n "${NO_START:-}" ]; then say "Installed (not started)."; else say "Running. Log: ~/Library/Logs/vantageprobe-endpoint.log"; fi
else
  printf 'CONTROL_URL=%s\nENROLL_TOKEN=%s\nAUTO_UPDATE=%s\n' "$CONTROL_URL" "$ENROLL_TOKEN" "${AUTO_UPDATE:-true}" > "$conf_dir/endpoint.env"
  [ -z "${RELEASE_BASE:-}" ] || printf 'UPDATE_BASE=%s\n' "$RELEASE_BASE" >> "$conf_dir/endpoint.env"
  mkdir -p "$(dirname "$unit")"
  cat > "$unit" <<UNIT
[Unit]
Description=VantageProbe endpoint agent
After=network-online.target

[Service]
Environment=AGENT_MODE=endpoint
EnvironmentFile=%h/.config/vantageprobe/endpoint.env
ExecStart=%h/.local/bin/vantageprobe-agent
Restart=always
RestartSec=15

[Install]
WantedBy=default.target
UNIT
  if [ -z "${NO_START:-}" ]; then systemctl --user daemon-reload; systemctl --user enable --now vantageprobe-endpoint; fi
  if [ -n "${NO_START:-}" ]; then say "Installed (not started)."; else say "Running. Logs: journalctl --user -u vantageprobe-endpoint -f"; fi
fi
say "After its first check-in the device keeps its own credential. The enrollment token can enroll more devices until you revoke it (Endpoints -> Enroll devices): do that when the rollout is done."
