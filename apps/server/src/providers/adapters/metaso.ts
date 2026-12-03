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

export const metasoMetadata: ProviderMetadata = {
  id: "metaso",
  name: "Metaso",
  description: "Metaso Chinese web and academic paper search API",
  credentialMode: "required",
  capabilities: ["web_search", "academic_search"],
  supportedFilters: {
    language: false,
    region: false,
    freshness: false,
    includeDomains: false,
    excludeDomains: false
  },
  maxResults: 50,
  website: "https://metaso.cn",
  defaultEndpoint: "https://metaso.cn/api/v1/search"
};

export class MetasoAdapter implements ProviderAdapter {
  readonly metadata = metasoMetadata;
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
          q: input.query,
          scope: input.intent === "academic" ? "paper" : "webpage",
          size: Math.min(input.maxResults, this.metadata.maxResults),
          concise: true
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal
      },
      this.#fetcher
    );
    const rows = asArray(
      payload.webpages ?? payload.results ?? payload.papers ?? payload.documents ?? payload.data
    );
    const items: ProviderResultItem[] = [];
    for (const row of rows) {
      const r = asRecord(row);
      const itemUrl = str(r?.link) ?? str(r?.url);
      if (!r || !itemUrl) continue;
      items.push({
        title: str(r.title) ?? itemUrl,
        url: itemUrl,
        snippet: str(r.snippet) ?? "",
        ...(input.includeContent && str(r.content) ? { content: str(r.content) } : {}),
        ...(str(r.date) ? { publishedAt: str(r.date) } : {}),
        ...(str(r.author) ? { author: str(r.author) } : {})
      });
    }
    return { items: items.slice(0, input.maxResults), rawCount: rows.length };
  }
}
