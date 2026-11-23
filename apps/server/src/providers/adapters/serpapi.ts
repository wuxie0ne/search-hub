import type { ProviderMetadata, ProviderResultItem, SearchRequest } from "../../core/types.js";
import { ProviderError } from "../../core/types.js";
import {
  asArray,
  asRecord,
  assertSupportedFilters,
  num,
  requestJson,
  requireCredential,
  resolveEndpoint,
  str,
  type JsonFetcher,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderSearchOutput
} from "../base.js";

const TBS = { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" } as const;

export const serpapiMetadata: ProviderMetadata = {
  id: "serpapi",
  name: "SerpApi",
  description: "SerpApi Google & Google Scholar search API",
  credentialMode: "required",
  capabilities: ["web_search", "news_search", "academic_search"],
  supportedFilters: {
    language: true,
    region: true,
    freshness: true,
    includeDomains: false,
    excludeDomains: false
  },
  maxResults: 20,
  website: "https://serpapi.com",
  defaultEndpoint: "https://serpapi.com/search"
};

export class SerpApiAdapter implements ProviderAdapter {
  readonly metadata = serpapiMetadata;
  readonly #fetcher?: JsonFetcher;

  constructor(fetcher?: JsonFetcher) {
    if (fetcher) this.#fetcher = fetcher;
  }

  async search(input: SearchRequest, context: ProviderContext): Promise<ProviderSearchOutput> {
    assertSupportedFilters(this.metadata, input);
    const apiKey = requireCredential(context, this.metadata.name);
    const url = new URL(resolveEndpoint(context.endpoint, this.metadata.defaultEndpoint));
    url.searchParams.set("engine", input.intent === "academic" ? "google_scholar" : "google");
    url.searchParams.set("output", "json");
    url.searchParams.set("q", input.query);
    url.searchParams.set("num", String(Math.min(input.maxResults, this.metadata.maxResults)));
    url.searchParams.set("api_key", apiKey);
    if (input.region) url.searchParams.set("gl", input.region);
    if (input.language) url.searchParams.set("hl", input.language);
    if (input.freshness) url.searchParams.set("tbs", TBS[input.freshness]);
    if (input.intent === "news") url.searchParams.set("tbm", "nws");

    const payload = await requestJson(
      {
        url: url.href,
        method: "GET",
        headers: { Accept: "application/json" },
        timeoutMs: context.timeoutMs,
        signal: context.signal
      },
      this.#fetcher
    );
    if (payload.error && asRecord(payload.search_metadata)?.status !== "Success") {
      throw new ProviderError({
        code: "bad_response",
        message: str(payload.error) ?? "SerpApi returned error",
        retryable: false,
        affectsCredential: false
      });
    }
    const rows = asArray(payload.organic_results ?? payload.news_results);
    const items: ProviderResultItem[] = [];
    for (const row of rows) {
      const r = asRecord(row);
      const itemUrl = str(r?.link);
      if (!r || !itemUrl) continue;
      items.push({
        title: str(r.title) ?? itemUrl,
        url: itemUrl,
        snippet: str(r.snippet) ?? "",
        ...(str(r.date) ? { publishedAt: str(r.date) } : {}),
        ...(num(r.position) !== undefined ? { score: 1 / Math.max(1, num(r.position)!) } : {})
      });
    }
    return { items: items.slice(0, input.maxResults), rawCount: rows.length };
  }
}
