#!/bin/sh
# shellcheck disable=SC2154,SC2015,SC2086,SC2097,SC2098
# Proves the control plane survives losing its database: it starts one on a throwaway Postgres, stops that Postgres while the control
# plane is running, checks that it reports not ready (and stays alive) rather than crashing, brings Postgres back, and checks that it
# recovers by itself: ready again, leader again, scheduling checks again. A real failover (a replica taking over behind a virtual IP,
# a proxy or a managed service's endpoint) looks the same from here: connections break, then the same address works again.
#
# Needs Docker, Node 22 and a built control plane (cd controlplane && npm ci && npx tsc -p .).
#   deploy/failover-test.sh
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PG=failover-test-pg; PGPORT=${PORT_PG:-55441}; CP=18095; PW=failover-test-pw; TOKEN=failover-metrics-token-0123456789
TMP="$(mktemp -d)"; mkdir -p "$TMP/art" "$TMP/tests"
cleanup() { docker rm -f "$PG" >/dev/null 2>&1 || true; [ -z "${CP_PID:-}" ] || kill "$CP_PID" 2>/dev/null || true; }
trap cleanup EXIT; cleanup
until_ready() { i=0; until curl -sf "http://localhost:$CP/readyz" >/dev/null 2>&1; do i=$((i+1)); [ $i -lt "$1" ] || return 1; sleep 1; done; }
until_not_ready() { i=0; while curl -sf "http://localhost:$CP/readyz" >/dev/null 2>&1; do i=$((i+1)); [ $i -lt "$1" ] || return 1; sleep 1; done; }
metric() { curl -s -H "Authorization: Bearer $TOKEN" "http://localhost:$CP/metrics" 2>/dev/null | grep "^$1 " | awk '{print $2}'; }
pg_ready() { i=0; until docker exec "$PG" psql -U synthetics -d synthetics -c 'select 1' >/dev/null 2>&1; do i=$((i+1)); [ $i -lt 60 ] || return 1; sleep 1; done; }

docker run -d --name "$PG" -p "$PGPORT:5432" -e POSTGRES_USER=synthetics -e POSTGRES_PASSWORD=$PW -e POSTGRES_DB=synthetics -v "$TMP/pgdata:/var/lib/postgresql/data" postgres:16 >/dev/null
pg_ready || { echo "postgres did not start"; exit 1; }
echo "1/5 start the control plane"
DATABASE_URL="postgresql://synthetics:$PW@localhost:$PGPORT/synthetics" ADMIN_PASSWORD=failover-admin-1 SECRETS_KEY=$(printf 'ab%.0s' $(seq 1 32)) ARTIFACT_DIR="$TMP/art" TESTS_DIR="$TMP/tests" \
  PORT=$CP METRICS_TOKEN=$TOKEN BOOTSTRAP_AGENT_TOKEN=syn_failovertoken_0123456789abcdef RLS_REQUIRED=true node "$ROOT/controlplane/dist/src/server.js" >"$TMP/cp.log" 2>&1 & CP_PID=$!
until_ready 60 || { echo "control plane did not start"; cat "$TMP/cp.log"; exit 1; }
i=0; until [ "$(metric vantageprobe_leader)" = 1 ]; do i=$((i+1)); [ $i -lt 30 ] || { echo "never became leader"; exit 1; }; sleep 1; done
echo "    ready, leader"

echo "2/5 the database goes away"
docker stop -t 2 "$PG" >/dev/null
until_not_ready 40 || { echo "FAIL: still ready with the database gone"; exit 1; }
CODE=$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$CP/readyz"); LIVE=$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$CP/healthz")
echo "    /readyz $CODE, /healthz $LIVE"; [ "$CODE" = 503 ] && [ "$LIVE" = 200 ] || { echo "FAIL: expected 503 and 200"; exit 1; }
kill -0 "$CP_PID" 2>/dev/null || { echo "FAIL: the control plane died"; tail -20 "$TMP/cp.log"; exit 1; }
sleep 8   # let several leader and pool cycles fail while it is down
kill -0 "$CP_PID" 2>/dev/null || { echo "FAIL: the control plane died while the database was down"; tail -20 "$TMP/cp.log"; exit 1; }

echo "3/5 the database comes back"
docker start "$PG" >/dev/null; pg_ready || { echo "postgres did not come back"; exit 1; }
START=$(date +%s)
until_ready 90 || { echo "FAIL: the control plane did not recover"; tail -20 "$TMP/cp.log"; exit 1; }
echo "    ready again after $(( $(date +%s) - START )) s"

echo "4/5 it leads and schedules again"
i=0; until [ "$(metric vantageprobe_leader)" = 1 ]; do i=$((i+1)); [ $i -lt 40 ] || { echo "FAIL: not leader again"; exit 1; }; sleep 1; done
TOKENAPI=$(curl -s -u admin:failover-admin-1 -H "Origin: http://localhost:$CP" -d 'name=f&role=admin' "http://localhost:$CP/settings/tokens" | grep -o 'cs_[A-Za-z0-9_-]\{30,\}' | head -1)
curl -s -X POST -H "Authorization: Bearer $TOKENAPI" -H 'content-type: application/json' -d '{"name":"After failover","type":"tcp","target":"localhost:'"$PGPORT"'","interval_seconds":30}' "http://localhost:$CP/api/v1/org/checks" >/dev/null
i=0; until [ "$(docker exec "$PG" psql -U synthetics -d synthetics -tAc "select count(*) from jobs")" -gt 0 ] 2>/dev/null; do i=$((i+1)); [ $i -lt 60 ] || { echo "FAIL: nothing was scheduled after the failover"; exit 1; }; sleep 1; done
echo "    jobs are being scheduled"

echo "5/5 it never crashed or exited"
kill -0 "$CP_PID" 2>/dev/null || { echo "FAIL: not running"; exit 1; }
grep -ci "unhandled\|uncaught\|fatal" "$TMP/cp.log" | { read -r n; [ "$n" = 0 ] || { echo "FAIL: $n crash-like lines in the log"; grep -i "unhandled\|uncaught\|fatal" "$TMP/cp.log" | head; exit 1; }; }
echo "FAILOVER OK"
