import type { ProviderMetadata, ProviderResultItem, SearchRequest } from "../../core/types.js";
import { ProviderError } from "../../core/types.js";
import {
  asArray,
  asRecord,
  assertSupportedFilters,
  num,
  requestJson,
  resolveEndpoint,
  str,
  type JsonFetcher,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderSearchOutput
} from "../base.js";

export const anysearchMetadata: ProviderMetadata = {
  id: "anysearch",
  name: "AnySearch",
  description: "AnySearch web search API (supports keyless or API key)",
  credentialMode: "optional",
  capabilities: ["web_search"],
  supportedFilters: {
    language: true,
    region: true,
    freshness: false,
    includeDomains: false,
    excludeDomains: false
  },
  maxResults: 20,
  website: "https://anysearch.com",
  defaultEndpoint: "https://api.anysearch.com/v1/search"
};

export class AnySearchAdapter implements ProviderAdapter {
  readonly metadata = anysearchMetadata;
  readonly #fetcher?: JsonFetcher;

  constructor(fetcher?: JsonFetcher) {
    if (fetcher) this.#fetcher = fetcher;
  }

  async search(input: SearchRequest, context: ProviderContext): Promise<ProviderSearchOutput> {
    assertSupportedFilters(this.metadata, input);
    const apiKey = context.credential?.trim();
    const url = resolveEndpoint(context.endpoint, this.metadata.defaultEndpoint);
    const payload = await requestJson(
      {
        url,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
        },
        body: {
          query: input.query,
          max_results: Math.min(input.maxResults, this.metadata.maxResults),
          format: "json",
          ...(input.region ? { zone: input.region === "cn" ? "cn" : "intl" } : {}),
          ...(input.language ? { language: input.language } : {})
        },
        timeoutMs: context.timeoutMs,
        ...(context.proxy ? { proxy: context.proxy } : {}),
        signal: context.signal
      },
      this.#fetcher
    );
    if (payload.code !== undefined && Number(payload.code) !== 0) {
      throw new ProviderError({
        code: "bad_response",
        message: str(payload.message) ?? "AnySearch returned non-zero code",
        retryable: false,
        affectsCredential: false
      });
    }
    const rows = asArray(asRecord(payload.data)?.results);
    const items: ProviderResultItem[] = [];
    for (const row of rows) {
      const r = asRecord(row);
      const itemUrl = str(r?.url) ?? str(r?.link);
      if (!r || !itemUrl) continue;
      items.push({
        title: str(r.title) ?? itemUrl,
        url: itemUrl,
        snippet: str(r.snippet) ?? str(r.description) ?? "",
        ...(num(r.score) !== undefined ? { score: num(r.score) } : {})
      });
    }
    return { items: items.slice(0, input.maxResults), rawCount: rows.length };
  }
}
