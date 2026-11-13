import { describe, expect, it, vi } from "vitest";

import type { Redis } from "ioredis";

import { RedisRateLimiter, RedisSearchCache } from "./index.js";

describe("RedisRateLimiter", () => {
  it("uses a shared atomic counter and returns reset data", async () => {
    const evalMock = vi.fn().mockResolvedValue([2, 5_000]);
    const limiter = new RedisRateLimiter({ eval: evalMock } as unknown as Redis);
    await expect(limiter.consume("token", "id", 1, 60_000)).resolves.toMatchObject({
      allowed: false,
      count: 2,
      remaining: 0
    });
    expect(evalMock).toHaveBeenCalledWith(
      expect.any(String),
      1,
      expect.stringContaining("searchhub:ratelimit:token:id"),
      "1",
      "60000"
    );
  });
});

describe("RedisSearchCache", () => {
  it("round trips and evicts malformed cache data", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce(
        JSON.stringify({
          results: [],
          attempts: [],
          providersUsed: [],
          deduplicatedCount: 0,
          cacheHit: false,
          latencyMs: 1
        })
      )
      .mockResolvedValueOnce("not-json");
    const del = vi.fn().mockResolvedValue(1);
    const cache = new RedisSearchCache({ get, set: vi.fn(), del } as unknown as Redis);
    expect((await cache.get("key"))?.results).toEqual([]);
    expect(await cache.get("bad")).toBeUndefined();
    expect(del).toHaveBeenCalledOnce();
  });
});
