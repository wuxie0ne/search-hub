import type { ProxyPool } from "../proxy/pool.js";
import { loadPage } from "./page-cache.js";
import { QualityStats } from "./quality-stats.js";
import { ReadTrace } from "./read-trace.js";
import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Logger } from "pino";
import type { AppConfig } from "../config.js";
import { selectText } from "../core/select-text.js";
import { SearchSnapshots } from "./snapshots.js";
import type { SearchContentRequest, FetchRequest } from "../core/types.js";
import {
  ProviderError,
  type AttemptRecord,
  type FetchedPage,
  type FetchResponse,
  type ProviderCapability,
  type ProviderMetadata,
  type SearchResult,
  type SearchRequest,
  type SearchResponse,
  type SupportedFilters
} from "../core/types.js";
import { credentials, providers, searchLogs, type AppDatabase } from "../db/index.js";

import type { KeyPoolService } from "../keypool/service.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { TtlCache } from "../router/cache.js";
import type { CircuitBreaker } from "../router/circuit.js";
import {
  RouterError,
  type ProviderRoute,
  type RouterErrorDetails,
  type SearchRouter
} from "../router/router.js";
import { FetchError } from "../security/fetch-diagnostics.js";
import { BusyError, WorkLimit } from "./limit.js";
import { discover } from "../security/discovery.js";
import { downloadPhotos } from "../security/x-post.js";
import { fetchPublicText, requestPublicHttp } from "../security/ssrf.js";

export interface SearchAccess {
  readonly apiTokenId?: string;
  readonly allowedProviders?: readonly string[];
}

export type ProviderUnusableReason =
  "circuit_open" | "no_active_credentials" | "anonymous_cooldown";

export interface ProviderStatusItem {
  readonly id: string;
  readonly name: string;
  readonly usable: boolean;
  readonly reason: ProviderUnusableReason | null;
  readonly circuitState: "closed" | "open" | "half_open";
  /** True when the provider can serve requests without a usable credential. */
  readonly anonymous: boolean;
}

export interface PublicProviderCapabilityItem {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly capabilities: readonly ProviderCapability[];
  readonly supportedFilters: SupportedFilters;
  readonly maxResults: number;
  readonly anonymous: boolean;
}

export function sanitizePublicAttempts(attempts: readonly AttemptRecord[]): AttemptRecord[] {
  return attempts.map(({ credentialId: _ignored, ...rest }) => rest);
}

export function sanitizePublicSearchResponse(res: SearchResponse): SearchResponse {
  return {
    ...res,
    attempts: sanitizePublicAttempts(res.attempts)
  };
}

export function sanitizeRouterErrorDetails(
  details?: RouterErrorDetails
): RouterErrorDetails | undefined {
  if (!details) return undefined;
  return {
    ...details,
    ...(details.attempts ? { attempts: sanitizePublicAttempts(details.attempts) } : {})
  };
}

export function summarizeProviderStatus(items: readonly ProviderStatusItem[]): {
  usable: string[];
  unusable: Record<string, ProviderUnusableReason>;
} {
  const usable: string[] = [];
  const unusable: Record<string, ProviderUnusableReason> = {};
  for (const item of items) {
    if (item.usable) {
      usable.push(item.id);
    } else if (item.reason) {
      unusable[item.id] = item.reason;
    }
  }
  return { usable, unusable };
}

export class SearchService {
  readonly quality = new QualityStats();
  readonly trace = new ReadTrace();
  readonly #readLimit: WorkLimit;
  readonly #snapshots = new SearchSnapshots();
  readonly #proxyPool: Pick<ProxyPool, "pausedUntil"> | undefined;
  readonly #router: SearchRouter;
  readonly #db: AppDatabase;
  readonly #fetchCache: TtlCache;
  readonly #registry: ProviderRegistry;
  readonly #circuit: CircuitBreaker;
  readonly #config: AppConfig;
  readonly #logger: Pick<Logger, "debug"> | undefined;
  readonly #keyPool: Pick<KeyPoolService, "inspectAll"> | undefined;

  constructor(deps: {
    proxyPool?: Pick<ProxyPool, "pausedUntil">;
    router: SearchRouter;
    db: AppDatabase;
    fetchCache: TtlCache;
    registry: ProviderRegistry;
    circuit: CircuitBreaker;
    config: AppConfig;
    logger?: Pick<Logger, "debug">;
    keyPool?: Pick<KeyPoolService, "inspectAll">;
  }) {
    this.#readLimit = new WorkLimit(deps.config.FETCH_CONCURRENCY ?? 4);
    this.#proxyPool = deps.proxyPool;
    this.#router = deps.router;
    this.#db = deps.db;
    this.#fetchCache = deps.fetchCache;
    this.#registry = deps.registry;
    this.#circuit = deps.circuit;
    this.#config = deps.config;
    this.#logger = deps.logger;
    this.#keyPool = deps.keyPool;
  }

  async #availability() {
    if (this.#keyPool) {
      const pools = await this.#keyPool.inspectAll();
      return new Map(pools.map((p) => [p.providerCode, p.availableCredentials]));
    }
    const rows = await this.#db.select().from(credentials);
    const counts = new Map<string, number>();
    for (const row of rows)
      if (!row.operatorDisabled && row.status === "active")
        counts.set(row.providerCode, (counts.get(row.providerCode) ?? 0) + 1);
    return counts;
  }

  get toolProfile() {
    return this.#config.MCP_TOOL_PROFILE ?? "full";
  }

  saveResults(results: readonly SearchResult[], access: SearchAccess): string {
    const searchId = this.#snapshots.create(results, access);
    this.trace.add({
      kind: "search",
      requestId: randomUUID(),
      searchId,
      status: "success",
      source: "merged",
      latencyMs: 0
    });
    return searchId;
  }

  async search(
    input: SearchRequest,
    requestId: string,
    signal?: AbortSignal,
    access: SearchAccess = {}
  ): Promise<SearchResponse> {
    const startedAt = performance.now();
    try {
      const result = await this.#router.search(input, {
        requestId,
        ...(signal ? { signal } : {}),
        ...(access.allowedProviders ? { allowedProviders: access.allowedProviders } : {})
      });
      const status: SearchResponse["status"] =
        result.status ??
        (result.results.length === 0
          ? "empty"
          : result.attempts.some((a) => a.status === "failure" || a.status === "timeout")
            ? "partial"
            : "success");

      this.quality.search({
        ...result,
        query: input.query,
        scope: access.apiTokenId ?? "local",
        status
      });
      await this.#writeLog({
        requestId,
        apiTokenId: access.apiTokenId ?? null,
        query: this.#config.SEARCH_LOG_QUERY_TEXT ? input.query : null,
        strategy: input.strategy,
        intent: input.intent,
        status,
        providersUsed: [...result.providersUsed],
        resultCount: result.results.length,
        cacheHit: result.cacheHit,
        dedupHit: result.dedupHit ?? false,
        latencyMs: result.latencyMs,
        attemptsJson: [...result.attempts],
        errorCode: null
      });

      const searchId = this.#snapshots.create(result.results, access);
      this.trace.add({
        kind: "search",
        requestId,
        searchId,
        status,
        latencyMs: result.latencyMs,
        cacheHit: result.cacheHit
      });
      return {
        requestId,
        status,
        ...result,
        searchId
      };
    } catch (error) {
      const latencyMs = Math.round(performance.now() - startedAt);
      const errorCode = error instanceof RouterError ? error.code : "search_failed";
      this.trace.add({
        kind: "search",
        requestId,
        status: "error",
        latencyMs,
        errorCode
      });
      const attemptsJson =
        error instanceof RouterError && error.details?.attempts ? [...error.details.attempts] : [];
      this.quality.search({
        query: input.query,
        scope: access.apiTokenId ?? "local",
        status: "error",
        latencyMs,
        cacheHit: false,
        attempts: attemptsJson,
        results: [],
        deduplicatedCount: 0
      });
      await this.#writeLog({
        requestId,
        apiTokenId: access.apiTokenId ?? null,
        query: this.#config.SEARCH_LOG_QUERY_TEXT ? input.query : null,
        strategy: input.strategy,
        intent: input.intent,
        status: "error",
        providersUsed: [],
        resultCount: 0,
        cacheHit: false,
        dedupHit: error instanceof RouterError && error.details?.dedupHit === true,
        latencyMs,
        attemptsJson,
        errorCode
      });
      throw error;
    }
  }

  async getSearchContent(input: SearchContentRequest, access: SearchAccess, signal?: AbortSignal) {
    const item = this.#snapshots.get(input.searchId, input.resultIndex, access);
    const requestId = randomUUID();
    this.quality.snapshot(!item ? "miss" : item.content ? "provider" : "fetch");
    if (!item) {
      this.trace.add({ kind: "snapshot", requestId, status: "miss", latencyMs: 0 });
      return null;
    }
    this.trace.add({
      kind: "snapshot",
      requestId,
      searchId: input.searchId,
      status: "success",
      source: item.content ? "provider" : "fetch",
      latencyMs: 0
    });
    if (!item.content)
      return {
        ...(await this.fetch(
          item.url,
          input.maxCharacters,
          signal,
          input.offset,
          false,
          {},
          { requestId, searchId: input.searchId }
        )),
        source: "fetch"
      };
    const offset = Math.min(input.offset, item.content.length);
    const content = item.content.slice(offset, offset + input.maxCharacters);
    const truncated = offset + content.length < item.content.length;
    return {
      source: "provider",
      url: item.url,
      title: item.title,
      content,
      offset,
      totalLength: item.content.length,
      truncated,
      nextOffset: truncated ? offset + content.length : null
    };
  }

  async fetch(
    url: string,
    maxCharacters: number,
    signal?: AbortSignal,
    offset = 0,
    headingsOnly = false,
    options: Partial<FetchRequest> = {},
    context: { requestId: string; searchId?: string } = { requestId: randomUUID() }
  ): Promise<FetchResponse> {
    const startedAt = performance.now();
    const key = options.discover
      ? "discover:v1:" +
        createHash("sha256")
          .update(JSON.stringify([url, options.discoveryQuery ?? ""]))
          .digest("hex")
      : `fetch:v5:${options.pages ?? "default"}:${createHash("sha256").update(url).digest("hex")}`;
    let cached: FetchedPage;
    let images: FetchResponse["images"];
    let cacheHit = false;
    try {
      ({ value: cached, cacheHit } = await loadPage(
        this.#fetchCache,
        key,
        url,
        (sharedSignal, validators) =>
          this.#readLimit.run(sharedSignal, async () => {
            if (options.discover)
              return discover(url, options.discoveryQuery ?? "", sharedSignal, requestPublicHttp);
            const { truncated: _, ...page } = await fetchPublicText(url, {
              ...(validators ? { validators } : {}),
              timeoutMs: this.#config.PROVIDER_TIMEOUT_MS,
              ...(options.pages ? { pages: options.pages } : {}),
              ...(this.#config.SEARCHHUB_RENDER_ENDPOINT
                ? { renderEndpoint: this.#config.SEARCHHUB_RENDER_ENDPOINT }
                : {}),
              ...(this.#config.SEARCHHUB_EXTRACT_ENDPOINT
                ? { extractEndpoint: this.#config.SEARCHHUB_EXTRACT_ENDPOINT }
                : {}),
              signal: sharedSignal
            });
            return page;
          }),
        signal,
        options.refresh
      ));
      const urls = cached.imageUrls;
      if (options.includeImages && urls?.length) {
        const photoSignal = signal ?? new AbortController().signal;
        images = await this.#readLimit.run(photoSignal, () =>
          downloadPhotos(urls, this.#config.PROVIDER_TIMEOUT_MS, photoSignal, requestPublicHttp)
        );
      }
    } catch (cause) {
      const error =
        cause instanceof BusyError
          ? new FetchError("fetch_busy", "Page queue full. Retry soon.", 429)
          : cause;
      this.quality.read({ url, failed: true, cacheHit, length: 0 });
      this.trace.add({
        ...context,
        kind: "fetch",
        status: "error",
        cacheHit,
        errorCode: error instanceof FetchError ? error.code : "fetch_failed",
        latencyMs: Math.round(performance.now() - startedAt)
      });
      this.#logger?.debug({
        event: "fetch",
        status: "error",
        cacheHit,
        errorCode: error instanceof FetchError ? error.code : "fetch_failed",
        latencyMs: Math.round(performance.now() - startedAt)
      });
      throw error;
    }
    this.quality.read({
      url,
      failed: false,
      cacheHit,
      length: cached.content.length,
      qualityNotes: cached.qualityNotes
    });
    this.trace.add({
      ...context,
      kind: "fetch",
      status: "success",
      cacheHit,
      source: options.discover ? "discovery" : cached.kind,
      latencyMs: Math.round(performance.now() - startedAt)
    });
    this.#logger?.debug({
      event: "fetch",
      status: "success",
      cacheHit,
      kind: cached.kind,
      qualityCodes: cached.qualityNotes?.map((note) => note.code) ?? [],
      latencyMs: Math.round(performance.now() - startedAt)
    });

    const selected = selectText(cached, cacheHit, {
      ...options,
      offset,
      maxCharacters,
      headingsOnly
    });
    return images ? { ...selected, images } : selected;
  }

  async capabilities(allowedProviders?: readonly string[]) {
    const rows = await this.#db.select().from(providers);
    const availability = await this.#availability();
    const allowedSet = allowedProviders?.length ? new Set(allowedProviders) : null;

    const enabledProviders: PublicProviderCapabilityItem[] = [];
    for (const adapter of this.#registry.list()) {
      const meta = adapter.metadata;
      if (allowedSet && !allowedSet.has(meta.id)) continue;
      const row = rows.find((r) => r.code === meta.id);
      if (!row?.enabled) continue;

      const available = availability.get(meta.id) ?? 0;
      const anonymous = meta.credentialMode === "optional" && available === 0;

      const supportedFilters: SupportedFilters =
        anonymous && meta.anonymousSupportedFilters
          ? meta.anonymousSupportedFilters
          : meta.supportedFilters;

      enabledProviders.push({
        id: meta.id,
        name: meta.name,
        description: meta.description,
        capabilities: meta.capabilities,
        supportedFilters,
        maxResults: meta.maxResults,
        anonymous
      });
    }

    const capabilities = [...new Set(enabledProviders.flatMap((p) => p.capabilities))].sort();
    const supportedFilters: SupportedFilters = {
      language: enabledProviders.some((p) => p.supportedFilters.language),
      region: enabledProviders.some((p) => p.supportedFilters.region),
      freshness: enabledProviders.some((p) => p.supportedFilters.freshness),
      includeDomains: enabledProviders.some((p) => p.supportedFilters.includeDomains),
      excludeDomains: enabledProviders.some((p) => p.supportedFilters.excludeDomains)
    };

    return {
      providers: enabledProviders,
      capabilities,
      supportedFilters,
      languages: supportedFilters.language ? ["en", "zh", "ja", "ko", "de", "fr", "es"] : [],
      regions: supportedFilters.region ? ["us", "cn", "gb", "jp", "de", "fr"] : []
    };
  }

  async status(allowedProviders?: readonly string[]): Promise<ProviderStatusItem[]> {
    const rows = await this.#db.select().from(providers);
    const availability = await this.#availability();
    const allowedSet = allowedProviders?.length ? new Set(allowedProviders) : null;

    const result: ProviderStatusItem[] = [];
    for (const adapter of this.#registry.list()) {
      const meta = adapter.metadata;
      const id = meta.id;
      if (allowedSet && !allowedSet.has(id)) continue;
      const row = rows.find((r) => r.code === id);
      if (!row?.enabled) continue;
      const circuitState = this.#circuit.snapshot(id).state;
      const available = availability.get(id) ?? 0;
      const anonymous = meta.credentialMode === "optional" && available === 0;
      const reason: ProviderUnusableReason | null =
        circuitState === "open"
          ? "circuit_open"
          : meta.credentialMode === "required" && available === 0
            ? "no_active_credentials"
            : anonymous && !row.baseUrl && this.#proxyPool?.pausedUntil(id)
              ? "anonymous_cooldown"
              : null;
      result.push({
        id,
        name: meta.name,
        usable: reason === null,
        reason,
        circuitState,
        anonymous
      });
    }
    return result;
  }

  async #writeLog(entry: typeof searchLogs.$inferInsert): Promise<void> {
    await this.#db
      .insert(searchLogs)
      .values({ id: randomUUID(), ...entry })
      .catch(() => undefined);
  }
}

function prepareAnonymousInput(
  input: SearchRequest,
  meta: ProviderMetadata
): { input: SearchRequest; ignoredFilters: string[] } {
  const anonFilters = meta.anonymousSupportedFilters ?? meta.supportedFilters;
  if (input.strictFilters) {
    return { input, ignoredFilters: [] };
  }
  const ignoredFilters: string[] = [];
  let next: SearchRequest = input;
  if (next.language && !anonFilters.language) {
    const { language: _lang, ...rest } = next;
    next = rest;
    ignoredFilters.push("language");
  }
  if (next.region && !anonFilters.region) {
    const { region: _reg, ...rest } = next;
    next = rest;
    ignoredFilters.push("region");
  }
  if (next.freshness && !anonFilters.freshness) {
    const { freshness: _fresh, ...rest } = next;
    next = rest;
    ignoredFilters.push("freshness");
  }
  if (next.includeDomains.length > 0 && !anonFilters.includeDomains) {
    next = { ...next, includeDomains: [] };
    ignoredFilters.push("includeDomains");
  }
  if (next.excludeDomains.length > 0 && !anonFilters.excludeDomains) {
    next = { ...next, excludeDomains: [] };
    ignoredFilters.push("excludeDomains");
  }
  return { input: next, ignoredFilters };
}

export async function buildRoutesFromDb(
  db: AppDatabase,
  registry: ProviderRegistry,
  keyPool: KeyPoolService,
  proxyPool?: ProxyPool
): Promise<ProviderRoute[]> {
  const rows = await db.select().from(providers);
  return rows.flatMap((row) => {
    const adapter = registry.get(row.code);
    if (!adapter) return [];
    const runAnonymous = async (
      input: SearchRequest,
      options: { requestId: string; signal: AbortSignal; onCall?: () => void }
    ) => {
      const prepared = prepareAnonymousInput(input, adapter.metadata);
      const context = {
        ...(row.baseUrl ? { endpoint: row.baseUrl } : {}),
        timeoutMs: row.timeoutMs,
        signal: options.signal,
        requestId: options.requestId
      };
      options.signal.throwIfAborted();
      if (!proxyPool) options.onCall?.();
      const output = proxyPool
        ? await proxyPool.search(adapter, prepared.input, context, options.onCall)
        : await adapter.search(prepared.input, context);
      return {
        output,
        ...(prepared.ignoredFilters.length > 0 ? { ignoredFilters: prepared.ignoredFilters } : {})
      };
    };
    return [
      {
        metadata: adapter.metadata,
        enabled: row.enabled,
        priority: row.priority,
        weight: row.weight,
        timeoutMs: row.timeoutMs,
        tracksCalls: true,
        async execute(input, options) {
          const acquired = await keyPool.acquire(row.code);
          if (!acquired) {
            if (adapter.metadata.credentialMode === "optional") {
              return runAnonymous(input, options);
            }
            throw new ProviderError({
              code: "configuration",
              message: `No active credential available for ${adapter.metadata.name}`,
              retryable: false,
              affectsCredential: false
            });
          }
          try {
            options.signal.throwIfAborted();
            options.onCall?.();
            const output = await adapter.search(input, {
              credential: acquired.secret,
              ...(row.baseUrl ? { endpoint: row.baseUrl } : {}),
              timeoutMs: row.timeoutMs,
              signal: options.signal,
              requestId: options.requestId
            });
            if (!options.signal.aborted) await keyPool.recordSuccess(acquired.lease.credentialId);
            return { output, credentialId: acquired.lease.credentialId };
          } catch (error) {
            if (options.signal.aborted) throw error;
            const code = await keyPool.recordFailure(acquired.lease.credentialId, error);
            if (
              adapter.metadata.credentialMode === "optional" &&
              (code === "quota_exhausted" ||
                code === "rate_limited" ||
                code === "invalid_credential" ||
                code === "forbidden")
            ) {
              return runAnonymous(input, options);
            }
            throw error;
          } finally {
            acquired.release();
          }
        }
      }
    ];
  });
}
