import { secureHeaders } from "hono/secure-headers";
import { requestId } from "hono/request-id";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { Hono, type MiddlewareHandler } from "hono";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Logger } from "pino";

import type { DatabaseHandle } from "@searchhub/database";
import { HttpMcpSessionManager } from "@searchhub/mcp";

import { AdminAuthService, type AdminPrincipal } from "./admin-auth.js";
import { createAdminRoutes } from "./admin-routes.js";
import { ApiTokenAuthService, type ApiTokenPrincipal } from "./api-token-auth.js";
import type { AppConfig } from "./config.js";
import { createPublicRoutes } from "./public-routes.js";
import type { ApplicationServices } from "./services.js";
import { renderPrometheusMetrics } from "./metrics-route.js";

export interface AppDependencies {
  readonly config: AppConfig;
  readonly database: DatabaseHandle;
  readonly logger: Logger;
  readonly services: ApplicationServices;
}

export type AppEnvironment = {
  Variables: {
    requestId: string;
    admin: AdminPrincipal;
    apiToken: ApiTokenPrincipal;
  };
};

export function createApp(dependencies: AppDependencies): Hono<AppEnvironment> {
  const app = new Hono<AppEnvironment>();
  const adminAuth = new AdminAuthService(
    dependencies.database.db,
    dependencies.services.rateLimiter,
    dependencies.config
  );
  const apiTokenAuth = new ApiTokenAuthService(
    dependencies.database.db,
    dependencies.services.rateLimiter
  );
  const mcp = new HttpMcpSessionManager(dependencies.services.searchApplication, {
    allowedOrigins: dependencies.config.trustedOrigins,
    allowedHosts: [new URL(dependencies.config.PUBLIC_ORIGIN).host],
    maxBodyBytes: 1024 * 1024
  });

  app.use("*", requestId());
  app.use("*", secureHeaders());
  const originGuard: MiddlewareHandler<AppEnvironment> = async (context, next) => {
    const origin = context.req.header("origin");
    if (
      origin &&
      origin !== new URL(context.req.url).origin &&
      !dependencies.config.trustedOrigins.includes(origin)
    ) {
      return context.json(
        { error: { code: "origin_forbidden", message: "Origin is not allowed" } },
        403
      );
    }
    await next();
  };
  app.use("/api/*", originGuard);
  app.use(
    "/api/*",
    cors({
      origin: (origin) => (dependencies.config.trustedOrigins.includes(origin) ? origin : ""),
      allowHeaders: ["Authorization", "Content-Type", "X-CSRF-Token"],
      allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
      credentials: true,
      maxAge: 600
    })
  );
  app.use("*", async (context, next) => {
    const startedAt = performance.now();
    await next();
    dependencies.logger.info(
      {
        requestId: context.get("requestId"),
        method: context.req.method,
        path: context.req.path,
        status: context.res.status,
        latencyMs: Math.round(performance.now() - startedAt)
      },
      "request completed"
    );
  });

  app.get("/health/live", (context) => context.json({ status: "ok" }));
  app.get("/metrics", async (context) => {
    if (!dependencies.config.METRICS_ENABLED) return context.text("Not found", 404);
    if (dependencies.config.METRICS_TOKEN) {
      const supplied = context.req.header("authorization")?.replace(/^Bearer\s+/i, "");
      if (supplied !== dependencies.config.METRICS_TOKEN) return context.text("Unauthorized", 401);
    }
    return context.text(await renderPrometheusMetrics(dependencies.database.db), 200, {
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8"
    });
  });
  app.get("/health/ready", async (context) => {
    const checks: Record<string, "ok" | "error"> = {};
    try {
      await dependencies.database.ping();
      checks.database = "ok";
    } catch {
      checks.database = "error";
    }
    const ready = Object.values(checks).every((value) => value === "ok");
    return context.json({ status: ready ? "ready" : "not_ready", checks }, ready ? 200 : 503);
  });

  app.route("/api/v1", createPublicRoutes(dependencies.services, apiTokenAuth));
  app.route("/api/admin/v1", createAdminRoutes(dependencies.services, adminAuth));

  if (dependencies.config.MCP_ENABLED) {
    app.use(dependencies.config.MCP_PATH, originGuard);
    app.all(
      dependencies.config.MCP_PATH,
      bodyLimit({
        maxSize: 1024 * 1024,
        onError: (context) =>
          context.json(
            { error: { code: "payload_too_large", message: "MCP body exceeds 1 MiB" } },
            413
          )
      }),
      apiTokenAuth.requireAnyScope(["search:read", "fetch:read", "providers:read"]),
      async (context) => {
        const token = context.get("apiToken") as ApiTokenPrincipal;
        return mcp.handle(context.req.raw, {
          token: "authenticated",
          clientId: token.id,
          scopes: [...token.scopes],
          extra: { allowedProviders: token.allowedProviders }
        });
      }
    );
  }

  app.use("/*", serveStatic({ root: dependencies.config.WEB_ROOT }));
  app.get("*", serveStatic({ root: dependencies.config.WEB_ROOT, path: "index.html" }));
  app.notFound((context) =>
    context.req.path.startsWith("/api/")
      ? context.json({ error: { code: "not_found", message: "Endpoint not found" } }, 404)
      : context.text("Not found", 404)
  );
  app.onError((error, context) => {
    dependencies.logger.error(
      { err: error, requestId: context.get("requestId") },
      "request failed"
    );
    return context.json(
      { error: { code: "internal_error", message: "Internal server error" } },
      500
    );
  });

  return app;
}
