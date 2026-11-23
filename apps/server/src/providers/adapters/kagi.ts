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

export const kagiMetadata: ProviderMetadata = {
  id: "kagi",
  name: "Kagi",
  description: "Kagi high-signal ad-free web search API",
  credentialMode: "required",
  capabilities: ["web_search"],
  supportedFilters: {
    language: false,
    region: false,
    freshness: true,
    includeDomains: false,
    excludeDomains: false
  },
  maxResults: 20,
  website: "https://kagi.com",
  defaultEndpoint: "https://kagi.com/api/v1/search"
};

export class KagiAdapter implements ProviderAdapter {
  readonly metadata = kagiMetadata;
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
          workflow: "search",
          limit: Math.min(input.maxResults, this.metadata.maxResults),
          ...(input.freshness ? { lens: { time_relative: input.freshness } } : {})
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal
      },
      this.#fetcher
    );
    if (payload.error) {
      throw new ProviderError({
        code: "bad_response",
        message: "Kagi returned error payload",
        retryable: false,
        affectsCredential: false
      });
    }
    const rows = asArray(asRecord(payload.data)?.search);
    const items: ProviderResultItem[] = [];
    for (const row of rows) {
      const r = asRecord(row);
      const itemUrl = str(r?.url);
      if (!r || !itemUrl) continue;
      items.push({
        title: str(r.title) ?? itemUrl,
        url: itemUrl,
        snippet: str(r.snippet) ?? "",
        ...(str(r.published) ? { publishedAt: str(r.published) } : {})
      });
    }
    return { items: items.slice(0, input.maxResults), rawCount: rows.length };
  }
}
