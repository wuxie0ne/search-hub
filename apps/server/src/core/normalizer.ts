import type { ProviderResultItem, SearchResult } from "./types.js";

export const DEFAULT_SNIPPET_MAX_CHARS = 1_200;
export const DEFAULT_CONTENT_MAX_CHARS = 6_000;

const TRACKING_PARAMS = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "ref_src",
  "igsh"
]);

export interface InlineQueryOperators {
  readonly cleanedQuery: string;
  readonly includeDomains: readonly string[];
  readonly excludeDomains: readonly string[];
  readonly negativeTerms: readonly string[];
  readonly hasBooleanOrQuotes: boolean;
}

const VALID_HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

/** Extract inline `site:`, `-site:`, and `-term` operators without misclassifying negative numbers like `-460`. */
export function parseInlineQueryOperators(query: string): InlineQueryOperators {
  const includeDomains: string[] = [];
  const excludeDomains: string[] = [];
  const negativeTerms: string[] = [];
  const keptTokens: string[] = [];

  for (const rawToken of query.trim().split(/\s+/)) {
    if (!rawToken) continue;
    const siteMatch = /^(-?)site:([^\s]+)$/i.exec(rawToken);
    if (siteMatch) {
      const isExclude = siteMatch[1] === "-";
      const target = siteMatch[2]!;
      const slashIdx = target.indexOf("/");
      const rawHost = (slashIdx >= 0 ? target.slice(0, slashIdx) : target)
        .toLowerCase()
        .replace(/^www\./, "");
      const pathPart = slashIdx >= 0 ? target.slice(slashIdx + 1).replace(/^\/+|\/+$/g, "") : "";
      if (VALID_HOST_RE.test(rawHost)) {
        if (isExclude) {
          if (!excludeDomains.includes(rawHost)) excludeDomains.push(rawHost);
        } else {
          if (!includeDomains.includes(rawHost)) includeDomains.push(rawHost);
        }
        if (pathPart && !isExclude) keptTokens.push(pathPart);
        continue;
      }
    }

    const negMatch = /^-([a-zA-Z][a-zA-Z0-9._-]{1,})$/.exec(rawToken);
    if (negMatch) {
      const term = negMatch[1]!.toLowerCase();
      if (!negativeTerms.includes(term)) negativeTerms.push(term);
    }
    keptTokens.push(rawToken);
  }

  let cleanedQuery = keptTokens.join(" ").trim();
  if (!cleanedQuery && includeDomains.length > 0) {
    cleanedQuery = includeDomains[0]!;
  }

  return {
    cleanedQuery: cleanedQuery || query.trim(),
    includeDomains,
    excludeDomains,
    negativeTerms,
    hasBooleanOrQuotes: /"[^"]+"|\sOR\s/.test(query)
  };
}

/** Relax strict quotes and OR operators into plain keywords for empty-result fallback. */
export function relaxBooleanQuery(query: string): string {
  return query
    .replace(/"/g, " ")
    .replace(/(?:^|\s)OR(?=\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Filter out normalized results that match inline negative `-term` exclusions. */
export function filterNegativeTerms(
  results: readonly SearchResult[],
  negativeTerms: readonly string[]
): SearchResult[] {
  if (negativeTerms.length === 0) return [...results];
  return results.filter((item) => {
    const haystack = `${item.title} ${item.url} ${item.snippet}`.toLowerCase();
    return !negativeTerms.some((term) => haystack.includes(term));
  });
}

function hostMatchesDomain(hostname: string, domain: string): boolean {
  const cleanDomain = domain
    .trim()
    .toLowerCase()
    .replace(/^www\./, "");
  if (!cleanDomain) return false;
  return hostname === cleanDomain || hostname.endsWith(`.${cleanDomain}`);
}

/** Enforce include/exclude domain filters at the normalized result layer. */
export function filterByDomains(
  results: readonly SearchResult[],
  includeDomains: readonly string[],
  excludeDomains: readonly string[]
): SearchResult[] {
  if (includeDomains.length === 0 && excludeDomains.length === 0) return [...results];
  return results.filter((item) => {
    let hostname: string;
    try {
      hostname = new URL(item.normalizedUrl).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      return false;
    }
    if (includeDomains.length > 0 && !includeDomains.some((d) => hostMatchesDomain(hostname, d))) {
      return false;
    }
    if (excludeDomains.some((d) => hostMatchesDomain(hostname, d))) {
      return false;
    }
    return true;
  });
}

/** Truncate snippet at a natural whitespace boundary to keep default agent payloads bounded. */
export function truncateSnippet(raw: string, maxChars = DEFAULT_SNIPPET_MAX_CHARS): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const slice = trimmed.slice(0, maxChars);
  const minBoundary = Math.max(0, maxChars - 150);
  let cut = -1;
  for (let i = slice.length - 1; i >= minBoundary; i--) {
    if (/\s/.test(slice[i]!)) {
      cut = i;
      break;
    }
  }
  const body = (cut > 0 ? slice.slice(0, cut) : slice).trimEnd();
  return `${body}...`;
}

export function normalizeUrl(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  parsed.hash = "";
  parsed.hostname = parsed.hostname.toLowerCase();
  if (parsed.hostname.startsWith("www.") && parsed.hostname.length > 4) {
    parsed.hostname = parsed.hostname.slice(4);
  }
  if (
    (parsed.protocol === "http:" && parsed.port === "80") ||
    (parsed.protocol === "https:" && parsed.port === "443")
  ) {
    parsed.port = "";
  }
  if (parsed.hostname === "github.com") {
    const rawMatch = /^\/([^/]+)\/([^/]+)\/raw\/(?:refs\/heads\/)?(.+)$/.exec(parsed.pathname);
    if (rawMatch) {
      parsed.protocol = "https:";
      parsed.hostname = "raw.githubusercontent.com";
      parsed.pathname = `/${rawMatch[1]}/${rawMatch[2]}/${rawMatch[3]}`;
    }
  } else if (parsed.hostname === "raw.githubusercontent.com") {
    const refMatch = /^\/([^/]+)\/([^/]+)\/refs\/heads\/(.+)$/.exec(parsed.pathname);
    if (refMatch) {
      parsed.pathname = `/${refMatch[1]}/${refMatch[2]}/${refMatch[3]}`;
    }
  }
  for (const key of [...parsed.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (lower.startsWith("utm_") || TRACKING_PARAMS.has(lower)) {
      parsed.searchParams.delete(key);
    }
  }
  parsed.searchParams.sort();
  if (parsed.pathname.length > 1 && parsed.pathname.endsWith("/") && !parsed.search) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  }
  let formatted = parsed.toString();
  if (formatted.endsWith("/") && parsed.pathname === "/" && !parsed.search) {
    formatted = formatted.slice(0, -1);
  }
  return formatted;
}

export function mergeSearchResult(existing: SearchResult, incoming: SearchResult): SearchResult {
  const pickIncomingSnippet = incoming.snippet.length > existing.snippet.length;
  const existingIsUrlTitle =
    existing.title === existing.normalizedUrl || existing.title === existing.url;
  const incomingIsUrlTitle =
    incoming.title === incoming.normalizedUrl || incoming.title === incoming.url;
  const title =
    !existingIsUrlTitle && (incomingIsUrlTitle || !pickIncomingSnippet)
      ? existing.title
      : !incomingIsUrlTitle
        ? incoming.title
        : existing.title;
  const content =
    (incoming.content?.length ?? 0) > (existing.content?.length ?? 0)
      ? incoming.content
      : existing.content;
  const publishedAt = existing.publishedAt ?? incoming.publishedAt;
  const author = existing.author ?? incoming.author;
  const score =
    existing.score !== undefined && incoming.score !== undefined
      ? Math.max(existing.score, incoming.score)
      : (existing.score ?? incoming.score);

  return {
    title,
    url: pickIncomingSnippet ? incoming.url : existing.url,
    normalizedUrl: existing.normalizedUrl,
    snippet: pickIncomingSnippet ? incoming.snippet : existing.snippet,
    ...(content ? { content } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(author ? { author } : {}),
    ...(score !== undefined ? { score } : {}),
    providers: existing.providers
  };
}

export function normalizeProviderResults(
  providerId: string,
  items: readonly ProviderResultItem[],
  options: { maxSnippetChars?: number; maxContentChars?: number; includeContent?: boolean } = {}
): SearchResult[] {
  const maxSnippetChars = options.maxSnippetChars ?? DEFAULT_SNIPPET_MAX_CHARS;
  const maxContentChars = options.maxContentChars ?? DEFAULT_CONTENT_MAX_CHARS;
  const includeContent = options.includeContent ?? true;
  const seen = new Map<string, SearchResult>();
  for (const item of items) {
    const normalizedUrl = normalizeUrl(item.url);
    if (!normalizedUrl) continue;
    const boundedContent =
      includeContent && item.content ? truncateSnippet(item.content, maxContentChars) : undefined;
    const candidate: SearchResult = {
      title: item.title.trim() || normalizedUrl,
      url: item.url.trim(),
      normalizedUrl,
      snippet: truncateSnippet(item.snippet, maxSnippetChars),
      ...(boundedContent ? { content: boundedContent } : {}),
      ...(item.publishedAt ? { publishedAt: item.publishedAt.trim() } : {}),
      ...(item.author ? { author: item.author.trim() } : {}),
      ...(item.score !== undefined ? { score: item.score } : {}),
      providers: [providerId]
    };
    const existing = seen.get(normalizedUrl);
    if (!existing) {
      seen.set(normalizedUrl, candidate);
    } else {
      seen.set(normalizedUrl, mergeSearchResult(existing, candidate));
    }
  }
  return [...seen.values()];
}
