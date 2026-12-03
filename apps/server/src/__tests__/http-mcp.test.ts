import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serve, type ServerType } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createContainer, type AppContainer } from "../app/container.js";
import type { AppConfig } from "../config.js";
import { createApp } from "../http/app.js";
import { createLogger } from "../logger.js";
import { createMcpServer } from "../mcp/server.js";
import { tavilyMetadata } from "../providers/adapters/tavily.js";

describe("HTTP API integration", () => {
  let container: AppContainer;
  let app: ReturnType<typeof createApp>["app"];
  let mcpManager: ReturnType<typeof createApp>["mcpManager"];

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
    ({ app, mcpManager } = createApp(container));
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

  it("serves compact MCP search_web responses by default and forwards filters in search_many", async () => {
    const recordedRequests: Array<{ maxResults: number; freshness?: string | undefined; includeDomains: string[] }> = [];
    container.router.updateRoutes([
      {
        metadata: tavilyMetadata,
        enabled: true,
        priority: 100,
        weight: 1,
        timeoutMs: 5_000,
        async execute(input) {
          recordedRequests.push({
            maxResults: input.maxResults,
            freshness: input.freshness,
            includeDomains: [...input.includeDomains]
          });
          return {
            output: {
              items: Array.from({ length: 8 }, (_, idx) => ({
                title: `Result ${idx + 1}`,
                url: `https://github.com/org/repo/issues/${idx + 1}`,
                snippet: `Snippet ${idx + 1}`,
                content: `Body ${idx + 1}`
              })),
              rawCount: 8
            }
          };
        }
      }
    ]);

    const mcpServer = createMcpServer(container.searchService);
    const mcpClient = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

    try {
      const compactRes = await mcpClient.callTool({
        name: "search_web",
        arguments: { query: "compact test" }
      });
      const compactData = compactRes.structuredContent as Record<string, unknown>;
      expect(compactData.attempts).toBeUndefined();
      expect((compactData.results as Array<Record<string, unknown>>)).toHaveLength(5);
      expect((compactData.results as Array<Record<string, unknown>>)[0]?.normalizedUrl).toBeUndefined();
      expect((compactData.results as Array<Record<string, unknown>>)[0]?.content).toBeUndefined();
      expect(recordedRequests[0]?.maxResults).toBe(5);

      const compactWithContentRes = await mcpClient.callTool({
        name: "search_web",
        arguments: { query: "compact content test", includeContent: true }
      });
      const compactWithContentData = compactWithContentRes.structuredContent as Record<string, unknown>;
      expect(compactWithContentData.attempts).toBeUndefined();
      expect((compactWithContentData.results as Array<Record<string, unknown>>)[0]?.normalizedUrl).toBeUndefined();
      expect((compactWithContentData.results as Array<Record<string, unknown>>)[0]?.content).toBe("Body 1");

      const verboseRes = await mcpClient.callTool({
        name: "search_web",
        arguments: { query: "verbose test", maxResults: 3, includeContent: true, verbose: true }
      });
      const verboseData = verboseRes.structuredContent as Record<string, unknown>;
      expect(Array.isArray(verboseData.attempts)).toBe(true);
      expect((verboseData.results as Array<Record<string, unknown>>)).toHaveLength(3);
      expect((verboseData.results as Array<Record<string, unknown>>)[0]?.content).toBe("Body 1");

      const manyRes = await mcpClient.callTool({
        name: "search_many",
        arguments: {
          queries: ["q1", "q2"],
          freshness: "month",
          includeDomains: ["github.com"],
          intent: "news"
        }
      });
      const manyData = manyRes.structuredContent as { searches: Array<Record<string, unknown>> };
      expect(manyData.searches).toHaveLength(2);
      expect(manyData.searches[0]?.attempts).toBeUndefined();
      expect(recordedRequests.slice(-2)).toEqual([
        { maxResults: 5, freshness: "month", includeDomains: ["github.com"] },
        { maxResults: 5, freshness: "month", includeDomains: ["github.com"] }
      ]);
    } finally {
      await mcpClient.close();
      await mcpServer.close();
    }
  });

  it("handles Streamable HTTP MCP requests over Node server without ERR_HTTP_HEADERS_SENT", async () => {
    container.router.updateRoutes([
      {
        metadata: tavilyMetadata,
        enabled: true,
        priority: 100,
        weight: 1,
        timeoutMs: 5_000,
        async execute() {
          return {
            output: {
              items: [
                {
                  title: "HTTP MCP Result",
                  url: "https://example.com/http-mcp",
                  snippet: "Verified via Node adapter"
                }
              ],
              rawCount: 1
            }
          };
        }
      }
    ]);

    const loginRes = await app.request("/api/admin/v1/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "StrongPassword123!" })
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie")?.split(";")[0]!;

    const createToken = async (name: string) => {
      const res = await app.request("/api/admin/v1/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ name, scopes: ["search:read", "providers:read"], rpmLimit: 60 })
      });
      expect(res.status).toBe(201);
      const json = (await res.json()) as { token: { plaintextToken: string } };
      return json.token.plaintextToken;
    };

    const token1 = await createToken("mcp-http-1");
    const token2 = await createToken("mcp-http-2");

    const unexpectedErrors: unknown[] = [];
    const onUncaught = (err: unknown) => unexpectedErrors.push(err);
    const onUnhandled = (err: unknown) => unexpectedErrors.push(err);
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUnhandled);

    let server: ServerType | undefined;
    let mcpClient: Client | undefined;
    let transport: StreamableHTTPClientTransport | undefined;

    try {
      const started = await new Promise<{ server: ServerType; port: number }>((resolve) => {
        const s = serve(
          { fetch: app.fetch, hostname: "127.0.0.1", port: 0 },
          (info) => resolve({ server: s, port: info.port })
        );
      });
      server = started.server;
      const mcpUrl = new URL(`http://127.0.0.1:${started.port}/mcp`);

      transport = new StreamableHTTPClientTransport(mcpUrl, {
        requestInit: {
          headers: { Authorization: `Bearer ${token1}` }
        }
      });
      mcpClient = new Client({ name: "http-test-client", version: "1.0.0" });
      await mcpClient.connect(transport);

      const tools = await mcpClient.listTools();
      expect(tools.tools.some((t) => t.name === "search_web")).toBe(true);

      const callRes = await mcpClient.callTool({
        name: "search_web",
        arguments: { query: "http mcp test" }
      });
      const data = callRes.structuredContent as { results: Array<{ title: string }> };
      expect(data.results[0]?.title).toBe("HTTP MCP Result");

      const sessionId = transport.sessionId;
      expect(sessionId).toBeTruthy();

      const badSessionRes = await fetch(mcpUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token1}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": "non-existent-session"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
      });
      expect(badSessionRes.status).toBe(400);

      const crossTokenRes = await fetch(mcpUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token2}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": sessionId!
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
      });
      expect(crossTokenRes.status).toBe(403);

      expect(unexpectedErrors).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUnhandled);
      await mcpClient?.close().catch(() => undefined);
      await transport?.close().catch(() => undefined);
      await mcpManager.closeAll();
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
    }
  });
});
