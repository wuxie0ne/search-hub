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
  readonly refundQuota: boolean;
}

export class MemoryKeyPoolCoordinator implements KeyPoolCoordinator {
  readonly #cursors = new Map<string, number>();
  readonly #leases = new Map<string, LeaseEntry>();
  readonly #counts = new Map<string, number>();
  readonly #minuteCounts = new Map<string, number>();
  readonly #statuses = new Map<string, { status: CredentialStatus; until?: number }>();
  readonly #cooldowns = new Map<string, number>();

  async acquire(
    input: AcquireInput,
    candidates: readonly CredentialCandidate[]
  ): Promise<CredentialLease | null> {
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
    for (const candidate of expanded) {
      if (this.activeLeases(candidate.id, input.now.getTime()).length >= candidate.maxConcurrency)
        continue;
      const minuteKey = `${candidate.id}:${minute}`;
      const rpm = this.#minuteCounts.get(minuteKey) ?? 0;
      if (candidate.rpmLimit !== undefined && rpm >= candidate.rpmLimit) continue;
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
      this.#counts.set(candidate.id, (this.#counts.get(candidate.id) ?? 0) + 1);
      const lease: LeaseEntry = {
        leaseId: input.leaseId,
        credentialId: candidate.id,
        providerId: input.providerId,
        alias: candidate.alias,
        credentialType: candidate.credentialType,
        quotaUnit: candidate.quotaUnit,
        expiresAt: input.now.getTime() + input.ttlMs,
        refundQuota: true
      };
      this.#leases.set(input.leaseId, lease);
      return this.publicLease(lease);
    }
    return null;
  }

  async release(input: ReleaseInput): Promise<void> {
    this.#leases.delete(input.lease.leaseId);
    if (input.refundQuota) {
      this.#counts.set(
        input.lease.credentialId,
        Math.max(0, (this.#counts.get(input.lease.credentialId) ?? 1) - 1)
      );
    }
  }

  async markCooldown(credentialId: string, until: Date): Promise<void> {
    this.#cooldowns.set(credentialId, until.getTime());
  }

  async markStatus(credentialId: string, status: CredentialStatus, until?: Date): Promise<void> {
    this.#statuses.set(credentialId, { status, ...(until ? { until: until.getTime() } : {}) });
  }

  leasesFor(credentialId: string): number {
    return this.activeLeases(credentialId, Date.now()).length;
  }

  requestsFor(credentialId: string): number {
    return this.#counts.get(credentialId) ?? 0;
  }

  private activeLeases(credentialId: string, now: number): LeaseEntry[] {
    for (const [id, lease] of this.#leases) if (lease.expiresAt <= now) this.#leases.delete(id);
    return [...this.#leases.values()].filter((lease) => lease.credentialId === credentialId);
  }

  private publicLease(lease: LeaseEntry): CredentialLease {
    const { refundQuota: _refundQuota, ...value } = lease;
    return value;
  }
}
