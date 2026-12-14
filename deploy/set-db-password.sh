#!/bin/sh
# Change the password of the database role inside Postgres to the POSTGRES_PASSWORD currently in .env,
# for when .env was edited after the first start (Postgres keeps the password it was created with).
#   ./deploy/set-db-password.sh
set -eu
[ -f .env ] || { echo ".env not found: run this from the repository directory" >&2; exit 1; }
PW="$(sed -n 's/^POSTGRES_PASSWORD=//p' .env | tail -n1)"
[ -n "$PW" ] || { echo "POSTGRES_PASSWORD is empty in .env" >&2; exit 1; }
case "$PW" in *"'"*) echo "the password may not contain a single quote" >&2; exit 1;; esac
docker compose up -d postgres
# local socket connection inside the container is trusted, so this works even when the old password is lost
docker compose exec -T postgres psql -U synthetics -d synthetics -v ON_ERROR_STOP=1 -c "ALTER ROLE synthetics PASSWORD '$PW'"
docker compose up -d controlplane
echo "password updated; the control plane is restarting"
