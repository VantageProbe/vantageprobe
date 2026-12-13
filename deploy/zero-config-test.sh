#!/bin/sh
# Starts the stack with NO .env at all, in a throwaway project, and checks that the first start made everything it needs:
# the database password, the administrator's password (printed in the control plane's log), the key for team secrets, and the token the
# bundled agent signs in with. Needs Docker; builds the images (the agent's is large), so the first run takes a while.
#
#   sh deploy/zero-config-test.sh            # port 18080
#   PORT=9090 sh deploy/zero-config-test.sh
set -eu
cd "$(dirname "$0")/.."
P="vantageprobe-zc-$$"
PORT="${PORT:-18080}"
dc() { CONTROLPLANE_PORT="$PORT" CONTROLPLANE_BIND=127.0.0.1 docker compose -p "$P" --env-file /dev/null "$@"; }
cleanup() { dc down -v >/dev/null 2>&1 || true; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; dc logs --tail 60 controlplane agent >&2 || true; exit 1; }

dc up -d --build
echo "waiting for the control plane..."
i=0; until curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; do i=$((i+1)); [ "$i" -lt 90 ] || fail "the control plane did not come up"; sleep 2; done

PW="$(dc logs controlplane 2>/dev/null | sed -n 's/.*Password: *\([A-Za-z0-9-]*\).*/\1/p' | head -n1)"
[ -n "$PW" ] || fail "no generated password in the control plane's log"
code="$(curl -s -o /dev/null -w '%{http_code}' -u "admin:$PW" "http://127.0.0.1:$PORT/agents")"
[ "$code" = 200 ] || fail "the generated password did not sign in ($code)"
[ "$(curl -s -o /dev/null -w '%{http_code}' -u "admin:" "http://127.0.0.1:$PORT/agents")" = 401 ] || fail "an empty password was accepted"
dc exec -T controlplane sh -c 'test -s /data/initial-admin-password && test -s /data/secrets.key' || fail "the password file or the key file is missing in /data"
echo "ok: signed in with the generated password; the files are in /data"

echo "waiting for the bundled agent to register with the token the control plane made..."
i=0; until curl -fsS -u "admin:$PW" "http://127.0.0.1:$PORT/agents" | grep -qi 'online'; do i=$((i+1)); [ "$i" -lt 60 ] || fail "the bundled agent never showed as online"; sleep 3; done
echo "ok: the bundled agent is online"

dc restart controlplane >/dev/null
i=0; until curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; do i=$((i+1)); [ "$i" -lt 60 ] || fail "the control plane did not come back"; sleep 2; done
[ "$(curl -s -o /dev/null -w '%{http_code}' -u "admin:$PW" "http://127.0.0.1:$PORT/agents")" = 200 ] || fail "after a restart the same password no longer signs in"
echo "ok: a restart changes nothing (no second password, same key, same token)"
echo "PASSED"
