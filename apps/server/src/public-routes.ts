import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

import { SearchRequestSchema } from "@searchhub/provider-contract";
import { RouterError } from "@searchhub/router";

import type { ApiTokenAuthService, ApiTokenPrincipal } from "./api-token-auth.js";
import type { AppEnvironment } from "./app.js";
import type { ApplicationServices } from "./services.js";

function publicError(context: any, error: unknown): Response {
  if (error instanceof RouterError) {
    const status =
      error.code === "request_cancelled"
        ? 499
        : error.code === "all_providers_failed" || error.code === "circuit_open"
          ? 503
          : error.code === "no_results"
            ? 200
            : 400;
    return context.json(
      { error: { code: error.code, message: error.message, details: error.details } },
      status
    );
  }
  return context.json(
    {
      error: {
        code: "search_failed",
        message: error instanceof Error ? error.message : "Search failed"
      }
    },
    500
  );
}

export function createPublicRoutes(
  services: ApplicationServices,
  tokenAuth: ApiTokenAuthService
): Hono<AppEnvironment> {
  const app = new Hono<AppEnvironment>();
  const jsonLimit = bodyLimit({
    maxSize: 256 * 1024,
    onError: (context) =>
      context.json(
        { error: { code: "payload_too_large", message: "Request body exceeds 256 KiB" } },
        413
      )
  });

  app.post("/search", jsonLimit, tokenAuth.requireScope("search:read"), async (context) => {
    const body = await context.req.json().catch(() => null);
    const parsed = SearchRequestSchema.safeParse(body);
    if (!parsed.success)
      return context.json(
        {
          error: {
            code: "validation_error",
            message: "Invalid search request",
            details: parsed.error.issues
          }
        },
        400
      );
    const token = context.get("apiToken") as ApiTokenPrincipal | undefined;
    try {
      const output = await services.searchApplication.search(
        parsed.data,
        context.get("requestId"),
        context.req.raw.signal,
        {
          ...(token
            ? {
                apiTokenId: token.id,
                ...(token.allowedProviders.length > 0
                  ? { allowedProviders: token.allowedProviders }
                  : {})
              }
            : {})
        }
      );
      const status =
        output.results.length === 0
          ? "empty"
          : output.attempts?.some(
                (attempt) => attempt.status === "failure" || attempt.status === "timeout"
              )
            ? "partial"
            : "success";
      return context.json({ request_id: context.get("requestId"), status, ...output });
    } catch (error) {
      const response = publicError(context, error);
      if (error instanceof RouterError && error.code === "no_results") {
        return context.json({
          request_id: context.get("requestId"),
          status: "empty",
          results: [],
          attempts: error.details.attempts ?? [],
          providers_used: []
        });
      }
      return response;
    }
  });

  app.post("/search/many", jsonLimit, tokenAuth.requireScope("search:read"), async (context) => {
    const body = (await context.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (
      !body ||
      !Array.isArray(body.queries) ||
      body.queries.length < 1 ||
      body.queries.length > 5
    ) {
      return context.json(
        { error: { code: "validation_error", message: "queries must contain 1 to 5 items" } },
        400
      );
    }
    const token = context.get("apiToken") as ApiTokenPrincipal | undefined;
    const searches = await Promise.all(
      body.queries.map(async (query) => {
        const parsed = SearchRequestSchema.safeParse({ ...body, query, queries: undefined });
        if (!parsed.success)
          return { query, error: { code: "validation_error", details: parsed.error.issues } };
        try {
          return {
            query,
            ...(await services.searchApplication.search(
              parsed.data,
              context.get("requestId"),
              context.req.raw.signal,
              {
                ...(token
                  ? {
                      apiTokenId: token.id,
                      ...(token.allowedProviders.length > 0
                        ? { allowedProviders: token.allowedProviders }
                        : {})
                    }
                  : {})
              }
            ))
          };
        } catch (error) {
          return {
            query,
            error: {
              code: error instanceof RouterError ? error.code : "search_failed",
              message: error instanceof Error ? error.message : "Search failed"
            }
          };
        }
      })
    );
    return context.json({ request_id: context.get("requestId"), searches });
  });

  app.post("/fetch", jsonLimit, tokenAuth.requireScope("fetch:read"), async (context) => {
    const body = (await context.req.json().catch(() => null)) as {
      url?: unknown;
      max_chars?: unknown;
    } | null;
    if (!body || typeof body.url !== "string")
      return context.json({ error: { code: "validation_error", message: "url is required" } }, 400);
    const maxChars = Math.min(
      50_000,
      Math.max(500, typeof body.max_chars === "number" ? body.max_chars : 20_000)
    );
    try {
      return context.json(
        await services.searchApplication.fetch(
          body.url,
          maxChars,
          context.get("requestId"),
          context.req.raw.signal
        )
      );
    } catch (error) {
      return context.json(
        {
          error: {
            code: "invalid_or_unreachable_url",
            message: error instanceof Error ? error.message : "Fetch failed"
          }
        },
        400
      );
    }
  });

  app.post("/fetch/many", jsonLimit, tokenAuth.requireScope("fetch:read"), async (context) => {
    const body = (await context.req.json().catch(() => null)) as {
      urls?: unknown;
      max_chars_per_url?: unknown;
    } | null;
    if (
      !body ||
      !Array.isArray(body.urls) ||
      body.urls.length < 1 ||
      body.urls.length > 5 ||
      body.urls.some((url) => typeof url !== "string")
    ) {
      return context.json(
        { error: { code: "validation_error", message: "urls must contain 1 to 5 URL strings" } },
        400
      );
    }
    const maxChars = Math.min(
      50_000,
      Math.max(500, typeof body.max_chars_per_url === "number" ? body.max_chars_per_url : 15_000)
    );
    const pages = await Promise.all(
      (body.urls as string[]).map(async (url) => {
        try {
          return await services.searchApplication.fetch(
            url,
            maxChars,
            context.get("requestId"),
            context.req.raw.signal
          );
        } catch (error) {
          return { url, error: error instanceof Error ? error.message : "Fetch failed" };
        }
      })
    );
    return context.json({ pages });
  });

  app.get("/providers", tokenAuth.requireScope("providers:read"), async (context) =>
    context.json({
      providers: (await services.searchApplication.capabilities()).providers.map((provider) => ({
        id: provider.id,
        name: provider.name,
        capabilities: provider.capabilities,
        credential_mode: provider.credentialMode,
        protocol: provider.protocol,
        supported_filters: provider.supportedFilters,
        max_results: provider.maxResults,
        implementation_status: provider.implementationStatus
      }))
    })
  );
  app.get("/capabilities", tokenAuth.requireScope("providers:read"), async (context) =>
    context.json(await services.searchApplication.capabilities())
  );
  app.get("/status", tokenAuth.requireScope("providers:read"), async (context) =>
    context.json({
      service: "searchhub",
      version: "0.1.0",
      environment: services.config.APP_ENV,
      providers: await services.searchApplication.providerStatus()
    })
  );
  return app;
}
