import type {
  ProviderContext,
  ProviderExtractInput,
  ProviderExtractResponse,
  ProviderMetadata,
  ProviderSearchInput,
  ProviderSearchResponse
} from "@searchhub/provider-contract";

import { asArray, asRecord, BaseProviderAdapter, businessError } from "../base.js";
import { requestJson, requireCredential, toSearchResult, type Fetcher } from "../http-client.js";
import { callRemoteMcpSearch, rowsFromMcpPayload, type RemoteMcpCaller } from "../remote-mcp.js";

const metadata: ProviderMetadata = {
  id: "exa",
  name: "Exa",
  description: "Exa semantic web search and contents API",
  credentialMode: "optional",
  capabilities: ["web_search", "academic_search", "extract"],
  supportedFilters: {
    language: false,
    region: false,
    freshness: true,
    includeDomains: true,
    excludeDomains: true,
    pagination: false
  },
  maxResults: 25,
  protocol: "mixed",
  implementationStatus: "simulated",
  website: "https://exa.ai",
  signupUrl: "https://dashboard.exa.ai"
};
const interval = { day: 1, week: 7, month: 30, year: 365 } as const;

export class ExaAdapter extends BaseProviderAdapter {
  readonly metadata = metadata;
  readonly #remoteMcpCaller: RemoteMcpCaller;
  constructor(fetcher?: Fetcher, remoteMcpCaller: RemoteMcpCaller = callRemoteMcpSearch) {
    super("https://api.exa.ai/search", fetcher);
    this.#remoteMcpCaller = remoteMcpCaller;
  }
  override async search(
    input: ProviderSearchInput,
    context: ProviderContext
  ): Promise<ProviderSearchResponse> {
    this.assertSupportedFilters(input);
    if (!context.credential) {
      const payload = await this.#remoteMcpCaller({
        endpoint: context.endpoint ?? "https://mcp.exa.ai/mcp",
        toolNames: ["web_search_exa"],
        arguments: { query: input.query, numResults: input.maxResults },
        timeoutMs: context.timeoutMs,
        signal: context.signal
      });
      const rows = rowsFromMcpPayload(payload);
      const results = rows
        .flatMap((row) => {
          const item = asRecord(row);
          if (!item) return [];
          const result = toSearchResult({
            title: item.title,
            url: item.url,
            snippet: item.text ?? item.snippet,
            publishedAt: item.publishedDate
          });
          return result ? [result] : [];
        })
        .slice(0, input.maxResults);
      return { results, rawResultCount: rows.length };
    }
    const startPublishedDate = input.freshness
      ? new Date(Date.now() - interval[input.freshness] * 86_400_000).toISOString()
      : undefined;
    const response = asRecord(
      await requestJson({
        url: this.endpoint(context.endpoint),
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": requireCredential(context, this.metadata.name)
        },
        body: {
          query: input.query,
          numResults: input.maxResults,
          type: "auto",
          ...(startPublishedDate ? { startPublishedDate } : {}),
          ...(input.includeDomains.length ? { includeDomains: input.includeDomains } : {}),
          ...(input.excludeDomains.length ? { excludeDomains: input.excludeDomains } : {}),
          contents: { text: { maxCharacters: 600 } }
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
        const result = toSearchResult({
          title: item.title,
          url: item.url,
          snippet: item.text,
          content: item.text,
          publishedAt: item.publishedDate,
          author: item.author,
          providerScore: item.score
        });
        return result ? [result] : [];
      })
      .slice(0, input.maxResults);
    if (rows.length > 0 && results.length === 0)
      businessError(this.metadata.name, { message: "No usable result URLs" });
    return { results, rawResultCount: rows.length };
  }
  override async extract(
    input: ProviderExtractInput,
    context: ProviderContext
  ): Promise<ProviderExtractResponse> {
    const response = asRecord(
      await requestJson({
        url: this.endpoint(context.endpoint).replace(/\/search$/, "/contents"),
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": requireCredential(context, this.metadata.name)
        },
        body: { ids: [input.url], text: { maxCharacters: input.maxCharacters } },
        timeoutMs: context.timeoutMs,
        signal: context.signal,
        ...(this.fetcher ? { fetcher: this.fetcher } : {})
      })
    );
    const item = asRecord(asArray(response?.results)[0]);
    if (typeof item?.text !== "string") businessError(this.metadata.name, response ?? {});
    const content = item.text.slice(0, input.maxCharacters);
    return {
      url: input.url,
      ...(typeof item.title === "string" ? { title: item.title } : {}),
      content,
      truncated: item.text.length > content.length,
      fetchedAt: new Date().toISOString()
    };
  }
}
