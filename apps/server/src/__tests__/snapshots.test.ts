import { describe, expect, it } from "vitest";
import type { SearchResult } from "../core/types.js";
import { SearchSnapshots } from "../app/snapshots.js";

function makeResult(index: number, providers: readonly string[] = ["exa"]): SearchResult {
  return {
    title: `Result ${index}`,
    url: `https://example.com/${index}`,
    normalizedUrl: `https://example.com/${index}`,
    snippet: `Snippet ${index}`,
    providers
  };
}

describe("SearchSnapshots", () => {
  it("returns opaque, distinct IDs and resolves results with 1-based indexes", () => {
    const snapshots = new SearchSnapshots();
    const access = { apiTokenId: "token-a" };
    const results = [makeResult(1), makeResult(2), makeResult(3)];

    const searchId = snapshots.create(results, access);
    const otherId = snapshots.create(results, access);

    expect(searchId).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(searchId).not.toBe(otherId);
    expect(searchId).not.toContain("token-a");

    expect(snapshots.get(searchId, 1, access)).toEqual(results[0]);
    expect(snapshots.get(searchId, 3, access)).toEqual(results[2]);
  });

  it("rejects out-of-range and non-integer indexes", () => {
    const snapshots = new SearchSnapshots();
    const access = { apiTokenId: "token-a" };
    const searchId = snapshots.create([makeResult(1)], access);

    for (const index of [0, -1, 2, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(snapshots.get(searchId, index, access)).toBeUndefined();
    }
    expect(snapshots.get("does-not-exist", 1, access)).toBeUndefined();
  });

  it("isolates snapshots by exact API token, including tokenless sessions", () => {
    const snapshots = new SearchSnapshots();
    const anonymous = snapshots.create([makeResult(1)], {});

    expect(snapshots.get(anonymous, 1, {})).toBeDefined();
    expect(snapshots.get(anonymous, 1, { apiTokenId: "token-a" })).toBeUndefined();

    const owned = snapshots.create([makeResult(2)], { apiTokenId: "token-a" });
    expect(snapshots.get(owned, 1, { apiTokenId: "token-a" })).toBeDefined();
    expect(snapshots.get(owned, 1, { apiTokenId: "token-b" })).toBeUndefined();
    expect(snapshots.get(owned, 1, {})).toBeUndefined();
  });

  it("hides results that involve providers outside the caller's allow-list", () => {
    const snapshots = new SearchSnapshots();
    const access = { apiTokenId: "token-a" };
    const fused = makeResult(1, ["exa", "tavily"]);
    const scoped = makeResult(2, ["exa"]);
    const searchId = snapshots.create([fused, scoped], access);

    expect(snapshots.get(searchId, 1, access)).toEqual(fused);
    expect(snapshots.get(searchId, 1, { ...access, allowedProviders: [] })).toEqual(fused);
    expect(snapshots.get(searchId, 1, { ...access, allowedProviders: ["exa", "tavily"] })).toEqual(
      fused
    );
    expect(snapshots.get(searchId, 1, { ...access, allowedProviders: ["exa"] })).toBeUndefined();
    expect(snapshots.get(searchId, 2, { ...access, allowedProviders: ["exa"] })).toEqual(scoped);
  });

  it("expires entries once the TTL elapses", () => {
    let now = 1_000;
    const snapshots = new SearchSnapshots({ ttlMs: 500, now: () => now });
    const access = { apiTokenId: "token-a" };
    const searchId = snapshots.create([makeResult(1)], access);

    now = 1_499;
    expect(snapshots.get(searchId, 1, access)).toBeDefined();

    now = 1_500;
    expect(snapshots.get(searchId, 1, access)).toBeUndefined();
    expect(snapshots.size).toBe(0);
  });

  it("truncates snapshots that exceed the byte budget", () => {
    const results = Array.from({ length: 5 }, (_, i) => makeResult(i + 1));
    const budget = Buffer.byteLength(JSON.stringify(results.slice(0, 2)), "utf8");
    const snapshots = new SearchSnapshots({ maxBytes: budget, maxEntries: 10 });
    const searchId = snapshots.create(results, {});

    expect(snapshots.get(searchId, 1, {})).toEqual(results[0]);
    expect(snapshots.get(searchId, 2, {})).toEqual(results[1]);
    expect(snapshots.get(searchId, 3, {})).toBeUndefined();
  });

  it("evicts the oldest snapshots to stay inside the byte and entry ceilings", () => {
    const results = [makeResult(1)];
    const entryBytes = Buffer.byteLength(JSON.stringify(results), "utf8");

    const byBytes = new SearchSnapshots({ maxBytes: entryBytes * 3, maxEntries: 100 });
    const ids = [0, 1, 2, 3].map(() => byBytes.create(results, {}));
    expect(ids).toHaveLength(4);
    expect(byBytes.get(ids[0]!, 1, {})).toBeUndefined();
    expect(byBytes.get(ids[1]!, 1, {})).toBeDefined();
    expect(byBytes.get(ids[3]!, 1, {})).toBeDefined();
    expect(byBytes.size).toBe(3);

    const byCount = new SearchSnapshots({ maxBytes: 1_000_000, maxEntries: 2 });
    const counted = [0, 1, 2].map(() => byCount.create(results, {}));
    expect(byCount.get(counted[0]!, 1, {})).toBeUndefined();
    expect(byCount.get(counted[2]!, 1, {})).toBeDefined();
    expect(byCount.size).toBe(2);
  });

  it("stores a defensive copy and hands out copies on read", () => {
    const snapshots = new SearchSnapshots();
    const access = { apiTokenId: "token-a" };
    const original = { ...makeResult(1), providers: ["exa"] };

    const searchId = snapshots.create([original], access);
    original.title = "Mutated after create";
    original.providers.push("tavily");

    const first = snapshots.get(searchId, 1, access);
    expect(first?.title).toBe("Result 1");
    expect(first?.providers).toEqual(["exa"]);

    if (first) (first as { title: string }).title = "Mutated after read";
    expect(snapshots.get(searchId, 1, access)?.title).toBe("Result 1");
  });
});
