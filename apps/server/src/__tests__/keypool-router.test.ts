import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { buildRoutesFromDb, SearchService } from "../app/search-service.js";
import type { AppConfig } from "../config.js";
import { DEFAULT_CONTENT_MAX_CHARS } from "../core/normalizer.js";
import { ProviderError, SearchRequestSchema } from "../core/types.js";
import { credentials, openDatabase, providers } from "../db/index.js";
import { KeyPoolCoordinator, type CredentialCandidate } from "../keypool/coordinator.js";
import { credentialAad, KeyPoolService } from "../keypool/service.js";
import { anysearchMetadata } from "../providers/adapters/anysearch.js";
import { exaMetadata } from "../providers/adapters/exa.js";
import { keenableMetadata } from "../providers/adapters/keenable.js";
import { parallelMetadata } from "../providers/adapters/parallel.js";
import { tavilyMetadata } from "../providers/adapters/tavily.js";
import { serperMetadata } from "../providers/adapters/serper.js";
import { ProxyPool } from "../proxy/pool.js";
import { ProviderRegistry } from "../providers/registry.js";
import { TtlCache } from "../router/cache.js";
import { CircuitBreaker } from "../router/circuit.js";
import { RouterError, SearchRouter, type ProviderRoute } from "../router/router.js";
import { SecretBox } from "../security/crypto.js";

describe("KeyPoolCoordinator", () => {
  it("enforces weighted round-robin, concurrency, and RPM limits", () => {
    const pool = new KeyPoolCoordinator();
    const candidates: CredentialCandidate[] = [
      {
        id: "k1",
        providerCode: "tavily",
        alias: "k1",
        status: "active",
        weight: 2,
        rpmLimit: 2,
        maxConcurrency: 1,
        dailyQuota: null,
        monthlyQuota: null,
        cooldownUntil: null
      },
      {
        id: "k2",
        providerCode: "tavily",
        alias: "k2",
        status: "active",
        weight: 1,
        rpmLimit: 5,
        maxConcurrency: 2,
        dailyQuota: null,
        monthlyQuota: null,
        cooldownUntil: null
      }
    ];

    const l1 = pool.acquire("tavily", candidates, "l1", 60_000, 1_000);
    expect(l1?.credentialId).toBe("k1");
    // k1 maxConcurrency is 1, so next must pick k2 while l1 is held
    const l2 = pool.acquire("tavily", candidates, "l2", 60_000, 1_001);
    expect(l2?.credentialId).toBe("k2");
    pool.release("l1");
    pool.release("l2");
  });
});

describe("SearchRouter & CircuitBreaker", () => {
  it("falls back when primary fails and caches successful result", async () => {
    const circuit = new CircuitBreaker(2, 30_000);
    const cache = new TtlCache(100);
    let serperCalls = 0;

    const routes: ProviderRoute[] = [
      {
        metadata: tavilyMetadata,
        enabled: true,
        priority: 1,
        weight: 1,
        timeoutMs: 5_000,
        async execute() {
          throw new ProviderError({
            code: "upstream_unavailable",
            message: "503",
            retryable: true,
            affectsCredential: false
          });
        }
      },
      {
        metadata: serperMetadata,
        enabled: true,
        priority: 2,
        weight: 1,
        timeoutMs: 5_000,
        async execute() {
          serperCalls += 1;
          return {
            output: {
              items: [{ title: "Hit", url: "https://hit.dev", snippet: "ok" }],
              rawCount: 1
            }
          };
        }
      }
    ];

    const router = new SearchRouter(routes, { circuit, cache });
    const req = SearchRequestSchema.parse({ query: "test fallback", strategy: "fallback" });

    const r1 = await router.search(req, { requestId: "1" });
    expect(r1.cacheHit).toBe(false);
    expect(r1.providersUsed).toEqual(["serper"]);
    expect(r1.attempts).toHaveLength(2);

    const r2 = await router.search(req, { requestId: "2" });
    expect(r2.cacheHit).toBe(true);
    expect(serperCalls).toBe(1);
  });

  it("throws RouterError when all providers fail", async () => {
    const router = new SearchRouter(
      [
        {
          metadata: tavilyMetadata,
          enabled: true,
          priority: 1,
          weight: 1,
          timeoutMs: 5_000,
          async execute() {
            throw new Error("boom");
          }
        }
      ],
      { circuit: new CircuitBreaker() }
    );
    await expect(
      router.search(SearchRequestSchema.parse({ query: "fail" }), { requestId: "3" })
    ).rejects.toBeInstanceOf(RouterError);
  });

  it("auto strategy hedges with soft timeout and returns fast provider without waiting for slow one", async () => {
    const router = new SearchRouter(
      [
        {
          metadata: tavilyMetadata,
          enabled: true,
          priority: 1,
          weight: 1,
          timeoutMs: 5_000,
          async execute() {
            return {
              output: {
                items: [{ title: "Fast", url: "https://fast.dev", snippet: "ok" }],
                rawCount: 1
              }
            };
          }
        },
        {
          metadata: serperMetadata,
          enabled: true,
          priority: 2,
          weight: 1,
          timeoutMs: 5_000,
          async execute(_input, opts) {
            await new Promise((resolve) => setTimeout(resolve, 2_000));
            if (opts.signal.aborted) throw new Error("aborted");
            return {
              output: {
                items: [{ title: "Slow", url: "https://slow.dev", snippet: "slow" }],
                rawCount: 1
              }
            };
          }
        }
      ],
      { circuit: new CircuitBreaker(), autoSoftTimeoutMs: 80 }
    );

    const t0 = performance.now();
    const res = await router.search(
      SearchRequestSchema.parse({ query: "hedge", strategy: "auto" }),
      {
        requestId: "4"
      }
    );
    expect(res.providersUsed).toEqual(["tavily"]);
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it("auto strategy cascades to fallback routes when primary hedged batch fails", async () => {
    const router = new SearchRouter(
      [
        {
          metadata: tavilyMetadata,
          enabled: true,
          priority: 1,
          weight: 1,
          timeoutMs: 5_000,
          async execute() {
            throw new ProviderError({
              code: "quota_exhausted",
              message: "402",
              retryable: false,
              affectsCredential: true
            });
          }
        },
        {
          metadata: serperMetadata,
          enabled: true,
          priority: 2,
          weight: 1,
          timeoutMs: 5_000,
          async execute() {
            throw new ProviderError({
              code: "rate_limited",
              message: "429",
              retryable: true,
              affectsCredential: true
            });
          }
        },
        {
          metadata: { ...tavilyMetadata, id: "duckduckgo", name: "DuckDuckGo" },
          enabled: true,
          priority: 900,
          weight: 1,
          timeoutMs: 5_000,
          async execute() {
            return {
              output: {
                items: [{ title: "Fallback Hit", url: "https://ddg.dev", snippet: "saved" }],
                rawCount: 1
              }
            };
          }
        }
      ],
      { circuit: new CircuitBreaker(), autoMaxProviders: 2 }
    );

    const res = await router.search(
      SearchRequestSchema.parse({ query: "cascade", strategy: "auto" }),
      {
        requestId: "5"
      }
    );
    expect(res.providersUsed).toEqual(["duckduckgo"]);
    expect(res.results[0]?.title).toBe("Fallback Hit");
  });

  it.each(["auto", "parallel", "fallback"] as const)(
    "%s continues to a compatible provider when its first results are stale",
    async (strategy) => {
      const now = Date.now();
      const recent = new Date(now).toISOString();
      const stale = new Date(now - 10 * 86_400_000).toISOString();
      const compatibleRoutes = [tavilyMetadata, exaMetadata, serperMetadata].map(
        (metadata, index) => ({
          metadata,
          enabled: true,
          priority: index + 1,
          weight: 1,
          timeoutMs: 1_000,
          async execute() {
            const url = `https://example.com/${metadata.id}`;
            return {
              output: {
                items: [
                  {
                    title: metadata.name,
                    url,
                    snippet: "Result",
                    publishedAt: index < 2 ? stale : recent
                  }
                ],
                rawCount: 1
              }
            };
          }
        })
      );
      const router = new SearchRouter(compatibleRoutes, {
        circuit: new CircuitBreaker(),
        autoMaxProviders: 2,
        parallelMaxProviders: 2
      });
      const response = await router.search(
        SearchRequestSchema.parse({
          query: "today",
          strategy,
          freshness: "day",
          strictFilters: true
        }),
        { requestId: "strict-freshness-fallback" }
      );

      expect(response.results.map((result) => result.url)).toEqual(["https://example.com/serper"]);
      expect(response.attempts).toHaveLength(3);
      expect(response.ignoredFilters).toBeUndefined();
    }
  );

  it("handles soft language+freshness compound filters, news synergy, weighted RRF, timeout attempt logging, and cache subset reuse", async () => {
    const cache = new TtlCache(100);
    const circuit = new CircuitBreaker(3, 30_000);
    const seenInputs: Record<string, { language?: string | undefined }> = {};
    let exaCalls = 0;

    const router = new SearchRouter(
      [
        {
          metadata: tavilyMetadata,
          enabled: true,
          priority: 100,
          weight: 1,
          timeoutMs: 5_000,
          async execute(input) {
            seenInputs.tavily = { language: input.language };
            return {
              output: {
                items: [
                  {
                    title: "T1",
                    url: "https://t1.dev",
                    snippet: "tavily",
                    publishedAt: "2026-12-01T00:00:00Z"
                  },
                  {
                    title: "T2",
                    url: "https://t2.dev",
                    snippet: "tavily 2",
                    publishedAt: "2026-12-01T00:00:00Z"
                  },
                  {
                    title: "T3",
                    url: "https://t3.dev",
                    snippet: "tavily 3",
                    publishedAt: "2026-12-01T00:00:00Z"
                  }
                ],
                rawCount: 3
              }
            };
          }
        },
        {
          metadata: exaMetadata,
          enabled: true,
          priority: 100,
          weight: 2,
          timeoutMs: 5_000,
          async execute(input) {
            exaCalls += 1;
            seenInputs.exa = { language: input.language };
            return {
              output: {
                items: [
                  {
                    title: "E1",
                    url: "https://e1.dev",
                    snippet: "exa",
                    publishedAt: "2026-12-02T00:00:00Z"
                  },
                  {
                    title: "E2",
                    url: "https://e2.dev",
                    snippet: "exa 2",
                    publishedAt: "2026-12-02T00:00:00Z"
                  }
                ],
                rawCount: 2
              }
            };
          }
        },
        {
          metadata: anysearchMetadata,
          enabled: true,
          priority: 100,
          weight: 1,
          timeoutMs: 5_000,
          async execute() {
            return {
              output: {
                items: [{ title: "A1", url: "https://a1.dev", snippet: "any" }],
                rawCount: 1
              }
            };
          }
        }
      ],
      { circuit, cache, autoMaxProviders: 2 }
    );

    // 1. Compound language=zh + freshness=month succeeds instead of throwing 400; non-language routes do not receive language
    const compound = await router.search(
      SearchRequestSchema.parse({
        query: "Tailwind v4",
        strategy: "auto",
        language: "zh",
        freshness: "month",
        maxResults: 5
      }),
      { requestId: "compound-1" }
    );
    expect(compound.results.length).toBeGreaterThanOrEqual(4);
    expect(seenInputs.tavily?.language).toBeUndefined();
    expect(seenInputs.exa?.language).toBeUndefined();
    // Weighted RRF: exa (weight 2) outranks tavily (weight 1)
    expect(compound.results[0]?.normalizedUrl).toBe("https://e1.dev");

    // 2. Cache subset reuse: maxResults=3 reuses cached 5-result entry without calling upstream again
    const prevExaCalls = exaCalls;
    const subset = await router.search(
      SearchRequestSchema.parse({
        query: "Tailwind v4",
        strategy: "auto",
        language: "zh",
        freshness: "month",
        maxResults: 3
      }),
      { requestId: "compound-2" }
    );
    expect(subset.cacheHit).toBe(true);
    expect(subset.results).toHaveLength(3);
    expect(exaCalls).toBe(prevExaCalls);

    // 3. Cache miss when requesting more results than previously fetched
    const superset = await router.search(
      SearchRequestSchema.parse({
        query: "Tailwind v4",
        strategy: "auto",
        language: "zh",
        freshness: "month",
        maxResults: 10
      }),
      { requestId: "compound-3" }
    );
    expect(superset.cacheHit).toBe(false);
    expect(exaCalls).toBe(prevExaCalls + 1);

    // 4. intent=news allows freshness-capable Exa to run alongside Tavily in auto mode
    const newsRes = await router.search(
      SearchRequestSchema.parse({
        query: "latest AI news",
        strategy: "auto",
        intent: "news",
        freshness: "day",
        maxResults: 5
      }),
      { requestId: "news-1" }
    );
    expect(newsRes.providersUsed).toContain("tavily");
    expect(newsRes.providersUsed).toContain("exa");

    // 5. Hedged soft-timeout logs skipped timeout attempt without opening circuit breaker
    const hedgeRouter = new SearchRouter(
      [
        {
          metadata: keenableMetadata,
          enabled: true,
          priority: 90,
          weight: 2,
          timeoutMs: 5_000,
          async execute() {
            return {
              output: {
                items: [{ title: "K", url: "https://k.dev", snippet: "fast" }],
                rawCount: 1
              }
            };
          }
        },
        {
          metadata: exaMetadata,
          enabled: true,
          priority: 100,
          weight: 2,
          timeoutMs: 5_000,
          async execute(_input, opts) {
            await new Promise((r) => setTimeout(r, 1_000));
            if (opts.signal.aborted) throw new Error("aborted");
            return {
              output: {
                items: [{ title: "E", url: "https://e.dev", snippet: "slow" }],
                rawCount: 1
              }
            };
          }
        }
      ],
      { circuit: new CircuitBreaker(1, 30_000), autoSoftTimeoutMs: 50 }
    );
    const hedged = await hedgeRouter.search(
      SearchRequestSchema.parse({ query: "hedge log", strategy: "auto" }),
      { requestId: "hedge-log" }
    );
    expect(hedged.attempts).toHaveLength(2);
    expect(hedged.attempts.find((a) => a.provider === "exa")).toMatchObject({
      status: "skipped",
      errorCode: "timeout"
    });
  });

  it("maps inline site: operators to includeDomains, enforces -term exclusions, and relaxes empty Boolean queries", async () => {
    let seenTavilyInput: { query: string; includeDomains: string[] } | undefined;
    let seenKeenableQuery: string | undefined;
    let anysearchCalls = 0;

    const router = new SearchRouter(
      [
        {
          metadata: tavilyMetadata,
          enabled: true,
          priority: 100,
          weight: 1,
          timeoutMs: 5_000,
          async execute(input) {
            seenTavilyInput = { query: input.query, includeDomains: [...input.includeDomains] };
            return {
              output: {
                items: [
                  {
                    title: "Excluded",
                    url: "https://github.com/egoist/mygo-cloudmusic",
                    snippet: "wrong"
                  },
                  { title: "Melodia", url: "https://github.com/rinchao0721/Melodia", snippet: "ok" }
                ],
                rawCount: 2
              }
            };
          }
        },
        {
          metadata: keenableMetadata,
          enabled: true,
          priority: 100,
          weight: 1,
          timeoutMs: 5_000,
          async execute(input) {
            seenKeenableQuery = input.query;
            return {
              output: {
                items: [
                  {
                    title: "Keenable Melodia",
                    url: "https://github.com/rinchao0721/Melodia/tags",
                    snippet: "tags"
                  }
                ],
                rawCount: 1
              }
            };
          }
        }
      ],
      { circuit: new CircuitBreaker(), autoMaxProviders: 2 }
    );

    const inlineRes = await router.search(
      SearchRequestSchema.parse({
        query: "site:github.com/rinchao0721/Melodia -mygo-cloudmusic",
        strategy: "auto",
        maxResults: 5
      }),
      { requestId: "inline-op" }
    );
    expect(seenTavilyInput).toEqual({
      query: "rinchao0721/Melodia -mygo-cloudmusic",
      includeDomains: ["github.com"]
    });
    expect(seenKeenableQuery).toBe("site:github.com/rinchao0721/Melodia -mygo-cloudmusic");
    expect(inlineRes.results.some((r) => r.url.includes("mygo-cloudmusic"))).toBe(false);
    expect(inlineRes.results).toHaveLength(2);

    // Boolean empty-result relaxation fallback
    const relaxRouter = new SearchRouter(
      [
        {
          metadata: anysearchMetadata,
          enabled: true,
          priority: 100,
          weight: 1,
          timeoutMs: 5_000,
          async execute(input) {
            anysearchCalls += 1;
            if (input.query.includes('"')) {
              return { output: { items: [], rawCount: 0 } };
            }
            return {
              output: {
                items: [
                  { title: "Relaxed Hit", url: "https://github.com/Netease/like", snippet: "found" }
                ],
                rawCount: 1
              }
            };
          }
        }
      ],
      { circuit: new CircuitBreaker() }
    );

    const relaxedRes = await relaxRouter.search(
      SearchRequestSchema.parse({
        query: '"NeteaseCloudMusicApi" "eapi" OR "weapi"',
        strategy: "auto"
      }),
      { requestId: "relax-1" }
    );
    expect(anysearchCalls).toBe(2);
    expect(relaxedRes.results[0]?.title).toBe("Relaxed Hit");
  });

  it("cascades on insufficient minResults, enforces inline site filters, skips circuit failure on client abort, and respects includeContent", async () => {
    const circuit = new CircuitBreaker(2, 30_000);
    let fallbackCalled = false;

    const router = new SearchRouter(
      [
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
                    title: "Primary",
                    url: "https://github.com/org/repo",
                    snippet: "match",
                    content: "X".repeat(DEFAULT_CONTENT_MAX_CHARS + 500)
                  },
                  {
                    title: "Excluded",
                    url: "https://evil.example/offsite",
                    snippet: "offsite"
                  }
                ],
                rawCount: 2
              }
            };
          }
        },
        {
          metadata: anysearchMetadata,
          enabled: true,
          priority: 200,
          weight: 1,
          timeoutMs: 5_000,
          async execute() {
            fallbackCalled = true;
            return {
              output: {
                items: [
                  { title: "Fallback 1", url: "https://github.com/org/two", snippet: "two" },
                  { title: "Fallback 2", url: "https://github.com/org/three", snippet: "three" }
                ],
                rawCount: 2
              }
            };
          }
        }
      ],
      { circuit, autoMaxProviders: 1 }
    );

    const minRes = await router.search(
      SearchRequestSchema.parse({
        query: "repo site:github.com",
        strategy: "auto",
        minResults: 3,
        includeContent: false
      }),
      { requestId: "reg-1" }
    );
    expect(fallbackCalled).toBe(true);
    expect(minRes.results.every((r) => r.normalizedUrl.startsWith("https://github.com/"))).toBe(
      true
    );
    expect(minRes.results[0]?.content).toBeUndefined();

    const withContent = await router.search(
      SearchRequestSchema.parse({
        query: "repo",
        strategy: "single",
        providers: ["tavily"],
        includeContent: true
      }),
      { requestId: "reg-2" }
    );
    expect(withContent.results[0]?.content?.length).toBeLessThanOrEqual(
      DEFAULT_CONTENT_MAX_CHARS + 3
    );

    const abortRouter = new SearchRouter(
      [
        {
          metadata: tavilyMetadata,
          enabled: true,
          priority: 100,
          weight: 1,
          timeoutMs: 5_000,
          async execute(_input, opts) {
            return await new Promise((_, reject) => {
              opts.signal.addEventListener("abort", () => {
                const err = new Error("Aborted");
                err.name = "AbortError";
                reject(err);
              });
            });
          }
        }
      ],
      { circuit }
    );

    for (let i = 0; i < 3; i++) {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 5);
      await abortRouter.search(
        SearchRequestSchema.parse({ query: "abort", strategy: "single", providers: ["tavily"] }),
        { requestId: `abort-${i}`, signal: ac.signal }
      );
    }
    expect(circuit.snapshot("tavily").state).toBe("closed");
  });

  it("includes diagnostic attempts on RouterError and supports best-effort freshness relaxation vs strictFilters", async () => {
    const circuit = new CircuitBreaker();
    let seenKeenableFreshness: string | undefined = "sentinel";

    const router = new SearchRouter(
      [
        {
          metadata: tavilyMetadata,
          enabled: true,
          priority: 100,
          weight: 1,
          timeoutMs: 5_000,
          async execute() {
            throw new ProviderError({
              code: "rate_limited",
              message: "429 Too Many Requests",
              retryable: true,
              affectsCredential: true
            });
          }
        },
        {
          metadata: keenableMetadata,
          enabled: true,
          priority: 90,
          weight: 2,
          timeoutMs: 5_000,
          async execute(input) {
            seenKeenableFreshness = input.freshness;
            return {
              output: {
                items: [{ title: "Keenable Fallback", url: "https://k.dev/news", snippet: "ok" }],
                rawCount: 1
              }
            };
          }
        },
        {
          metadata: parallelMetadata,
          enabled: true,
          priority: 110,
          weight: 1,
          timeoutMs: 5_000,
          async execute() {
            return {
              output: {
                items: [{ title: "Parallel Fallback", url: "https://p.dev/news", snippet: "ok 2" }],
                rawCount: 1
              }
            };
          }
        }
      ],
      { circuit, autoMaxProviders: 2 }
    );

    const relaxed = await router.search(
      SearchRequestSchema.parse({
        query: "llm news",
        intent: "news",
        freshness: "month"
      }),
      { requestId: "fresh-relax" }
    );
    expect(relaxed.providersUsed).toEqual(["keenable", "parallel"]);
    expect(relaxed.ignoredFilters).toEqual(["freshness", "intent:news"]);
    expect(seenKeenableFreshness).toBeUndefined();

    await expect(
      router.search(
        SearchRequestSchema.parse({
          query: "llm news",
          intent: "news",
          freshness: "month",
          strictFilters: true
        }),
        { requestId: "fresh-strict" }
      )
    ).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof RouterError)) return false;
      expect(err.code).toBe("all_providers_failed");
      expect(err.details?.attempts).toHaveLength(1);
      expect(err.details?.attempts?.[0]).toMatchObject({
        provider: "tavily",
        errorCode: "rate_limited"
      });
      expect(err.details?.skippedByFilters).toEqual([
        { provider: "keenable", missing: ["intent:news", "freshness"] },
        { provider: "parallel", missing: ["intent:news", "freshness"] }
      ]);
      expect(err.details?.hint).toBeTruthy();
      return true;
    });
  });

  it("cools down optional providers on quota_exhausted and repeated rate_limited failures", async () => {
    const circuit = new CircuitBreaker(2, 30_000);
    let anysearchCalls = 0;
    let ddgCalls = 0;

    const router = new SearchRouter(
      [
        {
          metadata: anysearchMetadata,
          enabled: true,
          priority: 80,
          weight: 1,
          timeoutMs: 5_000,
          async execute() {
            anysearchCalls += 1;
            throw new ProviderError({
              code: "quota_exhausted",
              message: "402 free quota exhausted",
              retryable: false,
              affectsCredential: true
            });
          }
        },
        {
          metadata: {
            ...tavilyMetadata,
            id: "duckduckgo",
            name: "DuckDuckGo",
            credentialMode: "optional"
          },
          enabled: true,
          priority: 90,
          weight: 1,
          timeoutMs: 5_000,
          async execute() {
            ddgCalls += 1;
            throw new ProviderError({
              code: "rate_limited",
              message: "202 anti-bot challenge",
              retryable: true,
              affectsCredential: true
            });
          }
        },
        {
          metadata: keenableMetadata,
          enabled: true,
          priority: 100,
          weight: 2,
          timeoutMs: 5_000,
          async execute() {
            return {
              output: {
                items: [{ title: "Keenable OK", url: "https://k.dev/ok", snippet: "ok" }],
                rawCount: 1
              }
            };
          }
        }
      ],
      { circuit, autoMaxProviders: 1 }
    );

    // Run 1: anysearch fails with quota_exhausted -> immediately trips circuit; ddg fails once (below threshold 2) -> keenable succeeds
    const r1 = await router.search(SearchRequestSchema.parse({ query: "cooldown test" }), {
      requestId: "cd-1"
    });
    expect(r1.providersUsed).toEqual(["keenable"]);
    expect(anysearchCalls).toBe(1);
    expect(ddgCalls).toBe(1);
    expect(circuit.snapshot("anysearch").state).toBe("open");
    expect(circuit.snapshot("duckduckgo").state).toBe("closed");

    // Run 2: anysearch skipped via open circuit; ddg fails a 2nd time -> opens circuit; keenable succeeds
    const r2 = await router.search(SearchRequestSchema.parse({ query: "cooldown test 2" }), {
      requestId: "cd-2"
    });
    expect(r2.providersUsed).toEqual(["keenable"]);
    expect(anysearchCalls).toBe(1);
    expect(ddgCalls).toBe(2);
    expect(circuit.snapshot("duckduckgo").state).toBe("open");
    expect(r2.attempts.find((a) => a.provider === "anysearch")?.status).toBe("skipped");

    // Run 3: both anysearch and duckduckgo are skipped by circuit breaker
    const r3 = await router.search(SearchRequestSchema.parse({ query: "cooldown test 3" }), {
      requestId: "cd-3"
    });
    expect(r3.providersUsed).toEqual(["keenable"]);
    expect(anysearchCalls).toBe(1);
    expect(ddgCalls).toBe(2);
  });

  it("paginates cached fetch content with offset, totalLength, and nextOffset", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    try {
      const fetchCache = new TtlCache(50);
      const debug = vi.fn();
      const url = "https://example.com/long-article";
      const key = `fetch:v5:default:${createHash("sha256").update(url).digest("hex")}`;
      fetchCache.set(
        key,
        {
          url,
          title: "Long Article",
          publishedAt: "2026-12-04T08:00:00Z",
          content: "0123456789abcdefghij",
          contentType: "text/plain",
          kind: "text",
          qualityNotes: [{ code: "thin_extraction", message: "Sample warning" }],
          fetchedAt: "2026-12-05T00:00:00Z"
        },
        3_600
      );
      const service = new SearchService({
        router: new SearchRouter([], { circuit: new CircuitBreaker() }),
        db,
        fetchCache,
        registry: new ProviderRegistry([]),
        circuit: new CircuitBreaker(),
        config: { PROVIDER_TIMEOUT_MS: 5_000, SEARCH_LOG_QUERY_TEXT: true } as AppConfig,
        logger: { debug }
      });

      const page1 = await service.fetch(url, 8, undefined, 0);
      expect(page1).toMatchObject({
        url,
        title: "Long Article",
        publishedAt: "2026-12-04T08:00:00Z",
        content: "01234567",
        contentType: "text/plain",
        kind: "text",
        offset: 0,
        totalLength: 20,
        truncated: true,
        nextOffset: 8,
        cacheHit: true
      });

      const page2 = await service.fetch(url, 8, undefined, 8);
      expect(page2).toMatchObject({
        content: "89abcdef",
        offset: 8,
        totalLength: 20,
        truncated: true,
        nextOffset: 16
      });

      const page3 = await service.fetch(url, 8, undefined, 16);
      expect(page3).toMatchObject({
        content: "ghij",
        offset: 16,
        totalLength: 20,
        truncated: false,
        nextOffset: null
      });

      const document = `# Introduction\n\n${"光".repeat(510_000)}\n\n## Part Two\n\nThe target paragraph.`;
      fetchCache.set(
        key,
        { url, kind: "markdown", content: document, fetchedAt: page1.fetchedAt },
        3_600
      );
      const outline = await service.fetch(url, 8, undefined, 8, true);
      const partTwo = outline.headings?.[1];
      expect(outline).toMatchObject({
        content: "",
        offset: 0,
        totalLength: document.length,
        nextOffset: null,
        headingsTruncated: false,
        headings: [
          { level: 1, text: "Introduction", offset: 0 },
          { level: 2, text: "Part Two", offset: document.indexOf("## Part Two") }
        ]
      });
      const section = await service.fetch(url, 30, undefined, partTwo?.offset);
      expect(section).toMatchObject({
        cacheHit: true,
        content: "## Part Two\n\nThe target paragr"
      });
      expect(section.headings).toBeUndefined();

      expect(debug).toHaveBeenNthCalledWith(1, {
        event: "fetch",
        status: "success",
        cacheHit: true,
        kind: "text",
        qualityCodes: ["thin_extraction"],
        latencyMs: expect.any(Number)
      });
      await expect(service.fetch("https://127.0.0.1/", 200)).rejects.toMatchObject({
        code: "ssrf_blocked"
      });
      expect(debug).toHaveBeenLastCalledWith({
        event: "fetch",
        status: "error",
        cacheHit: false,
        errorCode: "ssrf_blocked",
        latencyMs: expect.any(Number)
      });
    } finally {
      sqlite.close();
    }
  });

  it("falls back from exhausted keys to anonymous mode and strips unsupported anonymous filters generically", async () => {
    const { sqlite, db } = openDatabase(":memory:");
    try {
      const box = new SecretBox(Buffer.alloc(32, 9).toString("base64"));
      const keyPool = new KeyPoolService(db, box);

      await db.insert(providers).values({
        code: "exa",
        enabled: true,
        priority: 100,
        weight: 2,
        timeoutMs: 5_000
      });
      await db.insert(credentials).values({
        id: "cred-1",
        providerCode: "exa",
        alias: "free-1",
        encryptedSecret: box.encrypt("exa-key-1", credentialAad("exa", "cred-1")),
        status: "active"
      });

      const proxied: boolean[] = [];
      const seenCalls: Array<{ hasCredential: boolean; freshness?: string | undefined }> = [];
      const registry = new ProviderRegistry([
        {
          metadata: exaMetadata,
          async search(input, context) {
            proxied.push(Boolean(context.proxy));
            seenCalls.push({
              hasCredential: Boolean(context.credential),
              freshness: input.freshness
            });
            if (context.credential) {
              throw new ProviderError({
                code: "quota_exhausted",
                message: "402 quota exceeded",
                retryable: false,
                affectsCredential: true
              });
            }
            if (input.freshness) {
              throw new ProviderError({
                code: "unsupported_filters",
                message: "anonymous mode does not support freshness",
                retryable: false,
                affectsCredential: false
              });
            }
            return {
              items: [{ title: "Exa Anon", url: "https://exa.ai/res", snippet: "ok" }],
              rawCount: 1
            };
          }
        }
      ]);

      const pool = new ProxyPool("https://feed.example.org", 60_000, async () => "8.8.8.8:3128");
      await pool.refresh();
      const routes = await buildRoutesFromDb(db, registry, keyPool, pool);
      const router = new SearchRouter(routes, { circuit: new CircuitBreaker() });

      // 1st search: tries key -> 402 exhausted -> marks credential exhausted -> falls back to anonymous without freshness
      const res1 = await router.search(
        SearchRequestSchema.parse({ query: "llm news", freshness: "month" }),
        { requestId: "anon-fb-1" }
      );
      expect(res1.providersUsed).toEqual(["exa"]);
      expect(res1.ignoredFilters).toEqual(["freshness"]);
      expect(seenCalls).toEqual([
        { hasCredential: true, freshness: "month" },
        { hasCredential: false, freshness: undefined }
      ]);

      const credRows = await db.select().from(credentials);
      expect(credRows[0]?.status).toBe("exhausted");

      // 2nd search: no active key remains -> enters anonymous mode directly
      const res2 = await router.search(
        SearchRequestSchema.parse({ query: "llm news 2", freshness: "week" }),
        { requestId: "anon-fb-2" }
      );
      expect(res2.providersUsed).toEqual(["exa"]);
      expect(res2.ignoredFilters).toEqual(["freshness"]);
      expect(seenCalls[2]).toEqual({ hasCredential: false, freshness: undefined });
      expect(proxied).toEqual([false, true, true]);
      expect(pool.snapshot("exa").nodes[0]?.success).toBe(2);
    } finally {
      sqlite.close();
    }
  });

  it("preserves query case in cache keys and invalidates cache on updateRoutes/updatePolicy", async () => {
    const cache = new TtlCache(50);
    let calls = 0;
    const makeRoute = (label: string): ProviderRoute => ({
      metadata: keenableMetadata,
      enabled: true,
      priority: 90,
      weight: 2,
      timeoutMs: 5_000,
      async execute(input) {
        calls += 1;
        return {
          output: {
            items: [
              { title: `${label}:${input.query}`, url: `https://k.dev/${calls}`, snippet: "ok" }
            ],
            rawCount: 1
          }
        };
      }
    });

    const router = new SearchRouter([makeRoute("v1")], { circuit: new CircuitBreaker(), cache });
    const upper = await router.search(SearchRequestSchema.parse({ query: "NodeJS Error" }), {
      requestId: "c1"
    });
    const lower = await router.search(SearchRequestSchema.parse({ query: "nodejs error" }), {
      requestId: "c2"
    });
    expect(upper.cacheHit).toBe(false);
    expect(lower.cacheHit).toBe(false);
    expect(calls).toBe(2);

    const hit = await router.search(SearchRequestSchema.parse({ query: "NodeJS   Error" }), {
      requestId: "c3"
    });
    expect(hit.cacheHit).toBe(true);
    expect(calls).toBe(2);

    router.updateRoutes([makeRoute("v2")]);
    const afterRouteUpdate = await router.search(
      SearchRequestSchema.parse({ query: "NodeJS Error" }),
      { requestId: "c4" }
    );
    expect(afterRouteUpdate.cacheHit).toBe(false);
    expect(afterRouteUpdate.results[0]?.title).toBe("v2:NodeJS Error");

    router.updatePolicy({ autoMaxProviders: 1 });
    const afterPolicyUpdate = await router.search(
      SearchRequestSchema.parse({ query: "NodeJS Error" }),
      { requestId: "c5" }
    );
    expect(afterPolicyUpdate.cacheHit).toBe(false);
  });
});
