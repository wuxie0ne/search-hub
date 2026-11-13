import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { RedisKeyPoolCoordinator } from "./redis-coordinator.js";
import type { CredentialCandidate } from "./types.js";

const redisUrl = process.env.TEST_REDIS_URL;
const suite = redisUrl ? describe : describe.skip;
let firstRedis: Redis;
let secondRedis: Redis;

suite("RedisKeyPoolCoordinator", () => {
  beforeAll(() => {
    firstRedis = new Redis(redisUrl!, { maxRetriesPerRequest: 1 });
    secondRedis = new Redis(redisUrl!, { maxRetriesPerRequest: 1 });
  });
  afterAll(async () => {
    await firstRedis.quit();
    await secondRedis.quit();
  });

  it("atomically shares concurrency and RPM across instances", async () => {
    const providerId = `integration-${randomUUID()}`;
    const candidate: CredentialCandidate = {
      id: `credential-${randomUUID()}`,
      providerId,
      alias: "integration",
      credentialType: "api_key",
      status: "active",
      weight: 1,
      rpmLimit: 1,
      maxConcurrency: 1,
      quotaUnit: "requests"
    };
    const now = new Date();
    const first = new RedisKeyPoolCoordinator(firstRedis).acquire(
      {
        providerId,
        strategy: "round_robin",
        leaseId: randomUUID(),
        ttlMs: 5_000,
        now
      },
      [candidate]
    );
    const second = new RedisKeyPoolCoordinator(secondRedis).acquire(
      {
        providerId,
        strategy: "round_robin",
        leaseId: randomUUID(),
        ttlMs: 5_000,
        now
      },
      [candidate]
    );
    const [lease, blocked] = await Promise.all([first, second]);
    expect(Boolean(lease) !== Boolean(blocked)).toBe(true);
  });
});
