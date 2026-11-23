import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createContainer, type AppContainer } from "../app/container.js";
import type { AppConfig } from "../config.js";
import { createApp } from "../http/app.js";
import { createLogger } from "../logger.js";

describe("HTTP API integration", () => {
  let container: AppContainer;
  let app: ReturnType<typeof createApp>["app"];

  beforeAll(async () => {
    const config: AppConfig = {
      APP_ENV: "test",
      HTTP_HOST: "127.0.0.1",
      HTTP_PORT: 0,
      PUBLIC_ORIGIN: "http://localhost:8080",
      DATABASE_PATH: ":memory:",
      ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64"),
      SESSION_SECRET: "a".repeat(32),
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
    container = await createContainer(config, createLogger("silent"));
    ({ app } = createApp(container));
  });

  afterAll(() => {
    container.sqlite.close();
  });

  it("handles admin login, provider/credential/token CRUD, and public auth enforcement", async () => {
    const unauth = await app.request("/api/admin/v1/providers");
    expect(unauth.status).toBe(401);

    const loginRes = await app.request("/api/admin/v1/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "StrongPassword123!" })
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie")?.split(";")[0]!;
    expect(cookie).toContain("searchhub_session=");

    // List 16 providers
    const provRes = await app.request("/api/admin/v1/providers", { headers: { Cookie: cookie } });
    expect(provRes.status).toBe(200);
    const provJson = (await provRes.json()) as { providers: Array<{ id: string }> };
    expect(provJson.providers).toHaveLength(16);
    expect(provJson.providers.map((p) => p.id)).toContain("tavily");
    expect(provJson.providers.map((p) => p.id)).toContain("duckduckgo");
    expect(provJson.providers.map((p) => p.id)).toContain("brave");

    // Add credential & enable tavily
    const credRes = await app.request("/api/admin/v1/providers/tavily/credentials", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ alias: "main", secret: "tvly-test-key" })
    });
    expect(credRes.status).toBe(201);

    // Create API token with providers:read only
    const tokRes = await app.request("/api/admin/v1/tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ name: "agent-1", scopes: ["providers:read"], rpmLimit: 2 })
    });
    expect(tokRes.status).toBe(201);
    const tokJson = (await tokRes.json()) as { token: { plaintextToken: string } };
    const bearer = `Bearer ${tokJson.token.plaintextToken}`;

    // capabilities works
    const capRes = await app.request("/api/v1/capabilities", {
      headers: { Authorization: bearer }
    });
    expect(capRes.status).toBe(200);

    // search is forbidden (missing search:read)
    const searchRes = await app.request("/api/v1/search", {
      method: "POST",
      headers: { Authorization: bearer, "Content-Type": "application/json" },
      body: JSON.stringify({ query: "hello" })
    });
    expect(searchRes.status).toBe(403);
  });
});
