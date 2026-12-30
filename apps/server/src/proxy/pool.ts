import { ProviderError, type SearchRequest } from "../core/types.js";
import type { ProviderAdapter, ProviderContext } from "../providers/base.js";
import { ProxyInventory } from "./inventory.js";
import { eligible, newStats, observe, score } from "./health.js";

export class AnonymousCooldownError extends ProviderError {
  constructor(retryAfterMs: number) {
    super({
      code: "rate_limited",
      message: "Anonymous provider is cooling down",
      retryAfterMs,
      affectsCredential: false,
      retryable: true
    });
  }
}

export class ProxyPool extends ProxyInventory {
  #ranked(provider: string, now: number) {
    return [...this.nodes]
      .map(([id, node]) => {
        const stats = node.stats.get(provider) ?? newStats();
        return {
          id,
          node,
          stats,
          score: score(stats),
          available: eligible(node, stats, now, this.intervalMs)
        };
      })
      .sort(
        (a, b) =>
          Number(b.available) - Number(a.available) ||
          b.score - a.score ||
          a.stats.lastUsed - b.stats.lastUsed ||
          (a.node.checkMs ?? 0) - (b.node.checkMs ?? 0)
      );
  }

  pausedUntil(provider: string, now = Date.now()) {
    const until = this.paused.get(provider) ?? 0;
    return this.enabled && until > now ? until : null;
  }

  snapshot(provider: string, now = Date.now()) {
    const pausedUntil = this.pausedUntil(provider, now);
    const expired = this.expired(now);
    return {
      ...this.diagnostics(now),
      provider,
      pausedUntil,
      nodes: this.#ranked(provider, now).map(({ id, node, stats, score, available }) => ({
        retained: node.retained,
        checkedAt: node.checkedAt ?? null,
        checkMs: node.checkMs ?? null,
        id,
        score,
        available: available && !expired && !pausedUntil,
        success: stats.success,
        empty: stats.empty,
        failures: stats.failures,
        latencyMs:
          stats.success + stats.failures + stats.empty ? Math.round(stats.latencyMs) : null,
        cooldownUntil: stats.cooldownUntil > now ? stats.cooldownUntil : null,
        inflight: stats.inflight
      }))
    };
  }

  async search(
    adapter: ProviderAdapter,
    input: SearchRequest,
    context: ProviderContext,
    onCall?: () => void
  ) {
    const { id, credentialMode } = adapter.metadata;
    const direct = () => {
      context.signal.throwIfAborted();
      onCall?.();
      return adapter.search(input, context);
    };
    if (!this.enabled || credentialMode !== "optional" || context.credential || context.endpoint)
      return direct();
    context.signal.throwIfAborted();
    const now = Date.now();
    const until = this.pausedUntil(id, now);
    if (until) throw new AnonymousCooldownError(until - now);
    const candidates = this.expired(now) ? [] : this.#ranked(id, now).filter((n) => n.available);
    const count = (this.selections.get(id) ?? 0) + 1;
    if (candidates.length) this.selections.set(id, count);
    // Periodically sample the least recently used eligible node, including recovered nodes.
    if (count % 10 === 0) candidates.sort((a, b) => a.stats.lastUsed - b.stats.lastUsed);
    const selected = candidates[0];
    const stats = selected?.stats;
    if (selected && stats) {
      selected.node.stats.set(id, stats);
      stats.inflight++;
      stats.lastUsed = now;
    }
    try {
      if (selected) onCall?.();
      const result = await (selected
        ? adapter.search(input, { ...context, proxy: selected.node.endpoint })
        : direct());
      context.signal.throwIfAborted();
      if (stats) {
        const hit = result.items.length > 0;
        if (hit) {
          stats.success++;
          stats.lastHit = Date.now();
        } else stats.empty++;
        stats.consecutiveFailures = 0;
        observe(stats, now, hit ? 1 : 0.4);
      }
      return result;
    } catch (error) {
      const failure = error instanceof ProviderError ? error.failure : undefined;
      const cancelled = context.signal.aborted && context.signal.reason?.name !== "TimeoutError";
      if (cancelled || failure?.code === "unsupported_filters" || failure?.code === "configuration")
        throw error;
      const limited =
        failure && ["rate_limited", "forbidden", "quota_exhausted"].includes(failure.code);
      if (limited || failure?.retryAfterMs) {
        const delay = Math.max(30_000, failure?.retryAfterMs ?? 0);
        this.paused.set(id, Math.max(this.paused.get(id) ?? 0, Date.now() + delay));
      }
      if (stats) {
        stats.failures++;
        stats.consecutiveFailures++;
        stats.cooldownUntil =
          Date.now() + Math.min(900_000, 30_000 * 2 ** (stats.consecutiveFailures - 1));
        observe(stats, now, 0);
      }
      throw error;
    } finally {
      if (stats) stats.inflight--;
      if (stats || this.paused.has(id)) this.changed();
    }
  }
}
