import { Hono } from "hono";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { AppContainer } from "../app/container.js";
import type { SearchService } from "../app/search-service.js";
import { applyBatchBudget, truncateToBudget, type BatchSearchGroup } from "../core/batch.js";
import type { SearchResponse, SearchResult } from "../core/types.js";
import { createPublicRoutes } from "../http/public.js";
import type { AppEnv } from "../http/middleware.js";
import { createMcpServer } from "../mcp/server.js";
import { RouterError } from "../router/router.js";

interface FixtureItem {
  title: string;
  slug: string;
  snippet: string;
  content?: string;
}

function item(slug: string, snippet: string, content?: string): SearchResult {
  return {
    title: slug,
    url: `https://example.com/${slug}`,
    normalizedUrl: `https://example.com/${slug}`,
    snippet,
    ...(content !== undefined ? { content } : {}),
    providers: ["fake"]
  };
}

function response(query: string, results: SearchResult[]): SearchResponse {
  return {
    requestId: `req-${query}`,
    status: results.length > 0 ? "success" : "empty",
    results,
    providersUsed: results.length > 0 ? ["fake"] : [],
    deduplicatedCount: 0,
    cacheHit: false,
    latencyMs: 1,
    attempts: []
  };
}

function fakeSearchService(fixtures: Record<string, FixtureItem[]>): SearchService {
  return {
    async search(req: { query: string }) {
      if (req.query === "bad") {
        throw new RouterError("all_providers_failed", "No provider could answer", 502, {
          hint: "relax filters"
        });
      }
      const items = fixtures[req.query] ?? [];
      return response(
        req.query,
        items.map((entry) => item(entry.slug, entry.snippet, entry.content))
      );
    },
    saveResults: () => "search-merged"
  } as unknown as SearchService;
}

const LONG = "x".repeat(5_000);

function makeRestApp(service: SearchService) {
  const tokenRow = {
    id: "token-1",
    enabled: true,
    expiresAt: null,
    scopes: ["search:read", "providers:read"],
    allowedProviders: [] as string[],
    rpmLimit: null,
    dailyLimit: null,
    monthlyLimit: null
  };
  const container = {
    db: {
      query: { apiTokens: { findFirst: async () => tokenRow } },
      update: () => ({ set: () => ({ where: async () => undefined }) })
    },
    rateLimiter: {
      canConsume: () => ({ allowed: true }),
      consume: () => ({ allowed: true })
    },
    searchService: service
  } as unknown as AppContainer;
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("requestId", "req-rest");
    await next();
  });
  app.route("/api/v1", createPublicRoutes(container));
  return app;
}

const REST_HEADERS = {
  Authorization: "Bearer test-token",
  "Content-Type": "application/json"
};

async function withMcpClient(
  service: SearchService,
  run: (client: Client) => Promise<void>
): Promise<void> {
  const server = createMcpServer(service);
  const client = new Client({ name: "batch-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

describe("batch budget core", () => {
  it("counts the ellipsis inside the cap", () => {
    const out = truncateToBudget(LONG, 60);
    expect(out).toHaveLength(60);
    expect(out.endsWith("...")).toBe(true);
    expect(truncateToBudget("short", 60)).toBe("short");
    expect(truncateToBudget(LONG, 0)).toBe("");
  });

  it("hard-bounds snippets across queries while counting ellipses in metadata", () => {
    const groups: BatchSearchGroup<SearchResult>[] = [
      {
        query: "q1",
        results: [item("q1-a", LONG), item("q1-b", LONG), item("q1-c", LONG), item("q1-d", LONG)]
      },
      { query: "q2", results: [item("q2-a", LONG), item("q2-b", LONG)] }
    ];
    const out = applyBatchBudget(groups, { maxTotalSnippetChars: 600, maxSnippetChars: 500 });
    const q1Total = out.groups[0]!.reduce((sum, r) => sum + r.snippet.length, 0);
    const q2Total = out.groups[1]!.reduce((sum, r) => sum + r.snippet.length, 0);
    expect(q1Total + q2Total).toBeLessThanOrEqual(600);
    // Equal per-query shares, not equal per-result shares.
    expect(Math.abs(q1Total - q2Total)).toBeLessThanOrEqual(2);
    expect(q1Total).toBeGreaterThan(250);
    expect(q2Total).toBeGreaterThan(250);
    expect(out.metadata.snippetCharsUsed).toBe(q1Total + q2Total);
    expect(out.metadata.snippetTruncated).toBe(true);
    expect(out.metadata.returnedResults).toBe(6);
    for (const result of out.groups.flat()) {
      expect(result.snippet.length).toBeLessThanOrEqual(500);
      expect(result.snippet.endsWith("...")).toBe(true);
    }
  });

  it("redistributes budget from queries with short snippets to starved queries", () => {
    const groups: BatchSearchGroup<SearchResult>[] = [
      { query: "short", results: [item("s1", "tiny"), item("s2", "tiny")] },
      { query: "long", results: [item("l1", LONG)] }
    ];
    const out = applyBatchBudget(groups, { maxTotalSnippetChars: 400 });
    expect(out.groups[0]!.reduce((sum, r) => sum + r.snippet.length, 0)).toBe(8);
    expect(out.groups[1]![0]!.snippet.length).toBeGreaterThan(300);
    expect(out.metadata.snippetCharsUsed).toBeLessThanOrEqual(400);
  });

  it("applies an optional hard content budget", () => {
    const groups: BatchSearchGroup<SearchResult>[] = [
      { query: "q1", results: [item("a", "s", LONG), item("b", "s", LONG)] },
      { query: "q2", results: [item("c", "s", LONG), item("d", "s", LONG)] }
    ];
    const out = applyBatchBudget(groups, {
      maxSnippetChars: 100,
      maxTotalSnippetChars: 500,
      maxTotalContentChars: 400
    });
    const contentTotal = out.groups.flat().reduce((sum, r) => sum + (r.content?.length ?? 0), 0);
    expect(contentTotal).toBeLessThanOrEqual(400);
    expect(out.metadata.contentCharsUsed).toBe(contentTotal);
    expect(out.metadata.totalContentBudget).toBe(400);
    expect(out.metadata.contentTruncated).toBe(true);
    expect(out.groups[0]![0]!.content!.endsWith("...")).toBe(true);
  });

  it("merges duplicate normalized urls with matchedQueries and caps total results", () => {
    const groups: BatchSearchGroup<SearchResult>[] = [
      { query: "q1", results: [item("shared", "short"), item("only-q1", "x".repeat(40))] },
      {
        query: "q2",
        results: [item("shared", "a longer shared snippet"), item("only-q2", "y".repeat(40))]
      }
    ];
    const out = applyBatchBudget(groups, {
      mergeResults: true,
      maxTotalResults: 2,
      maxTotalSnippetChars: 200
    });
    expect(out.mergedResults).toHaveLength(2);
    expect(out.mergedResults![0]!.matchedQueries).toEqual(["q1", "q2"]);
    expect(out.mergedResults![0]!.snippet).toBe("a longer shared snippet");
    expect(out.mergedResults![1]!.matchedQueries).toEqual(["q1"]);
    expect(out.metadata.merged).toBe(true);
    expect(out.metadata.returnedResults).toBe(2);
    expect(out.metadata.droppedResults).toBe(1);
  });

  it("round-robins across queries, unions providers, and keeps the best content", () => {
    const groups: BatchSearchGroup<SearchResult>[] = [
      {
        query: "q1",
        results: [
          { ...item("shared", "short"), content: "tiny", providers: ["alpha"] },
          { ...item("q1-only", "only one"), providers: ["alpha"] }
        ]
      },
      {
        query: "q2",
        results: [
          {
            ...item("shared", "a much longer shared snippet"),
            content: "longer shared content",
            providers: ["beta"]
          },
          { ...item("q2-only", "only two"), providers: ["beta"] }
        ]
      }
    ];
    const out = applyBatchBudget(groups, {
      mergeResults: true,
      maxTotalResults: 3,
      maxTotalSnippetChars: 1_000
    });
    expect(out.mergedResults!.map((r) => r.normalizedUrl)).toEqual([
      "https://example.com/shared",
      "https://example.com/q1-only",
      "https://example.com/q2-only"
    ]);
    const shared = out.mergedResults![0]!;
    expect(shared.matchedQueries).toEqual(["q1", "q2"]);
    expect(shared.snippet).toBe("a much longer shared snippet");
    expect(shared.content).toBe("longer shared content");
    expect(shared.providers).toEqual(["alpha", "beta"]);
    expect(out.metadata.droppedResults).toBe(0);
  });

  it("caps merged results before allocating the snippet budget", () => {
    const groups: BatchSearchGroup<SearchResult>[] = [
      { query: "q1", results: [item("a1", LONG), item("a2", LONG)] },
      { query: "q2", results: [item("b1", LONG), item("b2", LONG)] }
    ];
    const out = applyBatchBudget(groups, {
      mergeResults: true,
      maxTotalResults: 2,
      maxTotalSnippetChars: 200,
      maxSnippetChars: 100
    });
    expect(out.mergedResults!.map((r) => r.normalizedUrl)).toEqual([
      "https://example.com/a1",
      "https://example.com/b1"
    ]);
    expect(out.metadata.droppedResults).toBe(2);
    expect(out.metadata.returnedResults).toBe(2);
    expect(out.metadata.snippetCharsUsed).toBeLessThanOrEqual(200);
    expect(out.metadata.snippetCharsUsed).toBe(
      out.mergedResults!.reduce((sum, r) => sum + r.snippet.length, 0)
    );
  });
});

describe("batch search REST and MCP defaults", () => {
  const fixtures: Record<string, FixtureItem[]> = {
    q1: [
      { title: "q1a", slug: "q1-a", snippet: LONG, content: LONG },
      { title: "q1b", slug: "q1-b", snippet: LONG, content: LONG }
    ],
    q2: [{ title: "shared", slug: "q1-a", snippet: `${LONG}y`, content: LONG }]
  };

  it("enforces the same hard snippet and content budgets over MCP", async () => {
    const service = fakeSearchService(fixtures);
    await withMcpClient(service, async (client) => {
      const defaults = await client.callTool({
        name: "search_many",
        arguments: { queries: ["q1"] }
      });
      const defaultBudget = (
        defaults.structuredContent as {
          budget: { snippetCap: number; totalSnippetBudget: number };
        }
      ).budget;
      expect(defaultBudget.snippetCap).toBe(500);
      expect(defaultBudget.totalSnippetBudget).toBe(8_000);

      const res = await client.callTool({
        name: "search_many",
        arguments: {
          queries: ["q1", "q2"],
          maxTotalSnippetChars: 600,
          maxSnippetChars: 200,
          maxTotalContentChars: 600
        }
      });
      const data = res.structuredContent as {
        searches: Array<{ results: Array<{ snippet: string; content?: string }> }>;
        budget: {
          snippetCharsUsed: number;
          snippetTruncated: boolean;
          contentCharsUsed: number;
          contentTruncated: boolean;
        };
      };
      const snippetTotal = data.searches
        .flatMap((s) => s.results)
        .reduce((sum, r) => sum + r.snippet.length, 0);
      const contentTotal = data.searches
        .flatMap((s) => s.results)
        .reduce((sum, r) => sum + (r.content?.length ?? 0), 0);
      expect(snippetTotal).toBeLessThanOrEqual(600);
      expect(contentTotal).toBeLessThanOrEqual(600);
      expect(data.budget.snippetCharsUsed).toBe(snippetTotal);
      expect(data.budget.snippetTruncated).toBe(true);
      expect(data.budget.contentCharsUsed).toBe(contentTotal);
      expect(data.budget.contentTruncated).toBe(true);
    });
  });

  it("merges MCP batch results and preserves per-query errors", async () => {
    const service = fakeSearchService(fixtures);
    await withMcpClient(service, async (client) => {
      const res = await client.callTool({
        name: "search_many",
        arguments: { queries: ["q1", "bad", "q2"], mergeResults: true, maxTotalResults: 5 }
      });
      const data = res.structuredContent as {
        searchId: string;
        results: Array<{ matchedQueries: string[] }>;
        searches: Array<{ query: string; errorCode: string }>;
        budget: { merged: boolean; droppedResults: number };
      };
      expect(data.searchId).toBe("search-merged");
      expect(data.results).toHaveLength(2);
      expect(data.results[0]!.matchedQueries).toEqual(["q1", "q2"]);
      expect(data.searches).toHaveLength(1);
      expect(data.searches[0]).toMatchObject({ query: "bad", errorCode: "all_providers_failed" });
      expect(data).toMatchObject({
        requestIds: ["req-q1", expect.any(String), "req-q2"],
        searches: [{ requestId: expect.any(String) }]
      });
      expect(data.budget.merged).toBe(true);
    });
  });

  it("applies compatible defaults and merge errors over REST", async () => {
    const app = makeRestApp(fakeSearchService(fixtures));

    const defaults = await app.request("/api/v1/search/many", {
      method: "POST",
      headers: REST_HEADERS,
      body: JSON.stringify({ queries: ["q1"] })
    });
    expect(defaults.status).toBe(200);
    const defaultsJson = (await defaults.json()) as {
      budget: { snippetCap: number; totalSnippetBudget: number; merged: boolean };
    };
    expect(defaultsJson.budget).toMatchObject({
      snippetCap: 500,
      totalSnippetBudget: 8_000,
      merged: false
    });

    const bounded = await app.request("/api/v1/search/many", {
      method: "POST",
      headers: REST_HEADERS,
      body: JSON.stringify({
        queries: ["q1", "q2"],
        maxTotalSnippetChars: 600,
        maxTotalContentChars: 600
      })
    });
    expect(bounded.status).toBe(200);
    const boundedJson = (await bounded.json()) as {
      searches: Array<{ results: Array<{ snippet: string; content?: string }> }>;
      budget: { snippetCharsUsed: number; contentCharsUsed: number };
    };
    const snippetTotal = boundedJson.searches
      .flatMap((s) => s.results)
      .reduce((sum, r) => sum + r.snippet.length, 0);
    const contentTotal = boundedJson.searches
      .flatMap((s) => s.results)
      .reduce((sum, r) => sum + (r.content?.length ?? 0), 0);
    expect(snippetTotal).toBeLessThanOrEqual(600);
    expect(contentTotal).toBeLessThanOrEqual(600);
    expect(boundedJson.budget.snippetCharsUsed).toBe(snippetTotal);
    expect(boundedJson.budget.contentCharsUsed).toBe(contentTotal);

    const merged = await app.request("/api/v1/search/many", {
      method: "POST",
      headers: REST_HEADERS,
      body: JSON.stringify({ queries: ["q1", "bad"], mergeResults: true, maxTotalResults: 1 })
    });
    expect(merged.status).toBe(200);
    const mergedJson = (await merged.json()) as {
      requestId: string;
      searchId: string;
      results: Array<{ normalizedUrl: string; matchedQueries: string[] }>;
      searches: Array<{ query: string; error: { code: string } }>;
      budget: { droppedResults: number };
    };
    expect(mergedJson.requestId).toBe("req-rest");
    expect(mergedJson.searchId).toBe("search-merged");
    expect(mergedJson.results).toHaveLength(1);
    expect(mergedJson.results[0]!.normalizedUrl).toBe("https://example.com/q1-a");
    expect(mergedJson.results[0]!.matchedQueries).toEqual(["q1"]);
    expect(mergedJson.searches).toHaveLength(1);
    expect(mergedJson.searches[0]).toMatchObject({
      query: "bad",
      error: { code: "all_providers_failed" }
    });
    expect(mergedJson.budget.droppedResults).toBe(1);
  });
});

it("keeps failed searches distinct across MCP sessions with matching RPC sequences", async () => {
  const service = fakeSearchService({});
  const ids = new Set<string>();
  for (let i = 0; i < 2; i++) {
    await withMcpClient(service, async (client) => {
      const res = await client.callTool({ name: "search_web", arguments: { query: "bad" } });
      expect(res.isError).toBe(true);
      const id = (res.structuredContent as { requestId?: string } | undefined)?.requestId;
      expect(id).toMatch(/^[a-f0-9-]{36}$/);
      ids.add(String(id));
    });
  }
  expect(ids.size).toBe(2);
});
