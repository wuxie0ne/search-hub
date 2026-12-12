import { inArray } from "drizzle-orm";
import { quotaWindows, type AppDatabase } from "../db/index.js";

export interface CredentialCandidate {
  readonly id: string;
  readonly providerCode: string;
  readonly alias: string;
  readonly operatorDisabled?: boolean;
  readonly status: "active" | "cooldown" | "exhausted" | "invalid" | "disabled";
  readonly weight: number;
  readonly rpmLimit: number | null;
  readonly maxConcurrency: number;
  readonly dailyQuota: number | null;
  readonly monthlyQuota: number | null;
  readonly cooldownUntil: Date | null;
}

export interface CredentialLease {
  readonly leaseId: string;
  readonly credentialId: string;
  readonly providerCode: string;
  readonly expiresAt: number;
}

export interface CredentialUsageSnapshot {
  readonly inflight: number;
  readonly rpmUsed: number;
  readonly dailyUsed: number;
  readonly monthlyUsed: number;
}

/**
 * Why a credential cannot take a new request right now. `null` means available.
 * Operator-owned states (`disabled`) are kept distinct from health-derived
 * states (`invalid`, `exhausted`, `cooldown`) and from capacity limits.
 */
export type CredentialUnavailableReason =
  | "disabled"
  | "invalid"
  | "exhausted"
  | "cooldown"
  | "concurrency"
  | "rpm_limit"
  | "daily_quota"
  | "monthly_quota";

export interface CredentialInspection {
  readonly credentialId: string;
  readonly providerCode: string;
  readonly alias: string;
  /** Status after auto-recovering expired cooldowns, without writing to the DB. */
  readonly effectiveStatus: CredentialCandidate["status"];
  /** Operator intent: only an explicit operator action can change this. */
  readonly operatorStatus: "enabled" | "disabled";
  /** Health-derived state, independent of operator intent. */
  readonly healthStatus: Exclude<CredentialCandidate["status"], "disabled">;
  readonly available: boolean;
  readonly reason: CredentialUnavailableReason | null;
  readonly cooldownRemainingMs: number;
  readonly usage: CredentialUsageSnapshot;
}

export interface KeyPoolCoordinatorOptions {
  /** Default lease TTL in milliseconds (defaults to 60s). */
  readonly leaseTtlMs?: number;
}

interface LeaseEntry {
  readonly credentialId: string;
  readonly expiresAt: number;
}

interface QuotaWindow {
  count: number;
  /** Epoch ms at which the original (day/month) window closes. */
  resetAt: number;
}

const DAILY_NAMESPACE = "credential-daily";
const MONTHLY_NAMESPACE = "credential-monthly";

function nextUtcDay(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

function nextUtcMonth(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

export class KeyPoolCoordinator {
  readonly #leases = new Map<string, LeaseEntry>();
  readonly #rpmHits = new Map<string, number[]>();
  readonly #daily = new Map<string, QuotaWindow>();
  readonly #monthly = new Map<string, QuotaWindow>();
  readonly #cursors = new Map<string, number>();
  readonly #db: AppDatabase | undefined;

  constructor(
    readonly options: KeyPoolCoordinatorOptions = {},
    db?: AppDatabase
  ) {
    this.#db = db;
    this.#hydrate();
  }

  /** Restore persisted daily/monthly counters, keeping their original reset times. */
  #hydrate(): void {
    if (!this.#db) return;
    const rows = this.#db
      .select()
      .from(quotaWindows)
      .where(inArray(quotaWindows.namespace, [DAILY_NAMESPACE, MONTHLY_NAMESPACE]))
      .all();
    for (const row of rows) {
      const target = row.namespace === DAILY_NAMESPACE ? this.#daily : this.#monthly;
      target.set(row.key, { count: row.count, resetAt: row.resetAt.getTime() });
    }
  }

  #persist(namespace: string, credentialId: string, window: QuotaWindow): void {
    if (!this.#db) return;
    const resetAt = new Date(window.resetAt);
    const updatedAt = new Date();
    this.#db
      .insert(quotaWindows)
      .values({ namespace, key: credentialId, count: window.count, resetAt, updatedAt })
      .onConflictDoUpdate({
        target: [quotaWindows.namespace, quotaWindows.key],
        set: { count: window.count, resetAt, updatedAt }
      })
      .run();
  }

  #bump(
    namespace: string,
    map: Map<string, QuotaWindow>,
    credentialId: string,
    now: number,
    resetAt: number
  ): void {
    const current = map.get(credentialId);
    const window: QuotaWindow =
      current && current.resetAt > now
        ? { count: current.count + 1, resetAt: current.resetAt }
        : { count: 1, resetAt };
    map.set(credentialId, window);
    this.#persist(namespace, credentialId, window);
  }

  #prune(now: number): void {
    for (const [leaseId, entry] of this.#leases) {
      if (entry.expiresAt <= now) this.#leases.delete(leaseId);
    }
    const cutoff = now - 60_000;
    for (const [credId, hits] of this.#rpmHits) {
      const fresh = hits.filter((t) => t > cutoff);
      if (fresh.length === 0) this.#rpmHits.delete(credId);
      else this.#rpmHits.set(credId, fresh);
    }
  }

  #inflightCount(credentialId: string): number {
    let count = 0;
    for (const entry of this.#leases.values()) {
      if (entry.credentialId === credentialId) count += 1;
    }
    return count;
  }

  #dailyCount(credentialId: string, now: number): number {
    const rec = this.#daily.get(credentialId);
    return rec && rec.resetAt > now ? rec.count : 0;
  }

  #monthlyCount(credentialId: string, now: number): number {
    const rec = this.#monthly.get(credentialId);
    return rec && rec.resetAt > now ? rec.count : 0;
  }

  snapshot(credentialId: string, now = Date.now()): CredentialUsageSnapshot {
    this.#prune(now);
    return {
      inflight: this.#inflightCount(credentialId),
      rpmUsed: this.#rpmHits.get(credentialId)?.length ?? 0,
      dailyUsed: this.#dailyCount(credentialId, now),
      monthlyUsed: this.#monthlyCount(credentialId, now)
    };
  }

  #evaluate(
    candidate: CredentialCandidate,
    now: number
  ): Pick<
    CredentialInspection,
    "effectiveStatus" | "operatorStatus" | "healthStatus" | "reason" | "cooldownRemainingMs"
  > {
    const cooldownUntil = candidate.cooldownUntil?.getTime() ?? null;
    const cooldownRemainingMs =
      candidate.status === "cooldown" && cooldownUntil !== null && cooldownUntil > now
        ? cooldownUntil - now
        : 0;
    const effectiveStatus: CredentialCandidate["status"] =
      candidate.status === "cooldown" && cooldownRemainingMs === 0 ? "active" : candidate.status;

    const disabled = candidate.operatorDisabled || candidate.status === "disabled";
    const base = {
      effectiveStatus: disabled ? ("disabled" as const) : effectiveStatus,
      operatorStatus: disabled ? ("disabled" as const) : ("enabled" as const),
      // A disabled credential keeps its health signal in the DB, but the
      // operator state wins for availability and is reported separately.
      healthStatus: (candidate.status === "disabled" ? "active" : effectiveStatus) as Exclude<
        CredentialCandidate["status"],
        "disabled"
      >,
      cooldownRemainingMs
    };

    if (disabled) return { ...base, reason: "disabled" };
    if (candidate.status === "invalid") return { ...base, reason: "invalid" };
    if (effectiveStatus === "cooldown") return { ...base, reason: "cooldown" };
    if (candidate.status === "exhausted") return { ...base, reason: "exhausted" };
    if (this.#inflightCount(candidate.id) >= candidate.maxConcurrency) {
      return { ...base, reason: "concurrency" };
    }
    if (
      candidate.rpmLimit !== null &&
      (this.#rpmHits.get(candidate.id)?.length ?? 0) >= candidate.rpmLimit
    ) {
      return { ...base, reason: "rpm_limit" };
    }
    if (
      candidate.dailyQuota !== null &&
      this.#dailyCount(candidate.id, now) >= candidate.dailyQuota
    ) {
      return { ...base, reason: "daily_quota" };
    }
    if (
      candidate.monthlyQuota !== null &&
      this.#monthlyCount(candidate.id, now) >= candidate.monthlyQuota
    ) {
      return { ...base, reason: "monthly_quota" };
    }
    return { ...base, reason: null };
  }

  /**
   * Read-only availability probe. Never takes a lease, bumps RPM, or consumes
   * quota. Safe to call from status/capabilities endpoints.
   */
  inspect(candidates: readonly CredentialCandidate[], now = Date.now()): CredentialInspection[] {
    this.#prune(now);
    return candidates.map((candidate) => {
      const evaluated = this.#evaluate(candidate, now);
      return {
        credentialId: candidate.id,
        providerCode: candidate.providerCode,
        alias: candidate.alias,
        ...evaluated,
        available: evaluated.reason === null,
        usage: {
          inflight: this.#inflightCount(candidate.id),
          rpmUsed: this.#rpmHits.get(candidate.id)?.length ?? 0,
          dailyUsed: this.#dailyCount(candidate.id, now),
          monthlyUsed: this.#monthlyCount(candidate.id, now)
        }
      };
    });
  }

  acquire(
    providerCode: string,
    candidates: readonly CredentialCandidate[],
    leaseId: string,
    ttlMs = this.options.leaseTtlMs ?? 60_000,
    now = Date.now()
  ): CredentialLease | null {
    this.#prune(now);
    const eligible = candidates.filter((c) => this.#evaluate(c, now).reason === null);

    if (eligible.length === 0) return null;

    // Weighted round-robin expansion
    const ring: CredentialCandidate[] = [];
    for (const c of eligible) {
      const w = Math.max(1, Math.min(c.weight, 20));
      for (let i = 0; i < w; i++) ring.push(c);
    }
    const cursor = this.#cursors.get(providerCode) ?? 0;
    const chosen = ring[cursor % ring.length]!;
    this.#cursors.set(providerCode, (cursor + 1) % ring.length);

    this.#leases.set(leaseId, { credentialId: chosen.id, expiresAt: now + ttlMs });
    const hits = this.#rpmHits.get(chosen.id) ?? [];
    hits.push(now);
    this.#rpmHits.set(chosen.id, hits);

    this.#bump(DAILY_NAMESPACE, this.#daily, chosen.id, now, nextUtcDay(now));
    this.#bump(MONTHLY_NAMESPACE, this.#monthly, chosen.id, now, nextUtcMonth(now));

    return { leaseId, credentialId: chosen.id, providerCode, expiresAt: now + ttlMs };
  }

  release(leaseId: string): void {
    this.#leases.delete(leaseId);
  }
}
