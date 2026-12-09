import type {
  Freshness,
  ProviderMetadata,
  ProviderResultItem,
  SearchRequest
} from "../../core/types.js";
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

const FRESHNESS_DAYS: Record<Freshness, number> = {
  day: 1,
  week: 7,
  month: 30,
  year: 365
};

function freshnessDateRange(freshness: Freshness): { fromDate: string; toDate: string } {
  const now = new Date();
  const from = new Date(now.getTime() - FRESHNESS_DAYS[freshness] * 86_400_000);
  return {
    fromDate: from.toISOString().slice(0, 10),
    toDate: now.toISOString().slice(0, 10)
  };
}

export const linkupMetadata: ProviderMetadata = {
  id: "linkup",
  name: "Linkup",
  description: "Linkup source-grounded web and news search API for AI agents",
  credentialMode: "required",
  capabilities: ["web_search", "news_search", "research"],
  supportedFilters: {
    language: false,
    region: false,
    freshness: true,
    includeDomains: true,
    excludeDomains: true
  },
  maxResults: 20,
  website: "https://www.linkup.so",
  defaultEndpoint: "https://api.linkup.so/v1/search"
};

export class LinkupAdapter implements ProviderAdapter {
  readonly metadata = linkupMetadata;
  readonly #fetcher?: JsonFetcher;

  constructor(fetcher?: JsonFetcher) {
    if (fetcher) this.#fetcher = fetcher;
  }

  async search(input: SearchRequest, context: ProviderContext): Promise<ProviderSearchOutput> {
    assertSupportedFilters(this.metadata, input);
    const apiKey = requireCredential(context, this.metadata.name);
    const url = resolveEndpoint(context.endpoint, this.metadata.defaultEndpoint);

    const dateRange = input.freshness ? freshnessDateRange(input.freshness) : undefined;
    const payload = await requestJson(
      {
        url,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`
        },
        body: {
          q: input.query,
          depth: "standard",
          outputType: "searchResults",
          maxResults: Math.min(input.maxResults, this.metadata.maxResults),
          includeImages: false,
          ...(dateRange ?? {}),
          ...(input.includeDomains.length > 0 ? { includeDomains: input.includeDomains } : {}),
          ...(input.excludeDomains.length > 0 ? { excludeDomains: input.excludeDomains } : {})
        },
        timeoutMs: context.timeoutMs,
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
      items.push({
        title: str(r.name) ?? str(r.title) ?? itemUrl,
        url: itemUrl,
        snippet: str(r.content) ?? str(r.snippet) ?? ""
      });
    }
    return { items: items.slice(0, input.maxResults), rawCount: rows.length };
  }
}
