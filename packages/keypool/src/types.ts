export const CredentialStatuses = [
  "active",
  "testing",
  "cooldown",
  "exhausted",
  "invalid",
  "disabled"
] as const;
export type CredentialStatus = (typeof CredentialStatuses)[number];

export const RotationStrategies = [
  "round_robin",
  "weighted_round_robin",
  "weighted_random",
  "least_used",
  "quota_aware",
  "manual_priority"
] as const;
export type RotationStrategy = (typeof RotationStrategies)[number];

export interface CredentialCandidate {
  readonly id: string;
  readonly providerId: string;
  readonly alias: string;
  readonly credentialType: string;
  readonly status: CredentialStatus;
  readonly weight: number;
  readonly priority?: number;
  readonly rpmLimit?: number;
  readonly maxConcurrency: number;
  readonly dailyQuota?: number;
  readonly monthlyQuota?: number;
  readonly quotaUnit: string;
  readonly quotaRemaining?: number;
  readonly cooldownUntil?: Date;
  readonly quotaResetAt?: Date;
  readonly requestsToday?: number;
  readonly requestsThisMonth?: number;
  readonly lastUsedAt?: Date;
}

export interface CredentialLease {
  readonly leaseId: string;
  readonly credentialId: string;
  readonly providerId: string;
  readonly alias: string;
  readonly credentialType: string;
  readonly quotaUnit: string;
  readonly expiresAt: number;
}

export interface CredentialOutcome {
  readonly success: boolean;
  readonly latencyMs: number;
  readonly errorCode?: string;
  readonly httpStatus?: number;
  readonly quotaConsumed?: number;
  readonly estimatedCost?: number;
}

export interface CredentialRepository {
  listByProvider(providerId: string, now: Date): Promise<readonly CredentialCandidate[]>;
  getSecret(credentialId: string): Promise<string>;
  recordOutcome(credentialId: string, outcome: CredentialOutcome, occurredAt: Date): Promise<void>;
  updateStatus(
    credentialId: string,
    status: CredentialStatus,
    options?: { cooldownUntil?: Date; quotaResetAt?: Date; lastError?: string }
  ): Promise<void>;
}

export interface AcquireInput {
  readonly providerId: string;
  readonly strategy: RotationStrategy;
  readonly leaseId: string;
  readonly ttlMs: number;
  readonly now: Date;
}

export interface ReleaseInput {
  readonly lease: CredentialLease;
  readonly refundQuota: boolean;
}

export interface KeyPoolCoordinator {
  acquire(
    input: AcquireInput,
    candidates: readonly CredentialCandidate[]
  ): Promise<CredentialLease | null>;
  release(input: ReleaseInput): Promise<void>;
  markCooldown(credentialId: string, until: Date, reason: string): Promise<void>;
  markStatus(credentialId: string, status: CredentialStatus, until?: Date): Promise<void>;
}

export interface AcquiredCredential {
  readonly lease: CredentialLease;
  readonly secret: string;
  release(options?: { refundQuota?: boolean }): Promise<void>;
}
