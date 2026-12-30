# MCP and Agent integration

SearchHub exposes Streamable HTTP at `/mcp` and stdio through `pnpm --filter @searchhub/server start:stdio`.

The administrator overview page shows the configured public MCP endpoint and copy-ready Codex, Claude Code, generic JSON, stdio, and REST examples. The endpoint uses `PUBLIC_ORIGIN` and `MCP_PATH`, so remote deployments should set `PUBLIC_ORIGIN` to the address clients use.

## Authentication and transport

Remote MCP uses `Authorization: Bearer <SearchHub token>`. Tokens need `search:read`; `fetch:read` enables page retrieval and `providers:read` enables capabilities/status. A provider allowlist restricts both explicit provider choices and Auto routing. MCP sessions are bound to the authenticating token.

The HTTP transport validates Origin, Host/Origin rebinding settings, body size, protocol negotiation, cancellation, and request timeouts. The stdio entry writes protocol messages to stdout and diagnostics to stderr only.

## Tools

| Tool                  | Use                                                    | Scope                          | Upstream effect                         |
| --------------------- | ------------------------------------------------------ | ------------------------------ | --------------------------------------- |
| `search_web`          | One unified search                                     | `search:read`                  | May consume provider quota              |
| `search_many`         | 1-5 independent directions                             | `search:read`                  | May consume quota for each query        |
| `get_search_content`  | Read a saved hit by 1-based index (up to 100)          | `search:read` and `fetch:read` | May fetch the original URL              |
| `fetch_url`           | Read a source, outline, section, extract, or discovery | `fetch:read`                   | The fetch cache can satisfy the request |
| `fetch_many`          | Read 1–10 public sources concurrently                  | `fetch:read`                   | Up to five concurrent fetches           |
| `get_capabilities`    | Discover types, filters, providers, limits             | `providers:read`               | No upstream call                        |
| `get_provider_status` | Sanitized health, latency, quota availability          | `providers:read`               | No upstream call                        |

### Tool profiles

`MCP_TOOL_PROFILE=full` is the default and registers all seven tools. `standard` registers `search_web`, `search_many`, `get_search_content`, `fetch_url`, and `fetch_many`; it omits `get_provider_status` and `get_capabilities`. `minimal` registers only `search_web` and `fetch_url`. Profiles are chosen at startup and apply to every MCP session. Agents must condition their workflow on the tools actually advertised in the current session and must not call an unadvertised tool. With `standard` or `minimal`, skip capability/status preflight and search directly; with `minimal`, use `search_web` for discovery and `fetch_url` to verify primary sources.

## Reuse a search

Pass the returned `searchId` and a one-based `resultIndex` to `get_search_content` or `POST /api/v1/search/content`. Saved provider content can be shorter than the original page. If no content was saved, SearchHub fetches the public URL. Use `offset` and `maxCharacters` to paginate. A read costs one quota unit. The process retains snapshots for up to 15 minutes, 500 entries or 8 MiB. Use the same token and retain access to all contributing providers. Search again after expiry or restart.

For `search_many` and `POST /api/v1/search/many`, set `mergeResults` and optionally `maxTotalResults` to receive a combined `results` list with `matchedQueries`. The merged response keeps the baseline `results`, `searches`, and `budget` fields; `searches` then contains errors only. It also returns a top-level `searchId` for the merged ordering, so `get_search_content` can read a merged row by its 1-based index (up to 100). The default grouped format keeps individual search IDs. The 8,000-character shared snippet budget counts ellipses. Use `maxTotalContentChars` separately when requesting content.

## Read a section of a long page

1. Call `fetch_url` with `{ "url": "<public URL>", "headingsOnly": true }`. The response has empty `content` and returns up to 50 Markdown `#` headings in `headings`, subject to a 4,000-character serialized outline budget. Check `headingsTruncated` for omitted entries.
2. Call `fetch_url` with the same URL and the chosen heading's `offset`. Offsets use UTF-16 code units in the full Markdown. Use `maxCharacters` to limit the returned text and `nextOffset` to continue.

Alternatively, pass `section` as heading text to return that section without a separate outline call. Matching is case-insensitive against Markdown headings and returns the first match through the next heading of the same or higher level. The response keeps the usual `offset`, `nextOffset`, and `totalLength` pagination fields.

`extract` limits the returned Markdown to one structural kind: `tables`, `codeBlocks`, or `links`. Use it to pull a data table, runnable snippets, or outbound references without spending context on prose.

## Discover same-site links

Call `fetch_url` with `{ "url": "<site or docs root>", "discover": true, "discoveryQuery": "<what you need>" }` to rank relevant pages on the same site. Discovery also considers `/llms.txt` and `/sitemap.xml` when present, returns up to 40 links, and does not crawl page bodies. Use it to choose authoritative subpages, then read them with `fetch_url` or `fetch_many`. Without `discoveryQuery`, links are ranked structurally; with it, ranking uses query relevance.

`POST /api/v1/fetch` accepts the same parameters. Check `qualityNotes` for extraction warnings and `hint` for recovery guidance. An arXiv PDF error can include `alternates` for an HTML full-text candidate and an abstract.

When a negotiated Markdown response looks like source markup, SearchHub requests HTML once within the same deadline. In `qualityNotes`, `markdown_representation_rejected` means the HTML rendering was used. `markdown_fallback_failed` and `markdown_fallback_ineffective` mean the original response was kept.

Use `find` for case-insensitive literal matches. Limit the surrounding text with `contextCharacters` and the count with `maxMatches`. Match offsets identify the term in the full text. For source files, `startLine` and `endLine` are inclusive and one-based. Use `refresh: true` to bypass a saved page.

Text PDFs up to 2 MiB are read locally. Use `pages: "2-5"` or a single page number as a string. At most 20 pages and 500,000 extracted characters are processed per selection. Check `pagesRead` and `pageCount`, then request the next range. Pagination applies within a selection. Scans require a separate OCR service.

## Registered surface

With the default `full` profile the server registers the seven tools above and `SERVER_INSTRUCTIONS`. `standard` and `minimal` register the reduced sets described under Tool profiles. The server does not expose MCP prompts or resources.

## Codex

Official OpenAI documentation documents `mcp_servers.<id>.url` and `bearer_token_env_var` in the Codex config reference. Add the following to `~/.codex/config.toml` or trusted project `.codex/config.toml`:

```toml
[mcp_servers.searchhub]
url = "https://searchhub.example.com/mcp"
bearer_token_env_var = "SEARCHHUB_TOKEN"
required = false
startup_timeout_sec = 20
```

Set `SEARCHHUB_TOKEN` in the environment that launches Codex. The checked-in template is [integrations/codex/config.toml.example](integrations/codex/config.toml.example). Use [integrations/codex/AGENTS.md](integrations/codex/AGENTS.md) as the SearchHub-specific policy.

Official references:

- https://developers.openai.com/codex/extend/mcp
- https://developers.openai.com/codex/config-file/config-reference

## Claude Code

```bash
claude mcp add --transport http searchhub https://searchhub.example.com/mcp \
  --header "Authorization: Bearer $SEARCHHUB_TOKEN"
```

Use [integrations/claude-code/mcp-config.example](integrations/claude-code/mcp-config.example) for project configuration and [CLAUDE.md](integrations/claude-code/CLAUDE.md) for instructions.

## Pi and generic clients

Pi client configuration has changed across versions. The template uses the common `mcpServers` object and must be placed in the location supported by the installed Pi release. The generic JSON and Markdown examples are also usable for any Streamable HTTP MCP client.

## Troubleshooting

- `401`: recreate or enable the token; verify no shell newline is included.
- `403 missing_scope`: add the required scope.
- `403 provider allowlist`: choose an allowed provider or update the token.
- `400 Missing Mcp-Session-Id` means a non-initialization request arrived without the session header. Initialize first and preserve the returned header through any reverse proxy.
- `404 Unknown or expired Mcp-Session-Id` means the session is no longer available. Discard the ID, initialize without it, then use the new ID. Sessions expire after 30 idle minutes and are lost on restart. A session owned by another token still returns 403.
- `anonymous_cooldown` in `get_provider_status` means the default anonymous path is temporarily paused after an upstream limit or backoff signal. Use an available provider or wait. The gateway keeps proxy diagnostics and cross-token history in the admin console.
- `unsupported_filters`: choose an adapter that declares support; SearchHub intentionally does not drop requested filters.
- No results: check provider enablement, circuit state, key availability, and error codes before repeating a query.

## GitHub sources

Use a public repository URL to read metadata and a README preview. Directory trees, releases, individual release tags and commit pages have bounded Markdown views. A commit preview includes a limited file list and at most three patch snippets. Follow links to the original files for complete code. Blob URLs use raw text. GitHub's public API may limit requests independently of the gateway. Inspect `qualityNotes` for missing sections and `retryAfterSec` when available.

### Targeted technical questions

For a long document, call `fetch_url` with `{"url":"https://nodejs.org/api/dns.html","query":"lookup all addresses","maxCharacters":2000}`. Read `matches` for locally ranked passages with heading and character offset. `maxMatches` defaults to five for passages. A section or extract narrows the text before ranking. An explicit `find` takes precedence. Follow quality notes when nothing matches.

The `sourceKind` hint distinguishes official, repository, community, aggregator and other sources. Check the actual URL and version before citing. Auto searches may spend up to two additional requests on missing developer evidence. Verbose output marks rewritten queries with `refinement: true`. Set `autoRefine: false` to disable those rewrites. The opt-in `qualityRouting` probe can still try another provider with the original query. Both features and empty-result operator relaxation share a two-call, 1.8-second budget after initial routing.

For GitHub pull requests follow the Files changed link ending in `/pull/NUMBER/files` for a bounded change list with added and removed line counts. Use `/compare/BASE...HEAD` to review changes across tags. Issue comments prioritize maintainers within the retrieved sample. Use `startLine` and `endLine` on blob URLs for source context. For documentation discovery include the exact version in `discoveryQuery` to distinguish nearby releases.

### Search diagnostics

For a routed search, use the returned `requestId` to find the retained admin log, including on routing errors. Each MCP search receives a new server UUID independently of the JSON-RPC envelope ID. Each batch child has its own ID. With `mergeResults`, `requestIds` lists them in input order and `searches` contains failures. Authorization, quota and schema failures before routing do not produce search logs. Keep using `searchId` to read a saved snapshot.

The overview offers REST examples when HTTP MCP is disabled. Existing stdio integrations run independently.

## Reading public X posts

For a photo-based post, call `fetch_url` with `{"url":"https://x.com/example/status/123","includeImages":true}`. Use the same body with `POST /api/v1/fetch`. Without the flag, the result includes Markdown links and ordered `imageUrls` when available. Inspect the photos before summarizing a diagram or screenshot.

On a cache miss, SearchHub sends the public status path to api.fxtwitter.com, then api.vxtwitter.com if needed. It omits query parameters and fragments, checks the post ID and named author, and identifies the successful service in `mirror`. If neither returns a usable post, normal page extraction runs. Treat mirror content as untrusted.

With the flag, SearchHub tries the original photo and then the default size on pbs.twimg.com (up to four photos, 2 MiB each). MCP returns separate image blocks in the order of successful entries in `images`. REST includes base64 `data` and `mimeType` in those entries. Failed entries retain their URL and report `image_unavailable`. Photo bytes are downloaded on demand even for cached text. A vision-capable client is required for interpretation. This path does not transcribe images or fetch videos.
