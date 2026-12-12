import { readFileSync } from "node:fs";
import { createContainer } from "../apps/server/src/app/container.js";
import { loadConfig, loadLocalEnvironment } from "../apps/server/src/config.js";
import { SearchRequestSchema } from "../apps/server/src/core/types.js";
import { createLogger } from "../apps/server/src/logger.js";
import type { RelevanceCase } from "./evaluate-relevance.js";

// Deliberately separate from the offline relevance evaluator. Each side makes live searches.
async function main() {
  if (!process.argv.includes("--live")) throw new Error("Pass --live to consume upstream quota.");
  loadLocalEnvironment();
  const config = loadConfig({ ...process.env, SEARCH_CACHE_ENABLED: "false", LOG_LEVEL: "silent" });
  const cases = (
    JSON.parse(readFileSync("docs/relevance-cases.json", "utf8")).cases as RelevanceCase[]
  ).filter((item) => !item.officialDomains?.includes("github.com"));
  const app = await createContainer(config, createLogger("silent"));
  try {
    for (const [i, item] of cases.entries()) {
      // Alternate treatment order and avoid counting generic GitHub links as official sources.
      for (const qualityRouting of [i % 2 === 1, i % 2 === 0]) {
        app.router.updatePolicy({ qualityRouting });
        const request = SearchRequestSchema.parse({
          query: item.query,
          maxResults: 5,
          strategy: "auto"
        });
        try {
          const result = await app.searchService.search(request, `compare-${Date.now()}`);
          const hits = result.results.map((r) => {
            const host = new URL(r.url).hostname;
            return item.officialDomains?.some((d) => host === d || host.endsWith("." + d));
          });
          console.log(
            JSON.stringify({
              id: item.id,
              qualityRouting,
              latencyMs: result.latencyMs,
              attempts: result.attempts.length,
              status: result.status,
              domainHit3: hits.slice(0, 3).some(Boolean),
              estimatedTokens: Math.round(JSON.stringify(result.results).length / 3.5)
            })
          );
        } catch {
          console.log(JSON.stringify({ id: item.id, qualityRouting, status: "error" }));
        }
      }
    }
  } finally {
    app.sqlite.close();
  }
}
main().catch(() => {
  console.error("Routing comparison failed");
  process.exitCode = 1;
});
