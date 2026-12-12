/**
 * Batch search budgeting and merging shared by REST `/search/many` and the MCP
 * `search_many` tool.
 *
 * Snippet budgets are hard caps: returned snippets (including the trailing
 * `...` added by truncation) never exceed `maxTotalSnippetChars`, and each
 * query receives a fair, roughly equal share of the budget regardless of how
 * many results it returned. Leftover budget from queries with short snippets
 * is redistributed to the remaining queries.
 *
 * When merging, results are interleaved round-robin across queries so no single
 * query monopolises the head of the list. The merged list is deduplicated by
 * normalized URL, capped by `maxTotalResults`, and only then budgeted fairly.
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
  readonly providers?: readonly string[] | undefined;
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
  readonly snippetCap: number;
  readonly totalSnippetBudget: number;
  readonly snippetCharsUsed: number;
  readonly snippetTruncated: boolean;
  readonly contentCap?: number | undefined;
  readonly totalContentBudget?: number | undefined;
  readonly contentCharsUsed?: number | undefined;
  readonly contentTruncated?: boolean | undefined;
  readonly merged: boolean;
  readonly returnedResults: number;
  readonly droppedResults: number;
}

export interface BatchBudgetResult<T extends BatchResultLike> {
  readonly groups: ReadonlyArray<readonly T[]>;
  readonly snapshotResults?: readonly T[];
  readonly mergedResults?: ReadonlyArray<T & { readonly matchedQueries: readonly string[] }>;
  readonly metadata: BatchBudgetMetadata;
}

/**
 * Truncate `raw` so the final string (including the `...` suffix) contains at
 * most `maxChars` characters, preferring a natural word boundary.
 */
export function truncateToBudget(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (maxChars <= 0) return "";
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= ELLIPSIS.length) return trimmed.slice(0, maxChars);

  const available = maxChars - ELLIPSIS.length;
  let slice = trimmed.slice(0, available);
  const minBoundary = Math.max(0, available - 80);
  for (let i = slice.length - 1; i >= minBoundary; i--) {
    if (/\s/.test(slice[i]!)) {
      slice = slice.slice(0, i);
      break;
    }
  }
  return `${slice.trimEnd()}${ELLIPSIS}`;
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

function dedupeKey(item: BatchResultLike, fallback: string): string {
  const normalized = item.normalizedUrl?.trim();
  if (normalized) return normalized;
  const url = item.url?.trim();
  if (url) return url;
  return `#${fallback}`;
}

/**
 * Round-robin merge across query groups, deduplicating by normalized URL while
 * keeping the richest snippet/content and the union of provider provenance.
 */
function mergeGroups<T extends BatchResultLike>(
  groups: ReadonlyArray<BatchSearchGroup<T>>
): Array<T & { matchedQueries: string[] }> {
  const merged = new Map<string, T & { matchedQueries: string[] }>();
  const order: string[] = [];
  const depth = groups.reduce((max, group) => Math.max(max, group.results.length), 0);

  for (let index = 0; index < depth; index++) {
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
      const group = groups[groupIndex]!;
      const item = group.results[index];
      if (!item) continue;
      const key = dedupeKey(item, `${groupIndex}:${index}`);
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, { ...item, matchedQueries: [group.query] });
        order.push(key);
        continue;
      }
      if (!existing.matchedQueries.includes(group.query)) {
        existing.matchedQueries.push(group.query);
      }
      const snippet =
        item.snippet.trim().length > existing.snippet.trim().length
          ? item.snippet
          : existing.snippet;
      const content =
        (item.content?.trim().length ?? 0) > (existing.content?.trim().length ?? 0)
          ? item.content
          : existing.content;
      const providers = item.providers?.length
        ? [...new Set([...(existing.providers ?? []), ...item.providers])]
        : existing.providers;
      merged.set(key, {
        ...existing,
        snippet,
        ...(content !== undefined ? { content } : {}),
        ...(providers !== undefined ? { providers } : {})
      });
    }
  }
  return order.map((key) => merged.get(key)!);
}

interface BudgetedItems<T extends BatchResultLike> {
  readonly items: T[];
  readonly snippetCharsUsed: number;
  readonly snippetTruncated: boolean;
  readonly contentCharsUsed: number;
  readonly contentTruncated: boolean;
}

/** Apply a shared snippet (and optional content) budget across one item list. */
function budgetItems<T extends BatchResultLike>(
  items: readonly T[],
  snippetCap: number,
  totalSnippetBudget: number,
  contentCap: number | undefined,
  totalContentBudget: number | undefined
): BudgetedItems<T> {
  const contentTarget = (item: T): number => {
    const length = item.content?.trim().length ?? 0;
    return contentCap !== undefined ? Math.min(length, contentCap) : length;
  };
  const snippetTargets = items.map((item) => Math.min(item.snippet.trim().length, snippetCap));
  const snippetCaps = distributeEvenly(snippetTargets, totalSnippetBudget);
  const contentCaps =
    totalContentBudget !== undefined
      ? distributeEvenly(items.map(contentTarget), totalContentBudget)
      : null;

  let snippetTruncated = false;
  let contentTruncated = false;
  const budgeted = items.map((item, index) => {
    const rawSnippet = item.snippet.trim();
    const snippet = truncateToBudget(rawSnippet, snippetCaps[index]!);
    if (snippet !== rawSnippet) snippetTruncated = true;
    const next = { ...item, snippet } as T;
    if (!contentCaps) return next;

    const rawContent = item.content?.trim();
    if (rawContent === undefined || rawContent.length === 0) return next;
    const content = truncateToBudget(rawContent, contentCaps[index]!);
    if (content !== rawContent) contentTruncated = true;
    const { content: _dropped, ...rest } = next as T & { content?: string };
    return (content ? { ...rest, content } : rest) as T;
  });

  const sum = (pick: (item: T) => number): number =>
    budgeted.reduce((total, item) => total + pick(item), 0);
  return {
    items: budgeted,
    snippetCharsUsed: sum((item) => item.snippet.length),
    snippetTruncated,
    contentCharsUsed: sum((item) => item.content?.length ?? 0),
    contentTruncated
  };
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
  const merged = options.mergeResults === true;

  if (merged) {
    const all = mergeGroups(groups);
    const limit = options.maxTotalResults;
    const capped = limit !== undefined && all.length > limit ? all.slice(0, limit) : all;
    const budgeted = budgetItems(
      capped,
      snippetCap,
      totalSnippetBudget,
      contentCap,
      totalContentBudget
    );
    const metadata: BatchBudgetMetadata = {
      snippetCap,
      totalSnippetBudget,
      snippetCharsUsed: budgeted.snippetCharsUsed,
      snippetTruncated: budgeted.snippetTruncated,
      ...(includeContentBudget
        ? {
            ...(contentCap !== undefined ? { contentCap } : {}),
            totalContentBudget: totalContentBudget!,
            contentCharsUsed: budgeted.contentCharsUsed,
            contentTruncated: budgeted.contentTruncated
          }
        : {}),
      merged: true,
      returnedResults: budgeted.items.length,
      droppedResults: all.length - capped.length
    };
    return {
      groups: groups.map((group) => group.results),
      mergedResults: budgeted.items,
      snapshotResults: capped,
      metadata
    };
  }

  // Give every query a fair share of the total budget, then split that share
  // fairly across its results. Both passes count ellipsis characters.
  const snippetTargets = groups.map((group) =>
    group.results.reduce((sum, item) => sum + Math.min(item.snippet.trim().length, snippetCap), 0)
  );
  const groupSnippetCaps = distributeEvenly(snippetTargets, totalSnippetBudget);
  const contentTargets = groups.map((group) =>
    group.results.reduce((sum, item) => {
      const length = item.content?.trim().length ?? 0;
      return sum + (contentCap !== undefined ? Math.min(length, contentCap) : length);
    }, 0)
  );
  const groupContentCaps = includeContentBudget
    ? distributeEvenly(contentTargets, totalContentBudget!)
    : null;

  let snippetTruncated = false;
  let contentTruncated = false;
  let snippetCharsUsed = 0;
  let contentCharsUsed = 0;
  const budgetedGroups = groups.map((group, groupIndex) => {
    const budgeted = budgetItems(
      group.results,
      snippetCap,
      groupSnippetCaps[groupIndex]!,
      contentCap,
      groupContentCaps ? groupContentCaps[groupIndex]! : undefined
    );
    snippetTruncated = snippetTruncated || budgeted.snippetTruncated;
    contentTruncated = contentTruncated || budgeted.contentTruncated;
    snippetCharsUsed += budgeted.snippetCharsUsed;
    contentCharsUsed += budgeted.contentCharsUsed;
    return budgeted.items;
  });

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
    merged: false,
    returnedResults: budgetedGroups.reduce((total, group) => total + group.length, 0),
    droppedResults: 0
  };

  return { groups: budgetedGroups, metadata };
}
