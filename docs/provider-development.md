# Provider development

Each provider has one adapter class and one catalog identity. Adding a provider does not require changes to the router, Key Pool, MCP tools, or admin page.

## Required steps

1. Add or update its metadata and adapter in `apps/server/src/providers/adapters/<id>.ts`.
2. Implement `ProviderAdapter` using `requestJson` (or `requestPublicHttp` for HTML) and accept an injectable `fetcher` for offline unit tests; never call raw `fetch` or add vendor HTTP details to the router.
3. Declare only capabilities and filters that the protocol actually implements and verify end-to-end (e.g., `includeContent`, `freshness`, `includeDomains`).
4. Keep credential acquisition outside the adapter (`KeyPoolService` handles leases and status lifecycle).
5. Add response fixtures and unit tests under `apps/server/src/__tests__/providers.test.ts` covering request mapping, authentication location, filter handling, empty results, malformed JSON, 401, 403, 402, 429, timeout, and large/invalid URLs.
6. Register the adapter in `createDefaultAdapters()` inside `apps/server/src/providers/registry.ts` as an explicit construction.
7. Leave status at `simulated` after mocks pass. Promote to `live_verified` only after recording a real upstream test using a real credential or the documented keyless mode, and update [provider-quality-evaluation.md](./provider-quality-evaluation.md) with multi-dimensional benchmarks.

## Adapter implementation pitfalls & checklist

- **Verify optional request flags**: Ensure flags like `includeContent` actually alter the upstream request body (e.g., `include_raw_content` / `contents.text`), not just response mapping.
- **Keep snippets bounded**: Bound upstream `highlights` / `excerpts` / `raw_content` budgets in the adapter; `normalizer.ts` also enforces `DEFAULT_SNIPPET_MAX_CHARS = 1_200`.
- **Multi-domain SERP syntax**: When synthesizing query strings for `includeDomains`, group multiple domains with `OR` (`(site:a OR site:b)`), never space-separated `AND`.
- **Anti-bot & compression**: Route HTTP through `security/ssrf.ts` (`requestPublicHttp`), which preserves Node 24 `{ all: true }` `lookup` shape and safely decompresses `gzip`/`deflate`/`br` within `maxBytes`.
- **Document lessons**: Record any vendor quirks, rate-limit thresholds, date coverage gaps, or SEO noise patterns in [provider-quality-evaluation.md](./provider-quality-evaluation.md).

## Credential boundaries

Provider identities that use different sites or product plans remain distinct. A regional endpoint or a coding-plan credential cannot share identity with the standard adapter, and introducing a separate adapter is required when a vendor exposes incompatible plans or hosts. A credential failure must not trigger anonymous retry after an authenticated attempt.

Custom endpoints are complete endpoint URLs. SearchHub does not append an implicit path. They must use HTTP or HTTPS on a default port, contain no userinfo/query/fragment, resolve exclusively to public addresses, and are requested through the DNS-pinned provider transport.

## Verification record

Keep sensitive live-verification evidence outside the Git repository. Record:

```text
Provider:
Date (UTC):
Credential alias: (use `N/A - keyless` for credential-free verification)
Endpoint mode: default | custom
Test query:
HTTP/result status:
Result count:
Latency:
Operator:
Promote status: yes | no
```

Store the record in the operator's protected runbook system. Never include the key or an unredacted response containing account data.
