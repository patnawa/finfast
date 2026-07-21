#!/usr/bin/env bash
set -euo pipefail

BACKUP_ROOT="${BACKUP_ROOT:-/var/backups/finfast}"
BACKUP_FILE="${1:-$(find "$BACKUP_ROOT" -maxdepth 1 -type f -name 'finfast-*.dump' -printf '%T@ %p\n' | sort -nr | awk 'NR==1{print $2}')}"
[[ -n "$BACKUP_FILE" && -f "$BACKUP_FILE" ]] || { echo "No backup dump found" >&2; exit 1; }

SUFFIX="$(date +%s)-$$"
CONTAINER="finfast-restore-check-$SUFFIX"
VOLUME="finfast-restore-check-$SUFFIX"
PASSWORD="$(openssl rand -hex 24)"

cleanup() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker volume create "$VOLUME" >/dev/null
docker run -d --name "$CONTAINER" \
  -e POSTGRES_PASSWORD="$PASSWORD" \
  -v "$VOLUME:/var/lib/postgresql/data" \
  postgres:16-alpine >/dev/null

for _ in $(seq 1 45); do
  docker exec "$CONTAINER" pg_isready -U postgres -d postgres >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$CONTAINER" pg_isready -U postgres -d postgres >/dev/null
docker exec -i "$CONTAINER" pg_restore -U postgres -d postgres --no-owner --no-privileges < "$BACKUP_FILE"

MIGRATIONS="$(docker exec "$CONTAINER" psql -U postgres -d postgres -Atc 'SELECT count(*) FROM schema_migrations')"
QUOTATIONS="$(docker exec "$CONTAINER" psql -U postgres -d postgres -Atc 'SELECT count(*) FROM quotations')"
[[ "$MIGRATIONS" -gt 0 ]] || { echo "Restored database has no migrations" >&2; exit 1; }

echo "restore_validation=passed"
echo "migrations=$MIGRATIONS quotations=$QUOTATIONS"
