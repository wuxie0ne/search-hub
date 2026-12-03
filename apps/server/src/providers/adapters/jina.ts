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

export const jinaMetadata: ProviderMetadata = {
  id: "jina",
  name: "Jina",
  description: "Jina Search API returning clean LLM-ready web snippets",
  credentialMode: "required",
  capabilities: ["web_search"],
  supportedFilters: {
    language: true,
    region: true,
    freshness: false,
    includeDomains: false,
    excludeDomains: false
  },
  maxResults: 20,
  website: "https://jina.ai",
  defaultEndpoint: "https://s.jina.ai/search"
};

export class JinaAdapter implements ProviderAdapter {
  readonly metadata = jinaMetadata;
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
          Accept: "application/json",
          Authorization: `Bearer ${apiKey}`,
          ...(input.includeContent ? {} : { "X-Respond-With": "no-content" })
        },
        body: {
          q: input.query,
          num: Math.min(input.maxResults, this.metadata.maxResults),
          ...(input.region ? { gl: input.region } : {}),
          ...(input.language ? { hl: input.language } : {})
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal
      },
      this.#fetcher
    );

    if (!Array.isArray(payload.data)) {
      throw new ProviderError({
        code: "bad_response",
        message: str(payload.message) ?? "Jina response missing data array",
        retryable: false,
        affectsCredential: false
      });
    }

    const rows = asArray(payload.data);
    const items: ProviderResultItem[] = [];
    for (const row of rows) {
      const r = asRecord(row);
      const itemUrl = str(r?.url);
      if (!r || !itemUrl) continue;
      items.push({
        title: str(r.title) ?? itemUrl,
        url: itemUrl,
        snippet: str(r.description) ?? str(r.content)?.slice(0, 400) ?? "",
        ...(input.includeContent && str(r.content) ? { content: str(r.content) } : {}),
        ...(str(r.publishedTime) ? { publishedAt: str(r.publishedTime) } : {})
      });
    }
    return { items: items.slice(0, input.maxResults), rawCount: rows.length };
  }
}
