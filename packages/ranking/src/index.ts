import type { UnifiedSearchResult } from "@searchhub/provider-contract";
import { canonicalizeUrl } from "@searchhub/normalizer";

export interface ResultSource {
  readonly provider: string;
  readonly providerRank: number;
  readonly providerScore?: number;
}

export interface RankedSearchResult extends UnifiedSearchResult {
  readonly sources: readonly ResultSource[];
  readonly providerCount: number;
}

export interface RankOptions {
  readonly rrfK?: number;
}

export function reciprocalRankFusion(
  batches: readonly (readonly UnifiedSearchResult[])[],
  options: RankOptions = {}
): readonly RankedSearchResult[] {
  const k = options.rrfK ?? 60;
  if (!Number.isFinite(k) || k <= 0) throw new Error("RRF k must be positive");
  const groups = new Map<
    string,
    { representative: UnifiedSearchResult; sources: ResultSource[]; score: number }
  >();

  for (const batch of batches) {
    const withinBatch = new Set<string>();
    for (const result of batch) {
      const canonical = canonicalizeUrl(result.url);
      if (!canonical || withinBatch.has(canonical)) continue;
      withinBatch.add(canonical);
      const contribution = 1 / (k + result.providerRank);
      const existing = groups.get(canonical);
      const source: ResultSource = {
        provider: result.provider,
        providerRank: result.providerRank,
        ...(result.providerScore === undefined ? {} : { providerScore: result.providerScore })
      };
      if (existing) {
        existing.sources.push(source);
        existing.score += contribution;
        if (!existing.representative.content && result.content) existing.representative = result;
      } else {
        groups.set(canonical, { representative: result, sources: [source], score: contribution });
      }
    }
  }

  return [...groups.entries()]
    .map(([canonical, group]): RankedSearchResult => ({
      ...group.representative,
      url: canonical,
      normalizedScore: group.score,
      sources: [...group.sources].sort((left, right) => left.providerRank - right.providerRank),
      providerCount: group.sources.length
    }))
    .sort(
      (left, right) =>
        (right.normalizedScore ?? 0) - (left.normalizedScore ?? 0) ||
        right.providerCount - left.providerCount ||
        left.title.localeCompare(right.title)
    );
}
