import { ProviderError } from "@searchhub/provider-contract";

import { orderCandidates } from "./selection.js";
import type {
  AcquiredCredential,
  CredentialLease,
  CredentialOutcome,
  CredentialRepository,
  KeyPoolCoordinator,
  RotationStrategy
} from "./types.js";

export interface AcquireCredentialOptions {
  readonly providerId: string;
  readonly strategy: RotationStrategy;
  readonly leaseId: string;
  readonly ttlMs?: number;
  readonly now?: Date;
}

const DEFAULT_429_COOLDOWN_MS = 60_000;
const DEFAULT_403_COOLDOWN_MS = 5 * 60_000;

export class KeyPoolService {
  readonly #repository: CredentialRepository;
  readonly #coordinator: KeyPoolCoordinator;
  constructor(repository: CredentialRepository, coordinator: KeyPoolCoordinator) {
    this.#repository = repository;
    this.#coordinator = coordinator;
  }

  async acquire(options: AcquireCredentialOptions): Promise<AcquiredCredential | null> {
    const now = options.now ?? new Date();
    const candidates = await this.#repository.listByProvider(options.providerId, now);
    if (candidates.length === 0) return null;
    // The process-local coordinator maintains the cursor; candidate ordering is deterministic for non-rotating policies.
    const ordered =
      options.strategy === "round_robin" || options.strategy === "weighted_round_robin"
        ? candidates
        : orderCandidates(candidates, options.strategy, now);
    const lease = await this.#coordinator.acquire(
      {
        providerId: options.providerId,
        strategy: options.strategy,
        leaseId: options.leaseId,
        ttlMs: options.ttlMs ?? 60_000,
        now
      },
      ordered
    );
    if (!lease) return null;
    let secret: string;
    try {
      secret = await this.#repository.getSecret(lease.credentialId);
    } catch (error) {
      await this.#coordinator.release({ lease, refundQuota: true });
      throw error;
    }
    let released = false;
    return {
      lease,
      secret,
      release: async (releaseOptions = {}) => {
        if (released) return;
        released = true;
        await this.#coordinator.release({
          lease,
          refundQuota: releaseOptions.refundQuota ?? false
        });
      }
    };
  }

  async complete(lease: CredentialLease, outcome: CredentialOutcome): Promise<void> {
    const now = new Date();
    await this.#repository.recordOutcome(lease.credentialId, outcome, now);
    if (outcome.success || !outcome.errorCode) return;
    if (outcome.errorCode === "invalid_credential") {
      await this.#repository.updateStatus(lease.credentialId, "invalid", {
        lastError: "Provider authentication failed"
      });
      await this.#coordinator.markStatus(lease.credentialId, "invalid");
      return;
    }
    if (outcome.errorCode === "quota_exhausted") {
      await this.#repository.updateStatus(lease.credentialId, "exhausted", {
        lastError: "Provider quota exhausted"
      });
      await this.#coordinator.markStatus(lease.credentialId, "exhausted");
      return;
    }
    if (outcome.errorCode === "rate_limited") {
      const until = new Date(now.getTime() + DEFAULT_429_COOLDOWN_MS);
      await this.#repository.updateStatus(lease.credentialId, "cooldown", {
        cooldownUntil: until,
        lastError: "Provider rate limited"
      });
      await this.#coordinator.markCooldown(lease.credentialId, until, "rate_limited");
      return;
    }
    if (outcome.errorCode === "forbidden") {
      const until = new Date(now.getTime() + DEFAULT_403_COOLDOWN_MS);
      await this.#repository.updateStatus(lease.credentialId, "cooldown", {
        cooldownUntil: until,
        lastError: "Provider returned forbidden"
      });
      await this.#coordinator.markCooldown(lease.credentialId, until, "forbidden");
    }
  }

  async completeWithError(
    lease: CredentialLease,
    error: unknown,
    latencyMs: number
  ): Promise<void> {
    const failure = error instanceof ProviderError ? error.toFailure() : undefined;
    await this.complete(lease, {
      success: false,
      latencyMs,
      ...(failure?.code ? { errorCode: failure.code } : {}),
      ...(failure?.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {})
    });
  }
}
