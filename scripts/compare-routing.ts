import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createContainer } from "../apps/server/src/app/container.js";
import { countCalls } from "../apps/server/src/app/attempts.js";
import { loadConfig, loadLocalEnvironment } from "../apps/server/src/config.js";
import { SearchRequestSchema } from "../apps/server/src/core/types.js";
import { createLogger } from "../apps/server/src/logger.js";
import { RouterError } from "../apps/server/src/router/router.js";
import type { RelevanceCase } from "./evaluate-relevance.js";
import { probes, probeOptions, scoreProbe } from "./routing-cases.js";

async function main() {
  const flags = process.argv.slice(2);
  const feature = flags.find((f) => f.startsWith("--feature="))?.slice(10) ?? "qualityRouting";
  if (!["qualityRouting", "autoRefine", "earlyFallback"].includes(feature))
    throw Error("Unknown feature");
  const extended = flags.includes("--extended");
  const cases = extended
    ? probes
    : (
        JSON.parse(readFileSync("docs/relevance-cases.json", "utf8")).cases as RelevanceCase[]
      ).filter((item) => !item.officialDomains?.includes("github.com"));
  const plan = cases.map((item) => ({
    item,
    request: SearchRequestSchema.parse({
      query: item.query,
      maxResults: 5,
      strategy: "auto",
      ...("marker" in item ? probeOptions(item) : {})
    })
  }));
  if (!flags.includes("--live")) {
    console.log(
      JSON.stringify({ feature, cases: plan.length, plannedSearches: 2 * plan.length, live: false })
    );
    return;
  }
  loadLocalEnvironment();
  const config = loadConfig({ ...process.env, SEARCH_CACHE_ENABLED: "false", LOG_LEVEL: "silent" });
  const app = await createContainer(config, createLogger("silent"));
  try {
    for (const [i, { item, request }] of plan.entries()) {
      for (const enabled of [i % 2 === 1, i % 2 === 0]) {
        const setting = { [feature]: enabled };
        app.router.updatePolicy(setting);
        const start = performance.now();
        try {
          const result = await app.searchService.search(request, randomUUID());
          const scores =
            "marker" in item
              ? scoreProbe(item, result.results)
              : {
                  domainHit3: result.results.slice(0, 3).some((r) => {
                    const host = new URL(r.url).hostname;
                    return item.officialDomains?.some((d) => host === d || host.endsWith("." + d));
                  })
                };
          console.log(
            JSON.stringify({
              id: item.id,
              ...setting,
              latencyMs: result.latencyMs,
              attempts: result.attempts.length,
              calls: countCalls(result.attempts),
              status: result.status,
              ...scores,
              estimatedTokens: Math.round(JSON.stringify(result.results).length / 3.5)
            })
          );
        } catch (error) {
          const attempts = error instanceof RouterError ? (error.details?.attempts ?? []) : [];
          console.log(
            JSON.stringify({
              id: item.id,
              ...setting,
              status: "error",
              latencyMs: Math.round(performance.now() - start),
              calls: countCalls(attempts)
            })
          );
        }
      }
    }
  } finally {
    app.proxyPool.stop();
    app.sqlite.close();
  }
}
main().catch(() => {
  console.error("Routing comparison failed");
  process.exitCode = 1;
});
