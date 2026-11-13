import type {
  ProviderContext,
  ProviderMetadata,
  ProviderSearchInput,
  ProviderSearchResponse
} from "@searchhub/provider-contract";

import { asArray, asRecord, BaseProviderAdapter, businessError } from "../base.js";
import { requestJson, requireCredential, toSearchResult, type Fetcher } from "../http-client.js";

const metadata: ProviderMetadata = {
  id: "bocha",
  name: "Bocha",
  description: "Bocha web and news search API",
  credentialMode: "required",
  capabilities: ["web_search", "news_search"],
  supportedFilters: {
    language: false,
    region: false,
    freshness: true,
    includeDomains: false,
    excludeDomains: false,
    pagination: false
  },
  maxResults: 50,
  protocol: "rest",
  implementationStatus: "simulated",
  website: "https://open.bochaai.com",
  documentationUrl: "https://api.bochaai.com/v1/web-search",
  signupUrl: "https://open.bochaai.com/api-keys"
};

const freshness = { day: "oneDay", week: "oneWeek", month: "oneMonth", year: "oneYear" } as const;

export class BochaAdapter extends BaseProviderAdapter {
  readonly metadata = metadata;
  constructor(fetcher?: Fetcher) {
    super("https://api.bochaai.com/v1/web-search", fetcher);
  }
  override async search(
    input: ProviderSearchInput,
    context: ProviderContext
  ): Promise<ProviderSearchResponse> {
    this.assertSupportedFilters(input);
    const response = asRecord(
      await requestJson({
        url: this.endpoint(context.endpoint),
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${requireCredential(context, this.metadata.name)}`
        },
        body: {
          query: input.query,
          count: input.maxResults,
          summary: false,
          ...(input.freshness ? { freshness: freshness[input.freshness] } : {})
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal,
        ...(this.fetcher ? { fetcher: this.fetcher } : {})
      })
    );
    if (!response) businessError(this.metadata.name, {});
    if (response.code !== undefined && ![200, "200"].includes(response.code as number | string))
      businessError(this.metadata.name, response);
    const data = asRecord(response.data);
    if (!data) businessError(this.metadata.name, response);
    const webPages = asRecord(data.webPages);
    if (data.webPages === undefined) return { results: [], rawResultCount: 0 };
    const rows = webPages ? asArray(webPages.value) : [];
    if (!webPages || (rows.length > 0 && !Array.isArray(webPages.value)))
      businessError(this.metadata.name, response);
    const results = rows
      .flatMap((row) => {
        const item = asRecord(row);
        if (!item) return [];
        const result = toSearchResult({
          title: item.name,
          url: item.url,
          snippet: item.snippet,
          content: item.summary,
          publishedAt: item.datePublished,
          providerScore: item.score
        });
        return result ? [result] : [];
      })
      .slice(0, input.maxResults);
    if (rows.length > 0 && results.length === 0)
      businessError(this.metadata.name, { message: "No usable result URLs" });
    return { results, rawResultCount: rows.length };
  }
}
