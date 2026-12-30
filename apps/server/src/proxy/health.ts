import { z } from "zod";
import type { ProxyEndpoint } from "./feed.js";

const qualityDecay = 0.65;
const latencyDecay = 0.7;
const nonnegative = z.number().int().nonnegative();
export const healthSchema = z.object({
  success: nonnegative,
  empty: nonnegative,
  failures: nonnegative,
  consecutiveFailures: nonnegative,
  quality: z.number().min(0).max(1),
  latencyMs: z.number().nonnegative(),
  cooldownUntil: nonnegative,
  lastUsed: nonnegative,
  lastHit: nonnegative
});
export type Stats = z.infer<typeof healthSchema> & { inflight: number };
export function newStats(): Stats {
  return {
    success: 0,
    empty: 0,
    failures: 0,
    consecutiveFailures: 0,
    quality: 0.5,
    latencyMs: 0,
    cooldownUntil: 0,
    lastUsed: 0,
    lastHit: 0,
    inflight: 0
  };
}

export interface NodeEntry {
  endpoint: ProxyEndpoint;
  stats: Map<string, Stats>;
  lastListedAt: number;
  retained: boolean;
  checkedAt?: number;
  checkMs?: number;
}

export function observe(stats: Stats, started: number, outcome: number) {
  const elapsed = Math.max(0, Date.now() - started);
  stats.latencyMs = stats.latencyMs
    ? stats.latencyMs * latencyDecay + elapsed * (1 - latencyDecay)
    : elapsed;
  stats.quality = stats.quality * qualityDecay + outcome * (1 - qualityDecay);
}

export function score(stats: Stats, inflight = stats.inflight) {
  const speed = 1 / (1 + stats.latencyMs / 3000);
  return Math.round((100 * stats.quality * (0.7 + speed * 0.3)) / (1 + inflight));
}

export const keepMs = 36 * 60 * 60 * 1000;
export function proven(stats: Stats, now: number) {
  return (
    stats.success >= 2 &&
    stats.consecutiveFailures === 0 &&
    stats.cooldownUntil <= now &&
    now - stats.lastHit < keepMs &&
    score(stats, 0) >= 70
  );
}

export function mergePublicNodes(
  previous: Map<string, NodeEntry>,
  candidates: Map<string, ProxyEndpoint>,
  now: number
) {
  const next = new Map<string, NodeEntry>();
  // Busy nodes should not lose their place just because collection overlaps a request.
  const priority = [...previous]
    .flatMap(([id, node]) => {
      if (now - node.lastListedAt >= keepMs) return [];
      const qualified = [...node.stats.values()].filter((s) => proven(s, now));
      if (!qualified.length) return [];
      return [{ id, node, rank: Math.max(...qualified.map((s) => score(s, 0))) }];
    })
    .sort((a, b) => b.rank - a.rank)
    .slice(0, 30);
  for (const { id, node } of priority) {
    const listed = candidates.has(id);
    next.set(id, { ...node, retained: !listed, lastListedAt: listed ? now : node.lastListedAt });
  }
  for (const [id, endpoint] of candidates) {
    if (next.size >= 100) break;
    if (!next.has(id))
      next.set(id, {
        endpoint,
        stats: previous.get(id)?.stats ?? new Map(),
        lastListedAt: now,
        retained: false
      });
  }
  return next;
}

export function eligible(node: NodeEntry, stats: Stats, now: number, intervalMs: number) {
  return (
    (node.checkedAt === undefined ||
      (now - node.checkedAt < intervalMs && now - node.lastListedAt < keepMs)) &&
    stats.cooldownUntil <= now &&
    (!node.retained || (now - node.lastListedAt < keepMs && proven(stats, now)))
  );
}

// Append local outcomes since the previous save to a peer's measurements.
// The earlier EWMA still contributes decay^count after count new observations.
export function mergeObservations(
  nodes: Map<string, NodeEntry>,
  baseline: Map<string, NodeEntry>,
  latest: Map<string, NodeEntry>
) {
  for (const [id, node] of nodes) {
    const saved = latest.get(id);
    if (!saved) continue;
    for (const [provider, peer] of saved.stats) {
      const local = node.stats.get(provider);
      if (!local) {
        node.stats.set(provider, { ...peer, inflight: 0 });
        continue;
      }
      const base = baseline.get(id)?.stats.get(provider) ?? newStats();
      const hits = local.success - base.success;
      const misses = local.empty - base.empty;
      const failures = local.failures - base.failures;
      const count = hits + misses + failures;
      if (hits < 0 || misses < 0 || failures < 0) continue;
      local.success = peer.success + hits;
      local.empty = peer.empty + misses;
      local.failures = peer.failures + failures;
      if (count === failures) local.consecutiveFailures = peer.consecutiveFailures + failures;
      local.quality = Math.max(
        0,
        Math.min(1, local.quality + (peer.quality - base.quality) * qualityDecay ** count)
      );
      if (!count) local.latencyMs = peer.latencyMs;
      else if (base.latencyMs)
        local.latencyMs = Math.max(
          0,
          local.latencyMs + (peer.latencyMs - base.latencyMs) * latencyDecay ** count
        );
      else if (peer.latencyMs)
        local.latencyMs += (peer.latencyMs - local.latencyMs) * latencyDecay ** count;
      local.lastUsed = Math.max(local.lastUsed, peer.lastUsed);
      local.lastHit = Math.max(local.lastHit, peer.lastHit);
      local.cooldownUntil = Math.max(local.cooldownUntil, peer.cooldownUntil);
    }
  }
}
