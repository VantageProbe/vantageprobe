#!/bin/sh
# Nightly backup: database dump + artifact volume (traces, videos, screenshots) + tests-repo volume.
# Run from the repo directory.
#   0 2 * * *  cd /opt/vantageprobe && ./deploy/backup.sh /backups
#
# The three archives share a stamp but are taken one after another, not at one point in time: a
# restore can leave a run pointing at evidence or a tests commit that was not yet (or no longer)
# on disk. Prefer restoring a matching stamp set together.
set -eu
DEST="${1:-./backups}"; STAMP="$(date +%Y%m%d-%H%M%S)"; mkdir -p "$DEST"
# Write to .partial and rename only on success, so a failed run never leaves a truncated file that looks like a backup.
trap 'rm -f "$DEST"/*-"$STAMP".*.partial' EXIT
docker compose exec -T postgres pg_dump -U synthetics -Fc --no-unlogged-table-data synthetics > "$DEST/db-$STAMP.dump.partial"
mv "$DEST/db-$STAMP.dump.partial" "$DEST/db-$STAMP.dump"
docker compose exec -T controlplane tar -C /artifacts -czf - . > "$DEST/artifacts-$STAMP.tar.gz.partial"
mv "$DEST/artifacts-$STAMP.tar.gz.partial" "$DEST/artifacts-$STAMP.tar.gz"
# Playwright specs live as a git repo on the testsrepo volume (TESTS_REPO_DIR=/data/tests-repo).
docker compose exec -T controlplane tar -C /data -czf - . > "$DEST/testsrepo-$STAMP.tar.gz.partial"
mv "$DEST/testsrepo-$STAMP.tar.gz.partial" "$DEST/testsrepo-$STAMP.tar.gz"
find "$DEST" -name 'db-*.dump' -mtime +14 -delete
find "$DEST" -name 'artifacts-*.tar.gz' -mtime +14 -delete
find "$DEST" -name 'testsrepo-*.tar.gz' -mtime +14 -delete
echo "backup written to $DEST ($STAMP)"
# Restore: ./deploy/restore.sh db-<stamp>.dump artifacts-<stamp>.tar.gz [testsrepo-<stamp>.tar.gz]
# (it also recreates the row-level-security role a dump cannot carry)
