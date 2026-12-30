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

export const keenableMetadata: ProviderMetadata = {
  id: "keenable",
  name: "Keenable",
  description: "Keenable AI search API (supports public keyless or API key)",
  credentialMode: "optional",
  capabilities: ["web_search"],
  supportedFilters: {
    language: false,
    region: false,
    freshness: false,
    includeDomains: false,
    excludeDomains: false
  },
  maxResults: 20,
  website: "https://keenable.ai",
  defaultEndpoint: "https://api.keenable.ai/v1/search"
};

export class KeenableAdapter implements ProviderAdapter {
  readonly metadata = keenableMetadata;
  readonly #fetcher?: JsonFetcher;

  constructor(fetcher?: JsonFetcher) {
    if (fetcher) this.#fetcher = fetcher;
  }

  async search(input: SearchRequest, context: ProviderContext): Promise<ProviderSearchOutput> {
    assertSupportedFilters(this.metadata, input);
    const apiKey = context.credential?.trim();
    const fallbackUrl = apiKey
      ? this.metadata.defaultEndpoint
      : "https://api.keenable.ai/v1/search/public";
    const url = resolveEndpoint(context.endpoint, fallbackUrl);

    const payload = await requestJson(
      {
        url,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Keenable-Title": "SearchHub",
          ...(apiKey ? { "X-API-Key": apiKey } : {})
        },
        body: {
          query: input.query,
          max_results: Math.min(input.maxResults, this.metadata.maxResults)
        },
        timeoutMs: context.timeoutMs,
        ...(context.proxy ? { proxy: context.proxy } : {}),
        signal: context.signal
      },
      this.#fetcher
    );
    if (!Array.isArray(payload.results)) {
      throw new ProviderError({
        code: "bad_response",
        message: "Keenable response missing results array",
        retryable: false,
        affectsCredential: false
      });
    }
    const items: ProviderResultItem[] = [];
    for (const row of asArray(payload.results)) {
      const r = asRecord(row);
      const itemUrl = str(r?.url);
      if (!r || !itemUrl) continue;
      items.push({
        title: str(r.title) ?? itemUrl,
        url: itemUrl,
        snippet: str(r.snippet) ?? str(r.description) ?? "",
        ...(num(r.score) !== undefined ? { score: num(r.score) } : {})
      });
    }
    return { items: items.slice(0, input.maxResults), rawCount: payload.results.length };
  }
}
