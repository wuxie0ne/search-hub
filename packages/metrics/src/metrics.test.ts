import { describe, expect, it } from "vitest";

import { aggregateAttempts, ndcgAtK, percentile, precisionAtK, reciprocalRank } from "./index.js";

describe("metrics", () => {
  it("aggregates success, validity, duplicates, and latency percentiles", () => {
    const stats = aggregateAttempts([
      { status: "success", latencyMs: 100, resultCount: 9, validUrlCount: 10, rawResultCount: 10 },
      { status: "empty", latencyMs: 200, resultCount: 0, validUrlCount: 0, rawResultCount: 2 },
      { status: "failure", latencyMs: 300, resultCount: 0, validUrlCount: 0, rawResultCount: 0 }
    ]);
    expect(stats.requestCount).toBe(3);
    expect(stats.apiSuccessRate).toBeCloseTo(2 / 3);
    expect(stats.nonEmptyRate).toBeCloseTo(1 / 3);
    expect(stats.duplicateRate).toBeCloseTo(1 / 10);
    expect(stats.p95LatencyMs).toBe(300);
  });

  it("calculates evaluation metrics", () => {
    expect(percentile([1, 2, 3, 4], 0.95)).toBe(4);
    expect(precisionAtK(["a", "x", "b"], ["a", "b"], 3)).toBeCloseTo(2 / 3);
    expect(reciprocalRank(["x", "a", "b"], ["a", "b"])).toBe(0.5);
    expect(ndcgAtK(["a", "x", "b"], { a: 3, b: 1 }, 3)).toBeGreaterThan(0.8);
  });
});
