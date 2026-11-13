import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, gte, lte, sql } from "drizzle-orm";

import { AesGcmSecretBox } from "@searchhub/auth";
import {
  auditLogs,
  providerAttempts,
  providerCredentials,
  providerDailyStats,
  providerDefinitions,
  providerInstances,
  searchRequests,
  type Database
} from "@searchhub/database";
import type {
  CredentialCandidate,
  CredentialOutcome,
  CredentialRepository,
  CredentialStatus
} from "@searchhub/keypool";
import type {
  AttemptRecord,
  ProviderRoute,
  RouterError,
  RouterSearchResult
} from "@searchhub/router";
import {
  ProviderError,
  type ProviderContext,
  type ProviderSearchInput,
  type ProviderSearchResponse
} from "@searchhub/provider-contract";
import { createProviderRegistry, type ProviderRegistry } from "@searchhub/providers";

import type { AppConfig } from "./config.js";

export function createSecretBox(config: AppConfig): AesGcmSecretBox {
  const ring = config.ENCRYPTION_KEYRING
    ? (JSON.parse(config.ENCRYPTION_KEYRING) as Record<string, string>)
    : { [config.ENCRYPTION_KEY_VERSION]: config.ENCRYPTION_KEY };
  return AesGcmSecretBox.fromBase64(ring, config.ENCRYPTION_KEY_VERSION);
}

export function credentialSecretAad(providerInstanceId: string, credentialId: string): string {
  return `credential:${providerInstanceId}:${credentialId}`;
}

export function apiTokenSecretAad(tokenId: string): string {
  return `api-token:${tokenId}`;
}

export class DatabaseCredentialRepository implements CredentialRepository {
  readonly #database: Database;
  readonly #secretBox: AesGcmSecretBox;
  constructor(database: Database, secretBox: AesGcmSecretBox) {
    this.#database = database;
    this.#secretBox = secretBox;
  }

  async listByProvider(providerId: string, now: Date): Promise<readonly CredentialCandidate[]> {
    const rows = await this.#database
      .select()
      .from(providerCredentials)
      .where(eq(providerCredentials.providerInstanceId, providerId));
    return rows.map((row) => ({
      id: row.id,
      providerId: row.providerInstanceId,
      alias: row.alias,
      credentialType: row.credentialType,
      status: row.status,
      weight: row.weight,
      ...(row.rpmLimit === null ? {} : { rpmLimit: row.rpmLimit }),
      maxConcurrency: row.maxConcurrency,
      ...(row.dailyQuota === null ? {} : { dailyQuota: row.dailyQuota }),
      ...(row.monthlyQuota === null ? {} : { monthlyQuota: row.monthlyQuota }),
      quotaUnit: row.quotaUnit,
      ...(row.lastUsedAt ? { lastUsedAt: row.lastUsedAt } : {}),
      ...(row.cooldownUntil ? { cooldownUntil: row.cooldownUntil } : {}),
      ...(row.quotaResetAt ? { quotaResetAt: row.quotaResetAt } : {})
    }));
  }

  async getSecret(credentialId: string): Promise<string> {
    const row = await this.#database.query.providerCredentials.findFirst({
      where: eq(providerCredentials.id, credentialId)
    });
    if (!row) throw new Error("Credential no longer exists");
    return this.#secretBox.decrypt(
      row.encryptedSecret,
      row.encryptionVersion,
      credentialSecretAad(row.providerInstanceId, row.id)
    );
  }

  async recordOutcome(
    credentialId: string,
    outcome: CredentialOutcome,
    occurredAt: Date
  ): Promise<void> {
    await this.#database
      .update(providerCredentials)
      .set({
        totalRequests: sql`${providerCredentials.totalRequests} + 1`,
        totalSuccess: outcome.success
          ? sql`${providerCredentials.totalSuccess} + 1`
          : providerCredentials.totalSuccess,
        totalFailures: outcome.success
          ? providerCredentials.totalFailures
          : sql`${providerCredentials.totalFailures} + 1`,
        lastUsedAt: occurredAt,
        ...(outcome.success
          ? { lastSuccessAt: occurredAt }
          : { lastErrorAt: occurredAt, lastError: outcome.errorCode ?? "provider_failure" }),
        updatedAt: occurredAt
      })
      .where(eq(providerCredentials.id, credentialId));
  }

  async updateStatus(
    credentialId: string,
    status: CredentialStatus,
    options: { cooldownUntil?: Date; quotaResetAt?: Date; lastError?: string } = {}
  ): Promise<void> {
    await this.#database
      .update(providerCredentials)
      .set({
        status,
        ...(options.cooldownUntil ? { cooldownUntil: options.cooldownUntil } : {}),
        ...(options.quotaResetAt ? { quotaResetAt: options.quotaResetAt } : {}),
        ...(options.lastError ? { lastError: options.lastError } : {}),
        updatedAt: new Date()
      })
      .where(eq(providerCredentials.id, credentialId));
  }
}

export interface RuntimeProvider {
  readonly instanceId: string;
  readonly code: string;
  readonly enabled: boolean;
  readonly priority: number;
  readonly weight: number;
  readonly baseUrl?: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;
}

export class ProviderRuntimeRepository {
  readonly #database: Database;
  constructor(database: Database) {
    this.#database = database;
  }

  async list(): Promise<readonly RuntimeProvider[]> {
    const rows = await this.#database
      .select({ instance: providerInstances, definition: providerDefinitions })
      .from(providerInstances)
      .innerJoin(providerDefinitions, eq(providerInstances.providerCode, providerDefinitions.code));
    return rows.map(({ instance, definition }) => ({
      instanceId: instance.id,
      code: definition.code,
      enabled: instance.enabled,
      priority: instance.priority,
      weight: instance.weight,
      ...(instance.baseUrl ? { baseUrl: instance.baseUrl } : {}),
      timeoutMs: instance.timeoutMs,
      maxRetries: instance.maxRetries
    }));
  }
}

export class RuntimeCredentialKeySource {
  readonly #repository: DatabaseCredentialRepository;
  constructor(repository: DatabaseCredentialRepository) {
    this.#repository = repository;
  }
  listByProvider(providerId: string, now: Date): Promise<readonly CredentialCandidate[]> {
    return this.#repository.listByProvider(providerId, now);
  }
  getSecret(credentialId: string): Promise<string> {
    return this.#repository.getSecret(credentialId);
  }
  recordOutcome(credentialId: string, outcome: CredentialOutcome, occurredAt: Date): Promise<void> {
    return this.#repository.recordOutcome(credentialId, outcome, occurredAt);
  }
  updateStatus(
    credentialId: string,
    status: CredentialStatus,
    options?: { cooldownUntil?: Date; quotaResetAt?: Date; lastError?: string }
  ): Promise<void> {
    return this.#repository.updateStatus(credentialId, status, options);
  }
}

export interface RuntimeRouteDependencies {
  readonly registry: ProviderRegistry;
  readonly keyPool: import("@searchhub/keypool").KeyPoolService;
}

export async function buildProviderRoutes(
  runtimes: readonly RuntimeProvider[],
  dependencies: RuntimeRouteDependencies
): Promise<readonly ProviderRoute[]> {
  return runtimes.flatMap((runtime): ProviderRoute[] => {
    const adapter = dependencies.registry.getAdapter(runtime.code);
    if (!adapter) return [];
    return [
      {
        metadata: adapter.metadata,
        enabled: runtime.enabled,
        priority: runtime.priority,
        weight: runtime.weight,
        execute: async (input, options) =>
          executeWithCredential(adapter, runtime, input, options, dependencies.keyPool)
      }
    ];
  });
}

async function executeWithCredential(
  adapter: import("@searchhub/provider-contract").ProviderAdapter,
  runtime: RuntimeProvider,
  input: ProviderSearchInput,
  options: { requestId: string; signal: AbortSignal },
  keyPool: import("@searchhub/keypool").KeyPoolService
): Promise<ProviderSearchResponse> {
  let attemptedCredentials = 0;
  let lastCredentialError: unknown;
  for (let attempt = 0; attempt < Math.max(1, runtime.maxRetries); attempt += 1) {
    const acquired = await keyPool.acquire({
      providerId: runtime.instanceId,
      strategy: "quota_aware",
      leaseId: randomUUID(),
      ttlMs: Math.max(5_000, runtime.timeoutMs + 5_000)
    });
    if (!acquired) {
      if (attemptedCredentials === 0 && adapter.metadata.credentialMode !== "required") {
        return callAdapter(adapter, runtime, input, options);
      }
      if (lastCredentialError) throw lastCredentialError;
      throw new ProviderError({
        code: "rate_limited",
        message: "No credential is currently available for this provider",
        retryable: true,
        affectsCredential: false
      });
    }
    attemptedCredentials += 1;
    const startedAt = performance.now();
    let called = false;
    try {
      called = true;
      const context: ProviderContext = {
        credential: acquired.secret,
        credentialType: acquired.lease.credentialType,
        ...(runtime.baseUrl ? { endpoint: runtime.baseUrl } : {}),
        timeoutMs: runtime.timeoutMs,
        signal: options.signal,
        requestId: options.requestId
      };
      const response = await adapter.search(input, context);
      await keyPool.complete(acquired.lease, {
        success: true,
        latencyMs: Math.round(performance.now() - startedAt),
        ...(response.quotaConsumed !== undefined ? { quotaConsumed: response.quotaConsumed } : {}),
        ...(response.estimatedCost !== undefined ? { estimatedCost: response.estimatedCost } : {})
      });
      return { ...response, credentialId: acquired.lease.credentialId };
    } catch (error) {
      lastCredentialError = error;
      await keyPool.completeWithError(
        acquired.lease,
        error,
        Math.round(performance.now() - startedAt)
      );
      if (!(error instanceof ProviderError) || !error.affectsCredential) throw error;
    } finally {
      await acquired.release({ refundQuota: !called });
    }
  }
  throw (
    lastCredentialError ??
    new ProviderError({
      code: "rate_limited",
      message: "Credential attempts exhausted",
      retryable: true,
      affectsCredential: false
    })
  );
}

function callAdapter(
  adapter: import("@searchhub/provider-contract").ProviderAdapter,
  runtime: RuntimeProvider,
  input: ProviderSearchInput,
  options: { requestId: string; signal: AbortSignal }
): Promise<ProviderSearchResponse> {
  const context: ProviderContext = {
    ...(runtime.baseUrl ? { endpoint: runtime.baseUrl } : {}),
    timeoutMs: runtime.timeoutMs,
    signal: options.signal,
    requestId: options.requestId
  };
  return adapter.search(input, context);
}

export interface SearchLogInput {
  readonly requestId: string;
  readonly apiTokenId?: string;
  readonly query: string;
  readonly intent: string;
  readonly strategy: string;
  readonly language?: string;
  readonly region?: string;
  readonly freshness?: string;
  readonly outcome?: RouterSearchResult;
  readonly failure?: { code: string; message: string };
  readonly latencyMs: number;
  readonly recordQueryText: boolean;
  readonly providerInstances: ReadonlyMap<string, string>;
}

export async function persistSearchLog(database: Database, input: SearchLogInput): Promise<void> {
  const dbRequestId = randomUUID();
  const queryHash = createHash("sha256").update(input.query).digest("hex");
  const status = input.outcome
    ? input.outcome.attempts.some(
        (attempt) => attempt.status === "failure" || attempt.status === "timeout"
      )
      ? "partial"
      : "success"
    : "failure";
  const [request] = await database
    .insert(searchRequests)
    .values({
      requestId: dbRequestId,
      ...(input.apiTokenId ? { apiTokenId: input.apiTokenId } : {}),
      queryText: input.recordQueryText ? input.query : null,
      queryHash,
      intent: input.intent,
      strategy: input.strategy,
      ...(input.language ? { language: input.language } : {}),
      ...(input.region ? { region: input.region } : {}),
      ...(input.freshness ? { freshness: input.freshness } : {}),
      status,
      resultCount: input.outcome?.results.length ?? 0,
      deduplicatedCount: input.outcome?.deduplicatedCount ?? 0,
      validUrlCount: input.outcome?.results.length ?? 0,
      latencyMs: input.latencyMs,
      cacheHit: input.outcome?.cacheHit ?? false,
      ...(input.failure ? { errorType: input.failure.code } : {})
    })
    .returning({ id: searchRequests.id });
  if (!request || !input.outcome) return;
  for (const attempt of input.outcome.attempts) {
    await database.insert(providerAttempts).values({
      searchRequestId: request.id,
      ...(input.providerInstances.get(attempt.provider)
        ? { providerInstanceId: input.providerInstances.get(attempt.provider) }
        : {}),
      ...(attempt.credentialId ? { credentialId: attempt.credentialId } : {}),
      status: attempt.status === "skipped" ? "failure" : attempt.status,
      ...(attempt.error
        ? { errorType: attempt.error.code, httpStatus: attempt.error.httpStatus }
        : {}),
      latencyMs: attempt.latencyMs,
      resultCount: attempt.resultCount,
      validUrlCount: attempt.validUrlCount,
      ...(attempt.fallbackReason ? { fallbackReason: attempt.fallbackReason } : {})
    });
  }
}

export async function writeAudit(
  database: Database,
  input: {
    action: string;
    resourceType: string;
    resourceId?: string;
    actorId?: string;
    metadata?: Record<string, unknown>;
    ipAddress?: string;
  }
): Promise<void> {
  await database.insert(auditLogs).values({
    actorType: "admin",
    ...(input.actorId ? { actorId: input.actorId } : {}),
    action: input.action,
    resourceType: input.resourceType,
    ...(input.resourceId ? { resourceId: input.resourceId } : {}),
    metadata: input.metadata ?? {},
    ...(input.ipAddress ? { ipAddress: input.ipAddress } : {})
  });
}

export async function upsertDailyStats(
  database: Database,
  providerInstanceId: string,
  attempt: AttemptRecord
): Promise<void> {
  const statDate = new Date().toISOString().slice(0, 10);
  await database
    .insert(providerDailyStats)
    .values({
      providerInstanceId,
      statDate,
      requestCount: 1,
      successCount: attempt.status === "success" ? 1 : 0,
      failureCount: attempt.status === "failure" || attempt.status === "timeout" ? 1 : 0,
      emptyCount: attempt.status === "empty" ? 1 : 0,
      avgLatencyMs: attempt.latencyMs,
      p95LatencyMs: attempt.latencyMs,
      totalResults: attempt.resultCount,
      validResults: attempt.validUrlCount
    })
    .onConflictDoUpdate({
      target: [providerDailyStats.providerInstanceId, providerDailyStats.statDate],
      set: {
        requestCount: sql`${providerDailyStats.requestCount} + 1`,
        successCount: sql`${providerDailyStats.successCount} + ${attempt.status === "success" ? 1 : 0}`,
        failureCount: sql`${providerDailyStats.failureCount} + ${attempt.status === "failure" || attempt.status === "timeout" ? 1 : 0}`,
        emptyCount: sql`${providerDailyStats.emptyCount} + ${attempt.status === "empty" ? 1 : 0}`,
        avgLatencyMs: sql`((${providerDailyStats.avgLatencyMs} * ${providerDailyStats.requestCount}) + ${attempt.latencyMs}) / (${providerDailyStats.requestCount} + 1)`,
        p95LatencyMs: sql`GREATEST(${providerDailyStats.p95LatencyMs}, ${attempt.latencyMs})`,
        totalResults: sql`${providerDailyStats.totalResults} + ${attempt.resultCount}`,
        validResults: sql`${providerDailyStats.validResults} + ${attempt.validUrlCount}`,
        updatedAt: new Date()
      }
    });
}
