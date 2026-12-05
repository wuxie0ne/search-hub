import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  sanitizePublicAttempts,
  sanitizeRouterErrorDetails,
  summarizeProviderStatus,
  type SearchService
} from "../app/search-service.js";
import type { TokenLimitResult, TokenPrincipal } from "../http/middleware.js";
import { truncateSnippet } from "../core/normalizer.js";
import {
  FreshnessSchema,
  SearchIntentSchema,
  SearchRequestSchema,
  SearchStrategySchema,
  type SearchResponse
} from "../core/types.js";
import { RouterError } from "../router/router.js";
import { FetchError } from "../security/ssrf.js";

const SERVER_INSTRUCTIONS = `SearchHub is your unified web search and page fetch gateway.
- Start directly with search_web (single query) or search_many (2-5 sub-queries in parallel) — you do NOT need to call get_capabilities or get_provider_status before searching unless troubleshooting or verifying filter support.
- Filters like language, region, and freshness are best-effort unless strictFilters=true; check ignoredFilters in the response to see if any requested filter was relaxed or unsupported.
- If search fails across all providers, inspect the structured attempts and skippedByFilters diagnostics, relax filters, or fall back to fetch_url / fetch_many on known authoritative pages.
- Use fetch_url or fetch_many (with offset/maxCharacters pagination) to read full text of specific URLs.
- Only call get_capabilities / get_provider_status when you need to inspect enabled providers, aggregated filter support, or circuit health.`;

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

function errorResult(payload: Record<string, unknown>): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload
  };
}

function formatRouterError(error: unknown, query?: string): Record<string, unknown> {
  if (error instanceof RouterError) {
    const details = sanitizeRouterErrorDetails(error.details);
    return {
      ...(query !== undefined ? { query } : {}),
      error: error.message,
      errorCode: error.code,
      ...(details?.attempts ? { attempts: details.attempts } : {}),
      ...(details?.skippedByFilters ? { skippedByFilters: details.skippedByFilters } : {}),
      ...(details?.hint ? { hint: details.hint } : {})
    };
  }
  return {
    ...(query !== undefined ? { query } : {}),
    error: error instanceof Error ? error.message : "Search failed",
    errorCode: "search_failed"
  };
}

function formatFetchError(error: unknown, url?: string): Record<string, unknown> {
  if (error instanceof FetchError) {
    return {
      ...(url !== undefined ? { url } : {}),
      error: error.message,
      errorCode: error.code,
      ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {})
    };
  }
  return {
    ...(url !== undefined ? { url } : {}),
    error: error instanceof Error ? error.message : "Fetch failed",
    errorCode: "fetch_failed"
  };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

export type McpQuotaEnforcer = (principal: TokenPrincipal, cost: number) => TokenLimitResult;

function checkMcpQuota(
  extra: AuthExtra,
  enforceQuota: McpQuotaEnforcer | undefined,
  cost: number
): CallToolResult | null {
  if (!enforceQuota) return null;
  const principal = extra.authInfo?.extra?.principal as TokenPrincipal | undefined;
  if (!principal) return null;
  const res = enforceQuota(principal, cost);
  if (res.allowed) return null;
  return errorResult({
    error: res.message,
    errorCode: res.code,
    ...(res.retryAfterSec !== undefined ? { retryAfterSec: res.retryAfterSec } : {})
  });
}

export function formatMcpSearchResponse(
  res: SearchResponse,
  verbose: boolean,
  maxSnippetChars?: number
) {
  const applySnippetCap = <T extends { snippet: string }>(items: readonly T[]): T[] =>
    maxSnippetChars !== undefined
      ? items.map((item) => ({ ...item, snippet: truncateSnippet(item.snippet, maxSnippetChars) }))
      : [...items];

  if (verbose) {
    const sanitized = { ...res, attempts: sanitizePublicAttempts(res.attempts) };
    return maxSnippetChars !== undefined
      ? { ...sanitized, results: applySnippetCap(sanitized.results) }
      : sanitized;
  }
  return {
    requestId: res.requestId,
    status: res.status,
    providersUsed: res.providersUsed,
    deduplicatedCount: res.deduplicatedCount,
    cacheHit: res.cacheHit,
    latencyMs: res.latencyMs,
    ...(res.ignoredFilters?.length ? { ignoredFilters: res.ignoredFilters } : {}),
    ...(res.unverifiedFreshnessCount !== undefined
      ? { unverifiedFreshnessCount: res.unverifiedFreshnessCount }
      : {}),
    results: applySnippetCap(res.results.map(({ normalizedUrl: _ignored, ...rest }) => rest))
  };
}

export function createMcpServer(
  searchService: SearchService,
  enforceQuota?: McpQuotaEnforcer
): McpServer {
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
        "Search configured providers through SearchHub. Use strategy=auto for hedged/fallback routing or parallel for multi-source fusion. Filters (language, region, freshness) are best-effort unless strictFilters=true; check ignoredFilters if any filter was relaxed. When all providers fail, returns structured attempts/skippedByFilters diagnostics; fall back to fetch_url/fetch_many on known authoritative URLs instead of blindly retrying.",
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
        strictFilters: z.boolean().default(false),
        maxSnippetChars: z.number().int().min(100).max(2_000).default(700),
        verbose: z.boolean().default(false)
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
    },
    async (params, extra) => {
      const authExtra = extra as unknown as AuthExtra;
      requireScope(authExtra, "search:read");
      const quotaErr = checkMcpQuota(authExtra, enforceQuota, 1);
      if (quotaErr) return quotaErr;
      const access = accessFromExtra(authExtra);
      const { verbose, maxSnippetChars, ...searchParams } = params;
      const req = SearchRequestSchema.parse(searchParams);
      try {
        const out = await searchService.search(req, String(authExtra.requestId), authExtra.signal, access);
        return jsonResult(formatMcpSearchResponse(out, verbose, maxSnippetChars));
      } catch (error) {
        return errorResult(formatRouterError(error, req.query));
      }
    }
  );

  server.registerTool(
    "search_many",
    {
      title: "Search multiple queries",
      description:
        "Run 1 to 5 independent search queries concurrently. Uses per-item (maxSnippetChars=500) and total response snippet budgets (maxTotalSnippetChars=8000) for batch context efficiency; filters are best-effort unless strictFilters=true.",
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
        strictFilters: z.boolean().default(false),
        maxSnippetChars: z.number().int().min(100).max(2_000).default(500),
        maxTotalSnippetChars: z.number().int().min(500).max(30_000).default(8_000),
        verbose: z.boolean().default(false)
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
    },
    async (params, extra) => {
      const authExtra = extra as unknown as AuthExtra;
      requireScope(authExtra, "search:read");
      const quotaErr = checkMcpQuota(authExtra, enforceQuota, params.queries.length);
      if (quotaErr) return quotaErr;
      const access = accessFromExtra(authExtra);
      const outcomes = await Promise.all(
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
            includeContent: params.includeContent,
            strictFilters: params.strictFilters
          });
          try {
            const out = await searchService.search(
              req,
              `${String(authExtra.requestId)}-${i + 1}`,
              authExtra.signal,
              access
            );
            return { ok: true as const, out };
          } catch (error) {
            return { ok: false as const, error: formatRouterError(error, query) };
          }
        })
      );
      const totalItems = outcomes.reduce(
        (sum, entry) => sum + (entry.ok ? entry.out.results.length : 0),
        0
      );
      const effectivePerItem = Math.min(
        params.maxSnippetChars,
        Math.max(120, Math.floor(params.maxTotalSnippetChars / Math.max(1, totalItems)))
      );
      const searches = outcomes.map((entry) =>
        entry.ok
          ? formatMcpSearchResponse(entry.out, params.verbose, effectivePerItem)
          : entry.error
      );
      return jsonResult({ searches });
    }
  );

  server.registerTool(
    "fetch_url",
    {
      title: "Fetch public URL content",
      description:
        "Safely fetch and extract clean Markdown (plus title and publishedAt when available) from a public HTTP/HTTPS URL. Supports offset/maxCharacters pagination using totalLength and nextOffset without re-fetching cached pages.",
      inputSchema: {
        url: z.url(),
        maxCharacters: z.number().int().min(200).max(100_000).default(12_000),
        offset: z.number().int().min(0).max(500_000).default(0)
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
    },
    async (params, extra) => {
      const authExtra = extra as unknown as AuthExtra;
      requireScope(authExtra, "fetch:read");
      const quotaErr = checkMcpQuota(authExtra, enforceQuota, 1);
      if (quotaErr) return quotaErr;
      try {
        const out = await searchService.fetch(
          params.url,
          params.maxCharacters,
          authExtra.signal,
          params.offset
        );
        return jsonResult(out);
      } catch (error) {
        return errorResult(formatFetchError(error, params.url));
      }
    }
  );

  server.registerTool(
    "fetch_many",
    {
      title: "Fetch multiple public URLs",
      description:
        "Fetch 1 to 10 public URLs concurrently (internal concurrency cap: 5). Applies a total response budget (maxTotalCharacters=16000 by default) across pages while preserving totalLength and nextOffset for on-demand offset pagination.",
      inputSchema: {
        urls: z.array(z.url()).min(1).max(10),
        maxCharacters: z.number().int().min(200).max(50_000).default(8_000),
        maxTotalCharacters: z.number().int().min(1_000).max(100_000).default(16_000),
        offset: z.number().int().min(0).max(500_000).default(0)
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }
    },
    async (params, extra) => {
      const authExtra = extra as unknown as AuthExtra;
      requireScope(authExtra, "fetch:read");
      const quotaErr = checkMcpQuota(authExtra, enforceQuota, params.urls.length);
      if (quotaErr) return quotaErr;
      const perUrlBudget = Math.min(
        params.maxCharacters,
        Math.max(1_000, Math.floor(params.maxTotalCharacters / params.urls.length))
      );
      const pages = await mapWithConcurrency(params.urls, 5, async (url) => {
        try {
          return await searchService.fetch(url, perUrlBudget, authExtra.signal, params.offset);
        } catch (error) {
          return formatFetchError(error, url);
        }
      });
      return jsonResult({ pages });
    }
  );

  server.registerTool(
    "get_capabilities",
    {
      title: "Get search capabilities",
      description:
        "List currently enabled providers, aggregated capabilities, aggregated supportedFilters, languages, and regions.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
    },
    async (_params, extra) => {
      const authExtra = extra as unknown as AuthExtra;
      requireScope(authExtra, "providers:read");
      const access = accessFromExtra(authExtra);
      return jsonResult(await searchService.capabilities(access.allowedProviders));
    }
  );

  server.registerTool(
    "get_provider_status",
    {
      title: "Get provider status",
      description:
        "Inspect live usability summary (usable vs unusable reasons) and circuit state for enabled providers.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
    },
    async (_params, extra) => {
      const authExtra = extra as unknown as AuthExtra;
      requireScope(authExtra, "providers:read");
      const access = accessFromExtra(authExtra);
      const providers = await searchService.status(access.allowedProviders);
      return jsonResult({ summary: summarizeProviderStatus(providers), providers });
    }
  );

  return server;
}
