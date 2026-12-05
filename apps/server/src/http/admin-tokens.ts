import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { AppContainer } from "../app/container.js";
import { ApiScopeSchema } from "../core/types.js";
import { apiTokens } from "../db/index.js";
import { generateApiToken } from "../security/crypto.js";
import { jsonError, requireAdmin, type AppEnv } from "./middleware.js";

const TokenCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    scopes: z.array(ApiScopeSchema).min(1).default(["search:read", "fetch:read", "providers:read"]),
    allowedProviders: z.array(z.string().trim().min(1)).max(10).default([]),
    rpmLimit: z.number().int().min(1).nullable().default(120),
    dailyLimit: z.number().int().min(1).nullable().default(5_000),
    monthlyLimit: z.number().int().min(1).nullable().default(50_000),
    expiresAt: z.iso.datetime({ offset: true }).nullable().default(null)
  })
  .strict();

const TokenPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(128).optional(),
    enabled: z.boolean().optional(),
    scopes: z.array(ApiScopeSchema).min(1).optional(),
    allowedProviders: z.array(z.string().trim().min(1)).max(10).optional(),
    rpmLimit: z.number().int().min(1).nullable().optional(),
    dailyLimit: z.number().int().min(1).nullable().optional(),
    monthlyLimit: z.number().int().min(1).nullable().optional()
  })
  .strict();

function apiTokenAad(tokenId: string): string {
  return `api_token:${tokenId}`;
}

export function createAdminTokenRoutes(container: AppContainer): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", requireAdmin(container));

  app.get("/tokens", async (c) => {
    const rows = await container.db.select().from(apiTokens).orderBy(desc(apiTokens.createdAt));
    return c.json({
      tokens: rows.map((r) => ({
        id: r.id,
        name: r.name,
        tokenPrefix: r.tokenPrefix,
        scopes: r.scopes,
        allowedProviders: r.allowedProviders,
        rpmLimit: r.rpmLimit,
        dailyLimit: r.dailyLimit,
        monthlyLimit: r.monthlyLimit,
        enabled: r.enabled,
        expiresAt: r.expiresAt?.toISOString() ?? null,
        lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
        createdAt: r.createdAt.toISOString()
      }))
    });
  });

  app.post("/tokens", async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = TokenCreateSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(c, 400, "validation_error", "Invalid token payload", parsed.error.issues);
    }
    const { token, prefix, hash } = generateApiToken();
    const id = randomUUID();
    const encryptedToken = container.secretBox.encrypt(token, apiTokenAad(id));
    await container.db.insert(apiTokens).values({
      id,
      name: parsed.data.name,
      tokenHash: hash,
      tokenPrefix: prefix,
      encryptedToken,
      scopes: parsed.data.scopes,
      allowedProviders: parsed.data.allowedProviders,
      rpmLimit: parsed.data.rpmLimit,
      dailyLimit: parsed.data.dailyLimit,
      monthlyLimit: parsed.data.monthlyLimit,
      enabled: true,
      expiresAt: parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null
    });

    return c.json(
      {
        token: {
          id,
          name: parsed.data.name,
          tokenPrefix: prefix,
          plaintextToken: token,
          scopes: parsed.data.scopes,
          allowedProviders: parsed.data.allowedProviders
        }
      },
      201
    );
  });

  app.get("/tokens/:id/secret", async (c) => {
    const id = c.req.param("id");
    const row = await container.db.query.apiTokens.findFirst({
      where: eq(apiTokens.id, id)
    });
    if (!row) {
      return jsonError(c, 404, "not_found", "Token not found");
    }
    let plaintextToken: string;
    try {
      plaintextToken = container.secretBox.decrypt(row.encryptedToken, apiTokenAad(row.id));
    } catch {
      return jsonError(c, 500, "decrypt_failed", "Failed to decrypt token");
    }
    c.header("Cache-Control", "no-store");
    return c.json({ id: row.id, plaintextToken });
  });

  app.patch("/tokens/:id", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => null);
    const parsed = TokenPatchSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(c, 400, "validation_error", "Invalid token update", parsed.error.issues);
    }
    const d = parsed.data;
    const updated = await container.db
      .update(apiTokens)
      .set({
        ...(d.name !== undefined ? { name: d.name } : {}),
        ...(d.enabled !== undefined ? { enabled: d.enabled } : {}),
        ...(d.scopes !== undefined ? { scopes: d.scopes } : {}),
        ...(d.allowedProviders !== undefined ? { allowedProviders: d.allowedProviders } : {}),
        ...(d.rpmLimit !== undefined ? { rpmLimit: d.rpmLimit } : {}),
        ...(d.dailyLimit !== undefined ? { dailyLimit: d.dailyLimit } : {}),
        ...(d.monthlyLimit !== undefined ? { monthlyLimit: d.monthlyLimit } : {})
      })
      .where(eq(apiTokens.id, id))
      .returning({ id: apiTokens.id });

    if (updated.length === 0) return jsonError(c, 404, "not_found", "Token not found");
    return c.json({ ok: true });
  });

  app.delete("/tokens/:id", async (c) => {
    const id = c.req.param("id");
    const deleted = await container.db
      .delete(apiTokens)
      .where(eq(apiTokens.id, id))
      .returning({ id: apiTokens.id });
    if (deleted.length === 0) return jsonError(c, 404, "not_found", "Token not found");
    return c.json({ ok: true });
  });

  return app;
}
