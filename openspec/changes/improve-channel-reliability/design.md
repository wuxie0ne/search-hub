## Context

SearchService builds routes from optional and required adapters. Keyless calls include REST, HTML and remote Streamable HTTP. SQLite search_logs already records route attempts.

## Goals / Non-Goals

Measure channel history without issuing probes. Preserve key and fetch isolation, routing limits and token scopes. Use fixed public HTTPS lists and avoid replay on rate limits.

## Decisions

- Collect public HTTP lists from monosans, IPLocate, Proxifly and TheSpeedX over HTTPS every 12 hours by default. Keep custom feeds as isolated overrides. Pin the validated destination address and verify the provider hostname inside TLS. Keep routing and health in process with bounded exploration, cooldown, last-good expiry and single-flight refresh. Bypass custom endpoints and fall back to direct when the pool is empty.
- Aggregate retained attempt outcomes in one indexed time range. Show sample sizes, useful result rate, empty responses, failures, timeouts and latency separately from live state.
- Preserve stateful MCP and return 404 for stale session IDs, 400 for missing IDs and 403 for cross-token access.

## Risks / Trade-offs

Proxy operators observe destination metadata. Show public source provenance, keep secrets out of diagnostics, and preserve end-to-end TLS. Persist bounded public health data and collection timestamps in SQLite. History is limited by retention and keyed fallback attempts may be collapsed by existing route logging.

## Migration Plan

No schema migration required. Disable the pool from the console for direct routing. Restore the next collection time from the last attempt so restarts do not trigger redundant traffic.

The admin console can store a subscription in the existing settings table using SecretBox. An environment subscription takes precedence and disables console edits. Replacing a feed discards prior nodes and cancels collection.

Public lists contribute round-robin candidates up to 100 distinct validated endpoints. Before filling the pool reserve up to 30 slots for endpoints with at least two nonempty responses, a score of 70 or higher and no outstanding failure streak on a channel. Age out missing addresses after 36 hours without a listing and require a recent successful result. A failed collection preserves the last good list within its expiry window. Use a bounded HTTPS connectivity request with a fixed expected body for admission. Do not probe with search queries.

Coordinate collection with a short SQLite lease shared by HTTP and stdio instances. Never hold a database transaction during network I/O. Expire abandoned leases and reject persistence of superseded batches. Stop pending probes when stdio input closes.

For processes sharing one public batch, fold local observation deltas into the saved counters under a short write transaction. Consult peer outcomes before retaining nodes, preserve the longest cooldown and keep in-flight counts local.

The console accepts whole-minute public intervals from 5 minutes through 24 hours. This accommodates the bounded check batch and three-minute collection lease. Keep the schedule in SQLite independently of both private subscriptions and the last public snapshot. Recalculate from the last start on edit and finish any running batch. Use the selected interval for check validity and keep the 36-hour listing and hit limit independent.

Interleave source lists and count each checked endpoint under the first source to contribute it. Prior retained addresses missing from current lists contribute only to batch totals. Preserve older snapshots that lack per-source check counts and distinguish missing data from a source returning zero candidates.

Before a scheduled collection, active public collectors re-read their shared interval from SQLite at most one minute apart while idle. Interval edits in HTTP apply immediately. These timer checks only read the local schedule and do not pull public lists.
