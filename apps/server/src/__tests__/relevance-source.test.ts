import { describe, expect, it } from "vitest";
import { normalizeUrl } from "../core/normalizer.js";
import { rerank, scoreResults } from "../core/relevance.js";
import type { SearchResult } from "../core/types.js";

function mk(title: string, url: string, snippet: string): SearchResult {
  return {
    title,
    url,
    normalizedUrl: normalizeUrl(url) ?? url,
    snippet,
    providers: ["tavily"]
  };
}

const aggregator = mk(
  "React useState hook documentation",
  "https://medium.com/@dev/react-usestate",
  "React useState hook documentation guide."
);
const official = mk(
  "useState – Reference",
  "https://react.dev/reference/react/useState",
  "Returns a stateful value and a setter."
);

describe("opt-in source-quality ranking", () => {
  it("keeps the historical order when the option is omitted", () => {
    const query = "React useState hook documentation TypeError";
    const ranked = rerank(query, [official, aggregator]);
    expect(ranked).toEqual(rerank(query, [official, aggregator], {}));
    expect(ranked[0]).toBe(aggregator);
  });

  it("promotes official project docs over aggregators when opted in", () => {
    const query = "React useState hook documentation TypeError";
    const ranked = rerank(query, [aggregator, official], { sourceQuality: true });
    expect(ranked.map((item) => item.url)).toEqual([official.url, aggregator.url]);
  });

  it("exposes deterministic source signals", () => {
    const query = "React useState hook documentation TypeError";
    const withoutOption = scoreResults(query, [aggregator, official]);
    const withOption = scoreResults(query, [aggregator, official], { sourceQuality: true });

    expect(withoutOption[0]?.signals.sourceKind).toBe("aggregator");
    expect(withoutOption[0]?.signals.source).toBe(0.1);
    expect(withoutOption[1]?.signals.sourceKind).toBe("official");
    expect(withoutOption[1]?.signals.source).toBe(1);
    expect(withOption[0]?.signals.score).toBeLessThan(withoutOption[0]!.signals.score);
    expect(withOption[1]?.signals.score).toBeGreaterThan(withoutOption[1]!.signals.score);
  });

  it("preserves general-intent ordering even when opted in", () => {
    const query = "best coffee brewing ratio";
    const first = mk(
      "Coffee brewing ratio",
      "https://medium.com/@dev/coffee-ratio",
      "Coffee brewing ratio explained."
    );
    const second = mk(
      "Coffee brewing ratio guide",
      "https://example.net/coffee-ratio",
      "Coffee brewing ratio chart."
    );
    const plain = rerank(query, [first, second]);
    expect(plain.map((item) => item.url)).toEqual([first.url, second.url]);
    expect(rerank(query, [first, second], { sourceQuality: true })).toEqual(plain);
  });

  it("does not mutate the input results", () => {
    const query = "React useState hook documentation TypeError";
    const input = [aggregator, official];
    const snapshot = [...input];
    rerank(query, input, { sourceQuality: true });
    expect(input).toEqual(snapshot);
  });
});
