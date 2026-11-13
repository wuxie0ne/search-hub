import { createHash } from "node:crypto";
import type { Redis } from "ioredis";

import { providerCredentials, providerDailyStats, type Database } from "@searchhub/database";
import type { McpFetchOutput, McpProviderStatus, SearchHubApplication } from "@searchhub/mcp";
import type { SearchRequest, ProviderCapability } from "@searchhub/provider-contract";
import { PROVIDER_CATALOG } from "@searchhub/providers";
import { RouterError, SearchRouter, type RouterSearchResult } from "@searchhub/router";
import { fetchPublicText } from "@searchhub/shared";
import { and, eq, gte } from "drizzle-orm";

import type { AppConfig } from "./config.js";
import type { RuntimeProvider } from "./repositories.js";
import { persistSearchLog, upsertDailyStats } from "./repositories.js";

export interface SearchAccess {
  readonly apiTokenId?: string;
  readonly allowedProviders?: readonly string[];
}

export class SearchApplication implements SearchHubApplication {
  readonly #router: SearchRouter;
  readonly #database: Database;
  readonly #redis: Redis;
  readonly #config: AppConfig;
  #runtimes: readonly RuntimeProvider[];
  #runtimeByCode: ReadonlyMap<string, RuntimeProvider>;

  constructor(options: {
    router: SearchRouter;
    database: Database;
    redis: Redis;
    config: AppConfig;
    runtimes: readonly RuntimeProvider[];
  }) {
    this.#router = options.router;
    this.#database = options.database;
    this.#redis = options.redis;
    this.#config = options.config;
    this.#runtimes = options.runtimes;
    this.#runtimeByCode = new Map(options.runtimes.map((runtime) => [runtime.code, runtime]));
  }

  updateRuntimes(runtimes: readonly RuntimeProvider[]): void {
    this.#runtimes = runtimes;
    this.#runtimeByCode = new Map(runtimes.map((runtime) => [runtime.code, runtime]));
  }

  async search(
    input: SearchRequest,
    requestId: string,
    signal?: AbortSignal,
    access: SearchAccess = {}
  ) {
    const startedAt = performance.now();
    let outcome: RouterSearchResult | undefined;
    try {
      outcome = await this.#router.search(input, {
        requestId,
        ...(signal ? { signal } : {}),
        ...(access.allowedProviders ? { allowedProviders: access.allowedProviders } : {}),
        credentialAccessMode: access.apiTokenId ? `token:${access.apiTokenId}` : "mcp-session"
      });
      for (const attempt of outcome.attempts) {
        const runtime = this.#runtimeByCode.get(attempt.provider);
        if (runtime)
          await upsertDailyStats(this.#database, runtime.instanceId, attempt).catch(
            () => undefined
          );
      }
      await this.#log(input, requestId, startedAt, access, outcome);
      return {
        results: outcome.results,
        providersUsed: outcome.providersUsed,
        deduplicatedCount: outcome.deduplicatedCount,
        latencyMs: outcome.latencyMs,
        cacheHit: outcome.cacheHit,
        attempts: outcome.attempts
      };
    } catch (error) {
      await this.#logFailure(input, requestId, startedAt, access, error);
      throw error;
    }
  }

  async fetch(
    url: string,
    maxCharacters: number,
    _requestId: string,
    signal?: AbortSignal
  ): Promise<McpFetchOutput> {
    const cacheKey = `searchhub:cache:fetch:${createHash("sha256").update(`${url}:${maxCharacters}`).digest("hex")}`;
    const cached = await this.#redis.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached) as McpFetchOutput;
      } catch {
        await this.#redis.del(cacheKey);
      }
    }
    const page = await fetchPublicText(url, {
      maxCharacters,
      timeoutMs: this.#config.PROVIDER_TIMEOUT_MS,
      ...(signal ? { signal } : {})
    });
    const output: McpFetchOutput = {
      url: page.url,
      ...(page.title ? { title: page.title } : {}),
      content: page.content,
      provider: "safe_http",
      fetchedAt: page.fetchedAt,
      truncated: page.truncated
    };
    await this.#redis.set(cacheKey, JSON.stringify(output), "EX", 3_600);
    return output;
  }

  async capabilities() {
    const capabilities = [
      ...new Set(PROVIDER_CATALOG.flatMap((provider) => provider.capabilities))
    ].sort();
    return {
      providers: PROVIDER_CATALOG,
      capabilities,
      languages: ["en", "zh", "ja", "ko", "de", "fr", "es"],
      regions: ["us", "cn", "gb", "jp", "de", "fr"]
    };
  }

  async providerStatus(providerId?: string): Promise<readonly McpProviderStatus[]> {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1_000);
    const statuses: McpProviderStatus[] = [];
    for (const runtime of this.#runtimes) {
      if (providerId && runtime.code !== providerId) continue;
      const metadata = PROVIDER_CATALOG.find((provider) => provider.id === runtime.code);
      if (!metadata) continue;
      const stats = await this.#database.query.providerDailyStats.findFirst({
        where: and(
          eq(providerDailyStats.providerInstanceId, runtime.instanceId),
          gte(providerDailyStats.statDate, since.toISOString().slice(0, 10))
        )
      });
      const credentials = await this.#database
        .select()
        .from(providerCredentials)
        .where(eq(providerCredentials.providerInstanceId, runtime.instanceId));
      const available = credentials.filter((credential) => credential.status === "active").length;
      const health: McpProviderStatus["health"] = !runtime.enabled
        ? "disabled"
        : credentials.length === 0 && metadata.credentialMode === "required"
          ? "unconfigured"
          : !stats
            ? "unknown"
            : stats.successCount / Math.max(1, stats.requestCount) < 0.5
              ? "degraded"
              : "healthy";
      statuses.push({
        id: metadata.id,
        name: metadata.name,
        enabled: runtime.enabled,
        health,
        capabilities: [...metadata.capabilities],
        ...(stats?.updatedAt ? { lastSuccessAt: stats.updatedAt.toISOString() } : {}),
        ...(stats
          ? {
              successRate: stats.successCount / Math.max(1, stats.requestCount),
              averageLatencyMs: stats.avgLatencyMs
            }
          : {}),
        quotaAvailable: credentials.length === 0 ? null : available > 0
      });
    }
    return statuses;
  }

  async #log(
    input: SearchRequest,
    requestId: string,
    startedAt: number,
    access: SearchAccess,
    outcome: RouterSearchResult
  ): Promise<void> {
    await persistSearchLog(this.#database, {
      requestId,
      ...(access.apiTokenId ? { apiTokenId: access.apiTokenId } : {}),
      query: input.query,
      intent: input.intent,
      strategy: input.strategy,
      ...(input.language ? { language: input.language } : {}),
      ...(input.region ? { region: input.region } : {}),
      ...(input.freshness ? { freshness: input.freshness } : {}),
      outcome,
      latencyMs: Math.round(performance.now() - startedAt),
      recordQueryText: this.#config.SEARCH_LOG_QUERY_TEXT,
      providerInstances: new Map(
        this.#runtimes.map((runtime) => [runtime.code, runtime.instanceId])
      )
    });
  }

  async #logFailure(
    input: SearchRequest,
    _requestId: string,
    startedAt: number,
    access: SearchAccess,
    error: unknown
  ): Promise<void> {
    const code = error instanceof RouterError ? error.code : "internal_error";
    const message = error instanceof Error ? error.message : "Unknown search failure";
    await persistSearchLog(this.#database, {
      requestId: "failure",
      ...(access.apiTokenId ? { apiTokenId: access.apiTokenId } : {}),
      query: input.query,
      intent: input.intent,
      strategy: input.strategy,
      ...(input.language ? { language: input.language } : {}),
      ...(input.region ? { region: input.region } : {}),
      ...(input.freshness ? { freshness: input.freshness } : {}),
      failure: { code, message },
      latencyMs: Math.round(performance.now() - startedAt),
      recordQueryText: this.#config.SEARCH_LOG_QUERY_TEXT,
      providerInstances: new Map(
        this.#runtimes.map((runtime) => [runtime.code, runtime.instanceId])
      )
    }).catch(() => undefined);
  }
}
