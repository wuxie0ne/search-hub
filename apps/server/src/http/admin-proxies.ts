import { z } from "zod";
import { Hono } from "hono";
import type { AppContainer } from "../app/container.js";
import {
  publicInterval,
  readPublicInterval,
  readSubscription,
  subscriptionSchema,
  writeSubscription
} from "../proxy/settings.js";
import { jsonError, requireAdmin, type AppEnv } from "./middleware.js";

const publicOptions = z
  .object({ mode: z.literal("public"), intervalSeconds: publicInterval.optional() })
  .strict();
const intervalOnly = z.object({ intervalSeconds: publicInterval }).strict();

export function createAdminProxyRoutes(container: AppContainer): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { proxyPool, db, secretBox } = container;
  const managedByEnv =
    Boolean(container.config.SEARCHHUB_PROXY_FEED) ||
    container.config.SEARCHHUB_PROXY_PUBLIC === false;
  app.use("*", requireAdmin(container));

  app.get("/", (c) => {
    const provider = c.req.query("provider") ?? "duckduckgo";
    if (container.registry.get(provider)?.metadata.credentialMode !== "optional")
      return jsonError(c, 400, "validation_error", "Expected an anonymous-capable provider");
    c.header("Cache-Control", "no-store");
    return c.json({ ...proxyPool.snapshot(provider), managedByEnv });
  });

  app.post("/refresh", async (c) => {
    if (!proxyPool.enabled) return jsonError(c, 409, "proxy_disabled", "Proxy feed is disabled");
    c.header("Cache-Control", "no-store");
    if (proxyPool.mode === "public") {
      void proxyPool.refresh();
      return c.json({ ok: true, refreshing: true }, 202);
    }
    await proxyPool.refresh();
    return c.json({ ok: !proxyPool.refreshFailed });
  });

  app.put("/", async (c) => {
    if (managedByEnv)
      return jsonError(c, 409, "managed_by_env", "Proxy feed is managed by the environment");
    const body = await c.req.json().catch(() => null);
    const options = publicOptions.safeParse(body);
    const update = proxyPool.mode === "public" ? intervalOnly.safeParse(body) : undefined;
    if (options.success || update?.success) {
      const intervalSeconds =
        options.data?.intervalSeconds ?? update?.data?.intervalSeconds ?? readPublicInterval(db);
      writeSubscription(db, secretBox, "public", intervalSeconds);
      proxyPool.configure("public", intervalSeconds * 1000);
      return c.json({ ok: true, intervalSeconds });
    }
    if (
      body?.mode === "public" ||
      (proxyPool.mode === "public" && body?.intervalSeconds !== undefined && !body?.feed)
    )
      return jsonError(
        c,
        400,
        "validation_error",
        "公开采集间隔须为 5 分钟到 24 小时之间的整分钟数"
      );
    const result = subscriptionSchema.safeParse(body);
    if (!result.success)
      return jsonError(c, 400, "validation_error", "请填写有效的公网 HTTPS 订阅地址和采集间隔");
    const { intervalSeconds } = result.data;
    const feed = result.data.feed ?? readSubscription(db, secretBox).feed;
    if (!feed || feed === "public")
      return jsonError(c, 400, "validation_error", "请填写代理订阅地址");
    writeSubscription(db, secretBox, feed, intervalSeconds);
    proxyPool.configure(feed, intervalSeconds * 1000);
    return c.json({ ok: true });
  });

  app.delete("/", (c) => {
    if (managedByEnv)
      return jsonError(c, 409, "managed_by_env", "Proxy feed is managed by the environment");
    const intervalSeconds = readPublicInterval(db);
    writeSubscription(db, secretBox, undefined, intervalSeconds);
    proxyPool.configure(undefined, intervalSeconds * 1000);
    return c.json({ ok: true });
  });
  return app;
}
