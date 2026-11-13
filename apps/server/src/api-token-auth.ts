import { eq } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";

import { hashToken, readBearerToken, type ApiScope } from "@searchhub/auth";
import { apiTokens, type Database } from "@searchhub/database";
import { RedisRateLimiter } from "@searchhub/redis";
import type { Redis } from "ioredis";

import type { AppEnvironment } from "./app.js";

export interface ApiTokenPrincipal {
  readonly id: string;
  readonly scopes: readonly ApiScope[];
  readonly allowedProviders: readonly string[];
}

export class ApiTokenAuthService {
  readonly #database: Database;
  readonly #rateLimiter: RedisRateLimiter;
  constructor(database: Database, redis: Redis) {
    this.#database = database;
    this.#rateLimiter = new RedisRateLimiter(redis);
  }

  requireScope(scope: ApiScope): MiddlewareHandler<AppEnvironment> {
    return this.requireAnyScope([scope]);
  }

  requireAnyScope(scopes: readonly ApiScope[]): MiddlewareHandler<AppEnvironment> {
    return async (context, next) => {
      const principal = await this.authenticate(context);
      if (!principal)
        return context.json(
          { error: { code: "unauthorized", message: "Invalid or expired bearer token" } },
          401
        );
      if (!principal.scopes.some((candidate) => scopes.includes(candidate)))
        return context.json(
          {
            error: {
              code: "forbidden",
              message: `Token lacks one of required scopes: ${scopes.join(", ")}`
            }
          },
          403
        );
      if (principal.rpmLimit) {
        const result = await this.#rateLimiter.consume(
          "api-token-minute",
          principal.id,
          principal.rpmLimit,
          60_000
        );
        if (!result.allowed)
          return context.json(
            { error: { code: "rate_limited", message: "Token request limit exceeded" } },
            429,
            { "Retry-After": String(Math.ceil((result.resetAt - Date.now()) / 1_000)) }
          );
      }
      if (principal.dailyLimit) {
        const result = await this.#rateLimiter.consume(
          "api-token-day",
          principal.id,
          principal.dailyLimit,
          86_400_000
        );
        if (!result.allowed)
          return context.json(
            { error: { code: "daily_limit", message: "Token daily limit exceeded" } },
            429
          );
      }
      if (principal.monthlyLimit) {
        const result = await this.#rateLimiter.consume(
          "api-token-month",
          principal.id,
          principal.monthlyLimit,
          31_536_000_000
        );
        if (!result.allowed)
          return context.json(
            { error: { code: "monthly_limit", message: "Token monthly limit exceeded" } },
            429
          );
      }
      context.set("apiToken", principal);
      await next();
    };
  }

  async authenticate(
    context: Context<AppEnvironment>
  ): Promise<
    (ApiTokenPrincipal & { rpmLimit?: number; dailyLimit?: number; monthlyLimit?: number }) | null
  > {
    const token = readBearerToken(context.req.header("authorization"));
    if (!token) return null;
    const row = await this.#database.query.apiTokens.findFirst({
      where: eq(apiTokens.tokenHash, hashToken(token))
    });
    if (!row || !row.enabled || (row.expiresAt && row.expiresAt <= new Date())) return null;
    await this.#database
      .update(apiTokens)
      .set({ lastUsedAt: new Date() })
      .where(eq(apiTokens.id, row.id));
    return {
      id: row.id,
      scopes: row.scopes as ApiScope[],
      allowedProviders: row.allowedProviders,
      ...(row.rpmLimit === null ? {} : { rpmLimit: row.rpmLimit }),
      ...(row.dailyLimit === null ? {} : { dailyLimit: row.dailyLimit }),
      ...(row.monthlyLimit === null ? {} : { monthlyLimit: row.monthlyLimit })
    };
  }
}
