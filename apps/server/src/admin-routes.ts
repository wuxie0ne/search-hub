import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, gte, lte, sql } from "drizzle-orm";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";

import {
  apiTokens,
  auditLogs,
  providerCredentials,
  providerDailyStats,
  providerDefinitions,
  providerInstances,
  searchRequests,
  settings
} from "@searchhub/database";
import { generateApiToken } from "@searchhub/auth";
import type { CredentialStatus } from "@searchhub/keypool";
import { ProviderSearchInputSchema, SearchRequestSchema } from "@searchhub/provider-contract";
import { RouterError } from "@searchhub/router";
import { resolvePublicAddresses } from "@searchhub/shared";
import { validateProviderEndpoint } from "@searchhub/providers";

import type { AdminAuthService } from "./admin-auth.js";
import type { AppEnvironment } from "./app.js";
import {
  apiTokenSecretAad,
  buildProviderRoutes,
  createSecretBox,
  credentialSecretAad,
  writeAudit
} from "./repositories.js";
import type { ApplicationServices } from "./services.js";

const ProviderPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    priority: z.number().int().min(0).max(10_000).optional(),
    weight: z.number().int().min(1).max(1_000).optional(),
    base_url: z.string().nullable().optional(),
    timeout_ms: z.number().int().min(500).max(120_000).optional(),
    max_retries: z.number().int().min(0).max(3).optional()
  })
  .strict();

const CredentialCreateSchema = z
  .object({
    alias: z.string().trim().max(128).optional(),
    credential_type: z.string().trim().min(1).max(64).default("api_key"),
    secret: z.string().min(1).max(20_000),
    weight: z.number().int().min(1).max(1_000).default(1),
    rpm_limit: z.number().int().min(1).max(1_000_000).nullable().default(null),
    max_concurrency: z.number().int().min(1).max(1_000).default(1),
    daily_quota: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().default(null),
    monthly_quota: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().default(null),
    quota_unit: z.string().trim().min(1).max(32).default("requests"),
    quota_timezone: z.string().trim().min(1).max(64).default("UTC")
  })
  .strict();

const CredentialPatchSchema = CredentialCreateSchema.partial()
  .extend({
    status: z
      .enum(["active", "testing", "cooldown", "exhausted", "invalid", "disabled"])
      .optional(),
    secret: z.string().min(1).max(20_000).optional()
  })
  .strict();

const TokenCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    scopes: z
      .array(z.enum(["search:read", "fetch:read", "providers:read"]))
      .min(1)
      .default(["search:read", "fetch:read", "providers:read"]),
    allowed_providers: z.array(z.string()).max(26).default([]),
    rpm_limit: z.number().int().min(1).nullable().default(120),
    daily_limit: z.number().int().min(1).nullable().default(5_000),
    monthly_limit: z.number().int().min(1).nullable().default(50_000),
    expires_at: z.iso.datetime({ offset: true }).nullable().default(null)
  })
  .strict();

function errorResponse(context: any, error: unknown) {
  if (error instanceof z.ZodError) {
    return context.json(
      { error: { code: "validation_error", message: "Invalid request", details: error.issues } },
      400
    );
  }
  return context.json(
    {
      error: {
        code: "request_failed",
        message: error instanceof Error ? error.message : "Request failed"
      }
    },
    400
  );
}

function rangeFromQuery(context: any): { start: Date; end: Date } {
  const end = context.req.query("end") ? new Date(context.req.query("end")) : new Date();
  const start = context.req.query("start")
    ? new Date(context.req.query("start"))
    : new Date(end.getTime() - 24 * 60 * 60 * 1_000);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start >= end)
    throw new Error("Invalid time range");
  return { start, end };
}

function enqueueAudit(
  services: ApplicationServices,
  context: any,
  action: string,
  resourceType: string,
  resourceId?: string,
  metadata?: Record<string, unknown>
) {
  const principal = context.get("admin") as { userId: string } | undefined;
  return writeAudit(services.database, {
    action,
    resourceType,
    ...(resourceId ? { resourceId } : {}),
    ...(principal ? { actorId: principal.userId } : {}),
    ...(metadata ? { metadata } : {}),
    ...(context.req.header("x-forwarded-for")
      ? { ipAddress: context.req.header("x-forwarded-for")!.split(",")[0]!.trim() }
      : {})
  });
}

export function createAdminRoutes(
  services: ApplicationServices,
  adminAuth: AdminAuthService
): Hono<AppEnvironment> {
  const app = new Hono<AppEnvironment>();
  app.post("/auth/login", (context) => adminAuth.login(context));
  app.post("/auth/logout", (context) => adminAuth.logout(context));
  app.get("/auth/me", (context) => adminAuth.current(context));
  app.use("*", adminAuth.middleware);

  app.post(
    "/search",
    bodyLimit({
      maxSize: 256 * 1024,
      onError: (context) =>
        context.json(
          { error: { code: "payload_too_large", message: "Search body exceeds 256 KiB" } },
          413
        )
    }),
    async (context) => {
      const parsed = SearchRequestSchema.safeParse(await context.req.json().catch(() => null));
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
      const requestId = randomUUID();
      try {
        const output = await services.searchApplication.search(
          parsed.data,
          requestId,
          context.req.raw.signal
        );
        return context.json({ request_id: requestId, ...output });
      } catch (error) {
        if (error instanceof RouterError)
          return context.json(
            {
              request_id: requestId,
              error: { code: error.code, message: error.message, details: error.details }
            },
            error.code === "all_providers_failed" || error.code === "circuit_open" ? 503 : 400
          );
        return context.json(
          {
            request_id: requestId,
            error: {
              code: "search_failed",
              message: error instanceof Error ? error.message : "Search failed"
            }
          },
          500
        );
      }
    }
  );

  app.get("/providers", async (context) => {
    const runtimes = await services.runtimeRepository.list();
    const definitions = await services.database.select().from(providerDefinitions);
    const credentials = await services.database.select().from(providerCredentials);
    return context.json({
      providers: runtimes.map((runtime) => {
        const definition = definitions.find((item) => item.code === runtime.code);
        const keys = credentials.filter(
          (credential) => credential.providerInstanceId === runtime.instanceId
        );
        return {
          ...runtime,
          name: definition?.name ?? runtime.code,
          capabilities: definition?.capabilities ?? [],
          supported_filters: definition?.supportedFilters ?? {},
          max_results: definition?.maxResults ?? 10,
          implementation_status: definition?.implementationStatus ?? "planned",
          credential_mode: definition?.credentialMode ?? "required",
          protocol: definition?.protocol ?? "rest",
          credential_count: keys.length,
          available_credentials: keys.filter((credential) => credential.status === "active").length,
          adapter_available: Boolean(services.registry.getAdapter(runtime.code))
        };
      })
    });
  });

  app.get("/integration", (context) =>
    context.json({
      public_origin: services.config.PUBLIC_ORIGIN.replace(/\/$/, ""),
      mcp_enabled: services.config.MCP_ENABLED,
      mcp_path: services.config.MCP_PATH
    })
  );

  app.get("/providers-status", async (context) =>
    context.json({
      providers: await services.searchApplication.providerStatus(context.req.query("provider"))
    })
  );

  app.get("/providers/:id", async (context) => {
    const rows = await services.database
      .select({ instance: providerInstances, definition: providerDefinitions })
      .from(providerInstances)
      .innerJoin(providerDefinitions, eq(providerInstances.providerCode, providerDefinitions.code))
      .where(eq(providerInstances.id, context.req.param("id")))
      .limit(1);
    if (!rows[0])
      return context.json({ error: { code: "not_found", message: "Provider not found" } }, 404);
    const keys = await services.database
      .select()
      .from(providerCredentials)
      .where(eq(providerCredentials.providerInstanceId, context.req.param("id")));
    return context.json({
      provider: {
        ...rows[0],
        credential_count: keys.length,
        available_credentials: keys.filter((key) => key.status === "active").length
      }
    });
  });

  app.patch("/providers/:id", async (context) => {
    try {
      const body = ProviderPatchSchema.parse(await context.req.json());
      if (body.base_url) {
        const endpoint = validateProviderEndpoint(body.base_url);
        await resolvePublicAddresses(endpoint.hostname);
      }
      const [row] = await services.database
        .update(providerInstances)
        .set({
          ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
          ...(body.priority === undefined ? {} : { priority: body.priority }),
          ...(body.weight === undefined ? {} : { weight: body.weight }),
          ...(body.base_url === undefined ? {} : { baseUrl: body.base_url }),
          ...(body.timeout_ms === undefined ? {} : { timeoutMs: body.timeout_ms }),
          ...(body.max_retries === undefined ? {} : { maxRetries: body.max_retries }),
          updatedAt: new Date()
        })
        .where(eq(providerInstances.id, context.req.param("id")))
        .returning();
      if (!row)
        return context.json({ error: { code: "not_found", message: "Provider not found" } }, 404);
      await enqueueAudit(services, context, "provider.update", "provider_instance", row.id, {
        enabled: body.enabled,
        priority: body.priority,
        base_url_changed: body.base_url !== undefined
      });
      await services.reloadProviderConfiguration();
      return context.json({ provider: row });
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.post("/providers/:id/test", async (context) => {
    const runtime = (await services.runtimeRepository.list()).find(
      (item) => item.instanceId === context.req.param("id")
    );
    if (!runtime)
      return context.json({ error: { code: "not_found", message: "Provider not found" } }, 404);
    const routes = await buildProviderRoutes([runtime], {
      registry: services.registry,
      keyPool: services.keyPool
    });
    const route = routes[0];
    if (!route)
      return context.json(
        { error: { code: "not_implemented", message: "Provider adapter is not implemented" } },
        409
      );
    try {
      const response = await route.execute(
        ProviderSearchInputSchema.parse({
          query: "SearchHub provider connectivity test",
          maxResults: 1,
          includeDomains: [],
          excludeDomains: []
        }),
        {
          requestId: randomUUID(),
          signal: AbortSignal.timeout(services.config.SEARCH_TIMEOUT_MS)
        }
      );
      await enqueueAudit(
        services,
        context,
        "provider.test",
        "provider_instance",
        runtime.instanceId,
        { result_count: response.results.length }
      );
      return context.json({
        ok: true,
        result_count: response.results.length,
        raw_result_count: response.rawResultCount,
        provider: runtime.code
      });
    } catch (error) {
      return context.json(
        {
          ok: false,
          error: {
            code: "provider_test_failed",
            message: error instanceof Error ? error.message : "Provider test failed"
          }
        },
        502
      );
    }
  });

  app.post("/providers/:id/health-check", async (context) => {
    const runtime = (await services.runtimeRepository.list()).find(
      (item) => item.instanceId === context.req.param("id")
    );
    const adapter = runtime ? services.registry.getAdapter(runtime.code) : undefined;
    if (!runtime || !adapter)
      return context.json(
        { error: { code: "not_found", message: "Provider adapter not found" } },
        404
      );
    if (!adapter.healthCheck)
      return context.json({
        health: {
          ok: null,
          status: "unknown",
          message: "Adapter has no active health probe; use provider test or passive metrics"
        }
      });
    const health = await adapter.healthCheck({
      timeoutMs: runtime.timeoutMs,
      signal: AbortSignal.timeout(runtime.timeoutMs),
      requestId: randomUUID(),
      ...(runtime.baseUrl ? { endpoint: runtime.baseUrl } : {})
    });
    return context.json({ health });
  });

  app.get("/credentials", async (context) => {
    const rows = await services.database
      .select({
        credential: providerCredentials,
        provider: providerInstances,
        definition: providerDefinitions
      })
      .from(providerCredentials)
      .innerJoin(
        providerInstances,
        eq(providerCredentials.providerInstanceId, providerInstances.id)
      )
      .innerJoin(providerDefinitions, eq(providerInstances.providerCode, providerDefinitions.code))
      .orderBy(asc(providerDefinitions.name), asc(providerCredentials.alias));
    const now = new Date();
    const credentials = await Promise.all(
      rows.map(async ({ credential: row, provider, definition }) => {
        const usage = services.keyPoolCoordinator.usageFor(row.id, now);
        return {
          id: row.id,
          provider_instance_id: row.providerInstanceId,
          provider_name: definition.name,
          provider_code: definition.code,
          provider_enabled: provider.enabled,
          alias: row.alias,
          credential_type: row.credentialType,
          masked_secret: "••••••••",
          status: row.status,
          weight: row.weight,
          rpm_limit: row.rpmLimit,
          max_concurrency: row.maxConcurrency,
          daily_quota: row.dailyQuota,
          monthly_quota: row.monthlyQuota,
          quota_unit: row.quotaUnit,
          quota_timezone: row.quotaTimezone,
          total_requests: row.totalRequests,
          total_success: row.totalSuccess,
          total_failures: row.totalFailures,
          last_used_at: row.lastUsedAt,
          last_success_at: row.lastSuccessAt,
          last_error: row.lastError,
          cooldown_until: row.cooldownUntil,
          quota_reset_at: row.quotaResetAt,
          rpm_used: usage.rpmUsed,
          daily_used: usage.dailyUsed,
          monthly_used: usage.monthlyUsed,
          inflight: usage.inflight
        };
      })
    );
    return context.json({ credentials });
  });

  app.get("/providers/:id/credentials", async (context) => {
    const rows = await services.database
      .select()
      .from(providerCredentials)
      .where(eq(providerCredentials.providerInstanceId, context.req.param("id")))
      .orderBy(asc(providerCredentials.alias));
    const now = new Date();
    const credentials = await Promise.all(
      rows.map(async (row) => {
        const usage = services.keyPoolCoordinator.usageFor(row.id, now);
        return {
          id: row.id,
          provider_instance_id: row.providerInstanceId,
          alias: row.alias,
          credential_type: row.credentialType,
          masked_secret: "••••••••",
          status: row.status,
          weight: row.weight,
          rpm_limit: row.rpmLimit,
          max_concurrency: row.maxConcurrency,
          daily_quota: row.dailyQuota,
          monthly_quota: row.monthlyQuota,
          quota_unit: row.quotaUnit,
          quota_timezone: row.quotaTimezone,
          total_requests: row.totalRequests,
          total_success: row.totalSuccess,
          total_failures: row.totalFailures,
          last_used_at: row.lastUsedAt,
          last_success_at: row.lastSuccessAt,
          last_error: row.lastError,
          cooldown_until: row.cooldownUntil,
          quota_reset_at: row.quotaResetAt,
          rpm_used: usage.rpmUsed,
          daily_used: usage.dailyUsed,
          monthly_used: usage.monthlyUsed,
          inflight: usage.inflight
        };
      })
    );
    return context.json({ credentials });
  });

  app.post("/providers/:id/credentials", async (context) => {
    try {
      const body = CredentialCreateSchema.parse(await context.req.json());
      const instance = await services.database.query.providerInstances.findFirst({
        where: eq(providerInstances.id, context.req.param("id"))
      });
      if (!instance)
        return context.json({ error: { code: "not_found", message: "Provider not found" } }, 404);
      const id = randomUUID();
      const alias = body.alias?.trim() || `Key ${id.slice(0, 8)}`;
      const box = createSecretBox(services.config);
      const encryptedSecret = box.encrypt(body.secret, credentialSecretAad(instance.id, id));
      const [row] = await services.database
        .insert(providerCredentials)
        .values({
          id,
          providerInstanceId: instance.id,
          alias,
          credentialType: body.credential_type,
          encryptedSecret: encryptedSecret.ciphertext,
          encryptionVersion: encryptedSecret.version,
          weight: body.weight,
          rpmLimit: body.rpm_limit,
          maxConcurrency: body.max_concurrency,
          dailyQuota: body.daily_quota,
          monthlyQuota: body.monthly_quota,
          quotaUnit: body.quota_unit,
          quotaTimezone: body.quota_timezone
        })
        .returning({
          id: providerCredentials.id,
          alias: providerCredentials.alias,
          status: providerCredentials.status
        });
      await enqueueAudit(services, context, "credential.create", "credential", id, {
        provider_instance_id: instance.id,
        alias
      });
      return context.json({ credential: { ...row, masked_secret: "••••••••" } }, 201);
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.get("/credentials/:id/secret", async (context) => {
    const row = await services.database.query.providerCredentials.findFirst({
      where: eq(providerCredentials.id, context.req.param("id"))
    });
    if (!row)
      return context.json({ error: { code: "not_found", message: "Credential not found" } }, 404);
    try {
      const secret = createSecretBox(services.config).decrypt(
        row.encryptedSecret,
        row.encryptionVersion,
        credentialSecretAad(row.providerInstanceId, row.id)
      );
      await enqueueAudit(services, context, "credential.reveal", "credential", row.id);
      return context.json({ secret }, 200, { "Cache-Control": "no-store", Pragma: "no-cache" });
    } catch {
      return context.json(
        { error: { code: "secret_unavailable", message: "Credential secret is unavailable" } },
        409
      );
    }
  });

  app.patch("/credentials/:id", async (context) => {
    try {
      const body = CredentialPatchSchema.parse(await context.req.json());
      const existing = await services.database.query.providerCredentials.findFirst({
        where: eq(providerCredentials.id, context.req.param("id"))
      });
      if (!existing)
        return context.json({ error: { code: "not_found", message: "Credential not found" } }, 404);
      const box = createSecretBox(services.config);
      const encrypted = body.secret
        ? box.encrypt(body.secret, credentialSecretAad(existing.providerInstanceId, existing.id))
        : undefined;
      const [row] = await services.database
        .update(providerCredentials)
        .set({
          ...(body.alias ? { alias: body.alias } : {}),
          ...(body.credential_type ? { credentialType: body.credential_type } : {}),
          ...(encrypted
            ? { encryptedSecret: encrypted.ciphertext, encryptionVersion: encrypted.version }
            : {}),
          ...(body.status ? { status: body.status } : {}),
          ...(body.weight ? { weight: body.weight } : {}),
          ...(body.rpm_limit === undefined ? {} : { rpmLimit: body.rpm_limit }),
          ...(body.max_concurrency ? { maxConcurrency: body.max_concurrency } : {}),
          ...(body.daily_quota === undefined ? {} : { dailyQuota: body.daily_quota }),
          ...(body.monthly_quota === undefined ? {} : { monthlyQuota: body.monthly_quota }),
          ...(body.quota_unit ? { quotaUnit: body.quota_unit } : {}),
          ...(body.quota_timezone ? { quotaTimezone: body.quota_timezone } : {}),
          updatedAt: new Date()
        })
        .where(eq(providerCredentials.id, context.req.param("id")))
        .returning({
          id: providerCredentials.id,
          alias: providerCredentials.alias,
          status: providerCredentials.status,
          updatedAt: providerCredentials.updatedAt
        });
      await enqueueAudit(services, context, "credential.update", "credential", row!.id, {
        secret_changed: Boolean(body.secret),
        fields: Object.keys(body)
      });
      return context.json({ credential: { ...row, masked_secret: "••••••••" } });
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.delete("/credentials/:id", async (context) => {
    const [row] = await services.database
      .delete(providerCredentials)
      .where(eq(providerCredentials.id, context.req.param("id")))
      .returning({ id: providerCredentials.id });
    if (!row)
      return context.json({ error: { code: "not_found", message: "Credential not found" } }, 404);
    await enqueueAudit(services, context, "credential.delete", "credential", row.id);
    return context.json({ ok: true });
  });

  app.post("/credentials/:id/test", async (context) => {
    const credential = await services.database.query.providerCredentials.findFirst({
      where: eq(providerCredentials.id, context.req.param("id"))
    });
    if (!credential)
      return context.json({ error: { code: "not_found", message: "Credential not found" } }, 404);
    const runtime = (await services.runtimeRepository.list()).find(
      (item) => item.instanceId === credential.providerInstanceId
    );
    const adapter = runtime ? services.registry.getAdapter(runtime.code) : undefined;
    if (!runtime || !adapter)
      return context.json(
        { error: { code: "not_implemented", message: "Provider adapter not available" } },
        409
      );
    try {
      const response = await adapter.search(
        ProviderSearchInputSchema.parse({
          query: "SearchHub credential test",
          maxResults: 1,
          includeDomains: [],
          excludeDomains: []
        }),
        {
          credential: await services.credentialRepository.getSecret(credential.id),
          credentialType: credential.credentialType,
          ...(runtime.baseUrl ? { endpoint: runtime.baseUrl } : {}),
          timeoutMs: runtime.timeoutMs,
          signal: AbortSignal.timeout(services.config.PROVIDER_TIMEOUT_MS),
          requestId: randomUUID()
        }
      );
      await services.credentialRepository.recordOutcome(
        credential.id,
        { success: true, latencyMs: 0 },
        new Date()
      );
      await services.credentialRepository.updateStatus(credential.id, "active");
      return context.json({ ok: true, result_count: response.results.length });
    } catch (error) {
      const code = error instanceof Error ? error.message : "Credential test failed";
      await services.credentialRepository.recordOutcome(
        credential.id,
        { success: false, latencyMs: 0, errorCode: "unknown" },
        new Date()
      );
      return context.json(
        { ok: false, error: { code: "credential_test_failed", message: code } },
        502
      );
    }
  });

  app.post("/credentials/:id/reset", async (context) => {
    const [row] = await services.database
      .update(providerCredentials)
      .set({
        status: "active",
        cooldownUntil: null,
        lastError: null,
        quotaResetAt: null,
        updatedAt: new Date()
      })
      .where(eq(providerCredentials.id, context.req.param("id")))
      .returning({ id: providerCredentials.id });
    if (!row)
      return context.json({ error: { code: "not_found", message: "Credential not found" } }, 404);
    services.keyPoolCoordinator.reset(row.id);
    await enqueueAudit(services, context, "credential.reset", "credential", row.id);
    return context.json({ ok: true });
  });

  app.get("/stats/overview", async (context) => {
    try {
      const { start, end } = rangeFromQuery(context);
      const requestRows = await services.database
        .select({
          status: searchRequests.status,
          resultCount: searchRequests.resultCount,
          latencyMs: searchRequests.latencyMs
        })
        .from(searchRequests)
        .where(and(gte(searchRequests.createdAt, start), lte(searchRequests.createdAt, end)));
      const providerRows = await services.database
        .select({ enabled: providerInstances.enabled })
        .from(providerInstances);
      const credentialRows = await services.database
        .select({ status: providerCredentials.status })
        .from(providerCredentials);
      const requestCount = requestRows.length;
      const successful = requestRows.filter((row) => row.status === "success").length;
      const nonempty = requestRows.filter((row) => row.resultCount > 0).length;
      const latencies = requestRows.map((row) => row.latencyMs).sort((left, right) => left - right);
      const p95Index = latencies.length === 0 ? -1 : Math.ceil(latencies.length * 0.95) - 1;
      const avgLatency =
        latencies.length === 0
          ? 0
          : latencies.reduce((total, value) => total + value, 0) / latencies.length;
      return context.json({
        range: { start, end },
        requests: requestCount,
        success_rate: requestCount ? successful / requestCount : 0,
        nonempty_rate: requestCount ? nonempty / requestCount : 0,
        avg_latency_ms: avgLatency,
        p95_latency_ms: p95Index < 0 ? 0 : latencies[p95Index],
        providers: {
          total: providerRows.length,
          enabled: providerRows.filter((row) => row.enabled).length
        },
        credentials: {
          total: credentialRows.length,
          active: credentialRows.filter((row) => row.status === "active").length,
          cooldown: credentialRows.filter((row) => row.status === "cooldown").length,
          exhausted: credentialRows.filter((row) => row.status === "exhausted").length
        }
      });
    } catch (error) {
      return errorResponse(context, error);
    }
  });

  app.get("/stats/providers", async (context) => {
    const { start, end } = rangeFromQuery(context);
    const rows = await services.database
      .select({ stat: providerDailyStats, provider: providerDefinitions })
      .from(providerDailyStats)
      .innerJoin(providerInstances, eq(providerDailyStats.providerInstanceId, providerInstances.id))
      .innerJoin(providerDefinitions, eq(providerInstances.providerCode, providerDefinitions.code))
      .where(
        and(
          gte(providerDailyStats.statDate, start.toISOString().slice(0, 10)),
          lte(providerDailyStats.statDate, end.toISOString().slice(0, 10))
        )
      )
      .orderBy(desc(providerDailyStats.statDate));
    return context.json({
      providers: rows.map(({ stat, provider }) => ({
        provider_code: provider.code,
        provider_name: provider.name,
        stat_date: stat.statDate,
        request_count: stat.requestCount,
        success_count: stat.successCount,
        failure_count: stat.failureCount,
        empty_count: stat.emptyCount,
        avg_latency_ms: stat.avgLatencyMs,
        p95_latency_ms: stat.p95LatencyMs,
        total_results: stat.totalResults,
        valid_results: stat.validResults,
        estimated_cost: stat.estimatedCost,
        updated_at: stat.updatedAt
      }))
    });
  });
  app.get("/stats/credentials", async (context) =>
    context.json({
      credentials: await services.database
        .select({
          provider_instance_id: providerCredentials.providerInstanceId,
          status: providerCredentials.status,
          request_count: count(),
          total_requests: sql<number>`sum(${providerCredentials.totalRequests})`
        })
        .from(providerCredentials)
        .groupBy(providerCredentials.providerInstanceId, providerCredentials.status)
    })
  );
  app.get("/stats/quality", async (context) => {
    const { start, end } = rangeFromQuery(context);
    const rows = await services.database
      .select({
        resultCount: searchRequests.resultCount,
        validUrlCount: searchRequests.validUrlCount,
        deduplicatedCount: searchRequests.deduplicatedCount
      })
      .from(searchRequests)
      .where(and(gte(searchRequests.createdAt, start), lte(searchRequests.createdAt, end)));
    return context.json({
      quality: rows.reduce(
        (totals, row) => ({
          requests: totals.requests + 1,
          total_results: totals.total_results + row.resultCount,
          valid_urls: totals.valid_urls + row.validUrlCount,
          duplicates: totals.duplicates + row.deduplicatedCount
        }),
        { requests: 0, total_results: 0, valid_urls: 0, duplicates: 0 }
      )
    });
  });

  app.get("/search-logs", async (context) => {
    const limit = Math.min(200, Math.max(1, Number(context.req.query("limit") ?? 50)));
    const rows = await services.database
      .select()
      .from(searchRequests)
      .orderBy(desc(searchRequests.createdAt))
      .limit(limit);
    return context.json({
      logs: rows.map((row) => ({
        id: row.id,
        request_id: row.requestId,
        api_token_id: row.apiTokenId,
        query_text: row.queryText,
        intent: row.intent,
        strategy: row.strategy,
        language: row.language,
        region: row.region,
        freshness: row.freshness,
        status: row.status,
        result_count: row.resultCount,
        deduplicated_count: row.deduplicatedCount,
        valid_url_count: row.validUrlCount,
        latency_ms: row.latencyMs,
        cache_hit: row.cacheHit,
        error_type: row.errorType,
        created_at: row.createdAt
      }))
    });
  });
  app.get("/search-logs/:id", async (context) => {
    const row = await services.database.query.searchRequests.findFirst({
      where: eq(searchRequests.id, context.req.param("id"))
    });
    if (!row)
      return context.json({ error: { code: "not_found", message: "Search log not found" } }, 404);
    return context.json({ log: row });
  });

  app.get("/tokens", async (context) => {
    const rows = await services.database
      .select({
        id: apiTokens.id,
        name: apiTokens.name,
        token_prefix: apiTokens.tokenPrefix,
        encrypted_secret: apiTokens.encryptedSecret,
        scopes: apiTokens.scopes,
        allowed_providers: apiTokens.allowedProviders,
        rpm_limit: apiTokens.rpmLimit,
        daily_limit: apiTokens.dailyLimit,
        monthly_limit: apiTokens.monthlyLimit,
        enabled: apiTokens.enabled,
        expires_at: apiTokens.expiresAt,
        last_used_at: apiTokens.lastUsedAt,
        created_at: apiTokens.createdAt
      })
      .from(apiTokens)
      .orderBy(desc(apiTokens.createdAt));
    return context.json({
      tokens: rows.map(({ encrypted_secret: encryptedSecret, ...row }) => ({
        ...row,
        secret_available: Boolean(encryptedSecret)
      }))
    });
  });
  app.post("/tokens", async (context) => {
    try {
      const body = TokenCreateSchema.parse(await context.req.json());
      const generated = generateApiToken();
      const id = randomUUID();
      const encrypted = createSecretBox(services.config).encrypt(
        generated.token,
        apiTokenSecretAad(id)
      );
      const [row] = await services.database
        .insert(apiTokens)
        .values({
          id,
          name: body.name,
          tokenPrefix: generated.prefix,
          tokenHash: generated.hash,
          encryptedSecret: encrypted.ciphertext,
          encryptionVersion: encrypted.version,
          scopes: body.scopes,
          allowedProviders: body.allowed_providers,
          rpmLimit: body.rpm_limit,
          dailyLimit: body.daily_limit,
          monthlyLimit: body.monthly_limit,
          ...(body.expires_at ? { expiresAt: new Date(body.expires_at) } : {})
        })
        .returning({
          id: apiTokens.id,
          name: apiTokens.name,
          tokenPrefix: apiTokens.tokenPrefix,
          createdAt: apiTokens.createdAt
        });
      await enqueueAudit(services, context, "token.create", "api_token", row!.id, {
        name: body.name,
        scopes: body.scopes
      });
      return context.json({ token: { ...row, plaintext: generated.token } }, 201);
    } catch (error) {
      return errorResponse(context, error);
    }
  });
  app.get("/tokens/:id/secret", async (context) => {
    const row = await services.database.query.apiTokens.findFirst({
      where: eq(apiTokens.id, context.req.param("id"))
    });
    if (!row)
      return context.json({ error: { code: "not_found", message: "Token not found" } }, 404);
    if (!row.encryptedSecret || !row.encryptionVersion)
      return context.json(
        {
          error: {
            code: "secret_unavailable",
            message: "This token predates encrypted token storage and cannot be recovered"
          }
        },
        409
      );
    try {
      const secret = createSecretBox(services.config).decrypt(
        row.encryptedSecret,
        row.encryptionVersion,
        apiTokenSecretAad(row.id)
      );
      await enqueueAudit(services, context, "token.reveal", "api_token", row.id);
      return context.json({ secret }, 200, { "Cache-Control": "no-store", Pragma: "no-cache" });
    } catch {
      return context.json(
        { error: { code: "secret_unavailable", message: "Token secret is unavailable" } },
        409
      );
    }
  });
  app.post("/tokens/:id/regenerate", async (context) => {
    const row = await services.database.query.apiTokens.findFirst({
      where: eq(apiTokens.id, context.req.param("id"))
    });
    if (!row)
      return context.json({ error: { code: "not_found", message: "Token not found" } }, 404);
    const generated = generateApiToken();
    const encrypted = createSecretBox(services.config).encrypt(
      generated.token,
      apiTokenSecretAad(row.id)
    );
    await services.database
      .update(apiTokens)
      .set({
        tokenPrefix: generated.prefix,
        tokenHash: generated.hash,
        encryptedSecret: encrypted.ciphertext,
        encryptionVersion: encrypted.version,
        updatedAt: new Date()
      })
      .where(eq(apiTokens.id, row.id));
    await enqueueAudit(services, context, "token.regenerate", "api_token", row.id);
    return context.json({ secret: generated.token }, 200, {
      "Cache-Control": "no-store",
      Pragma: "no-cache"
    });
  });
  app.delete("/tokens/:id", async (context) => {
    const [row] = await services.database
      .update(apiTokens)
      .set({ enabled: false, updatedAt: new Date() })
      .where(eq(apiTokens.id, context.req.param("id")))
      .returning({ id: apiTokens.id });
    if (!row)
      return context.json({ error: { code: "not_found", message: "Token not found" } }, 404);
    await enqueueAudit(services, context, "token.revoke", "api_token", row.id);
    return context.json({ ok: true });
  });

  app.get("/settings", async (context) =>
    context.json({
      settings: Object.fromEntries(
        (await services.database.select().from(settings)).map((row) => [row.key, row.value])
      )
    })
  );
  app.patch("/settings", async (context) => {
    const body = z.record(z.string(), z.unknown()).parse(await context.req.json());
    for (const [key, value] of Object.entries(body)) {
      await services.database
        .insert(settings)
        .values({ key, value })
        .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } });
    }
    await enqueueAudit(services, context, "settings.update", "settings", undefined, {
      keys: Object.keys(body)
    });
    await services.applySettings();
    return context.json({ ok: true });
  });

  app.get("/audit-logs", async (context) => {
    const limit = Math.min(200, Math.max(1, Number(context.req.query("limit") ?? 50)));
    const rows = await services.database
      .select()
      .from(auditLogs)
      .orderBy(desc(auditLogs.createdAt))
      .limit(limit);
    return context.json({
      logs: rows.map((row) => ({
        id: row.id,
        actor_type: row.actorType,
        actor_id: row.actorId,
        action: row.action,
        resource_type: row.resourceType,
        resource_id: row.resourceId,
        metadata: row.metadata,
        ip_address: row.ipAddress,
        request_id: row.requestId,
        created_at: row.createdAt
      }))
    });
  });

  return app;
}
