# Operations guide

## First deployment

1. Run `mise run env:init` or inject equivalent secrets from your secret manager. Ensure `ENCRYPTION_KEY` decodes to exactly 32 bytes.
2. Ensure the host `./data` directory is writable by `SEARCHHUB_UID:SEARCHHUB_GID`. Compose mounts it at `/app/data` and uses `/app/data/searchhub.db`.
3. Set `PUBLIC_ORIGIN` and `TRUSTED_ORIGINS` to the external HTTPS origin.
4. Run `docker compose up --build -d`.
5. Verify `/health/live` and `/health/ready`.
6. Sign in, enable the intended adapters, add credentials, and test each credential and provider.
7. Create a dedicated Agent token for each client and keep the plaintext outside Git.

Outbound web reads use the server's public URL and network checks. Set `TRUSTED_ORIGINS` to the browser origins allowed to call the API. Terminate TLS at a trusted proxy and preserve the original `Host`, `Origin`, and forwarded protocol headers.

## Daily verification

- Confirm `/health/ready` returns HTTP 200 with `{"status":"ready"}` after checking SQLite.
- Review the 24-hour search count, success rate, cache hit rate, and average latency in Overview. Use Request Logs to inspect recent failures and provider attempts.
- Inspect cooling and exhausted credentials before assuming a provider outage.
- Check existing request logs before running provider tests, which can consume upstream quota.
- Keep unverified adapters at `simulated` until their protected live-verification record exists. Credential-free verification is valid for providers with a working keyless mode.
- Confirm free space for `data/searchhub.db`, its WAL file, and retained backups.

## Credential pause and status

`credentials.operator_disabled` is an operator intent flag kept separate from observed health. Setting a credential's status to `disabled` in the console or API sets the flag and excludes the credential from routing while preserving its `cooldown`, `exhausted` or `invalid` status, counters, and last error. Setting any explicit status clears the pause; explicit `active` also clears `cooldownUntil` and `lastError` so the credential starts clean. Use the pause flag to take a credential out of service temporarily without losing diagnostic state.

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

In-place encryption-key rotation is not currently supported. Keep `ENCRYPTION_KEY` backed up separately from SQLite; if a key must be replaced, re-enter provider credentials after updating `ENCRYPTION_KEY`.

Token authentication uses the stored SHA-256 hash. Administrators can copy a token again from its encrypted copy in the Tokens view while the server has the matching encryption key.

## Retention

SQLite retains search request details for `SEARCH_LOG_RETENTION_DAYS` (7 days by default). Set `SEARCH_LOG_QUERY_TEXT=false` to omit query text from new records. The cleanup job runs at HTTP server startup and every six hours to delete expired search records and admin sessions. Overview computes its 24-hour totals from the retained search records.

## Deployment scope

The supported topology is one SearchHub application container and one SQLite file. RPM counters, concurrency leases, weighted cursors, circuits, and TTL caches are process-local, so run one application instance. HTTP MCP sessions are also process-local. SQLite must stay on a local filesystem; network filesystems can corrupt locking and WAL behavior.

## Search and fetch diagnostics

Use Overview and Request Logs for search diagnostics. For fetch diagnostics, enable `LOG_LEVEL=debug` and filter the application logs for `event=fetch`. Each entry reports the fetch latency, cache hit, and either the document kind and quality codes or the failure code. The event contains only those fields plus the log metadata and fetch status. In stdio mode the events go to stderr. Use your log collector to aggregate them by status, cache hit, or error code.

Request Logs shows the latest 200 search, snapshot and fetch events. The in-memory list clears on restart. Match masked search IDs to connect saved results with later reads. A snapshot event indicates whether the provider supplied text or a page fetch was needed. The fetch event reports its own latency, cache status and outcome. These diagnostic IDs are generated locally. The list excludes queries, URLs and page contents.

## Restart and recovery

Configuration, credentials, and search logs survive a restart in SQLite. Active leases, process-local rate windows, rotation cursors, circuit state, and cache entries are reset. Restore a verified SQLite backup if the database is lost or corrupted.

## Upgrade procedure

1. Back up SQLite, `.env`, and the current image digest.
2. Review migrations and changelog entries.
3. Build or pull the new image and run migrations in the single startup container.
4. Verify readiness and a mock or low-cost provider query according to credentials available.
5. Roll back by restoring the database backup if a migration is destructive; do not manually edit applied migration rows.

The `operator_disabled` credential column is additive and is created automatically at startup. Back up SQLite before upgrading: older releases ignore the unknown column and would treat paused credentials as active after a downgrade. Restore the backup or re-disable those credentials when rolling back.

SQLite runs with WAL, `foreign_keys=ON`, `synchronous=NORMAL`, a five-second busy timeout, and owner-only `0600` files. Back up the complete database with the provided script rather than copying a live database file directly.

## Resource limits and extraction

Run one server process per database. Daily and monthly counters survive a restart through the additive `quota_windows` table. API token windows start on first use and last 24 hours or 30 days. Provider key counters reset at midnight UTC daily or on the first of the month. RPM, concurrent leases and caches are process-local. Multiple writers can make conflicting quota decisions.

Page and search caches each use a 32 MiB estimated LRU budget. Concurrent page reads share a loader. Cancelling the last reader aborts the load. PDF extraction permits one worker and four queued jobs per process. The worker has a 128 MiB old-generation heap limit and runs within the request timeout. These limits do not cap total process RSS.

Two process-wide queues bound expensive work: `SEARCH_CONCURRENCY` (default `6`) limits concurrent upstream searches and `FETCH_CONCURRENCY` (default `4`) limits concurrent page fetches. Each queue holds at most 32 waiting jobs, so burst load cannot grow memory without bound. These values are process-local and are not shared between instances. MCP `search_many` and `fetch_many` calls use the same queues, so one large batch cannot exceed the process limits.

Local HTML extraction is the default. If direct extraction yields very little text, the server can POST `{"url":"<final public URL>"}` to two optional HTTPS processors in order.

- `SEARCHHUB_EXTRACT_ENDPOINT` returns JSON with a `markdown` string.
- `SEARCHHUB_RENDER_ENDPOINT` returns rendered HTML. Supply your own isolated browser service with public-only egress restrictions for navigation and subresources.

Configure only trusted endpoints. They receive the entire URL including its query string. No client cookies or provider keys are sent. Redirects from processors are refused. Results must improve the extracted length. Unset both variables to keep all extraction local. The gateway does not install a browser.

## Evaluate routing

Run `pnpm exec tsx scripts/evaluate-relevance.ts` for the synthetic offline suite. Use `--json` for detailed measurements. The fixtures deliberately vary the initial position of useful results. They are test data, not citations.

The optional `qualityRouting` setting applies to general-intent Auto and Parallel searches. It scores developer queries using term coverage, error phrases, versions, source and multi-provider agreement. Auto can wait beyond the soft deadline and try one more route after it reaches the numeric minimum. The default is off. Review [the paired measurements](provider-quality-evaluation.md) before enabling it. `pnpm exec tsx scripts/compare-routing.ts --live` consumes real quota and reports domain matches, elapsed time, attempt counts and estimated tokens.

### Quality diagnostics

Open Request Logs to inspect a bounded sample of search, read and snapshot events. The quality panel uses process-local keyed hashes for short-window repetition. It does not retain raw URLs or queries. This is independent of the existing query logging option.

Run `pnpm exec tsx scripts/search-quality-report.ts --db data/searchhub.db` locally for read-only aggregates. Add `--since 2026-12-13T00:00:00+08:00` to compare earlier and later traffic. Exact repeat counts use a five-minute window per token. Reformulations are a heuristic based on overlap with the previous query. Anonymous traffic shares one scope. Missing query text does not count toward the repeat denominator.

An unreadable credential is excluded from routing without changing its database status. Test it in the provider drawer. If the test reports `credential_decrypt_failed`, check that the configured encryption key matches the database before re-entering the provider key.

### Freshness and GitHub access

Ordinary searches cache for five minutes. News and freshness-filtered searches cache for 90 seconds. Default page freshness is one hour, documentation six hours, versioned documentation one day, GitHub issues and pull requests five minutes and full commit hashes seven days. Cache eviction can occur earlier. Direct page reads can use ETag or Last-Modified validators on the same URL. Explicit refresh bypasses freshness and propagates errors. On transient failures the service can serve a marked `stale_cache` copy for up to an hour. Check `fetchedAt` before relying on time-sensitive content.

Public GitHub reading works anonymously. Optionally configure a dedicated `SEARCHHUB_GITHUB_TOKEN` with public read-only access in the server environment. Never use a personal token with access to private repositories. SearchHub checks public repository metadata anonymously before authenticated follow-up API requests. Release endpoints remain anonymous. An exhausted anonymous quota can still prevent verification. GitHub responses are untrusted content.
