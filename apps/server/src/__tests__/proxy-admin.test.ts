import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createContainer, type AppContainer } from "../app/container.js";
import { loadConfig } from "../config.js";
import { createApp } from "../http/app.js";
import { createLogger } from "../logger.js";
import { DuckDuckGoAdapter } from "../providers/adapters/duckduckgo.js";
import { SearchRequestSchema } from "../core/types.js";
import { collectFeed } from "../proxy/feed.js";

vi.mock("../proxy/admission.js", async (load) => {
  const original = await load<typeof import("../proxy/admission.js")>();
  return { ...original, checkPublicProxy: vi.fn(async () => true) };
});

vi.mock("../proxy/feed.js", async (load) => {
  const original = await load<typeof import("../proxy/feed.js")>();
  return { ...original, collectFeed: vi.fn(async () => "8.8.8.8:3128") };
});

it("stores the encrypted subscription across restart, respects env precedence and supports removal", async () => {
  const root = mkdtempSync(join(tmpdir(), "searchhub-proxy-"));
  const env = {
    DATABASE_PATH: join(root, "db.sqlite"),
    ENCRYPTION_KEY: Buffer.alloc(32, 4).toString("base64"),
    SESSION_SECRET: "a".repeat(32),
    ADMIN_USERNAME: "admin",
    ADMIN_PASSWORD: "StrongPassword123!"
  };
  const logger = createLogger("silent");
  let container: AppContainer | undefined;
  const feed = "https://feed.example.com/list?token=subscription-secret";
  const path = "/api/admin/v1/proxy-pool";
  try {
    container = await createContainer(loadConfig(env), logger);
    let { app } = createApp(container);
    const login = await app.request("/api/admin/v1/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: env.ADMIN_PASSWORD })
    });
    const headers = {
      Cookie: login.headers.get("set-cookie")!.split(";")[0]!,
      "Content-Type": "application/json"
    };
    const send = (method: string, body?: unknown) =>
      app.request(path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    await container.proxyPool.refresh();
    expect(await (await send("GET")).json()).toMatchObject({
      mode: "public",
      enabled: true,
      intervalSeconds: 43200,
      checked: 1,
      passed: 1
    });
    vi.mocked(collectFeed).mockClear();
    const previous = container.proxyPool.snapshot("duckduckgo");
    for (const invalid of [0, 60, 299, 301, 86460, 43200.5, "600", null]) {
      expect((await send("PUT", { mode: "public", intervalSeconds: invalid })).status).toBe(400);
    }
    expect((await send("PUT", { mode: "public", feed, intervalSeconds: 3600 })).status).toBe(400);
    expect((await send("PUT", { mode: "public", intervalSeconds: 86400 })).status).toBe(200);
    expect(await (await send("GET")).json()).toMatchObject({
      intervalSeconds: 86400,
      lastAttemptAt: previous.lastAttemptAt,
      nextRefreshAt: previous.lastAttemptAt! + 86400000,
      nodes: previous.nodes
    });
    expect((await send("PUT", { intervalSeconds: 5400 })).status).toBe(200);
    container.proxyPool.stop();
    container.sqlite.close();
    container = await createContainer(loadConfig(env), logger);
    app = createApp(container).app;
    expect(await (await send("GET")).json()).toMatchObject({
      mode: "public",
      intervalSeconds: 5400,
      nextRefreshAt: previous.lastAttemptAt! + 5400000,
      nodes: previous.nodes,
      sources: previous.sources
    });
    expect((await send("PUT", { feed: "https://127.0.0.1", intervalSeconds: 60 })).status).toBe(
      400
    );
    expect((await send("PUT", { feed, intervalSeconds: 10 })).status).toBe(400);
    expect(collectFeed).not.toHaveBeenCalled();
    expect((await send("PUT", { feed, intervalSeconds: 60 })).status).toBe(200);
    await container.proxyPool.refresh();
    const stored = container.sqlite
      .prepare("SELECT value_json FROM settings WHERE key='proxySubscription'")
      .get();
    expect(JSON.stringify(stored)).not.toContain("subscription-secret");
    const diagnostics = await (await send("GET")).json();
    expect(JSON.stringify(diagnostics)).not.toContain("subscription-secret");
    expect(diagnostics).toMatchObject({
      managedByEnv: false,
      enabled: true,
      intervalSeconds: 60,
      nodes: [{ id: "8.8.8.8:3128" }]
    });
    const ddg = new DuckDuckGoAdapter(async () => ({ status: 429, text: "", retryAfterMs: 90000 }));
    await expect(
      container.proxyPool.search(ddg, SearchRequestSchema.parse({ query: "test" }), {
        timeoutMs: 1000,
        requestId: "1",
        signal: AbortSignal.timeout(1000)
      })
    ).rejects.toThrow();
    expect(await container.searchService.status(["duckduckgo"])).toMatchObject([
      { usable: false, reason: "anonymous_cooldown" }
    ]);
    expect((await send("PUT", { intervalSeconds: 120 })).status).toBe(200);
    container.proxyPool.stop();
    container.sqlite.close();
    const pinned = "https://feed.example.org/pinned";
    container = await createContainer(loadConfig({ ...env, SEARCHHUB_PROXY_FEED: pinned }), logger);
    app = createApp(container).app;
    expect(collectFeed).toHaveBeenLastCalledWith(pinned, expect.any(AbortSignal));
    expect((await send("DELETE")).status).toBe(409);
    expect((await send("PUT", { feed, intervalSeconds: 500 })).status).toBe(409);
    container.proxyPool.stop();
    container.sqlite.close();
    container = await createContainer(loadConfig(env), logger);
    app = createApp(container).app;
    expect(collectFeed).toHaveBeenLastCalledWith(feed, expect.any(AbortSignal));
    expect(await (await send("GET")).json()).toMatchObject({ enabled: true, intervalSeconds: 120 });
    expect((await send("DELETE")).status).toBe(200);
    expect(await (await send("GET")).json()).toMatchObject({ enabled: false, nodes: [] });
    expect(
      container.sqlite.prepare("SELECT * FROM settings WHERE key='proxySubscription'").get()
    ).toBeUndefined();
    container.proxyPool.stop();
    container.sqlite.close();
    container = await createContainer(loadConfig(env), logger);
    app = createApp(container).app;
    expect(await (await send("GET")).json()).toMatchObject({ enabled: false, mode: "off" });
    expect((await send("PUT", { mode: "public" })).status).toBe(200);
    await container.proxyPool.refresh();
    expect(await (await send("GET")).json()).toMatchObject({
      enabled: true,
      mode: "public",
      intervalSeconds: 5400,
      passed: 1
    });
    expect((await app.request(path + "/refresh", { method: "POST", headers })).status).toBe(202);
    await container.proxyPool.refresh();
    container.proxyPool.stop();
    container.sqlite.close();
    vi.mocked(collectFeed).mockClear();
    container = await createContainer(
      loadConfig({ ...env, SEARCHHUB_PROXY_PUBLIC: "false" }),
      logger
    );
    app = createApp(container).app;
    expect((await app.request(path)).status).toBe(401);
    expect(await (await send("GET")).json()).toMatchObject({
      enabled: false,
      managedByEnv: true,
      mode: "off",
      nodes: []
    });
    expect((await send("PUT", { mode: "public" })).status).toBe(409);
    expect((await app.request(path + "/refresh", { method: "POST", headers })).status).toBe(409);
    expect(collectFeed).not.toHaveBeenCalled();
  } finally {
    container?.proxyPool.stop();
    if (container?.sqlite.open) container.sqlite.close();
    rmSync(root, { force: true, recursive: true });
  }
});
