import { eq } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { AppContainer } from "../app/container.js";
import type { ApiScope } from "../core/types.js";
import { adminSessions, adminUsers, apiTokens } from "../db/index.js";
import { hashToken, readBearerToken } from "../security/crypto.js";

export const ADMIN_COOKIE_NAME = "searchhub_session";

export interface TokenPrincipal {
  readonly id: string;
  readonly scopes: readonly ApiScope[];
  readonly allowedProviders: readonly string[];
  readonly rpmLimit: number | null;
  readonly dailyLimit: number | null;
  readonly monthlyLimit: number | null;
}

export interface AdminPrincipal {
  readonly id: string;
  readonly username: string;
  readonly sessionId: string;
}

export type AppEnv = {
  Variables: {
    requestId: string;
    apiToken?: TokenPrincipal;
    adminUser?: AdminPrincipal;
  };
};

export async function authenticateApiToken(
  container: AppContainer,
  authHeader: string | undefined
): Promise<TokenPrincipal | null> {
  const raw = readBearerToken(authHeader);
  if (!raw) return null;
  const row = await container.db.query.apiTokens.findFirst({
    where: eq(apiTokens.tokenHash, hashToken(raw))
  });
  if (!row || !row.enabled) return null;
  if (row.expiresAt && row.expiresAt <= new Date()) return null;

  await container.db
    .update(apiTokens)
    .set({ lastUsedAt: new Date() })
    .where(eq(apiTokens.id, row.id));

  return {
    id: row.id,
    scopes: row.scopes as ApiScope[],
    allowedProviders: row.allowedProviders,
    rpmLimit: row.rpmLimit,
    dailyLimit: row.dailyLimit,
    monthlyLimit: row.monthlyLimit
  };
}

export function enforceTokenLimits(
  container: AppContainer,
  principal: TokenPrincipal
): { allowed: true } | { allowed: false; code: string; message: string; retryAfterSec?: number } {
  if (principal.rpmLimit) {
    const res = container.rateLimiter.consume("token-rpm", principal.id, principal.rpmLimit, 60_000);
    if (!res.allowed) {
      return {
        allowed: false,
        code: "rate_limited",
        message: "Token RPM limit exceeded",
        retryAfterSec: Math.max(1, Math.ceil((res.resetAt - Date.now()) / 1_000))
      };
    }
  }
  if (principal.dailyLimit) {
    const res = container.rateLimiter.consume(
      "token-daily",
      principal.id,
      principal.dailyLimit,
      86_400_000
    );
    if (!res.allowed) {
      return { allowed: false, code: "daily_limit", message: "Token daily limit exceeded" };
    }
  }
  if (principal.monthlyLimit) {
    const res = container.rateLimiter.consume(
      "token-monthly",
      principal.id,
      principal.monthlyLimit,
      30 * 86_400_000
    );
    if (!res.allowed) {
      return { allowed: false, code: "monthly_limit", message: "Token monthly limit exceeded" };
    }
  }
  return { allowed: true };
}

export function requireTokenScope(
  container: AppContainer,
  scope: ApiScope
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const principal = await authenticateApiToken(container, c.req.header("authorization"));
    if (!principal) {
      return c.json({ error: { code: "unauthorized", message: "Invalid or expired token" } }, 401);
    }
    if (!principal.scopes.includes(scope)) {
      return c.json(
        { error: { code: "forbidden", message: `Token lacks ${scope} scope` } },
        403
      );
    }
    const limitCheck = enforceTokenLimits(container, principal);
    if (!limitCheck.allowed) {
      if (limitCheck.retryAfterSec) c.header("Retry-After", String(limitCheck.retryAfterSec));
      return c.json({ error: { code: limitCheck.code, message: limitCheck.message } }, 429);
    }
    c.set("apiToken", principal);
    await next();
  };
}

export function requireAdmin(container: AppContainer): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const token = getCookie(c, ADMIN_COOKIE_NAME);
    if (!token) {
      return c.json({ error: { code: "unauthorized", message: "Authentication required" } }, 401);
    }
    const session = await container.db.query.adminSessions.findFirst({
      where: eq(adminSessions.tokenHash, hashToken(token))
    });
    if (!session || session.expiresAt <= new Date()) {
      return c.json({ error: { code: "unauthorized", message: "Session expired" } }, 401);
    }
    const user = await container.db.query.adminUsers.findFirst({
      where: eq(adminUsers.id, session.userId)
    });
    if (!user) {
      return c.json({ error: { code: "unauthorized", message: "User not found" } }, 401);
    }
    c.set("adminUser", { id: user.id, username: user.username, sessionId: session.id });
    await next();
  };
}

export function jsonError(c: Context, status: number, code: string, message: string, details?: unknown) {
  return c.json({ error: { code, message, ...(details !== undefined ? { details } : {}) } }, status as any);
}
