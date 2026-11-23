import type { SearchResult } from "./types.js";

export function reciprocalRankFusion(
  lists: readonly (readonly SearchResult[])[],
  k = 60
): { results: SearchResult[]; deduplicatedCount: number } {
  const map = new Map<
    string,
    {
      result: SearchResult;
      rrfScore: number;
      providers: Set<string>;
    }
  >();

  let totalInput = 0;
  for (const list of lists) {
    list.forEach((item, index) => {
      totalInput += 1;
      const contribution = 1 / (k + index + 1);
      const existing = map.get(item.normalizedUrl);
      if (!existing) {
        map.set(item.normalizedUrl, {
          result: item,
          rrfScore: contribution,
          providers: new Set(item.providers)
        });
      } else {
        existing.rrfScore += contribution;
        for (const p of item.providers) existing.providers.add(p);
        if (item.snippet.length > existing.result.snippet.length) {
          existing.result = item;
        }
      }
    });
  }

  const merged = [...map.values()]
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .map((entry) => ({
      ...entry.result,
      rrfScore: Number(entry.rrfScore.toFixed(6)),
      providers: [...entry.providers]
    }));

  return {
    results: merged,
    deduplicatedCount: Math.max(0, totalInput - merged.length)
  };
}
