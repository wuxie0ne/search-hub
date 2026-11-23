interface WindowRecord {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  readonly #buckets = new Map<string, WindowRecord>();

  consume(
    namespace: string,
    key: string,
    limit: number,
    windowMs: number,
    now = Date.now()
  ): { allowed: boolean; remaining: number; resetAt: number } {
    const bucketKey = `${namespace}:${key}`;
    const current = this.#buckets.get(bucketKey);
    if (!current || current.resetAt <= now) {
      const resetAt = now + windowMs;
      this.#buckets.set(bucketKey, { count: 1, resetAt });
      return { allowed: true, remaining: Math.max(0, limit - 1), resetAt };
    }
    if (current.count >= limit) {
      return { allowed: false, remaining: 0, resetAt: current.resetAt };
    }
    current.count += 1;
    return {
      allowed: true,
      remaining: Math.max(0, limit - current.count),
      resetAt: current.resetAt
    };
  }
}
