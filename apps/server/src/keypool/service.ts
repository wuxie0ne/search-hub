import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { ProviderError, type FailureCode } from "../core/types.js";
import { credentials, type AppDatabase } from "../db/index.js";
import type { SecretBox } from "../security/crypto.js";
import {
  KeyPoolCoordinator,
  type CredentialCandidate,
  type CredentialInspection,
  type CredentialLease,
  type CredentialUnavailableReason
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

/** Result of a targeted, operator-triggered diagnostic lease. */
export type DiagnosticLeaseOutcome =
  | {
      readonly ok: true;
      readonly lease: CredentialLease;
      readonly secret: string;
      release(): void;
    }
  | {
      readonly ok: false;
      readonly reason: "not_found" | "decrypt_failed" | CredentialUnavailableReason;
    };

export interface ProviderKeyPoolInspection {
  readonly providerCode: string;
  readonly totalCredentials: number;
  readonly availableCredentials: number;
  readonly anonymous: boolean;
  readonly credentials: readonly CredentialInspection[];
}

export class KeyPoolService {
  readonly #db: AppDatabase;
  readonly #secretBox: SecretBox;
  readonly coordinator: KeyPoolCoordinator;

  constructor(
    db: AppDatabase,
    secretBox: SecretBox,
    coordinator = new KeyPoolCoordinator(undefined, db)
  ) {
    this.#db = db;
    this.#secretBox = secretBox;
    this.coordinator = coordinator;
  }

  // Keep only a bounded validation result for each encrypted value. Never cache plaintext.
  readonly #verified = new Map<string, { payload: string; valid: boolean }>();
  #canRead(row: typeof credentials.$inferSelect): boolean {
    const aad = credentialAad(row.providerCode, row.id);
    const prev = this.#verified.get(aad);
    if (prev?.payload === row.encryptedSecret) return prev.valid;
    let valid = true;
    try {
      this.#secretBox.decrypt(row.encryptedSecret, aad);
    } catch {
      valid = false;
    }
    if (this.#verified.size >= 512) this.#verified.delete(this.#verified.keys().next().value!);
    this.#verified.set(aad, { payload: row.encryptedSecret, valid });
    return valid;
  }

  #toCandidates(
    rows: readonly (typeof credentials.$inferSelect)[],
    now: Date
  ): CredentialCandidate[] {
    return rows.map((r) => ({
      id: r.id,
      providerCode: r.providerCode,
      alias: r.alias,
      operatorDisabled: r.operatorDisabled,
      status: !this.#canRead(r)
        ? "invalid"
        : r.status === "cooldown" && r.cooldownUntil && r.cooldownUntil <= now
          ? "active"
          : r.status,
      weight: r.weight,
      rpmLimit: r.rpmLimit,
      maxConcurrency: r.maxConcurrency,
      dailyQuota: r.dailyQuota,
      monthlyQuota: r.monthlyQuota,
      cooldownUntil: r.cooldownUntil
    }));
  }

  async acquire(providerCode: string, now = Date.now()): Promise<AcquiredCredential | null> {
    const rows = await this.#db
      .select()
      .from(credentials)
      .where(eq(credentials.providerCode, providerCode));

    if (rows.length === 0) return null;

    // Auto-recover expired cooldowns in-memory before selection
    const candidates = this.#toCandidates(rows, new Date(now));

    const lease = this.coordinator.acquire(providerCode, candidates, randomUUID(), undefined, now);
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

  /**
   * Targeted lease for an explicit credential connectivity probe. Unlike
   * `acquire`, it always selects the requested credential (no weighted ring) so
   * the operator tests exactly the key they clicked.
   *
   * Capacity is charged through the shared coordinator, so concurrency, RPM,
   * daily and monthly quota are honoured and a probe cannot slip past the same
   * limits the router enforces. Cooldown, exhausted and saturated credentials
   * are reported as limits instead of being silently probed.
   *
   * Operator-disabled and terminal `invalid` credentials remain probeable so an
   * operator can verify a secret before re-enabling it; their persisted state is
   * never rewritten here (probe status is overridden in-memory only).
   */
  async acquireDiagnostic(credentialId: string, now = Date.now()): Promise<DiagnosticLeaseOutcome> {
    const row = await this.#db.query.credentials.findFirst({
      where: eq(credentials.id, credentialId)
    });
    if (!row) return { ok: false, reason: "not_found" };

    if (!this.#canRead(row)) return { ok: false, reason: "decrypt_failed" };
    const base = this.#toCandidates([row], new Date(now))[0]!;
    const probe: CredentialCandidate = {
      ...base,
      operatorDisabled: false,
      status: base.status === "invalid" || base.status === "disabled" ? "active" : base.status
    };

    const blocked = this.coordinator.inspect([probe], now)[0]?.reason ?? null;
    if (blocked) return { ok: false, reason: blocked };

    const lease = this.coordinator.acquire(row.providerCode, [probe], randomUUID(), undefined, now);
    if (!lease) {
      const reason = this.coordinator.inspect([probe], now)[0]?.reason ?? null;
      return { ok: false, reason: reason ?? "concurrency" };
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.coordinator.release(lease.leaseId);
    };

    try {
      const secret = this.#secretBox.decrypt(
        row.encryptedSecret,
        credentialAad(row.providerCode, row.id)
      );
      return { ok: true, lease, secret, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * Non-consuming availability probe used by status and capabilities endpoints.
   * Reads counters/leases but never takes a lease or increments usage.
   */
  async inspect(providerCode: string, now = Date.now()): Promise<ProviderKeyPoolInspection> {
    const rows = await this.#db
      .select()
      .from(credentials)
      .where(eq(credentials.providerCode, providerCode));
    return this.#inspectRows(providerCode, rows, now);
  }

  /** Non-consuming availability probe across every provider (admin metrics). */
  async inspectAll(now = Date.now()): Promise<ProviderKeyPoolInspection[]> {
    const rows = await this.#db.select().from(credentials);
    const byProvider = new Map<string, (typeof credentials.$inferSelect)[]>();
    for (const row of rows) {
      const list = byProvider.get(row.providerCode) ?? [];
      list.push(row);
      byProvider.set(row.providerCode, list);
    }
    return [...byProvider.entries()].map(([code, providerRows]) =>
      this.#inspectRows(code, providerRows, now)
    );
  }

  #inspectRows(
    providerCode: string,
    rows: readonly (typeof credentials.$inferSelect)[],
    now: number
  ): ProviderKeyPoolInspection {
    const candidates = this.#toCandidates(rows, new Date(now));
    const inspections = this.coordinator.inspect(candidates, now);
    return {
      providerCode,
      totalCredentials: inspections.length,
      availableCredentials: inspections.filter((i) => i.available).length,
      // A provider with no usable credentials is only still usable anonymously
      // when the adapter opts into credentialMode "optional"; the service has no
      // registry here, so callers combine this with adapter metadata.
      anonymous: inspections.length === 0 || inspections.every((i) => !i.available),
      credentials: inspections
    };
  }

  /**
   * Record a completed request. Operator-owned and terminal states win over a
   * late success: a credential disabled mid-flight (or already invalid) stays
   * that way, and a success inside an active cooldown window does not clear it.
   * Counters are still incremented because the request really completed.
   */
  async recordSuccess(credentialId: string): Promise<void> {
    const now = new Date();
    const recoverable = sql`${credentials.status} IN ('active', 'cooldown') AND (${credentials.cooldownUntil} IS NULL OR ${credentials.cooldownUntil} <= ${now.getTime()})`;
    await this.#db
      .update(credentials)
      .set({
        status: sql`CASE WHEN ${recoverable} THEN 'active' ELSE ${credentials.status} END`,
        cooldownUntil: sql`CASE WHEN ${recoverable} THEN NULL ELSE ${credentials.cooldownUntil} END`,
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

    let target: { status: CredentialCandidate["status"]; cooldownUntilMs: number | null } | null =
      null;
    if (code === "invalid_credential") {
      target = { status: "invalid", cooldownUntilMs: null };
    } else if (code === "quota_exhausted") {
      target = { status: "exhausted", cooldownUntilMs: null };
    } else if (code === "rate_limited") {
      const ms = failure?.retryAfterMs ?? COOLDOWN_429_MS;
      target = { status: "cooldown", cooldownUntilMs: now.getTime() + ms };
    } else if (code === "forbidden") {
      target = { status: "cooldown", cooldownUntilMs: now.getTime() + COOLDOWN_403_MS };
    }

    // Health-derived states never override operator intent or a terminal
    // invalid result: a late 429/403 from an in-flight request cannot undo a
    // manual disable or clear an invalid credential.
    const guarded = target
      ? {
          status: sql`CASE WHEN ${credentials.status} NOT IN ('disabled', 'invalid', 'exhausted') THEN ${target.status} ELSE ${credentials.status} END`,
          cooldownUntil: sql`CASE WHEN ${credentials.status} NOT IN ('disabled', 'invalid', 'exhausted') THEN ${target.cooldownUntilMs} ELSE ${credentials.cooldownUntil} END`
        }
      : {};

    await this.#db
      .update(credentials)
      .set({
        ...guarded,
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
