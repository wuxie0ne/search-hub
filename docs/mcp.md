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
| `fetch_url`               | Inspect one public source                     | `fetch:read`     | No search quota; fetch cache may satisfy it |
| `fetch_many`              | Inspect 1-5 public sources concurrently       | `fetch:read`     | Up to five fetches                          |
| `get_search_capabilities` | Discover types, filters, providers, limits    | `providers:read` | No upstream call                            |
| `get_provider_status`     | Sanitized health, latency, quota availability | `providers:read` | No upstream call                            |

`research` is reserved for phase two. It must execute a bounded multi-step workflow rather than wrapping one search.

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
