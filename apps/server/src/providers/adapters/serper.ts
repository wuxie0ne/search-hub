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

const TBS = { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" } as const;

export const serperMetadata: ProviderMetadata = {
  id: "serper",
  name: "Serper",
  description: "Google SERP search API with full language, region, and time filters",
  credentialMode: "required",
  capabilities: ["web_search", "news_search"],
  supportedFilters: {
    language: true,
    region: true,
    freshness: true,
    includeDomains: true,
    excludeDomains: true
  },
  maxResults: 20,
  website: "https://serper.dev",
  defaultEndpoint: "https://google.serper.dev/search"
};

export class SerperAdapter implements ProviderAdapter {
  readonly metadata = serperMetadata;
  readonly #fetcher?: JsonFetcher;

  constructor(fetcher?: JsonFetcher) {
    if (fetcher) this.#fetcher = fetcher;
  }

  async search(input: SearchRequest, context: ProviderContext): Promise<ProviderSearchOutput> {
    assertSupportedFilters(this.metadata, input);
    const apiKey = requireCredential(context, this.metadata.name);
    const base = resolveEndpoint(context.endpoint, this.metadata.defaultEndpoint);
    const url =
      input.intent === "news" && base.endsWith("/search")
        ? base.replace(/\/search$/, "/news")
        : base;

    const query = [
      input.query,
      ...input.includeDomains.map((d) => `site:${d}`),
      ...input.excludeDomains.map((d) => `-site:${d}`)
    ].join(" ");

    const payload = await requestJson(
      {
        url,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-KEY": apiKey
        },
        body: {
          q: query,
          num: Math.min(input.maxResults, this.metadata.maxResults),
          ...(input.region ? { gl: input.region } : {}),
          ...(input.language ? { hl: input.language } : {}),
          ...(input.freshness ? { tbs: TBS[input.freshness] } : {})
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal
      },
      this.#fetcher
    );

    const rawRows = input.intent === "news" ? (payload.news ?? payload.organic) : payload.organic;
    if (!Array.isArray(rawRows)) {
      throw new ProviderError({
        code: "bad_response",
        message: "Serper response missing results array",
        retryable: false,
        affectsCredential: false
      });
    }

    const rows = asArray(rawRows);
    const items: ProviderResultItem[] = [];
    for (const row of rows) {
      const r = asRecord(row);
      const itemUrl = str(r?.link);
      if (!r || !itemUrl) continue;
      items.push({
        title: str(r.title) ?? itemUrl,
        url: itemUrl,
        snippet: str(r.snippet) ?? "",
        ...(str(r.date) ? { publishedAt: str(r.date) } : {}),
        ...(num(r.position) !== undefined ? { score: 1 / Math.max(1, num(r.position)!) } : {})
      });
    }
    return { items: items.slice(0, input.maxResults), rawCount: rows.length };
  }
}
