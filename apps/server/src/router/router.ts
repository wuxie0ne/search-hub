import { createHash } from "node:crypto";
import { normalizeProviderResults } from "../core/normalizer.js";
import { reciprocalRankFusion } from "../core/ranking.js";
import {
  ProviderError,
  type AttemptRecord,
  type ProviderMetadata,
  type SearchRequest,
  type SearchResult
} from "../core/types.js";
import type { ProviderSearchOutput } from "../providers/base.js";
import type { CircuitBreaker } from "./circuit.js";
import type { TtlCache } from "./cache.js";

export interface ProviderRoute {
  readonly metadata: ProviderMetadata;
  readonly enabled: boolean;
  readonly priority: number;
  readonly weight: number;
  readonly timeoutMs: number;
  execute(
    input: SearchRequest,
    options: { requestId: string; signal: AbortSignal }
  ): Promise<{ output: ProviderSearchOutput; credentialId?: string }>;
}

export interface RouterOptions {
  readonly circuit: CircuitBreaker;
  readonly cache?: TtlCache;
  readonly autoMaxProviders?: number;
  readonly parallelMaxProviders?: number;
  readonly searchTimeoutMs?: number;
  readonly autoSoftTimeoutMs?: number;
}

export interface RouterResult {
  readonly results: readonly SearchResult[];
  readonly providersUsed: readonly string[];
  readonly deduplicatedCount: number;
  readonly cacheHit: boolean;
  readonly latencyMs: number;
  readonly attempts: readonly AttemptRecord[];
}

export class RouterError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "RouterError";
    this.code = code;
    this.status = status;
  }
}

function supportsIntent(meta: ProviderMetadata, input: SearchRequest): boolean {
  if (input.intent === "news") return meta.capabilities.includes("news_search");
  if (input.intent === "academic") return meta.capabilities.includes("academic_search");
  return meta.capabilities.includes("web_search") || meta.capabilities.includes("research");
}

function missingFilters(meta: ProviderMetadata, input: SearchRequest): string[] {
  const missing: string[] = [];
  if (input.language && !meta.supportedFilters.language) missing.push("language");
  if (input.region && !meta.supportedFilters.region) missing.push("region");
  if (input.freshness && !meta.supportedFilters.freshness) missing.push("freshness");
  if (input.includeDomains.length && !meta.supportedFilters.includeDomains) missing.push("includeDomains");
  if (input.excludeDomains.length && !meta.supportedFilters.excludeDomains) missing.push("excludeDomains");
  return missing;
}

function buildCacheKey(input: SearchRequest, allowedProviders?: readonly string[]): string {
  return (
    "search:" +
    createHash("sha256")
      .update(
        JSON.stringify({
          q: input.query.trim().toLowerCase(),
          strategy: input.strategy,
          providers: [...input.providers].sort(),
          allowed: allowedProviders ? [...allowedProviders].sort() : null,
          intent: input.intent,
          maxResults: input.maxResults,
          minResults: input.minResults,
          language: input.language ?? null,
          region: input.region ?? null,
          freshness: input.freshness ?? null,
          includeDomains: [...input.includeDomains].sort(),
          excludeDomains: [...input.excludeDomains].sort(),
          includeContent: input.includeContent
        })
      )
      .digest("hex")
  );
}

function intentAffinityScore(meta: ProviderMetadata, input: SearchRequest): number {
  if (input.intent === "news" && meta.capabilities.includes("news_search")) return 0;
  if (input.intent === "academic" && meta.capabilities.includes("academic_search")) return 0;
  return 1;
}

export class SearchRouter {
  #routes: readonly ProviderRoute[];
  readonly #circuit: CircuitBreaker;
  readonly #cache?: TtlCache;
  #autoMaxProviders: number;
  #parallelMaxProviders: number;
  #searchTimeoutMs: number;
  readonly #autoSoftTimeoutMs: number;

  constructor(routes: readonly ProviderRoute[], options: RouterOptions) {
    this.#routes = routes;
    this.#circuit = options.circuit;
    if (options.cache) this.#cache = options.cache;
    this.#autoMaxProviders = options.autoMaxProviders ?? 2;
    this.#parallelMaxProviders = options.parallelMaxProviders ?? 3;
    this.#searchTimeoutMs = options.searchTimeoutMs ?? 30_000;
    this.#autoSoftTimeoutMs = options.autoSoftTimeoutMs ?? 2_500;
  }

  updateRoutes(routes: readonly ProviderRoute[]): void {
    this.#routes = routes;
  }

  updatePolicy(policy: {
    autoMaxProviders?: number;
    parallelMaxProviders?: number;
    searchTimeoutMs?: number;
  }): void {
    if (policy.autoMaxProviders !== undefined) this.#autoMaxProviders = policy.autoMaxProviders;
    if (policy.parallelMaxProviders !== undefined) {
      this.#parallelMaxProviders = policy.parallelMaxProviders;
    }
    if (policy.searchTimeoutMs !== undefined) this.#searchTimeoutMs = policy.searchTimeoutMs;
  }

  async search(
    input: SearchRequest,
    options: { requestId: string; signal?: AbortSignal; allowedProviders?: readonly string[] }
  ): Promise<RouterResult> {
    const startedAt = performance.now();
    const cacheKey = buildCacheKey(input, options.allowedProviders);
    const cached = this.#cache?.get<RouterResult>(cacheKey);
    if (cached) {
      return {
        ...cached,
        cacheHit: true,
        latencyMs: Math.round(performance.now() - startedAt)
      };
    }

    const candidates = this.#selectRoutes(input, options.allowedProviders);
    const timeoutSignal = AbortSignal.timeout(this.#searchTimeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

    const attempts: AttemptRecord[] = [];
    const resultLists: SearchResult[][] = [];
    const providersUsed: string[] = [];

    const runOne = async (route: ProviderRoute): Promise<SearchResult[]> => {
      if (!this.#circuit.allow(route.metadata.id)) {
        attempts.push({
          provider: route.metadata.id,
          status: "skipped",
          latencyMs: 0,
          resultCount: 0,
          errorCode: "upstream_unavailable",
          errorMessage: "Circuit breaker open"
        });
        return [];
      }
      const t0 = performance.now();
      try {
        const execSignal = AbortSignal.any([signal, AbortSignal.timeout(route.timeoutMs)]);
        const { output, credentialId } = await route.execute(input, {
          requestId: options.requestId,
          signal: execSignal
        });
        const normalized = normalizeProviderResults(route.metadata.id, output.items);
        const latencyMs = Math.round(performance.now() - t0);
        this.#circuit.recordSuccess(route.metadata.id);
        attempts.push({
          provider: route.metadata.id,
          ...(credentialId ? { credentialId } : {}),
          status: normalized.length > 0 ? "success" : "empty",
          latencyMs,
          resultCount: normalized.length
        });
        if (normalized.length > 0) providersUsed.push(route.metadata.id);
        return normalized;
      } catch (error) {
        const latencyMs = Math.round(performance.now() - t0);
        const failure = error instanceof ProviderError ? error.failure : undefined;
        const isTimeout =
          failure?.code === "timeout" ||
          (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"));
        if (!failure || failure.code === "upstream_unavailable" || isTimeout) {
          this.#circuit.recordFailure(route.metadata.id);
        }
        attempts.push({
          provider: route.metadata.id,
          status: isTimeout ? "timeout" : "failure",
          latencyMs,
          resultCount: 0,
          errorCode: isTimeout ? "timeout" : (failure?.code ?? "unknown"),
          errorMessage: failure?.message ?? (error instanceof Error ? error.message : "Failed")
        });
        return [];
      }
    };

    if (input.strategy === "parallel") {
      const batch = candidates.slice(0, this.#parallelMaxProviders);
      const lists = await Promise.all(batch.map(runOne));
      for (const l of lists) if (l.length > 0) resultLists.push(l);
    } else if (input.strategy === "auto" && candidates.length > 1) {
      const batch = candidates.slice(0, this.#autoMaxProviders);
      const hedgeController = new AbortController();
      const runHedged = async (route: ProviderRoute): Promise<SearchResult[]> => {
        if (!this.#circuit.allow(route.metadata.id)) {
          attempts.push({
            provider: route.metadata.id,
            status: "skipped",
            latencyMs: 0,
            resultCount: 0,
            errorCode: "upstream_unavailable",
            errorMessage: "Circuit breaker open"
          });
          return [];
        }
        const t0 = performance.now();
        try {
          const execSignal = AbortSignal.any([
            signal,
            hedgeController.signal,
            AbortSignal.timeout(route.timeoutMs)
          ]);
          const { output, credentialId } = await route.execute(input, {
            requestId: options.requestId,
            signal: execSignal
          });
          const normalized = normalizeProviderResults(route.metadata.id, output.items);
          const latencyMs = Math.round(performance.now() - t0);
          this.#circuit.recordSuccess(route.metadata.id);
          attempts.push({
            provider: route.metadata.id,
            ...(credentialId ? { credentialId } : {}),
            status: normalized.length > 0 ? "success" : "empty",
            latencyMs,
            resultCount: normalized.length
          });
          if (normalized.length > 0) {
            providersUsed.push(route.metadata.id);
            resultLists.push(normalized);
          }
          return normalized;
        } catch (error) {
          if (hedgeController.signal.aborted) {
            return [];
          }
          const latencyMs = Math.round(performance.now() - t0);
          const failure = error instanceof ProviderError ? error.failure : undefined;
          const isTimeout =
            failure?.code === "timeout" ||
            (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"));
          if (!failure || failure.code === "upstream_unavailable" || isTimeout) {
            this.#circuit.recordFailure(route.metadata.id);
          }
          attempts.push({
            provider: route.metadata.id,
            status: isTimeout ? "timeout" : "failure",
            latencyMs,
            resultCount: 0,
            errorCode: isTimeout ? "timeout" : (failure?.code ?? "unknown"),
            errorMessage: failure?.message ?? (error instanceof Error ? error.message : "Failed")
          });
          return [];
        }
      };

      const allDone = Promise.allSettled(batch.map(runHedged));
      const softTimer = new Promise<"soft_timeout">((resolve) =>
        setTimeout(() => resolve("soft_timeout"), this.#autoSoftTimeoutMs)
      );
      const race = await Promise.race([allDone.then(() => "done" as const), softTimer]);
      const totalCollected = resultLists.reduce((acc, l) => acc + l.length, 0);
      if (race === "soft_timeout" && totalCollected >= input.minResults) {
        hedgeController.abort();
      } else {
        await allDone;
      }

      // If primary hedged batch yielded 0 results (e.g. quota exhausted), cascade to remaining fallback routes
      if (resultLists.length === 0 && candidates.length > this.#autoMaxProviders) {
        for (const route of candidates.slice(this.#autoMaxProviders)) {
          const list = await runOne(route);
          if (list.length > 0) {
            resultLists.push(list);
            if (list.length >= input.minResults) break;
          }
        }
      }
    } else {
      const limit = input.strategy === "single" ? 1 : candidates.length;
      for (const route of candidates.slice(0, limit)) {
        const list = await runOne(route);
        if (list.length > 0) {
          resultLists.push(list);
          if (list.length >= input.minResults) break;
        }
      }
    }

    const allFailed =
      attempts.length > 0 &&
      attempts.every((a) => a.status === "failure" || a.status === "timeout" || a.status === "skipped");

    if (allFailed) {
      throw new RouterError("all_providers_failed", "All eligible search providers failed", 503);
    }

    const { results, deduplicatedCount } = reciprocalRankFusion(resultLists);
    const finalResults = results.slice(0, input.maxResults);
    const outcome: RouterResult = {
      results: finalResults,
      providersUsed: [...new Set(providersUsed)],
      deduplicatedCount,
      cacheHit: false,
      latencyMs: Math.round(performance.now() - startedAt),
      attempts
    };

    if (finalResults.length > 0) {
      this.#cache?.set(cacheKey, outcome, 180);
    }
    return outcome;
  }

  #selectRoutes(input: SearchRequest, allowedProviders?: readonly string[]): ProviderRoute[] {
    let pool = this.#routes.filter((r) => r.enabled);
    if (allowedProviders && allowedProviders.length > 0) {
      const allowed = new Set(allowedProviders);
      pool = pool.filter((r) => allowed.has(r.metadata.id));
    }
    if (input.providers.length > 0) {
      const requested = new Set(input.providers);
      pool = pool.filter((r) => requested.has(r.metadata.id));
    }
    if (pool.length === 0) {
      throw new RouterError("no_enabled_providers", "No enabled providers match this request", 400);
    }

    if (input.strategy === "single" && input.providers.length !== 1) {
      throw new RouterError("invalid_strategy", "strategy=single requires exactly one provider", 400);
    }

    const intentMatched = pool.filter((r) => supportsIntent(r.metadata, input));
    if (intentMatched.length === 0) {
      throw new RouterError(
        "unsupported_intent",
        `No enabled provider supports intent=${input.intent}`,
        400
      );
    }

    const filterMatched = intentMatched.filter((r) => missingFilters(r.metadata, input).length === 0);
    if (filterMatched.length === 0) {
      throw new RouterError(
        "unsupported_filters",
        "No enabled provider supports all requested filters",
        400
      );
    }

    return [...filterMatched].sort(
      (a, b) =>
        intentAffinityScore(a.metadata, input) - intentAffinityScore(b.metadata, input) ||
        a.priority - b.priority ||
        b.weight - a.weight
    );
  }
}
