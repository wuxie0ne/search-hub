import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import type { AppContainer } from "../app/container.js";
import { adminSessions, adminUsers } from "../db/index.js";
import { generateSessionToken, verifyPassword } from "../security/crypto.js";
import { ADMIN_COOKIE_NAME, jsonError, requireAdmin, type AppEnv } from "./middleware.js";

const LoginSchema = z.object({
  username: z.string().trim().min(1).max(128),
  password: z.string().min(1).max(256)
});

export function createAdminAuthRoutes(container: AppContainer): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.post("/login", async (c) => {
    const ip = c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "local";
    const rl = container.rateLimiter.consume("admin-login", ip, 10, 15 * 60_000);
    if (!rl.allowed) {
      return jsonError(c, 429, "rate_limited", "Too many login attempts, please wait");
    }

    const body = await c.req.json().catch(() => null);
    const parsed = LoginSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(c, 400, "validation_error", "Username and password are required");
    }

    const user = await container.db.query.adminUsers.findFirst({
      where: eq(adminUsers.username, parsed.data.username.toLowerCase())
    });
    if (!user || !(await verifyPassword(user.passwordHash, parsed.data.password))) {
      return jsonError(c, 401, "invalid_credentials", "Invalid username or password");
    }

    const { token, hash } = generateSessionToken();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1_000);
    await container.db.insert(adminSessions).values({
      id: randomUUID(),
      userId: user.id,
      tokenHash: hash,
      expiresAt
    });

    setCookie(c, ADMIN_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      secure: container.config.PUBLIC_ORIGIN.startsWith("https://"),
      maxAge: 7 * 24 * 60 * 60
    });

    return c.json({ user: { id: user.id, username: user.username } });
  });

  app.post("/logout", requireAdmin(container), async (c) => {
    const admin = c.get("adminUser")!;
    await container.db.delete(adminSessions).where(eq(adminSessions.id, admin.sessionId));
    deleteCookie(c, ADMIN_COOKIE_NAME, { path: "/" });
    return c.json({ ok: true });
  });

  app.get("/me", requireAdmin(container), (c) => {
    const admin = c.get("adminUser")!;
    return c.json({ user: { id: admin.id, username: admin.username } });
  });

  return app;
}
