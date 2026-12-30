import { mergeSearchResult } from "./normalizer.js";
import type { Freshness, SearchResult } from "./types.js";

export interface WeightedResultList {
  readonly items: readonly SearchResult[];
  readonly weight?: number;
}

export interface RankingOptions {
  readonly k?: number;
  readonly maxPerDomain?: number;
  readonly freshness?: Freshness;
  readonly strictFreshness?: boolean;
  readonly now?: number;
}

export const FRESHNESS_WINDOWS_MS: Record<Freshness, number> = {
  day: 2 * 86_400_000,
  week: 9 * 86_400_000,
  month: 33 * 86_400_000,
  year: 370 * 86_400_000
};

function isWeightedList(
  entry: readonly SearchResult[] | WeightedResultList
): entry is WeightedResultList {
  return !Array.isArray(entry);
}

function rootHost(urlStr: string): string {
  try {
    return new URL(urlStr).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function freshnessMultiplier(
  publishedAt: string | undefined,
  windowMs: number,
  now: number
): number {
  if (!publishedAt) return 0.75;
  const ts = Date.parse(publishedAt);
  if (!Number.isFinite(ts)) return 0.75;
  const ageMs = now - ts;
  if (ageMs <= windowMs && ageMs >= -86_400_000) return 1.35;
  if (ageMs > windowMs * 3) return 0.05;
  if (ageMs > windowMs) return 0.15;
  return 0.75;
}

/** Merge provider result lists via weighted RRF, lossless metadata merging, freshness calibration, and domain diversity. */
export function reciprocalRankFusion(
  lists: readonly (readonly SearchResult[] | WeightedResultList)[],
  kOrOptions: number | RankingOptions = 60
): { results: SearchResult[]; deduplicatedCount: number; unverifiedFreshnessCount?: number } {
  const options: RankingOptions = typeof kOrOptions === "number" ? { k: kOrOptions } : kOrOptions;
  const k = options.k ?? 60;
  const now = options.now ?? Date.now();
  const map = new Map<
    string,
    {
      result: SearchResult;
      rrfScore: number;
      providers: Set<string>;
    }
  >();

  let totalInput = 0;
  for (const listEntry of lists) {
    const items = isWeightedList(listEntry) ? listEntry.items : listEntry;
    const weight = Math.max(0.1, isWeightedList(listEntry) ? (listEntry.weight ?? 1) : 1);
    items.forEach((item, index) => {
      totalInput += 1;
      const contribution = weight / (k + index + 1);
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
        existing.result = mergeSearchResult(existing.result, item);
      }
    });
  }

  let unverifiedFreshnessCount = 0;
  if (options.freshness) {
    const windowMs = FRESHNESS_WINDOWS_MS[options.freshness];
    for (const [key, entry] of map.entries()) {
      if (options.strictFreshness) {
        const rawDate = entry.result.publishedAt;
        const ts = rawDate ? Date.parse(rawDate) : Number.NaN;
        if (!Number.isFinite(ts)) {
          unverifiedFreshnessCount += 1;
        } else if (now - ts > windowMs) {
          map.delete(key);
          continue;
        }
      }
      entry.rrfScore *= freshnessMultiplier(entry.result.publishedAt, windowMs, now);
    }
  }

  const sorted: SearchResult[] = [...map.values()]
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .map((entry) => ({
      ...entry.result,
      rrfScore: Number(entry.rrfScore.toFixed(6)),
      providers: [...entry.providers]
    }));

  let merged: SearchResult[] = sorted;
  if (options.maxPerDomain && options.maxPerDomain > 0) {
    const counts = new Map<string, number>();
    const primary: SearchResult[] = [];
    const overflow: SearchResult[] = [];
    for (const item of sorted) {
      const host = rootHost(item.url);
      if (!host) {
        primary.push(item);
        continue;
      }
      const seen = counts.get(host) ?? 0;
      if (seen < options.maxPerDomain) {
        counts.set(host, seen + 1);
        primary.push(item);
      } else {
        overflow.push(item);
      }
    }
    merged = [...primary, ...overflow];
  }

  return {
    results: merged,
    deduplicatedCount: Math.max(0, totalInput - merged.length),
    ...(unverifiedFreshnessCount > 0 ? { unverifiedFreshnessCount } : {})
  };
}
