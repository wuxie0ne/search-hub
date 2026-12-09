import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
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

const INTERVAL_DAYS = { day: 1, week: 7, month: 30, year: 365 } as const;
const EXA_MCP_ENDPOINT = "https://mcp.exa.ai/mcp";

export const exaMetadata: ProviderMetadata = {
  id: "exa",
  name: "Exa",
  description: "Neural semantic & academic search (supports keyless MCP or API key)",
  credentialMode: "optional",
  capabilities: ["web_search", "academic_search"],
  supportedFilters: {
    language: false,
    region: false,
    freshness: true,
    includeDomains: true,
    excludeDomains: true
  },
  anonymousSupportedFilters: {
    language: false,
    region: false,
    freshness: false,
    includeDomains: false,
    excludeDomains: false
  },
  maxResults: 25,
  website: "https://exa.ai",
  defaultEndpoint: "https://api.exa.ai/search"
};

function parseExaMcpText(text: string): ProviderResultItem[] {
  return text.split(/\n(?=Title:\s)/).flatMap((block) => {
    const title = /^Title:\s*(.+)$/m.exec(block)?.[1]?.trim();
    const url = /^URL:\s*(https?:\/\/\S+)$/m.exec(block)?.[1]?.trim();
    if (!url) return [];
    const publishedAt = /^Published:\s*(.+)$/m.exec(block)?.[1]?.trim();
    const author = /^Author:\s*(.+)$/m.exec(block)?.[1]?.trim();
    const highlights = block.split(/^Highlights:\s*$/m)[1]?.trim();
    return [
      {
        title: title || url,
        url,
        snippet: highlights || "",
        ...(publishedAt && publishedAt !== "N/A" ? { publishedAt } : {}),
        ...(author && author !== "N/A" ? { author } : {})
      }
    ];
  });
}

async function searchKeylessExaMcp(
  input: SearchRequest,
  context: ProviderContext
): Promise<ProviderSearchOutput> {
  if (input.freshness || input.includeDomains.length > 0 || input.excludeDomains.length > 0) {
    throw new ProviderError({
      code: "unsupported_filters",
      message: "Exa keyless mode does not support freshness or domain filters",
      retryable: false,
      affectsCredential: false
    });
  }
  const endpoint = resolveEndpoint(context.endpoint, EXA_MCP_ENDPOINT);
  const client = new Client({ name: "searchhub", version: "0.2.0" });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint));
  try {
    await client.connect(transport, { signal: context.signal });
    const res = await client.callTool(
      {
        name: "web_search_exa",
        arguments: { query: input.query, numResults: Math.min(input.maxResults, 10) }
      },
      undefined,
      { signal: context.signal }
    );
    const textParts = asArray((res as { content?: unknown }).content)
      .map((c) => asRecord(c))
      .filter((c): c is Record<string, unknown> =>
        Boolean(c && c.type === "text" && typeof c.text === "string")
      )
      .map((c) => c.text as string);
    const items = parseExaMcpText(textParts.join("\n"));
    return { items: items.slice(0, input.maxResults), rawCount: items.length };
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError({
      code: "upstream_unavailable",
      message: error instanceof Error ? error.message : "Exa keyless MCP call failed",
      retryable: true,
      affectsCredential: false
    });
  } finally {
    await transport.close().catch(() => undefined);
    await client.close().catch(() => undefined);
  }
}

export class ExaAdapter implements ProviderAdapter {
  readonly metadata = exaMetadata;
  readonly #fetcher?: JsonFetcher;

  constructor(fetcher?: JsonFetcher) {
    if (fetcher) this.#fetcher = fetcher;
  }

  async search(input: SearchRequest, context: ProviderContext): Promise<ProviderSearchOutput> {
    assertSupportedFilters(this.metadata, input);
    const apiKey = context.credential?.trim();
    if (!apiKey) {
      return searchKeylessExaMcp(input, context);
    }

    const url = resolveEndpoint(context.endpoint, this.metadata.defaultEndpoint);
    const startPublishedDate = input.freshness
      ? new Date(Date.now() - INTERVAL_DAYS[input.freshness] * 86_400_000).toISOString()
      : undefined;

    const payload = await requestJson(
      {
        url,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey
        },
        body: {
          query: input.query,
          numResults: Math.min(input.maxResults, this.metadata.maxResults),
          type: "auto",
          contents: input.includeContent
            ? {
                text: { maxCharacters: 2_000 },
                highlights: { numSentences: 3, highlightsPerUrl: 1 }
              }
            : { highlights: { numSentences: 3, highlightsPerUrl: 1 } },
          ...(input.intent === "academic" ? { category: "research paper" } : {}),
          ...(startPublishedDate ? { startPublishedDate } : {}),
          ...(input.includeDomains.length ? { includeDomains: input.includeDomains } : {}),
          ...(input.excludeDomains.length ? { excludeDomains: input.excludeDomains } : {})
        },
        timeoutMs: context.timeoutMs,
        signal: context.signal
      },
      this.#fetcher
    );

    if (!Array.isArray(payload.results)) {
      throw new ProviderError({
        code: "bad_response",
        message: "Exa response missing results array",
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
      const text = str(r.text);
      const highlights = asArray(r.highlights).map(str).filter(Boolean).join(" ");
      items.push({
        title: str(r.title) ?? itemUrl,
        url: itemUrl,
        snippet: highlights || text?.slice(0, 400) || "",
        ...(text ? { content: text } : {}),
        ...(str(r.publishedDate) ? { publishedAt: str(r.publishedDate) } : {}),
        ...(str(r.author) ? { author: str(r.author) } : {}),
        ...(num(r.score) !== undefined ? { score: num(r.score) } : {})
      });
    }
    return { items: items.slice(0, input.maxResults), rawCount: rows.length };
  }
}
