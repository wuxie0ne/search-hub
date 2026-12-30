# Architecture

SearchHub is a modular monolith. HTTP, Admin API, MCP, routing, and provider execution share one application process, while package boundaries prevent the UI, MCP layer, and router from depending on vendor protocol details.

## Dependency direction

```mermaid
flowchart LR
  UI[Vue Admin] --> Admin[Admin REST]
  REST[REST / MCP] --> App[Search Application]
  Admin --> DB[(SQLite file)]
  App --> Router
  Router --> Runtime[Provider Runtime]
  Runtime --> KeyPool
  Runtime --> Adapter
  Runtime -->|Default anonymous endpoint| ProxyPool[Anonymous Proxy Pool]
  ProxyPool --> Adapter
  ProxyPool --> DB
  KeyPool --> State[(Process-local Key Pool state)]
  KeyPool --> DB
  Router --> Normalize[Normalizer / RRF]
  App --> Logs[(Search + Audit Logs)]
  App --> Cache[(Process-local TTL cache)]
```

- `provider-contract` defines request, response, capability, and error shapes.
- `providers` owns protocol adapters and the catalog. Adapters never acquire credentials or coordinate fallback.
- `keypool` owns credential selection, credential state effects, leases, and rate/concurrency reservation.
- `proxy` collects public lists, checks each candidate over HTTPS, persists per-provider observations in SQLite and selects a verified endpoint for eligible anonymous requests. See [public admission and retention](operations.md#public-admission-and-retention).
- `runtime` owns process-local rate limits, TTL caches, and provider circuits.
- `router` owns capability matching, strategy selection, provider timeouts, circuit policy, fallback thresholds, and cache semantics.
- `normalizer` and `ranking` accept unified provider output and never inspect vendor response payloads.
- `search-application` is the only boundary used by REST and MCP. It records one request and all provider attempts.
- `database` stores durable configuration, credentials, request history, quota snapshots, daily aggregates, sessions, and audit events in a local SQLite file with WAL and foreign keys enabled.

## Search request lifecycle

1. An API/MCP Bearer token is hashed and validated against `api_tokens`; its AES-256-GCM-encrypted copy is available only through audited administrator reveal/copy actions.
2. Token scope, provider allowlist, RPM, daily, and monthly limits are enforced in process.
3. The router filters installed adapters by enabled state, capability, explicit filters, requested/allowed providers, and circuit state.
4. Cache lookup uses query, strategy, provider set, intent, language, region, freshness, domain filters, result limits, minimum results, and credential access mode.
5. The selected route acquires a credential from the Key Pool. The process-local coordinator enforces RPM, concurrency, local quotas, and TTL leases.
6. The adapter makes the provider request. A keyed request uses a short-lived decrypted credential and bypasses the proxy pool. A default anonymous route can use a verified public relay. Page reads remain direct.
7. Every provider response is normalized, invalid URLs are removed, and parallel batches are deduplicated and merged with RRF (`k=60`).
8. Durable request and attempt records are written, including internal credential IDs but never secrets.

## Failure semantics

- `401`: invalidate only that credential.
- `402` or an explicit exhausted response: exhaust that credential.
- `403`: temporary isolation and provider fallback; it is not proof that a key is permanently invalid.
- `429`: credential cooldown using `Retry-After` when available.
- Timeout, cancellation, and `5xx`: keep credential state and apply provider/router failure policy.
- Empty result: successful API operation, but fallback is allowed when it misses `min_results`.
- Unsupported explicit filtering: fail the request when no compatible provider exists. Filters are never silently removed.

## Persistence and deployment scope

SQLite is the durable source for configuration and history. It runs in WAL mode with foreign keys enabled and a bounded busy timeout. A consistent backup is produced through SQLite's online backup API.

RPM counters, concurrency leases, weighted cursors, circuits, and TTL caches are intentionally process-local. This keeps deployment to one container and is sufficient for the current single-instance use case. A process restart clears those transient values; persistent credential status and historical totals remain in SQLite. MCP HTTP sessions are also process-local.

Use one long-running application instance per database. A short SQLite lease prevents duplicate public proxy checks if an HTTP process and a local stdio client overlap. Other process-local controls stay independent. Do not place SQLite on NFS or another network filesystem. Multi-instance horizontal scaling would require a separate coordination layer, but that is outside the current architecture.
