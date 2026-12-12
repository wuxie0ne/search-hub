import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createContainer, type AppContainer } from "../app/container.js";
import type { AppConfig } from "../config.js";
import { searchLogs } from "../db/index.js";
import { createApp } from "../http/app.js";
import { createLogger } from "../logger.js";

const config: AppConfig = {
  APP_ENV: "test",
  HTTP_HOST: "127.0.0.1",
  HTTP_PORT: 0,
  PUBLIC_ORIGIN: "http://localhost:8080",
  DATABASE_PATH: ":memory:",
  ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  SESSION_SECRET: "b".repeat(32),
  ADMIN_USERNAME: "admin",
  ADMIN_PASSWORD: "StrongPassword123!",
  MCP_ENABLED: true,
  MCP_PATH: "/mcp",
  TRUSTED_ORIGINS: "http://localhost:8080",
  trustedOrigins: ["http://localhost:8080"],
  SEARCH_TIMEOUT_MS: 10_000,
  PROVIDER_TIMEOUT_MS: 5_000,
  SEARCH_CACHE_ENABLED: true,
  SEARCH_LOG_QUERY_TEXT: true,
  SEARCH_LOG_RETENTION_DAYS: 7,
  LOG_LEVEL: "silent",
  WEB_ROOT: "/nonexistent"
};

interface OverviewStats {
  totalRequests: number;
  successRate: number;
  emptyRate: number;
  partialRate: number;
  fallbackRate: number;
  cacheHitRate: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  avgUpstreamAttempts: number;
}

describe("admin overview 24h stats", () => {
  let container: AppContainer;
  let app: ReturnType<typeof createApp>["app"];
  let cookie: string;

  beforeAll(async () => {
    container = await createContainer(config, createLogger("silent"));
    ({ app } = createApp(container));
    const login = await app.request("/api/admin/v1/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "StrongPassword123!" })
    });
    expect(login.status).toBe(200);
    cookie = login.headers.get("set-cookie")?.split(";")[0]!;
  });

  afterAll(() => {
    container.sqlite.close();
  });

  const getOverview = async () => {
    const res = await app.request("/api/admin/v1/overview", { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    return (await res.json()) as { stats24h: OverviewStats };
  };

  it("requires an admin session", async () => {
    const res = await app.request("/api/admin/v1/overview");
    expect(res.status).toBe(401);
  });

  it("returns zeroed operational stats before any traffic", async () => {
    const { stats24h } = await getOverview();
    expect(stats24h).toEqual({
      totalRequests: 0,
      successRate: 1,
      emptyRate: 0,
      partialRate: 0,
      fallbackRate: 0,
      cacheHitRate: 0,
      avgLatencyMs: 0,
      p50LatencyMs: 0,
      p95LatencyMs: 0,
      avgUpstreamAttempts: 0
    });
  });

  it("computes empty/partial/fallback rates, percentiles and cache-aware attempts", async () => {
    const now = Date.now();
    const base = {
      strategy: "auto",
      intent: "web",
      providersUsed: [] as string[]
    };
    await container.db.insert(searchLogs).values([
      {
        ...base,
        requestId: "r1",
        status: "success",
        providersUsed: ["tavily"],
        resultCount: 5,
        cacheHit: false,
        latencyMs: 100,
        attemptsJson: [{ provider: "tavily", status: "success" }]
      },
      {
        ...base,
        requestId: "r2",
        status: "partial",
        providersUsed: ["tavily"],
        resultCount: 3,
        cacheHit: false,
        latencyMs: 300,
        attemptsJson: [
          { provider: "brave", status: "failure" },
          { provider: "tavily", status: "success" }
        ]
      },
      {
        ...base,
        requestId: "r3",
        status: "empty",
        resultCount: 0,
        cacheHit: false,
        latencyMs: 500,
        attemptsJson: [{ provider: "tavily", status: "empty" }]
      },
      {
        ...base,
        requestId: "r4",
        status: "success",
        providersUsed: ["exa"],
        resultCount: 2,
        cacheHit: true,
        latencyMs: 20,
        // Cached attempts are replayed; they must not inflate routing metrics.
        attemptsJson: [
          { provider: "brave", status: "failure" },
          { provider: "exa", status: "success" }
        ]
      },
      {
        ...base,
        requestId: "r5",
        status: "error",
        resultCount: 0,
        cacheHit: false,
        latencyMs: 1_000,
        errorCode: "all_providers_failed",
        attemptsJson: [
          { provider: "brave", status: "skipped" },
          { provider: "tavily", status: "failure" }
        ]
      },
      {
        ...base,
        requestId: "stale",
        status: "error",
        resultCount: 0,
        cacheHit: false,
        latencyMs: 99_999,
        createdAt: new Date(now - 48 * 60 * 60 * 1_000),
        attemptsJson: [{ provider: "tavily", status: "failure" }]
      }
    ]);

    const { stats24h } = await getOverview();
    expect(stats24h).toEqual({
      totalRequests: 5,
      // success + partial divided by all requests, matching the existing contract
      successRate: 0.6,
      emptyRate: 0.2,
      partialRate: 0.2,
      // 1 of 4 cache misses recovered through a fallback (r2)
      fallbackRate: 0.25,
      cacheHitRate: 0.2,
      avgLatencyMs: 384,
      // sorted latencies: 20, 100, 300, 500, 1000
      p50LatencyMs: 300,
      p95LatencyMs: 1_000,
      // cache misses only: 1 + 2 + 1 + 1 actual attempts / 4 (skipped excluded)
      avgUpstreamAttempts: 1.25
    });
  });
});
