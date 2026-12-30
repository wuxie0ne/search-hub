import { describe, expect, it, vi } from "vitest";
import { ProviderError, SearchRequestSchema } from "../core/types.js";
import { serperMetadata } from "../providers/adapters/serper.js";
import { tavilyMetadata } from "../providers/adapters/tavily.js";
import { CircuitBreaker } from "../router/circuit.js";
import { SearchRouter, type ProviderRoute } from "../router/router.js";

function route(
  metadata: ProviderRoute["metadata"],
  priority: number,
  execute: ProviderRoute["execute"]
): ProviderRoute {
  return { metadata, enabled: true, priority, weight: 1, timeoutMs: 5_000, execute };
}

function hit(url: string, title = url) {
  return { output: { items: [{ title, url, snippet: "snippet" }], rawCount: 1 } };
}

const errorQuery = () =>
  SearchRequestSchema.parse({
    query: "Node.js error ERR_INVALID_IP_ADDRESS",
    strategy: "auto",
    maxResults: 5
  });

describe("SearchRouter smart search compensation", () => {
  it("retries once with a precise complementary query and marks the attempt", async () => {
    const queries: string[] = [];
    const router = new SearchRouter(
      [
        route(tavilyMetadata, 1, async () => hit("https://example.org/weather", "Weather")),
        route(serperMetadata, 2, async (input) => {
          queries.push(input.query);
          return hit("https://nodejs.org/api/errors.html", "Node.js error ERR_INVALID_IP_ADDRESS");
        })
      ],
      { circuit: new CircuitBreaker(), autoMaxProviders: 1 }
    );

    const res = await router.search(errorQuery(), { requestId: "refine-once" });

    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(/err_invalid_ip_address/i);
    expect(res.attempts).toHaveLength(2);
    expect(res.attempts[0]).toMatchObject({ provider: "tavily", status: "success" });
    expect(res.attempts[1]).toMatchObject({
      provider: "serper",
      status: "success",
      refinement: true
    });
    // Initial success is preserved and fused with the refined evidence.
    expect(res.providersUsed).toEqual(["tavily", "serper"]);
    expect(res.results.some((item) => item.url.includes("nodejs.org"))).toBe(true);
  });

  it("leaves ordinary generic searches untouched", async () => {
    let refinementCalls = 0;
    const router = new SearchRouter(
      [
        route(tavilyMetadata, 1, async () =>
          hit("https://example.com/pizza", "Best pizza in Naples")
        ),
        route(serperMetadata, 2, async () => {
          refinementCalls += 1;
          return hit("https://other.example/pizza", "Pizza");
        })
      ],
      { circuit: new CircuitBreaker(), autoMaxProviders: 1 }
    );

    const res = await router.search(SearchRequestSchema.parse({ query: "best pizza in naples" }), {
      requestId: "generic"
    });
    expect(refinementCalls).toBe(0);
    expect(res.attempts).toHaveLength(1);
  });

  it("can be disabled per router and toggled through updatePolicy", async () => {
    let calls = 0;
    const router = new SearchRouter(
      [
        route(tavilyMetadata, 1, async () => hit("https://example.org/weather", "Weather")),
        route(serperMetadata, 2, async () => {
          calls += 1;
          return hit("https://nodejs.org/api/errors.html", "Node.js error ERR_INVALID_IP_ADDRESS");
        })
      ],
      { circuit: new CircuitBreaker(), autoMaxProviders: 1, autoRefine: false }
    );

    const off = await router.search(errorQuery(), { requestId: "off" });
    expect(calls).toBe(0);
    expect(off.attempts).toHaveLength(1);

    router.updatePolicy({ autoRefine: true });
    const on = await router.search(errorQuery(), { requestId: "on" });
    expect(calls).toBe(1);
    expect(on.attempts.some((attempt) => (attempt as { refinement?: boolean }).refinement)).toBe(
      true
    );

    router.updatePolicy({ autoRefine: false });
    const again = await router.search(errorQuery(), { requestId: "off-again" });
    expect(again.attempts).toHaveLength(1);
    expect(calls).toBe(1);
  });

  it("does not trip the circuit, keeps operators, and never exceeds two extra calls", async () => {
    const circuit = new CircuitBreaker(1, 60_000);
    const queries: string[] = [];
    const router = new SearchRouter(
      [
        route(tavilyMetadata, 1, async () => hit("https://react.dev/generic", "Generic page")),
        route(serperMetadata, 2, async (input) => {
          expect(input.includeDomains).toContain("react.dev");
          expect(input.excludeDomains).toContain("example.com");
          queries.push(input.query);
          throw new ProviderError({
            code: "bad_response",
            message: "broken upstream",
            retryable: true,
            affectsCredential: false
          });
        }),
        route({ ...serperMetadata, id: "other" }, 3, async (input) => {
          expect(input.includeDomains).toContain("react.dev");
          expect(input.excludeDomains).toContain("example.com");
          queries.push(input.query);
          throw new Error("Unavailable");
        })
      ],
      { circuit, autoMaxProviders: 1 }
    );

    const res = await router.search(
      SearchRequestSchema.parse({
        query: 'React 19 "use client" docs site:react.dev -site:example.com -legacy',
        strategy: "auto"
      }),
      { requestId: "operators" }
    );

    expect(queries.length).toBe(2);
    for (const query of queries) {
      expect(query).not.toContain("site:");
      expect(query).toContain("-legacy");
    }
    expect(
      res.attempts.filter((attempt) => (attempt as { refinement?: boolean }).refinement)
    ).toHaveLength(2);
    expect(res.attempts.filter((attempt) => attempt.provider === "serper")).toHaveLength(1);
    expect(circuit.snapshot("serper")).toEqual({ state: "closed", consecutiveFailures: 0 });
    // Initial success survives even though every refinement attempt failed.
    expect(res.providersUsed).toEqual(["tavily"]);
    expect(res.results.some((item) => item.url.includes("react.dev/generic"))).toBe(true);
  });
});

it("shares the two-call budget with quality routing and stays within token scope", async () => {
  const calls: string[] = [];
  const routes = ["first", "second", "third", "fourth", "denied"].map((id, i) =>
    route({ ...tavilyMetadata, id }, i, async () => {
      calls.push(id);
      return hit("https://" + id + ".example/unrelated", "Weather forecast");
    })
  );
  const router = new SearchRouter(routes, {
    circuit: new CircuitBreaker(),
    qualityRouting: true,
    autoMaxProviders: 1
  });
  const result = await router.search(errorQuery(), {
    requestId: "both",
    allowedProviders: ["first", "second", "third", "fourth"]
  });
  expect(calls).toEqual(["first", "second", "third"]);
  expect(result.attempts).toHaveLength(3);
  const restricted = await router.search(errorQuery(), {
    requestId: "restricted",
    allowedProviders: ["denied"]
  });
  expect(restricted.providersUsed).toEqual(["denied"]);
});

it("bounds a slow quality probe even when the upstream ignores cancellation", async () => {
  vi.useFakeTimers();
  try {
    let release!: () => void;
    let probeSignal: AbortSignal | undefined;
    const block = new Promise<void>((resolve) => {
      release = resolve;
    });
    const router = new SearchRouter(
      [
        route(tavilyMetadata, 1, async () => hit("https://example.org/weather", "Weather")),
        route(serperMetadata, 2, async (_input, options) => {
          probeSignal = options.signal;
          await block;
          return hit("https://nodejs.org/api/errors.html", "ERR_INVALID_IP_ADDRESS");
        })
      ],
      { circuit: new CircuitBreaker(), autoMaxProviders: 1, qualityRouting: true }
    );
    const pending = router.search(errorQuery(), { requestId: "deadline" });
    await vi.advanceTimersByTimeAsync(1799);
    expect(probeSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(probeSignal?.aborted).toBe(true);
    const result = await pending;
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(result.providersUsed).toEqual(["tavily"]);
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts[1]).toMatchObject({
      phase: "quality",
      calls: 1,
      cancelReason: "followUpDeadline"
    });
    expect(router.concurrency).toEqual({ active: 0, queued: 0 });
  } finally {
    vi.useRealTimers();
  }
});
