import { describe, expect, it } from "vitest";

import { MemoryRateLimiter, MemoryTtlCache } from "./index.js";

describe("MemoryRateLimiter", () => {
  it("enforces a fixed window and reports reset time", async () => {
    const limiter = new MemoryRateLimiter(() => 65_000);
    await expect(limiter.consume("api", "token", 1, 60_000)).resolves.toEqual({
      allowed: true,
      count: 1,
      remaining: 0,
      resetAt: 120_000
    });
    await expect(limiter.consume("api", "token", 1, 60_000)).resolves.toMatchObject({
      allowed: false,
      count: 2,
      remaining: 0
    });
  });
});

describe("MemoryTtlCache", () => {
  it("expires values and returns defensive copies", async () => {
    let now = 1_000;
    const cache = new MemoryTtlCache(() => now);
    const value = { results: [] as unknown[] };
    await cache.set("key", value, 1);
    value.results.push({ changed: true });
    expect(await cache.get<typeof value>("key")).toEqual({ results: [] });
    now = 2_001;
    expect(await cache.get("key")).toBeUndefined();
  });
});
