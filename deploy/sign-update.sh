#!/bin/sh
# Signs FILE with the update signing key and checks the signature the way an agent will, against the public key built into the binaries.
#   UPDATE_SIGNING_KEY  PEM private key (a repository secret)
#   UPDATE_PUBLIC_KEY   base64 of the 32-byte public key (a repository variable)
# Both set and matching: writes FILE.ed25519 (base64) and exits 0. Neither set: says so and exits 0 (updates are unsigned).
# Only one set, or a pair that does not match: exits 1, because agents built with the public key refuse every update that is not signed by it.
set -eu
file=${1:?usage: sign-update.sh FILE}
if [ -z "${UPDATE_SIGNING_KEY:-}" ] && [ -z "${UPDATE_PUBLIC_KEY:-}" ]; then
  echo "::notice::No update signing key is set: updates are not signed, and agents installed from this release accept unsigned ones (docs/agents.md)"
  exit 0
fi
if [ -z "${UPDATE_SIGNING_KEY:-}" ] || [ -z "${UPDATE_PUBLIC_KEY:-}" ]; then
  echo "::error::UPDATE_PUBLIC_KEY (variable) and UPDATE_SIGNING_KEY (secret) must both be set, or both empty. Agents built with only the public key could never update."
  exit 1
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
printf '%s\n' "$UPDATE_SIGNING_KEY" > "$tmp/key.pem"
if ! openssl pkeyutl -sign -rawin -inkey "$tmp/key.pem" -in "$file" 2>/dev/null | base64 | tr -d '\n' > "$file.ed25519" || [ ! -s "$file.ed25519" ]; then
  rm -f "$file.ed25519"
  echo "::error::UPDATE_SIGNING_KEY is not a usable Ed25519 private key (PEM, with its BEGIN and END lines)."
  exit 1
fi
# the fixed prefix of an Ed25519 public key in DER, then the 32 bytes
{ printf '\060\052\060\005\006\003\053\145\160\003\041\000'; printf '%s' "$UPDATE_PUBLIC_KEY" | base64 -d; } > "$tmp/pub.der" 2>/dev/null || true
if ! openssl pkey -pubin -inform DER -in "$tmp/pub.der" -out "$tmp/pub.pem" 2>/dev/null; then
  rm -f "$file.ed25519"
  echo "::error::UPDATE_PUBLIC_KEY is not the base64 of a 32-byte Ed25519 public key."
  exit 1
fi
base64 -d "$file.ed25519" > "$tmp/sig.bin"
if ! openssl pkeyutl -verify -pubin -inkey "$tmp/pub.pem" -rawin -in "$file" -sigfile "$tmp/sig.bin" >/dev/null 2>&1; then
  rm -f "$file.ed25519"
  echo "::error::The signature does not verify against UPDATE_PUBLIC_KEY: the secret and the variable are not the same key pair."
  exit 1
fi
echo "update signature for $(basename "$file") verifies against UPDATE_PUBLIC_KEY"
