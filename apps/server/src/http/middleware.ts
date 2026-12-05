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

export type TokenLimitResult =
  | { allowed: true }
  | { allowed: false; code: string; message: string; retryAfterSec?: number };

export function enforceTokenLimits(
  container: AppContainer,
  principal: TokenPrincipal,
  cost = 1
): TokenLimitResult {
  const now = Date.now();
  const safeCost = Math.max(1, cost);
  const checks: Array<{
    ns: string;
    limit: number;
    windowMs: number;
    code: string;
    message: string;
    withRetryAfter?: boolean;
  }> = [];

  if (principal.rpmLimit) {
    checks.push({
      ns: "token-rpm",
      limit: principal.rpmLimit,
      windowMs: 60_000,
      code: "rate_limited",
      message: "Token RPM limit exceeded",
      withRetryAfter: true
    });
  }
  if (principal.dailyLimit) {
    checks.push({
      ns: "token-daily",
      limit: principal.dailyLimit,
      windowMs: 86_400_000,
      code: "daily_limit",
      message: "Token daily limit exceeded"
    });
  }
  if (principal.monthlyLimit) {
    checks.push({
      ns: "token-monthly",
      limit: principal.monthlyLimit,
      windowMs: 30 * 86_400_000,
      code: "monthly_limit",
      message: "Token monthly limit exceeded"
    });
  }

  for (const item of checks) {
    const res = container.rateLimiter.canConsume(
      item.ns,
      principal.id,
      item.limit,
      item.windowMs,
      now,
      safeCost
    );
    if (!res.allowed) {
      return {
        allowed: false,
        code: item.code,
        message: item.message,
        ...(item.withRetryAfter
          ? { retryAfterSec: Math.max(1, Math.ceil((res.resetAt - now) / 1_000)) }
          : {})
      };
    }
  }

  for (const item of checks) {
    container.rateLimiter.consume(item.ns, principal.id, item.limit, item.windowMs, now, safeCost);
  }
  return { allowed: true };
}

export function enforceLightweightRateLimit(
  container: AppContainer,
  principal: TokenPrincipal
): TokenLimitResult {
  const now = Date.now();
  const limit = Math.max((principal.rpmLimit ?? 120) * 3, 120);
  const res = container.rateLimiter.consume("token-meta-rpm", principal.id, limit, 60_000, now, 1);
  if (!res.allowed) {
    return {
      allowed: false,
      code: "rate_limited",
      message: "Token metadata rate limit exceeded",
      retryAfterSec: Math.max(1, Math.ceil((res.resetAt - now) / 1_000))
    };
  }
  return { allowed: true };
}

export function requireTokenScope(
  container: AppContainer,
  scope: ApiScope,
  options?: { skipQuota?: boolean }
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
    const limitCheck = options?.skipQuota
      ? enforceLightweightRateLimit(container, principal)
      : enforceTokenLimits(container, principal, 1);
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
