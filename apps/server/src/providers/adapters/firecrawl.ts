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

export const firecrawlMetadata: ProviderMetadata = {
  id: "firecrawl",
  name: "Firecrawl",
  description: "Firecrawl web search and markdown scraping API",
  credentialMode: "required",
  capabilities: ["web_search", "research"],
  supportedFilters: {
    language: false,
    region: false,
    freshness: false,
    includeDomains: false,
    excludeDomains: false
  },
  maxResults: 20,
  website: "https://firecrawl.dev",
  defaultEndpoint: "https://api.firecrawl.dev/v2/search"
};

export class FirecrawlAdapter implements ProviderAdapter {
  readonly metadata = firecrawlMetadata;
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
          limit: Math.min(input.maxResults, this.metadata.maxResults)
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal
      },
      this.#fetcher
    );
    if (payload.success === false) {
      throw new ProviderError({
        code: "bad_response",
        message: str(payload.error) ?? "Firecrawl returned failure",
        retryable: false,
        affectsCredential: false
      });
    }
    const data = asRecord(payload.data);
    const rows = asArray(data && Array.isArray(data.web) ? data.web : payload.data);
    const items: ProviderResultItem[] = [];
    for (const row of rows) {
      const r = asRecord(row);
      const itemUrl = str(r?.url);
      if (!r || !itemUrl) continue;
      items.push({
        title: str(r.title) ?? itemUrl,
        url: itemUrl,
        snippet: str(r.description) ?? str(r.markdown)?.slice(0, 400) ?? "",
        ...(input.includeContent && str(r.markdown) ? { content: str(r.markdown) } : {})
      });
    }
    return { items: items.slice(0, input.maxResults), rawCount: rows.length };
  }
}
