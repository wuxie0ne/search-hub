import { describe, expect, it } from "vitest";
import { ProviderError, SearchRequestSchema } from "../core/types.js";
import { AnySearchAdapter } from "../providers/adapters/anysearch.js";
import { BochaAdapter } from "../providers/adapters/bocha.js";
import { BraveAdapter } from "../providers/adapters/brave.js";
import { DuckDuckGoAdapter } from "../providers/adapters/duckduckgo.js";
import { ExaAdapter } from "../providers/adapters/exa.js";
import { KeenableAdapter } from "../providers/adapters/keenable.js";
import { LinkupAdapter } from "../providers/adapters/linkup.js";
import { MetasoAdapter } from "../providers/adapters/metaso.js";
import { ParallelAdapter } from "../providers/adapters/parallel.js";
import { SearxngAdapter } from "../providers/adapters/searxng.js";
import { SerperAdapter } from "../providers/adapters/serper.js";
import { TavilyAdapter } from "../providers/adapters/tavily.js";
import { ZhipuAdapter } from "../providers/adapters/zhipu.js";
import type { JsonFetcher } from "../providers/base.js";

function mockFetcher(
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): JsonFetcher {
  return async () => ({
    status,
    headers,
    text: JSON.stringify(body)
  });
}

const ctx = {
  credential: "test-key",
  timeoutMs: 5_000,
  signal: new AbortController().signal,
  requestId: "req-1"
};

describe("provider adapters", () => {
  it("TavilyAdapter parses results and rejects unsupported filters", async () => {
    const adapter = new TavilyAdapter(
      mockFetcher(200, {
        results: [{ title: "T1", url: "https://example.com/1", content: "Hello", score: 0.9 }]
      })
    );
    const res = await adapter.search(SearchRequestSchema.parse({ query: "qwen3" }), ctx);
    expect(res.items).toHaveLength(1);
    expect(res.items[0]?.title).toBe("T1");

    await expect(
      adapter.search(SearchRequestSchema.parse({ query: "qwen3", language: "zh" }), ctx)
    ).rejects.toMatchObject({ failure: { code: "unsupported_filters" } });
  });

  it("ExaAdapter parses neural results", async () => {
    const adapter = new ExaAdapter(
      mockFetcher(200, {
        results: [{ title: "Paper", url: "https://arxiv.org/abs/1", highlights: ["Key point"] }]
      })
    );
    const res = await adapter.search(
      SearchRequestSchema.parse({ query: "attention", intent: "academic" }),
      ctx
    );
    expect(res.items[0]?.snippet).toBe("Key point");
  });

  it("SerperAdapter parses organic & news results", async () => {
    const adapter = new SerperAdapter(
      mockFetcher(200, {
        organic: [{ title: "G1", link: "https://google.com/1", snippet: "Snippet", position: 1 }]
      })
    );
    const res = await adapter.search(
      SearchRequestSchema.parse({ query: "news", language: "en", region: "us" }),
      ctx
    );
    expect(res.items[0]?.url).toBe("https://google.com/1");
  });

  it("BochaAdapter parses webPages.value", async () => {
    const adapter = new BochaAdapter(
      mockFetcher(200, {
        code: 200,
        data: { webPages: { value: [{ name: "B1", url: "https://bocha.cn/1", snippet: "中文" }] } }
      })
    );
    const res = await adapter.search(SearchRequestSchema.parse({ query: "大模型" }), ctx);
    expect(res.items[0]?.snippet).toBe("中文");
  });

  it("classifies 401 and 429 with Retry-After properly", async () => {
    const invalid = new TavilyAdapter(mockFetcher(401, { error: "bad key" }));
    await expect(invalid.search(SearchRequestSchema.parse({ query: "hi" }), ctx)).rejects.toThrow(
      ProviderError
    );

    const limited = new TavilyAdapter(mockFetcher(429, { error: "slow" }, { "retry-after": "15" }));
    try {
      await limited.search(SearchRequestSchema.parse({ query: "hi" }), ctx);
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).failure.code).toBe("rate_limited");
      expect((err as ProviderError).failure.retryAfterMs).toBe(15_000);
    }
  });

  it("supports additional curated providers including keyless AnySearch, Keenable, Linkup, and SearXNG", async () => {
    const anonCtx = { timeoutMs: 5_000, signal: new AbortController().signal, requestId: "req-2" };

    const anyRes = await new AnySearchAdapter(
      mockFetcher(200, {
        code: 0,
        data: { results: [{ title: "A", url: "https://a.dev", snippet: "ok" }] }
      })
    ).search(SearchRequestSchema.parse({ query: "q" }), anonCtx);
    expect(anyRes.items[0]?.url).toBe("https://a.dev");

    const keenRes = await new KeenableAdapter(
      mockFetcher(200, { results: [{ title: "K", url: "https://k.dev", snippet: "ok" }] })
    ).search(SearchRequestSchema.parse({ query: "q" }), anonCtx);
    expect(keenRes.items[0]?.url).toBe("https://k.dev");

    const parallelRes = await new ParallelAdapter(
      mockFetcher(200, { results: [{ title: "P", url: "https://p.dev", excerpts: ["hi"] }] })
    ).search(SearchRequestSchema.parse({ query: "q" }), ctx);
    expect(parallelRes.items[0]?.snippet).toBe("hi");

    const braveRes = await new BraveAdapter(
      mockFetcher(200, {
        web: { results: [{ title: "Br", url: "https://br.dev", description: "d" }] }
      })
    ).search(SearchRequestSchema.parse({ query: "q" }), ctx);
    expect(braveRes.items[0]?.title).toBe("Br");

    let linkupBody: Record<string, unknown> | undefined;
    const linkupRes = await new LinkupAdapter(async (req) => {
      linkupBody = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          results: [{ type: "text", name: "Lk", url: "https://lk.dev", content: "grounded" }]
        })
      };
    }).search(
      SearchRequestSchema.parse({
        query: "llm",
        freshness: "week",
        includeDomains: ["github.com"],
        excludeDomains: ["spam.dev"]
      }),
      ctx
    );
    expect(linkupRes.items[0]).toMatchObject({
      title: "Lk",
      url: "https://lk.dev",
      snippet: "grounded"
    });
    expect(linkupBody?.outputType).toBe("searchResults");
    expect(linkupBody?.fromDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(linkupBody?.toDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(linkupBody?.includeDomains).toEqual(["github.com"]);
    expect(linkupBody?.excludeDomains).toEqual(["spam.dev"]);

    const searxUrls: string[] = [];
    const searxRes = await new SearxngAdapter(async (req) => {
      searxUrls.push(req.url);
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          results: [
            {
              title: "Sx",
              url: "https://sx.dev",
              content: "meta result",
              publishedDate: "2026-12-04T10:00:00Z",
              score: 1.5
            }
          ]
        })
      };
    }).search(
      SearchRequestSchema.parse({
        query: "release",
        intent: "news",
        language: "zh",
        freshness: "month",
        includeDomains: ["a.dev", "b.dev"],
        excludeDomains: ["c.dev"]
      }),
      anonCtx
    );
    expect(searxRes.items[0]).toMatchObject({
      title: "Sx",
      url: "https://sx.dev",
      snippet: "meta result",
      publishedAt: "2026-12-04T10:00:00Z",
      score: 1.5
    });
    const parsedSearxUrl = new URL(searxUrls[0]!);
    expect(parsedSearxUrl.searchParams.get("format")).toBe("json");
    expect(parsedSearxUrl.searchParams.get("categories")).toBe("news");
    expect(parsedSearxUrl.searchParams.get("language")).toBe("zh");
    expect(parsedSearxUrl.searchParams.get("time_range")).toBe("month");
    expect(parsedSearxUrl.searchParams.get("q")).toBe(
      "release (site:a.dev OR site:b.dev) -site:c.dev"
    );

    const metasoRes = await new MetasoAdapter(
      mockFetcher(200, { webpages: [{ title: "Mt", url: "https://mt.dev", snippet: "s" }] })
    ).search(SearchRequestSchema.parse({ query: "q" }), ctx);
    expect(metasoRes.items[0]?.title).toBe("Mt");

    const zhipuRes = await new ZhipuAdapter(
      mockFetcher(200, { search_result: [{ title: "Zp", link: "https://zp.dev", content: "c" }] })
    ).search(SearchRequestSchema.parse({ query: "q" }), ctx);
    expect(zhipuRes.items[0]?.title).toBe("Zp");

    const ddgHtml = `
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fddg.dev%2Fpost">DDG Result</a>
        <a class="result__snippet">Keyless SERP snippet</a>
      </div>
    `;
    const ddgRes = await new DuckDuckGoAdapter(async () => ({ status: 200, text: ddgHtml })).search(
      SearchRequestSchema.parse({ query: "q" }),
      anonCtx
    );
    expect(ddgRes.items[0]?.url).toBe("https://ddg.dev/post");
    expect(ddgRes.items[0]?.snippet).toBe("Keyless SERP snippet");
  });

  it("sends include_raw_content for Tavily, tightens Exa highlights, fixes DDG OR domains, and bounds Parallel excerpts", async () => {
    let tavilyBody: Record<string, unknown> | undefined;
    const tavilyAdapter = new TavilyAdapter(async (req) => {
      tavilyBody = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          results: [
            { title: "T", url: "https://t.dev", content: "snip", raw_content: "x".repeat(5_000) }
          ]
        })
      };
    });
    const tavRes = await tavilyAdapter.search(
      SearchRequestSchema.parse({ query: "q", includeContent: true }),
      ctx
    );
    expect(tavilyBody?.include_raw_content).toBe("markdown");
    expect(tavRes.items[0]?.content?.length).toBe(4_000);

    let exaBody: Record<string, unknown> | undefined;
    const exaAdapter = new ExaAdapter(async (req) => {
      exaBody = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          results: [{ title: "E", url: "https://e.dev", highlights: ["hi"] }]
        })
      };
    });
    await exaAdapter.search(SearchRequestSchema.parse({ query: "q", includeContent: false }), ctx);
    expect(exaBody?.contents).toEqual({ highlights: { numSentences: 3, highlightsPerUrl: 1 } });

    const ddgUrls: string[] = [];
    const ddgAdapter = new DuckDuckGoAdapter(async (req) => {
      ddgUrls.push(req.url);
      return { status: 200, text: "" };
    });
    await ddgAdapter.search(
      SearchRequestSchema.parse({
        query: "mcp",
        includeDomains: ["github.com", "modelcontextprotocol.io"]
      }),
      ctx
    );
    expect(new URL(ddgUrls[0]!).searchParams.get("q")).toBe(
      "mcp (site:github.com OR site:modelcontextprotocol.io)"
    );

    const parallelAdapter = new ParallelAdapter(
      mockFetcher(200, {
        results: [{ title: "P", url: "https://p.dev", excerpts: ["a".repeat(2_500)] }]
      })
    );
    const parRes = await parallelAdapter.search(SearchRequestSchema.parse({ query: "q" }), ctx);
    expect(parRes.items[0]?.snippet.length).toBe(2_000);
  });
});
