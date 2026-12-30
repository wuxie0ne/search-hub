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

## Channel history and anonymous proxies

Open **渠道与 Key 池 → 历史状态** to compare 1 hour, 24 hours or 7 days of retained SQLite history. Administrators can also request `GET /api/admin/v1/providers/history?window=24h` with `1h`, `24h` or `7d`. The time range is rolling, subject to log retention, and includes disabled channels that still have samples. Disabling query text logging does not affect this report.

- Each recorded route attempt counts separately, including refinements. A key-to-anonymous fallback inside one adapter route produces one final outcome. Cache hits, skips, queue expirations, local configuration errors, unsupported filters and standalone tests are excluded.
- Availability counts success plus empty responses. The result rate counts only nonempty results after normalization and filtering. Both divide by counted attempts. Rate limits are a subset of failures. A missing sample yields null rates and latencies.
- Average and nearest-rank P95 use recorded route durations including failures and timeouts. The 12 trend segments split the selected range evenly from oldest to newest. Each segment shows the share of attempts that returned results.

### Configure egress

Public collection is enabled by default. **渠道与 Key 池 → IP 代理池** shows the source counts, next scheduled run, connectivity progress and admitted nodes. Select a provider to inspect its node scores. **设置间隔** accepts whole minutes from 5 minutes to 24 hours and defaults to 12 hours. The editor previews the next run relative to the last start. Saving preserves the current batch and all scores. An overdue schedule starts one batch immediately. **立即采集** starts or joins a batch and the next run is timed from its start. **停用** stops collection and removes the stored subscription and public inventory. Direct routing then persists across restarts. **开启公开采集** reuses the saved interval and needs no subscription.

Only anonymous searches and standalone anonymous tests at default endpoints use this pool. Requests with a key, custom endpoints and page reads always bypass it. SearchHub resolves the target locally, checks its public address, sends CONNECT to the numeric destination on port 443 and verifies the original TLS hostname. Treat public proxies as untrusted. Operators can observe the connecting address, destination and timing. Follow each provider's access policies. To force direct routing in a deployment, unset `SEARCHHUB_PROXY_FEED` and set `SEARCHHUB_PROXY_PUBLIC=false`.

### Public admission and retention

1. Each batch fetches the HTTP lists from [monosans](https://github.com/monosans/proxy-list), [IPLocate](https://github.com/iplocate/free-proxy-list), [Proxifly](https://github.com/proxifly/free-proxy-list) and [TheSpeedX](https://github.com/TheSpeedX/PROXY-List) over HTTPS. Each fetch has an 8-second timeout, a 256 KiB limit and no redirects. Public candidates must have a public IPv4 address and a conventional HTTP proxy port. The console counts candidates per source before cross-source deduplication. The four lists contribute in turn. Unavailable sources do not block the others. The **通过** ratio shows passed checks over completed checks for each source. A duplicate is attributed only to the first source that contributes it. Retained endpoints missing from every list count only in batch totals. Older snapshots keep their candidate counts without inferred check results. New sources show **待首次采集** until the next run.
2. Each batch checks up to 100 distinct endpoints, four at a time, including retained nodes. Each has four seconds to tunnel a GET to [Mozilla's connectivity endpoint](https://detectportal.firefox.com/success.txt), pass certificate verification and return HTTP 200 with the fixed text `success`. The client allows 64 bytes, rejects redirects and never retries a probe directly. Checks carry no user queries or keys. They affect neither search history nor provider scores.
3. The console distinguishes a passed connectivity check from a nonempty search result. New nodes enter only after the batch completes. Failed rechecks immediately disqualify old nodes. A public check expires after one configured interval. The 36-hour retention limit stays fixed. With no eligible nodes the next request goes directly to the provider, unless the channel is paused.
4. Reserve up to 30 places for previous high-scoring nodes before filling the remaining places. A qualifying channel needs two or more nonempty responses, a nonempty response within the last 36 hours, a score of at least 70 without the concurrent load penalty, no outstanding failures and no cooldown. A node missing from fresh lists stays eligible only on qualifying channels for up to 36 hours since its last listing. If all sources are down, recheck the previously admitted list without extending the listing timestamps. All failed checks leave the pool empty.
5. SQLite stores the public batch, timestamps, cooldowns and per-channel measurements. It excludes in-flight counts and query text. A restart restores the remaining delay. HTTP and stdio processes sharing the database coordinate each batch using a short SQLite lease. Abandoned leases expire after three minutes. Each process batches its observation writes for up to one second and merges saved measurements before the next selection of retained nodes. Active requests and in-memory routing decisions remain process-local. The console changes the running HTTP process immediately. While idle, other active public collectors check the local SQLite interval at least once a minute and before a scheduled batch. Restart separate stdio processes after changing collection mode or private subscriptions.

### Ranking and backoff

Scores start at 50 per provider and endpoint. A nonempty adapter result, empty response and failure contribute 1, 0.4 and 0 with 35% weight on the newest observation. Smoothed search latency and concurrent work reduce the score. Previously unused nodes with equal scores favor faster connectivity checks. Every tenth selection samples the least recently used eligible node. Failures trigger exponential cooldown from 30 seconds to 15 minutes. Cancelled hedges do not reduce scores. Limit and access-denial signals pause the whole anonymous channel for at least 30 seconds and honor longer Retry-After hints. A failed search is never replayed through another proxy. Node scores are independent of provider routing weights.

### Private overrides and admin API

An existing private subscription replaces public collection entirely. When the pool is off, **自有订阅** saves an encrypted HTTPS URL that administrators may update or remove. A pinned `SEARCHHUB_PROXY_FEED` takes precedence over all other modes and locks console edits. Its optional `SEARCHHUB_PROXY_REFRESH_SECONDS` accepts 60–86400 seconds and defaults to 43200. Private lists must be served on HTTPS port 443 with one authorized public HTTP CONNECT endpoint per line in `IPv4:port` or `http://IPv4:port` form. Up to 100 distinct endpoints enter this separate pool. Private endpoints skip the public connectivity probe and retain scores in memory. A new private list removes missing nodes. Failed private refreshes expire after three intervals.

All routes below require an admin session under `/api/admin/v1/proxy-pool`. Timestamps use Unix milliseconds.

| Method and path             | Behavior                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /?provider=duckduckgo` | Read mode, `intervalSeconds`, per-source candidate counts and check results, `checked`, `checkTotal`, `passed`, `refreshing`, `refreshFailed`, `nextRefreshAt`, `storageFailed` and ranked nodes. The subscription URL is omitted.                                                                                                                           |
| `POST /refresh`             | Start or join a public batch (HTTP 202). Poll GET until it completes. Private refreshes return the outcome directly.                                                                                                                                                                                                                                         |
| `PUT /`                     | Send `{"mode":"public","intervalSeconds":21600}` to set a six-hour public interval. Omit the interval to reuse the saved value. Public intervals are multiples of 60 from 300 to 86400 seconds. Send `{"feed":"https://proxy.example.org/authorized.txt","intervalSeconds":43200}` for a private list. Sending only `intervalSeconds` edits the active mode. |
| `DELETE /`                  | Disable collection, clear saved sources and nodes, and return to direct routing.                                                                                                                                                                                                                                                                             |

### Diagnose a slow search

Copy the server-generated `requestId` into **请求日志 → 精确匹配 ID**. The table pages through retained SQLite logs, including rows without query text. The admin endpoint `GET /api/admin/v1/logs` accepts `requestId` for equality, `q` for literal substring matching, `status`, `limit` (1–200) and `offset`. Results are newest first and include `hasMore`. Refresh from page one when new traffic arrives. For REST failures use the `X-SearchHub-Request-Id` header. The separate `X-Request-Id` header still echoes caller correlation IDs.

Open the timeline to compare route start offsets and durations in milliseconds. Durations include queueing. A route can make zero adapter calls while waiting or two when a credentialed call falls back to anonymous mode. Cancelled calls count toward usage but do not lower channel availability. These counters cannot determine provider billing or internal HTTP retries. Older rows lack offsets and use estimates. The new `dedup_hit` column defaults to false on historical rows. A coalesced follower shares an in-flight operation and carries no duplicate attempts. Process-local cache diagnostics reset on restart.

**系统设置 → 提前启用备用渠道** controls `earlyFallback`, off by default. At the 1.4-second Auto deadline, a zero-result batch with a finished route, a pending peer and spare global capacity can start one more eligible provider. This consumes one follow-up slot. Once enough evidence arrives, the router cancels outstanding peers. A slow primary that would have succeeded shortly afterward can make this extra call unnecessary. Disable the setting and save to restore default scheduling. Restart separately running stdio clients to reload persisted settings.

Preview paired trials with `pnpm exec tsx scripts/compare-routing.ts --feature=earlyFallback --extended`. Replace the feature with `autoRefine` or `qualityRouting` to isolate another switch. The 50-case plan makes 100 searches only with `--live`. Use an isolated database copy and budget for multiple adapter calls per search. The two arms share provider cooldowns and connection state. Review the matched pages manually before changing routing defaults.
