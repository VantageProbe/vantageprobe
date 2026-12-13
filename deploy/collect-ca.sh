#!/bin/sh
# Fill ./certs with the certificate authorities this machine already trusts, so the agent trusts them too.
#   ./deploy/collect-ca.sh                       CAs added locally to this host (what IT pushed to the machine)
#   ./deploy/collect-ca.sh --from host[:port]    the chain a TLS-inspecting proxy or internal server presents
# Then set EXTRA_CA_CERTS=/certs in .env and restart. Review ./certs before you trust it: anything in there is trusted.
set -eu
OUT="${CA_DIR:-./certs}"; mkdir -p "$OUT"; n=0
if [ "${1:-}" = "--from" ]; then
  target="${2:?usage: collect-ca.sh --from host[:port]}"; host="${target%%:*}"; port="${target##*:}"; [ "$port" = "$target" ] && port=443
  tmp="$(mktemp)"; trap 'rm -f "$tmp"' EXIT
  # -showcerts prints the whole chain the server sends; keep every certificate after the first (the leaf) plus self-signed roots
  openssl s_client -connect "$host:$port" -servername "$host" -showcerts </dev/null 2>/dev/null |
    awk -v base="$tmp" '/BEGIN CERTIFICATE/{i++; on=1} on{print > (base "." i)} /END CERTIFICATE/{close(base "." i); on=0}'
  for f in "$tmp".*; do [ -f "$f" ] || continue
    case "$f" in "$tmp.1") [ -f "$tmp.2" ] && { rm -f "$f"; continue; } ;; esac
    subj="$(openssl x509 -in "$f" -noout -subject | sed 's/^subject= *//; s/[^A-Za-z0-9]/_/g' | cut -c1-60)"
    cp "$f" "$OUT/$host-$subj.pem"; rm -f "$f"; n=$((n+1)); echo "added $OUT/$host-$subj.pem"
  done
else
  for d in /usr/local/share/ca-certificates /etc/pki/ca-trust/source/anchors; do
    for f in "$d"/*.crt "$d"/*.pem; do [ -f "$f" ] || continue; cp "$f" "$OUT/$(basename "$f" .crt).pem"; n=$((n+1)); echo "added $f"; done
  done
  if [ "$(uname)" = "Darwin" ]; then
    security find-certificate -a -p /Library/Keychains/System.keychain > "$OUT/macos-system-keychain.pem" 2>/dev/null && { n=$((n+1)); echo "added the macOS System keychain (all of it: delete what you do not need)"; }
  fi
fi
[ "$n" -gt 0 ] || { echo "no certificates found; put the PEM files in $OUT by hand" >&2; exit 1; }
echo "$n certificate file(s) in $OUT. Set EXTRA_CA_CERTS=/certs in .env and restart."
