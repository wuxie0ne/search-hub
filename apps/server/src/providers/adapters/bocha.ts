import type { ProviderMetadata, ProviderResultItem, SearchRequest } from "../../core/types.js";
import { ProviderError } from "../../core/types.js";
import {
  asArray,
  asRecord,
  assertSupportedFilters,
  num,
  requestJson,
  requireCredential,
  resolveEndpoint,
  str,
  type JsonFetcher,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderSearchOutput
} from "../base.js";

const FRESHNESS = { day: "oneDay", week: "oneWeek", month: "oneMonth", year: "oneYear" } as const;

export const bochaMetadata: ProviderMetadata = {
  id: "bocha",
  name: "Bocha",
  description: "Bocha Chinese and global web/news search API",
  credentialMode: "required",
  capabilities: ["web_search", "news_search"],
  supportedFilters: {
    language: false,
    region: false,
    freshness: true,
    includeDomains: false,
    excludeDomains: false
  },
  maxResults: 50,
  website: "https://open.bochaai.com",
  defaultEndpoint: "https://api.bochaai.com/v1/web-search"
};

export class BochaAdapter implements ProviderAdapter {
  readonly metadata = bochaMetadata;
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
          count: Math.min(input.maxResults, this.metadata.maxResults),
          summary: input.includeContent,
          ...(input.freshness ? { freshness: FRESHNESS[input.freshness] } : {})
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal
      },
      this.#fetcher
    );

    if (payload.code !== undefined && payload.code !== 200 && payload.code !== "200") {
      throw new ProviderError({
        code: "bad_response",
        message: str(payload.msg) ?? str(payload.message) ?? "Bocha returned non-200 code",
        retryable: false,
        affectsCredential: false
      });
    }

    const data = asRecord(payload.data);
    const webPages = asRecord(data?.webPages);
    const rows = asArray(webPages?.value);
    const items: ProviderResultItem[] = [];
    for (const row of rows) {
      const r = asRecord(row);
      const itemUrl = str(r?.url);
      if (!r || !itemUrl) continue;
      items.push({
        title: str(r.name) ?? itemUrl,
        url: itemUrl,
        snippet: str(r.snippet) ?? "",
        ...(input.includeContent && str(r.summary) ? { content: str(r.summary) } : {}),
        ...(str(r.datePublished) ? { publishedAt: str(r.datePublished) } : {}),
        ...(num(r.score) !== undefined ? { score: num(r.score) } : {})
      });
    }
    return { items: items.slice(0, input.maxResults), rawCount: rows.length };
  }
}
