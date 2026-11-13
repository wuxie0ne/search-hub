import type {
  ProviderContext,
  ProviderMetadata,
  ProviderSearchInput,
  ProviderSearchResponse
} from "@searchhub/provider-contract";

import { asArray, asRecord, BaseProviderAdapter, businessError } from "../base.js";
import { requestJson, requireCredential, toSearchResult, type Fetcher } from "../http-client.js";

const metadata: ProviderMetadata = {
  id: "metaso",
  name: "Metaso",
  description: "Metaso web and academic search API",
  credentialMode: "required",
  capabilities: ["web_search", "academic_search"],
  supportedFilters: {
    language: false,
    region: false,
    freshness: false,
    includeDomains: false,
    excludeDomains: false,
    pagination: false
  },
  maxResults: 50,
  protocol: "rest",
  implementationStatus: "simulated",
  website: "https://metaso.cn",
  signupUrl: "https://metaso.cn/search-api/api-keys"
};

export class MetasoAdapter extends BaseProviderAdapter {
  readonly metadata = metadata;
  constructor(fetcher?: Fetcher) {
    super("https://metaso.cn/api/v1/search", fetcher);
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
          q: input.query,
          scope: input.intent === "academic" ? "paper" : "webpage",
          size: input.maxResults,
          concise: true
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal,
        ...(this.fetcher ? { fetcher: this.fetcher } : {})
      })
    );
    if (!response) businessError(this.metadata.name, {});
    const rowsValue =
      response.webpages ??
      response.results ??
      response.papers ??
      response.documents ??
      response.data;
    if (rowsValue === undefined) return { results: [], rawResultCount: 0 };
    if (!Array.isArray(rowsValue))
      businessError(this.metadata.name, { message: "results must be an array" });
    const rows = asArray(rowsValue);
    const results = rows
      .flatMap((row) => {
        const item = asRecord(row);
        if (!item) return [];
        const result = toSearchResult({
          title: item.title,
          url: item.link ?? item.url,
          snippet: item.snippet,
          content: item.content,
          publishedAt: item.date,
          author: item.author
        });
        return result ? [result] : [];
      })
      .slice(0, input.maxResults);
    if (rows.length > 0 && results.length === 0)
      businessError(this.metadata.name, { message: "No usable result URLs" });
    return { results, rawResultCount: rows.length };
  }
}
