import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { SearchService } from "../app/search-service.js";
import {
  FreshnessSchema,
  SearchIntentSchema,
  SearchRequestSchema,
  SearchStrategySchema,
  type SearchResponse
} from "../core/types.js";

const SERVER_INSTRUCTIONS = `SearchHub is your unified web search and page fetch gateway.
- Use search_web for a single query (default strategy: auto).
- Use search_many for 2-5 distinct sub-queries in parallel.
- Use fetch_url or fetch_many to read full text of specific URLs.
- Use get_capabilities and get_provider_status to inspect available providers and filters.`;

interface AuthExtra {
  requestId: string | number;
  signal: AbortSignal;
  authInfo?: {
    scopes: string[];
    extra?: Record<string, unknown>;
  };
}

function requireScope(extra: AuthExtra, scope: string): void {
  if (extra.authInfo && !extra.authInfo.scopes.includes(scope)) {
    throw new Error(`Token lacks required scope: ${scope}`);
  }
}

function accessFromExtra(extra: AuthExtra) {
  const tokenId =
    typeof extra.authInfo?.extra?.tokenId === "string" ? extra.authInfo.extra.tokenId : undefined;
  const rawAllowed = extra.authInfo?.extra?.allowedProviders;
  const allowedProviders = Array.isArray(rawAllowed)
    ? rawAllowed.filter((p): p is string => typeof p === "string")
    : [];
  return {
    ...(tokenId ? { apiTokenId: tokenId } : {}),
    ...(allowedProviders.length > 0 ? { allowedProviders } : {})
  };
}

function jsonResult(value: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value as Record<string, unknown>
  };
}

export function formatMcpSearchResponse(res: SearchResponse, verbose: boolean) {
  if (verbose) return res;
  return {
    requestId: res.requestId,
    status: res.status,
    providersUsed: res.providersUsed,
    deduplicatedCount: res.deduplicatedCount,
    cacheHit: res.cacheHit,
    latencyMs: res.latencyMs,
    results: res.results.map(({ normalizedUrl: _ignored, ...rest }) => rest)
  };
}

export function createMcpServer(searchService: SearchService): McpServer {
  const server = new McpServer(
    { name: "searchhub", version: "0.2.0" },
    {
      instructions: SERVER_INSTRUCTIONS,
      capabilities: { tools: {} }
    }
  );

  server.registerTool(
    "search_web",
    {
      title: "Search the web",
      description:
        "Search configured providers through SearchHub. Use strategy=auto for general queries or parallel for multi-source fusion.",
      inputSchema: {
        query: z.string().trim().min(1).max(2_000),
        strategy: SearchStrategySchema.default("auto"),
        providers: z.array(z.string().trim().min(1)).max(10).default([]),
        intent: SearchIntentSchema.default("general"),
        maxResults: z.number().int().min(1).max(50).default(5),
        language: z.string().trim().min(2).max(16).optional(),
        region: z.string().trim().min(2).max(16).optional(),
        freshness: FreshnessSchema.optional(),
        includeDomains: z.array(z.string().trim().min(1)).max(20).default([]),
        excludeDomains: z.array(z.string().trim().min(1)).max(20).default([]),
        includeContent: z.boolean().default(false),
        verbose: z.boolean().default(false)
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
    },
    async (params, extra) => {
      const authExtra = extra as unknown as AuthExtra;
      requireScope(authExtra, "search:read");
      const access = accessFromExtra(authExtra);
      const { verbose, ...searchParams } = params;
      const req = SearchRequestSchema.parse(searchParams);
      const out = await searchService.search(req, String(authExtra.requestId), authExtra.signal, access);
      return jsonResult(formatMcpSearchResponse(out, verbose));
    }
  );

  server.registerTool(
    "search_many",
    {
      title: "Search multiple queries",
      description: "Run 1 to 5 independent search queries concurrently.",
      inputSchema: {
        queries: z.array(z.string().trim().min(1).max(2_000)).min(1).max(5),
        strategy: SearchStrategySchema.default("auto"),
        maxResultsPerQuery: z.number().int().min(1).max(20).default(5),
        providers: z.array(z.string().trim().min(1)).max(10).default([]),
        intent: SearchIntentSchema.default("general"),
        language: z.string().trim().min(2).max(16).optional(),
        region: z.string().trim().min(2).max(16).optional(),
        freshness: FreshnessSchema.optional(),
        includeDomains: z.array(z.string().trim().min(1)).max(20).default([]),
        excludeDomains: z.array(z.string().trim().min(1)).max(20).default([]),
        includeContent: z.boolean().default(false),
        verbose: z.boolean().default(false)
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
    },
    async (params, extra) => {
      const authExtra = extra as unknown as AuthExtra;
      requireScope(authExtra, "search:read");
      const access = accessFromExtra(authExtra);
      const results = await Promise.all(
        params.queries.map(async (query, i) => {
          const req = SearchRequestSchema.parse({
            query,
            strategy: params.strategy,
            providers: params.providers,
            intent: params.intent,
            maxResults: params.maxResultsPerQuery,
            ...(params.language ? { language: params.language } : {}),
            ...(params.region ? { region: params.region } : {}),
            ...(params.freshness ? { freshness: params.freshness } : {}),
            includeDomains: params.includeDomains,
            excludeDomains: params.excludeDomains,
            includeContent: params.includeContent
          });
          const out = await searchService.search(
            req,
            `${String(authExtra.requestId)}-${i + 1}`,
            authExtra.signal,
            access
          );
          return formatMcpSearchResponse(out, params.verbose);
        })
      );
      return jsonResult({ searches: results });
    }
  );

  server.registerTool(
    "fetch_url",
    {
      title: "Fetch public URL content",
      description: "Safely fetch and extract text content from a public HTTP/HTTPS URL.",
      inputSchema: {
        url: z.url(),
        maxCharacters: z.number().int().min(200).max(100_000).default(12_000)
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
    },
    async (params, extra) => {
      const authExtra = extra as unknown as AuthExtra;
      requireScope(authExtra, "fetch:read");
      const out = await searchService.fetch(params.url, params.maxCharacters, authExtra.signal);
      return jsonResult(out);
    }
  );

  server.registerTool(
    "fetch_many",
    {
      title: "Fetch multiple public URLs",
      description: "Fetch 1 to 5 public URLs concurrently.",
      inputSchema: {
        urls: z.array(z.url()).min(1).max(5),
        maxCharacters: z.number().int().min(200).max(50_000).default(8_000)
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
    },
    async (params, extra) => {
      const authExtra = extra as unknown as AuthExtra;
      requireScope(authExtra, "fetch:read");
      const pages = await Promise.all(
        params.urls.map(async (url) => {
          try {
            return await searchService.fetch(url, params.maxCharacters, authExtra.signal);
          } catch (error) {
            return {
              url,
              error: error instanceof Error ? error.message : "Fetch failed"
            };
          }
        })
      );
      return jsonResult({ pages });
    }
  );

  server.registerTool(
    "get_capabilities",
    {
      title: "Get search capabilities",
      description: "List supported providers, capabilities, filters, languages, and regions.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
    },
    async (_params, extra) => {
      const authExtra = extra as unknown as AuthExtra;
      requireScope(authExtra, "providers:read");
      return jsonResult(searchService.capabilities());
    }
  );

  server.registerTool(
    "get_provider_status",
    {
      title: "Get provider status",
      description: "Inspect live enablement, circuit state, and active credential counts.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
    },
    async (_params, extra) => {
      const authExtra = extra as unknown as AuthExtra;
      requireScope(authExtra, "providers:read");
      const access = accessFromExtra(authExtra);
      return jsonResult({ providers: await searchService.status(access.allowedProviders) });
    }
  );

  return server;
}
