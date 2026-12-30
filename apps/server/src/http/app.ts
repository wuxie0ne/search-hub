import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import { Hono } from "hono";
import { cors } from "hono/cors";
import type { AppContainer } from "../app/container.js";
import { McpHttpManager } from "../mcp/http.js";
import { createAdminAuthRoutes } from "./admin-auth.js";
import { createAdminLogsAndSettingsRoutes } from "./admin-logs.js";
import { createAdminProxyRoutes } from "./admin-proxies.js";
import { createAdminProviderRoutes } from "./admin-providers.js";
import { createAdminTokenRoutes } from "./admin-tokens.js";
import {
  authenticateApiToken,
  enforceLightweightRateLimit,
  enforceTokenLimits,
  jsonError,
  type AppEnv
} from "./middleware.js";
import { createPublicRoutes } from "./public.js";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon"
};

export function createApp(container: AppContainer) {
  const app = new Hono<AppEnv>();
  const mcpManager = new McpHttpManager(container.searchService, (principal, cost) =>
    enforceTokenLimits(container, principal, cost)
  );

  app.use("*", async (c, next) => {
    const requestId = randomUUID();
    c.set("requestId", requestId);
    c.header("X-Request-Id", c.req.header("x-request-id") || requestId);
    c.header("X-SearchHub-Request-Id", requestId);
    await next();
  });

  app.use(
    "/api/*",
    cors({
      origin: (origin) => (container.config.trustedOrigins.includes(origin) ? origin : ""),
      exposeHeaders: ["X-SearchHub-Request-Id"],
      credentials: true
    })
  );

  app.get("/health/live", (c) => c.json({ status: "ok" }));
  app.get("/health/ready", (c) => {
    try {
      container.sqlite.prepare("SELECT 1").get();
      return c.json({ status: "ready" });
    } catch {
      return c.json({ status: "not_ready" }, 503);
    }
  });
  app.get("/healthz", (c) => c.json({ status: "ok" }));

  app.route("/api/v1", createPublicRoutes(container));
  app.route("/api/admin/v1", createAdminAuthRoutes(container));
  app.route("/api/admin/v1/proxy-pool", createAdminProxyRoutes(container));
  app.route("/api/admin/v1", createAdminProviderRoutes(container));
  app.route("/api/admin/v1", createAdminTokenRoutes(container));
  app.route("/api/admin/v1", createAdminLogsAndSettingsRoutes(container));

  if (container.config.MCP_ENABLED) {
    app.all(container.config.MCP_PATH, async (c) => {
      const principal = await authenticateApiToken(container, c.req.header("authorization"));
      if (!principal) {
        return jsonError(c, 401, "unauthorized", "Invalid or expired bearer token");
      }
      const limitCheck = enforceLightweightRateLimit(container, principal);
      if (!limitCheck.allowed) {
        if (limitCheck.retryAfterSec) c.header("Retry-After", String(limitCheck.retryAfterSec));
        return jsonError(c, 429, limitCheck.code, limitCheck.message);
      }

      const env = c.env as { incoming?: IncomingMessage; outgoing?: ServerResponse };
      if (!env?.incoming || !env?.outgoing) {
        return jsonError(c, 500, "mcp_unavailable", "Node HTTP server context required");
      }
      const parsedBody =
        c.req.method === "POST" ? await c.req.json().catch(() => undefined) : undefined;
      await mcpManager.handle(env.incoming, env.outgoing, principal, parsedBody);
      return RESPONSE_ALREADY_SENT;
    });
  }

  // Static SPA serving
  const webRoot = resolve(container.config.WEB_ROOT);
  app.get("*", (c) => {
    if (c.req.path.startsWith("/api/") || c.req.path === container.config.MCP_PATH) {
      return jsonError(c, 404, "not_found", "Route not found");
    }
    const indexFile = join(webRoot, "index.html");
    if (!existsSync(indexFile)) {
      return c.text("SearchHub API is running. Build apps/web for the operations console.", 200);
    }
    const rel = c.req.path === "/" ? "index.html" : c.req.path.replace(/^\/+/, "");
    const target = resolve(webRoot, rel);
    const filePath =
      target.startsWith(webRoot) && existsSync(target) && statSync(target).isFile()
        ? target
        : indexFile;
    const content = readFileSync(filePath);
    const mime = MIME_TYPES[extname(filePath)] ?? "application/octet-stream";
    return c.body(content, 200, { "Content-Type": mime });
  });

  return { app, mcpManager };
}
