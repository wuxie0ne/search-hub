import { TtlCache } from "../router/cache.js";
import { describe, expect, it } from "vitest";
import { SearchRequestSchema } from "../core/types.js";
import { tavilyMetadata } from "../providers/adapters/tavily.js";
import { CircuitBreaker } from "../router/circuit.js";
import { SearchRouter, type ProviderRoute } from "../router/router.js";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !condition(); i += 1) await tick();
  if (!condition()) throw new Error("condition not met in time");
}

function route(execute: ProviderRoute["execute"]): ProviderRoute {
  return {
    metadata: tavilyMetadata,
    enabled: true,
    priority: 1,
    weight: 1,
    timeoutMs: 5_000,
    execute
  };
}

function hit(url: string) {
  return { output: { items: [{ title: url, url, snippet: "snippet" }], rawCount: 1 } };
}

function request(query: string) {
  return SearchRequestSchema.parse({
    query,
    strategy: "single",
    providers: ["tavily"],
    maxResults: 5
  });
}

function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe("SearchRouter upstream concurrency limit", () => {
  it("bounds concurrent route.execute calls to searchConcurrency", async () => {
    let inFlight = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const router = new SearchRouter(
      [
        route(async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise<void>((resolve) => releases.push(resolve));
          inFlight -= 1;
          return hit("https://bounded.dev/page");
        })
      ],
      { circuit: new CircuitBreaker(), searchConcurrency: 1 }
    );

    const searches = ["a", "b", "c"].map((suffix) =>
      router.search(request(`bounded ${suffix}`), { requestId: suffix })
    );

    await waitFor(() => releases.length === 1);
    expect(inFlight).toBe(1);
    expect(router.concurrency).toEqual({ active: 1, queued: 2 });

    const drive = (async () => {
      for (let i = 0; i < 3; i += 1) {
        await waitFor(() => releases.length > 0);
        releases.shift()?.();
        await tick();
      }
    })();

    const results = await Promise.all(searches);
    await drive;
    expect(peak).toBe(1);
    expect(results).toHaveLength(3);
    expect(router.concurrency).toEqual({ active: 0, queued: 0 });
  });

  it("does not trip the circuit when a queued call is aborted by the caller", async () => {
    const circuit = new CircuitBreaker(1, 1_000);
    const held = gate();
    const router = new SearchRouter(
      [
        route(async () => {
          await held.promise;
          return hit("https://held.dev");
        })
      ],
      { circuit, searchConcurrency: 1 }
    );

    const first = router.search(request("first hold"), { requestId: "first" });
    await waitFor(
      () => circuit.snapshot("tavily").state === "closed" && router.concurrency.active === 1
    );

    const controller = new AbortController();
    const queued = router.search(request("second queued"), {
      requestId: "second",
      signal: controller.signal
    });
    await waitFor(() => router.concurrency.queued === 1);

    controller.abort();
    const aborted = await queued;
    expect(aborted.attempts).toEqual([]);
    expect(aborted.providersUsed).toEqual([]);
    expect(aborted.results).toEqual([]);
    expect(aborted.status).toBe("empty");
    // Queue pressure must not be recorded as a provider failure.
    expect(circuit.snapshot("tavily")).toEqual({ state: "closed", consecutiveFailures: 0 });

    held.open();
    const completed = await first;
    expect(completed.providersUsed).toEqual(["tavily"]);
    expect(circuit.snapshot("tavily")).toEqual({ state: "closed", consecutiveFailures: 0 });

    // The freed slot is still usable and no half_open probe was burned.
    const after = await router.search(request("third after"), { requestId: "third" });
    expect(after.attempts[0]).toMatchObject({ provider: "tavily", status: "success" });
    expect(circuit.snapshot("tavily").state).toBe("closed");
  });

  it("coalesces concurrent identical searches and hides duplicate attempts", async () => {
    let calls = 0;
    const held = gate();
    const router = new SearchRouter(
      [
        route(async () => {
          calls += 1;
          await held.promise;
          return hit("https://singleflight.dev");
        })
      ],
      { circuit: new CircuitBreaker() }
    );

    const input = request("singleflight");
    const leader = router.search(input, { requestId: "leader" });
    const follower = router.search(input, { requestId: "follower" });
    await waitFor(() => calls === 1);
    held.open();

    const [a, b] = await Promise.all([leader, follower]);
    expect(calls).toBe(1);
    expect(a.attempts).toHaveLength(1);
    expect(b.attempts).toEqual([]);
    expect(b.dedupHit).toBe(true);
    expect(b.results).toEqual(a.results);
    expect(b.cacheHit).toBe(false);
    expect(a.cacheHit).toBe(false);
  });

  it("does not coalesce requests that differ in maxResults", async () => {
    let calls = 0;
    const held = gate();
    const router = new SearchRouter(
      [
        route(async () => {
          calls += 1;
          await held.promise;
          return hit(`https://distinct.dev/${calls}`);
        })
      ],
      { circuit: new CircuitBreaker() }
    );

    const leader = router.search(
      SearchRequestSchema.parse({ query: "distinct", strategy: "single", providers: ["tavily"] }),
      { requestId: "max-10" }
    );
    const follower = router.search(
      SearchRequestSchema.parse({
        query: "distinct",
        strategy: "single",
        providers: ["tavily"],
        maxResults: 1
      }),
      { requestId: "max-1" }
    );
    await waitFor(() => calls === 2);
    held.open();
    const [a, b] = await Promise.all([leader, follower]);
    expect(calls).toBe(2);
    expect(a.attempts).toHaveLength(1);
    expect(b.attempts).toHaveLength(1);
  });

  it("shares work while allowing each caller to cancel independently", async () => {
    let calls = 0;
    const held = gate();
    const router = new SearchRouter(
      [
        route(async (_input, opts) => {
          calls += 1;
          await held.promise;
          if (opts.signal.aborted) {
            const error = new Error("Aborted");
            error.name = "AbortError";
            throw error;
          }
          return hit(`https://cancel-${calls}.dev`);
        })
      ],
      { circuit: new CircuitBreaker() }
    );

    const controller = new AbortController();
    const cancellable = router.search(request("caller cancels"), {
      requestId: "cancellable",
      signal: controller.signal
    });
    const plain = router.search(request("caller cancels"), { requestId: "plain" });
    expect(calls).toBe(1);

    controller.abort();
    held.open();
    const cancelled = await cancellable;
    expect(cancelled.results).toEqual([]);
    expect(cancelled.attempts).toEqual([]);

    const completed = await plain;
    expect(completed.providersUsed).toEqual(["tavily"]);
  });
});

it("keeps in-flight and cached results separate for different provider permissions", async () => {
  const gate1 = gate();
  const providers = ["alpha", "beta"].map((id) => ({
    ...route(async () => {
      await gate1.promise;
      return hit("https://" + id + ".example/");
    }),
    metadata: { ...tavilyMetadata, id }
  }));
  const router = new SearchRouter(providers, {
    circuit: new CircuitBreaker(),
    cache: new TtlCache()
  });
  const input = SearchRequestSchema.parse({ query: "lookup", strategy: "auto" });
  const get = (id: string) => router.search(input, { requestId: id, allowedProviders: [id] });
  const pair = Promise.all([get("alpha"), get("beta")]);
  gate1.open();
  const [a, b] = await pair;
  expect(a.providersUsed).toEqual(["alpha"]);
  expect(b.providersUsed).toEqual(["beta"]);
  for (const id of ["alpha", "beta"]) {
    const cached = await get(id);
    expect(cached.cacheHit).toBe(true);
    expect(cached.results.map((r) => r.url)).toEqual(["https://" + id + ".example/"]);
  }
});
