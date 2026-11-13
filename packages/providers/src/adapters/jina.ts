import type {
  ProviderContext,
  ProviderMetadata,
  ProviderSearchInput,
  ProviderSearchResponse
} from "@searchhub/provider-contract";

import { asArray, asRecord, BaseProviderAdapter, businessError } from "../base.js";
import { requestJson, requireCredential, toSearchResult, type Fetcher } from "../http-client.js";

const metadata: ProviderMetadata = {
  id: "jina",
  name: "Jina",
  description: "Jina Search API",
  credentialMode: "required",
  capabilities: ["web_search"],
  supportedFilters: {
    language: true,
    region: true,
    freshness: false,
    includeDomains: false,
    excludeDomains: false,
    pagination: false
  },
  maxResults: 20,
  protocol: "rest",
  implementationStatus: "simulated",
  website: "https://jina.ai",
  signupUrl: "https://jina.ai"
};

export class JinaAdapter extends BaseProviderAdapter {
  readonly metadata = metadata;
  constructor(fetcher?: Fetcher) {
    super("https://s.jina.ai/search", fetcher);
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
          Authorization: `Bearer ${requireCredential(context, this.metadata.name)}`,
          "X-Respond-With": "no-content"
        },
        body: {
          q: input.query,
          num: input.maxResults,
          ...(input.region ? { gl: input.region } : {}),
          ...(input.language ? { hl: input.language } : {})
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal,
        ...(this.fetcher ? { fetcher: this.fetcher } : {})
      })
    );
    if (!response) businessError(this.metadata.name, {});
    if (
      (response.code !== undefined && response.code !== 200) ||
      (response.status !== undefined && response.status !== 20_000) ||
      response.error
    )
      businessError(this.metadata.name, response);
    if (!Array.isArray(response.data))
      businessError(this.metadata.name, { message: "data must be an array" });
    const results = asArray(response.data)
      .flatMap((row) => {
        const item = asRecord(row);
        if (!item) return [];
        const result = toSearchResult({
          title: item.title,
          url: item.url,
          snippet: item.description,
          content: item.content,
          publishedAt: item.publishedTime
        });
        return result ? [result] : [];
      })
      .slice(0, input.maxResults);
    if (response.data.length > 0 && results.length === 0)
      businessError(this.metadata.name, { message: "No usable result URLs" });
    return { results, rawResultCount: response.data.length };
  }
}
