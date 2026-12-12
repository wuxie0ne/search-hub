import { describe, expect, it } from "vitest";
import {
  MAX_REFINEMENT_QUERIES,
  REFINEMENT_DEADLINE_MS,
  buildRefinementQueries,
  planRefinements,
  shouldRefine
} from "../core/refine.js";
import { SearchRequestSchema, type SearchResult } from "../core/types.js";

function result(title: string, url: string, snippet = ""): SearchResult {
  return { title, url, normalizedUrl: url, snippet, providers: ["tavily"] };
}

const request = (query: string) => SearchRequestSchema.parse({ query, strategy: "auto" });

describe("smart search refinement planning", () => {
  it("derives complementary precise queries while preserving inline operators", () => {
    const input = request(
      `"ERR_INVALID_IP_ADDRESS" Node.js 20.11 site:nodejs.org -site:example.com -legacy`
    );
    const queries = buildRefinementQueries(input);

    expect(queries).toHaveLength(MAX_REFINEMENT_QUERIES);
    expect(new Set(queries).size).toBe(queries.length);
    for (const query of queries) {
      expect(query).not.toBe(input.query);
      expect(query).toContain("site:nodejs.org");
      expect(query).toContain("-site:example.com");
      expect(query).toContain("-legacy");
    }
    // First angle is exact-evidence led (error code + version), second is intent led.
    expect(queries[0]).toContain("err_invalid_ip_address");
    expect(queries[0]).toContain("20.11");
    expect(queries[1]).toContain("solution");
    // Deterministic: identical input always yields identical follow-ups.
    expect(buildRefinementQueries(input)).toEqual(queries);
  });

  it("never compensates ordinary generic web searches", () => {
    const input = request("best pizza in naples");
    const results = [result("Best pizza in Naples", "https://example.com/pizza", "naples pizza")];
    expect(shouldRefine(input, results)).toBe(false);
    expect(planRefinements(input, results)).toEqual({ needed: false, queries: [] });
  });

  it("refines developer lookups that are missing exact evidence only", () => {
    const input = request("Node.js error ERR_INVALID_IP_ADDRESS");
    const unrelated = [result("Weather", "https://example.org/weather", "sunny")];
    expect(shouldRefine(input, unrelated)).toBe(true);
    expect(shouldRefine(input, [])).toBe(true);

    const exact = [
      result(
        "Node.js error ERR_INVALID_IP_ADDRESS",
        "https://nodejs.org/api/errors.html",
        "ERR_INVALID_IP_ADDRESS raised by dns.lookup"
      )
    ];
    expect(shouldRefine(input, exact)).toBe(false);
    expect(planRefinements(input, exact).needed).toBe(false);
  });

  it("keeps the compensation deadline hard and bounded", () => {
    expect(REFINEMENT_DEADLINE_MS).toBeLessThanOrEqual(1_800);
    expect(MAX_REFINEMENT_QUERIES).toBe(2);
  });
});
