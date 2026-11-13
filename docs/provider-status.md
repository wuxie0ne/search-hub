# Provider status

All 26 catalog entries have an adapter and deterministic fixture tests. No entry is `live_verified` yet because real provider credentials have not been supplied to this development environment. The current status is therefore `simulated` for every provider.

## REST implementations

AnySearch, Bocha, Jina, Kagi, Keenable, Linkup, Metaso, Moonshot, Moonshot CN, Ollama Cloud, Perplexity, Querit, SerpApi, Serper, StepFun, Tavily, Z.ai Standard, Zhipu Standard, Firecrawl, You.com, and Brave use standalone REST adapters. Optional modes use separate explicit paths: Tavily may use its keyless mode, Keenable may use its public endpoint, and Exa/Parallel may use their hosted MCP search tools.

## MCP-backed implementations

Parallel keyless mode, Exa keyless mode, TinyFish keyless mode, Z.ai Coding Plan, and Zhipu Coding Plan use the official MCP TypeScript client SDK over Streamable HTTP. Coding-plan credentials remain tied to their own provider identity and cannot be reused for a Standard adapter.

## Promotion checklist

Use the real-key verification template in `docs/provider-development.md`. A passing provider health probe is not sufficient. Promotion requires request success, parse success, at least one valid URL, recorded latency/result count, and operator confirmation that the correct site/product key was used.
