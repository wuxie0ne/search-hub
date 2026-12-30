import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createContainer } from "../apps/server/src/app/container.js";
import { loadConfig, loadLocalEnvironment } from "../apps/server/src/config.js";
import { SearchRequestSchema } from "../apps/server/src/core/types.js";
import { createLogger } from "../apps/server/src/logger.js";

interface BenchmarkQueryItem {
  readonly label: string;
  readonly query: string;
  readonly intent: "general" | "news" | "academic";
}

const DEFAULT_QUERIES: readonly BenchmarkQueryItem[] = [
  {
    label: "Node24报错排查",
    query: "Node.js 24 net.connect lookup options all true Invalid IP address",
    intent: "general"
  },
  {
    label: "Vue类型问题",
    query: "vue-tsc v-model reactive Property value does not exist",
    intent: "general"
  },
  {
    label: "MCP协议集成",
    query: "Hono StreamableHTTPServerTransport Node.js MCP server",
    intent: "general"
  },
  { label: "时效技术动态", query: "Vite 8 rolldownOptions codeSplitting", intent: "news" },
  {
    label: "学术/架构原理",
    query: "Reciprocal Rank Fusion RRF information retrieval",
    intent: "academic"
  },
  { label: "中文混合检索", query: "AI 搜索网关 Tavily Exa 延迟 对比", intent: "general" }
];

function loadQueriesFromArgs(argv: readonly string[]): readonly BenchmarkQueryItem[] {
  const idx = argv.indexOf("--cases");
  const casesPath = idx >= 0 ? argv[idx + 1] : undefined;
  if (!casesPath) return DEFAULT_QUERIES;
  const parsed = JSON.parse(readFileSync(resolve(casesPath), "utf8")) as {
    cases?: Array<{ label?: string; canonicalQuery?: string; intent?: string }>;
  };
  const loaded = (parsed.cases ?? [])
    .filter((c) => typeof c.canonicalQuery === "string" && c.canonicalQuery.trim())
    .map((c) => ({
      label: c.label ?? c.canonicalQuery!.slice(0, 32),
      query: c.canonicalQuery!,
      intent:
        c.intent === "news" || c.intent === "academic" || c.intent === "general"
          ? c.intent
          : ("general" as const)
    }));
  return loaded.length > 0 ? loaded : DEFAULT_QUERIES;
}

type Mode =
  | { name: string; strategy: "single"; providers: string[] }
  | { name: string; strategy: "parallel" | "auto"; providers: string[] };

const MODES: Mode[] = [
  { name: "single(tavily)", strategy: "single", providers: ["tavily"] },
  { name: "single(exa)", strategy: "single", providers: ["exa"] },
  { name: "parallel(all)", strategy: "parallel", providers: ["tavily", "exa"] },
  { name: "auto(hedged)", strategy: "auto", providers: [] }
];

function estimateTokens(obj: unknown): number {
  const chars = JSON.stringify(obj).length;
  return Math.round(chars / 3.5);
}

function uniqueDomains(results: readonly { url: string }[]): number {
  const hosts = new Set<string>();
  for (const r of results) {
    try {
      hosts.add(new URL(r.url).hostname.replace(/^www\./, ""));
    } catch {
      // ignore
    }
  }
  return hosts.size;
}

async function main() {
  const queries = loadQueriesFromArgs(process.argv.slice(2));
  loadLocalEnvironment();
  const config = loadConfig({ ...process.env, SEARCH_CACHE_ENABLED: "false", LOG_LEVEL: "silent" });
  const container = await createContainer(config, createLogger("silent"));

  try {
    console.log(`=== SearchHub 真实开发者场景对比测试 (${queries.length} cases) ===\n`);
    for (const mode of MODES) {
      const latencies: number[] = [];
      const tokenCounts: number[] = [];
      const resultCounts: number[] = [];
      const domainCounts: number[] = [];
      let failures = 0;

      for (const item of queries) {
        const req = SearchRequestSchema.parse({
          query: item.query,
          strategy: mode.strategy,
          providers: mode.providers,
          intent: item.intent,
          maxResults: 5,
          includeContent: false
        });
        const t0 = performance.now();
        try {
          const res = await container.searchService.search(req, `bench-${Date.now()}`);
          latencies.push(Math.round(performance.now() - t0));
          tokenCounts.push(estimateTokens(res.results));
          resultCounts.push(res.results.length);
          domainCounts.push(uniqueDomains(res.results));
        } catch (err) {
          failures += 1;
          console.error(
            `[${mode.name}] "${item.label}" 失败:`,
            err instanceof Error ? err.message : err
          );
        }
      }

      const avg = (arr: number[]) =>
        arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0;
      const p95 = (arr: number[]) => {
        if (!arr.length) return 0;
        const sorted = [...arr].sort((a, b) => a - b);
        return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
      };

      console.log(
        `${mode.name.padEnd(16)} | 平均耗时: ${String(avg(latencies)).padStart(5)}ms | P95: ${String(p95(latencies)).padStart(5)}ms | 平均结果: ${avg(resultCounts)}条 | 独立域名: ${avg(domainCounts)} | 估算Token: ~${avg(tokenCounts)} | 失败: ${failures}`
      );
    }
  } finally {
    container.proxyPool.stop();
    container.sqlite.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
