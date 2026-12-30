# SearchHub

SearchHub is a self-hosted AI search gateway and MCP server. It exposes one unified REST + MCP search and page-reading interface for agents while managing 13 curated provider adapters, encrypted Key Pool credentials, automatic keyed-to-anonymous fallback, intent-aware routing, TTL caching, and a Vue 3 + Tailwind CSS v4 operations console.

## Current implementation

- **Pragmatic TypeScript monolith** on Node.js 24 (`apps/server` + `apps/web`), with `mise` pinning Node.js (`24.22.3`) and `pnpm` (`12.28.0`).
- **Hono REST + Admin API and official `@modelcontextprotocol/sdk` server** supporting Streamable HTTP (`/mcp`, Bearer authentication + session isolation) and `stdio` transport.
- **Seven MCP tools by default** (set `MCP_TOOL_PROFILE=standard` for five or `minimal` for two) with context-aware response budgets and paginated page reading:
  - `search_web` (defaults: `maxResults: 5`, `maxSnippetChars: 700`)
  - `search_many` (up to 5 queries, optional `mergeResults` with a shared `searchId`, defaults: `maxSnippetChars: 500`, `maxTotalSnippetChars: 8000`)
  - `get_search_content` (read a numbered result from a short-lived search snapshot)
  - `fetch_url` (public page reading with `contentType`, `kind`, `qualityNotes`, pagination via `offset` / `totalLength` / `nextOffset`, `headingsOnly`, `section`, `extract`, and same-site documentation discovery via `discover`)
  - `fetch_many` (up to 10 URLs, concurrency cap 5, default `maxTotalCharacters: 16000`)
  - `get_capabilities`, `get_provider_status`
- **13 curated providers**: `keenable`, `parallel`, `exa`, `tavily`, `linkup`, `serper`, `brave`, `bocha`, `zhipu`, `metaso`, `searxng`, `anysearch`, and `duckduckgo`. Six providers (`keenable`, `parallel`, `exa`, `searxng`, `anysearch`, `duckduckgo`) declare `credentialMode: "optional"`, supporting keyless/anonymous execution, standalone anonymous testing, and automatic keyed-to-anonymous fallback with mode-specific `anonymousSupportedFilters`.
- **Routing, freshness, and reliability**:
  - `auto` (intent-aware hedged soft-timeout + fallback cascade), `fallback`, `parallel` (weighted RRF + domain diversity cap), and `single`.
  - Best-effort filter relaxation with `ignoredFilters`, or `strictFilters: true` (hard-drops known expired items and reports `unverifiedFreshnessCount`).
  - Key Pool with process-local concurrency and RPM, SQLite-backed long-window quotas and cooldowns, circuit breaker, and case-preserving TTL search cache (auto-invalidated on route or policy updates).
  - [Channel history and anonymous search proxies](docs/operations.md#channel-history-and-anonymous-proxies). The console shows outcomes and latency over 1 hour, 24 hours or 7 days. SearchHub collects four public HTTP CONNECT lists, verifies each node over HTTPS and ranks it by search results per provider. Set the interval in the console from 5 minutes to 24 hours (default 12 hours). Public relays can see connection metadata. Set `SEARCHHUB_PROXY_PUBLIC=false` for direct routing without a pinned feed.
- **Security & unified quota accounting**:
  - SQLite (Drizzle ORM, WAL, foreign keys, idempotent DDL), AES-256-GCM provider credentials, Argon2id admin passwords, and SHA-256 token lookup alongside AES-256-GCM encrypted token copies for on-demand admin re-copy (`GET /api/admin/v1/tokens/:id/secret` with `Cache-Control: no-store`).
  - REST and MCP account search quota per accepted logical query (`search_many` / `fetch_many` reserve batch counts upfront), while handshakes, tool discovery, `get_capabilities`, and `get_provider_status` use lightweight RPM limiting only.
  - SSRF-safe public HTTP transport and page fetching with DNS resolution, private-address checks, pinned connections, redirect validation, size limits, and timeouts.
- **Operations console (`apps/web`)**: Vue 3 + Tailwind CSS v4 + Pinia + Vue Router with Light/Dark theme toggle — Overview & Integration Snippets, Providers & Key Pool Drawer, Search Workbench with Execution Trace, API Tokens, Request Logs with Attempt Drawer, and Settings.

## Quick start

### Local development (`mise`)

```bash
mise run bootstrap
mise run env:init
mise run dev
```

To build the web console and run the server in production mode locally:

```bash
mise run prod
```

Open `http://localhost:8080` (or `http://localhost:5173` during `mise run dev`). Use the initial administrator password printed by `mise run env:init`. The script creates `.env` with mode `0600`; it is ignored by Git.

### Docker Compose (Production & Development)

1. **Initialize `.env` and match host UID/GID permissions**

   Generate `.env` if you have not already (`mise run env:init` or `node scripts/generate-env.mjs`), then set `SEARCHHUB_UID` and `SEARCHHUB_GID` in `.env` to match your host user so the container has write access to `./data`, `./logs`, and `./backups` (avoiding `SQLITE_READONLY` errors):

   ```bash
   SEARCHHUB_UID=$(id -u)
   SEARCHHUB_GID=$(id -g)
   ```

2. **Production build & run (BuildKit-cached)**

   ```bash
   DOCKER_BUILDKIT=1 docker compose up -d --build
   ```

   The multi-stage `Dockerfile` uses BuildKit cache mounts (`id=searchhub-pnpm-store`) for the pnpm store so incremental rebuilds avoid re-downloading workspace dependencies. The container runs as `SEARCHHUB_UID:SEARCHHUB_GID`, exposes `${HTTP_PORT:-8080}:8080`, and passes its healthcheck via `/health/ready`.

3. **Development hot-reload (`docker-compose.dev.yml`)**

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.dev.yml up
   ```

   `docker-compose.dev.yml` mounts `./apps/server/src` and `./apps/web/dist` read-only and starts the server with `tsx watch`, so backend edits reload automatically without rebuilding the image. When changing frontend files under `apps/web/src`, run `pnpm --filter @searchhub/web build` on the host (or use `mise run dev` for Vite HMR).

Read [operations](docs/operations.md) before exposing SearchHub to the internet.

## Create an Agent token

1. Sign in as administrator.
2. Open **API Tokens** and create a token with scopes, provider allowlists, rate limits, and optional expiry.
3. The token can be re-copied on demand by administrators (backed by AES-256-GCM encryption; API/MCP authentication verifies its SHA-256 hash).
4. Configure your agent using the copy-ready snippets on the **Overview** page (Codex, Claude Code, generic Streamable HTTP, local `stdio`, and REST) or the templates under `integrations/`.

REST example:

```bash
curl -H "Authorization: Bearer $SEARCHHUB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"query":"Qwen3 architecture","strategy":"auto","language":"en"}' \
  http://localhost:8080/api/v1/search
```

MCP endpoint: `http://localhost:8080/mcp` (use HTTPS outside localhost). Durable state lives in the bind-mounted SQLite file `data/searchhub.db`; the Compose stack runs SearchHub as a single self-contained service.

## Repository layout

```text
apps/server    Hono REST/Admin API, MCP server, Key Pool, router, SSRF fetcher, Drizzle SQLite DB
apps/web       Vue 3 + Tailwind CSS v4 operations console
docs/          Architecture, operations, MCP, provider guide, benchmark corpus & evaluation
scripts/       Env generation, DB backups, benchmark extraction, live quality checks
integrations/  Agent configuration templates
deploy/        Deployment manifests and templates
```

See [architecture](docs/architecture.md), [operations](docs/operations.md), [MCP integration](docs/mcp.md), [provider guide](docs/provider-development.md), [provider status](docs/provider-status.md), [provider quality evaluation](docs/provider-quality-evaluation.md), and [security](docs/security.md).

## Verification

```bash
pnpm typecheck
pnpm test:unit
pnpm --filter @searchhub/web build
```

Optional local live search benchmark against keys configured in `data/searchhub.db` (separate from CI):

```bash
pnpm exec tsx scripts/test-search-real.ts
pnpm exec tsx scripts/test-search-real.ts --cases docs/benchmark-cases.json
```

## License and references

This implementation is original SearchHub code. Public reference projects informed requirements and architectural comparisons only; their licenses and attribution are recorded in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
