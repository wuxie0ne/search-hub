import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeUrl } from "../apps/server/src/core/normalizer.js";
import type { SearchResult } from "../apps/server/src/core/types.js";
import {
  aggregateMetrics,
  measureResults,
  rankMetrics,
  runBenchmark,
  type RelevanceBenchmarkFile
} from "../scripts/evaluate-relevance.js";

function mk(title: string, url: string, snippet: string): SearchResult {
  return {
    title,
    url,
    normalizedUrl: normalizeUrl(url) ?? url,
    snippet,
    providers: ["benchmark"]
  };
}

describe("relevance benchmark metrics", () => {
  it("computes hit, MRR, nDCG, official, and duplicate metrics", () => {
    const perfect = rankMetrics([3, 1, 0], [true, false, false], [false, false, false]);
    expect(perfect).toMatchObject({
      hit1: 1,
      hit3: 1,
      mrr: 1,
      ndcg5: 1,
      official3: 1,
      duplicate5: 0
    });

    const second = rankMetrics([0, 2, 0], [false, false, false], [false, true, false]);
    expect(second.hit1).toBe(0);
    expect(second.hit3).toBe(1);
    expect(second.mrr).toBe(0.5);
    expect(second.ndcg5).toBeGreaterThan(0);
    expect(second.ndcg5).toBeLessThan(1);
    expect(second.official3).toBe(0);
    expect(second.duplicate5).toBeCloseTo(1 / 3, 6);
  });

  it("averages metrics across cases", () => {
    const aggregate = aggregateMetrics([
      rankMetrics([3], [true], [false]),
      rankMetrics([0], [false], [false])
    ]);
    expect(aggregate.cases).toBe(2);
    expect(aggregate.hit1).toBe(0.5);
    expect(aggregate.official3).toBe(0.5);
  });

  it("grades supplied results by normalized URL and official domains", () => {
    const results = [
      mk("use – React", "https://react.dev/reference/react/use?utm_source=x", "official"),
      mk("Blog", "https://medium.com/@frontend/use-hook", "generic")
    ];
    const metrics = measureResults(
      results,
      [
        {
          title: "React use hook",
          url: "https://react.dev/reference/react/use",
          snippet: "official",
          grade: 3
        },
        {
          title: "Blog",
          url: "https://medium.com/@frontend/use-hook",
          snippet: "generic",
          grade: 1
        }
      ],
      ["react.dev"]
    );
    expect(metrics.hit1).toBe(1);
    expect(metrics.official3).toBe(1);
    expect(metrics.ndcg5).toBe(1);
  });

  it("improves the labeled corpus over input order", () => {
    const file = JSON.parse(
      readFileSync(resolve("docs/relevance-cases.json"), "utf8")
    ) as RelevanceBenchmarkFile;
    expect(file.cases.length).toBeGreaterThanOrEqual(10);
    const report = runBenchmark(file);
    expect(report.reranked.ndcg5).toBeGreaterThanOrEqual(report.baseline.ndcg5);
    expect(report.reranked.hit3).toBeGreaterThanOrEqual(report.baseline.hit3);
    expect(report.reranked.duplicate5).toBeLessThanOrEqual(report.baseline.duplicate5);
  });
});
