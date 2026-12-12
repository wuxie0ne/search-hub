import { describe, expect, it } from "vitest";
import { QualityStats, type QualitySearchInput } from "../app/quality-stats.js";
import type { AttemptRecord, SearchResult } from "../core/types.js";

function result(title = "Vue SSR guide", url = "https://docs.example.com/guide"): SearchResult {
  return { title, url, normalizedUrl: url, snippet: "Server rendering notes", providers: ["exa"] };
}

function attempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return { provider: "exa", status: "success", latencyMs: 40, resultCount: 1, ...overrides };
}

function search(overrides: Partial<QualitySearchInput> = {}): QualitySearchInput {
  return {
    query: "vue ssr guide",
    scope: "token-a",
    status: "success",
    latencyMs: 120,
    cacheHit: false,
    attempts: [attempt()],
    results: [result()],
    deduplicatedCount: 0,
    ...overrides
  };
}

describe("QualityStats", () => {
  it("keeps only the most recent events inside the bounded ring", () => {
    const stats = new QualityStats({ capacity: 3, key: "test-key" });
    for (let i = 1; i <= 5; i += 1) {
      stats.search(search({ latencyMs: i * 100, query: `query-${i}` }));
    }

    const summary = stats.summary();
    expect(summary.capacity).toBe(3);
    expect(summary.sampled).toBe(3);
    expect(summary.searches.total).toBe(3);
    expect(summary.searches.avgLatencyMs).toBe(400);
    expect(summary.searches.p95LatencyMs).toBe(500);
  });

  it("aggregates empty, partial, failure, retry, refinement and cache signals", () => {
    const stats = new QualityStats({ key: "test-key" });
    stats.search(search({ query: "a", status: "success", latencyMs: 100 }));
    stats.search(search({ query: "b", status: "partial", latencyMs: 200 }));
    stats.search(search({ query: "c", status: "empty", results: [], attempts: [attempt()] }));
    stats.search(
      search({
        query: "d",
        status: "failure",
        results: [],
        cacheHit: true,
        attempts: [
          { ...attempt({ status: "failure", errorCode: "rate_limited" }), refinement: true },
          attempt()
        ] as AttemptRecord[]
      })
    );

    const summary = stats.summary();
    expect(summary.searches.total).toBe(4);
    expect(summary.searches.success).toBe(1);
    expect(summary.searches.partial).toBe(1);
    expect(summary.searches.empty).toBe(1);
    expect(summary.searches.failure).toBe(1);
    expect(summary.searches.cacheHits).toBe(1);
    expect(summary.searches.cacheHitRate).toBe(25);
    expect(summary.searches.attempts).toBe(5);
    expect(summary.searches.retries).toBe(1);
    expect(summary.searches.refinements).toBe(1);
    expect(summary.searches.attemptFailures).toBe(1);
    expect(summary.searches.p95LatencyMs).toBe(200);
    expect(summary.attemptCodes).toEqual([{ code: "rate_limited", count: 1 }]);
  });

  it("treats total provider failure as failure even when the status says empty", () => {
    const stats = new QualityStats({ key: "test-key" });
    stats.search(
      search({
        query: "outage",
        status: "empty",
        results: [],
        attempts: [attempt({ status: "timeout", errorCode: "timeout" })]
      })
    );

    expect(stats.summary().searches.failure).toBe(1);
    expect(stats.summary().searches.empty).toBe(0);
  });

  it("detects repeated and similar queries only inside the same scope and 5-minute window", () => {
    let now = 1_700_000_000_000;
    const stats = new QualityStats({ key: "test-key", now: () => now });

    stats.search(search({ query: "Vue SSR guide" }));
    stats.search(search({ query: "vue   ssr guide" }));
    stats.search(search({ query: "guide SSR Vue" }));
    stats.search(search({ query: "Vue SSR guide", scope: "token-b" }));

    let summary = stats.summary();
    expect(summary.searches.repeated).toBe(1);
    expect(summary.searches.similar).toBe(1);

    now += 5 * 60_000 + 1;
    stats.search(search({ query: "Vue SSR guide" }));
    summary = stats.summary();
    expect(summary.searches.repeated).toBe(1);
    expect(summary.searches.similar).toBe(1);
  });

  it("never exposes query text, scopes, URLs or hosts", () => {
    const stats = new QualityStats({ key: "test-key" });
    const secret = "sk-live-should-never-appear";
    const url = "https://internal.example.com/private/page?token=abc";
    stats.search(search({ query: `find ${secret} docs`, scope: secret }));
    stats.read({
      url,
      qualityNotes: [{ code: "empty extraction (page)", message: url }],
      failed: false,
      cacheHit: false,
      length: 10
    });

    const serialized = JSON.stringify(stats.summary());
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("internal.example.com");
    expect(serialized).not.toContain("private/page");
    expect(serialized).not.toContain("empty_extraction");
    expect(serialized).toContain("other");
  });

  it("counts read failures, empty payloads, cache hits and sanitized problem codes", () => {
    const stats = new QualityStats({ key: "test-key" });
    stats.read({
      url: "https://a.example.com",
      qualityNotes: [{ code: "bot_blocked", message: "x" }],
      failed: true,
      cacheHit: false,
      length: 0
    });
    stats.read({
      url: "https://b.example.com",
      qualityNotes: [{ code: "bad code / with url https://x.y", message: "y" }],
      failed: false,
      cacheHit: true,
      length: 900
    });
    stats.read({ url: "https://c.example.com", failed: false, cacheHit: false, length: 300 });

    const summary = stats.summary();
    expect(summary.reads.total).toBe(3);
    expect(summary.reads.failed).toBe(1);
    expect(summary.reads.empty).toBe(1);
    expect(summary.reads.cacheHits).toBe(1);
    expect(summary.reads.problemNotes).toBe(2);
    expect(summary.reads.avgLength).toBe(400);
    expect(summary.reads.problemCodes).toEqual([
      { code: "bot_blocked", count: 1 },
      { code: "other", count: 1 }
    ]);
  });

  it("tallies snapshot sources and ignores unknown ones", () => {
    const stats = new QualityStats({ key: "test-key" });
    stats.snapshot("miss");
    stats.snapshot("provider");
    stats.snapshot("miss");
    stats.snapshot("bogus" as "fetch");

    expect(stats.summary().snapshots).toEqual({ total: 3, miss: 2, provider: 1, fetch: 0 });
  });

  it("starts empty with zeroed metrics", () => {
    const summary = new QualityStats().summary();
    expect(summary.sampled).toBe(0);
    expect(summary.searches.total).toBe(0);
    expect(summary.searches.p95LatencyMs).toBe(0);
    expect(summary.reads.problemCodes).toEqual([]);
    expect(summary.snapshots.total).toBe(0);
  });
});
