import { createHash } from "node:crypto";

import {
  ProviderError,
  type ProviderFailure,
  type ProviderMetadata,
  type ProviderSearchInput,
  type ProviderSearchResponse,
  type SearchRequest
} from "@searchhub/provider-contract";
import { normalizeProviderResponse } from "@searchhub/normalizer";
import { reciprocalRankFusion, type RankedSearchResult } from "@searchhub/ranking";

export interface ProviderRoute {
  readonly metadata: ProviderMetadata;
  readonly enabled: boolean;
  readonly priority: number;
  readonly weight: number;
  execute(
    input: ProviderSearchInput,
    options: { requestId: string; signal: AbortSignal }
  ): Promise<ProviderSearchResponse>;
}

export interface CircuitState {
  readonly state: "closed" | "open" | "half_open";
  readonly consecutiveFailures: number;
  readonly openedAt?: number;
}

export interface CircuitCoordinator {
  allow(providerId: string, now: number): Promise<boolean>;
  success(providerId: string, now: number): Promise<void>;
  failure(providerId: string, now: number): Promise<void>;
}

export interface SearchCache {
  get(key: string): Promise<RouterSearchResult | undefined>;
  set(key: string, value: RouterSearchResult, ttlSeconds: number): Promise<void>;
}

export interface RouterOptions {
  readonly routes: readonly ProviderRoute[];
  readonly circuit?: CircuitCoordinator;
  readonly cache?: SearchCache;
  readonly autoMaxProviders?: number;
  readonly parallelMaxProviders?: number;
  readonly providerMaxAttempts?: number;
  readonly searchTimeoutMs?: number;
  readonly emptyResultTtlSeconds?: number;
}

export interface RouterSearchOptions {
  readonly requestId: string;
  readonly signal?: AbortSignal;
  readonly allowedProviders?: readonly string[];
  readonly credentialAccessMode?: string;
}

export interface AttemptRecord {
  readonly provider: string;
  readonly credentialId?: string;
  readonly status: "success" | "empty" | "failure" | "timeout" | "skipped";
  readonly latencyMs: number;
  readonly resultCount: number;
  readonly validUrlCount: number;
  readonly rawResultCount: number;
  readonly error?: ProviderFailure;
  readonly fallbackReason?: string;
}

export interface RouterSearchResult {
  readonly results: readonly RankedSearchResult[];
  readonly attempts: readonly AttemptRecord[];
  readonly providersUsed: readonly string[];
  readonly deduplicatedCount: number;
  readonly cacheHit: boolean;
  readonly latencyMs: number;
}

export class RouterError extends Error {
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>>;
  constructor(code: string, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = "RouterError";
    this.code = code;
    this.details = details;
  }
}

function supportsIntent(metadata: ProviderMetadata, input: SearchRequest): boolean {
  if (input.intent === "news") return metadata.capabilities.includes("news_search");
  if (input.intent === "academic") return metadata.capabilities.includes("academic_search");
  return metadata.capabilities.includes("web_search") || metadata.capabilities.includes("research");
}

function unsupportedFilters(metadata: ProviderMetadata, input: SearchRequest): string[] {
  const missing: string[] = [];
  if (input.language && !metadata.supportedFilters.language) missing.push("language");
  if (input.region && !metadata.supportedFilters.region) missing.push("region");
  if (input.freshness && !metadata.supportedFilters.freshness) missing.push("freshness");
  if (input.includeDomains.length && !metadata.supportedFilters.includeDomains)
    missing.push("includeDomains");
  if (input.excludeDomains.length && !metadata.supportedFilters.excludeDomains)
    missing.push("excludeDomains");
  return missing;
}

function cacheIdentity(input: SearchRequest, mode: string): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        query: input.query.trim().toLowerCase(),
        providers: [...input.providers].sort(),
        strategy: input.strategy,
        intent: input.intent,
        language: input.language,
        region: input.region,
        freshness: input.freshness,
        includeDomains: [...input.includeDomains].sort(),
        excludeDomains: [...input.excludeDomains].sort(),
        maxResults: input.maxResults,
        minResults: input.minResults,
        mode
      })
    )
    .digest("hex");
}

function providerInput(input: SearchRequest, maxResults: number): ProviderSearchInput {
  return {
    query: input.query,
    intent: input.intent,
    ...(input.language ? { language: input.language } : {}),
    ...(input.region ? { region: input.region } : {}),
    ...(input.freshness ? { freshness: input.freshness } : {}),
    maxResults,
    includeDomains: input.includeDomains,
    excludeDomains: input.excludeDomains
  };
}

function errorToFailure(error: unknown): ProviderFailure {
  if (error instanceof ProviderError) return error.toFailure();
  if (error instanceof DOMException && error.name === "AbortError") {
    return {
      code: "aborted",
      message: "Request was cancelled",
      retryable: false,
      affectsCredential: false
    };
  }
  return {
    code: "unknown",
    message: error instanceof Error ? error.message : "Unknown provider failure",
    retryable: false,
    affectsCredential: false
  };
}

export class SearchRouter {
  readonly #options: RouterOptions;
  #routes: readonly ProviderRoute[];
  constructor(options: RouterOptions) {
    if (options.routes.length === 0) throw new Error("At least one provider route is required");
    this.#options = options;
    this.#routes = options.routes;
  }

  updateRoutes(routes: readonly ProviderRoute[]): void {
    if (routes.length === 0) throw new Error("At least one provider route is required");
    this.#routes = routes;
  }

  updatePolicy(policy: {
    autoMaxProviders?: number;
    parallelMaxProviders?: number;
    searchTimeoutMs?: number;
    providerMaxAttempts?: number;
  }): void {
    const mutable = this.#options as {
      autoMaxProviders?: number;
      parallelMaxProviders?: number;
      searchTimeoutMs?: number;
      providerMaxAttempts?: number;
    };
    if (policy.autoMaxProviders !== undefined) mutable.autoMaxProviders = policy.autoMaxProviders;
    if (policy.parallelMaxProviders !== undefined)
      mutable.parallelMaxProviders = policy.parallelMaxProviders;
    if (policy.searchTimeoutMs !== undefined) mutable.searchTimeoutMs = policy.searchTimeoutMs;
    if (policy.providerMaxAttempts !== undefined)
      mutable.providerMaxAttempts = policy.providerMaxAttempts;
  }

  async search(input: SearchRequest, runtime: RouterSearchOptions): Promise<RouterSearchResult> {
    const startedAt = performance.now();
    const mode = runtime.credentialAccessMode ?? "default";
    const identity = cacheIdentity(input, mode);
    if (this.#options.cache && input.cache === "default") {
      const cached = await this.#options.cache.get(identity);
      if (cached)
        return { ...cached, cacheHit: true, latencyMs: Math.round(performance.now() - startedAt) };
    }

    const routed = await this.#selectRoutes(input, runtime, startedAt);
    const parentSignal = runtime.signal ?? new AbortController().signal;
    const timeoutSignal = AbortSignal.timeout(this.#options.searchTimeoutMs ?? 30_000);
    const signal = AbortSignal.any([parentSignal, timeoutSignal]);
    let outcome: {
      results: readonly RankedSearchResult[];
      attempts: AttemptRecord[];
      providersUsed: string[];
    };
    try {
      outcome =
        input.strategy === "parallel"
          ? await this.#parallel(routed, input, runtime.requestId, signal)
          : await this.#fallbackOrSingle(routed, input, runtime.requestId, signal);
    } catch (error) {
      if (timeoutSignal.aborted)
        throw new RouterError("search_timeout", "Overall search timeout exceeded");
      if (parentSignal.aborted)
        throw new RouterError("request_cancelled", "Search request was cancelled");
      throw error;
    }

    if (outcome.results.length === 0) {
      const successfulEmpty = outcome.attempts.some((attempt) => attempt.status === "empty");
      if (!successfulEmpty) {
        throw new RouterError("all_providers_failed", "All search providers failed", {
          attempts: outcome.attempts
        });
      }
    }

    const deduplicatedCount =
      outcome.attempts.reduce((sum, attempt) => sum + attempt.validUrlCount, 0) -
      outcome.results.length;
    const finalResults = outcome.results.slice(0, input.maxResults);
    const result: RouterSearchResult = {
      results: finalResults,
      attempts: outcome.attempts,
      providersUsed: outcome.providersUsed,
      deduplicatedCount: Math.max(0, deduplicatedCount),
      cacheHit: false,
      latencyMs: Math.round(performance.now() - startedAt)
    };
    if (this.#options.cache && input.cache !== "bypass") {
      const ttl = finalResults.length === 0 ? (this.#options.emptyResultTtlSeconds ?? 30) : 300;
      await this.#options.cache.set(identity, result, ttl);
    }
    return result;
  }

  async #selectRoutes(
    input: SearchRequest,
    runtime: RouterSearchOptions,
    now: number
  ): Promise<readonly ProviderRoute[]> {
    const allowed = new Set(
      runtime.allowedProviders ?? this.#routes.map((route) => route.metadata.id)
    );
    const requested = new Set(input.providers);
    const candidates = this.#routes.filter(
      (route) =>
        route.enabled &&
        allowed.has(route.metadata.id) &&
        (requested.size === 0 || requested.has(route.metadata.id))
    );
    if (requested.size > 0) {
      const unavailable = [...requested].filter(
        (id) => !candidates.some((candidate) => candidate.metadata.id === id)
      );
      if (unavailable.length > 0)
        throw new RouterError(
          "provider_unavailable",
          "Requested providers are disabled or not authorized",
          { providers: unavailable }
        );
    }
    const intentMatches = candidates.filter((route) => supportsIntent(route.metadata, input));
    const compatible = intentMatches.filter(
      (route) => unsupportedFilters(route.metadata, input).length === 0
    );
    if (compatible.length === 0) {
      throw new RouterError(
        "unsupported_filters",
        "No candidate provider supports every requested filter",
        {
          candidates: intentMatches.map((route) => route.metadata.id),
          language: input.language,
          region: input.region,
          freshness: input.freshness,
          includeDomains: input.includeDomains,
          excludeDomains: input.excludeDomains
        }
      );
    }
    const sorted = [...compatible].sort(
      (left, right) => left.priority - right.priority || right.weight - left.weight
    );
    const circuitAllowed: ProviderRoute[] = [];
    for (const route of sorted) {
      if (!this.#options.circuit || (await this.#options.circuit.allow(route.metadata.id, now)))
        circuitAllowed.push(route);
    }
    if (circuitAllowed.length === 0)
      throw new RouterError("circuit_open", "All compatible provider circuits are open");
    if (input.strategy === "auto")
      return circuitAllowed.slice(0, this.#options.autoMaxProviders ?? 2);
    if (input.strategy === "parallel")
      return circuitAllowed.slice(0, this.#options.parallelMaxProviders ?? 2);
    if (input.strategy === "single")
      return circuitAllowed.filter((route) => requested.has(route.metadata.id));
    return circuitAllowed;
  }

  async #execute(
    route: ProviderRoute,
    input: SearchRequest,
    requestId: string,
    signal: AbortSignal
  ): Promise<{
    attempt: AttemptRecord;
    batch: ReturnType<typeof normalizeProviderResponse> | undefined;
  }> {
    const started = performance.now();
    const maxAttempts = Math.max(1, Math.min(this.#options.providerMaxAttempts ?? 1, 3));
    let lastFailure: ProviderFailure | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const response = await route.execute(
          providerInput(input, Math.min(input.maxResults, route.metadata.maxResults)),
          { requestId, signal }
        );
        const batch = normalizeProviderResponse(route.metadata.id, response);
        await this.#options.circuit?.success(route.metadata.id, Date.now());
        const status = batch.results.length === 0 ? "empty" : "success";
        const attemptRecord: AttemptRecord = {
          provider: route.metadata.id,
          ...(response.credentialId ? { credentialId: response.credentialId } : {}),
          status,
          latencyMs: Math.round(performance.now() - started),
          resultCount: batch.results.length,
          validUrlCount: batch.results.length,
          rawResultCount: batch.rawResultCount,
          ...(status === "empty" ? { fallbackReason: "empty_results" } : {})
        };
        return { attempt: attemptRecord, batch };
      } catch (error) {
        const failure = errorToFailure(error);
        lastFailure = failure;
        if (!failure.retryable || attempt === maxAttempts || signal.aborted) break;
      }
    }
    await this.#options.circuit?.failure(route.metadata.id, Date.now());
    const status =
      lastFailure?.code === "timeout" || lastFailure?.code === "aborted" ? "timeout" : "failure";
    return {
      attempt: {
        provider: route.metadata.id,
        status,
        latencyMs: Math.round(performance.now() - started),
        resultCount: 0,
        validUrlCount: 0,
        rawResultCount: 0,
        ...(lastFailure ? { error: lastFailure } : {}),
        fallbackReason: lastFailure?.code ?? "provider_failure"
      },
      batch: undefined
    };
  }

  async #fallbackOrSingle(
    routes: readonly ProviderRoute[],
    input: SearchRequest,
    requestId: string,
    signal: AbortSignal
  ) {
    const attempts: AttemptRecord[] = [];
    let selectedBatch: ReturnType<typeof normalizeProviderResponse> | undefined;
    const providersUsed: string[] = [];
    let firstWinner: ProviderRoute | undefined;
    for (const route of routes) {
      if (signal.aborted) break;
      const execution = await this.#execute(route, input, requestId, signal);
      attempts.push(execution.attempt);
      providersUsed.push(route.metadata.id);
      if (execution.batch && execution.batch.results.length > 0) selectedBatch = execution.batch;
      if (execution.batch && execution.batch.results.length >= input.minResults) {
        firstWinner ??= route;
        break;
      }
    }
    const results = selectedBatch ? reciprocalRankFusion([selectedBatch.results]) : [];
    const hasEmptySuccess = attempts.some((attempt) => attempt.status === "empty");
    if (
      input.strategy === "single" &&
      firstWinner === undefined &&
      results.length < input.minResults &&
      !hasEmptySuccess
    ) {
      throw new RouterError(
        "all_providers_failed",
        "Single provider did not meet the minimum result count",
        { attempts }
      );
    }
    const finalizedAttempts =
      routes.length > 0 && results.length < input.minResults
        ? attempts.map((attempt) =>
            attempt.status === "success"
              ? { ...attempt, fallbackReason: "insufficient_results" }
              : attempt
          )
        : attempts;
    return { results, attempts: finalizedAttempts, providersUsed: [...new Set(providersUsed)] };
  }

  async #parallel(
    routes: readonly ProviderRoute[],
    input: SearchRequest,
    requestId: string,
    signal: AbortSignal
  ) {
    const executions = await Promise.all(
      routes.map((route) => this.#execute(route, input, requestId, signal))
    );
    return {
      results: reciprocalRankFusion(
        executions.flatMap((execution) => (execution.batch ? [execution.batch.results] : []))
      ),
      attempts: executions.map((execution) => execution.attempt),
      providersUsed: routes.map((route) => route.metadata.id)
    };
  }
}

export class MemoryCircuitCoordinator implements CircuitCoordinator {
  readonly #state = new Map<string, CircuitState>();
  readonly #failureThreshold: number;
  readonly #openMs: number;
  constructor(failureThreshold = 5, openMs = 30_000) {
    this.#failureThreshold = failureThreshold;
    this.#openMs = openMs;
  }
  async allow(providerId: string, now: number): Promise<boolean> {
    const state = this.#state.get(providerId);
    if (!state || state.state === "closed" || state.state === "half_open") return true;
    if (state.openedAt !== undefined && now - state.openedAt >= this.#openMs) {
      this.#state.set(providerId, { ...state, state: "half_open" });
      return true;
    }
    return false;
  }
  async success(providerId: string): Promise<void> {
    this.#state.set(providerId, { state: "closed", consecutiveFailures: 0 });
  }
  async failure(providerId: string, now: number): Promise<void> {
    const previous = this.#state.get(providerId)?.consecutiveFailures ?? 0;
    const count = previous + 1;
    this.#state.set(
      providerId,
      count >= this.#failureThreshold
        ? { state: "open", consecutiveFailures: count, openedAt: now }
        : { state: "closed", consecutiveFailures: count }
    );
  }
}

export class MemorySearchCache implements SearchCache {
  readonly #entries = new Map<string, { value: RouterSearchResult; expiresAt: number }>();
  async get(key: string): Promise<RouterSearchResult | undefined> {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.#entries.delete(key);
      return undefined;
    }
    return structuredClone(entry.value);
  }
  async set(key: string, value: RouterSearchResult, ttlSeconds: number): Promise<void> {
    this.#entries.set(key, {
      value: structuredClone(value),
      expiresAt: Date.now() + ttlSeconds * 1_000
    });
  }
}
