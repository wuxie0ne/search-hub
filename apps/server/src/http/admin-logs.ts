import { desc, gte } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { AppContainer } from "../app/container.js";
import { describeFetchError } from "../security/fetch-diagnostics.js";
import { FetchRequestSchema, SearchRequestSchema } from "../core/types.js";
import { credentials, providers, searchLogs, settings } from "../db/index.js";
import { RouterError } from "../router/router.js";
import { jsonError, requireAdmin, type AppEnv } from "./middleware.js";

const RoutingSettingsSchema = z
  .object({
    autoMaxProviders: z.number().int().min(1).max(5).optional(),
    parallelMaxProviders: z.number().int().min(1).max(5).optional(),
    searchTimeoutMs: z.number().int().min(1_000).max(120_000).optional()
  })
  .strict();

export function createAdminLogsAndSettingsRoutes(container: AppContainer): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", requireAdmin(container));

  app.get("/overview", async (c) => {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1_000);
    const [providerRows, credRows, recentLogs] = await Promise.all([
      container.db.select().from(providers),
      container.db.select().from(credentials),
      container.db.select().from(searchLogs).where(gte(searchLogs.createdAt, since))
    ]);

    const total24h = recentLogs.length;
    const success24h = recentLogs.filter(
      (l) => l.status === "success" || l.status === "partial"
    ).length;
    const cacheHits24h = recentLogs.filter((l) => l.cacheHit).length;
    const avgLatencyMs =
      total24h > 0 ? Math.round(recentLogs.reduce((sum, l) => sum + l.latencyMs, 0) / total24h) : 0;

    return c.json({
      publicOrigin: container.config.PUBLIC_ORIGIN,
      mcpPath: container.config.MCP_PATH,
      mcpEndpoint: `${container.config.PUBLIC_ORIGIN.replace(/\/$/, "")}${container.config.MCP_PATH}`,
      enabledProviders: providerRows.filter((p) => p.enabled).length,
      totalProviders: container.registry.catalog().length,
      activeCredentials: credRows.filter((cr) => cr.status === "active").length,
      totalCredentials: credRows.length,
      stats24h: {
        totalRequests: total24h,
        successRate: total24h > 0 ? Number((success24h / total24h).toFixed(3)) : 1,
        cacheHitRate: total24h > 0 ? Number((cacheHits24h / total24h).toFixed(3)) : 0,
        avgLatencyMs
      }
    });
  });

  app.get("/logs", async (c) => {
    const rawLimit = Number(c.req.query("limit") ?? "50");
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.trunc(rawLimit))) : 50;
    const rows = await container.db
      .select()
      .from(searchLogs)
      .orderBy(desc(searchLogs.createdAt))
      .limit(limit);

    return c.json({
      logs: rows.map((r) => ({
        id: r.id,
        requestId: r.requestId,
        apiTokenId: r.apiTokenId,
        query: r.query,
        strategy: r.strategy,
        intent: r.intent,
        status: r.status,
        providersUsed: r.providersUsed,
        resultCount: r.resultCount,
        cacheHit: r.cacheHit,
        latencyMs: r.latencyMs,
        attempts: r.attemptsJson,
        errorCode: r.errorCode,
        createdAt: r.createdAt.toISOString()
      }))
    });
  });

  app.post("/fetch/playground", async (c) => {
    const parsed = FetchRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return jsonError(c, 400, "validation_error", "Invalid fetch request", parsed.error.issues);
    const input = parsed.data;
    try {
      const started = performance.now();
      const page = await container.searchService.fetch(
        input.url,
        input.maxCharacters,
        c.req.raw.signal,
        input.offset,
        input.headingsOnly,
        input
      );
      return c.json({ ...page, latencyMs: Math.round(performance.now() - started) });
    } catch (error) {
      const { code, message, details } = describeFetchError(error);
      return jsonError(c, 502, code, message, details);
    }
  });

  app.post("/search/playground", async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = SearchRequestSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(c, 400, "validation_error", "Invalid search request", parsed.error.issues);
    }
    try {
      const output = await container.searchService.search(
        parsed.data,
        c.get("requestId"),
        c.req.raw.signal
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

  app.get("/settings", async (c) => {
    const rows = await container.db.select().from(settings);
    const routing = rows.find((r) => r.key === "routing")?.valueJson ?? {
      autoMaxProviders: 2,
      parallelMaxProviders: 3,
      searchTimeoutMs: container.config.SEARCH_TIMEOUT_MS
    };
    return c.json({ routing });
  });

  app.put("/settings/routing", async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = RoutingSettingsSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(c, 400, "validation_error", "Invalid routing settings", parsed.error.issues);
    }
    await container.db
      .insert(settings)
      .values({ key: "routing", valueJson: parsed.data, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: settings.key,
        set: { valueJson: parsed.data, updatedAt: new Date() }
      });
    await container.applySettings();
    return c.json({ ok: true, routing: parsed.data });
  });

  return app;
}
