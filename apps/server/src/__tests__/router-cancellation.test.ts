import { describe, expect, it, vi } from "vitest";
import { SearchRequestSchema, ProviderError } from "../core/types.js";
import { exaMetadata } from "../providers/adapters/exa.js";
import { serperMetadata } from "../providers/adapters/serper.js";
import { tavilyMetadata } from "../providers/adapters/tavily.js";
import { TtlCache } from "../router/cache.js";
import { CircuitBreaker } from "../router/circuit.js";
import { SearchRouter, type ProviderRoute } from "../router/router.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function route(
  metadata: ProviderRoute["metadata"],
  priority: number,
  execute: ProviderRoute["execute"]
): ProviderRoute {
  return { metadata, enabled: true, priority, weight: 1, timeoutMs: 5_000, execute };
}

function hit(url: string, title = url) {
  return {
    output: { items: [{ title, url, snippet: "snippet" }], rawCount: 1 }
  };
}

describe("SearchRouter cancellation & cache hygiene", () => {
  it("ignores late hedged writes when a provider ignores the soft-timeout abort", async () => {
    let slowResolutions = 0;
    const router = new SearchRouter(
      [
        route(tavilyMetadata, 1, async () => hit("https://fast.dev")),
        route(serperMetadata, 2, async () => {
          // Deliberately ignores opts.signal and resolves after the soft-timeout.
          await sleep(250);
          slowResolutions += 1;
          return hit("https://slow.dev/only");
        })
      ],
      { circuit: new CircuitBreaker(), autoSoftTimeoutMs: 60 }
    );

    const res = await router.search(
      SearchRequestSchema.parse({ query: "hedged late write", strategy: "auto" }),
      { requestId: "late-hedge" }
    );

    expect(slowResolutions).toBe(0);
    expect(res.results.map((r) => r.url)).toEqual(["https://fast.dev"]);
    expect(res.providersUsed).toEqual(["tavily"]);
    expect(res.attempts.filter((a) => a.provider === "serper")).toEqual([
      expect.objectContaining({
        provider: "serper",
        status: "skipped",
        errorCode: "timeout",
        errorMessage: "Aborted by hedged soft-timeout"
      })
    ]);
    const attemptsAfterRace = res.attempts.length;

    // Let the cancelled provider finish; it must not append attempts/providers/lists
    // to the already-returned response.
    await sleep(400);
    await vi.waitFor(() => expect(slowResolutions).toBe(1));
    expect(res.attempts).toHaveLength(attemptsAfterRace);
    expect(res.attempts.filter((a) => a.provider === "serper")).toHaveLength(1);
    expect(res.providersUsed).toEqual(["tavily"]);
    expect(res.results.map((r) => r.url)).toEqual(["https://fast.dev"]);
    expect(res.status).toBe("success");
  });

  it("discards a late success after caller cancellation instead of recording an attempt", async () => {
    let slowResolutions = 0;
    const router = new SearchRouter(
      [
        route(exaMetadata, 1, async () => {
          // Ignores the caller abort signal; resolves after the caller gave up.
          await sleep(150);
          slowResolutions += 1;
          return hit("https://late.dev");
        }),
        route(serperMetadata, 2, async () => hit("https://never.dev"))
      ],
      { circuit: new CircuitBreaker() }
    );

    const controller = new AbortController();
    const pending = router.search(
      SearchRequestSchema.parse({ query: "caller cancellation", strategy: "fallback" }),
      { requestId: "caller-abort", signal: controller.signal }
    );
    setTimeout(() => controller.abort(), 40);

    const res = await pending;
    await vi.waitFor(() => expect(slowResolutions).toBe(1));
    expect(res.attempts).toEqual([]);
    expect(res.providersUsed).toEqual([]);
    expect(res.results).toEqual([]);
    expect(res.status).toBe("empty");
  });

  it("returns no historic attempts on cache hits but preserves partial status", async () => {
    const cache = new TtlCache(100);
    const router = new SearchRouter(
      [
        route(tavilyMetadata, 1, async () => ({
          ...hit("https://cached.dev"),
          credentialId: "cred-live-abc"
        })),
        route(serperMetadata, 2, async () => {
          throw new ProviderError({
            code: "upstream_unavailable",
            message: "503",
            retryable: true,
            affectsCredential: false
          });
        })
      ],
      { circuit: new CircuitBreaker(5, 30_000), cache }
    );
    const req = SearchRequestSchema.parse({ query: "partial cache", strategy: "parallel" });

    const first = await router.search(req, { requestId: "cache-1" });
    expect(first.cacheHit).toBe(false);
    expect(first.status).toBe("partial");
    expect(first.attempts.some((a) => a.credentialId === "cred-live-abc")).toBe(true);

    const second = await router.search(req, { requestId: "cache-2" });
    expect(second.cacheHit).toBe(true);
    expect(second.attempts).toEqual([]);
    expect(second.status).toBe("partial");
    expect(second.providersUsed).toEqual(["tavily"]);
    expect(second.results.map((r) => r.url)).toEqual(["https://cached.dev"]);
    expect(JSON.stringify(second)).not.toContain("cred-live-abc");
  });

  it("clears the hedged soft-timeout timer once the batch settles", async () => {
    const softTimeoutMs = 4_321;
    const setSpy = vi.spyOn(globalThis, "setTimeout");
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    try {
      const router = new SearchRouter(
        [
          route(tavilyMetadata, 1, async () => hit("https://one.dev")),
          route(serperMetadata, 2, async () => hit("https://two.dev"))
        ],
        { circuit: new CircuitBreaker(), autoSoftTimeoutMs: softTimeoutMs }
      );

      const res = await router.search(
        SearchRequestSchema.parse({ query: "soft timer cleanup", strategy: "auto" }),
        { requestId: "timer" }
      );
      expect(res.providersUsed).toEqual(["tavily", "serper"]);

      const timerCallIndex = setSpy.mock.calls.findIndex(
        (args) => args[1] === softTimeoutMs && typeof args[0] === "function"
      );
      expect(timerCallIndex).toBeGreaterThanOrEqual(0);
      const softTimerHandle = setSpy.mock.results[timerCallIndex]?.value;
      expect(softTimerHandle).toBeDefined();
      expect(clearSpy.mock.calls.some((args) => args[0] === softTimerHandle)).toBe(true);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });
});

it("can seek one additional source for weak developer evidence, then cache the improved ranking", async () => {
  const routes = [
    route(tavilyMetadata, 1, async () => hit("https://example.org/weather", "Weather")),
    route(serperMetadata, 2, async () =>
      hit("https://nodejs.org/api/errors.html", "Node.js error ERR_INVALID_IP_ADDRESS")
    ),
    route(exaMetadata, 3, async () => hit("https://example.com", "Other"))
  ];
  const router = new SearchRouter(routes, {
    circuit: new CircuitBreaker(),
    autoMaxProviders: 1,
    autoRefine: false,
    cache: new TtlCache()
  });
  const input = SearchRequestSchema.parse({
    query: "Node.js error ERR_INVALID_IP_ADDRESS",
    maxResults: 1
  });
  const normal = await router.search(input, { requestId: "baseline" });
  expect(normal.attempts).toHaveLength(1);
  router.updatePolicy({ qualityRouting: true });
  const quality = await router.search(input, { requestId: "quality" });
  expect(quality.attempts).toHaveLength(2);
  expect(quality.results[0]?.url).toContain("nodejs.org");
  const cached = await router.search(input, { requestId: "cached" });
  expect(cached.cacheHit).toBe(true);
  expect(cached.results).toEqual(quality.results);
});

it("does not let an older in-flight request repopulate the cache after route updates", async () => {
  let complete!: (value: ReturnType<typeof hit>) => void;
  const router = new SearchRouter(
    [
      route(
        tavilyMetadata,
        1,
        async () =>
          new Promise((resolve) => {
            complete = resolve;
          })
      )
    ],
    { circuit: new CircuitBreaker(), cache: new TtlCache() }
  );
  const input = SearchRequestSchema.parse({ query: "deployment change", maxResults: 1 });
  const previous = router.search(input, { requestId: "old" });
  router.updateRoutes([route(exaMetadata, 1, async () => hit("https://fresh.dev"))]);
  complete(hit("https://prior.dev"));
  await previous;
  const next = await router.search(input, { requestId: "new" });
  expect(next.cacheHit).toBe(false);
  expect(next.providersUsed).toEqual(["exa"]);
});
