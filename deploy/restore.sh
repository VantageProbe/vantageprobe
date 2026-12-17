#!/bin/sh
# Restore a backup made by deploy/backup.sh. Run from the repo directory, with the stack up (at least postgres).
#   ./deploy/restore.sh /backups/db-20261125-020000.dump [/backups/artifacts-20261125-020000.tar.gz]
#
# A dump cannot carry the database role that row-level security uses (roles belong to the cluster, not the database), so it is created
# first; without it every team-isolation policy fails to restore and the control plane would run with isolation off. The control plane
# is restarted afterwards and, with RLS_REQUIRED=true (the default in docker-compose.yml), refuses to start if isolation is not active.
#
# PGEXEC and CPEXEC choose how commands reach Postgres and the control plane (defaults suit docker compose).
set -eu
DUMP="${1:?usage: restore.sh <db-dump> [artifacts-tar.gz] [testsrepo-tar.gz]}"; ART="${2:-}"; TESTS="${3:-}"
PGEXEC="${PGEXEC:-docker compose exec -T postgres}"
CPEXEC="${CPEXEC:-docker compose exec -T controlplane}"
[ -f "$DUMP" ] || { echo "no such file: $DUMP" >&2; exit 1; }
# shellcheck disable=SC2086
$PGEXEC psql -U synthetics -d synthetics -v ON_ERROR_STOP=1 -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN CREATE ROLE vantageprobe_app NOLOGIN; END IF; IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_system') THEN CREATE ROLE vantageprobe_system NOLOGIN; END IF; END \$\$"
# shellcheck disable=SC2086
$PGEXEC pg_restore -U synthetics -d synthetics --clean --if-exists --no-owner < "$DUMP" 2> "${TMPDIR:-/tmp}/vantageprobe-restore.err" || true
errors=$(grep -v 'does not exist, skipping' "${TMPDIR:-/tmp}/vantageprobe-restore.err" | grep -c 'error' || true)
[ "$errors" = 0 ] || { echo "pg_restore reported $errors error(s); the first ones:"; grep error "${TMPDIR:-/tmp}/vantageprobe-restore.err" | head -5; echo "the data may be incomplete: see ${TMPDIR:-/tmp}/vantageprobe-restore.err" >&2; exit 1; }
if [ -n "$ART" ]; then
  [ -f "$ART" ] || { echo "no such file: $ART" >&2; exit 1; }
  # shellcheck disable=SC2086
  $CPEXEC tar -C /artifacts -xzf - < "$ART"
fi
if [ -n "$TESTS" ]; then
  [ -f "$TESTS" ] || { echo "no such file: $TESTS" >&2; exit 1; }
  # shellcheck disable=SC2086
  $CPEXEC tar -C /data -xzf - < "$TESTS"
fi
echo "restored the database${ART:+, the evidence}${TESTS:+ and the tests repo}. Restart the control plane: docker compose restart controlplane"
