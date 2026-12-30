import { describe, expect, it } from "vitest";
import { channelHistory } from "../app/channel-history.js";
import { openDatabase } from "../db/index.js";

describe("channel history", () => {
  it("reads retained attempts without counting cache replays, skipped routes or unstarted timeouts", async () => {
    const { sqlite } = openDatabase(":memory:");
    try {
      const now = Date.now();
      const add = sqlite.prepare(`INSERT INTO search_logs
      (id, request_id, query, strategy, intent, status, providers_used, attempts_json, created_at, cache_hit)
      VALUES (hex(randomblob(12)), 'id', 'private query', 'auto', 'general', 'partial', '[]', ?, ?, ?)`);
      const ok = { provider: "exa", status: "success", latencyMs: 100, credentialId: "hidden" };
      add.run(JSON.stringify([ok]), now - 3_600_000, 0);
      add.run(JSON.stringify([ok, ok]), now - 1, 1);
      add.run(JSON.stringify([ok]), now - 3_600_001, 0);
      add.run(JSON.stringify([ok]), now + 1, 0);
      add.run("invalid", now, 0);
      add.run(
        JSON.stringify([
          { ...ok, status: "skipped", errorCode: "timeout" },
          { ...ok, status: "failure", errorCode: "configuration" },
          { ...ok, status: "failure", errorCode: "unsupported_filters" },
          {
            ...ok,
            status: "timeout",
            errorMessage: "Aborted while waiting for a concurrency slot"
          },
          { ...ok, status: "empty", latencyMs: 0 },
          { ...ok, status: "failure", errorCode: "rate_limited", latencyMs: 200 },
          { ...ok, status: "timeout", latencyMs: 900 },
          { ...ok, provider: "duckduckgo" },
          null,
          {},
          { ...ok, latencyMs: -1 }
        ]),
        now,
        0
      );
      const result = await channelHistory(sqlite, ["exa", "duckduckgo", "parallel"], "1h", now);
      const [exa, duck, parallel] = result.providers;
      expect(exa).toMatchObject({
        attempts: 4,
        success: 1,
        empty: 1,
        timeout: 1,
        failure: 1,
        limited: 1,
        successRate: 0.25,
        availability: 0.5,
        avgLatencyMs: 300,
        p95LatencyMs: 900,
        lastSuccessAt: new Date(now - 3_600_000).toISOString(),
        lastAttemptAt: new Date(now).toISOString()
      });
      expect(exa?.trend[0]).toEqual({ attempts: 1, success: 1 });
      expect(exa?.trend.at(-1)).toEqual({ attempts: 3, success: 0 });
      expect(duck?.attempts).toBe(1);
      expect(parallel).toMatchObject({
        attempts: 0,
        successRate: null,
        availability: null,
        p95LatencyMs: null,
        lastAttemptAt: null
      });
      expect(JSON.stringify(result)).not.toMatch(/hidden|private query/);
      expect((await channelHistory(sqlite, ["exa"], "7d", now)).providers[0]?.success).toBe(2);
    } finally {
      sqlite.close();
    }
  });
  it("pages equal timestamps without double counting or locking concurrent inserts", async () => {
    const { sqlite } = openDatabase(":memory:");
    try {
      const now = Date.now();
      const add = sqlite.prepare(`INSERT INTO search_logs
        (id, request_id, strategy, intent, status, providers_used, attempts_json, created_at)
        VALUES (hex(randomblob(12)), 'id', 'auto', 'general', 'success', '[]', ?, ?)`);
      const attempt = JSON.stringify([{ provider: "exa", status: "success", latencyMs: 400 }]);
      for (let i = 0; i < 1050; i++) add.run(attempt, now);
      const pending = channelHistory(sqlite, ["exa"], "24h", now);
      add.run(attempt, now);
      expect((await pending).providers[0]?.attempts).toBe(1050);
      expect((await channelHistory(sqlite, ["exa"], "24h", now)).providers[0]?.attempts).toBe(1051);
    } finally {
      sqlite.close();
    }
  });
});
