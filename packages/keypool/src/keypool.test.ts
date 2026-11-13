import { describe, expect, it, vi } from "vitest";
import { ProviderError } from "@searchhub/provider-contract";

import {
  KeyPoolService,
  MemoryKeyPoolCoordinator,
  orderCandidates,
  type CredentialCandidate,
  type CredentialRepository,
  type CredentialStatus
} from "./index.js";

function candidate(id: string, overrides: Partial<CredentialCandidate> = {}): CredentialCandidate {
  return {
    id,
    providerId: "provider",
    alias: id,
    credentialType: "api_key",
    status: "active",
    weight: 1,
    maxConcurrency: 1,
    quotaUnit: "requests",
    ...overrides
  };
}

class Repository implements CredentialRepository {
  status = new Map<string, CredentialStatus>();
  outcomes: string[] = [];
  constructor(readonly candidates: CredentialCandidate[]) {}
  async listByProvider(): Promise<readonly CredentialCandidate[]> {
    return this.candidates;
  }
  async getSecret(id: string): Promise<string> {
    return `secret-${id}`;
  }
  async recordOutcome(id: string): Promise<void> {
    this.outcomes.push(id);
  }
  async updateStatus(id: string, status: CredentialStatus): Promise<void> {
    this.status.set(id, status);
  }
}

describe("credential ordering", () => {
  it("rotates round robin across shared cursor", () => {
    const items = [candidate("a"), candidate("b"), candidate("c")];
    expect(orderCandidates(items, "round_robin", new Date(), 1).map((item) => item.id)).toEqual([
      "b",
      "c",
      "a"
    ]);
  });

  it("prioritizes weighted credentials and quota", () => {
    const items = [
      candidate("a", { weight: 1 }),
      candidate("b", { weight: 3 }),
      candidate("c", { weight: 1, quotaRemaining: 90, monthlyQuota: 100 })
    ];
    expect(
      orderCandidates(items, "weighted_round_robin", new Date()).filter((item) => item.id === "b")
    ).toHaveLength(3);
    expect(orderCandidates(items, "quota_aware", new Date())[0]?.id).toBe("c");
  });

  it("does not choose disabled or cooling credentials", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const items = [
      candidate("disabled", { status: "disabled" }),
      candidate("cool", { cooldownUntil: new Date("2026-01-01T00:05:00Z") }),
      candidate("ok")
    ];
    expect(orderCandidates(items, "round_robin", now).map((item) => item.id)).toEqual(["ok"]);
  });

  it("recovers cooldown and exhausted credentials after their reset times", () => {
    const now = new Date("2026-01-01T00:10:00Z");
    const items = [
      candidate("cooldown", {
        status: "cooldown",
        cooldownUntil: new Date("2026-01-01T00:05:00Z")
      }),
      candidate("exhausted", {
        status: "exhausted",
        quotaResetAt: new Date("2026-01-01T00:05:00Z")
      })
    ];
    expect(orderCandidates(items, "round_robin", now).map((item) => item.id)).toEqual([
      "cooldown",
      "exhausted"
    ]);
  });
});

describe("KeyPoolService", () => {
  it("coordinates RPM and concurrency across service instances", async () => {
    const coordinator = new MemoryKeyPoolCoordinator();
    const repository = new Repository([candidate("a", { rpmLimit: 1 })]);
    const firstInstance = new KeyPoolService(repository, coordinator);
    const secondInstance = new KeyPoolService(repository, coordinator);
    const first = await firstInstance.acquire({
      providerId: "provider",
      strategy: "round_robin",
      leaseId: "one"
    });
    const blocked = await secondInstance.acquire({
      providerId: "provider",
      strategy: "round_robin",
      leaseId: "two"
    });
    expect(first?.secret).toBe("secret-a");
    expect(blocked).toBeNull();
    await first?.release();
  });

  it("enforces max concurrency and recovers an expired lease", async () => {
    const coordinator = new MemoryKeyPoolCoordinator();
    const repository = new Repository([candidate("a", { maxConcurrency: 1, rpmLimit: 10 })]);
    const service = new KeyPoolService(repository, coordinator);
    const lease = await service.acquire({
      providerId: "provider",
      strategy: "round_robin",
      leaseId: "one",
      ttlMs: 1
    });
    expect(lease).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await expect(
      service.acquire({
        providerId: "provider",
        strategy: "round_robin",
        leaseId: "two",
        ttlMs: 10
      })
    ).resolves.not.toBeNull();
  });

  it("maps 401, 403, 402, 429, and timeout to different credential effects", async () => {
    const coordinator = new MemoryKeyPoolCoordinator();
    const repository = new Repository([candidate("a")]);
    const service = new KeyPoolService(repository, coordinator);
    const acquired = await service.acquire({
      providerId: "provider",
      strategy: "round_robin",
      leaseId: "one"
    });
    expect(acquired).not.toBeNull();
    await service.completeWithError(
      acquired!.lease,
      new ProviderError({
        code: "invalid_credential",
        message: "bad",
        retryable: false,
        affectsCredential: true
      }),
      10
    );
    expect(repository.status.get("a")).toBe("invalid");

    repository.status.clear();
    await service.complete(acquired!.lease, {
      success: false,
      latencyMs: 10,
      errorCode: "rate_limited"
    });
    expect(repository.status.get("a")).toBe("cooldown");
    repository.status.clear();
    await service.complete(acquired!.lease, {
      success: false,
      latencyMs: 10,
      errorCode: "quota_exhausted"
    });
    expect(repository.status.get("a")).toBe("exhausted");
    repository.status.clear();
    await service.complete(acquired!.lease, {
      success: false,
      latencyMs: 10,
      errorCode: "timeout"
    });
    expect(repository.status.get("a")).toBeUndefined();
  });

  it("enforces daily and monthly quotas and exposes process-local usage", async () => {
    const coordinator = new MemoryKeyPoolCoordinator();
    const repository = new Repository([
      candidate("a", { rpmLimit: 10, dailyQuota: 1, monthlyQuota: 1 })
    ]);
    const service = new KeyPoolService(repository, coordinator);
    const now = new Date("2026-01-01T12:00:00Z");
    const first = await service.acquire({
      providerId: "provider",
      strategy: "round_robin",
      leaseId: "one",
      now
    });
    expect(first).not.toBeNull();
    expect(coordinator.usageFor("a", now)).toEqual({
      rpmUsed: 1,
      dailyUsed: 1,
      monthlyUsed: 1,
      inflight: 1
    });
    await first?.release();
    await expect(
      service.acquire({
        providerId: "provider",
        strategy: "round_robin",
        leaseId: "two",
        now
      })
    ).resolves.toBeNull();
  });

  it("refunds reserved quota when a secret cannot be loaded", async () => {
    const coordinator = new MemoryKeyPoolCoordinator();
    const repository = new Repository([candidate("a", { rpmLimit: 10, dailyQuota: 2 })]);
    repository.getSecret = async () => {
      throw new Error("decrypt failed");
    };
    const service = new KeyPoolService(repository, coordinator);
    await expect(
      service.acquire({
        providerId: "provider",
        strategy: "round_robin",
        leaseId: "failed",
        now: new Date("2026-01-01T12:00:00Z")
      })
    ).rejects.toThrow("decrypt failed");
    expect(coordinator.usageFor("a", new Date("2026-01-01T12:00:00Z"))).toMatchObject({
      dailyUsed: 0,
      monthlyUsed: 0,
      inflight: 0
    });
  });

  it("releases without allowing double release", async () => {
    const coordinator = new MemoryKeyPoolCoordinator();
    const release = vi.spyOn(coordinator, "release");
    const service = new KeyPoolService(new Repository([candidate("a")]), coordinator);
    const acquired = await service.acquire({
      providerId: "provider",
      strategy: "round_robin",
      leaseId: "one"
    });
    await acquired?.release();
    await acquired?.release();
    expect(release).toHaveBeenCalledOnce();
  });
});
