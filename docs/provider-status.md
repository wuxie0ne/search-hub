# Provider status

Every implementation status is evidence based. `simulated` means the adapter passes deterministic fixture tests but has not completed a real upstream request with a parsed result. `live_verified` means a real request returned at least one normalized result with a valid URL.

On 2026-11-13 UTC, four credential-free paths and two providers with operator-supplied credentials completed live verification. AnySearch, Keenable, Parallel, Exa, and Tavily are now `live_verified`; the remaining 21 providers are still `simulated`. The network transport defect that previously blocked every live provider request was fixed and is covered by a regression test.

## Live verification

| Provider  | Access mode  | Query                                  | Result count | Valid URLs | Latency | Status          |
| --------- | ------------ | -------------------------------------- | -----------: | ---------: | ------: | --------------- |
| AnySearch | Keyless REST | `SearchHub provider live verification` |            1 |          1 | 1047 ms | `live_verified` |
| Keenable  | Public REST  | `SearchHub provider live verification` |            1 |          1 |  373 ms | `live_verified` |
| Parallel  | Keyless MCP  | `SearchHub provider live verification` |            1 |          1 | 1585 ms | `live_verified` |
| Exa       | Keyless MCP  | `SearchHub provider live verification` |            1 |          1 |  702 ms | `live_verified` |

AnySearch was also live verified with `language=en` and `region=us` after its catalog capabilities were aligned with the adapter request mapping.

These are point-in-time checks. Rate limits, anonymous allowances, endpoint changes, and upstream outages can change runtime availability after verification. Current health remains a separate signal based on recent requests.

## Credentialed verification

Two keys were supplied for each provider through a no-echo process. The secret values were not written to the repository, database, command history, or verification record.

| Provider | Internal test alias | Query                                        | Result count | Valid URLs | Latency | Status          |
| -------- | ------------------- | -------------------------------------------- | -----------: | ---------: | ------: | --------------- |
| Exa      | `operator-key-1`    | `SearchHub provider credential verification` |            1 |          1 | 1013 ms | `live_verified` |
| Exa      | `operator-key-2`    | `SearchHub provider credential verification` |            1 |          1 | 2318 ms | `live_verified` |
| Tavily   | `operator-key-1`    | `SearchHub provider credential verification` |            1 |          1 | 1591 ms | `live_verified` |
| Tavily   | `operator-key-2`    | `SearchHub provider credential verification` |            1 |          1 |  164 ms | `live_verified` |

Tavily's keyless endpoint returned HTTP 429 for its daily anonymous quota during the same verification window. Its authenticated path completed successfully. TinyFish's hosted MCP endpoint rejected the current keyless access mode with HTTP 401 and remains unverified.

`implemented` means adapter code is present. `simulated` means contracts and response parsing pass fixtures. A successful connectivity probe alone does not promote a provider to `live_verified`.

## REST implementations

AnySearch, Bocha, Jina, Kagi, Keenable, Linkup, Metaso, Moonshot, Moonshot CN, Ollama Cloud, Perplexity, Querit, SerpApi, Serper, StepFun, Tavily, Z.ai Standard, Zhipu Standard, Firecrawl, You.com, and Brave use standalone REST adapters. Optional modes use separate explicit paths: Tavily may use its keyless mode, Keenable may use its public endpoint, and Exa/Parallel may use their hosted MCP search tools.

## MCP-backed implementations

Parallel keyless mode, Exa keyless mode, TinyFish keyless mode, Z.ai Coding Plan, and Zhipu Coding Plan use the official MCP TypeScript client SDK over Streamable HTTP. Coding-plan credentials remain tied to their own provider identity and cannot be reused for a Standard adapter.

## Promotion checklist

Use the live verification template in `docs/provider-development.md`. A passing provider health probe is not sufficient. Promotion requires request success, parse success, at least one valid URL, recorded latency/result count, and operator confirmation that the correct site or product credential mode was used. Credential-free verification records the provider and access mode instead of a credential alias.
