import { createHash } from "node:crypto";
import {
  filterByDomains,
  filterNegativeTerms,
  normalizeProviderResults,
  parseInlineQueryOperators,
  relaxBooleanQuery,
  type InlineQueryOperators
} from "../core/normalizer.js";
import { reciprocalRankFusion, type WeightedResultList } from "../core/ranking.js";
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
  readonly autoSoftTimeoutMs?: number;
}

export interface RouterResult {
  readonly results: readonly SearchResult[];
  readonly providersUsed: readonly string[];
  readonly deduplicatedCount: number;
  readonly cacheHit: boolean;
  readonly latencyMs: number;
  readonly ignoredFilters?: readonly string[];
  readonly unverifiedFreshnessCount?: number;
  readonly attempts: readonly AttemptRecord[];
}

interface CachedRouterEntry extends RouterResult {
  readonly fetchedMaxResults: number;
}

export interface RouterErrorDetails {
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

  constructor(routes: readonly ProviderRoute[], options: RouterOptions) {
    this.#routes = routes;
    this.#circuit = options.circuit;
    if (options.cache) this.#cache = options.cache;
    this.#autoMaxProviders = options.autoMaxProviders ?? 2;
    this.#parallelMaxProviders = options.parallelMaxProviders ?? 3;
    this.#searchTimeoutMs = options.searchTimeoutMs ?? 30_000;
    this.#autoSoftTimeoutMs = options.autoSoftTimeoutMs ?? 1_400;
  }

  updateRoutes(routes: readonly ProviderRoute[]): void {
    this.#routes = routes;
    this.#cache?.clear();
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
    this.#cache?.clear();
  }

  async search(
    input: SearchRequest,
    options: { requestId: string; signal?: AbortSignal; allowedProviders?: readonly string[] }
  ): Promise<RouterResult> {
    const startedAt = performance.now();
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
        latencyMs: Math.round(performance.now() - startedAt)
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

    const runOne = async (
      route: ProviderRoute,
      overrideInput: SearchRequest = input
    ): Promise<SearchResult[]> => {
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
        const routeOps =
          overrideInput === input ? inlineOps : parseInlineQueryOperators(overrideInput.query);
        const routeInput = adaptInputForRoute(overrideInput, route.metadata, routeOps);
        const {
          output,
          credentialId,
          ignoredFilters: routeIgnored
        } = await route.execute(routeInput, {
          requestId: options.requestId,
          signal: execSignal
        });
        const normalized = filterByDomains(
          filterNegativeTerms(
            normalizeProviderResults(route.metadata.id, output.items, {
              includeContent: overrideInput.includeContent
            }),
            routeOps.negativeTerms
          ),
          [...overrideInput.includeDomains, ...routeOps.includeDomains],
          [...overrideInput.excludeDomains, ...routeOps.excludeDomains]
        );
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
          if (routeIgnored) {
            for (const f of routeIgnored) {
              if (!relaxedFilters.includes(f)) relaxedFilters.push(f);
            }
          }
        }
        return normalized;
      } catch (error) {
        if (options.signal?.aborted) {
          return [];
        }
        const latencyMs = Math.round(performance.now() - t0);
        const failure = error instanceof ProviderError ? error.failure : undefined;
        const isTimeout =
          failure?.code === "timeout" ||
          (error instanceof Error &&
            (error.name === "TimeoutError" || error.name === "AbortError"));
        this.#recordRouteFailure(route, failure, isTimeout);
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
      const lists = await Promise.all(
        batch.map(async (route) => ({
          weight: route.weight,
          items: await runOne(route)
        }))
      );
      for (const l of lists) if (l.items.length > 0) weightedLists.push(l);
      if (countCollected() < input.minResults && candidates.length > this.#parallelMaxProviders) {
        for (const route of candidates.slice(this.#parallelMaxProviders)) {
          if (options.signal?.aborted || timeoutSignal.aborted) break;
          const list = await runOne(route);
          if (list.length > 0) {
            weightedLists.push({ items: list, weight: route.weight });
            if (countCollected() >= input.minResults) break;
          }
        }
      }
    } else if (input.strategy === "auto" && candidates.length > 1) {
      const batch = candidates.slice(0, this.#autoMaxProviders);
      const hedgeController = new AbortController();
      const settled = new Set<string>();
      const runHedged = async (route: ProviderRoute): Promise<SearchResult[]> => {
        if (!this.#circuit.allow(route.metadata.id)) {
          settled.add(route.metadata.id);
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
          const routeInput = adaptInputForRoute(input, route.metadata, inlineOps);
          const {
            output,
            credentialId,
            ignoredFilters: routeIgnored
          } = await route.execute(routeInput, {
            requestId: options.requestId,
            signal: execSignal
          });
          const normalized = filterByDomains(
            filterNegativeTerms(
              normalizeProviderResults(route.metadata.id, output.items, {
                includeContent: input.includeContent
              }),
              inlineOps.negativeTerms
            ),
            [...input.includeDomains, ...inlineOps.includeDomains],
            [...input.excludeDomains, ...inlineOps.excludeDomains]
          );
          const latencyMs = Math.round(performance.now() - t0);
          settled.add(route.metadata.id);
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
            weightedLists.push({ items: normalized, weight: route.weight });
            if (routeIgnored) {
              for (const f of routeIgnored) {
                if (!relaxedFilters.includes(f)) relaxedFilters.push(f);
              }
            }
          }
          return normalized;
        } catch (error) {
          if (hedgeController.signal.aborted || options.signal?.aborted) {
            settled.add(route.metadata.id);
            return [];
          }
          settled.add(route.metadata.id);
          const latencyMs = Math.round(performance.now() - t0);
          const failure = error instanceof ProviderError ? error.failure : undefined;
          const isTimeout =
            failure?.code === "timeout" ||
            (error instanceof Error &&
              (error.name === "TimeoutError" || error.name === "AbortError"));
          this.#recordRouteFailure(route, failure, isTimeout);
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
      if (race === "soft_timeout" && countCollected() >= input.minResults) {
        hedgeController.abort();
        for (const route of batch) {
          if (!settled.has(route.metadata.id)) {
            settled.add(route.metadata.id);
            attempts.push({
              provider: route.metadata.id,
              status: "skipped",
              latencyMs: Math.round(performance.now() - startedAt),
              resultCount: 0,
              errorCode: "timeout",
              errorMessage: "Aborted by hedged soft-timeout"
            });
          }
        }
      } else {
        await allDone;
      }

      // If primary hedged batch yielded fewer than minResults, cascade to remaining fallback routes
      if (countCollected() < input.minResults && candidates.length > this.#autoMaxProviders) {
        for (const route of candidates.slice(this.#autoMaxProviders)) {
          if (options.signal?.aborted || timeoutSignal.aborted) break;
          const list = await runOne(route);
          if (list.length > 0) {
            weightedLists.push({ items: list, weight: route.weight });
            if (countCollected() >= input.minResults) break;
          }
        }
      }
    } else {
      const limit = input.strategy === "single" ? 1 : candidates.length;
      for (const route of candidates.slice(0, limit)) {
        if (signal.aborted) break;
        const list = await runOne(route);
        if (list.length > 0) {
          weightedLists.push({ items: list, weight: route.weight });
          if ((strictFreshness ? countCollected() : list.length) >= input.minResults) break;
        }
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
      const lists = await Promise.all(
        primaryFallback.map(async (route) => ({
          weight: route.weight,
          items: await runOne(route)
        }))
      );
      for (const l of lists) if (l.items.length > 0) weightedLists.push(l);
      if (countCollected() < input.minResults && fallbackWithoutFreshness.length > batchSize) {
        for (const route of fallbackWithoutFreshness.slice(batchSize)) {
          if (options.signal?.aborted || timeoutSignal.aborted) break;
          const list = await runOne(route);
          if (list.length > 0) {
            weightedLists.push({ items: list, weight: route.weight });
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

    if (weightedLists.length === 0 && !allFailed && inlineOps.hasBooleanOrQuotes) {
      const relaxed = relaxBooleanQuery(input.query);
      if (relaxed && relaxed !== input.query && candidates[0]) {
        const relaxedInput = { ...input, query: relaxed };
        const relaxedList = await runOne(candidates[0], relaxedInput);
        if (relaxedList.length > 0) {
          weightedLists.push({ items: relaxedList, weight: candidates[0].weight });
        }
      }
    }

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
    const finalResults = results.slice(0, input.maxResults);
    const latencyMs = Math.round(performance.now() - startedAt);
    const outcome: RouterResult = {
      results: finalResults,
      providersUsed: [...new Set(providersUsed)],
      deduplicatedCount,
      cacheHit: false,
      latencyMs,
      ...(ignoredFilters.length > 0 ? { ignoredFilters } : {}),
      ...(unverifiedFreshnessCount !== undefined ? { unverifiedFreshnessCount } : {}),
      attempts
    };

    if (results.length > 0) {
      const status: SearchResponse["status"] =
        results.length === 0
          ? "empty"
          : attempts.some((a) => a.status === "failure" || a.status === "timeout")
            ? "partial"
            : "success";
      if (status !== "empty") {
        this.#cache?.set<CachedRouterEntry>(
          cacheKey,
          { ...outcome, results, fetchedMaxResults: input.maxResults },
          180
        );
      }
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
