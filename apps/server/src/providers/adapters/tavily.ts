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

const DAYS = { day: 1, week: 7, month: 30, year: 365 } as const;

export const tavilyMetadata: ProviderMetadata = {
  id: "tavily",
  name: "Tavily",
  description: "AI-native web and news search API with domain and recency filters",
  credentialMode: "required",
  capabilities: ["web_search", "news_search", "research"],
  supportedFilters: {
    language: false,
    region: false,
    freshness: true,
    includeDomains: true,
    excludeDomains: true
  },
  maxResults: 20,
  website: "https://tavily.com",
  defaultEndpoint: "https://api.tavily.com/search"
};

export class TavilyAdapter implements ProviderAdapter {
  readonly metadata = tavilyMetadata;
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
          max_results: Math.min(input.maxResults, this.metadata.maxResults),
          topic: input.intent === "news" ? "news" : "general",
          search_depth: "basic",
          include_answer: false,
          ...(input.includeContent ? { include_raw_content: "markdown" } : {}),
          ...(input.freshness ? { days: DAYS[input.freshness] } : {}),
          ...(input.includeDomains.length ? { include_domains: input.includeDomains } : {}),
          ...(input.excludeDomains.length ? { exclude_domains: input.excludeDomains } : {})
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal
      },
      this.#fetcher
    );

    if (!Array.isArray(payload.results)) {
      throw new ProviderError({
        code: "bad_response",
        message: "Tavily response missing results array",
        retryable: false,
        affectsCredential: false
      });
    }

    const rows = asArray(payload.results);
    const items: ProviderResultItem[] = [];
    for (const row of rows) {
      const r = asRecord(row);
      const itemUrl = str(r?.url);
      if (!r || !itemUrl) continue;
      const rawContent = str(r.raw_content);
      items.push({
        title: str(r.title) ?? itemUrl,
        url: itemUrl,
        snippet: str(r.content) ?? "",
        ...(input.includeContent && rawContent ? { content: rawContent.slice(0, 4_000) } : {}),
        ...(str(r.published_date) ? { publishedAt: str(r.published_date) } : {}),
        ...(num(r.score) !== undefined ? { score: num(r.score) } : {})
      });
    }
    return { items: items.slice(0, input.maxResults), rawCount: rows.length };
  }
}
