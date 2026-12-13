#!/bin/sh
# shellcheck disable=SC2154,SC2015,SC2012,SC2086
# Proves that a backup really restores: it fills one Postgres with sample data through the real migrations, takes the same kind of dump
# deploy/backup.sh takes, restores it into a second, brand-new Postgres (a different cluster, as after a rebuild), and checks that the
# data, the monthly run partitions, the row-level security policies and the control plane itself all came through.
#
# Needs Docker, Node 22 and a built control plane (cd controlplane && npm ci && npx tsc -p .). Takes a minute. Nothing here touches your stack.
#   deploy/restore-test.sh
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
A=restore-test-a; B=restore-test-b; PA=${PORT_A:-55431}; PB=${PORT_B:-55432}; PW=restore-test-pw
cleanup() { docker rm -f "$A" "$B" >/dev/null 2>&1 || true; [ -z "${CP_PID:-}" ] || kill "$CP_PID" 2>/dev/null || true; }
trap cleanup EXIT
cleanup
start() { docker run -d --name "$1" -p "$2:5432" -e POSTGRES_USER=synthetics -e POSTGRES_PASSWORD=$PW -e POSTGRES_DB=synthetics postgres:16 >/dev/null; }
wait_pg() { i=0; until docker exec "$1" pg_isready -U synthetics -d synthetics >/dev/null 2>&1 && docker exec "$1" psql -U synthetics -d synthetics -c 'select 1' >/dev/null 2>&1; do i=$((i+1)); [ $i -lt 60 ] || { echo "postgres $1 did not start"; exit 1; }; sleep 1; done; }
q() { docker exec "$1" psql -U synthetics -d synthetics -tAc "$2"; }
env_for() { echo "DATABASE_URL=postgresql://synthetics:$PW@localhost:$1/synthetics ADMIN_PASSWORD=restore-admin-1 SECRETS_KEY=$(printf 'ab%.0s' $(seq 1 32)) ARTIFACT_DIR=$TMP/art TESTS_DIR=$TMP/tests BOOTSTRAP_AGENT_TOKEN=syn_restore_test_token_0123456789 BOOTSTRAP_AGENT_NAME=${BOOT_NAME:-restore-agent} BOOTSTRAP_AGENT_SITE=hq"; }
TMP="$(mktemp -d)"; mkdir -p "$TMP/art" "$TMP/tests"

echo "1/6 source database: migrations and sample data"
start $A "$PA"; wait_pg $A
# shellcheck disable=SC2046
env $(env_for $PA) PORT=18091 node "$ROOT/controlplane/dist/src/server.js" >"$TMP/a.log" 2>&1 & CP_PID=$!
i=0; until curl -sf http://localhost:18091/readyz >/dev/null 2>&1; do i=$((i+1)); [ $i -lt 60 ] || { echo "control plane did not start"; cat "$TMP/a.log"; exit 1; }; sleep 1; done
# shellcheck disable=SC2046
env $(env_for $PA) node "$ROOT/controlplane/dist/src/demo.js" >/dev/null
# the bootstrap agent was renamed in the interface after it was created: starting again on the restored copy must keep that
q $A "update agents set name = 'renamed-in-ui' where token_hash = encode(sha256('syn_restore_test_token_0123456789'::bytea), 'hex')" >/dev/null
[ "$(q $A "select count(*) from agents where name = 'renamed-in-ui'")" = 1 ]
kill "$CP_PID"; wait "$CP_PID" 2>/dev/null || true; CP_PID=
for t in runs checks agents alert_rules run_steps hops org_members users; do eval "SRC_$t=$(q $A "select count(*) from $t")"; done
SRC_PARTS=$(q $A "select count(*) from pg_inherits i join pg_class p on p.oid = i.inhparent where p.relname = 'runs'")
SRC_POLICIES=$(q $A "select count(*) from pg_policies")
echo "    runs=$SRC_runs checks=$SRC_checks partitions=$SRC_PARTS policies=$SRC_POLICIES"
[ "$SRC_runs" -gt 1000 ] && [ "$SRC_PARTS" -ge 2 ] && [ "$SRC_POLICIES" -gt 10 ]

echo "2/6 backup (the same command backup.sh runs)"
docker exec "$A" pg_dump -U synthetics -Fc synthetics > "$TMP/db.dump"
ls -l "$TMP/db.dump" | awk '{print "    dump: " $5 " bytes"}'

echo "3/6 restore into a brand-new Postgres"
start $B "$PB"; wait_pg $B
PGEXEC="docker exec -i $B" TMPDIR="$TMP" "$ROOT/deploy/restore.sh" "$TMP/db.dump"

echo "4/6 the control plane starts on the restored database and repairs what a dump cannot carry (roles)"
# shellcheck disable=SC2046
env $(env_for $PB) PORT=18092 node "$ROOT/controlplane/dist/src/server.js" >"$TMP/b.log" 2>&1 & CP_PID=$!
i=0; until curl -sf http://localhost:18092/readyz >/dev/null 2>&1; do i=$((i+1)); [ $i -lt 60 ] || { echo "control plane did not start on the restored database"; cat "$TMP/b.log"; exit 1; }; sleep 1; done
HEALTH=$(curl -s http://localhost:18092/healthz); echo "    healthz: $HEALTH"
echo "$HEALTH" | grep -q '"rls":true' || { echo "FAIL: row-level security is not active after the restore"; exit 1; }

# the same environment as the source (BOOTSTRAP_AGENT_NAME no longer matches the stored name): a second start must not fail or add an agent
kill "$CP_PID"; wait "$CP_PID" 2>/dev/null || true; CP_PID=
# shellcheck disable=SC2046
env $(env_for $PB) PORT=18092 node "$ROOT/controlplane/dist/src/server.js" >"$TMP/b2.log" 2>&1 & CP_PID=$!
i=0; until curl -sf http://localhost:18092/readyz >/dev/null 2>&1; do i=$((i+1)); [ $i -lt 60 ] || { echo "FAIL: a second start on the restored database did not come up (bootstrap not idempotent?)"; cat "$TMP/b2.log"; exit 1; }; sleep 1; done
[ "$(q $B "select name from agents where token_hash = encode(sha256('syn_restore_test_token_0123456789'::bytea), 'hex')")" = renamed-in-ui ] || { echo "FAIL: the restored agent's name was changed by bootstrap"; exit 1; }
echo "    bootstrap on the restored database: second start fine, agent name kept"

echo "5/6 compare"
ok=1
for t in runs checks agents alert_rules run_steps hops org_members users; do
  want=$(eval echo "\$SRC_$t"); got=$(q $B "select count(*) from $t")
  if [ "$want" = "$got" ]; then echo "    $t: $got"; else echo "    MISMATCH $t: source $want, restored $got"; ok=0; fi
done
PARTS=$(q $B "select count(*) from pg_inherits i join pg_class p on p.oid = i.inhparent where p.relname = 'runs'"); POLICIES=$(q $B "select count(*) from pg_policies")
[ "$PARTS" = "$SRC_PARTS" ] && [ "$POLICIES" = "$SRC_POLICIES" ] && echo "    partitions: $PARTS, policies: $POLICIES" || { echo "    MISMATCH partitions $SRC_PARTS/$PARTS or policies $SRC_POLICIES/$POLICIES"; ok=0; }

echo "6/6 the restored system works and still isolates teams"
TOKEN=$(curl -s -u admin:restore-admin-1 -H 'Origin: http://localhost:18092' -d 'name=restore&role=admin' http://localhost:18092/settings/tokens | grep -o 'cs_[A-Za-z0-9_-]\{30,\}' | head -1)
N=$(curl -s -H "Authorization: Bearer $TOKEN" http://localhost:18092/api/v1/org/checks | grep -o '"slug"' | wc -l)
echo "    API lists $N checks from the restored data"; [ "$N" -gt 5 ] || ok=0
q $B "insert into orgs (slug, name) values ('other', 'Other')" >/dev/null
OTHER=$(curl -s -H "Authorization: Bearer $TOKEN" http://localhost:18092/api/v1/org/whoami)
echo "    token still belongs to: $OTHER"
RLS=$(q $B "select count(*) from pg_tables t where schemaname = 'public' and exists (select 1 from pg_attribute a where a.attrelid = ('public.' || t.tablename)::regclass and a.attname = 'org_id' and not a.attisdropped) and not rowsecurity and tablename not like 'runs_%' and tablename not in ('org_members', 'audit_log')")   # the two exemptions are the same the isolation test makes: identity, and the cross-team audit trail
echo "    tables with an org_id and no row-level security: $RLS"; [ "$RLS" = 0 ] || ok=0
[ "$ok" = 1 ] && echo "RESTORE OK" || { echo "RESTORE FAILED"; exit 1; }
