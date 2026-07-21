#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="${PROJECT_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
BACKUP_ROOT="${BACKUP_ROOT:-/var/backups/finfast}"
BACKUP_MIRROR_DIR="${BACKUP_MIRROR_DIR:-}"
RETENTION_DAYS="${RETENTION_DAYS:-30}"
TIMESTAMP="$(date -u +%Y%m%d-%H%M%S)"
FINAL="$BACKUP_ROOT/finfast-$TIMESTAMP.dump"
TEMP="$FINAL.partial"

install -d -m 700 "$BACKUP_ROOT"
exec 9>"$BACKUP_ROOT/.backup.lock"
flock -n 9 || { echo "A quotation backup is already running" >&2; exit 1; }
trap 'rm -f "$TEMP"' EXIT

cd "$PROJECT_ROOT"
docker compose exec -T db pg_dump -U finfast -d finfast -Fc > "$TEMP"
docker compose exec -T db pg_restore --list < "$TEMP" >/dev/null
chmod 600 "$TEMP"
mv "$TEMP" "$FINAL"
sha256sum "$FINAL" > "$FINAL.sha256"
chmod 600 "$FINAL.sha256"

if [[ -n "$BACKUP_MIRROR_DIR" ]]; then
  install -d -m 700 "$BACKUP_MIRROR_DIR"
  install -m 600 "$FINAL" "$FINAL.sha256" "$BACKUP_MIRROR_DIR/"
fi

find "$BACKUP_ROOT" -maxdepth 1 -type f \
  \( -name 'finfast-*.dump' -o -name 'finfast-*.dump.sha256' \) \
  -mtime "+$RETENTION_DAYS" -delete

echo "backup=$FINAL"
echo "validation=passed"
