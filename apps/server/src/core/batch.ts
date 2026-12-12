/**
 * Batch search budgeting and merging shared by REST `/search/many` and the MCP
 * `search_many` tool.
 *
 * Snippet budgets are hard caps: the returned snippets (including the trailing
 * `...` added by truncation) never exceed `maxTotalSnippetChars`, and each
 * query receives a fair, roughly equal share of the budget regardless of how
 * many results it returned. Leftover budget from queries with short snippets
 * is redistributed to the remaining queries.
 */

export const DEFAULT_BATCH_MAX_SNIPPET_CHARS = 500;
export const DEFAULT_BATCH_MAX_TOTAL_SNIPPET_CHARS = 8_000;

export const ELLIPSIS = "...";

/** Minimum shape the batch helpers need; extra fields are preserved untouched. */
export interface BatchResultLike {
  readonly snippet: string;
  readonly content?: string | undefined;
  readonly normalizedUrl?: string | undefined;
  readonly url?: string | undefined;
}

export interface BatchSearchGroup<T extends BatchResultLike> {
  readonly query: string;
  readonly results: readonly T[];
}

export interface BatchBudgetOptions {
  readonly maxSnippetChars?: number | undefined;
  readonly maxTotalSnippetChars?: number | undefined;
  readonly maxContentChars?: number | undefined;
  readonly maxTotalContentChars?: number | undefined;
  readonly mergeResults?: boolean | undefined;
  readonly maxTotalResults?: number | undefined;
}

export interface BatchBudgetMetadata {
  /** Requested per-result snippet cap. */
  readonly snippetCap: number;
  /** Requested total snippet budget across the whole batch. */
  readonly totalSnippetBudget: number;
  /** Actual snippet characters emitted, including ellipses. */
  readonly snippetCharsUsed: number;
  readonly snippetTruncated: boolean;
  readonly contentCap?: number | undefined;
  readonly totalContentBudget?: number | undefined;
  readonly contentCharsUsed?: number | undefined;
  readonly contentTruncated?: boolean | undefined;
  readonly merged: boolean;
  /** Results returned (merged results when mergeResults=true, otherwise all groups). */
  readonly returnedResults: number;
  readonly droppedResults: number;
}

export interface BatchBudgetResult<T extends BatchResultLike> {
  readonly groups: ReadonlyArray<readonly T[]>;
  readonly mergedResults?: ReadonlyArray<T & { readonly matchedQueries: readonly string[] }>;
  readonly metadata: BatchBudgetMetadata;
}

/**
 * Truncate `raw` so the final string (including the `...` suffix) contains at
 * most `maxChars` characters. Unlike a naive slice + suffix, the ellipsis is
 * included in the budget so batched totals stay hard-bounded.
 */
export function truncateToBudget(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (maxChars <= 0) return "";
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= ELLIPSIS.length) return trimmed.slice(0, maxChars);

  const available = maxChars - ELLIPSIS.length;
  let slice = trimmed.slice(0, available);
  // Prefer a natural boundary without dropping too much of the budget.
  const minBoundary = Math.max(0, available - 80);
  for (let i = slice.length - 1; i >= minBoundary; i--) {
    if (/\s/.test(slice[i]!)) {
      slice = slice.slice(0, i);
      break;
    }
  }
  const body = slice.trimEnd();
  return `${body}${ELLIPSIS}`;
}

/**
 * Distribute `budget` characters across `targets` as evenly as possible, never
 * exceeding a target, and redistribute unused capacity in later passes.
 */
function distributeEvenly(targets: readonly number[], budget: number): number[] {
  const caps = targets.map(() => 0);
  const totalTarget = targets.reduce((sum, value) => sum + Math.max(0, value), 0);
  let remaining = Math.max(0, Math.min(budget, totalTarget));
  let active = targets.map((_, index) => index).filter((index) => targets[index]! > 0);

  while (remaining > 0 && active.length > 0) {
    const share = Math.max(1, Math.floor(remaining / active.length));
    let progressed = false;
    for (const index of active) {
      if (remaining <= 0) break;
      const headroom = targets[index]! - caps[index]!;
      if (headroom <= 0) continue;
      const increase = Math.min(share, headroom, remaining);
      caps[index]! += increase;
      remaining -= increase;
      progressed = true;
    }
    if (!progressed) break;
    active = active.filter((index) => caps[index]! < targets[index]!);
  }
  return caps;
}

function dedupeKey(item: BatchResultLike, index: number): string {
  const normalized = item.normalizedUrl?.trim();
  if (normalized) return normalized;
  const url = item.url?.trim();
  if (url) return url;
  return `#${index}`;
}

/**
 * Merge query groups by normalized URL, annotating each result with the queries
 * that matched it. The first occurrence wins for ordering; richer snippets and
 * content are kept.
 */
function mergeGroups<T extends BatchResultLike>(
  groups: ReadonlyArray<BatchSearchGroup<T>>
): Array<T & { matchedQueries: string[] }> {
  const merged = new Map<string, T & { matchedQueries: string[] }>();
  groups.forEach((group) => {
    group.results.forEach((item, index) => {
      const key = dedupeKey(item, index);
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, { ...item, matchedQueries: [group.query] });
        return;
      }
      if (!existing.matchedQueries.includes(group.query)) {
        const nextSnippet =
          item.snippet.trim().length > existing.snippet.length ? item.snippet : existing.snippet;
        const nextContent =
          (item.content?.length ?? 0) > (existing.content?.length ?? 0)
            ? item.content
            : existing.content;
        merged.set(key, {
          ...existing,
          snippet: nextSnippet,
          ...(nextContent !== undefined ? { content: nextContent } : {}),
          matchedQueries: [...existing.matchedQueries, group.query]
        });
      }
    });
  });
  return [...merged.values()];
}

export function applyBatchBudget<T extends BatchResultLike>(
  groups: ReadonlyArray<BatchSearchGroup<T>>,
  options: BatchBudgetOptions = {}
): BatchBudgetResult<T> {
  const snippetCap = Math.max(0, options.maxSnippetChars ?? DEFAULT_BATCH_MAX_SNIPPET_CHARS);
  const totalSnippetBudget = Math.max(
    0,
    options.maxTotalSnippetChars ?? DEFAULT_BATCH_MAX_TOTAL_SNIPPET_CHARS
  );
  const includeContentBudget = options.maxTotalContentChars !== undefined;
  const contentCap =
    options.maxContentChars !== undefined ? Math.max(0, options.maxContentChars) : undefined;
  const totalContentBudget = includeContentBudget
    ? Math.max(0, options.maxTotalContentChars!)
    : undefined;

  // 1. Give every query a fair share of the snippet budget, then split that
  //    share fairly across its results. Both passes count ellipsis characters.
  const groupSnippetTargets = groups.map((group) =>
    group.results.reduce((sum, item) => sum + Math.min(item.snippet.trim().length, snippetCap), 0)
  );
  const groupSnippetCaps = distributeEvenly(groupSnippetTargets, totalSnippetBudget);
  const snippetCapsByGroup = groups.map((group, groupIndex) => {
    const targets = group.results.map((item) => Math.min(item.snippet.trim().length, snippetCap));
    return distributeEvenly(targets, groupSnippetCaps[groupIndex]!);
  });

  // 2. Content is only bounded when the caller asks for a total content budget.
  const contentCapsByGroup = includeContentBudget
    ? (() => {
        const itemTarget = (item: T): number => {
          const length = item.content?.trim().length ?? 0;
          return contentCap !== undefined ? Math.min(length, contentCap) : length;
        };
        const groupTargets = groups.map((group) =>
          group.results.reduce((sum, item) => sum + itemTarget(item), 0)
        );
        const groupCaps = distributeEvenly(groupTargets, totalContentBudget!);
        return groups.map((group, groupIndex) =>
          distributeEvenly(group.results.map(itemTarget), groupCaps[groupIndex]!)
        );
      })()
    : null;

  let snippetTruncated = false;
  let contentTruncated = false;
  const budgetedGroups = groups.map((group, groupIndex) =>
    group.results.map((item, itemIndex) => {
      const rawSnippet = item.snippet.trim();
      const snippet = truncateToBudget(rawSnippet, snippetCapsByGroup[groupIndex]![itemIndex]!);
      if (snippet !== rawSnippet) snippetTruncated = true;
      const next: T = { ...item, snippet };
      if (contentCapsByGroup) {
        const rawContent = item.content?.trim();
        if (rawContent !== undefined && rawContent.length > 0) {
          const content = truncateToBudget(rawContent, contentCapsByGroup[groupIndex]![itemIndex]!);
          if (content !== rawContent) contentTruncated = true;
          const { content: _dropped, ...rest } = next as T & { content?: string };
          return (content ? { ...rest, content } : rest) as T;
        }
      }
      return next;
    })
  );

  const merged = options.mergeResults === true;
  let mergedResults: Array<T & { matchedQueries: string[] }> | undefined;
  let droppedResults = 0;
  if (merged) {
    const all = mergeGroups(
      groups.map((group, index) => ({ query: group.query, results: budgetedGroups[index]! }))
    );
    const maxTotalResults = options.maxTotalResults;
    if (maxTotalResults !== undefined && all.length > maxTotalResults) {
      droppedResults = all.length - maxTotalResults;
      mergedResults = all.slice(0, maxTotalResults);
    } else {
      mergedResults = all;
    }
  }

  const emitted = mergedResults ?? budgetedGroups.flat();
  const snippetCharsUsed = emitted.reduce((sum, item) => sum + item.snippet.length, 0);
  const contentCharsUsed = emitted.reduce((sum, item) => sum + (item.content?.length ?? 0), 0);

  const metadata: BatchBudgetMetadata = {
    snippetCap,
    totalSnippetBudget,
    snippetCharsUsed,
    snippetTruncated,
    ...(includeContentBudget
      ? {
          ...(contentCap !== undefined ? { contentCap } : {}),
          totalContentBudget: totalContentBudget!,
          contentCharsUsed,
          contentTruncated
        }
      : {}),
    merged,
    returnedResults: emitted.length,
    droppedResults
  };

  return {
    groups: budgetedGroups,
    ...(mergedResults ? { mergedResults } : {}),
    metadata
  };
}
