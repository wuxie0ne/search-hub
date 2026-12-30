import type Database from "better-sqlite3";
import { logPages } from "./log-pages.js";
import { adapterCalls } from "./attempts.js";

function ratio(count: number, total: number): number {
  return total > 0 ? Number((count / total).toFixed(3)) : 0;
}

function latencyPercentile(sorted: readonly number[], percentile: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * percentile) - 1));
  return sorted[index] ?? 0;
}

/**
 * Summarize one logged search.
 *
 * Count dispatched hedges, but exclude open circuits. Recovery means a
 * later successful upstream attempt followed an earlier failure/timeout.
 */
function summarizeAttempts(raw: unknown): { upstreamAttempts: number; fallback: boolean } {
  if (!Array.isArray(raw)) return { upstreamAttempts: 0, fallback: false };
  let upstreamAttempts = 0;
  let sawFailure = false;
  let fallback = false;
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const status = (item as { status?: unknown }).status;
    if (typeof status !== "string") continue;
    const calls = adapterCalls(item);
    if (!calls) continue;
    upstreamAttempts += calls;
    if (status === "failure" || status === "timeout") {
      sawFailure = true;
    } else if (sawFailure && status === "success") {
      fallback = true;
    }
  }
  return { upstreamAttempts, fallback };
}

export async function overviewStats(sqlite: Database.Database, now = Date.now()) {
  let success24h = 0,
    partial24h = 0,
    empty24h = 0,
    cacheHits24h = 0,
    dedupHits = 0,
    slowRequests = 0;
  let upstreamAttempts = 0,
    fallbackRequests = 0,
    latencySum = 0;
  const latencies: number[] = [];
  for await (const rows of logPages(sqlite, now - 86400000, now)) {
    for (const row of rows) {
      latencies.push(row.latencyMs);
      latencySum += row.latencyMs;
      if (row.latencyMs >= 5000) slowRequests++;
      if (row.status === "partial") partial24h++;
      if (row.status === "success" || row.status === "partial") success24h++;
      if (row.status === "empty") empty24h++;
      if (row.cacheHit) cacheHits24h++;
      if (row.dedupHit) dedupHits++;
      if (row.cacheHit || row.dedupHit) continue;
      let attempts: unknown;
      try {
        attempts = JSON.parse(row.attempts);
      } catch {
        continue;
      }
      const summary = summarizeAttempts(attempts);
      upstreamAttempts += summary.upstreamAttempts;
      if (summary.fallback) fallbackRequests++;
    }
  }
  latencies.sort((a, b) => a - b);
  const total24h = latencies.length;
  const cacheMisses24h = total24h - cacheHits24h;
  const avgLatencyMs = total24h ? Math.round(latencySum / total24h) : 0;
  return {
    slowRequests,
    dedupHits,
    totalRequests: total24h,
    successRate: total24h > 0 ? Number((success24h / total24h).toFixed(3)) : 1,
    emptyRate: ratio(empty24h, total24h),
    partialRate: ratio(partial24h, total24h),
    fallbackRate: ratio(fallbackRequests, cacheMisses24h),
    cacheHitRate: ratio(cacheHits24h, total24h),
    avgLatencyMs,
    p50LatencyMs: latencyPercentile(latencies, 0.5),
    p95LatencyMs: latencyPercentile(latencies, 0.95),
    avgUpstreamAttempts:
      cacheMisses24h > 0 ? Number((upstreamAttempts / cacheMisses24h).toFixed(2)) : 0
  };
}
