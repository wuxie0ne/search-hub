import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import {
  ProviderError,
  ProviderSearchInputSchema,
  type ProviderContext,
  type ProviderSearchInput
} from "@searchhub/provider-contract";

import {
  BochaAdapter,
  ExaAdapter,
  JinaAdapter,
  MetasoAdapter,
  ParallelAdapter,
  PROVIDER_CATALOG,
  SerperAdapter,
  TavilyAdapter,
  ZhipuAdapter,
  classifyHttpFailure,
  createProviderRegistry,
  parseRetryAfter,
  validateProviderEndpoint
} from "./index.js";

type MockCall = { url: string; init: RequestInit };
type FixtureMap = Record<string, unknown>;
let fixtures: FixtureMap;

function input(overrides: Partial<ProviderSearchInput> = {}): ProviderSearchInput {
  return ProviderSearchInputSchema.parse({
    query: "test query",
    intent: "general",
    maxResults: 5,
    includeDomains: [],
    excludeDomains: [],
    ...overrides
  });
}

function context(overrides: Partial<ProviderContext> = {}): ProviderContext {
  return {
    credential: "fake-provider-key",
    timeoutMs: 2_000,
    signal: new AbortController().signal,
    requestId: "request-1",
    ...overrides
  };
}

function mockFetch(payload: unknown, calls: MockCall[], status = 200): typeof fetch {
  return (async (url: URL | RequestInfo, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json" }
    });
  }) as typeof fetch;
}

describe("provider catalog and registry", () => {
  it("registers exactly 26 unique providers", () => {
    expect(PROVIDER_CATALOG).toHaveLength(26);
    expect(new Set(PROVIDER_CATALOG.map((provider) => provider.id)).size).toBe(26);
    expect(createProviderRegistry().listAdapters()).toHaveLength(26);
  });

  it("keeps standard and coding plan credentials separate", () => {
    const ids = PROVIDER_CATALOG.map((provider) => provider.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "moonshot",
        "moonshot-cn",
        "zhipu",
        "zhipu-coding",
        "zai",
        "zai-coding"
      ])
    );
  });
});

describe.each([
  ["bocha", BochaAdapter],
  ["jina", JinaAdapter],
  ["serper", SerperAdapter],
  ["tavily", TavilyAdapter],
  ["exa", ExaAdapter],
  ["parallel", ParallelAdapter],
  ["metaso", MetasoAdapter],
  ["zhipu", ZhipuAdapter]
] as const)("%s adapter contract", (providerId, Adapter) => {
  beforeAll(async () => {
    fixtures = JSON.parse(
      await readFile(resolve("tests/fixtures/provider/responses.json"), "utf8")
    ) as FixtureMap;
  });

  it("maps a fixture response into the unified provider result", async () => {
    const calls: MockCall[] = [];
    const adapter = new Adapter(mockFetch(fixtures[providerId], calls));
    const response = await adapter.search(input({ maxResults: 3 }), context());
    expect(calls).toHaveLength(1);
    expect(response.rawResultCount).toBe(1);
    expect(response.results).toHaveLength(1);
    expect(response.results[0]?.url).toMatch(/^https:\/\//);
    expect(response.results[0]?.title).toContain("result");
  });

  it("preserves an empty payload as a successful empty search", async () => {
    const emptyPayloads: Record<string, unknown> = {
      bocha: { code: 200, data: { webPages: { value: [] } } },
      jina: { code: 200, status: 20000, data: [] },
      serper: { organic: [] },
      tavily: { results: [] },
      exa: { results: [] },
      parallel: { results: [] },
      metaso: { webpages: [] },
      zhipu: { code: 200, search_result: [] }
    };
    const adapter = new Adapter(mockFetch(emptyPayloads[providerId], []));
    await expect(adapter.search(input(), context())).resolves.toMatchObject({
      results: [],
      rawResultCount: 0
    });
  });

  it("classifies HTTP 429 with Retry-After", async () => {
    const adapter = new Adapter(mockFetch({ error: "slow down" }, [], 429));
    const error = await adapter.search(input(), context()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ code: "rate_limited", httpStatus: 429, affectsCredential: true });
  });
});

describe("request security and errors", () => {
  it("does not accept endpoints with credentials, query strings, or fragments", () => {
    expect(() => validateProviderEndpoint("https://user:secret@example.com/search")).toThrow();
    expect(() => validateProviderEndpoint("https://example.com/search?key=secret")).toThrow();
    expect(() => validateProviderEndpoint("https://example.com/search#secret")).toThrow();
    expect(validateProviderEndpoint("https://example.com/search").href).toBe(
      "https://example.com/search"
    );
  });

  it("builds domain filters into Serper rather than silently dropping them", async () => {
    const calls: MockCall[] = [];
    const adapter = new SerperAdapter(mockFetch(fixtures.serper, calls));
    await adapter.search(
      input({
        includeDomains: ["example.com"],
        excludeDomains: ["spam.example"],
        freshness: "week"
      }),
      context()
    );
    const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
    expect(body.q).toContain("site:example.com");
    expect(body.q).toContain("-site:spam.example");
    expect(body.tbs).toBe("qdr:w");
  });

  it("rejects an explicit filter the adapter does not support", async () => {
    const adapter = new BochaAdapter(mockFetch(fixtures.bocha, []));
    await expect(adapter.search(input({ language: "en" }), context())).rejects.toMatchObject({
      code: "unsupported_filter"
    });
  });

  it("classifies status codes and Retry-After consistently", () => {
    expect(classifyHttpFailure(401)).toMatchObject({
      code: "invalid_credential",
      affectsCredential: true
    });
    expect(classifyHttpFailure(403)).toMatchObject({ code: "forbidden" });
    expect(classifyHttpFailure(402)).toMatchObject({ code: "quota_exhausted" });
    expect(classifyHttpFailure(503)).toMatchObject({
      code: "upstream_unavailable",
      retryable: true
    });
    expect(parseRetryAfter("2", 0)).toBe(2_000);
  });

  it("redacts credential echoes from upstream error details", async () => {
    const adapter = new TavilyAdapter(mockFetch({ error: "bad fake-provider-key" }, [], 401));
    const error = await adapter.search(input(), context()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as Error).message).not.toContain("fake-provider-key");
    expect((error as Error).message).toContain("[REDACTED]");
  });

  it("classifies an aborted timeout without changing credential state", async () => {
    const timeoutFetch = (async () => {
      throw new DOMException("timed out", "TimeoutError");
    }) as typeof fetch;
    await expect(new TavilyAdapter(timeoutFetch).search(input(), context())).rejects.toMatchObject({
      code: "timeout",
      affectsCredential: false
    });
  });
});
