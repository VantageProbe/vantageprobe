#!/bin/sh
# Nightly backup: database dump + artifact volume (traces, videos, screenshots). Run from the repo directory.
#   0 2 * * *  cd /opt/vantageprobe && ./deploy/backup.sh /backups
set -eu
DEST="${1:-./backups}"; STAMP="$(date +%Y%m%d-%H%M%S)"; mkdir -p "$DEST"
# Write to .partial and rename only on success, so a failed run never leaves a truncated file that looks like a backup.
trap 'rm -f "$DEST"/*-"$STAMP".*.partial' EXIT
docker compose exec -T postgres pg_dump -U synthetics -Fc --no-unlogged-table-data synthetics > "$DEST/db-$STAMP.dump.partial"
mv "$DEST/db-$STAMP.dump.partial" "$DEST/db-$STAMP.dump"
docker compose exec -T controlplane tar -C /artifacts -czf - . > "$DEST/artifacts-$STAMP.tar.gz.partial"
mv "$DEST/artifacts-$STAMP.tar.gz.partial" "$DEST/artifacts-$STAMP.tar.gz"
find "$DEST" -name 'db-*.dump' -mtime +14 -delete; find "$DEST" -name 'artifacts-*.tar.gz' -mtime +14 -delete
echo "backup written to $DEST ($STAMP)"
# Restore: ./deploy/restore.sh db-<stamp>.dump artifacts-<stamp>.tar.gz   (it also recreates the row-level-security role a dump cannot carry)
