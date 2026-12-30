import { afterEach, expect, it, vi } from "vitest";
import { SearchRequestSchema } from "../core/types.js";
import { tavilyMetadata } from "../providers/adapters/tavily.js";
import { CircuitBreaker } from "../router/circuit.js";
import { SearchRouter, type ProviderRoute } from "../router/router.js";
import { countCalls } from "../app/attempts.js";

afterEach(() => vi.useRealTimers());

function simulate(
  earlyFallback: boolean,
  firstMs = 155,
  slowHit = false,
  searchConcurrency = 2,
  slowMs = 10000
) {
  vi.useFakeTimers();
  const circuit = new CircuitBreaker(1);
  const starts: string[] = [];
  const routes: ProviderRoute[] = ["empty", "slow", "spare", "denied"].map((id, i) => ({
    metadata: { ...tavilyMetadata, id },
    enabled: true,
    priority: i + 1,
    weight: 1,
    timeoutMs: 12000,
    async execute() {
      starts.push(id);
      // Deliberately ignore abort to catch results leaking into a completed search.
      await new Promise((resolve) => setTimeout(resolve, [firstMs, slowMs, 500, 10][i]));
      if (i === 1 && !slowHit) throw new DOMException("Timed out", "TimeoutError");
      const items =
        i === 0 ? [] : [{ url: "https://example.com/" + id, title: id, snippet: "test" }];
      return { output: { items, rawCount: items.length } };
    }
  }));
  const router = new SearchRouter(routes, {
    circuit,
    autoRefine: false,
    earlyFallback,
    searchConcurrency
  });
  const pending = router.search(SearchRequestSchema.parse({ query: "weather", strategy: "auto" }), {
    requestId: "test",
    allowedProviders: ["empty", "slow", "spare"]
  });
  return { pending, starts, router, circuit };
}

it.each([false, true])(
  "replays an empty result and a ten-second timeout with early fallback %s",
  async (enabled) => {
    const { pending, starts, router, circuit } = simulate(enabled);
    await vi.advanceTimersByTimeAsync(1399);
    expect(starts).toEqual(["empty", "slow"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(starts.includes("spare")).toBe(enabled);
    expect(router.concurrency.active).toBe(enabled ? 2 : 1);
    await vi.advanceTimersByTimeAsync(enabled ? 500 : 9100);
    const result = await pending;
    expect(result.providersUsed).toEqual(["spare"]);
    expect(result.attempts).toHaveLength(3);
    expect(countCalls(result.attempts)).toBe(3);
    expect(result.attempts.find((a) => a.provider === "spare")).toMatchObject({
      phase: enabled ? "earlyFallback" : "fallback",
      startMs: enabled ? 1400 : 10000
    });
    if (enabled) {
      expect(result.attempts.find((a) => a.provider === "slow")).toMatchObject({
        calls: 1,
        cancelReason: "enoughResults"
      });
      await vi.advanceTimersByTimeAsync(9000);
      expect(circuit.allow("slow")).toBe(true);
      expect(result.attempts).toHaveLength(3);
    }
    expect(router.concurrency.active).toBe(0);
  }
);

it.each([
  [2000, 2],
  [155, 1]
])("does not exceed batch or global concurrency (%i, %i)", async (first, limit) => {
  const { pending, starts } = simulate(true, first, true, limit);
  await vi.advanceTimersByTimeAsync(1500);
  expect(starts).toEqual(["empty", "slow"]);
  await vi.advanceTimersByTimeAsync(11000);
  expect((await pending).providersUsed).toEqual(["slow"]);
  expect(starts).toEqual(["empty", "slow"]);
});

it.each([false, true])(
  "measures extra cost when a primary succeeds just after the deadline (%s)",
  async (enabled) => {
    const { pending } = simulate(enabled, 155, true, 2, 1500);
    await vi.advanceTimersByTimeAsync(1500);
    const result = await pending;
    expect(result.providersUsed).toEqual(["slow"]);
    expect(countCalls(result.attempts)).toBe(enabled ? 3 : 2);
    await vi.advanceTimersByTimeAsync(500);
    expect(result.providersUsed).toEqual(["slow"]);
  }
);
