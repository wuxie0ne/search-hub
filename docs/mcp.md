# MCP and Agent integration

SearchHub exposes Streamable HTTP at `/mcp` and stdio through `pnpm --filter @searchhub/server start:stdio`.

The administrator overview page shows the configured public MCP endpoint and copy-ready Codex, Claude Code, generic JSON, stdio, and REST examples. The endpoint uses `PUBLIC_ORIGIN` and `MCP_PATH`, so remote deployments should set `PUBLIC_ORIGIN` to the address clients use.

## Authentication and transport

Remote MCP uses `Authorization: Bearer <SearchHub token>`. Tokens need `search:read`; `fetch:read` enables page retrieval and `providers:read` enables capabilities/status. A provider allowlist restricts both explicit provider choices and Auto routing. MCP sessions are bound to the authenticating token.

The HTTP transport validates Origin, Host/Origin rebinding settings, body size, protocol negotiation, cancellation, and request timeouts. The stdio entry writes protocol messages to stdout and diagnostics to stderr only.

## Tools

| Tool                      | Use                                           | Scope            | Upstream effect                             |
| ------------------------- | --------------------------------------------- | ---------------- | ------------------------------------------- |
| `search_web`              | One unified search                            | `search:read`    | May consume provider quota                  |
| `search_many`             | 1-5 independent directions                    | `search:read`    | May consume quota for each query            |
| `fetch_url`               | Read a public source or its outline           | `fetch:read`     | The fetch cache can satisfy the request     |
| `fetch_many`              | Read 1–10 public sources concurrently         | `fetch:read`     | Up to five concurrent fetches               |
| `get_capabilities`        | Discover types, filters, providers, limits    | `providers:read` | No upstream call                            |
| `get_provider_status`     | Sanitized health, latency, quota availability | `providers:read` | No upstream call                            |

`research` is reserved for phase two. It must execute a bounded multi-step workflow rather than wrapping one search.

## Read a section of a long page

1. Call `fetch_url` with `{ "url": "<public URL>", "headingsOnly": true }`. The response has empty `content` and returns up to 50 Markdown `#` headings in `headings`, subject to a 4,000-character serialized outline budget. Check `headingsTruncated` for omitted entries.
2. Call `fetch_url` with the same URL and the chosen heading's `offset`. Offsets use UTF-16 code units in the full Markdown. Use `maxCharacters` to limit the returned text and `nextOffset` to continue.

`POST /api/v1/fetch` accepts the same parameters. Check `qualityNotes` for extraction warnings and `hint` for recovery guidance. An arXiv PDF error can include `alternates` for an HTML full-text candidate and an abstract.

When a negotiated Markdown response looks like source markup, SearchHub requests HTML once within the same deadline. In `qualityNotes`, `markdown_representation_rejected` means the HTML rendering was used. `markdown_fallback_failed` and `markdown_fallback_ineffective` mean the original response was kept.

## Prompts and resources

Prompts: `quick_lookup`, `deep_research`, `technical_research`, `fact_check`, `latest_news`, `academic_review`.

Resources:

- `searchhub://capabilities`
- `searchhub://provider-catalog`
- `searchhub://agent-guidelines`
- `searchhub://search-policy`
- `searchhub://providers/{provider_id}/capabilities`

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
- `400 Missing or unknown MCP session`: send initialize first and reuse the returned `Mcp-Session-Id` header.
- `unsupported_filters`: choose an adapter that declares support; SearchHub intentionally does not drop requested filters.
- No results: check provider enablement, circuit state, key availability, and error codes before repeating a query.
