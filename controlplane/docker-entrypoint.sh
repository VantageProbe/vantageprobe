#!/bin/sh
# Node reads NODE_EXTRA_CA_CERTS as one PEM file. EXTRA_CA_CERTS may be a file or a folder of .pem/.crt/.cer files,
# the same setting the agents use, so build the single file here.
set -e
# The stack's own database: build the address from the password the first start made (docker-compose.yml). A DATABASE_URL that is set wins.
if [ -z "${DATABASE_URL:-}" ] && [ -n "${DATABASE_PASSWORD_FILE:-}" ] && [ -s "$DATABASE_PASSWORD_FILE" ]; then
  export DATABASE_URL="postgresql://synthetics:$(cat "$DATABASE_PASSWORD_FILE")@postgres:5432/synthetics"
fi
src="${EXTRA_CA_CERTS:-}"
if [ -n "$src" ] && [ -e "$src" ]; then
  out=/tmp/extra-ca.pem
  : > "$out"
  if [ -d "$src" ]; then
    for f in "$src"/*.pem "$src"/*.crt "$src"/*.cer; do
      [ -f "$f" ] && { cat "$f"; echo; } >> "$out"
    done
  else
    cat "$src" > "$out"
  fi
  if grep -q "BEGIN CERTIFICATE" "$out"; then
    export NODE_EXTRA_CA_CERTS="$out"
    echo "trust: extra CA certificates loaded from $src"
  else
    echo "EXTRA_CA_CERTS: no PEM certificate found in $src (DER files must be converted: openssl x509 -inform der -in f.cer -out f.pem)" >&2
  fi
fi
exec "$@"
