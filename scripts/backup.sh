#!/usr/bin/env sh
set -eu

script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
project_dir="$(dirname "$script_dir")"
backup_dir="${1:-$project_dir/backups}"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$backup_dir"
umask 077

cd "$project_dir"
docker compose exec -T searchhub node scripts/backup-database.mjs "/app/backups/searchhub-$timestamp.db"
docker compose exec -T redis redis-cli --rdb "/backups/redis-$timestamp.rdb" >/dev/null

if [ "$backup_dir" != "$project_dir/backups" ]; then
  cp "$project_dir/backups/searchhub-$timestamp.db" "$backup_dir/searchhub-$timestamp.db"
  cp "$project_dir/backups/redis-$timestamp.rdb" "$backup_dir/redis-$timestamp.rdb"
fi

chmod 600 "$backup_dir/searchhub-$timestamp.db" "$backup_dir/redis-$timestamp.rdb"
sha256sum "$backup_dir/searchhub-$timestamp.db" "$backup_dir/redis-$timestamp.rdb" > "$backup_dir/SHA256SUMS-$timestamp"
find "$backup_dir" -type f -mtime +30 -delete
echo "Backup completed: $backup_dir/searchhub-$timestamp.db"
