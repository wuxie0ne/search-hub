import { it, expect } from "vitest";
import { openDatabase } from "../db/index.js";
import { overviewStats } from "../app/overview-stats.js";
import { channelHistory } from "../app/channel-history.js";
import { QualityStats } from "../app/quality-stats.js";

it("separates adapter usage from completed outcomes and excludes queue pressure", async () => {
  const { sqlite } = openDatabase(":memory:");
  try {
    const attempt = { provider: "exa", latencyMs: 100, resultCount: 0 };
    const attempts = [
      {
        ...attempt,
        status: "timeout",
        errorMessage: "Aborted while waiting for a concurrency slot"
      },
      { ...attempt, status: "timeout", calls: 0 },
      { ...attempt, status: "failure", errorCode: "configuration" },
      { ...attempt, status: "skipped", calls: 1, cancelReason: "enoughResults" },
      { ...attempt, status: "success", calls: 2 }
    ] as const;
    const now = Date.now();
    sqlite
      .prepare(
        `INSERT INTO search_logs(id,request_id,strategy,intent,status,providers_used,attempts_json,created_at,latency_ms)
      VALUES('a','a','auto','general','success','[]',?,?,5000)`
      )
      .run(JSON.stringify(attempts), now);
    expect(await overviewStats(sqlite, now)).toMatchObject({
      slowRequests: 1,
      avgUpstreamAttempts: 3,
      fallbackRate: 0
    });
    expect((await channelHistory(sqlite, ["exa"], "24h", now)).providers[0]).toMatchObject({
      calls: 3,
      attempts: 1,
      successRate: 1
    });
    const stats = new QualityStats({ key: "sample" });
    stats.search({
      query: "test",
      scope: "test",
      attempts,
      status: "success",
      latencyMs: 5000,
      cacheHit: false,
      results: [],
      deduplicatedCount: 0
    });
    expect(stats.summary().searches).toMatchObject({ attempts: 3, attemptFailures: 0 });
  } finally {
    sqlite.close();
  }
});
