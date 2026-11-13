import type {
  ProviderContext,
  ProviderMetadata,
  ProviderSearchInput,
  ProviderSearchResponse
} from "@searchhub/provider-contract";

import { asArray, asRecord, BaseProviderAdapter, businessError } from "../base.js";
import { requestJson, requireCredential, toSearchResult, type Fetcher } from "../http-client.js";

const metadata: ProviderMetadata = {
  id: "serper",
  name: "Serper",
  description: "Google results through Serper",
  credentialMode: "required",
  capabilities: ["web_search", "news_search", "shopping_search", "maps_search"],
  supportedFilters: {
    language: true,
    region: true,
    freshness: true,
    includeDomains: true,
    excludeDomains: true,
    pagination: false
  },
  maxResults: 10,
  protocol: "rest",
  implementationStatus: "simulated",
  website: "https://serper.dev",
  signupUrl: "https://serper.dev"
};
const tbs = { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" } as const;

export class SerperAdapter extends BaseProviderAdapter {
  readonly metadata = metadata;
  constructor(fetcher?: Fetcher) {
    super("https://google.serper.dev/search", fetcher);
  }
  override async search(
    input: ProviderSearchInput,
    context: ProviderContext
  ): Promise<ProviderSearchResponse> {
    this.assertSupportedFilters(input);
    const query = [
      input.query,
      ...input.includeDomains.map((domain) => `site:${domain}`),
      ...input.excludeDomains.map((domain) => `-site:${domain}`)
    ].join(" ");
    const response = asRecord(
      await requestJson({
        url: this.endpoint(context.endpoint),
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-KEY": requireCredential(context, this.metadata.name)
        },
        body: {
          q: query,
          num: input.maxResults,
          ...(input.region ? { gl: input.region } : {}),
          ...(input.language ? { hl: input.language } : {}),
          ...(input.freshness ? { tbs: tbs[input.freshness] } : {})
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal,
        ...(this.fetcher ? { fetcher: this.fetcher } : {})
      })
    );
    if (!response) businessError(this.metadata.name, {});
    if (response.error || response.message) businessError(this.metadata.name, response);
    if (!Array.isArray(response.organic))
      businessError(this.metadata.name, { message: "organic must be an array" });
    const rows = asArray(response.organic);
    const results = rows
      .flatMap((row) => {
        const item = asRecord(row);
        if (!item) return [];
        const result = toSearchResult({
          title: item.title,
          url: item.link,
          snippet: item.snippet,
          publishedAt: item.date,
          providerScore: item.position
        });
        return result ? [result] : [];
      })
      .slice(0, input.maxResults);
    if (rows.length > 0 && results.length === 0)
      businessError(this.metadata.name, { message: "No usable result URLs" });
    return { results, rawResultCount: rows.length };
  }
}
