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

const RECENCY = { day: "oneDay", week: "oneWeek", month: "oneMonth", year: "oneYear" } as const;

export const zhipuMetadata: ProviderMetadata = {
  id: "zhipu",
  name: "Zhipu",
  description: "Zhipu (BigModel) standard web & news search API",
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
  website: "https://bigmodel.cn",
  defaultEndpoint: "https://open.bigmodel.cn/api/paas/v4/web_search"
};

export class ZhipuAdapter implements ProviderAdapter {
  readonly metadata = zhipuMetadata;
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
          search_query: input.query.slice(0, 70),
          search_engine: "search_std",
          search_intent: false,
          count: Math.min(input.maxResults, this.metadata.maxResults),
          ...(input.freshness ? { search_recency_filter: RECENCY[input.freshness] } : {})
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal
      },
      this.#fetcher
    );
    if (
      payload.error ||
      (payload.code !== undefined &&
        ![0, 200, "0", "200"].includes(payload.code as string | number))
    ) {
      throw new ProviderError({
        code: "bad_response",
        message: "Zhipu returned error response",
        retryable: false,
        affectsCredential: false
      });
    }
    const rows = asArray(payload.search_result);
    const items: ProviderResultItem[] = [];
    for (const row of rows) {
      const r = asRecord(row);
      const itemUrl = str(r?.link);
      if (!r || !itemUrl) continue;
      items.push({
        title: str(r.title) ?? itemUrl,
        url: itemUrl,
        snippet: str(r.content) ?? "",
        ...(str(r.publish_date) ? { publishedAt: str(r.publish_date) } : {})
      });
    }
    return { items: items.slice(0, input.maxResults), rawCount: rows.length };
  }
}
