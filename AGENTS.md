# SearchHub — Maintainer & Agent Guide

SearchHub is a self-hosted AI search gateway and MCP server (`apps/server` + `apps/web`). It unifies 13 search providers behind a single REST + MCP interface with a Key Pool, hedged/fallback routing, RRF fusion, SSRF-safe Markdown page fetching, and a Vue 3 operations console.

## Design Philosophy (Lessons from v0.1 Refactor)

1. **Pragmatic Monolith, Zero Premature Splitting**:
   - Keep everything in `apps/server` and `apps/web`. Never split single-process domain logic into micro-packages (`packages/*`) or add build-order friction.
   - Keep routes and modules focused (~100–250 lines). No 1,000-line God files.
2. **Quality Over Catalog Vanity**:
   - Only add providers with real, verified API behavior. Never pad the catalog with unverified "simulated" placeholders.
   - Treat keyless/anonymous-capable providers (`credentialMode: "optional"`) as first-class citizens: support standalone anonymous testing (`POST /providers/:code/test`) and clear UI badges instead of showing `0 / 0 Keys`.
3. **Balance Speed × Quality × Agent Token Cost**:
   - **Sweet-spot snippets by default**: `includeContent` defaults to `false` so `search_web` doesn't blow up LLM context windows, while still returning rich enough highlights (e.g., Exa `numSentences: 5, highlightsPerUrl: 2`, Tavily snippet without `raw_content`) to answer most lookups in one hop.
   - **Clean Markdown for deep reads**: `fetch_url` / `fetch_many` use `@mozilla/readability` + `linkedom` + `cheerio` + `turndown` (GFM) to strip nav/footer/attributes while preserving headings, links, and fenced code blocks.
   - **Hedged `auto` + Zero-Key Fallback**: `auto` uses intent-aware ordering + `1.4s` soft-timeout parallel fusion, and cascades to remaining enabled fallback routes (e.g., keyless `duckduckgo` or anonymous mode) if primary keys hit quota/rate limits.
4. **Concise, High-Craft Operations UI**:
   - Keep `apps/web` focused on high-frequency workflows (Overview & Integration Snippets, Providers & Key Pool Drawer, Search Workbench with Execution Trace, API Tokens, Request Logs with Attempt Drawer, Settings). Avoid redundant pages, heavy custom i18n dictionaries, or inline table inputs.

## Repository Layout

```text
apps/server/src/
  core/        Domain schemas (camelCase), URL normalizer, weighted RRF ranking, case extraction, Markdown heading outlines
  security/    AES-256-GCM SecretBox, Argon2id, SHA-256 tokens, SSRF-safe HTTP, Readability/Turndown Markdown, fetch diagnostics, GitHub discussions
  db/          Drizzle SQLite schema & idempotent DDL (WAL + foreign_keys)
  providers/   base.ts, registry.ts, remote-mcp.ts, adapters/*.ts (1 file per provider)
  keypool/     In-memory concurrency/RPM/quota coordinator + DB status lifecycle
  router/      SearchRouter (auto hedged soft-timeout + fallback cascade, parallel RRF, circuit breaker, TTL cache)
  app/         container.ts, search-service.ts (single boundary for REST/MCP/Playground), rate-limiter.ts, retention.ts
  mcp/         server.ts (tools + Server Instructions), http.ts (Streamable HTTP session manager)
  http/        Hono routes split by domain (public, admin-auth, admin-providers, admin-tokens, admin-logs, app)
  __tests__/   Vitest unit & integration tests (:memory: SQLite, mocked fetchers)
apps/web/src/
  styles/      app.css (Tailwind CSS v4 + Slate/Teal theme tokens)
  components/  AppIcon.vue, StatusBadge.vue, ui/ (ConfirmDialog, ToastHost, UiDrawer, UiModal, UiSwitch)
  composables/ useFeedback.ts, useTheme.ts
  stores/      auth.ts
  views/       LoginView, OverviewView, ProvidersView, SearchView, TokensView, LogsView, SettingsView
  router.ts, api.ts, App.vue, main.ts
docs/          current guides (architecture, operations, mcp, provider-development, provider-status, provider-quality-evaluation, security), README.md index, benchmark-cases.json (extracted real-session corpus), archive/ (superseded planning notes)
openspec/      specs (current behavior) and changes (planned work)
scripts/       extract-benchmark-cases.ts (harvest multi-search cases from DB/harnesses), test-search-real.ts (local live comparison), env/backup helpers
integrations/  Agent configuration templates (Codex, Claude Code, Pi, generic)
deploy/        Deployment manifests and templates
```

## Change Planning

`openspec/` is the planning root. Behavior or documentation changes start as a change under `openspec/changes/<name>/` with a proposal and tasks (specs and design when the change calls for them), and are checked with `openspec validate <name> --strict`. Current behavior lives in `openspec/specs/`. Superseded planning documents are kept under `docs/archive/` and must not be treated as current guidance.

## Implementation Rules & Hard-Won Pitfalls

- **One file per provider**: Add adapters under `apps/server/src/providers/adapters/<id>.ts` and register in `registry.ts`. Always accept an injectable `fetcher` for offline unit tests and default to `requestPublicHttp` (`security/ssrf.ts`) in production.
- **Living provider quality evaluation (`docs/provider-quality-evaluation.md`)**: Maintain `docs/provider-quality-evaluation.md` as the authoritative, continuously updated basis for provider selection, priorities, and routing weights. Whenever adding or modifying a provider adapter, changing routing/ranking/snippet/fetch behavior, or running live search quality benchmarks, update `docs/provider-quality-evaluation.md` with observed multi-dimensional metrics (latency, token cost, official-doc accuracy, error/Issue localization, Chinese quality, freshness, filter compliance, stability), provider dev/usage lessons and pitfalls, and append a dated entry to its changelog.
- **Real-session benchmark corpus (`docs/benchmark-cases.json`)**: Periodically extract real repeated-search / query-reformulation cases and common query patterns from local agent harness transcripts (Antigravity, OpenCode, Claude/Codex) and `data/searchhub.db` using `scripts/extract-benchmark-cases.ts` (`--merge`), sanitize secrets, and use `scripts/test-search-real.ts --cases docs/benchmark-cases.json` for regression checks.
- **Single application boundary**: REST, MCP, and Admin Playground must all call `SearchService` and propagate `apiTokenId` / `allowedProviders` consistently.
- **Consistent `camelCase` contracts**: All REST payloads, MCP schemas, and Web UI types use `camelCase`. Never mix `snake_case` in fallback branches.
- **Real diagnostics in tests/checks**: Credential and anonymous test endpoints must measure real `latencyMs` and reuse `KeyPoolService` error classification (`401` invalid, `402` exhausted, `429`/`403` cooldown, `5xx`/timeout circuit only).
- **Rate-limit windows**: Monthly token limits use `30 * 86_400_000` ms (not 365 days).
- **Token security**: Store SHA-256 hashes (for auth lookup) and AES-256-GCM encrypted copies (`SecretBox`, for on-demand admin re-copying via `GET /api/admin/v1/tokens/:id/secret` with `Cache-Control: no-store`) of API tokens (`api_tokens`). Never log or return decrypted provider secrets.
- **Node 24 SSRF `lookup` quirk**: `net.connect` passes `{ all: true }` to custom `lookup`; `security/ssrf.ts` must return `[{ address, family }]` when `opts.all` is truthy.
- **MCP `stdio` hygiene**: Log strictly to `stderr` in `apps/server/src/stdio.ts` so `stdout` stays pure JSON-RPC.
- **Vue TypeScript (`vue-tsc`)**: Avoid complex inline template-literal attributes alongside `reactive()` `v-model` bindings; prefer `computed()` labels and `ref()` form objects where needed.

## Verification Commands

Always run these before committing changes:

```bash
pnpm typecheck
pnpm test:unit
pnpm --filter @searchhub/web build
```

Optional live benchmark against locally configured keys in `data/searchhub.db`:

```bash
pnpm exec tsx scripts/test-search-real.ts
```
