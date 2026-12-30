import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { serve, type ServerType } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createContainer, type AppContainer } from "../app/container.js";
import type { AppConfig } from "../config.js";
import { openDatabase, credentials, providers } from "../db/index.js";
import { createApp } from "../http/app.js";
import { createLogger } from "../logger.js";
import { createMcpServer } from "../mcp/server.js";
import * as publicHttp from "../security/public-http.js";
import { tavilyMetadata } from "../providers/adapters/tavily.js";

describe("HTTP API integration", () => {
  let container: AppContainer;
  let app: ReturnType<typeof createApp>["app"];
  let mcpManager: ReturnType<typeof createApp>["mcpManager"];

  beforeAll(async () => {
    const config: AppConfig = {
      APP_ENV: "test",
      SEARCHHUB_PROXY_PUBLIC: false,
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

  it("delivers X photos as MCP image blocks without caching or serializing bytes in text", async () => {
    const url = "https://x.com/test/status/123";
    const photo = "https://pbs.twimg.com/media/example.jpg";
    const data = Buffer.from("ffd8ff010203", "hex");
    const request = vi
      .spyOn(publicHttp, "requestPublicHttp")
      .mockImplementation(async ({ url }) => {
        if (url.startsWith("https://api.fxtwitter.com/"))
          return {
            url,
            status: 200,
            headers: {},
            body: Buffer.from(
              JSON.stringify({
                tweet: {
                  id: "123",
                  author: { screen_name: "test" },
                  text: "See diagram",
                  media: { photos: [{ type: "photo", url: photo }] }
                }
              })
            )
          };
        return { url, status: 200, headers: { "content-type": "image/jpeg" }, body: data };
      });
    const server = createMcpServer(container.searchService);
    const client = new Client({ name: "photo-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(b), client.connect(a)]);
      const first = await client.callTool({ name: "fetch_url", arguments: { url } });
      expect(first.structuredContent).toMatchObject({ imageUrls: [photo + "?name=orig"] });
      expect(request).toHaveBeenCalledTimes(1);
      const result = await client.callTool({
        name: "fetch_url",
        arguments: { url, includeImages: true }
      });
      expect(result.structuredContent).toMatchObject({
        cacheHit: true,
        images: [{ mimeType: "image/jpeg" }]
      });
      expect(result.content).toEqual([
        { type: "text", text: expect.not.stringContaining(data.toString("base64")) },
        { type: "image", mimeType: "image/jpeg", data: data.toString("base64") }
      ]);
      expect(await container.searchService.fetch(url, 1000)).not.toHaveProperty("images");
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      request.mockRestore();
      await Promise.all([client.close(), server.close()]);
    }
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

    const historyPath = "/api/admin/v1/providers/history";
    expect((await app.request(historyPath)).status).toBe(401);
    const auth = { headers: { Cookie: cookie } };
    expect((await app.request(historyPath + "?window=all", auth)).status).toBe(400);
    const poolPath = "/api/admin/v1/proxy-pool";
    expect((await app.request(poolPath)).status).toBe(401);
    expect((await app.request(poolPath + "?provider=tavily", auth)).status).toBe(400);
    expect(await (await app.request(poolPath, auth)).json()).toMatchObject({
      enabled: false,
      nodes: []
    });
    expect((await app.request(poolPath + "/refresh", { ...auth, method: "POST" })).status).toBe(
      409
    );
    const history = await app.request(historyPath, auth);
    expect(history.headers.get("cache-control")).toBe("no-store");
    expect(await history.json()).toMatchObject({
      window: "24h",
      retentionDays: 7,
      providers: expect.arrayContaining([expect.objectContaining({ provider: "exa", attempts: 0 })])
    });

    // List 13 curated providers
    const provRes = await app.request("/api/admin/v1/providers", { headers: { Cookie: cookie } });
    expect(provRes.status).toBe(200);
    const provJson = (await provRes.json()) as { providers: Array<{ id: string }> };
    expect(provJson.providers).toHaveLength(13);
    expect(provJson.providers.map((p) => p.id)).toContain("tavily");
    expect(provJson.providers.map((p) => p.id)).toContain("duckduckgo");
    expect(provJson.providers.map((p) => p.id)).toContain("brave");
    expect(provJson.providers.map((p) => p.id)).toContain("linkup");
    expect(provJson.providers.map((p) => p.id)).toContain("searxng");

    // Add credential & enable tavily
    const credRes = await app.request("/api/admin/v1/providers/tavily/credentials", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ alias: "main", secret: "tvly-test-key" })
    });
    expect(credRes.status).toBe(201);

    const credId = ((await credRes.json()) as { credential: { id: string } }).credential.id;
    const setState = async (status: string) => {
      const response = await app.request("/api/admin/v1/credentials/" + credId, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ status })
      });
      expect(response.status).toBe(200);
    };
    await setState("invalid");
    await setState("disabled");
    await container.keyPool.recordSuccess(credId);
    expect((await container.keyPool.inspect("tavily")).credentials[0]).toMatchObject({
      healthStatus: "invalid",
      operatorStatus: "disabled",
      effectiveStatus: "disabled",
      available: false
    });
    expect(await container.keyPool.acquire("tavily")).toBeNull();
    await setState("active");

    // Operator switch is independent of health; omitted tuning fields stay untouched
    const tuneRes = await app.request("/api/admin/v1/credentials/" + credId, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        weight: 5,
        rpmLimit: 7,
        maxConcurrency: 3,
        dailyQuota: 10,
        monthlyQuota: 20
      })
    });
    expect(tuneRes.status).toBe(200);

    const patchCredential = async (body: Record<string, unknown>) => {
      const response = await app.request("/api/admin/v1/credentials/" + credId, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify(body)
      });
      expect(response.status).toBe(200);
      return (await container.db.query.credentials.findFirst({
        where: eq(credentials.id, credId)
      }))!;
    };

    const disabledRow = await patchCredential({ operatorDisabled: true });
    expect(disabledRow).toMatchObject({
      operatorDisabled: true,
      status: "active",
      weight: 5,
      rpmLimit: 7,
      maxConcurrency: 3,
      dailyQuota: 10,
      monthlyQuota: 20
    });
    expect((await container.keyPool.inspect("tavily")).credentials[0]).toMatchObject({
      operatorStatus: "disabled",
      healthStatus: "active",
      effectiveStatus: "disabled",
      available: false
    });

    // Resuming keeps the recorded health instead of rewriting it
    await setState("invalid");
    const resumedRow = await patchCredential({ operatorDisabled: false });
    expect(resumedRow).toMatchObject({
      operatorDisabled: false,
      status: "invalid",
      weight: 5,
      rpmLimit: 7,
      maxConcurrency: 3,
      dailyQuota: 10,
      monthlyQuota: 20
    });

    // Explicit active reset is the separate action that clears retained health
    const resetRow = await patchCredential({ operatorDisabled: false, status: "active" });
    expect(resetRow).toMatchObject({ operatorDisabled: false, status: "active" });
    expect(resetRow.cooldownUntil).toBeNull();
    expect((await container.keyPool.inspect("tavily")).credentials[0]).toMatchObject({
      operatorStatus: "enabled",
      healthStatus: "active",
      effectiveStatus: "active",
      available: true
    });

    // Legacy status="disabled" rows resolve to operator-disabled and can resume
    await container.db
      .update(credentials)
      .set({ status: "disabled", operatorDisabled: false })
      .where(eq(credentials.id, credId));
    expect((await container.keyPool.inspect("tavily")).credentials[0]).toMatchObject({
      operatorStatus: "disabled",
      effectiveStatus: "disabled",
      available: false
    });
    const legacyResumedRow = await patchCredential({ operatorDisabled: false });
    expect(legacyResumedRow).toMatchObject({ operatorDisabled: false, status: "active" });

    // Create an API token without search access
    const tokRes = await app.request("/api/admin/v1/tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        name: "agent-1",
        scopes: ["providers:read", "fetch:read"],
        rpmLimit: 2
      })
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

    const blockedFetch = await app.request("/api/v1/fetch", {
      method: "POST",
      headers: { Authorization: bearer, "Content-Type": "application/json" },
      body: JSON.stringify({ url: "http://127.0.0.1/secret" })
    });
    expect(blockedFetch.status).toBe(502);
    expect(await blockedFetch.json()).toMatchObject({
      error: { code: "ssrf_blocked", details: { hint: expect.any(String) } }
    });

    const url = "https://example.com/article";
    const headings = [{ level: 2, text: "Later", offset: 510_000 }];
    const mockFetch = vi.spyOn(container.searchService, "fetch").mockResolvedValueOnce({
      url,
      content: "",
      kind: "html",
      totalLength: 510_100,
      offset: 0,
      truncated: false,
      nextOffset: null,
      fetchedAt: new Date().toISOString(),
      cacheHit: false,
      headings
    });
    try {
      const outline = await app.request("/api/v1/fetch", {
        method: "POST",
        headers: { Authorization: bearer, "Content-Type": "application/json" },
        body: JSON.stringify({ url, headingsOnly: true })
      });
      expect(outline.status).toBe(200);
      expect(await outline.json()).toMatchObject({ content: "", headings });
      expect(mockFetch).toHaveBeenCalledWith(
        url,
        12_000,
        expect.any(AbortSignal),
        0,
        true,
        expect.objectContaining({ url, headingsOnly: true })
      );
    } finally {
      mockFetch.mockRestore();
    }
  });

  it("serves compact MCP search_web responses by default and forwards filters in search_many", async () => {
    const recordedRequests: Array<{
      maxResults: number;
      freshness?: string | undefined;
      includeDomains: string[];
    }> = [];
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
      expect(compactData.results as Array<Record<string, unknown>>).toHaveLength(5);
      expect(
        (compactData.results as Array<Record<string, unknown>>)[0]?.normalizedUrl
      ).toBeUndefined();
      expect((compactData.results as Array<Record<string, unknown>>)[0]?.content).toBeUndefined();
      expect(recordedRequests[0]?.maxResults).toBe(5);

      const compactWithContentRes = await mcpClient.callTool({
        name: "search_web",
        arguments: { query: "compact content test", includeContent: true }
      });
      const compactWithContentData = compactWithContentRes.structuredContent as Record<
        string,
        unknown
      >;
      expect(compactWithContentData.attempts).toBeUndefined();
      expect(
        (compactWithContentData.results as Array<Record<string, unknown>>)[0]?.normalizedUrl
      ).toBeUndefined();
      expect((compactWithContentData.results as Array<Record<string, unknown>>)[0]?.content).toBe(
        "Body 1"
      );

      const read = await mcpClient.callTool({
        name: "get_search_content",
        arguments: { searchId: compactWithContentData.searchId, resultIndex: 1, offset: 2 }
      });
      expect(read.structuredContent).toMatchObject({
        source: "provider",
        content: "dy 1",
        offset: 2,
        nextOffset: null
      });
      const verboseRes = await mcpClient.callTool({
        name: "search_web",
        arguments: { query: "verbose test", maxResults: 3, includeContent: true, verbose: true }
      });
      const verboseData = verboseRes.structuredContent as Record<string, unknown>;
      expect(Array.isArray(verboseData.attempts)).toBe(true);
      expect(verboseData.results as Array<Record<string, unknown>>).toHaveLength(3);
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
      const batch = await mcpClient.callTool({
        name: "search_many",
        arguments: {
          queries: ["first topic", "second topic"],
          mergeResults: true,
          maxTotalResults: 2,
          includeContent: true
        }
      });
      const merged = batch.structuredContent as { searchId: string; results: unknown[] };
      expect(merged.results).toHaveLength(2);
      const saved = await mcpClient.callTool({
        name: "get_search_content",
        arguments: { searchId: merged.searchId, resultIndex: 1 }
      });
      expect(saved.structuredContent).toMatchObject({ source: "provider", content: "Body 1" });
      const reads = container.searchService.trace.list();
      expect(reads[0]).toMatchObject({
        kind: "snapshot",
        source: "provider",
        searchId: reads[1]?.searchId
      });
      expect(reads[1]).toMatchObject({ kind: "search", source: "merged" });
      expect(JSON.stringify(reads)).not.toContain(merged.searchId);
      expect(JSON.stringify(reads)).not.toContain("first topic");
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
        const s = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (info) =>
          resolve({ server: s, port: info.port })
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
      expect(badSessionRes.status).toBe(404);
      const missing = await fetch(mcpUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${token1}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
      });
      expect(missing.status).toBe(400);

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
      await transport.terminateSession();
      const stale = await fetch(mcpUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${token1}`, "Mcp-Session-Id": sessionId! }
      });
      expect(stale.status).toBe(404);
      await mcpClient.close();
      transport = new StreamableHTTPClientTransport(mcpUrl, {
        requestInit: { headers: { Authorization: `Bearer ${token1}` } }
      });
      mcpClient = new Client({ name: "reconnected", version: "1.0.0" });
      await mcpClient.connect(transport);
      expect(transport.sessionId).not.toBe(sessionId);
      expect((await mcpClient.listTools()).tools.length).toBeGreaterThan(0);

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

  it("supports re-copying generated API tokens without leaking plaintext in list responses", async () => {
    const loginRes = await app.request("/api/admin/v1/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "StrongPassword123!" })
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie")?.split(";")[0]!;

    const createRes = await app.request("/api/admin/v1/tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ name: "copyable-token", scopes: ["search:read"] })
    });
    expect(createRes.status).toBe(201);
    const createJson = (await createRes.json()) as {
      token: { id: string; plaintextToken: string };
    };

    const listRes = await app.request("/api/admin/v1/tokens", { headers: { Cookie: cookie } });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      tokens: Array<Record<string, unknown> & { id: string }>;
    };
    const createdItem = listJson.tokens.find((t) => t.id === createJson.token.id);
    expect(createdItem).toBeDefined();
    expect(createdItem).not.toHaveProperty("plaintextToken");
    expect(createdItem).not.toHaveProperty("encryptedToken");

    const unauthSecret = await app.request(`/api/admin/v1/tokens/${createJson.token.id}/secret`);
    expect(unauthSecret.status).toBe(401);

    const secretRes = await app.request(`/api/admin/v1/tokens/${createJson.token.id}/secret`, {
      headers: { Cookie: cookie }
    });
    expect(secretRes.status).toBe(200);
    expect(secretRes.headers.get("cache-control")).toBe("no-store");
    const secretJson = (await secretRes.json()) as { id: string; plaintextToken: string };
    expect(secretJson).toEqual({
      id: createJson.token.id,
      plaintextToken: createJson.token.plaintextToken
    });

    const missingSecretRes = await app.request("/api/admin/v1/tokens/non-existent-id/secret", {
      headers: { Cookie: cookie }
    });
    expect(missingSecretRes.status).toBe(404);
  });

  it("recreates legacy api_tokens table without encrypted_token NOT NULL and drops legacy rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "searchhub-migrate-"));
    const dbPath = join(dir, "legacy.db");
    try {
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE api_tokens (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          token_prefix TEXT NOT NULL,
          scopes TEXT NOT NULL,
          allowed_providers TEXT NOT NULL DEFAULT '[]',
          rpm_limit INTEGER,
          daily_limit INTEGER,
          monthly_limit INTEGER,
          enabled INTEGER NOT NULL DEFAULT 1,
          expires_at INTEGER,
          last_used_at INTEGER,
          created_at INTEGER NOT NULL
        );
        INSERT INTO api_tokens (id, name, token_hash, token_prefix, scopes, created_at)
        VALUES ('legacy-1', 'old', 'hash-1', 'sh_live_old', '["search:read"]', 1700000000000);
      `);
      legacy.close();

      const { sqlite } = openDatabase(dbPath);
      try {
        const cols = sqlite.pragma("table_info(api_tokens)") as Array<{
          name: string;
          notnull: number;
        }>;
        const encryptedCol = cols.find((c) => c.name === "encrypted_token");
        expect(encryptedCol?.notnull).toBe(1);
        const row = sqlite.prepare("SELECT COUNT(*) AS cnt FROM api_tokens").get() as {
          cnt: number;
        };
        expect(row.cnt).toBe(0);
      } finally {
        sqlite.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes structured MCP search errors, compact provider status, and structured fetch errors", async () => {
    container.router.updateRoutes([
      {
        metadata: tavilyMetadata,
        enabled: true,
        priority: 100,
        weight: 1,
        timeoutMs: 5_000,
        async execute() {
          throw new Error("upstream 429");
        }
      }
    ]);

    const mcpServer = createMcpServer(container.searchService);
    const mcpClient = new Client({ name: "diag-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

    try {
      const failedSearch = await mcpClient.callTool({
        name: "search_web",
        arguments: { query: "diag failure" }
      });
      expect(failedSearch.isError).toBe(true);
      const errData = failedSearch.structuredContent as Record<string, unknown>;
      expect(errData.errorCode).toBe("all_providers_failed");
      expect(Array.isArray(errData.attempts)).toBe(true);
      expect((errData.attempts as Array<Record<string, unknown>>)[0]?.provider).toBe("tavily");
      expect(errData.hint).toBeTruthy();

      const statusRes = await mcpClient.callTool({
        name: "get_provider_status",
        arguments: {}
      });
      const statusData = statusRes.structuredContent as {
        summary: { usable: string[]; unusable: Record<string, string> };
        providers: Array<Record<string, unknown>>;
      };
      expect(statusData.summary).toBeDefined();
      expect(Array.isArray(statusData.summary.usable)).toBe(true);
      expect(statusData.summary.usable).toEqual(["duckduckgo"]);
      expect(statusData.summary.unusable).toEqual({});
      expect(statusData.providers).toHaveLength(1);
      expect(statusData.providers[0]).not.toHaveProperty("metadata");
      expect(statusData.providers[0]).not.toHaveProperty("capabilities");
      expect(statusData.providers[0]).not.toHaveProperty("supportedFilters");
      expect(statusData.providers[0]).not.toHaveProperty("enabled");
      expect(statusData.providers[0]).not.toHaveProperty("activeCredentials");
      expect(statusData.providers[0]).not.toHaveProperty("priority");
      expect(statusData.providers[0]).not.toHaveProperty("weight");
      expect(statusData.providers[0]).toHaveProperty("usable", true);
      expect(statusData.providers[0]).toHaveProperty("reason", null);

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
                    title: "Long Snippet Result",
                    url: "https://example.com/long-snippet",
                    snippet: `${"alpha beta gamma ".repeat(60)}tail`
                  }
                ],
                rawCount: 1
              }
            };
          }
        }
      ]);

      const cappedMany = await mcpClient.callTool({
        name: "search_many",
        arguments: { queries: ["snippet budget test"] }
      });
      const cappedFirst = (
        cappedMany.structuredContent as {
          searches: Array<{ results: Array<{ snippet: string }> }>;
        }
      ).searches[0]?.results[0];
      expect(cappedFirst?.snippet.length).toBeLessThanOrEqual(503);

      const customCapped = await mcpClient.callTool({
        name: "search_web",
        arguments: { query: "snippet budget custom", maxSnippetChars: 150 }
      });
      const customFirst = (
        customCapped.structuredContent as { results: Array<{ snippet: string }> }
      ).results[0];
      expect(customFirst?.snippet.length).toBeLessThanOrEqual(153);

      const blockedFetch = await mcpClient.callTool({
        name: "fetch_url",
        arguments: { url: "http://127.0.0.1/secret", offset: 0 }
      });
      expect(blockedFetch.isError).toBe(true);
      expect(blockedFetch.structuredContent).toMatchObject({
        errorCode: "ssrf_blocked",
        hint: expect.any(String)
      });

      const manyFetch = await mcpClient.callTool({
        name: "fetch_many",
        arguments: {
          urls: [
            "http://127.0.0.1/1",
            "http://127.0.0.1/2",
            "http://127.0.0.1/3",
            "http://127.0.0.1/4",
            "http://127.0.0.1/5",
            "http://127.0.0.1/6"
          ]
        }
      });
      const manyPages = (manyFetch.structuredContent as { pages: Array<Record<string, unknown>> })
        .pages;
      expect(manyPages).toHaveLength(6);
      expect(manyPages[0]).toMatchObject({ errorCode: "ssrf_blocked", hint: expect.any(String) });

      const url = "https://example.com/article";
      const mockFetch = vi
        .spyOn(container.searchService, "fetch")
        .mockImplementation(async (target, maxCharacters, _signal, offset = 0, headingsOnly) => ({
          url: target,
          content: headingsOnly ? "" : "x".repeat(maxCharacters),
          kind: "html",
          totalLength: 520_000,
          offset,
          truncated: !headingsOnly,
          nextOffset: headingsOnly ? null : offset + maxCharacters,
          fetchedAt: new Date().toISOString(),
          cacheHit: true,
          ...(headingsOnly ? { headings: [{ level: 2, text: "Later", offset: 510_000 }] } : {})
        }));
      try {
        const outline = await mcpClient.callTool({
          name: "fetch_url",
          arguments: { url, headingsOnly: true }
        });
        expect(outline.structuredContent).toMatchObject({
          content: "",
          headings: [{ level: 2, text: "Later", offset: 510_000 }]
        });
        const section = await mcpClient.callTool({
          name: "fetch_url",
          arguments: { url, offset: 510_000, maxCharacters: 200 }
        });
        expect(section.structuredContent).toMatchObject({ offset: 510_000, nextOffset: 510_200 });

        const batch = await mcpClient.callTool({
          name: "fetch_many",
          arguments: { urls: [url, "https://example.com/second"], maxTotalCharacters: 1_000 }
        });
        const { pages } = batch.structuredContent as { pages: { content: string }[] };
        expect(pages.map((page) => page.content.length)).toEqual([500, 500]);
      } finally {
        mockFetch.mockRestore();
      }
    } finally {
      await mcpClient.close();
      await mcpServer.close();
    }
  });

  it("enforces public API boundary on capabilities/status, strips credentialId, downgrades keyless Exa, and forwards REST search/many filters", async () => {
    const loginRes = await app.request("/api/admin/v1/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "StrongPassword123!" })
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get("set-cookie")?.split(";")[0]!;

    // Enable Exa with 0 credentials in DB to verify keyless capability downgrade, then restore after test
    await container.db.update(providers).set({ enabled: true }).where(eq(providers.code, "exa"));
    try {
      const restrictedTokRes = await app.request("/api/admin/v1/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({
          name: "scoped-token",
          scopes: ["providers:read", "search:read"],
          allowedProviders: ["exa", "tavily"]
        })
      });
      expect(restrictedTokRes.status).toBe(201);
      const restrictedToken = (
        (await restrictedTokRes.json()) as { token: { plaintextToken: string } }
      ).token.plaintextToken;

      // Capabilities: disabled tavily is hidden; enabled exa is visible without internal metadata; keyless exa has freshness=false
      const capRes = await app.request("/api/v1/capabilities", {
        headers: { Authorization: `Bearer ${restrictedToken}` }
      });
      expect(capRes.status).toBe(200);
      const capJson = (await capRes.json()) as {
        providers: Array<
          Record<string, unknown> & { id: string; supportedFilters: Record<string, boolean> }
        >;
        supportedFilters: Record<string, boolean>;
        languages: string[];
        regions: string[];
      };
      expect(capJson.providers.map((p) => p.id)).toEqual(["exa"]);
      expect(capJson.providers[0]).not.toHaveProperty("defaultEndpoint");
      expect(capJson.providers[0]).not.toHaveProperty("website");
      expect(capJson.providers[0]).not.toHaveProperty("credentialMode");
      expect(capJson.providers[0]?.supportedFilters.freshness).toBe(false);
      expect(capJson.supportedFilters.freshness).toBe(false);
      expect(capJson.languages).toEqual([]);
      expect(capJson.regions).toEqual([]);

      // Status: only enabled & allowed provider (exa) appears
      const statusRes = await app.request("/api/v1/status", {
        headers: { Authorization: `Bearer ${restrictedToken}` }
      });
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as {
        summary: { usable: string[]; unusable: Record<string, string> };
        providers: Array<Record<string, unknown>>;
      };
      expect(statusJson.summary.usable).toEqual(["exa"]);
      expect(statusJson.providers).toHaveLength(1);
      expect(statusJson.providers[0]).not.toHaveProperty("activeCredentials");

      // Route returning credentialId + capturing REST /search/many filters
      const seenMany: Array<{ intent: string; freshness?: string; includeDomains: string[] }> = [];
      container.router.updateRoutes([
        {
          metadata: tavilyMetadata,
          enabled: true,
          priority: 100,
          weight: 1,
          timeoutMs: 5_000,
          async execute(input) {
            seenMany.push({
              intent: input.intent,
              ...(input.freshness ? { freshness: input.freshness } : {}),
              includeDomains: [...input.includeDomains]
            });
            return {
              credentialId: "secret-cred-uuid-123",
              output: {
                items: [{ title: "Hit", url: "https://github.com/org/repo", snippet: "ok" }],
                rawCount: 1
              }
            };
          }
        }
      ]);

      const restSearchRes = await app.request("/api/v1/search", {
        method: "POST",
        headers: { Authorization: `Bearer ${restrictedToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query: "strip cred id" })
      });
      expect(restSearchRes.status).toBe(200);
      const restSearchJson = (await restSearchRes.json()) as {
        attempts: Array<Record<string, unknown>>;
      };
      expect(restSearchJson.attempts[0]).not.toHaveProperty("credentialId");

      const restManyRes = await app.request("/api/v1/search/many", {
        method: "POST",
        headers: { Authorization: `Bearer ${restrictedToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          queries: ["q1"],
          intent: "news",
          freshness: "week",
          includeDomains: ["github.com"],
          strictFilters: true
        })
      });
      expect(restManyRes.status).toBe(200);
      const restManyJson = (await restManyRes.json()) as {
        searches: Array<{ attempts: Array<Record<string, unknown>> }>;
      };
      expect(restManyJson.searches[0]?.attempts[0]).not.toHaveProperty("credentialId");
      expect(seenMany.at(-1)).toEqual({
        intent: "news",
        freshness: "week",
        includeDomains: ["github.com"]
      });

      // Default MCP search_web snippet cap (700) & search_many total snippet budget
      container.router.updateRoutes([
        {
          metadata: tavilyMetadata,
          enabled: true,
          priority: 100,
          weight: 1,
          timeoutMs: 5_000,
          async execute(input) {
            return {
              output: {
                items: Array.from({ length: 4 }, (_, idx) => ({
                  title: `${input.query}-${idx}`,
                  url: `https://example.com/${encodeURIComponent(input.query)}/${idx}`,
                  snippet: `${"word ".repeat(300)}end`
                })),
                rawCount: 4
              }
            };
          }
        }
      ]);

      const budgetServer = createMcpServer(container.searchService);
      const budgetClient = new Client({ name: "budget-client", version: "1.0.0" });
      const [bClientTx, bServerTx] = InMemoryTransport.createLinkedPair();
      await Promise.all([budgetServer.connect(bServerTx), budgetClient.connect(bClientTx)]);
      try {
        const defaultWeb = await budgetClient.callTool({
          name: "search_web",
          arguments: { query: "default-cap" }
        });
        const webItems = (defaultWeb.structuredContent as { results: Array<{ snippet: string }> })
          .results;
        expect(webItems[0]?.snippet.length).toBeLessThanOrEqual(703);

        const totalBudgetMany = await budgetClient.callTool({
          name: "search_many",
          arguments: {
            queries: ["q-a", "q-b"],
            maxResultsPerQuery: 4,
            maxTotalSnippetChars: 1_200
          }
        });
        const manySearches = (
          totalBudgetMany.structuredContent as {
            searches: Array<{ results: Array<{ snippet: string }> }>;
          }
        ).searches;
        const totalSnippetLen = manySearches
          .flatMap((s) => s.results)
          .reduce((acc, item) => acc + item.snippet.length, 0);
        expect(totalSnippetLen).toBeLessThanOrEqual(1_250);
      } finally {
        await budgetClient.close();
        await budgetServer.close();
      }

      // Unified quota accounting: capabilities/status skip search quota; search/many reserves queries.length upfront
      const quotaTokRes = await app.request("/api/admin/v1/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({
          name: "quota-token",
          scopes: ["providers:read", "search:read"],
          rpmLimit: 3,
          dailyLimit: 3,
          monthlyLimit: 3
        })
      });
      expect(quotaTokRes.status).toBe(201);
      const quotaToken = ((await quotaTokRes.json()) as { token: { plaintextToken: string } }).token
        .plaintextToken;

      for (let i = 0; i < 4; i++) {
        const cRes = await app.request("/api/v1/capabilities", {
          headers: { Authorization: `Bearer ${quotaToken}` }
        });
        expect(cRes.status).toBe(200);
        const sRes = await app.request("/api/v1/status", {
          headers: { Authorization: `Bearer ${quotaToken}` }
        });
        expect(sRes.status).toBe(200);
      }

      // 2 subqueries consume 2 units out of 3
      const batchOk = await app.request("/api/v1/search/many", {
        method: "POST",
        headers: { Authorization: `Bearer ${quotaToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ queries: ["quota-1", "quota-2"] })
      });
      expect(batchOk.status).toBe(200);

      // Next 2-subquery batch exceeds remaining 1 unit -> rejected 429 atomically without consuming the remaining 1 unit
      const batchReject = await app.request("/api/v1/search/many", {
        method: "POST",
        headers: { Authorization: `Bearer ${quotaToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ queries: ["quota-3", "quota-4"] })
      });
      expect(batchReject.status).toBe(429);

      // Remaining 1 unit is still available for a single search
      const singleOk = await app.request("/api/v1/search", {
        method: "POST",
        headers: { Authorization: `Bearer ${quotaToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query: "quota-final" })
      });
      expect(singleOk.status).toBe(200);
    } finally {
      await container.db.update(providers).set({ enabled: false }).where(eq(providers.code, "exa"));
    }
  });
});
