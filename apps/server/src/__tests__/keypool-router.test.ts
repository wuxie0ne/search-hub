import { describe, expect, it } from "vitest";
import { ProviderError, SearchRequestSchema } from "../core/types.js";
import { KeyPoolCoordinator, type CredentialCandidate } from "../keypool/coordinator.js";
import { tavilyMetadata } from "../providers/adapters/tavily.js";
import { serperMetadata } from "../providers/adapters/serper.js";
import { TtlCache } from "../router/cache.js";
import { CircuitBreaker } from "../router/circuit.js";
import { RouterError, SearchRouter, type ProviderRoute } from "../router/router.js";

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
    const res = await router.search(SearchRequestSchema.parse({ query: "hedge", strategy: "auto" }), {
      requestId: "4"
    });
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

    const res = await router.search(SearchRequestSchema.parse({ query: "cascade", strategy: "auto" }), {
      requestId: "5"
    });
    expect(res.providersUsed).toEqual(["duckduckgo"]);
    expect(res.results[0]?.title).toBe("Fallback Hit");
  });
});
