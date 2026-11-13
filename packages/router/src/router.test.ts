import { describe, expect, it, vi } from "vitest";

import {
  ProviderError,
  SearchRequestSchema,
  type ProviderMetadata,
  type ProviderSearchResponse
} from "@searchhub/provider-contract";

import {
  MemoryCircuitCoordinator,
  MemorySearchCache,
  SearchRouter,
  type ProviderRoute
} from "./index.js";

function metadata(
  id: string,
  supportedFreshness = true,
  capabilities: ProviderMetadata["capabilities"] = ["web_search"]
): ProviderMetadata {
  return {
    id,
    name: id,
    description: id,
    credentialMode: "required",
    capabilities,
    supportedFilters: {
      language: false,
      region: false,
      freshness: supportedFreshness,
      includeDomains: false,
      excludeDomains: false,
      pagination: false
    },
    maxResults: 10,
    protocol: "rest",
    implementationStatus: "simulated"
  };
}

function result(
  provider: string,
  rank: number,
  url = `https://${provider}.example.com/page-${rank}`
) {
  return {
    id: `${provider}-${rank}`,
    title: `${provider} ${rank}`,
    url,
    snippet: "snippet",
    domain: `${provider}.example.com`,
    provider,
    providerRank: rank
  };
}

function response(provider: string, count = 1, urls?: string[]): ProviderSearchResponse {
  const results = Array.from({ length: count }, (_, index) => {
    const raw = result(provider, index + 1, urls?.[index]);
    return { title: raw.title, url: raw.url, snippet: raw.snippet };
  });
  return { results, rawResultCount: results.length };
}

function route(
  provider: string,
  execute: ProviderRoute["execute"],
  priority = 1,
  supportedFreshness = true
): ProviderRoute {
  return {
    metadata: metadata(provider, supportedFreshness),
    enabled: true,
    priority,
    weight: 1,
    execute
  };
}

describe("SearchRouter", () => {
  it("falls back after an upstream failure", async () => {
    const second = vi.fn(async (): Promise<ProviderSearchResponse> => response("second"));
    const router = new SearchRouter({
      routes: [
        route(
          "first",
          async () => {
            throw new ProviderError({
              code: "upstream_unavailable",
              message: "down",
              retryable: false,
              affectsCredential: false
            });
          },
          1
        ),
        route("second", second, 2)
      ]
    });
    const output = await router.search(
      SearchRequestSchema.parse({ query: "q", strategy: "fallback", minResults: 1 }),
      { requestId: "r" }
    );
    expect(output.providersUsed).toEqual(["first", "second"]);
    expect(output.results[0]?.provider).toBe("second");
    expect(second).toHaveBeenCalledOnce();
  });

  it("falls back on an empty successful response and insufficient results", async () => {
    const router = new SearchRouter({
      routes: [
        route("empty", async () => response("empty", 0), 1),
        route("one", async () => response("one", 1), 2),
        route("three", async () => response("three", 3), 3)
      ]
    });
    const output = await router.search(
      SearchRequestSchema.parse({ query: "q", strategy: "fallback", minResults: 2 }),
      { requestId: "r" }
    );
    expect(output.providersUsed).toEqual(["empty", "one", "three"]);
    expect(output.results).toHaveLength(3);
  });

  it("merges parallel providers with URL deduplication and RRF", async () => {
    const router = new SearchRouter({
      routes: [
        route("a", async () =>
          response("a", 2, ["https://same.example.com/x", "https://a.example.com"])
        ),
        route("b", async () =>
          response("b", 2, ["https://same.example.com/x?utm_source=test", "https://b.example.com"])
        )
      ],
      parallelMaxProviders: 2
    });
    const output = await router.search(
      SearchRequestSchema.parse({ query: "q", strategy: "parallel", maxResults: 10 }),
      { requestId: "r" }
    );
    expect(output.results).toHaveLength(3);
    expect(output.results[0]?.providerCount).toBe(2);
    expect(output.results[0]?.sources).toHaveLength(2);
    expect(output.deduplicatedCount).toBe(1);
  });

  it("returns partial parallel success", async () => {
    const router = new SearchRouter({
      routes: [
        route("good", async () => response("good")),
        route("bad", async () => {
          throw new Error("bad");
        })
      ],
      parallelMaxProviders: 2
    });
    const output = await router.search(
      SearchRequestSchema.parse({ query: "q", strategy: "parallel" }),
      { requestId: "r" }
    );
    expect(output.results).toHaveLength(1);
    expect(output.attempts.find((attempt) => attempt.provider === "bad")?.status).toBe("failure");
  });

  it("errors when explicit filters exclude every compatible provider", async () => {
    const router = new SearchRouter({
      routes: [route("old", async () => response("old"), 1, false)]
    });
    await expect(
      router.search(SearchRequestSchema.parse({ query: "q", freshness: "day" }), { requestId: "r" })
    ).rejects.toMatchObject({ code: "unsupported_filters" });
  });

  it("serves a cache hit without calling a provider", async () => {
    const execute = vi.fn(async () => response("a"));
    const router = new SearchRouter({
      routes: [route("a", execute)],
      cache: new MemorySearchCache()
    });
    const request = SearchRequestSchema.parse({
      query: "cache me",
      strategy: "single",
      providers: ["a"]
    });
    const first = await router.search(request, { requestId: "r1" });
    const second = await router.search(request, { requestId: "r2" });
    expect(first.cacheHit).toBe(false);
    expect(second.cacheHit).toBe(true);
    expect(execute).toHaveBeenCalledOnce();
  });

  it("treats a successful empty search as valid and caches it", async () => {
    const execute = vi.fn(async () => response("empty", 0));
    const router = new SearchRouter({
      routes: [route("empty", execute)],
      cache: new MemorySearchCache(),
      emptyResultTtlSeconds: 30
    });
    const request = SearchRequestSchema.parse({
      query: "intentional no results",
      strategy: "single",
      providers: ["empty"]
    });
    const first = await router.search(request, { requestId: "e1" });
    const second = await router.search(request, { requestId: "e2" });
    expect(first.results).toEqual([]);
    expect(first.attempts[0]?.status).toBe("empty");
    expect(second.cacheHit).toBe(true);
    expect(execute).toHaveBeenCalledOnce();
  });

  it("opens a circuit after the failure threshold", async () => {
    const circuit = new MemoryCircuitCoordinator(1, 30_000);
    const router = new SearchRouter({
      routes: [
        route("down", async () => {
          throw new Error("down");
        })
      ],
      circuit
    });
    const request = SearchRequestSchema.parse({
      query: "q",
      strategy: "single",
      providers: ["down"]
    });
    await expect(router.search(request, { requestId: "r1" })).rejects.toMatchObject({
      code: "all_providers_failed"
    });
    await expect(router.search(request, { requestId: "r2" })).rejects.toMatchObject({
      code: "circuit_open"
    });
  });

  it("propagates cancellation", async () => {
    const controller = new AbortController();
    const router = new SearchRouter({
      routes: [
        route("slow", async (_input, options) => {
          controller.abort();
          if (options.signal.aborted) throw new DOMException("cancelled", "AbortError");
          return response("slow");
        })
      ]
    });
    await expect(
      router.search(
        SearchRequestSchema.parse({ query: "q", strategy: "single", providers: ["slow"] }),
        { requestId: "r", signal: controller.signal }
      )
    ).rejects.toMatchObject({ code: "request_cancelled" });
  });
});
