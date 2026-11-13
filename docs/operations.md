# Operations guide

## First deployment

1. Run `mise run env:init` or inject equivalent secrets from your secret manager. Ensure `ENCRYPTION_KEY` decodes to exactly 32 bytes.
2. Confirm `DATABASE_PATH=./data/searchhub.db`. The directory is bind-mounted into the container and must be writable by `SEARCHHUB_UID:SEARCHHUB_GID`.
3. Set `PUBLIC_ORIGIN` and `TRUSTED_ORIGINS` to the external HTTPS origin.
4. Run `docker compose up --build -d`.
5. Verify `/health/live` and `/health/ready`.
6. Sign in, enable the intended adapters, add credentials, and test each credential and provider.
7. Create a dedicated Agent token for each client and keep the plaintext outside Git.

The server rejects data/query fragments and private provider endpoints. It also rejects browser requests from untrusted Origins. Terminate TLS at a trusted proxy and preserve the original `Host`, `Origin`, and forwarded protocol headers.

## Daily verification

- Confirm `/health/ready` reports SQLite as `ok`.
- Review success rate, non-empty rate, valid URL rate, P95 latency, and failures.
- Inspect cooling and exhausted credentials before assuming a provider outage.
- Use a provider test only after checking passive metrics. Provider tests consume real quota.
- Keep unverified adapters at `simulated` until their protected live-verification record exists. Credential-free verification is valid for providers with a working keyless mode.
- Confirm free space for `data/searchhub.db`, its WAL file, and retained backups.

## Backups

Create a consistent SQLite backup while SearchHub is running:

```bash
mise exec -- sh scripts/backup.sh ./backups
```

The script uses SQLite's online backup API, verifies the copy with `PRAGMA integrity_check`, creates a SHA-256 manifest, and removes files older than 30 days. Move backups to encrypted off-host storage immediately.

To restore:

```bash
docker compose stop searchhub
cp backups/searchhub-TIMESTAMP.db data/searchhub.db
rm -f data/searchhub.db-wal data/searchhub.db-shm
docker compose start searchhub
```

The encryption key is not in the database backup. Back it up separately under your secret-management policy; losing it makes all stored provider credentials unrecoverable.

## Credential and encryption-key rotation

1. Back up SQLite and confirm `ENCRYPTION_KEY_VERSION` currently matches the stored key.
2. Stop SearchHub so no request can encrypt with the old version.
3. Put both keys in `ENCRYPTION_KEYRING` (`{"1":"...","2":"..."}`), set `ENCRYPTION_KEY` and `ENCRYPTION_KEY_VERSION` to the new version, and run `mise run secrets:rotate` to re-encrypt provider keys and Agent tokens.
4. Start SearchHub and exercise a low-cost credential test or staged environment before production traffic.
5. Retire the old key only after a verified backup and successful reads.

Provider keys and current Agent tokens can be revealed or copied by an authenticated administrator. Tokens created before migration `0001_api_token_secret_storage.sql` have no recoverable plaintext and must be regenerated from the UI. Token authentication still uses the stored SHA-256 hash.

## Retention

The default runbook retains request details for `SEARCH_LOG_RETENTION_DAYS=7` and aggregates for `STATS_RETENTION_DAYS=90`. Body content is not part of the search log. Query text can be disabled with `SEARCH_LOG_QUERY_TEXT=false`. An in-process worker runs at startup and every six hours, deleting expired details, aggregates, and admin sessions. Archive required records before lowering either retention value.

## Deployment scope

The supported topology is one SearchHub application container and one SQLite file. RPM counters, concurrency leases, weighted cursors, circuits, and TTL caches are process-local, so run one application instance. HTTP MCP sessions are also process-local. SQLite must stay on a local filesystem; network filesystems can corrupt locking and WAL behavior.

## Metrics

Set `METRICS_ENABLED=true` and a high-entropy `METRICS_TOKEN` to expose Prometheus text metrics at `/metrics`. The endpoint reports 24-hour search status counts, 30-day provider attempts/successes/failures, and credential states. Keep it on the private network or require a Bearer token in addition to transport access controls.

## Restart and recovery

Configuration, credentials, logs, and daily aggregates survive a restart in SQLite. Active leases, process-local rate windows, rotation cursors, circuit state, and cache entries are reset. This is expected for the single-instance architecture. Restore a verified SQLite backup if the database is lost or corrupted.

## Upgrade procedure

1. Back up SQLite, `.env`, and the current image digest.
2. Review migrations and changelog entries.
3. Build or pull the new image and run migrations in the single startup container.
4. Verify readiness and a mock or low-cost provider query according to credentials available.
5. Roll back by restoring the database backup if a migration is destructive; do not manually edit applied migration rows.

SQLite runs with WAL, `foreign_keys=ON`, `synchronous=NORMAL`, a five-second busy timeout, and owner-only `0600` files. Back up the complete database with the provided script rather than copying a live database file directly.
