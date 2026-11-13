# SearchHub

SearchHub is a self-hosted search gateway and MCP server. It gives agents one search interface while the server manages provider adapters, encrypted credentials, process-local Key Pool coordination, routing, cache, quality metrics, and an operations console.

## Current implementation

- Modular TypeScript monorepo on Node.js 24, with `mise` pinning Node.js and pnpm.
- Hono REST API and official MCP TypeScript SDK server.
- Streamable HTTP MCP transport with Bearer authentication and session isolation, plus stdio transport.
- Six MCP tools, six prompts, four static resources, and a provider-capability resource template.
- A 26-provider catalog with adapters for all target channels. REST and hosted MCP protocol paths have deterministic request/response fixtures; channels remain `simulated` until an operator completes real credential or documented keyless verification.
- SQLite schema with WAL, foreign keys, bounded lock waits, and forward-only startup migrations.
- Process-local RPM, concurrency, leases, cooldown, circuit breaker, search cache, and rate limits for a single-instance deployment.
- AES-256-GCM provider credential and recoverable Agent-token storage, Argon2id administrator passwords, hashed token authentication material, CSRF checks, login lockout, and audit logging.
- Auto, Fallback, Parallel, and Single routing with capability matching, explicit-filter errors, URL normalization, deduplication, and RRF ranking.
- Vue 3 operations console for providers, credentials, search comparison, monitoring, tokens, history, settings, and audit logs.
- Cross-provider Key Pool listing with search, status filtering, sortable usage and quota columns, administrator-only key reveal/copy actions, and key-only credential creation with safe defaults.
- SSRF-resistant public URL fetching and provider HTTP transport with DNS resolution, private-address checks, pinned connections, redirect validation, size limits, and timeouts.

Adapters without mock tests are explicitly `planned`. Mock-tested adapters are `simulated`. An adapter is promoted to `live_verified` only after an operator runs it with a real provider credential or documented keyless mode and records the verification.

## Quick start

```bash
mise install
mise run env:init
pnpm install --frozen-lockfile
pnpm --filter @searchhub/web build
mise exec -- pnpm --filter @searchhub/server start
```

Open `http://localhost:8080`. Use the initial administrator password printed by `mise run env:init`. The script creates `.env` with mode `0600`; it is ignored by Git.

For development with Vite:

```bash
mise run dev
```

The production Compose stack:

```bash
docker compose up --build -d
```

Read [operations](docs/operations.md) before exposing SearchHub to the internet.

## Create an Agent token

1. Sign in as administrator.
2. Open **API Tokens** and choose scopes, provider allowlists, rate limits, expiry, and a name.
3. The token is stored encrypted for administrator-only reveal and copy. Authentication continues to use its SHA-256 hash.
4. Configure the Agent using the templates under `integrations/`.

REST example:

```bash
curl -H "Authorization: Bearer $SEARCHHUB_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"query":"Qwen3 architecture","strategy":"auto","language":"en"}' \
  http://localhost:8080/api/v1/search
```

MCP endpoint: `http://localhost:8080/mcp` (use HTTPS outside localhost). Durable state lives in the bind-mounted SQLite file `data/searchhub.db`; the production Compose stack runs the SearchHub application as its only service.

The overview page includes the live MCP endpoint and copy-ready Codex, Claude Code, generic Streamable HTTP, local stdio, and REST examples.

## Repository layout

```text
apps/server       REST, Admin API, MCP, application bootstrap
apps/web          Vue 3 operations console
packages/*        Contracts and independently tested gateway modules
migrations/       Forward-only SQLite migrations
integrations/     Agent configuration and instruction templates
docs/             Architecture, development, security, and operations guides
tests/            Cross-package smoke tests and fixtures
```

See [architecture](docs/architecture.md), [development plan](docs/development-plan.md), [provider guide](docs/provider-development.md), [provider status](docs/provider-status.md), and [MCP integration](docs/mcp.md).

## Verification

```bash
mise exec -- pnpm -r typecheck
pnpm test:unit
pnpm --filter @searchhub/web build
```

Real provider verification is intentionally separate from CI and requires operator-supplied keys.

## License and references

This implementation is original SearchHub code. The public reference projects informed requirements and architectural comparisons only. Their licenses and attribution are recorded in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
