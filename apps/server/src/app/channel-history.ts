import { adapterCalls } from "./attempts.js";
import { logPages } from "./log-pages.js";
import type Database from "better-sqlite3";

export const historyWindows = { "1h": 1, "24h": 24, "7d": 168 } as const;
const buckets = 12;
const hour = 3_600_000;

function accumulator() {
  return {
    calls: 0,
    success: 0,
    empty: 0,
    failure: 0,
    timeout: 0,
    limited: 0,
    lastAttempt: 0,
    lastSuccess: 0,
    latencySum: 0,
    latencies: new Map<number, number>(),
    trend: Array.from({ length: buckets }, () => ({ attempts: 0, success: 0 }))
  };
}

function percentile(histogram: Map<number, number>, total: number) {
  let remaining = Math.ceil(total * 0.95);
  for (const [ms, n] of [...histogram].sort(([a], [b]) => a - b)) {
    remaining -= n;
    if (remaining <= 0) return ms;
  }
  return null;
}

export async function channelHistory(
  sqlite: Database.Database,
  providers: readonly string[],
  window: keyof typeof historyWindows,
  now = Date.now()
) {
  const duration = historyWindows[window] * hour;
  const since = now - duration;
  const stats = new Map(providers.map((code) => [code, accumulator()]));
  for await (const rows of logPages(sqlite, since, now)) {
    for (const row of rows) {
      if (row.cacheHit || row.dedupHit) continue;
      let attempts: unknown;
      try {
        attempts = JSON.parse(row.attempts);
      } catch {
        continue;
      }
      if (!Array.isArray(attempts)) continue;
      const index = Math.min(
        buckets - 1,
        Math.floor(((row.createdAt - since) * buckets) / duration)
      );
      for (const item of attempts) {
        if (!item || typeof item !== "object") continue;
        const { provider, status, latencyMs, errorCode } = item;
        const stat = stats.get(provider);
        if (!stat || !Number.isSafeInteger(latencyMs) || latencyMs < 0) continue;
        stat.calls += adapterCalls(item);
        if (
          status !== "success" &&
          status !== "empty" &&
          status !== "failure" &&
          status !== "timeout"
        )
          continue;
        if (!adapterCalls(item)) continue;
        const bucket = stat.trend[index]!;
        bucket.attempts++;
        if (status === "success") {
          stat.success++;
          stat.lastSuccess = Math.max(stat.lastSuccess, row.createdAt);
          bucket.success++;
        } else if (status === "empty") stat.empty++;
        else if (status === "timeout") stat.timeout++;
        else {
          stat.failure++;
          if (errorCode === "rate_limited") stat.limited++;
        }
        stat.latencySum += latencyMs;
        stat.latencies.set(latencyMs, (stat.latencies.get(latencyMs) ?? 0) + 1);
        stat.lastAttempt = Math.max(stat.lastAttempt, row.createdAt);
      }
    }
  }
  return {
    window,
    since: new Date(since).toISOString(),
    generatedAt: new Date(now).toISOString(),
    providers: [...stats].map(([provider, stat]) => {
      const { success, empty, failure, timeout, limited, lastAttempt, lastSuccess, trend } = stat;
      const attempts = success + empty + failure + timeout;
      return {
        provider,
        calls: stat.calls,
        attempts,
        success,
        empty,
        failure,
        timeout,
        limited,
        successRate: attempts ? success / attempts : null,
        availability: attempts ? (success + empty) / attempts : null,
        avgLatencyMs: attempts ? Math.round(stat.latencySum / attempts) : null,
        p95LatencyMs: percentile(stat.latencies, attempts),
        lastAttemptAt: attempts ? new Date(lastAttempt).toISOString() : null,
        lastSuccessAt: success ? new Date(lastSuccess).toISOString() : null,
        trend
      };
    })
  };
}
