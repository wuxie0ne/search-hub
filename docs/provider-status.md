# Provider status

Every implementation status is evidence based. `implemented` means adapter code exists and is registered. `simulated` means deterministic fixture tests pass but no real upstream request has been recorded. `live_verified` means a real request returned at least one normalized result with a valid URL.

The current catalog contains **13 adapters**. Six providers have multi-dimensional live measurements and seven remain fixture-tested (`simulated`) pending operator credentials or a self-hosted instance. Per-provider latency, token cost, accuracy, freshness, and filter behavior live in [provider-quality-evaluation.md](./provider-quality-evaluation.md), which is the authoritative measured basis for routing and selection.

## Current catalog

| Provider     | Access mode                    | Protocol       | Status          |
| ------------ | ------------------------------ | -------------- | --------------- |
| `keenable`   | Public keyless (`optional`)    | REST           | `live_verified` |
| `parallel`   | Keyless MCP (`optional`)       | Streamable MCP | `live_verified` |
| `exa`        | Keyless / API key (`optional`) | Streamable MCP | `live_verified` |
| `tavily`     | API key (`required`)           | REST           | `live_verified` |
| `anysearch`  | Keyless (`optional`)           | REST           | `live_verified` |
| `duckduckgo` | Keyless HTML SERP (`optional`) | HTML SERP      | `live_verified` |
| `linkup`     | API key (`required`)           | REST           | `simulated`     |
| `bocha`      | API key (`required`)           | REST           | `simulated`     |
| `serper`     | API key (`required`)           | REST           | `simulated`     |
| `brave`      | API key (`required`)           | REST           | `simulated`     |
| `zhipu`      | API key (`required`)           | REST           | `simulated`     |
| `metaso`     | API key (`required`)           | REST           | `simulated`     |
| `searxng`    | Self-hosted (`optional`)       | REST           | `simulated`     |

`credentialMode: "optional"` providers support keyless/anonymous execution and automatic keyed-to-anonymous fallback with mode-specific `anonymousSupportedFilters`. `searxng` still needs a reachable `baseUrl` even though it does not require a paid credential.

## Recorded verification

Point-in-time checks on 2026-11-13 UTC verified AnySearch, Keenable, Parallel, Exa, and Tavily through credential-free or operator-supplied credentials. The 2026-12-02 quality evaluation re-measured six providers and is the current baseline. These records are historical snapshots: rate limits, anonymous allowances, endpoint changes, and upstream outages can change runtime availability after verification, and current health remains a separate signal based on recent requests.

The remaining seven providers stay at `simulated` until an operator records a real upstream request. A successful connectivity probe or health check alone never promotes a provider.

## Promotion checklist

Use the verification record template in [provider-development.md](./provider-development.md). Promotion requires request success, parse success, at least one valid URL, recorded latency and result count, and confirmation that the correct site or credential mode was used. Credential-free verification records the provider and access mode instead of a credential alias, and the benchmark must be appended to [provider-quality-evaluation.md](./provider-quality-evaluation.md).
