import type {
  ProviderContext,
  ProviderMetadata,
  ProviderSearchInput,
  ProviderSearchResponse
} from "@searchhub/provider-contract";

import { asArray, asRecord, BaseProviderAdapter, businessError } from "../base.js";
import { requestJson, requireCredential, toSearchResult, type Fetcher } from "../http-client.js";

const metadata: ProviderMetadata = {
  id: "zhipu",
  name: "Zhipu Standard",
  description: "Zhipu standard web search API",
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
  website: "https://bigmodel.cn",
  signupUrl: "https://bigmodel.cn/apikey/platform"
};
const recency = { day: "oneDay", week: "oneWeek", month: "oneMonth", year: "oneYear" } as const;

export class ZhipuAdapter extends BaseProviderAdapter {
  readonly metadata = metadata;
  constructor(fetcher?: Fetcher) {
    super("https://open.bigmodel.cn/api/paas/v4/web_search", fetcher);
  }
  override async search(
    input: ProviderSearchInput,
    context: ProviderContext
  ): Promise<ProviderSearchResponse> {
    this.assertSupportedFilters(input);
    if ([...input.query].length > 70)
      businessError(this.metadata.name, { message: "query must contain at most 70 characters" });
    const response = asRecord(
      await requestJson({
        url: this.endpoint(context.endpoint),
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${requireCredential(context, this.metadata.name)}`
        },
        body: {
          search_query: input.query,
          search_engine: "search_std",
          search_intent: false,
          count: input.maxResults,
          ...(input.freshness ? { search_recency_filter: recency[input.freshness] } : {})
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal,
        ...(this.fetcher ? { fetcher: this.fetcher } : {})
      })
    );
    if (!response) businessError(this.metadata.name, {});
    if (
      response.error ||
      (response.code !== undefined &&
        ![0, 200, "0", "200"].includes(response.code as number | string))
    )
      businessError(this.metadata.name, response);
    if (!Array.isArray(response.search_result))
      businessError(this.metadata.name, { message: "search_result must be an array" });
    const rows = asArray(response.search_result);
    const results = rows
      .flatMap((row) => {
        const item = asRecord(row);
        if (!item) return [];
        const result = toSearchResult({
          title: item.title,
          url: item.link,
          snippet: item.content,
          content: item.content,
          publishedAt: item.publish_date
        });
        return result ? [result] : [];
      })
      .slice(0, input.maxResults);
    if (rows.length > 0 && results.length === 0)
      businessError(this.metadata.name, { message: "No usable result URLs" });
    return { results, rawResultCount: rows.length };
  }
}
