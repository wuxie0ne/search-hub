import { describe, expect, it, vi } from "vitest";
import { estimateBytes, TtlCache } from "../router/cache.js";

function createClock(start = 1_000) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
      return current;
    }
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("TtlCache", () => {
  it("preserves get/set/expiry behavior", () => {
    const clock = createClock();
    const cache = new TtlCache({ now: clock.now });

    cache.set("a", { value: 1 }, 10);
    expect(cache.get("a")).toEqual({ value: 1 });

    clock.advance(9_999);
    expect(cache.get("a")).toEqual({ value: 1 });

    clock.advance(1);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("ignores non-positive and missing TTLs", () => {
    const cache = new TtlCache();
    cache.set("zero", "x", 0);
    cache.set("negative", "x", -5);
    expect(cache.get("zero")).toBeUndefined();
    expect(cache.get("negative")).toBeUndefined();
  });

  it("evicts the least recently used entry when the entry cap is hit", () => {
    const cache = new TtlCache(2);
    cache.set("a", "A", 60);
    cache.set("b", "B", 60);

    expect(cache.get("a")).toBe("A");
    cache.set("c", "C", 60);

    expect(cache.get("a")).toBe("A");
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("c")).toBe("C");
    expect(cache.size).toBe(2);
    expect(cache.stats().evictions).toBe(1);
  });

  it("evicts by estimated byte size and refuses oversized entries", () => {
    const cache = new TtlCache({
      maxEntries: 100,
      maxBytes: 205,
      sizeOf: (value) => (typeof value === "string" ? value.length : 0)
    });

    cache.set("a", "x".repeat(100), 60);
    cache.set("b", "y".repeat(100), 60);
    expect(cache.bytes).toBe(202);

    cache.set("c", "z".repeat(100), 60);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBe("y".repeat(100));
    expect(cache.get("c")).toBe("z".repeat(100));
    expect(cache.bytes).toBe(202);

    // 1 byte key + 1_000 byte value exceeds maxEntryBytes (= maxBytes).
    cache.set("big", "q".repeat(1_000), 60);
    expect(cache.get("big")).toBeUndefined();
    expect(cache.bytes).toBe(202);
    expect(cache.stats().evictions).toBe(1);
  });

  it("supports an explicit maxEntryBytes smaller than maxBytes", () => {
    const cache = new TtlCache({
      maxBytes: 10_000,
      maxEntryBytes: 50,
      sizeOf: (value) => (typeof value === "string" ? value.length : 0)
    });

    cache.set("small", "x".repeat(10), 60);
    cache.set("large", "x".repeat(100), 60);

    expect(cache.get("small")).toBe("x".repeat(10));
    expect(cache.get("large")).toBeUndefined();
  });

  it("sweeps expired entries eagerly", () => {
    const clock = createClock();
    const cache = new TtlCache({ now: clock.now, sweepIntervalMs: 0 });

    cache.set("short", "s", 1);
    cache.set("long", "l", 100);
    clock.advance(2_000);

    expect(cache.sweep()).toBe(1);
    expect(cache.size).toBe(1);
    expect(cache.get("short")).toBeUndefined();
    expect(cache.get("long")).toBe("l");
    expect(cache.stats().expired).toBe(1);
  });

  it("sweeps expired entries opportunistically on access", () => {
    const clock = createClock();
    const cache = new TtlCache({ now: clock.now, sweepIntervalMs: 1_000 });

    cache.set("short", "s", 1);
    cache.set("long", "l", 100);
    clock.advance(2_500);

    expect(cache.get("long")).toBe("l");
    expect(cache.size).toBe(1);
    expect(cache.stats().expired).toBe(1);
  });

  it("tracks hits and misses", () => {
    const cache = new TtlCache();
    cache.set("a", 1, 60);

    expect(cache.get("a")).toBe(1);
    expect(cache.get("missing")).toBeUndefined();
    expect(cache.stats()).toMatchObject({ hits: 1, misses: 1 });
  });

  it("loads through the cache and reports cache hits", async () => {
    const cache = new TtlCache();
    const loader = vi.fn(async () => "value");

    const first = await cache.load("k", 60, loader);
    const second = await cache.load("k", 60, loader);

    expect(first).toEqual({ value: "value", cacheHit: false });
    expect(second).toEqual({ value: "value", cacheHit: true });
    expect(loader).toHaveBeenCalledTimes(1);
    expect(cache.get("k")).toBe("value");
  });

  it("refreshes on demand while still coalescing concurrent callers", async () => {
    const cache = new TtlCache();
    cache.set("k", "stale", 60);

    const gate = deferred<string>();
    const loader = vi.fn(() => gate.promise);

    const forced = cache.load("k", 60, loader, undefined, true);
    const joined = cache.load("k", 60, loader);

    expect(loader).toHaveBeenCalledTimes(1);
    expect(cache.stats().coalesced).toBe(1);

    gate.resolve("fresh");
    await expect(forced).resolves.toEqual({ value: "fresh", cacheHit: false });
    await expect(joined).resolves.toEqual({ value: "fresh", cacheHit: false });
    expect(cache.get("k")).toBe("fresh");
  });

  it("coalesces concurrent loads into a single loader invocation", async () => {
    const cache = new TtlCache();
    const gate = deferred<string>();
    let loaderSignal: AbortSignal | undefined;
    const loader = vi.fn((signal: AbortSignal) => {
      loaderSignal = signal;
      return gate.promise;
    });

    const first = cache.load("k", 60, loader);
    const second = cache.load("k", 60, loader);
    const third = cache.load("k", 60, loader);

    expect(loader).toHaveBeenCalledTimes(1);
    expect(cache.stats().inflight).toBe(1);

    gate.resolve("shared");
    const results = await Promise.all([first, second, third]);

    expect(results).toEqual([
      { value: "shared", cacheHit: false },
      { value: "shared", cacheHit: false },
      { value: "shared", cacheHit: false }
    ]);
    expect(loaderSignal?.aborted).toBe(false);
    expect(cache.stats()).toMatchObject({ coalesced: 2, inflight: 0, abandoned: 0 });
    expect(cache.get("k")).toBe("shared");
  });

  it("cancels only the waiter that aborted", async () => {
    const cache = new TtlCache();
    const gate = deferred<string>();
    let loaderSignal: AbortSignal | undefined;
    const loader = vi.fn((signal: AbortSignal) => {
      loaderSignal = signal;
      return gate.promise;
    });

    const abortController = new AbortController();
    const cancelled = cache.load("k", 60, loader, abortController.signal);
    const survivor = cache.load("k", 60, loader);

    expect(loader).toHaveBeenCalledTimes(1);

    abortController.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    expect(loaderSignal?.aborted).toBe(false);

    gate.resolve("kept");
    await expect(survivor).resolves.toEqual({ value: "kept", cacheHit: false });
    expect(cache.get("k")).toBe("kept");
    expect(cache.stats().abandoned).toBe(0);
  });

  it("aborts the shared loader and skips caching when every waiter is gone", async () => {
    const cache = new TtlCache();
    const gate = deferred<string>();
    let loaderSignal: AbortSignal | undefined;
    const loader = vi.fn((signal: AbortSignal) => {
      loaderSignal = signal;
      return gate.promise;
    });

    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = cache.load("k", 60, loader, firstController.signal);
    const second = cache.load("k", 60, loader, secondController.signal);

    expect(loader).toHaveBeenCalledTimes(1);

    firstController.abort();
    secondController.abort();

    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    expect(loaderSignal?.aborted).toBe(true);
    expect(cache.stats()).toMatchObject({ inflight: 0, abandoned: 1 });

    gate.resolve("late");
    await flush();

    expect(cache.get("k")).toBeUndefined();
    expect(cache.stats().entries).toBe(0);

    const retry = await cache.load("k", 60, async () => "retry");
    expect(retry).toEqual({ value: "retry", cacheHit: false });
    expect(cache.get("k")).toBe("retry");
  });

  it("rejects already-aborted signals without invoking the loader", async () => {
    const cache = new TtlCache();
    const loader = vi.fn(async () => "value");
    const controller = new AbortController();
    controller.abort();

    await expect(cache.load("k", 60, loader, controller.signal)).rejects.toMatchObject({
      name: "AbortError"
    });
    expect(loader).not.toHaveBeenCalled();
  });

  it("does not cache failed loads", async () => {
    const cache = new TtlCache();
    const boom = new Error("boom");

    await expect(
      cache.load("k", 60, async () => {
        throw boom;
      })
    ).rejects.toBe(boom);

    expect(cache.get("k")).toBeUndefined();
    expect(cache.stats().inflight).toBe(0);

    const recovered = await cache.load("k", 60, async () => "ok");
    expect(recovered).toEqual({ value: "ok", cacheHit: false });
    expect(cache.get("k")).toBe("ok");
  });

  it("returns values without caching when ttlSeconds is non-positive", async () => {
    const cache = new TtlCache();
    const loader = vi.fn(async () => "value");

    await expect(cache.load("k", 0, loader)).resolves.toEqual({
      value: "value",
      cacheHit: false
    });
    await expect(cache.load("k", 0, loader)).resolves.toEqual({
      value: "value",
      cacheHit: false
    });

    expect(loader).toHaveBeenCalledTimes(2);
    expect(cache.get("k")).toBeUndefined();
  });

  it("clear aborts in-flight loaders and prevents late caching", async () => {
    const cache = new TtlCache();
    let loaderSignal: AbortSignal | undefined;
    const loader = (signal: AbortSignal) => {
      loaderSignal = signal;
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("loaded aborted")));
      });
    };

    const pending = cache.load("k", 60, loader);
    expect(loaderSignal?.aborted).toBe(false);

    cache.clear();
    expect(loaderSignal?.aborted).toBe(true);
    await expect(pending).rejects.toThrow("loaded aborted");
    expect(cache.get("k")).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("estimates bytes for strings, objects, arrays, maps, and cycles", () => {
    expect(estimateBytes("abc")).toBe(3);
    expect(estimateBytes("héllo")).toBe(6);
    expect(estimateBytes(null)).toBe(8);
    expect(estimateBytes(42)).toBe(8);
    expect(estimateBytes([1, 2])).toBeGreaterThan(16);

    const cyclic: Record<string, unknown> = { name: "cycle" };
    cyclic.self = cyclic;
    expect(estimateBytes(cyclic)).toBeGreaterThan(0);

    const map = new Map<string, number>([["a", 1]]);
    expect(estimateBytes(map)).toBeGreaterThan(16);
  });
});
