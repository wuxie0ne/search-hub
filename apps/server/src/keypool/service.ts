import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { ProviderError, type FailureCode } from "../core/types.js";
import { credentials, type AppDatabase } from "../db/index.js";
import type { SecretBox } from "../security/crypto.js";
import {
  KeyPoolCoordinator,
  type CredentialCandidate,
  type CredentialLease
} from "./coordinator.js";

const COOLDOWN_429_MS = 60_000;
const COOLDOWN_403_MS = 5 * 60_000;

export function credentialAad(providerCode: string, credentialId: string): string {
  return `credential:${providerCode}:${credentialId}`;
}

export interface AcquiredCredential {
  readonly lease: CredentialLease;
  readonly secret: string;
  release(): void;
}

export class KeyPoolService {
  readonly #db: AppDatabase;
  readonly #secretBox: SecretBox;
  readonly coordinator: KeyPoolCoordinator;

  constructor(db: AppDatabase, secretBox: SecretBox, coordinator = new KeyPoolCoordinator()) {
    this.#db = db;
    this.#secretBox = secretBox;
    this.coordinator = coordinator;
  }

  async acquire(providerCode: string): Promise<AcquiredCredential | null> {
    const rows = await this.#db
      .select()
      .from(credentials)
      .where(eq(credentials.providerCode, providerCode));

    if (rows.length === 0) return null;

    const now = new Date();
    // Auto-recover expired cooldowns in-memory before selection
    const candidates: CredentialCandidate[] = rows.map((r) => ({
      id: r.id,
      providerCode: r.providerCode,
      alias: r.alias,
      status:
        r.status === "cooldown" && r.cooldownUntil && r.cooldownUntil <= now ? "active" : r.status,
      weight: r.weight,
      rpmLimit: r.rpmLimit,
      maxConcurrency: r.maxConcurrency,
      dailyQuota: r.dailyQuota,
      monthlyQuota: r.monthlyQuota,
      cooldownUntil: r.cooldownUntil
    }));

    const lease = this.coordinator.acquire(providerCode, candidates, randomUUID());
    if (!lease) return null;

    const row = rows.find((r) => r.id === lease.credentialId)!;
    let secret: string;
    try {
      secret = this.#secretBox.decrypt(
        row.encryptedSecret,
        credentialAad(row.providerCode, row.id)
      );
    } catch (error) {
      this.coordinator.release(lease.leaseId);
      throw error;
    }

    let released = false;
    return {
      lease,
      secret,
      release: () => {
        if (released) return;
        released = true;
        this.coordinator.release(lease.leaseId);
      }
    };
  }

  async recordSuccess(credentialId: string): Promise<void> {
    const now = new Date();
    await this.#db
      .update(credentials)
      .set({
        status: "active",
        cooldownUntil: null,
        totalRequests: sql`${credentials.totalRequests} + 1`,
        totalSuccess: sql`${credentials.totalSuccess} + 1`,
        lastUsedAt: now,
        lastSuccessAt: now,
        updatedAt: now
      })
      .where(eq(credentials.id, credentialId));
  }

  async recordFailure(credentialId: string, error: unknown): Promise<FailureCode> {
    const now = new Date();
    const failure = error instanceof ProviderError ? error.failure : undefined;
    const code: FailureCode = failure?.code ?? "unknown";
    const message = failure?.message ?? (error instanceof Error ? error.message : "Unknown error");

    let statusUpdate: Partial<typeof credentials.$inferInsert> = {};
    if (code === "invalid_credential") {
      statusUpdate = { status: "invalid" };
    } else if (code === "quota_exhausted") {
      statusUpdate = { status: "exhausted" };
    } else if (code === "rate_limited") {
      const ms = failure?.retryAfterMs ?? COOLDOWN_429_MS;
      statusUpdate = { status: "cooldown", cooldownUntil: new Date(now.getTime() + ms) };
    } else if (code === "forbidden") {
      statusUpdate = {
        status: "cooldown",
        cooldownUntil: new Date(now.getTime() + COOLDOWN_403_MS)
      };
    }

    await this.#db
      .update(credentials)
      .set({
        ...statusUpdate,
        totalRequests: sql`${credentials.totalRequests} + 1`,
        totalFailures: sql`${credentials.totalFailures} + 1`,
        lastUsedAt: now,
        lastErrorAt: now,
        lastError: `${code}: ${message}`.slice(0, 500),
        updatedAt: now
      })
      .where(eq(credentials.id, credentialId));

    return code;
  }
}
