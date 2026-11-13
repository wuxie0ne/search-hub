import type {
  AcquireInput,
  CredentialCandidate,
  CredentialLease,
  CredentialStatus,
  KeyPoolCoordinator,
  ReleaseInput
} from "./types.js";
import { orderCandidates } from "./selection.js";

interface LeaseEntry extends CredentialLease {
  readonly dayKey: string;
  readonly monthKey: string;
}

export interface CredentialRuntimeUsage {
  readonly rpmUsed: number;
  readonly dailyUsed: number;
  readonly monthlyUsed: number;
  readonly inflight: number;
}

export class MemoryKeyPoolCoordinator implements KeyPoolCoordinator {
  readonly #cursors = new Map<string, number>();
  readonly #leases = new Map<string, LeaseEntry>();
  readonly #counts = new Map<string, number>();
  readonly #minuteCounts = new Map<string, number>();
  readonly #dailyCounts = new Map<string, number>();
  readonly #monthlyCounts = new Map<string, number>();
  readonly #statuses = new Map<string, { status: CredentialStatus; until?: number }>();
  readonly #cooldowns = new Map<string, number>();

  async acquire(
    input: AcquireInput,
    candidates: readonly CredentialCandidate[]
  ): Promise<CredentialLease | null> {
    this.pruneExpiredLeases(input.now.getTime());
    this.pruneExpiredCounts(input.now);
    const cursor = this.#cursors.get(input.providerId) ?? 0;
    this.#cursors.set(input.providerId, cursor + 1);
    const ordered = orderCandidates(candidates, input.strategy, input.now, cursor);
    const expanded =
      input.strategy === "weighted_round_robin" || input.strategy === "weighted_random"
        ? ordered
        : [...new Set(ordered.map((candidate) => candidate.id))]
            .map((id) => candidates.find((candidate) => candidate.id === id))
            .filter((candidate): candidate is CredentialCandidate => Boolean(candidate));
    const minute = Math.floor(input.now.getTime() / 60_000);
    const day = input.now.toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    for (const candidate of expanded) {
      if (this.activeLeases(candidate.id, input.now.getTime()).length >= candidate.maxConcurrency)
        continue;
      const minuteKey = `${candidate.id}:${minute}`;
      const rpm = this.#minuteCounts.get(minuteKey) ?? 0;
      if (candidate.rpmLimit !== undefined && rpm >= candidate.rpmLimit) continue;
      const dayKey = `${candidate.id}:${day}`;
      const daily = this.#dailyCounts.get(dayKey) ?? 0;
      if (candidate.dailyQuota !== undefined && daily >= candidate.dailyQuota) continue;
      const monthKey = `${candidate.id}:${month}`;
      const monthly = this.#monthlyCounts.get(monthKey) ?? 0;
      if (candidate.monthlyQuota !== undefined && monthly >= candidate.monthlyQuota) continue;
      const status = this.#statuses.get(candidate.id);
      if (
        status?.status &&
        status.status !== "active" &&
        status.status !== "testing" &&
        (!status.until || status.until > input.now.getTime())
      )
        continue;
      const cooldown = this.#cooldowns.get(candidate.id) ?? 0;
      if (cooldown > input.now.getTime()) continue;
      this.#minuteCounts.set(minuteKey, rpm + 1);
      this.#dailyCounts.set(dayKey, daily + 1);
      this.#monthlyCounts.set(monthKey, monthly + 1);
      this.#counts.set(candidate.id, (this.#counts.get(candidate.id) ?? 0) + 1);
      const lease: LeaseEntry = {
        leaseId: input.leaseId,
        credentialId: candidate.id,
        providerId: input.providerId,
        alias: candidate.alias,
        credentialType: candidate.credentialType,
        quotaUnit: candidate.quotaUnit,
        expiresAt: input.now.getTime() + input.ttlMs,
        dayKey,
        monthKey
      };
      this.#leases.set(input.leaseId, lease);
      return this.publicLease(lease);
    }
    return null;
  }

  async release(input: ReleaseInput): Promise<void> {
    const lease = this.#leases.get(input.lease.leaseId);
    this.#leases.delete(input.lease.leaseId);
    if (!input.refundQuota) return;
    this.#counts.set(
      input.lease.credentialId,
      Math.max(0, (this.#counts.get(input.lease.credentialId) ?? 1) - 1)
    );
    if (lease) {
      this.decrement(this.#dailyCounts, lease.dayKey);
      this.decrement(this.#monthlyCounts, lease.monthKey);
    }
  }

  async markCooldown(credentialId: string, until: Date): Promise<void> {
    this.#cooldowns.set(credentialId, until.getTime());
    this.#statuses.set(credentialId, { status: "cooldown", until: until.getTime() });
  }

  async markStatus(credentialId: string, status: CredentialStatus, until?: Date): Promise<void> {
    this.#statuses.set(credentialId, { status, ...(until ? { until: until.getTime() } : {}) });
  }

  reset(credentialId: string): void {
    this.#statuses.delete(credentialId);
    this.#cooldowns.delete(credentialId);
  }

  leasesFor(credentialId: string): number {
    return this.activeLeases(credentialId, Date.now()).length;
  }

  requestsFor(credentialId: string): number {
    return this.#counts.get(credentialId) ?? 0;
  }

  usageFor(credentialId: string, now = new Date()): CredentialRuntimeUsage {
    const minute = Math.floor(now.getTime() / 60_000);
    const day = now.toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    return {
      rpmUsed: this.#minuteCounts.get(`${credentialId}:${minute}`) ?? 0,
      dailyUsed: this.#dailyCounts.get(`${credentialId}:${day}`) ?? 0,
      monthlyUsed: this.#monthlyCounts.get(`${credentialId}:${month}`) ?? 0,
      inflight: this.activeLeases(credentialId, now.getTime()).length
    };
  }

  private decrement(counts: Map<string, number>, key: string): void {
    counts.set(key, Math.max(0, (counts.get(key) ?? 1) - 1));
  }

  private activeLeases(credentialId: string, now: number): LeaseEntry[] {
    this.pruneExpiredLeases(now);
    return [...this.#leases.values()].filter((lease) => lease.credentialId === credentialId);
  }

  private pruneExpiredLeases(now: number): void {
    for (const [id, lease] of this.#leases) if (lease.expiresAt <= now) this.#leases.delete(id);
  }

  private pruneExpiredCounts(now: Date): void {
    const minute = Math.floor(now.getTime() / 60_000);
    for (const key of this.#minuteCounts.keys()) {
      if (Number(key.slice(key.lastIndexOf(":") + 1)) < minute - 1) this.#minuteCounts.delete(key);
    }
    const day = now.toISOString().slice(0, 10);
    for (const key of this.#dailyCounts.keys()) {
      if (key.slice(key.lastIndexOf(":") + 1) < day) this.#dailyCounts.delete(key);
    }
    const month = day.slice(0, 7);
    for (const key of this.#monthlyCounts.keys()) {
      if (key.slice(key.lastIndexOf(":") + 1) < month) this.#monthlyCounts.delete(key);
    }
  }

  private publicLease(lease: LeaseEntry): CredentialLease {
    const { dayKey: _dayKey, monthKey: _monthKey, ...value } = lease;
    return value;
  }
}
