import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";

import type { CircuitCoordinator, RouterSearchResult, SearchCache } from "@searchhub/router";

export function createRedis(url: string): Redis {
  return new Redis(url, {
    maxRetriesPerRequest: 2,
    connectTimeout: 5_000,
    enableReadyCheck: true,
    retryStrategy: (attempt) => Math.min(attempt * 100, 2_000)
  });
}

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly count: number;
  readonly remaining: number;
  readonly resetAt: number;
}

const RATE_LIMIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
local ttl = redis.call('PTTL', KEYS[1])
return {count, ttl}
`;

export class RedisRateLimiter {
  readonly #redis: Redis;
  constructor(redis: Redis) {
    this.#redis = redis;
  }
  async consume(
    scope: string,
    identity: string,
    limit: number,
    windowMs: number
  ): Promise<RateLimitResult> {
    if (limit <= 0) throw new Error("Rate limit must be positive");
    const bucket = Math.floor(Date.now() / windowMs);
    const key = `searchhub:ratelimit:${scope}:${identity}:${bucket}`;
    const [count, ttl] = (await this.#redis.eval(
      RATE_LIMIT_SCRIPT,
      1,
      key,
      String(limit),
      String(windowMs)
    )) as [number, number];
    return {
      allowed: count <= limit,
      count,
      remaining: Math.max(0, limit - count),
      resetAt: Date.now() + Math.max(ttl, 0)
    };
  }
}

export class RedisSearchCache implements SearchCache {
  readonly #redis: Redis;
  constructor(redis: Redis) {
    this.#redis = redis;
  }
  async get(key: string): Promise<RouterSearchResult | undefined> {
    const value = await this.#redis.get(`searchhub:cache:search:${key}`);
    if (!value) return undefined;
    try {
      return JSON.parse(value) as RouterSearchResult;
    } catch {
      await this.#redis.del(`searchhub:cache:search:${key}`);
      return undefined;
    }
  }
  async set(key: string, value: RouterSearchResult, ttlSeconds: number): Promise<void> {
    await this.#redis.set(`searchhub:cache:search:${key}`, JSON.stringify(value), "EX", ttlSeconds);
  }
}

const CIRCUIT_FAILURE_SCRIPT = `
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
redis.call('ZADD', KEYS[1], now, ARGV[4])
redis.call('PEXPIRE', KEYS[1], window)
local failures = redis.call('ZCARD', KEYS[1])
if failures >= tonumber(ARGV[3]) then
  redis.call('SET', KEYS[2], '1', 'PX', tonumber(ARGV[5]))
end
return failures
`;

export class RedisCircuitCoordinator implements CircuitCoordinator {
  readonly #redis: Redis;
  readonly #threshold: number;
  readonly #windowMs: number;
  readonly #openMs: number;
  constructor(
    redis: Redis,
    options: { failureThreshold?: number; failureWindowMs?: number; openMs?: number } = {}
  ) {
    this.#redis = redis;
    this.#threshold = options.failureThreshold ?? 5;
    this.#windowMs = options.failureWindowMs ?? 60_000;
    this.#openMs = options.openMs ?? 30_000;
  }
  async allow(providerId: string): Promise<boolean> {
    return (await this.#redis.exists(`searchhub:provider:${providerId}:circuit:open`)) === 0;
  }
  async success(providerId: string): Promise<void> {
    await this.#redis.del(
      `searchhub:provider:${providerId}:circuit:open`,
      `searchhub:provider:${providerId}:circuit:failures`
    );
  }
  async failure(providerId: string, now: number): Promise<void> {
    await this.#redis.eval(
      CIRCUIT_FAILURE_SCRIPT,
      2,
      `searchhub:provider:${providerId}:circuit:failures`,
      `searchhub:provider:${providerId}:circuit:open`,
      String(now),
      String(this.#windowMs),
      String(this.#threshold),
      randomUUID(),
      String(this.#openMs)
    );
  }
}
