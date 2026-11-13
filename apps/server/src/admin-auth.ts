import { and, eq, gt } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

import {
  generateOpaqueToken,
  hashPassword,
  hashToken,
  secretsEqual,
  verifyPassword
} from "@searchhub/auth";
import { adminSessions, adminUsers, type Database } from "@searchhub/database";
import { RedisRateLimiter } from "@searchhub/redis";
import type { Redis } from "ioredis";

import type { AppEnvironment } from "./app.js";
import type { AppConfig } from "./config.js";
import { writeAudit } from "./repositories.js";

export interface AdminPrincipal {
  readonly userId: string;
  readonly username: string;
  readonly sessionId: string;
  readonly csrfHash: string;
}

const SESSION_COOKIE = "sh_session";
const CSRF_COOKIE = "sh_csrf";
const SESSION_MS = 12 * 60 * 60 * 1_000;

export class AdminAuthService {
  readonly #database: Database;
  readonly #config: AppConfig;
  readonly #rateLimiter: RedisRateLimiter;
  constructor(database: Database, redis: Redis, config: AppConfig) {
    this.#database = database;
    this.#config = config;
    this.#rateLimiter = new RedisRateLimiter(redis);
  }

  async login(context: Context<AppEnvironment>): Promise<Response> {
    const body = (await context.req.json().catch(() => null)) as {
      username?: unknown;
      password?: unknown;
    } | null;
    if (!body || typeof body.username !== "string" || typeof body.password !== "string") {
      return context.json(
        { error: { code: "invalid_request", message: "Username and password are required" } },
        400
      );
    }
    const ip = context.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
    const limit = await this.#rateLimiter.consume("admin-login", ip, 10, 60_000);
    if (!limit.allowed)
      return context.json(
        { error: { code: "rate_limited", message: "Too many login attempts" } },
        429,
        { "Retry-After": String(Math.ceil((limit.resetAt - Date.now()) / 1_000)) }
      );
    const user = await this.#database.query.adminUsers.findFirst({
      where: eq(adminUsers.username, body.username.trim().toLowerCase())
    });
    if (!user || !user.enabled || (user.lockedUntil && user.lockedUntil > new Date())) {
      return context.json(
        { error: { code: "invalid_credentials", message: "Invalid credentials" } },
        401
      );
    }
    const valid = await verifyPassword(user.passwordHash, body.password);
    if (!valid) {
      const failedAttempts = user.failedAttempts + 1;
      await this.#database
        .update(adminUsers)
        .set({
          failedAttempts,
          ...(failedAttempts >= 5 ? { lockedUntil: new Date(Date.now() + 15 * 60_000) } : {})
        })
        .where(eq(adminUsers.id, user.id));
      await writeAudit(this.#database, {
        action: "admin.login.failed",
        resourceType: "admin_user",
        resourceId: user.id,
        ipAddress: ip
      });
      return context.json(
        { error: { code: "invalid_credentials", message: "Invalid credentials" } },
        401
      );
    }
    const sessionToken = generateOpaqueToken();
    const csrfToken = generateOpaqueToken();
    const expiresAt = new Date(Date.now() + SESSION_MS);
    const [session] = await this.#database
      .insert(adminSessions)
      .values({
        userId: user.id,
        tokenHash: sessionToken.hash,
        csrfHash: csrfToken.hash,
        ipAddress: ip,
        userAgent: context.req.header("user-agent") ?? null,
        expiresAt
      })
      .returning({ id: adminSessions.id });
    await this.#database
      .update(adminUsers)
      .set({ failedAttempts: 0, lockedUntil: null, lastLoginAt: new Date() })
      .where(eq(adminUsers.id, user.id));
    await writeAudit(this.#database, {
      action: "admin.login.succeeded",
      resourceType: "admin_user",
      resourceId: user.id,
      ipAddress: ip
    });
    setCookie(context, SESSION_COOKIE, sessionToken.token, {
      httpOnly: true,
      sameSite: "Strict",
      secure: this.#config.APP_ENV === "production",
      path: "/",
      maxAge: SESSION_MS / 1_000
    });
    setCookie(context, CSRF_COOKIE, csrfToken.token, {
      httpOnly: false,
      sameSite: "Strict",
      secure: this.#config.APP_ENV === "production",
      path: "/",
      maxAge: SESSION_MS / 1_000
    });
    return context.json({
      user: { id: user.id, username: user.username },
      csrf_token: csrfToken.token,
      expires_at: expiresAt.toISOString()
    });
  }

  async logout(context: Context<AppEnvironment>): Promise<Response> {
    const principal = await this.authenticate(context);
    if (!principal)
      return context.json(
        { error: { code: "unauthorized", message: "Authentication required" } },
        401
      );
    await this.#database.delete(adminSessions).where(eq(adminSessions.id, principal.sessionId));
    deleteCookie(context, SESSION_COOKIE, { path: "/" });
    deleteCookie(context, CSRF_COOKIE, { path: "/" });
    return context.json({ ok: true });
  }

  async current(context: Context<AppEnvironment>): Promise<Response> {
    const principal = await this.authenticate(context);
    if (!principal)
      return context.json(
        { error: { code: "unauthorized", message: "Authentication required" } },
        401
      );
    return context.json({ user: { id: principal.userId, username: principal.username } });
  }

  middleware: MiddlewareHandler<AppEnvironment> = async (context, next) => {
    const principal = await this.authenticate(context);
    if (!principal)
      return context.json(
        { error: { code: "unauthorized", message: "Authentication required" } },
        401
      );
    if (!["GET", "HEAD", "OPTIONS"].includes(context.req.method)) {
      const csrf = context.req.header("x-csrf-token");
      if (!csrf || !secretsEqual(hashToken(csrf), principal.csrfHash)) {
        return context.json(
          { error: { code: "csrf_failed", message: "CSRF validation failed" } },
          403
        );
      }
    }
    context.set("admin", principal);
    await next();
  };

  async authenticate(context: Context<AppEnvironment>): Promise<AdminPrincipal | null> {
    const token = getCookie(context, SESSION_COOKIE);
    if (!token) return null;
    const rows = await this.#database
      .select({ session: adminSessions, user: adminUsers })
      .from(adminSessions)
      .innerJoin(adminUsers, eq(adminSessions.userId, adminUsers.id))
      .where(
        and(
          eq(adminSessions.tokenHash, hashToken(token)),
          gt(adminSessions.expiresAt, new Date()),
          eq(adminUsers.enabled, true)
        )
      )
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    await this.#database
      .update(adminSessions)
      .set({ lastSeenAt: new Date() })
      .where(eq(adminSessions.id, row.session.id));
    return {
      userId: row.user.id,
      username: row.user.username,
      sessionId: row.session.id,
      csrfHash: row.session.csrfHash
    };
  }
}
