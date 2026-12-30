import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { channelHistory } from "../app/channel-history.js";
import type { AppContainer } from "../app/container.js";
import { SearchRequestSchema } from "../core/types.js";
import { credentials, providers } from "../db/index.js";
import type { CredentialInspection } from "../keypool/coordinator.js";
import { credentialAad } from "../keypool/service.js";
import { validatePublicUrl } from "../security/ssrf.js";
import { jsonError, requireAdmin, type AppEnv } from "./middleware.js";

const ProviderPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    priority: z.number().int().min(0).max(10_000).optional(),
    weight: z.number().int().min(1).max(1_000).optional(),
    baseUrl: z.string().trim().nullable().optional(),
    timeoutMs: z.number().int().min(500).max(120_000).optional(),
    maxRetries: z.number().int().min(0).max(3).optional()
  })
  .strict();

const CredentialCreateSchema = z
  .object({
    alias: z.string().trim().min(1).max(128).optional(),
    secret: z.string().trim().min(1).max(10_000),
    weight: z.number().int().min(1).max(1_000).default(1),
    rpmLimit: z.number().int().min(1).max(1_000_000).nullable().default(null),
    maxConcurrency: z.number().int().min(1).max(1_000).default(2),
    dailyQuota: z.number().int().min(0).nullable().default(null),
    monthlyQuota: z.number().int().min(0).nullable().default(null)
  })
  .strict();

// Declared explicitly (not .partial()) so omitted fields can never be filled
// in by Create defaults (weight/rpmLimit/maxConcurrency/quota) on PATCH.
const CredentialPatchSchema = z
  .object({
    alias: z.string().trim().min(1).max(128).optional(),
    secret: z.string().trim().min(1).max(10_000).optional(),
    weight: z.number().int().min(1).max(1_000).optional(),
    rpmLimit: z.number().int().min(1).max(1_000_000).nullable().optional(),
    maxConcurrency: z.number().int().min(1).max(1_000).optional(),
    dailyQuota: z.number().int().min(0).nullable().optional(),
    monthlyQuota: z.number().int().min(0).nullable().optional(),
    status: z.enum(["active", "cooldown", "exhausted", "invalid", "disabled"]).optional(),
    // Independent operator switch: disable/resume without touching health.
    operatorDisabled: z.boolean().optional()
  })
  .strict();

export function createAdminProviderRoutes(container: AppContainer): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", requireAdmin(container));

  const pendingReports = new Map<string, ReturnType<typeof channelHistory>>();
  app.get("/providers/history", async (c) => {
    const window = z.enum(["1h", "24h", "7d"]).safeParse(c.req.query("window") ?? "24h");
    if (!window.success) return jsonError(c, 400, "validation_error", "Invalid history window");
    const period = window.data;
    let report = pendingReports.get(period);
    if (!report) {
      report = channelHistory(
        container.sqlite,
        container.registry.catalog().map((p) => p.id),
        period
      ).finally(() => pendingReports.delete(period));
      pendingReports.set(period, report);
    }
    c.header("Cache-Control", "no-store");
    return c.json({ ...(await report), retentionDays: container.config.SEARCH_LOG_RETENTION_DAYS });
  });

  app.get("/providers", async (c) => {
    const dbProviders = await container.db.select().from(providers);
    const pools = await container.keyPool.inspectAll();

    const list = [];
    for (const meta of container.registry.catalog()) {
      const cfg = dbProviders.find((p) => p.code === meta.id);
      const pool = pools.find((p) => p.providerCode === meta.id) ?? {
        credentials: [],
        totalCredentials: 0,
        availableCredentials: 0
      };
      const unavailableReasons = pool.credentials.reduce<Record<string, number>>((acc, item) => {
        if (item.reason) acc[item.reason] = (acc[item.reason] ?? 0) + 1;
        return acc;
      }, {});
      list.push({
        ...meta,
        enabled: cfg?.enabled ?? false,
        priority: cfg?.priority ?? 100,
        weight: cfg?.weight ?? 1,
        baseUrl: cfg?.baseUrl ?? null,
        timeoutMs: cfg?.timeoutMs ?? 10_000,
        maxRetries: cfg?.maxRetries ?? 1,
        circuitState: container.circuit.snapshot(meta.id).state,
        credentialCount: pool.totalCredentials,
        activeCredentialCount: pool.availableCredentials,
        availableCredentialCount: pool.availableCredentials,
        anonymousPausedUntil: cfg?.baseUrl ? null : container.proxyPool.pausedUntil(meta.id),
        anonymousUsable:
          meta.credentialMode === "optional" &&
          pool.availableCredentials === 0 &&
          (Boolean(cfg?.baseUrl) || !container.proxyPool.pausedUntil(meta.id)),
        unavailableReasons
      });
    }
    return c.json({ providers: list });
  });

  /**
   * Operational key-pool metrics. Read-only: inspecting availability never
   * consumes RPM, concurrency, or quota.
   */
  app.get("/keypool/metrics", async (c) => {
    const now = Date.now();
    const dbProviders = await container.db.select().from(providers);
    const dbCreds = await container.db.select().from(credentials);
    const pools = await container.keyPool.inspectAll(now);
    const credentialRows = new Map(dbCreds.map((row) => [row.id, row]));

    const providerMetrics = container.registry.catalog().map((meta) => {
      const pool = pools.find((p) => p.providerCode === meta.id);
      const items = pool?.credentials ?? [];
      const cfg = dbProviders.find((p) => p.code === meta.id);
      return {
        providerCode: meta.id,
        credentialMode: meta.credentialMode,
        enabled: cfg?.enabled ?? false,
        circuitState: container.circuit.snapshot(meta.id).state,
        totalCredentials: items.length,
        availableCredentials: items.filter((i) => i.available).length,
        anonymousUsable:
          meta.credentialMode === "optional" &&
          items.every((i) => !i.available) &&
          (Boolean(cfg?.baseUrl) || !container.proxyPool.pausedUntil(meta.id)),
        inflight: items.reduce((sum, i) => sum + i.usage.inflight, 0),
        rpmUsed: items.reduce((sum, i) => sum + i.usage.rpmUsed, 0),
        dailyUsed: items.reduce((sum, i) => sum + i.usage.dailyUsed, 0),
        monthlyUsed: items.reduce((sum, i) => sum + i.usage.monthlyUsed, 0),
        cooldownCredentials: items.filter((i) => i.effectiveStatus === "cooldown").length
      };
    });

    const credentialMetrics = pools.flatMap((pool) =>
      pool.credentials.map((inspection) => {
        const row = credentialRows.get(inspection.credentialId);
        return {
          ...inspection,
          rpmLimit: row?.rpmLimit ?? null,
          maxConcurrency: row?.maxConcurrency ?? null,
          dailyQuota: row?.dailyQuota ?? null,
          monthlyQuota: row?.monthlyQuota ?? null,
          totalRequests: row?.totalRequests ?? 0,
          totalSuccess: row?.totalSuccess ?? 0,
          totalFailures: row?.totalFailures ?? 0,
          lastUsedAt: row?.lastUsedAt?.toISOString() ?? null,
          lastSuccessAt: row?.lastSuccessAt?.toISOString() ?? null,
          lastErrorAt: row?.lastErrorAt?.toISOString() ?? null,
          lastError: row?.lastError ?? null,
          cooldownUntil: row?.cooldownUntil?.toISOString() ?? null
        };
      })
    );

    return c.json({
      generatedAt: new Date(now).toISOString(),
      totals: {
        providers: providerMetrics.length,
        credentials: credentialMetrics.length,
        availableCredentials: credentialMetrics.filter((i) => i.available).length,
        inflight: credentialMetrics.reduce((sum, i) => sum + i.usage.inflight, 0),
        rpmUsed: credentialMetrics.reduce((sum, i) => sum + i.usage.rpmUsed, 0),
        dailyUsed: credentialMetrics.reduce((sum, i) => sum + i.usage.dailyUsed, 0),
        monthlyUsed: credentialMetrics.reduce((sum, i) => sum + i.usage.monthlyUsed, 0)
      },
      providers: providerMetrics,
      credentials: credentialMetrics
    });
  });

  app.patch("/providers/:code", async (c) => {
    const code = c.req.param("code");
    if (!container.registry.get(code)) {
      return jsonError(c, 404, "not_found", `Unknown provider: ${code}`);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = ProviderPatchSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(c, 400, "validation_error", "Invalid provider update", parsed.error.issues);
    }
    const data = parsed.data;
    if (data.baseUrl) {
      try {
        validatePublicUrl(data.baseUrl);
      } catch (error) {
        return jsonError(
          c,
          400,
          "invalid_url",
          error instanceof Error ? error.message : "Invalid base URL"
        );
      }
    }

    await container.db
      .update(providers)
      .set({
        ...(data.enabled !== undefined ? { enabled: data.enabled } : {}),
        ...(data.priority !== undefined ? { priority: data.priority } : {}),
        ...(data.weight !== undefined ? { weight: data.weight } : {}),
        ...(data.baseUrl !== undefined ? { baseUrl: data.baseUrl || null } : {}),
        ...(data.timeoutMs !== undefined ? { timeoutMs: data.timeoutMs } : {}),
        ...(data.maxRetries !== undefined ? { maxRetries: data.maxRetries } : {}),
        updatedAt: new Date()
      })
      .where(eq(providers.code, code));

    await container.reloadProviders();
    const updated = await container.db.query.providers.findFirst({
      where: eq(providers.code, code)
    });
    return c.json({ provider: updated });
  });

  app.post("/providers/:code/test", async (c) => {
    const code = c.req.param("code");
    const adapter = container.registry.get(code);
    if (!adapter) return jsonError(c, 404, "not_found", `Unknown provider: ${code}`);
    if (adapter.metadata.credentialMode !== "optional") {
      return jsonError(c, 400, "credential_required", "This provider requires an API credential");
    }

    const providerRow = await container.db.query.providers.findFirst({
      where: eq(providers.code, code)
    });
    const t0 = performance.now();
    try {
      const output = await container.proxyPool.search(
        adapter,
        SearchRequestSchema.parse({ query: "SearchHub connectivity test", maxResults: 1 }),
        {
          ...(providerRow?.baseUrl ? { endpoint: providerRow.baseUrl } : {}),
          timeoutMs: providerRow?.timeoutMs ?? 10_000,
          signal: AbortSignal.timeout(container.config.PROVIDER_TIMEOUT_MS),
          requestId: c.get("requestId")
        }
      );
      return c.json({
        ok: true,
        mode: "anonymous",
        latencyMs: Math.round(performance.now() - t0),
        resultCount: output.items.length
      });
    } catch (error) {
      return c.json(
        {
          ok: false,
          latencyMs: Math.round(performance.now() - t0),
          error: {
            code: "anonymous_test_failed",
            message: error instanceof Error ? error.message : "Anonymous connectivity test failed"
          }
        },
        502
      );
    }
  });

  app.get("/credentials", async (c) => {
    const providerFilter = c.req.query("provider");
    const rows = providerFilter
      ? await container.db
          .select()
          .from(credentials)
          .where(eq(credentials.providerCode, providerFilter))
      : await container.db.select().from(credentials);

    const inspections = new Map<string, CredentialInspection>();
    for (const code of new Set(rows.map((r) => r.providerCode))) {
      const pool = await container.keyPool.inspect(code);
      for (const item of pool.credentials) inspections.set(item.credentialId, item);
    }

    const items = rows.map((r) => {
      const inspection = inspections.get(r.id);
      const usage = inspection?.usage ?? {
        inflight: 0,
        rpmUsed: 0,
        dailyUsed: 0,
        monthlyUsed: 0
      };
      return {
        id: r.id,
        providerCode: r.providerCode,
        alias: r.alias,
        status: r.operatorDisabled ? "disabled" : r.status,
        operatorStatus:
          inspection?.operatorStatus ??
          (r.operatorDisabled || r.status === "disabled" ? "disabled" : "enabled"),
        healthStatus: inspection?.healthStatus ?? (r.status === "disabled" ? "active" : r.status),
        effectiveStatus: inspection?.effectiveStatus ?? r.status,
        available: inspection?.available ?? false,
        unavailableReason: inspection?.reason ?? null,
        cooldownRemainingMs: inspection?.cooldownRemainingMs ?? 0,
        weight: r.weight,
        rpmLimit: r.rpmLimit,
        maxConcurrency: r.maxConcurrency,
        dailyQuota: r.dailyQuota,
        monthlyQuota: r.monthlyQuota,
        totalRequests: r.totalRequests,
        totalSuccess: r.totalSuccess,
        totalFailures: r.totalFailures,
        lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
        lastSuccessAt: r.lastSuccessAt?.toISOString() ?? null,
        lastErrorAt: r.lastErrorAt?.toISOString() ?? null,
        lastError: r.lastError,
        cooldownUntil: r.cooldownUntil?.toISOString() ?? null,
        ...usage
      };
    });
    return c.json({ credentials: items });
  });

  app.post("/providers/:code/credentials", async (c) => {
    const code = c.req.param("code");
    if (!container.registry.get(code)) {
      return jsonError(c, 404, "not_found", `Unknown provider: ${code}`);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = CredentialCreateSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(c, 400, "validation_error", "Invalid credential", parsed.error.issues);
    }
    const id = randomUUID();
    const alias = parsed.data.alias ?? `${code}-${id.slice(0, 6)}`;
    const encryptedSecret = container.secretBox.encrypt(
      parsed.data.secret,
      credentialAad(code, id)
    );

    try {
      await container.db.insert(credentials).values({
        id,
        providerCode: code,
        alias,
        encryptedSecret,
        status: "active",
        weight: parsed.data.weight,
        rpmLimit: parsed.data.rpmLimit,
        maxConcurrency: parsed.data.maxConcurrency,
        dailyQuota: parsed.data.dailyQuota,
        monthlyQuota: parsed.data.monthlyQuota
      });
    } catch (error) {
      return jsonError(
        c,
        409,
        "conflict",
        error instanceof Error ? error.message : "Credential alias already exists"
      );
    }

    return c.json({ credential: { id, providerCode: code, alias, status: "active" } }, 201);
  });

  app.patch("/credentials/:id", async (c) => {
    const id = c.req.param("id");
    const existing = await container.db.query.credentials.findFirst({
      where: eq(credentials.id, id)
    });
    if (!existing) return jsonError(c, 404, "not_found", "Credential not found");

    const body = await c.req.json().catch(() => null);
    const parsed = CredentialPatchSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(
        c,
        400,
        "validation_error",
        "Invalid credential update",
        parsed.error.issues
      );
    }
    const d = parsed.data;
    const encryptedSecret = d.secret
      ? container.secretBox.encrypt(d.secret, credentialAad(existing.providerCode, existing.id))
      : undefined;

    // operatorDisabled is an independent switch: it never rewrites the health
    // status, so disabling and resuming preserves invalid/cooldown/exhausted.
    // Legacy `status: "disabled"` maps onto operatorDisabled (keeping health),
    // while every other explicit status keeps the original semantics.
    const operatorNext =
      d.operatorDisabled ??
      (d.status === "disabled" ? true : d.status !== undefined ? false : undefined);
    const resumeLegacyDisabled =
      operatorNext === false &&
      (d.status === "disabled" || (d.status === undefined && existing.status === "disabled"));
    const resetToActive = d.status === "active" || resumeLegacyDisabled;

    await container.db
      .update(credentials)
      .set({
        ...(d.alias !== undefined ? { alias: d.alias } : {}),
        ...(encryptedSecret ? { encryptedSecret } : {}),
        ...(operatorNext !== undefined ? { operatorDisabled: operatorNext } : {}),
        ...(d.status !== undefined && d.status !== "disabled" ? { status: d.status } : {}),
        ...(resumeLegacyDisabled ? { status: "active" as const } : {}),
        ...(resetToActive ? { cooldownUntil: null, lastError: null } : {}),
        ...(d.weight !== undefined ? { weight: d.weight } : {}),
        ...(d.rpmLimit !== undefined ? { rpmLimit: d.rpmLimit } : {}),
        ...(d.maxConcurrency !== undefined ? { maxConcurrency: d.maxConcurrency } : {}),
        ...(d.dailyQuota !== undefined ? { dailyQuota: d.dailyQuota } : {}),
        ...(d.monthlyQuota !== undefined ? { monthlyQuota: d.monthlyQuota } : {}),
        updatedAt: new Date()
      })
      .where(eq(credentials.id, id));

    return c.json({ ok: true });
  });

  app.delete("/credentials/:id", async (c) => {
    const id = c.req.param("id");
    const deleted = await container.db
      .delete(credentials)
      .where(eq(credentials.id, id))
      .returning({ id: credentials.id });
    if (deleted.length === 0) return jsonError(c, 404, "not_found", "Credential not found");
    return c.json({ ok: true });
  });

  app.post("/credentials/:id/test", async (c) => {
    const id = c.req.param("id");
    const cred = await container.db.query.credentials.findFirst({
      where: eq(credentials.id, id)
    });
    if (!cred) return jsonError(c, 404, "not_found", "Credential not found");

    const adapter = container.registry.get(cred.providerCode);
    if (!adapter) return jsonError(c, 404, "not_found", "Provider adapter not found");

    const providerRow = await container.db.query.providers.findFirst({
      where: eq(providers.code, cred.providerCode)
    });
    // Targeted, coordinator-charged lease: the probe always uses the requested
    // credential and consumes concurrency/RPM/daily/monthly capacity exactly
    // like a routed request. Disabled and invalid keys stay probeable (state is
    // preserved), while cooldown and exhausted credentials report 429.
    const lease = await container.keyPool.acquireDiagnostic(id);
    if (!lease.ok) {
      if (lease.reason === "decrypt_failed")
        return jsonError(
          c,
          409,
          "credential_decrypt_failed",
          "Cannot decrypt this key. Verify ENCRYPTION_KEY matches the database or re-enter the provider key."
        );
      if (lease.reason === "not_found") {
        return jsonError(c, 404, "not_found", "Credential not found");
      }
      return jsonError(
        c,
        429,
        "credential_limited",
        `Credential is temporarily unavailable (${lease.reason})`,
        { reason: lease.reason }
      );
    }

    const t0 = performance.now();
    try {
      const output = await container.proxyPool.search(
        adapter,
        SearchRequestSchema.parse({ query: "SearchHub connectivity test", maxResults: 1 }),
        {
          credential: lease.secret,
          ...(providerRow?.baseUrl ? { endpoint: providerRow.baseUrl } : {}),
          timeoutMs: providerRow?.timeoutMs ?? 10_000,
          signal: AbortSignal.timeout(container.config.PROVIDER_TIMEOUT_MS),
          requestId: c.get("requestId")
        }
      );
      // Health bookkeeping never rewrites operator intent or terminal states.
      await container.keyPool.recordSuccess(cred.id);
      return c.json({
        ok: true,
        latencyMs: Math.round(performance.now() - t0),
        resultCount: output.items.length
      });
    } catch (error) {
      const code = await container.keyPool.recordFailure(cred.id, error);
      return c.json(
        {
          ok: false,
          latencyMs: Math.round(performance.now() - t0),
          error: {
            code,
            message: error instanceof Error ? error.message : "Connectivity test failed"
          }
        },
        502
      );
    } finally {
      lease.release();
    }
  });

  return app;
}
