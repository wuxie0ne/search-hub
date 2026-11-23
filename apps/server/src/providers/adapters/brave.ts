import type { ProviderMetadata, ProviderResultItem, SearchRequest } from "../../core/types.js";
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

const FRESHNESS = { day: "pd", week: "pw", month: "pm", year: "py" } as const;

export const braveMetadata: ProviderMetadata = {
  id: "brave",
  name: "Brave",
  description: "Brave independent web & news search API",
  credentialMode: "required",
  capabilities: ["web_search", "news_search"],
  supportedFilters: {
    language: true,
    region: true,
    freshness: true,
    includeDomains: false,
    excludeDomains: false
  },
  maxResults: 20,
  website: "https://brave.com/search/api",
  defaultEndpoint: "https://api.search.brave.com/res/v1/web/search"
};

export class BraveAdapter implements ProviderAdapter {
  readonly metadata = braveMetadata;
  readonly #fetcher?: JsonFetcher;

  constructor(fetcher?: JsonFetcher) {
    if (fetcher) this.#fetcher = fetcher;
  }

  async search(input: SearchRequest, context: ProviderContext): Promise<ProviderSearchOutput> {
    assertSupportedFilters(this.metadata, input);
    const apiKey = requireCredential(context, this.metadata.name);
    const url = new URL(resolveEndpoint(context.endpoint, this.metadata.defaultEndpoint));
    url.searchParams.set("q", input.query);
    url.searchParams.set("count", String(Math.min(input.maxResults, this.metadata.maxResults)));
    if (input.region) url.searchParams.set("country", input.region.toUpperCase());
    if (input.language) url.searchParams.set("search_lang", input.language);
    if (input.freshness) url.searchParams.set("freshness", FRESHNESS[input.freshness]);

    const payload = await requestJson(
      {
        url: url.href,
        method: "GET",
        headers: {
          Accept: "application/json",
          "X-Subscription-Token": apiKey
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal
      },
      this.#fetcher
    );
    const rows = asArray(asRecord(payload.web)?.results);
    const items: ProviderResultItem[] = [];
    for (const row of rows) {
      const r = asRecord(row);
      const itemUrl = str(r?.url);
      if (!r || !itemUrl) continue;
      items.push({
        title: str(r.title) ?? itemUrl,
        url: itemUrl,
        snippet: str(r.description) ?? "",
        ...(str(r.page_age) ? { publishedAt: str(r.page_age) } : {})
      });
    }
    return { items: items.slice(0, input.maxResults), rawCount: rows.length };
  }
}
