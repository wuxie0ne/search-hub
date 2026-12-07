# Changelog

All notable changes to this project are documented here. The format follows Keep a Changelog and the project uses Semantic Versioning.

## [Unreleased]

### Changed

- Page reads check negotiated Markdown for source markup and can request the HTML representation once within the same fetch deadline. Quality notes identify which representation was used.

## [0.2.0] - 2026-12-05

### Added

- Curated 13-provider catalog (`keenable`, `parallel`, `exa`, `tavily`, `linkup`, `serper`, `brave`, `bocha`, `zhipu`, `metaso`, `searxng`, `anysearch`, `duckduckgo`) with generic keyed-to-anonymous fallback and mode-specific `anonymousSupportedFilters`.
- Paginated `fetch_url` / `fetch_many` Markdown extraction (`offset`, `totalLength`, `nextOffset`, full-page cache, concurrency cap 5) and `publishedAt` extraction.
- AES-256-GCM encrypted API token copies (`GET /api/admin/v1/tokens/:id/secret` with `Cache-Control: no-store`) for on-demand admin re-copy alongside SHA-256 auth lookup.
- Router diagnostics (`RouterError` + `search_logs.attemptsJson`) and an upstream attempts column with an attempt drawer in Request Logs.
- Multi-stage BuildKit-cached `Dockerfile` and `docker-compose.dev.yml` (`tsx watch`) hot-reload workflow.
- Custom Vue 3 + Tailwind CSS v4 operations console with Light/Dark theme toggle, replacing Element Plus.

### Changed

- Tightened MCP context budgets (`search_web` default `maxResults: 5`, `maxSnippetChars: 700`; `search_many` default `maxSnippetChars: 500`, `maxTotalSnippetChars: 8000`; `fetch_many` default `maxTotalCharacters: 16000`).
- Unified REST and MCP quota accounting per accepted logical query (`search_many` / `fetch_many` reserve upfront; handshakes, `get_capabilities`, and `get_provider_status` use lightweight RPM only).
- Enforced `strictFilters` freshness dropping with `unverifiedFreshnessCount`, case-preserving TTL cache keys with automatic invalidation on route/policy updates, and public boundary filtering of disabled providers and internal fields.
- Switched Dependabot updates to a monthly cadence with tightened open PR limits.

## [0.1.0] - 2026-11-23

### Added

- Mise-pinned TypeScript monorepo, Vue operations console, SQLite migrations, and a single-container in-process runtime.
- Twenty-six provider catalog entries and eight mock-tested REST adapters.
- Unified Auto, Fallback, Parallel and Single routing with capability/filter checks, RRF, URL deduplication, caching, and metrics.
- AES-256-GCM provider credentials and recoverable Agent tokens, Argon2id admin sessions, hashed token authentication, CSRF, rate limits, audit logs, and SSRF-pinned HTTP.
- Administrator-only reveal and copy actions for provider keys and Agent tokens, plus copy-ready MCP and REST integration examples on the overview page.
- Streamable HTTP and stdio MCP with six tools, six prompts, resources, and Server Instructions.
- Docker Compose deployment, health checks, backups, CI, and Agent integration templates.
