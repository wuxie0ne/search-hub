import type { ProviderMetadata, ProviderResultItem, SearchRequest } from "../../core/types.js";
import {
  asArray,
  asRecord,
  assertSupportedFilters,
  num,
  requestJson,
  resolveEndpoint,
  str,
  type JsonFetcher,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderSearchOutput
} from "../base.js";

function buildSearxngQuery(input: SearchRequest): string {
  const parts = [input.query];
  if (input.includeDomains.length === 1) {
    parts.push(`site:${input.includeDomains[0]}`);
  } else if (input.includeDomains.length > 1) {
    parts.push(`(${input.includeDomains.map((d) => `site:${d}`).join(" OR ")})`);
  }
  for (const domain of input.excludeDomains) {
    parts.push(`-site:${domain}`);
  }
  return parts.join(" ");
}

function resolveCategory(intent: SearchRequest["intent"]): string {
  if (intent === "news") return "news";
  if (intent === "academic") return "science";
  return "general";
}

export const searxngMetadata: ProviderMetadata = {
  id: "searxng",
  name: "SearXNG",
  description:
    "Self-hosted or custom SearXNG metasearch JSON API (set baseUrl in provider settings)",
  credentialMode: "optional",
  capabilities: ["web_search", "news_search", "academic_search"],
  supportedFilters: {
    language: true,
    region: false,
    freshness: true,
    includeDomains: true,
    excludeDomains: true
  },
  maxResults: 30,
  website: "https://docs.searxng.org",
  defaultEndpoint: "https://searx.be/search"
};

export class SearxngAdapter implements ProviderAdapter {
  readonly metadata = searxngMetadata;
  readonly #fetcher?: JsonFetcher;

  constructor(fetcher?: JsonFetcher) {
    if (fetcher) this.#fetcher = fetcher;
  }

  async search(input: SearchRequest, context: ProviderContext): Promise<ProviderSearchOutput> {
    assertSupportedFilters(this.metadata, input);
    const url = new URL(resolveEndpoint(context.endpoint, this.metadata.defaultEndpoint));
    url.searchParams.set("format", "json");
    url.searchParams.set("q", buildSearxngQuery(input));
    url.searchParams.set("categories", resolveCategory(input.intent));
    if (input.language) url.searchParams.set("language", input.language);
    if (input.freshness) url.searchParams.set("time_range", input.freshness);

    const headers: Record<string, string> = { Accept: "application/json" };
    const cred = context.credential?.trim();
    if (cred) {
      headers.Authorization = `Bearer ${cred}`;
    }

    const payload = await requestJson(
      {
        url: url.href,
        method: "GET",
        headers,
        timeoutMs: context.timeoutMs,
        ...(context.proxy ? { proxy: context.proxy } : {}),
        signal: context.signal
      },
      this.#fetcher
    );

    const rows = asArray(payload.results);
    const items: ProviderResultItem[] = [];
    for (const row of rows) {
      const r = asRecord(row);
      const itemUrl = str(r?.url);
      if (!r || !itemUrl) continue;
      const publishedAt = str(r.publishedDate) ?? str(r.pubdate);
      const score = num(r.score);
      items.push({
        title: str(r.title) ?? itemUrl,
        url: itemUrl,
        snippet: str(r.content) ?? "",
        ...(publishedAt ? { publishedAt } : {}),
        ...(score !== undefined ? { score } : {})
      });
    }
    return { items: items.slice(0, input.maxResults), rawCount: rows.length };
  }
}
