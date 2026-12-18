#!/bin/sh
# Node reads NODE_EXTRA_CA_CERTS as one PEM file. EXTRA_CA_CERTS may be a file or a folder of .pem/.crt/.cer files,
# the same setting the agents use, so build the single file here.
set -e
# The stack's own database: build the addresses from the password the first start made (docker-compose.yml). A DATABASE_URL that is set wins.
# The owner (synthetics) is used only to run migrations; the control plane itself runs as vantageprobe_rt, a login role that owns nothing, which
# it creates at start (PROVISION_RUNTIME_ROLE). Its password is derived from the owner's, so there is no second secret to keep or lose and a
# password change (set-db-password.sh) carries over. DB_ROLE_SPLIT=off keeps the old single-role behaviour.
if [ -z "${DATABASE_URL:-}" ] && [ -n "${DATABASE_PASSWORD_FILE:-}" ] && [ -s "$DATABASE_PASSWORD_FILE" ]; then
  pw="$(cat "$DATABASE_PASSWORD_FILE")"
  if [ "${DB_ROLE_SPLIT:-on}" = "off" ]; then
    export DATABASE_URL="postgresql://synthetics:${pw}@postgres:5432/synthetics"
  else
    rt="$(printf 'vantageprobe-runtime:%s' "$pw" | sha256sum | cut -c1-48)"
    export DATABASE_ADMIN_URL="${DATABASE_ADMIN_URL:-postgresql://synthetics:${pw}@postgres:5432/synthetics}"
    export DATABASE_URL="postgresql://vantageprobe_rt:${rt}@postgres:5432/synthetics"
    export PROVISION_RUNTIME_ROLE=true
  fi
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
