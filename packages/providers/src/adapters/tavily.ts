import type {
  ProviderContext,
  ProviderExtractInput,
  ProviderExtractResponse,
  ProviderMetadata,
  ProviderSearchInput,
  ProviderSearchResponse
} from "@searchhub/provider-contract";

import { asArray, asRecord, BaseProviderAdapter, businessError } from "../base.js";
import { requestJson, requireCredential, toSearchResult, type Fetcher } from "../http-client.js";

const metadata: ProviderMetadata = {
  id: "tavily",
  name: "Tavily",
  description: "Tavily search, extract, and research API",
  credentialMode: "optional",
  capabilities: ["web_search", "news_search", "extract", "research"],
  supportedFilters: {
    language: false,
    region: false,
    freshness: true,
    includeDomains: true,
    excludeDomains: true,
    pagination: false
  },
  maxResults: 20,
  protocol: "rest",
  implementationStatus: "live_verified",
  website: "https://tavily.com",
  signupUrl: "https://app.tavily.com"
};
const days = { day: 1, week: 7, month: 30, year: 365 } as const;

export class TavilyAdapter extends BaseProviderAdapter {
  readonly metadata = metadata;
  constructor(fetcher?: Fetcher) {
    super("https://api.tavily.com/search", fetcher);
  }
  override async search(
    input: ProviderSearchInput,
    context: ProviderContext
  ): Promise<ProviderSearchResponse> {
    this.assertSupportedFilters(input);
    const credential = context.credential?.trim();
    const response = asRecord(
      await requestJson({
        url: this.endpoint(context.endpoint),
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(credential
            ? { Authorization: `Bearer ${credential}` }
            : { "X-Tavily-Access-Mode": "keyless" })
        },
        body: {
          query: input.query,
          max_results: input.maxResults,
          topic: input.intent === "news" ? "news" : "general",
          search_depth: "basic",
          include_answer: false,
          ...(input.freshness ? { days: days[input.freshness] } : {}),
          ...(input.includeDomains.length ? { include_domains: input.includeDomains } : {}),
          ...(input.excludeDomains.length ? { exclude_domains: input.excludeDomains } : {})
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal,
        ...(this.fetcher ? { fetcher: this.fetcher } : {})
      })
    );
    if (!response || !Array.isArray(response.results))
      businessError(this.metadata.name, response ?? {});
    const rows = asArray(response.results);
    const results = rows
      .flatMap((row) => {
        const item = asRecord(row);
        if (!item) return [];
        const result = toSearchResult({
          title: item.title,
          url: item.url,
          snippet: item.content,
          content: item.raw_content,
          publishedAt: item.published_date,
          providerScore: item.score
        });
        return result ? [result] : [];
      })
      .slice(0, input.maxResults);
    if (rows.length > 0 && results.length === 0)
      businessError(this.metadata.name, { message: "No usable result URLs" });
    return { results, rawResultCount: rows.length };
  }
  override async extract(
    input: ProviderExtractInput,
    context: ProviderContext
  ): Promise<ProviderExtractResponse> {
    const response = asRecord(
      await requestJson({
        url: this.endpoint(context.endpoint).replace(/\/search$/, "/extract"),
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${requireCredential(context, this.metadata.name)}`
        },
        body: { urls: [input.url] },
        timeoutMs: context.timeoutMs,
        signal: context.signal,
        ...(this.fetcher ? { fetcher: this.fetcher } : {})
      })
    );
    const item = asRecord(asArray(response?.results)[0]);
    if (typeof item?.raw_content !== "string") businessError(this.metadata.name, response ?? {});
    const content = item.raw_content.slice(0, input.maxCharacters);
    return {
      url: input.url,
      ...(typeof item.title === "string" ? { title: item.title } : {}),
      content,
      truncated: item.raw_content.length > content.length,
      fetchedAt: new Date().toISOString()
    };
  }
}
