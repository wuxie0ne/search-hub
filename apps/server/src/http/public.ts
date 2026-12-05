import { Hono } from "hono";
import { z } from "zod";
import type { AppContainer } from "../app/container.js";
import { summarizeProviderStatus } from "../app/search-service.js";
import { FetchRequestSchema, SearchRequestSchema } from "../core/types.js";
import { RouterError } from "../router/router.js";
import { FetchError } from "../security/ssrf.js";
import { jsonError, requireTokenScope, type AppEnv } from "./middleware.js";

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
      return c.json(output);
    } catch (error) {
      if (error instanceof RouterError) {
        return jsonError(c, error.status, error.code, error.message, error.details);
      }
      return jsonError(
        c,
        500,
        "search_failed",
        error instanceof Error ? error.message : "Search failed"
      );
    }
  });

  app.post("/search/many", requireTokenScope(container, "search:read"), async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        queries: z.array(z.string().trim().min(1).max(2_000)).min(1).max(5),
        strategy: z.enum(["auto", "fallback", "parallel", "single"]).default("auto"),
        maxResultsPerQuery: z.number().int().min(1).max(20).default(10),
        providers: z.array(z.string().trim().min(1)).max(10).default([])
      })
      .safeParse(body);
    if (!parsed.success) {
      return jsonError(c, 400, "validation_error", "Invalid batch search request", parsed.error.issues);
    }
    const token = c.get("apiToken")!;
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
            maxResults: parsed.data.maxResultsPerQuery
          });
          return await container.searchService.search(
            req,
            `${c.get("requestId")}-${i + 1}`,
            c.req.raw.signal,
            access
          );
        } catch (error) {
          return {
            query,
            error: {
              code: error instanceof RouterError ? error.code : "search_failed",
              message: error instanceof Error ? error.message : "Search failed",
              ...(error instanceof RouterError && error.details ? { details: error.details } : {})
            }
          };
        }
      })
    );
    return c.json({ requestId: c.get("requestId"), searches });
  });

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
        parsed.data.offset
      );
      return c.json({ requestId: c.get("requestId"), ...page });
    } catch (error) {
      if (error instanceof FetchError) {
        return jsonError(
          c,
          502,
          error.code,
          error.message,
          error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : undefined
        );
      }
      return jsonError(
        c,
        502,
        "fetch_failed",
        error instanceof Error ? error.message : "Failed to fetch URL"
      );
    }
  });

  app.get("/capabilities", requireTokenScope(container, "providers:read"), (c) => {
    return c.json(container.searchService.capabilities());
  });

  app.get("/status", requireTokenScope(container, "providers:read"), async (c) => {
    const token = c.get("apiToken")!;
    const providers = await container.searchService.status(token.allowedProviders);
    return c.json({ summary: summarizeProviderStatus(providers), providers });
  });

  return app;
}
