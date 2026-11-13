export interface RateLimitResult {
  readonly allowed: boolean;
  readonly count: number;
  readonly remaining: number;
  readonly resetAt: number;
}

export interface RateLimiter {
  consume(
    scope: string,
    identity: string,
    limit: number,
    windowMs: number
  ): Promise<RateLimitResult>;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

export class MemoryRateLimiter implements RateLimiter {
  readonly #buckets = new Map<string, RateBucket>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  async consume(
    scope: string,
    identity: string,
    limit: number,
    windowMs: number
  ): Promise<RateLimitResult> {
    if (limit <= 0) throw new Error("Rate limit must be positive");
    if (windowMs <= 0) throw new Error("Rate limit window must be positive");
    const now = this.#now();
    const bucketIndex = Math.floor(now / windowMs);
    const resetAt = (bucketIndex + 1) * windowMs;
    const key = `${scope}:${identity}:${bucketIndex}`;
    const existing = this.#buckets.get(key);
    const count = (existing?.resetAt === resetAt ? existing.count : 0) + 1;
    this.#buckets.set(key, { count, resetAt });
    this.prune(now);
    return {
      allowed: count <= limit,
      count,
      remaining: Math.max(0, limit - count),
      resetAt
    };
  }

  reset(): void {
    this.#buckets.clear();
  }

  private prune(now: number): void {
    for (const [key, bucket] of this.#buckets) {
      if (bucket.resetAt <= now) this.#buckets.delete(key);
    }
  }
}

interface CacheEntry {
  readonly value: unknown;
  readonly expiresAt: number;
}

export class MemoryTtlCache {
  readonly #entries = new Map<string, CacheEntry>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  async get<T>(key: string): Promise<T | undefined> {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.#now()) {
      this.#entries.delete(key);
      return undefined;
    }
    return structuredClone(entry.value) as T;
  }

  async set<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) {
      this.#entries.delete(key);
      return;
    }
    const now = this.#now();
    this.prune(now);
    this.#entries.set(key, {
      value: structuredClone(value),
      expiresAt: now + ttlSeconds * 1_000
    });
  }

  async delete(key: string): Promise<void> {
    this.#entries.delete(key);
  }

  clear(): void {
    this.#entries.clear();
  }

  private prune(now: number): void {
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt <= now) this.#entries.delete(key);
    }
  }
}
