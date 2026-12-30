import { it, expect } from "vitest";
import { probes, probeOptions, scoreProbe } from "../scripts/routing-cases.js";
import { SearchRequestSchema } from "../apps/server/src/core/types.js";

it("checks five balanced probe groups without sending any searches", () => {
  expect(new Set(probes.map((p) => p.query)).size).toBe(50);
  for (const topic of ["version", "error", "chinese", "freshness", "domain"]) {
    expect(probes.filter((p) => p.topic === topic)).toHaveLength(10);
  }
  for (const p of probes) {
    SearchRequestSchema.parse({ query: p.query, ...probeOptions(p) });
    const hit = {
      title: p.marker,
      url: "https://" + p.domain,
      snippet: "",
      normalizedUrl: "",
      providers: [],
      publishedAt: "2026-12-20"
    };
    const now = Date.parse("2026-12-26");
    expect(scoreProbe(p, [hit], now).markerHit3).toBe(true);
    const miss = { ...hit, url: hit.url + ".invalid", publishedAt: "2024-01-01" };
    const scores = scoreProbe(p, [miss, miss, miss, hit], now);
    expect(scores.markerHit3).toBe(false);
    expect(scores.filterViolations).toBe(["domain", "freshness"].includes(p.topic) ? 3 : 0);
  }
});
