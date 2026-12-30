import { runAutoBatch } from "./auto-batch.js";
import { classifySource } from "../core/source-quality.js";
import { rerank, needsMoreEvidence } from "../core/relevance.js";
import { createHash } from "node:crypto";
import {
  filterByDomains,
  filterNegativeTerms,
  normalizeProviderResults,
  parseInlineQueryOperators,
  type InlineQueryOperators
} from "../core/normalizer.js";
import { reciprocalRankFusion, type WeightedResultList } from "../core/ranking.js";
import { markRefinement } from "../core/refine.js";
import { refineSearch } from "./refinement.js";
import { AnonymousCooldownError } from "../proxy/pool.js";
import { BusyError, WorkLimit } from "../app/limit.js";
import {
  ProviderError,
  type AttemptRecord,
  type ProviderMetadata,
  type SearchRequest,
  type SearchResponse,
  type SearchResult
} from "../core/types.js";
import type { ProviderSearchOutput } from "../providers/base.js";
import type { CircuitBreaker } from "./circuit.js";
import { TtlCache } from "./cache.js";

export interface ProviderRoute {
  readonly metadata: ProviderMetadata;
  readonly enabled: boolean;
  readonly priority: number;
  readonly weight: number;
  readonly timeoutMs: number;
  readonly tracksCalls?: boolean;
  execute(
    input: SearchRequest,
    options: { requestId: string; signal: AbortSignal; onCall?: () => void }
  ): Promise<{
    output: ProviderSearchOutput;
    credentialId?: string;
    ignoredFilters?: readonly string[];
  }>;
}

export interface RouterOptions {
  readonly circuit: CircuitBreaker;
  readonly cache?: TtlCache;
  readonly autoMaxProviders?: number;
  readonly parallelMaxProviders?: number;
  readonly searchTimeoutMs?: number;
  readonly earlyFallback?: boolean;
  readonly autoSoftTimeoutMs?: number;
  readonly qualityRouting?: boolean;
  /**
   * Smart search compensation for `auto` runs: when the first fusion still lacks
   * developer-grade evidence, issue up to two deterministic follow-up queries.
   * Defaults to `true`.
   */
  readonly autoRefine?: boolean;
  /**
   * Maximum number of *actual* concurrent upstream `route.execute` calls.
   * Defaults to 6. Extra work waits FIFO in a bounded queue instead of
   * hammering providers (or the local network) with unbounded parallelism.
   */
  readonly searchConcurrency?: number;
}

export interface RouterResult {
  readonly dedupHit?: boolean;
  readonly results: readonly SearchResult[];
  readonly providersUsed: readonly string[];
  readonly deduplicatedCount: number;
  readonly cacheHit: boolean;
  readonly latencyMs: number;
  readonly ignoredFilters?: readonly string[];
  readonly unverifiedFreshnessCount?: number;
  readonly attempts: readonly AttemptRecord[];
  /**
   * Outcome of the run that produced these results. Set on fresh runs and
   * preserved on cache hits so a cached `partial` run does not get reported as
   * `success` once its attempt history has been dropped.
   */
  readonly status?: SearchResponse["status"];
}

export interface RouteRunOptions {
  readonly overrideInput?: SearchRequest;
  /** Extra abort gate for hedged (soft-timeout) execution. */
  readonly hedgeSignal?: AbortSignal;
  readonly phase?: AttemptRecord["phase"];
  /** Mark recorded attempts as smart-search refinement calls. */
  readonly refinement?: boolean;
  /** Compensation calls must never move the circuit breaker. */
  readonly skipCircuit?: boolean;
}

interface CachedRouterEntry extends RouterResult {
  readonly fetchedMaxResults: number;
}

export interface RouterErrorDetails {
  readonly dedupHit?: boolean;
  readonly attempts?: readonly AttemptRecord[];
  readonly skippedByFilters?: readonly { provider: string; missing: readonly string[] }[];
  readonly hint?: string;
}

export class RouterError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: RouterErrorDetails;
  constructor(code: string, message: string, status = 400, details?: RouterErrorDetails) {
    super(message);
    this.name = "RouterError";
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

function supportsIntent(meta: ProviderMetadata, input: SearchRequest, strict: boolean): boolean {
  if (input.intent === "news") {
    if (strict) return meta.capabilities.includes("news_search");
    return (
      meta.capabilities.includes("news_search") ||
      (meta.capabilities.includes("web_search") && meta.supportedFilters.freshness)
    );
  }
  if (input.intent === "academic") return meta.capabilities.includes("academic_search");
  return meta.capabilities.includes("web_search") || meta.capabilities.includes("research");
}

function missingHardFilters(meta: ProviderMetadata, input: SearchRequest): string[] {
  const missing: string[] = [];
  if (input.freshness && !meta.supportedFilters.freshness) missing.push("freshness");
  if (input.includeDomains.length && !meta.supportedFilters.includeDomains)
    missing.push("includeDomains");
  if (input.excludeDomains.length && !meta.supportedFilters.excludeDomains)
    missing.push("excludeDomains");
  return missing;
}

function missingSoftFilters(meta: ProviderMetadata, input: SearchRequest): string[] {
  const missing: string[] = [];
  if (input.language && !meta.supportedFilters.language) missing.push("language");
  if (input.region && !meta.supportedFilters.region) missing.push("region");
  return missing;
}

function adaptInputForRoute(
  input: SearchRequest,
  meta: ProviderMetadata,
  inlineOps?: InlineQueryOperators
): SearchRequest {
  let adapted = input;
  if (inlineOps && (inlineOps.includeDomains.length > 0 || inlineOps.excludeDomains.length > 0)) {
    const canInclude = inlineOps.includeDomains.length > 0 && meta.supportedFilters.includeDomains;
    const canExclude = inlineOps.excludeDomains.length > 0 && meta.supportedFilters.excludeDomains;
    if (canInclude || canExclude) {
      adapted = {
        ...adapted,
        query: inlineOps.cleanedQuery,
        ...(canInclude
          ? {
              includeDomains: [...new Set([...adapted.includeDomains, ...inlineOps.includeDomains])]
            }
          : {}),
        ...(canExclude
          ? {
              excludeDomains: [...new Set([...adapted.excludeDomains, ...inlineOps.excludeDomains])]
            }
          : {})
      };
    }
  }
  if (adapted.language && !meta.supportedFilters.language) {
    const { language: _lang, ...rest } = adapted;
    adapted = rest;
  }
  if (adapted.region && !meta.supportedFilters.region) {
    const { region: _reg, ...rest } = adapted;
    adapted = rest;
  }
  if (adapted.freshness && !meta.supportedFilters.freshness) {
    const { freshness: _fresh, ...rest } = adapted;
    adapted = rest;
  }
  return adapted;
}

function buildCacheKey(input: SearchRequest, allowedProviders?: readonly string[]): string {
  return (
    "search:" +
    createHash("sha256")
      .update(
        JSON.stringify({
          q: input.query.trim().replace(/\s+/g, " "),
          strategy: input.strategy,
          providers: [...input.providers].sort(),
          allowed: allowedProviders ? [...allowedProviders].sort() : null,
          intent: input.intent,
          language: input.language ?? null,
          region: input.region ?? null,
          freshness: input.freshness ?? null,
          includeDomains: [...input.includeDomains].sort(),
          excludeDomains: [...input.excludeDomains].sort(),
          includeContent: input.includeContent,
          strictFilters: input.strictFilters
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

function softFilterPenalty(meta: ProviderMetadata, input: SearchRequest): number {
  return missingSoftFilters(meta, input).length === 0 ? 0 : 1;
}

export class SearchRouter {
  #routes: readonly ProviderRoute[];
  readonly #circuit: CircuitBreaker;
  readonly #cache?: TtlCache;
  #autoMaxProviders: number;
  #parallelMaxProviders: number;
  #searchTimeoutMs: number;
  readonly #autoSoftTimeoutMs: number;
  #qualityRouting: boolean;
  #earlyFallback: boolean;
  #autoRefine: boolean;
  readonly #limit: WorkLimit;
  /** Coalescing-only cache: TTL 0, entries are never stored, only in-flight loads. */
  readonly #flights = new TtlCache(1_000);
  #generation = 0;

  constructor(routes: readonly ProviderRoute[], options: RouterOptions) {
    this.#qualityRouting = options.qualityRouting ?? false;
    this.#earlyFallback = options.earlyFallback ?? false;
    this.#autoRefine = options.autoRefine ?? true;
    this.#routes = routes;
    this.#circuit = options.circuit;
    if (options.cache) this.#cache = options.cache;
    this.#autoMaxProviders = options.autoMaxProviders ?? 2;
    this.#parallelMaxProviders = options.parallelMaxProviders ?? 3;
    this.#searchTimeoutMs = options.searchTimeoutMs ?? 30_000;
    this.#autoSoftTimeoutMs = options.autoSoftTimeoutMs ?? 1_400;
    this.#limit = new WorkLimit(options.searchConcurrency ?? 6);
  }

  /** Live concurrency-limiter stats (useful for diagnostics and tests). */
  get concurrency(): { readonly active: number; readonly queued: number } {
    return { active: this.#limit.active, queued: this.#limit.queued };
  }

  cacheDiagnostics() {
    return { cache: this.#cache?.stats() ?? null, coalesced: this.#flights.stats().coalesced };
  }

  updateRoutes(routes: readonly ProviderRoute[]): void {
    this.#routes = routes;
    this.#generation++;
    this.#cache?.clear();
  }

  updatePolicy(policy: {
    earlyFallback?: boolean;
    qualityRouting?: boolean;
    autoRefine?: boolean;
    autoMaxProviders?: number;
    parallelMaxProviders?: number;
    searchTimeoutMs?: number;
  }): void {
    if (policy.earlyFallback !== undefined) this.#earlyFallback = policy.earlyFallback;
    if (policy.qualityRouting !== undefined) this.#qualityRouting = policy.qualityRouting;
    if (policy.autoRefine !== undefined) this.#autoRefine = policy.autoRefine;
    if (policy.autoMaxProviders !== undefined) this.#autoMaxProviders = policy.autoMaxProviders;
    if (policy.parallelMaxProviders !== undefined) {
      this.#parallelMaxProviders = policy.parallelMaxProviders;
    }
    if (policy.searchTimeoutMs !== undefined) this.#searchTimeoutMs = policy.searchTimeoutMs;
    this.#generation++;
    this.#cache?.clear();
  }

  async search(
    input: SearchRequest,
    options: { requestId: string; signal?: AbortSignal; allowedProviders?: readonly string[] }
  ): Promise<RouterResult> {
    const startedAt = performance.now();
    const key = createHash("sha256")
      .update(JSON.stringify([this.#generation, input, options.allowedProviders]))
      .digest("hex");
    let leader = false;
    try {
      const { value } = await this.#flights.load<RouterResult>(
        key,
        0,
        (signal) => {
          leader = true;
          return this.#runSearch(input, { ...options, signal });
        },
        options.signal
      );
      return leader
        ? value
        : {
            ...value,
            dedupHit: true,
            attempts: [],
            latencyMs: Math.round(performance.now() - startedAt)
          };
    } catch (error) {
      if (options.signal?.aborted)
        return {
          results: [],
          providersUsed: [],
          attempts: [],
          cacheHit: false,
          deduplicatedCount: 0,
          latencyMs: Math.round(performance.now() - startedAt),
          status: "empty"
        };
      if (!leader && error instanceof RouterError) {
        throw new RouterError(error.code, error.message, error.status, {
          ...error.details,
          attempts: [],
          dedupHit: true
        });
      }
      throw error;
    }
  }

  async #runSearch(
    input: SearchRequest,
    options: { requestId: string; signal?: AbortSignal; allowedProviders?: readonly string[] }
  ): Promise<RouterResult> {
    const startedAt = performance.now();
    const generation = this.#generation;
    const useQuality =
      this.#qualityRouting &&
      input.intent === "general" &&
      (input.strategy === "auto" || input.strategy === "parallel");
    const cacheKey = buildCacheKey(input, options.allowedProviders);
    const cached = this.#cache?.get<CachedRouterEntry>(cacheKey);
    if (
      cached &&
      (cached.results.length >= input.maxResults || cached.fetchedMaxResults >= input.maxResults) &&
      cached.results.length >= input.minResults
    ) {
      const { fetchedMaxResults: _ignored, ...rest } = cached;
      return {
        ...rest,
        results: cached.results.slice(0, input.maxResults),
        cacheHit: true,
        latencyMs: Math.round(performance.now() - startedAt),
        // Cached entries keep the run outcome but never the historical attempt
        // records (they may carry credential ids from a previous request).
        attempts: []
      };
    }

    const inlineOps = parseInlineQueryOperators(input.query);
    const {
      routes: candidates,
      fallbackWithoutFreshness,
      skippedByFilters,
      relaxedFilters
    } = this.#selectRoutes(input, options.allowedProviders);
    const timeoutSignal = AbortSignal.timeout(this.#searchTimeoutMs);
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    let expanded = false;
    let qualityRoute: ProviderRoute | undefined;
    const attempts: AttemptRecord[] = [];
    const weightedLists: WeightedResultList[] = [];
    const providersUsed: string[] = [];
    const rankingNow = Date.now();
    const strictFreshness = input.strictFilters ? input.freshness : undefined;
    const countCollected = () => {
      if (strictFreshness && !relaxedFilters.includes("freshness")) {
        return reciprocalRankFusion(weightedLists, {
          freshness: strictFreshness,
          strictFreshness: true,
          now: rankingNow
        }).results.length;
      }
      const seen = new Set<string>();
      for (const list of weightedLists) {
        for (const item of list.items) seen.add(item.normalizedUrl);
      }
      return seen.size;
    };

    /**
     * Execute one route and record its outcome. Used by every strategy
     * (sequential, parallel, hedged batches and fallback cascades) so the circuit
     * breaker, attempt records and result collection stay identical everywhere.
     *
     * Once the caller aborts, or the hedged soft-timeout wins the race, the route
     * is cancelled logically even if the provider ignores its abort signal: a late
     * resolution/rejection must not append attempt records, providers or result
     * lists that no longer belong to the returned response.
     */
    const runRoute = async (
      route: ProviderRoute,
      runOptions: RouteRunOptions = {}
    ): Promise<SearchResult[]> => {
      const providerId = route.metadata.id;
      const hedgeSignal = runOptions.hedgeSignal;
      const isCancelled = () => Boolean(hedgeSignal?.aborted || options.signal?.aborted);
      const t0 = performance.now();
      const startMs = Math.round(t0 - startedAt);
      const phase = runOptions.phase ?? "primary";
      let calls = 0;
      const pushAttempt = (record: AttemptRecord) => {
        const timed = { ...record, phase, startMs, calls };
        attempts.push(runOptions.refinement ? markRefinement(timed) : timed);
      };
      const cancelled = () =>
        pushAttempt({
          provider: providerId,
          status: "skipped",
          latencyMs: Math.round(performance.now() - t0),
          resultCount: 0,
          errorCode: "timeout",
          cancelReason: signal.aborted
            ? "aborted"
            : runOptions.overrideInput
              ? "followUpDeadline"
              : "enoughResults",
          errorMessage: signal.aborted
            ? "Search aborted"
            : runOptions.overrideInput
              ? "Follow-up budget expired"
              : "Aborted by hedged soft-timeout"
        });

      if (!this.#circuit.allow(providerId)) {
        pushAttempt({
          provider: providerId,
          status: "skipped",
          latencyMs: 0,
          resultCount: 0,
          errorCode: "upstream_unavailable",
          errorMessage: "Circuit breaker open"
        });
        return [];
      }

      const overrideInput = runOptions.overrideInput ?? input;
      hedgeSignal?.addEventListener("abort", cancelled, { once: true });
      let execStarted = false;
      const routeDeadline = AbortSignal.timeout(route.timeoutMs);
      try {
        const execSignals = [signal, routeDeadline];
        if (hedgeSignal) execSignals.push(hedgeSignal);
        const execSignal = AbortSignal.any(execSignals);
        const routeOps =
          overrideInput === input ? inlineOps : parseInlineQueryOperators(overrideInput.query);
        const routeInput = adaptInputForRoute(overrideInput, route.metadata, routeOps);
        // Only the real upstream call is bounded: everything else (ranking,
        // filtering, cache writes) stays outside the limiter.
        const {
          output,
          credentialId,
          ignoredFilters: routeIgnored
        } = await this.#limit.run(execSignal, () => {
          execStarted = true;
          if (!route.tracksCalls) calls++;
          return route.execute(routeInput, {
            requestId: options.requestId,
            onCall: () => {
              calls++;
            },
            signal: execSignal
          });
        });
        if (isCancelled()) {
          return [];
        }
        const normalized = filterByDomains(
          filterNegativeTerms(
            normalizeProviderResults(providerId, output.items, {
              includeContent: overrideInput.includeContent
            }),
            routeOps.negativeTerms
          ),
          [...overrideInput.includeDomains, ...routeOps.includeDomains],
          [...overrideInput.excludeDomains, ...routeOps.excludeDomains]
        );
        const latencyMs = Math.round(performance.now() - t0);
        if (!runOptions.skipCircuit) this.#circuit.recordSuccess(providerId);
        pushAttempt({
          provider: providerId,
          ...(credentialId ? { credentialId } : {}),
          status: normalized.length > 0 ? "success" : "empty",
          latencyMs,
          resultCount: normalized.length
        });
        if (normalized.length > 0) {
          providersUsed.push(providerId);
          weightedLists.push({ items: normalized, weight: route.weight });
          if (routeIgnored) {
            for (const f of routeIgnored) {
              if (!relaxedFilters.includes(f)) relaxedFilters.push(f);
            }
          }
        }
        return normalized;
      } catch (error) {
        if (isCancelled()) {
          return [];
        }
        const latencyMs = Math.round(performance.now() - t0);
        if (!execStarted) {
          // Rejected by the concurrency limiter before any upstream call ran.
          // Queue pressure must never poison the circuit breaker: `circuit.allow`
          // already flipped open -> half_open, and it stays half_open (a free
          // probe slot) because we record nothing here.
          const busy = error instanceof BusyError;
          pushAttempt({
            provider: providerId,
            status: busy ? "skipped" : "timeout",
            latencyMs,
            resultCount: 0,
            errorCode: busy ? "unknown" : "timeout",
            errorMessage: busy
              ? "Skipped: search concurrency limit reached"
              : "Aborted while waiting for a concurrency slot"
          });
          return [];
        }
        if (error instanceof AnonymousCooldownError) {
          pushAttempt({
            provider: providerId,
            status: "skipped",
            latencyMs,
            resultCount: 0,
            errorCode: "rate_limited",
            errorMessage: error.message
          });
          return [];
        }
        const failure = error instanceof ProviderError ? error.failure : undefined;
        const isTimeout =
          routeDeadline.aborted ||
          timeoutSignal.aborted ||
          failure?.code === "timeout" ||
          (error instanceof Error &&
            (error.name === "TimeoutError" || error.name === "AbortError"));
        if (!runOptions.skipCircuit) this.#recordRouteFailure(route, failure, isTimeout);
        pushAttempt({
          provider: providerId,
          status: isTimeout ? "timeout" : "failure",
          latencyMs,
          resultCount: 0,
          errorCode: isTimeout ? "timeout" : (failure?.code ?? "unknown"),
          errorMessage: failure?.message ?? (error instanceof Error ? error.message : "Failed")
        });
        return [];
      } finally {
        hedgeSignal?.removeEventListener("abort", cancelled);
      }
    };

    if (input.strategy === "parallel") {
      const batch = candidates.slice(0, this.#parallelMaxProviders);
      await Promise.all(batch.map((route) => runRoute(route)));
      if (countCollected() < input.minResults && candidates.length > this.#parallelMaxProviders) {
        for (const route of candidates.slice(this.#parallelMaxProviders)) {
          if (options.signal?.aborted || timeoutSignal.aborted) break;
          const list = await runRoute(route, { phase: "fallback" });
          if (list.length > 0 && countCollected() >= input.minResults) break;
        }
      }
    } else if (input.strategy === "auto" && candidates.length > 1) {
      const weakEvidence = () =>
        useQuality &&
        needsMoreEvidence(
          input.query,
          weightedLists.flatMap((list) => list.items)
        );
      const limit = this.#autoMaxProviders;
      expanded = await runAutoBatch({
        routes: candidates,
        limit,
        softMs: this.#autoSoftTimeoutMs,
        signal,
        canExpand: () =>
          this.#earlyFallback &&
          countCollected() === 0 &&
          this.#limit.active < this.#limit.maxActive,
        satisfied: () => countCollected() >= input.minResults && !weakEvidence(),
        run: runRoute
      });

      // Once the numeric minimum is met, spend at most one additional route on weak evidence.
      for (const route of candidates.slice(limit + Number(expanded))) {
        if (signal.aborted) break;
        const extra = countCollected() >= input.minResults;
        if (extra) {
          if (weakEvidence()) qualityRoute = route;
          break;
        }
        await runRoute(route, { phase: "fallback" });
      }
    } else {
      const limit = input.strategy === "single" ? 1 : candidates.length;
      for (const route of candidates.slice(0, limit)) {
        if (signal.aborted) break;
        const list = await runRoute(route, { phase: attempts.length ? "fallback" : "primary" });
        if ((strictFreshness ? countCollected() : list.length) >= input.minResults) break;
      }
    }

    const isAllFailed = () =>
      attempts.length > 0 &&
      attempts.every(
        (a) => a.status === "failure" || a.status === "timeout" || a.status === "skipped"
      );

    let allFailed = isAllFailed();

    if (
      allFailed &&
      !input.strictFilters &&
      input.strategy !== "single" &&
      fallbackWithoutFreshness.length > 0
    ) {
      const batchSize =
        input.strategy === "parallel" ? this.#parallelMaxProviders : this.#autoMaxProviders;
      const primaryFallback = fallbackWithoutFreshness.slice(0, batchSize);
      await Promise.all(primaryFallback.map((route) => runRoute(route, { phase: "relaxed" })));
      if (countCollected() < input.minResults && fallbackWithoutFreshness.length > batchSize) {
        for (const route of fallbackWithoutFreshness.slice(batchSize)) {
          if (options.signal?.aborted || timeoutSignal.aborted) break;
          const list = await runRoute(route, { phase: "relaxed" });
          if (list.length > 0) {
            if (countCollected() >= input.minResults) break;
          }
        }
      }
      allFailed = isAllFailed();
      if (!allFailed) {
        if (input.freshness && !relaxedFilters.includes("freshness")) {
          relaxedFilters.push("freshness");
        }
        if (
          input.intent === "news" &&
          !relaxedFilters.includes("intent:news") &&
          fallbackWithoutFreshness.some(
            (r) =>
              providersUsed.includes(r.metadata.id) && !supportsIntent(r.metadata, input, false)
          )
        ) {
          relaxedFilters.push("intent:news");
        }
      }
    }

    if (!allFailed)
      await refineSearch({
        input,
        signal,
        enabled: this.#autoRefine,
        spent: Number(expanded),
        ...(qualityRoute ? { qualityRoute } : {}),
        relax: inlineOps.hasBooleanOrQuotes,
        routes: candidates,
        attempts,
        hits: () => weightedLists.flatMap((list) => list.items),
        run: runRoute
      });
    allFailed = isAllFailed();

    if (allFailed) {
      throw new RouterError("all_providers_failed", "All eligible search providers failed", 503, {
        attempts,
        ...(skippedByFilters.length > 0 ? { skippedByFilters } : {}),
        hint: "All attempted search providers failed. Inspect attempts, relax filters, or use fetch_url/fetch_many on known authoritative pages."
      });
    }

    const ignoredSet = new Set(relaxedFilters);
    if (providersUsed.length > 0) {
      const usedRoutes = [...candidates, ...fallbackWithoutFreshness].filter((r) =>
        providersUsed.includes(r.metadata.id)
      );
      if (input.language && !usedRoutes.some((r) => r.metadata.supportedFilters.language)) {
        ignoredSet.add("language");
      }
      if (input.region && !usedRoutes.some((r) => r.metadata.supportedFilters.region)) {
        ignoredSet.add("region");
      }
    }
    const ignoredFilters = [...ignoredSet];

    const effectiveIncludeCount = input.includeDomains.length + inlineOps.includeDomains.length;
    const applyFreshness = Boolean(input.freshness && !ignoredSet.has("freshness"));
    const { results, deduplicatedCount, unverifiedFreshnessCount } = reciprocalRankFusion(
      weightedLists,
      {
        now: rankingNow,
        ...(applyFreshness && input.freshness ? { freshness: input.freshness } : {}),
        ...(applyFreshness && input.strictFilters ? { strictFreshness: true } : {}),
        ...(effectiveIncludeCount === 1 ? {} : { maxPerDomain: 2 })
      }
    );
    const classified = results.map((result) => ({
      ...result,
      sourceKind: classifySource(input.query, result)
    }));
    const ordered = useQuality
      ? rerank(input.query, classified, { sourceQuality: true })
      : classified;
    const finalResults = ordered.slice(0, input.maxResults);
    const latencyMs = Math.round(performance.now() - startedAt);
    const status: SearchResponse["status"] =
      finalResults.length === 0
        ? "empty"
        : attempts.some((a) => a.status === "failure" || a.status === "timeout")
          ? "partial"
          : "success";
    const outcome: RouterResult = {
      results: finalResults,
      providersUsed: [...new Set(providersUsed)],
      deduplicatedCount,
      cacheHit: false,
      latencyMs,
      ...(ignoredFilters.length > 0 ? { ignoredFilters } : {}),
      ...(unverifiedFreshnessCount !== undefined ? { unverifiedFreshnessCount } : {}),
      status,
      attempts
    };

    if (
      generation === this.#generation &&
      !options.signal?.aborted &&
      results.length > 0 &&
      status !== "empty"
    ) {
      this.#cache?.set<CachedRouterEntry>(
        cacheKey,
        {
          ...outcome,
          results: ordered,
          fetchedMaxResults: input.maxResults,
          // Never persist attempt history (credential ids) in the shared cache.
          attempts: []
        },
        input.intent === "news" || input.freshness ? 90 : 300
      );
    }
    return outcome;
  }

  #selectRoutes(
    input: SearchRequest,
    allowedProviders?: readonly string[]
  ): {
    routes: ProviderRoute[];
    fallbackWithoutFreshness: ProviderRoute[];
    skippedByFilters: Array<{ provider: string; missing: string[] }>;
    relaxedFilters: string[];
  } {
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
      throw new RouterError(
        "no_enabled_providers",
        "No enabled providers match this request",
        400,
        {
          hint: "No enabled providers matched. Check get_provider_status or enable providers."
        }
      );
    }

    if (input.strategy === "single" && input.providers.length !== 1) {
      throw new RouterError(
        "invalid_strategy",
        "strategy=single requires exactly one provider",
        400
      );
    }

    const strict = input.strategy === "single" || input.strictFilters;
    const relaxedFilters: string[] = [];
    let intentMatched = pool.filter((r) => supportsIntent(r.metadata, input, strict));
    if (intentMatched.length === 0 && !strict && input.intent === "news") {
      const generalFallback = pool.filter((r) => r.metadata.capabilities.includes("web_search"));
      if (generalFallback.length > 0) {
        intentMatched = generalFallback;
        relaxedFilters.push("intent:news");
      }
    }
    if (intentMatched.length === 0) {
      throw new RouterError(
        "unsupported_intent",
        `No enabled provider supports intent=${input.intent}`,
        400,
        {
          hint: "Check get_capabilities or retry with intent=general."
        }
      );
    }

    const skippedByFilters: Array<{ provider: string; missing: string[] }> = [];
    for (const r of pool) {
      if (!intentMatched.includes(r)) {
        skippedByFilters.push({
          provider: r.metadata.id,
          missing: [`intent:${input.intent}`, ...missingHardFilters(r.metadata, input)]
        });
      }
    }
    const freshnessOnlyRoutes: ProviderRoute[] = [];
    let filterMatched = intentMatched.filter((r) => {
      const hardMissing = missingHardFilters(r.metadata, input);
      if (hardMissing.length > 0) {
        skippedByFilters.push({ provider: r.metadata.id, missing: hardMissing });
        if (hardMissing.length === 1 && hardMissing[0] === "freshness") {
          freshnessOnlyRoutes.push(r);
        }
        return false;
      }
      if (strict && missingSoftFilters(r.metadata, input).length > 0) {
        skippedByFilters.push({
          provider: r.metadata.id,
          missing: missingSoftFilters(r.metadata, input)
        });
        return false;
      }
      return true;
    });

    const sortRoutes = (list: readonly ProviderRoute[]) =>
      [...list].sort(
        (a, b) =>
          intentAffinityScore(a.metadata, input) - intentAffinityScore(b.metadata, input) ||
          softFilterPenalty(a.metadata, input) - softFilterPenalty(b.metadata, input) ||
          a.priority - b.priority ||
          b.weight - a.weight
      );

    let fallbackWithoutFreshness: ProviderRoute[] = [];
    if (filterMatched.length === 0) {
      if (!strict && freshnessOnlyRoutes.length > 0) {
        filterMatched = freshnessOnlyRoutes;
        relaxedFilters.push("freshness");
      } else {
        throw new RouterError(
          "unsupported_filters",
          "No enabled provider supports all requested filters",
          400,
          {
            skippedByFilters,
            hint: "Relax filters (e.g., freshness/includeDomains) or omit strictFilters so compatible providers can run."
          }
        );
      }
    } else if (!strict) {
      const intentRelaxedPool =
        input.intent === "news"
          ? pool.filter(
              (r) =>
                !intentMatched.includes(r) &&
                r.metadata.capabilities.includes("web_search") &&
                missingHardFilters(r.metadata, { ...input, freshness: undefined }).length === 0
            )
          : [];
      const combinedFallback = [...freshnessOnlyRoutes, ...intentRelaxedPool];
      if (combinedFallback.length > 0) {
        fallbackWithoutFreshness = sortRoutes(combinedFallback);
      }
    }

    return {
      routes: sortRoutes(filterMatched),
      fallbackWithoutFreshness,
      skippedByFilters,
      relaxedFilters
    };
  }

  #recordRouteFailure(
    route: ProviderRoute,
    failure: ProviderError["failure"] | undefined,
    isTimeout: boolean
  ): void {
    const id = route.metadata.id;
    if (!failure || failure.code === "upstream_unavailable" || isTimeout) {
      this.#circuit.recordFailure(id);
      return;
    }
    if (route.metadata.credentialMode === "optional") {
      if (failure.code === "quota_exhausted") {
        this.#circuit.trip(id, 5 * 60_000);
      } else if (failure.code === "rate_limited") {
        this.#circuit.recordFailure(id);
      }
    }
  }
}
