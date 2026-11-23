import type { ProviderResultItem, SearchResult } from "./types.js";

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
  if ((parsed.protocol === "http:" && parsed.port === "80") || (parsed.protocol === "https:" && parsed.port === "443")) {
    parsed.port = "";
  }
  for (const key of [...parsed.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (lower.startsWith("utm_") || TRACKING_PARAMS.has(lower)) {
      parsed.searchParams.delete(key);
    }
  }
  parsed.searchParams.sort();
  let formatted = parsed.toString();
  if (formatted.endsWith("/") && parsed.pathname === "/" && !parsed.search) {
    formatted = formatted.slice(0, -1);
  }
  return formatted;
}

export function normalizeProviderResults(
  providerId: string,
  items: readonly ProviderResultItem[]
): SearchResult[] {
  const seen = new Map<string, SearchResult>();
  for (const item of items) {
    const normalizedUrl = normalizeUrl(item.url);
    if (!normalizedUrl) continue;
    const candidate: SearchResult = {
      title: item.title.trim() || normalizedUrl,
      url: item.url.trim(),
      normalizedUrl,
      snippet: item.snippet.trim(),
      ...(item.content ? { content: item.content.trim() } : {}),
      ...(item.publishedAt ? { publishedAt: item.publishedAt.trim() } : {}),
      ...(item.author ? { author: item.author.trim() } : {}),
      ...(item.score !== undefined ? { score: item.score } : {}),
      providers: [providerId]
    };
    const existing = seen.get(normalizedUrl);
    if (!existing) {
      seen.set(normalizedUrl, candidate);
    } else if (candidate.snippet.length > existing.snippet.length) {
      seen.set(normalizedUrl, { ...candidate, providers: existing.providers });
    }
  }
  return [...seen.values()];
}
