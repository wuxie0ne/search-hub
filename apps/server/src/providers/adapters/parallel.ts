import type { ProviderMetadata, ProviderResultItem, SearchRequest } from "../../core/types.js";
import { ProviderError } from "../../core/types.js";
import {
  asArray,
  asRecord,
  assertSupportedFilters,
  requestJson,
  resolveEndpoint,
  str,
  type JsonFetcher,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderSearchOutput
} from "../base.js";
import { callRemoteMcpTool } from "../remote-mcp.js";

export const parallelMetadata: ProviderMetadata = {
  id: "parallel",
  name: "Parallel",
  description: "Parallel multi-source web search (supports keyless MCP or API key)",
  credentialMode: "optional",
  capabilities: ["web_search", "research"],
  supportedFilters: {
    language: false,
    region: false,
    freshness: false,
    includeDomains: false,
    excludeDomains: false
  },
  maxResults: 20,
  website: "https://parallel.ai",
  defaultEndpoint: "https://api.parallel.ai/v1/search"
};

function mapRows(rows: readonly unknown[]): ProviderResultItem[] {
  const items: ProviderResultItem[] = [];
  for (const row of rows) {
    const r = asRecord(row);
    const itemUrl = str(r?.url);
    if (!r || !itemUrl) continue;
    const excerpts = asArray(r.excerpts)
      .filter((v): v is string => typeof v === "string")
      .join("\n\n")
      .slice(0, 2_000);
    items.push({
      title: str(r.title) ?? itemUrl,
      url: itemUrl,
      snippet: excerpts || str(r.snippet) || "",
      ...(str(r.publish_date) ? { publishedAt: str(r.publish_date) } : {})
    });
  }
  return items;
}

export class ParallelAdapter implements ProviderAdapter {
  readonly metadata = parallelMetadata;
  readonly #fetcher?: JsonFetcher;

  constructor(fetcher?: JsonFetcher) {
    if (fetcher) this.#fetcher = fetcher;
  }

  async search(input: SearchRequest, context: ProviderContext): Promise<ProviderSearchOutput> {
    assertSupportedFilters(this.metadata, input);
    const apiKey = context.credential?.trim();
    if (!apiKey) {
      const { structured, text } = await callRemoteMcpTool({
        ...(context.proxy ? { proxy: context.proxy } : {}),
        endpoint: context.endpoint ?? "https://mcp.parallel.ai/mcp",
        toolName: "web_search",
        args: { objective: input.query, search_queries: [input.query] },
        signal: context.signal
      });
      const raw =
        structured?.results ?? (text ? (JSON.parse(text) as Record<string, unknown>)?.results : []);
      const items = mapRows(asArray(raw));
      return { items: items.slice(0, input.maxResults), rawCount: items.length };
    }

    const url = resolveEndpoint(context.endpoint, this.metadata.defaultEndpoint);
    const payload = await requestJson(
      {
        url,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey
        },
        body: {
          objective: input.query,
          search_queries: [input.query],
          mode: "fast",
          advanced_settings: { max_results: Math.min(input.maxResults, this.metadata.maxResults) }
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal
      },
      this.#fetcher
    );
    if (!Array.isArray(payload.results)) {
      throw new ProviderError({
        code: "bad_response",
        message: "Parallel response missing results array",
        retryable: false,
        affectsCredential: false
      });
    }
    const items = mapRows(payload.results);
    return { items: items.slice(0, input.maxResults), rawCount: payload.results.length };
  }
}
