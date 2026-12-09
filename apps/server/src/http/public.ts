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
  FreshnessSchema,
  SearchIntentSchema,
  SearchRequestSchema,
  SearchStrategySchema
} from "../core/types.js";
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
          strictFilters: z.boolean().default(false)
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
            return sanitizePublicSearchResponse(out);
          } catch (error) {
            return {
              query,
              error: {
                code: error instanceof RouterError ? error.code : "search_failed",
                message: error instanceof Error ? error.message : "Search failed",
                ...(error instanceof RouterError && error.details
                  ? { details: sanitizeRouterErrorDetails(error.details) }
                  : {})
              }
            };
          }
        })
      );
      return c.json({ requestId: c.get("requestId"), searches });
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
        parsed.data.headingsOnly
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
