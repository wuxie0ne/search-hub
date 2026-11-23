export interface CredentialCandidate {
  readonly id: string;
  readonly providerCode: string;
  readonly alias: string;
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

interface LeaseEntry {
  readonly credentialId: string;
  readonly expiresAt: number;
}

export class KeyPoolCoordinator {
  readonly #leases = new Map<string, LeaseEntry>();
  readonly #rpmHits = new Map<string, number[]>();
  readonly #daily = new Map<string, { day: string; count: number }>();
  readonly #monthly = new Map<string, { month: string; count: number }>();
  readonly #cursors = new Map<string, number>();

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
    const day = new Date(now).toISOString().slice(0, 10);
    const rec = this.#daily.get(credentialId);
    return rec && rec.day === day ? rec.count : 0;
  }

  #monthlyCount(credentialId: string, now: number): number {
    const month = new Date(now).toISOString().slice(0, 7);
    const rec = this.#monthly.get(credentialId);
    return rec && rec.month === month ? rec.count : 0;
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

  acquire(
    providerCode: string,
    candidates: readonly CredentialCandidate[],
    leaseId: string,
    ttlMs = 60_000,
    now = Date.now()
  ): CredentialLease | null {
    this.#prune(now);
    const eligible = candidates.filter((c) => {
      if (c.status === "disabled" || c.status === "invalid" || c.status === "exhausted") {
        return false;
      }
      if (c.status === "cooldown" && c.cooldownUntil && c.cooldownUntil.getTime() > now) {
        return false;
      }
      if (this.#inflightCount(c.id) >= c.maxConcurrency) return false;
      if (c.rpmLimit !== null && (this.#rpmHits.get(c.id)?.length ?? 0) >= c.rpmLimit) return false;
      if (c.dailyQuota !== null && this.#dailyCount(c.id, now) >= c.dailyQuota) return false;
      if (c.monthlyQuota !== null && this.#monthlyCount(c.id, now) >= c.monthlyQuota) return false;
      return true;
    });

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

    const day = new Date(now).toISOString().slice(0, 10);
    const dRec = this.#daily.get(chosen.id);
    this.#daily.set(chosen.id, { day, count: dRec && dRec.day === day ? dRec.count + 1 : 1 });

    const month = new Date(now).toISOString().slice(0, 7);
    const mRec = this.#monthly.get(chosen.id);
    this.#monthly.set(chosen.id, {
      month,
      count: mRec && mRec.month === month ? mRec.count + 1 : 1
    });

    return { leaseId, credentialId: chosen.id, providerCode, expiresAt: now + ttlMs };
  }

  release(leaseId: string): void {
    this.#leases.delete(leaseId);
  }
}
