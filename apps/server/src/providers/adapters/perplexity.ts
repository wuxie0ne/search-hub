import type { ProviderMetadata, ProviderResultItem, SearchRequest } from "../../core/types.js";
import { ProviderError } from "../../core/types.js";
import {
  asArray,
  asRecord,
  assertSupportedFilters,
  requestJson,
  requireCredential,
  resolveEndpoint,
  str,
  type JsonFetcher,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderSearchOutput
} from "../base.js";

export const perplexityMetadata: ProviderMetadata = {
  id: "perplexity",
  name: "Perplexity",
  description: "Perplexity Search API with language, region, and recency filters",
  credentialMode: "required",
  capabilities: ["web_search", "news_search", "research"],
  supportedFilters: {
    language: true,
    region: true,
    freshness: true,
    includeDomains: false,
    excludeDomains: false
  },
  maxResults: 20,
  website: "https://perplexity.ai",
  defaultEndpoint: "https://api.perplexity.ai/search"
};

export class PerplexityAdapter implements ProviderAdapter {
  readonly metadata = perplexityMetadata;
  readonly #fetcher?: JsonFetcher;

  constructor(fetcher?: JsonFetcher) {
    if (fetcher) this.#fetcher = fetcher;
  }

  async search(input: SearchRequest, context: ProviderContext): Promise<ProviderSearchOutput> {
    assertSupportedFilters(this.metadata, input);
    const apiKey = requireCredential(context, this.metadata.name);
    const url = resolveEndpoint(context.endpoint, this.metadata.defaultEndpoint);

    const payload = await requestJson(
      {
        url,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`
        },
        body: {
          query: input.query,
          max_results: Math.min(input.maxResults, this.metadata.maxResults),
          search_type: "web",
          ...(input.region ? { country: input.region.toUpperCase() } : {}),
          ...(input.language ? { search_language_filter: [input.language.toLowerCase()] } : {}),
          ...(input.freshness ? { search_recency_filter: input.freshness } : {})
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal
      },
      this.#fetcher
    );
    if (payload.error || !Array.isArray(payload.results)) {
      throw new ProviderError({
        code: "bad_response",
        message: "Perplexity response missing results",
        retryable: false,
        affectsCredential: false
      });
    }
    const items: ProviderResultItem[] = [];
    for (const row of asArray(payload.results)) {
      const r = asRecord(row);
      const itemUrl = str(r?.url);
      if (!r || !itemUrl) continue;
      items.push({
        title: str(r.title) ?? itemUrl,
        url: itemUrl,
        snippet: str(r.snippet) ?? "",
        ...(str(r.date) ? { publishedAt: str(r.date) } : {})
      });
    }
    return { items: items.slice(0, input.maxResults), rawCount: payload.results.length };
  }
}
