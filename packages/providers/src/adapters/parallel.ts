import type {
  ProviderContext,
  ProviderMetadata,
  ProviderSearchInput,
  ProviderSearchResponse
} from "@searchhub/provider-contract";

import { asArray, asRecord, BaseProviderAdapter, businessError } from "../base.js";
import { requestJson, requireCredential, toSearchResult, type Fetcher } from "../http-client.js";
import { callRemoteMcpSearch, rowsFromMcpPayload, type RemoteMcpCaller } from "../remote-mcp.js";

const metadata: ProviderMetadata = {
  id: "parallel",
  name: "Parallel",
  description: "Parallel multi-source web search",
  credentialMode: "optional",
  capabilities: ["web_search", "research"],
  supportedFilters: {
    language: false,
    region: false,
    freshness: false,
    includeDomains: false,
    excludeDomains: false,
    pagination: false
  },
  maxResults: 20,
  protocol: "mixed",
  implementationStatus: "live_verified",
  website: "https://parallel.ai",
  signupUrl: "https://platform.parallel.ai"
};

export class ParallelAdapter extends BaseProviderAdapter {
  readonly metadata = metadata;
  readonly #remoteMcpCaller: RemoteMcpCaller;
  constructor(fetcher?: Fetcher, remoteMcpCaller: RemoteMcpCaller = callRemoteMcpSearch) {
    super("https://api.parallel.ai/v1/search", fetcher);
    this.#remoteMcpCaller = remoteMcpCaller;
  }
  override async search(
    input: ProviderSearchInput,
    context: ProviderContext
  ): Promise<ProviderSearchResponse> {
    this.assertSupportedFilters(input);
    if (!context.credential) {
      const payload = await this.#remoteMcpCaller({
        endpoint: context.endpoint ?? "https://mcp.parallel.ai/mcp",
        toolNames: ["web_search"],
        arguments: { objective: input.query, search_queries: [input.query] },
        timeoutMs: context.timeoutMs,
        signal: context.signal
      });
      const rows = rowsFromMcpPayload(payload);
      const results = rows
        .flatMap((row) => {
          const item = asRecord(row);
          if (!item) return [];
          const excerpts = asArray(item.excerpts).filter(
            (value): value is string => typeof value === "string"
          );
          const result = toSearchResult({
            title: item.title,
            url: item.url,
            snippet: excerpts.join("\n\n"),
            publishedAt: item.publish_date
          });
          return result ? [result] : [];
        })
        .slice(0, input.maxResults);
      return { results, rawResultCount: rows.length };
    }
    const response = asRecord(
      await requestJson({
        url: this.endpoint(context.endpoint),
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": requireCredential(context, this.metadata.name)
        },
        body: {
          objective: input.query,
          search_queries: [input.query],
          mode: "fast",
          advanced_settings: { max_results: input.maxResults }
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal,
        ...(this.fetcher ? { fetcher: this.fetcher } : {})
      })
    );
    if (!response || !Array.isArray(response.results))
      businessError(this.metadata.name, response ?? {});
    const rows = asArray(response.results);
    const results = rows
      .flatMap((row) => {
        const item = asRecord(row);
        if (!item) return [];
        const excerpts = asArray(item.excerpts).filter(
          (value): value is string => typeof value === "string"
        );
        const result = toSearchResult({
          title: item.title,
          url: item.url,
          snippet: excerpts.join("\n\n"),
          content: excerpts.join("\n\n"),
          publishedAt: item.publish_date
        });
        return result ? [result] : [];
      })
      .slice(0, input.maxResults);
    if (rows.length > 0 && results.length === 0)
      businessError(this.metadata.name, { message: "No usable result URLs" });
    return { results, rawResultCount: rows.length };
  }
}
