#!/bin/sh
set -e
# Stop on removal, not on upgrade (deb passes "remove", rpm passes 0).
case "${1:-}" in remove|0) systemctl disable --now vantageprobe-endpoint >/dev/null 2>&1 || true;; esac
