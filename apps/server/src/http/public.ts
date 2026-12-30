import { Hono } from "hono";
import { z } from "zod";
import type { AppContainer } from "../app/container.js";
import {
  sanitizePublicSearchResponse,
  sanitizeRouterErrorDetails,
  summarizeProviderStatus
} from "../app/search-service.js";
import {
  FetchRequestSchema,
  SearchContentSchema,
  FreshnessSchema,
  SearchIntentSchema,
  SearchRequestSchema,
  SearchStrategySchema,
  type SearchResponse
} from "../core/types.js";
import {
  DEFAULT_BATCH_MAX_SNIPPET_CHARS,
  DEFAULT_BATCH_MAX_TOTAL_SNIPPET_CHARS,
  applyBatchBudget,
  type BatchSearchGroup
} from "../core/batch.js";
import { RouterError } from "../router/router.js";
import { describeFetchError } from "../security/fetch-diagnostics.js";
import { enforceTokenLimits, jsonError, requireTokenScope, type AppEnv } from "./middleware.js";

export function createPublicRoutes(container: AppContainer): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.post("/search", requireTokenScope(container, "search:read"), async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = SearchRequestSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(c, 400, "validation_error", "Invalid search request", parsed.error.issues);
    }
    const token = c.get("apiToken")!;
    try {
      const output = await container.searchService.search(
        parsed.data,
        c.get("requestId"),
        c.req.raw.signal,
        {
          apiTokenId: token.id,
          ...(token.allowedProviders.length > 0 ? { allowedProviders: token.allowedProviders } : {})
        }
      );
      return c.json(sanitizePublicSearchResponse(output));
    } catch (error) {
      if (error instanceof RouterError) {
        return jsonError(
          c,
          error.status,
          error.code,
          error.message,
          sanitizeRouterErrorDetails(error.details)
        );
      }
      return jsonError(
        c,
        500,
        "search_failed",
        error instanceof Error ? error.message : "Search failed"
      );
    }
  });

  app.post(
    "/search/many",
    requireTokenScope(container, "search:read", { skipQuota: true }),
    async (c) => {
      const body = await c.req.json().catch(() => null);
      const parsed = z
        .object({
          queries: z.array(z.string().trim().min(1).max(2_000)).min(1).max(5),
          strategy: SearchStrategySchema.default("auto"),
          maxResultsPerQuery: z.number().int().min(1).max(20).default(10),
          providers: z.array(z.string().trim().min(1)).max(10).default([]),
          intent: SearchIntentSchema.default("general"),
          language: z.string().trim().min(2).max(16).optional(),
          region: z.string().trim().min(2).max(16).optional(),
          freshness: FreshnessSchema.optional(),
          includeDomains: z.array(z.string().trim().min(1)).max(20).default([]),
          excludeDomains: z.array(z.string().trim().min(1)).max(20).default([]),
          includeContent: z.boolean().default(false),
          strictFilters: z.boolean().default(false),
          maxSnippetChars: z
            .number()
            .int()
            .min(100)
            .max(2_000)
            .default(DEFAULT_BATCH_MAX_SNIPPET_CHARS),
          maxTotalSnippetChars: z
            .number()
            .int()
            .min(500)
            .max(30_000)
            .default(DEFAULT_BATCH_MAX_TOTAL_SNIPPET_CHARS),
          maxTotalContentChars: z.number().int().min(500).max(200_000).optional(),
          mergeResults: z.boolean().default(false),
          maxTotalResults: z.number().int().min(1).max(100).optional()
        })
        .safeParse(body);
      if (!parsed.success) {
        return jsonError(
          c,
          400,
          "validation_error",
          "Invalid batch search request",
          parsed.error.issues
        );
      }
      const token = c.get("apiToken")!;
      const limitCheck = enforceTokenLimits(container, token, parsed.data.queries.length);
      if (!limitCheck.allowed) {
        if (limitCheck.retryAfterSec) c.header("Retry-After", String(limitCheck.retryAfterSec));
        return jsonError(c, 429, limitCheck.code, limitCheck.message);
      }
      const access = {
        apiTokenId: token.id,
        ...(token.allowedProviders.length > 0 ? { allowedProviders: token.allowedProviders } : {})
      };
      const searches = await Promise.all(
        parsed.data.queries.map(async (query, i) => {
          try {
            const req = SearchRequestSchema.parse({
              query,
              strategy: parsed.data.strategy,
              providers: parsed.data.providers,
              maxResults: parsed.data.maxResultsPerQuery,
              intent: parsed.data.intent,
              ...(parsed.data.language ? { language: parsed.data.language } : {}),
              ...(parsed.data.region ? { region: parsed.data.region } : {}),
              ...(parsed.data.freshness ? { freshness: parsed.data.freshness } : {}),
              includeDomains: parsed.data.includeDomains,
              excludeDomains: parsed.data.excludeDomains,
              includeContent: parsed.data.includeContent,
              strictFilters: parsed.data.strictFilters
            });
            const out = await container.searchService.search(
              req,
              `${c.get("requestId")}-${i + 1}`,
              c.req.raw.signal,
              access
            );
            return { ok: true as const, out };
          } catch (error) {
            return {
              ok: false as const,
              entry: {
                requestId: `${c.get("requestId")}-${i + 1}`,
                query,
                error: {
                  code: error instanceof RouterError ? error.code : "search_failed",
                  message: error instanceof Error ? error.message : "Search failed",
                  ...(error instanceof RouterError && error.details
                    ? { details: sanitizeRouterErrorDetails(error.details) }
                    : {})
                }
              }
            };
          }
        })
      );

      const groups: BatchSearchGroup<SearchResponse["results"][number]>[] = [];
      const groupIndexByOutcome = new Map<number, number>();
      searches.forEach((entry, index) => {
        if (!entry.ok) return;
        groupIndexByOutcome.set(index, groups.length);
        groups.push({ query: parsed.data.queries[index]!, results: entry.out.results });
      });
      const budgeted = applyBatchBudget(groups, {
        maxSnippetChars: parsed.data.maxSnippetChars,
        maxTotalSnippetChars: parsed.data.maxTotalSnippetChars,
        ...(parsed.data.maxTotalContentChars !== undefined
          ? { maxTotalContentChars: parsed.data.maxTotalContentChars }
          : {}),
        mergeResults: parsed.data.mergeResults,
        ...(parsed.data.maxTotalResults !== undefined
          ? { maxTotalResults: parsed.data.maxTotalResults }
          : {})
      });
      const requestId = c.get("requestId");

      if (parsed.data.mergeResults) {
        const merged = budgeted.mergedResults ?? [];
        const searchId =
          merged.length > 0
            ? container.searchService.saveResults(budgeted.snapshotResults ?? merged, access)
            : undefined;
        return c.json({
          requestId,
          ...(searchId !== undefined ? { searchId } : {}),
          results: merged,
          requestIds: searches.map((entry) =>
            entry.ok ? entry.out.requestId : entry.entry.requestId
          ),
          searches: searches.flatMap((entry) => (entry.ok ? [] : [entry.entry])),
          budget: budgeted.metadata
        });
      }

      const formattedSearches = searches.map((entry, index) => {
        if (!entry.ok) return entry.entry;
        const groupIndex = groupIndexByOutcome.get(index)!;
        return sanitizePublicSearchResponse({
          ...entry.out,
          results: budgeted.groups[groupIndex]!
        });
      });
      return c.json({ requestId, searches: formattedSearches, budget: budgeted.metadata });
    }
  );

  app.post(
    "/search/content",
    requireTokenScope(container, "search:read", { skipQuota: true }),
    async (c) => {
      const token = c.get("apiToken")!;
      if (!token.scopes.includes("fetch:read"))
        return jsonError(c, 403, "forbidden", "Requires fetch:read");
      const parsed = SearchContentSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return jsonError(c, 400, "validation_error", "Invalid result selection");
      const quota = enforceTokenLimits(container, token, 1);
      if (!quota.allowed) return jsonError(c, 429, quota.code, quota.message);
      try {
        const result = await container.searchService.getSearchContent(
          parsed.data,
          { apiTokenId: token.id, allowedProviders: token.allowedProviders },
          c.req.raw.signal
        );
        return result
          ? c.json(result)
          : jsonError(c, 404, "not_found", "Result unavailable or expired");
      } catch (error) {
        const { code, message, details } = describeFetchError(error);
        return jsonError(c, 502, code, message, details);
      }
    }
  );

  app.post("/fetch", requireTokenScope(container, "fetch:read"), async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = FetchRequestSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(c, 400, "validation_error", "Invalid fetch request", parsed.error.issues);
    }
    try {
      const page = await container.searchService.fetch(
        parsed.data.url,
        parsed.data.maxCharacters,
        c.req.raw.signal,
        parsed.data.offset,
        parsed.data.headingsOnly,
        parsed.data
      );
      return c.json({ requestId: c.get("requestId"), ...page });
    } catch (error) {
      const { code, message, details } = describeFetchError(error);
      return jsonError(c, 502, code, message, details);
    }
  });

  app.get(
    "/capabilities",
    requireTokenScope(container, "providers:read", { skipQuota: true }),
    async (c) => {
      const token = c.get("apiToken")!;
      return c.json(await container.searchService.capabilities(token.allowedProviders));
    }
  );

  app.get(
    "/status",
    requireTokenScope(container, "providers:read", { skipQuota: true }),
    async (c) => {
      const token = c.get("apiToken")!;
      const providers = await container.searchService.status(token.allowedProviders);
      return c.json({ summary: summarizeProviderStatus(providers), providers });
    }
  );

  return app;
}
