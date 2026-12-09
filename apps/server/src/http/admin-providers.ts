import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { AppContainer } from "../app/container.js";
import { SearchRequestSchema } from "../core/types.js";
import { credentials, providers } from "../db/index.js";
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

const CredentialPatchSchema = CredentialCreateSchema.partial()
  .extend({
    status: z.enum(["active", "cooldown", "exhausted", "invalid", "disabled"]).optional()
  })
  .strict();

export function createAdminProviderRoutes(container: AppContainer): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", requireAdmin(container));

  app.get("/providers", async (c) => {
    const dbProviders = await container.db.select().from(providers);
    const dbCreds = await container.db.select().from(credentials);

    const list = container.registry.catalog().map((meta) => {
      const cfg = dbProviders.find((p) => p.code === meta.id);
      const creds = dbCreds.filter((cr) => cr.providerCode === meta.id);
      const activeCount = creds.filter((cr) => cr.status === "active").length;
      return {
        ...meta,
        enabled: cfg?.enabled ?? false,
        priority: cfg?.priority ?? 100,
        weight: cfg?.weight ?? 1,
        baseUrl: cfg?.baseUrl ?? null,
        timeoutMs: cfg?.timeoutMs ?? 10_000,
        maxRetries: cfg?.maxRetries ?? 1,
        circuitState: container.circuit.snapshot(meta.id).state,
        credentialCount: creds.length,
        activeCredentialCount: activeCount
      };
    });
    return c.json({ providers: list });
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
      const output = await adapter.search(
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

    const items = rows.map((r) => {
      const snap = container.keyPool.coordinator.snapshot(r.id);
      return {
        id: r.id,
        providerCode: r.providerCode,
        alias: r.alias,
        status: r.status,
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
        ...snap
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

    await container.db
      .update(credentials)
      .set({
        ...(d.alias !== undefined ? { alias: d.alias } : {}),
        ...(encryptedSecret ? { encryptedSecret } : {}),
        ...(d.status !== undefined ? { status: d.status } : {}),
        ...(d.status === "active" ? { cooldownUntil: null, lastError: null } : {}),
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

    const providerRow = await container.db.query.providers.findFirst({
      where: eq(providers.code, cred.providerCode)
    });
    const adapter = container.registry.get(cred.providerCode);
    if (!adapter) return jsonError(c, 404, "not_found", "Provider adapter not found");

    const t0 = performance.now();
    try {
      const secret = container.secretBox.decrypt(
        cred.encryptedSecret,
        credentialAad(cred.providerCode, cred.id)
      );
      const output = await adapter.search(
        SearchRequestSchema.parse({ query: "SearchHub connectivity test", maxResults: 1 }),
        {
          credential: secret,
          ...(providerRow?.baseUrl ? { endpoint: providerRow.baseUrl } : {}),
          timeoutMs: providerRow?.timeoutMs ?? 10_000,
          signal: AbortSignal.timeout(container.config.PROVIDER_TIMEOUT_MS),
          requestId: c.get("requestId")
        }
      );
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
    }
  });

  return app;
}
