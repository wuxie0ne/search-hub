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
import { PROVIDER_CATALOG } from "../catalog.js";
import { callRemoteMcpSearch, rowsFromMcpPayload, type RemoteMcpCaller } from "../remote-mcp.js";

function metadataFor(id: string): ProviderMetadata {
  const metadata = PROVIDER_CATALOG.find((provider) => provider.id === id);
  if (!metadata) throw new Error(`Unknown provider catalog entry ${id}`);
  return { ...metadata, implementationStatus: "simulated" };
}

interface BuiltRequest {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

interface RestSpec {
  readonly id: string;
  readonly defaultEndpoint: string;
  readonly build: (
    input: ProviderSearchInput,
    context: ProviderContext,
    endpoint: string
  ) => BuiltRequest;
  readonly rows: (
    payload: Record<string, unknown>,
    status?: number
  ) => readonly unknown[] | undefined;
}

function rowsFrom(value: unknown): readonly unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

function commonResults(rows: readonly unknown[], limit: number) {
  return rows
    .flatMap((row) => {
      const item = asRecord(row);
      if (!item) return [];
      const result = toSearchResult({
        title: item.title ?? item.name,
        url: item.url ?? item.link,
        snippet: item.snippet ?? item.description ?? item.text ?? item.content,
        content: item.content ?? item.text,
        publishedAt: item.published_at ?? item.publishedDate ?? item.date ?? item.page_age,
        author: item.author,
        providerScore: item.score
      });
      return result ? [result] : [];
    })
    .slice(0, limit);
}

class ConfiguredRestAdapter extends BaseProviderAdapter {
  readonly metadata: ProviderMetadata;
  readonly #spec: RestSpec;

  constructor(spec: RestSpec, fetcher?: Fetcher) {
    super(spec.defaultEndpoint, fetcher);
    this.#spec = spec;
    this.metadata = metadataFor(spec.id);
  }

  override async search(
    input: ProviderSearchInput,
    context: ProviderContext
  ): Promise<ProviderSearchResponse> {
    this.assertSupportedFilters(input);
    const endpoint = this.endpoint(context.endpoint);
    const request = this.#spec.build(input, context, endpoint);
    const payload = asRecord(
      await requestJson({
        ...request,
        timeoutMs: context.timeoutMs,
        signal: context.signal,
        ...(this.fetcher ? { fetcher: this.fetcher } : {})
      })
    );
    if (!payload) businessError(this.metadata.name, {});
    const rows = this.#spec.rows(payload);
    if (!rows) businessError(this.metadata.name, payload);
    const results = commonResults(rows, input.maxResults);
    if (rows.length > 0 && results.length === 0)
      businessError(this.metadata.name, { message: "No usable result URLs" });
    return { results, rawResultCount: rows.length };
  }
}

function bearerHeaders(secret: string): Record<string, string> {
  return { "Content-Type": "application/json", Authorization: `Bearer ${secret}` };
}

const anysearchSpec: RestSpec = {
  id: "anysearch",
  defaultEndpoint: "https://api.anysearch.com/v1/search",
  build: (input, context, endpoint) => {
    const credential = context.credential?.trim();
    return {
      url: endpoint,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(credential ? { Authorization: `Bearer ${credential}` } : {})
      },
      body: {
        query: input.query,
        max_results: input.maxResults,
        format: "json",
        ...(input.region ? { zone: input.region === "cn" ? "cn" : "intl" } : {}),
        ...(input.language ? { language: input.language } : {})
      }
    };
  },
  rows: (payload) => {
    if (payload.code !== undefined && Number(payload.code) !== 0)
      businessError("AnySearch", payload);
    return asArray(asRecord(payload.data)?.results);
  }
};

const kagiSpec: RestSpec = {
  id: "kagi",
  defaultEndpoint: "https://kagi.com/api/v1/search",
  build: (input, context, endpoint) => ({
    url: endpoint,
    method: "POST",
    headers: bearerHeaders(requireCredential(context, "Kagi")),
    body: {
      query: input.query,
      workflow: "search",
      limit: input.maxResults,
      ...(input.freshness ? { lens: { time_relative: input.freshness } } : {})
    }
  }),
  rows: (payload) => {
    if (payload.error) businessError("Kagi", payload);
    return rowsFrom(asRecord(payload.data)?.search);
  }
};

const keenableSpec: RestSpec = {
  id: "keenable",
  defaultEndpoint: "https://api.keenable.ai/v1/search",
  build: (input, context, endpoint) => {
    const credential = context.credential?.trim();
    return {
      url: credential ? endpoint : "https://api.keenable.ai/v1/search/public",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Keenable-Title": "SearchHub",
        ...(credential ? { "X-API-Key": credential } : {})
      },
      body: { query: input.query, max_results: input.maxResults }
    };
  },
  rows: (payload) => rowsFrom(payload.results)
};

const linkupSpec: RestSpec = {
  id: "linkup",
  defaultEndpoint: "https://api.linkup.so/v1/search",
  build: (input, context, endpoint) => ({
    url: endpoint,
    method: "POST",
    headers: bearerHeaders(requireCredential(context, "Linkup")),
    body: {
      q: input.query,
      depth: "fast",
      outputType: "searchResults",
      maxResults: input.maxResults
    }
  }),
  rows: (payload) => rowsFrom(payload.results)
};

function moonshotSpec(id: "moonshot" | "moonshot-cn", defaultEndpoint: string): RestSpec {
  return {
    id,
    defaultEndpoint,
    build: (input, context, endpoint) => ({
      url: endpoint,
      method: "POST",
      headers: bearerHeaders(
        requireCredential(context, id === "moonshot" ? "Moonshot" : "Moonshot CN")
      ),
      body: { text_query: input.query, limit: input.maxResults }
    }),
    rows: (payload) => {
      if (payload.error) businessError(id, payload);
      return rowsFrom(payload.search_results);
    }
  };
}

const ollamaSpec: RestSpec = {
  id: "ollama",
  defaultEndpoint: "https://ollama.com/api/web_search",
  build: (input, context, endpoint) => ({
    url: endpoint,
    method: "POST",
    headers: bearerHeaders(requireCredential(context, "Ollama Cloud")),
    body: { query: input.query, max_results: input.maxResults }
  }),
  rows: (payload) => {
    if (payload.error) businessError("Ollama Cloud", payload);
    return rowsFrom(payload.results);
  }
};

const perplexitySpec: RestSpec = {
  id: "perplexity",
  defaultEndpoint: "https://api.perplexity.ai/search",
  build: (input, context, endpoint) => ({
    url: endpoint,
    method: "POST",
    headers: bearerHeaders(requireCredential(context, "Perplexity")),
    body: {
      query: input.query,
      max_results: input.maxResults,
      search_type: "web",
      ...(input.region ? { country: input.region.toUpperCase() } : {}),
      ...(input.language ? { search_language_filter: [input.language.toLowerCase()] } : {}),
      ...(input.freshness ? { search_recency_filter: input.freshness } : {})
    }
  }),
  rows: (payload) => {
    if (payload.error) businessError("Perplexity", payload);
    return rowsFrom(payload.results);
  }
};

const queritSpec: RestSpec = {
  id: "querit",
  defaultEndpoint: "https://api.querit.ai/v1/search",
  build: (input, context, endpoint) => ({
    url: endpoint,
    method: "POST",
    headers: bearerHeaders(requireCredential(context, "Querit")),
    body: { query: input.query, count: input.maxResults }
  }),
  rows: (payload) => {
    if (payload.error_code !== undefined && Number(payload.error_code) !== 200)
      businessError("Querit", payload);
    return rowsFrom(asRecord(payload.results)?.result);
  }
};

const serpApiSpec: RestSpec = {
  id: "serpapi",
  defaultEndpoint: "https://serpapi.com/search",
  build: (input, context, endpoint) => {
    const url = new URL(endpoint);
    url.searchParams.set("engine", "google");
    url.searchParams.set("output", "json");
    url.searchParams.set("q", input.query);
    url.searchParams.set("num", String(input.maxResults));
    url.searchParams.set("api_key", requireCredential(context, "SerpApi"));
    if (input.region) url.searchParams.set("gl", input.region);
    if (input.language) url.searchParams.set("hl", input.language);
    if (input.freshness)
      url.searchParams.set(
        "tbs",
        { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" }[input.freshness]
      );
    return { url: url.href, method: "GET", headers: {} };
  },
  rows: (payload) => {
    const status = asRecord(payload.search_metadata)?.status;
    if (status === "Error" || (payload.error && status !== "Success"))
      businessError("SerpApi", payload);
    return rowsFrom(payload.organic_results);
  }
};

const stepFunSpec: RestSpec = {
  id: "stepfun",
  defaultEndpoint: "https://api.stepfun.com/v1/search",
  build: (input, context, endpoint) => ({
    url: endpoint,
    method: "POST",
    headers: bearerHeaders(requireCredential(context, "StepFun")),
    body: { query: input.query, n: input.maxResults }
  }),
  rows: (payload) => {
    if (payload.error) businessError("StepFun", payload);
    return rowsFrom(payload.results);
  }
};

const firecrawlSpec: RestSpec = {
  id: "firecrawl",
  defaultEndpoint: "https://api.firecrawl.dev/v2/search",
  build: (input, context, endpoint) => ({
    url: endpoint,
    method: "POST",
    headers: bearerHeaders(requireCredential(context, "Firecrawl")),
    body: { query: input.query, limit: input.maxResults }
  }),
  rows: (payload) => {
    if (payload.success === false) businessError("Firecrawl", payload);
    const data = asRecord(payload.data);
    return data && Array.isArray(data.web) ? data.web : rowsFrom(payload.data);
  }
};

const youSpec: RestSpec = {
  id: "you",
  defaultEndpoint: "https://ydc-index.io/v1/search",
  build: (input, context, endpoint) => ({
    url: endpoint,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": requireCredential(context, "You.com")
    },
    body: {
      query: input.query,
      count: input.maxResults,
      ...(input.freshness ? { freshness: input.freshness } : {})
    }
  }),
  rows: (payload) => {
    const results = asRecord(payload.results);
    if (!results) businessError("You.com", payload);
    return [...asArray(results.web), ...asArray(results.news)];
  }
};

const braveSpec: RestSpec = {
  id: "brave",
  defaultEndpoint: "https://api.search.brave.com/res/v1/web/search",
  build: (input, context, endpoint) => {
    const url = new URL(endpoint);
    url.searchParams.set("q", input.query);
    url.searchParams.set("count", String(input.maxResults));
    if (input.region) url.searchParams.set("country", input.region.toUpperCase());
    if (input.language) url.searchParams.set("search_lang", input.language);
    if (input.freshness)
      url.searchParams.set(
        "freshness",
        { day: "pd", week: "pw", month: "pm", year: "py" }[input.freshness]
      );
    return {
      url: url.href,
      method: "GET",
      headers: {
        Accept: "application/json",
        "X-Subscription-Token": requireCredential(context, "Brave")
      }
    };
  },
  rows: (payload) => rowsFrom(asRecord(payload.web)?.results)
};

const zaiSpec: RestSpec = {
  id: "zai",
  defaultEndpoint: "https://api.z.ai/api/paas/v4/web_search",
  build: (input, context, endpoint) => ({
    url: endpoint,
    method: "POST",
    headers: bearerHeaders(requireCredential(context, "Z.ai Standard")),
    body: {
      search_query: input.query,
      search_engine: "search-prime",
      count: input.maxResults,
      search_recency_filter: input.freshness ?? "noLimit"
    }
  }),
  rows: (payload) => {
    if (payload.error) businessError("Z.ai Standard", payload);
    return rowsFrom(payload.search_result);
  }
};

const restSpecs = [
  anysearchSpec,
  kagiSpec,
  keenableSpec,
  linkupSpec,
  moonshotSpec("moonshot", "https://api.moonshot.ai/v1/tools/search"),
  moonshotSpec("moonshot-cn", "https://api.moonshot.cn/v1/tools/search"),
  ollamaSpec,
  perplexitySpec,
  queritSpec,
  serpApiSpec,
  stepFunSpec,
  firecrawlSpec,
  youSpec,
  braveSpec,
  zaiSpec
];

class FirecrawlAdapter extends ConfiguredRestAdapter {
  override async extract(
    input: ProviderExtractInput,
    context: ProviderContext
  ): Promise<ProviderExtractResponse> {
    const response = asRecord(
      await requestJson({
        url: this.endpoint(context.endpoint).replace(/\/search$/, "/scrape"),
        method: "POST",
        headers: bearerHeaders(requireCredential(context, this.metadata.name)),
        body: { url: input.url, formats: ["markdown"], onlyMainContent: true },
        timeoutMs: context.timeoutMs,
        signal: context.signal,
        ...(this.fetcher ? { fetcher: this.fetcher } : {})
      })
    );
    const content = asRecord(response?.data)?.markdown;
    if (typeof content !== "string") businessError(this.metadata.name, response ?? {});
    const bounded = content.slice(0, input.maxCharacters);
    return {
      url: input.url,
      content: bounded,
      truncated: content.length > bounded.length,
      fetchedAt: new Date().toISOString()
    };
  }
}

class McpConfiguredAdapter extends BaseProviderAdapter {
  readonly metadata: ProviderMetadata;
  readonly #toolNames: readonly string[];
  readonly #arguments: (input: ProviderSearchInput) => Record<string, unknown>;
  readonly #caller: RemoteMcpCaller;

  constructor(
    id: string,
    defaultEndpoint: string,
    toolNames: readonly string[],
    argumentsBuilder: (input: ProviderSearchInput) => Record<string, unknown>,
    fetcher?: Fetcher,
    caller: RemoteMcpCaller = callRemoteMcpSearch
  ) {
    super(defaultEndpoint, fetcher);
    this.metadata = metadataFor(id);
    this.#toolNames = toolNames;
    this.#arguments = argumentsBuilder;
    this.#caller = caller;
  }

  override async search(
    input: ProviderSearchInput,
    context: ProviderContext
  ): Promise<ProviderSearchResponse> {
    this.assertSupportedFilters(input);
    const endpoint = context.endpoint ?? this.defaultEndpoint;
    const credential = requireCredential(context, this.metadata.name);
    const payload = await this.#caller({
      endpoint,
      toolNames: this.#toolNames,
      arguments: this.#arguments(input),
      headers: { Authorization: `Bearer ${credential}` },
      timeoutMs: context.timeoutMs,
      signal: context.signal
    });
    const rows = rowsFromMcpPayload(payload);
    const results = commonResults(rows, input.maxResults);
    if (rows.length > 0 && results.length === 0) businessError(this.metadata.name, payload);
    return { results, rawResultCount: rows.length };
  }
}

class TinyFishAdapter extends BaseProviderAdapter {
  readonly metadata = metadataFor("tinyfish");
  readonly #caller: RemoteMcpCaller;
  constructor(fetcher?: Fetcher, caller: RemoteMcpCaller = callRemoteMcpSearch) {
    super("https://agent.tinyfish.ai/mcp", fetcher);
    this.#caller = caller;
  }
  override async search(
    input: ProviderSearchInput,
    context: ProviderContext
  ): Promise<ProviderSearchResponse> {
    this.assertSupportedFilters(input);
    const credential = context.credential?.trim();
    if (!credential) {
      const payload = await this.#caller({
        endpoint: this.defaultEndpoint,
        toolNames: ["search"],
        arguments: {
          query: input.query,
          domain_type: input.intent === "academic" ? "research_paper" : "web"
        },
        headers: { "X-TinyFish-Access-Mode": "keyless" },
        timeoutMs: context.timeoutMs,
        signal: context.signal
      });
      const rows = rowsFromMcpPayload(payload);
      return { results: commonResults(rows, input.maxResults), rawResultCount: rows.length };
    }
    const url = new URL(context.endpoint ?? "https://api.search.tinyfish.ai/");
    url.searchParams.set("query", input.query);
    url.searchParams.set("domain_type", input.intent === "academic" ? "research_paper" : "web");
    const payload = asRecord(
      await requestJson({
        url: url.href,
        method: "GET",
        headers: { "X-API-Key": credential },
        timeoutMs: context.timeoutMs,
        signal: context.signal,
        ...(this.fetcher ? { fetcher: this.fetcher } : {})
      })
    );
    if (!payload || !Array.isArray(payload.results))
      businessError(this.metadata.name, payload ?? {});
    return {
      results: commonResults(payload.results, input.maxResults),
      rawResultCount: payload.results.length
    };
  }
}

export function createExtendedRestAdapters(
  fetcher?: Fetcher,
  remoteMcpCaller: RemoteMcpCaller = callRemoteMcpSearch
) {
  return [
    ...restSpecs.map((spec) =>
      spec.id === "firecrawl"
        ? new FirecrawlAdapter(spec, fetcher)
        : new ConfiguredRestAdapter(spec, fetcher)
    ),
    new McpConfiguredAdapter(
      "zai-coding",
      "https://api.z.ai/api/mcp/web_search_prime/mcp",
      ["web_search_prime", "webSearchPrime"],
      (input) => ({ search_query: input.query, count: input.maxResults }),
      fetcher,
      remoteMcpCaller
    ),
    new McpConfiguredAdapter(
      "zhipu-coding",
      "https://open.bigmodel.cn/api/mcp/web_search_prime/mcp",
      ["web_search_prime", "webSearchPrime"],
      (input) => ({ search_query: input.query, count: input.maxResults }),
      fetcher,
      remoteMcpCaller
    ),
    new TinyFishAdapter(fetcher, remoteMcpCaller)
  ];
}
