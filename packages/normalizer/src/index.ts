import { createHash } from "node:crypto";

import type { ProviderSearchResponse, UnifiedSearchResult } from "@searchhub/provider-contract";

const TRACKING_PARAMETERS = /^(?:utm_.+|fbclid|gclid|mc_cid|mc_eid|ref|ref_src|spm)$/i;

export function cleanText(value: string, maxLength: number): string {
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export function canonicalizeUrl(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
  url.hash = "";
  url.hostname = url.hostname.toLowerCase();
  if (
    (url.protocol === "https:" && url.port === "443") ||
    (url.protocol === "http:" && url.port === "80")
  ) {
    url.port = "";
  }
  const preserved = [...url.searchParams.entries()]
    .filter(([key]) => !TRACKING_PARAMETERS.test(key))
    .sort(([leftKey, leftValue], [rightKey, rightValue]) =>
      leftKey === rightKey ? leftValue.localeCompare(rightValue) : leftKey.localeCompare(rightKey)
    );
  url.search = "";
  for (const [key, value] of preserved) url.searchParams.append(key, value);
  if (url.pathname.length > 1 && url.pathname.endsWith("/"))
    url.pathname = url.pathname.slice(0, -1);
  return url.href;
}

export function resultId(canonicalUrl: string): string {
  return createHash("sha256").update(canonicalUrl).digest("hex").slice(0, 24);
}

function normalizePublishedAt(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? `${trimmed}T00:00:00Z` : trimmed);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

export interface NormalizationStats {
  readonly providerCount: number;
  readonly skippedInvalidUrl: number;
  readonly skippedDuplicate: number;
}

export interface NormalizedBatch {
  readonly providerId: string;
  readonly results: readonly UnifiedSearchResult[];
  readonly rawResultCount: number;
  readonly stats: NormalizationStats;
}

export function normalizeProviderResponse(
  providerId: string,
  response: ProviderSearchResponse
): NormalizedBatch {
  const seen = new Set<string>();
  let invalid = 0;
  let duplicate = 0;
  const results: UnifiedSearchResult[] = [];
  for (const [index, raw] of response.results.entries()) {
    const canonical = canonicalizeUrl(raw.url);
    if (!canonical) {
      invalid += 1;
      continue;
    }
    if (seen.has(canonical)) {
      duplicate += 1;
      continue;
    }
    seen.add(canonical);
    const title = cleanText(raw.title || new URL(canonical).hostname, 500);
    const snippet = cleanText(raw.snippet, 5_000);
    const content = raw.content ? cleanText(raw.content, 100_000) : undefined;
    const publishedAt = normalizePublishedAt(raw.publishedAt);
    results.push({
      id: resultId(canonical),
      title,
      url: canonical,
      snippet,
      ...(content ? { content } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(raw.author && raw.author.trim() ? { author: cleanText(raw.author, 300) } : {}),
      domain: new URL(canonical).hostname,
      provider: providerId,
      providerRank: index + 1,
      ...(raw.providerScore !== undefined ? { providerScore: raw.providerScore } : {}),
      ...(raw.language ? { language: raw.language } : {}),
      ...(raw.rawMetadata ? { rawMetadata: { ...raw.rawMetadata } } : {})
    });
  }
  return {
    providerId,
    results,
    rawResultCount: response.rawResultCount,
    stats: { providerCount: 1, skippedInvalidUrl: invalid, skippedDuplicate: duplicate }
  };
}
