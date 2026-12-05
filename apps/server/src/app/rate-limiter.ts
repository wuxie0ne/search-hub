interface WindowRecord {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  readonly #buckets = new Map<string, WindowRecord>();

  canConsume(
    namespace: string,
    key: string,
    limit: number,
    windowMs: number,
    now = Date.now(),
    cost = 1
  ): { allowed: boolean; remaining: number; resetAt: number } {
    const safeCost = Math.max(1, cost);
    if (safeCost > limit) {
      return { allowed: false, remaining: 0, resetAt: now + windowMs };
    }
    const bucketKey = `${namespace}:${key}`;
    const current = this.#buckets.get(bucketKey);
    if (!current || current.resetAt <= now) {
      return {
        allowed: true,
        remaining: Math.max(0, limit - safeCost),
        resetAt: now + windowMs
      };
    }
    if (current.count + safeCost > limit) {
      return { allowed: false, remaining: 0, resetAt: current.resetAt };
    }
    return {
      allowed: true,
      remaining: Math.max(0, limit - (current.count + safeCost)),
      resetAt: current.resetAt
    };
  }

  consume(
    namespace: string,
    key: string,
    limit: number,
    windowMs: number,
    now = Date.now(),
    cost = 1
  ): { allowed: boolean; remaining: number; resetAt: number } {
    const safeCost = Math.max(1, cost);
    const check = this.canConsume(namespace, key, limit, windowMs, now, safeCost);
    if (!check.allowed) return check;
    const bucketKey = `${namespace}:${key}`;
    const current = this.#buckets.get(bucketKey);
    if (!current || current.resetAt <= now) {
      this.#buckets.set(bucketKey, { count: safeCost, resetAt: now + windowMs });
    } else {
      current.count += safeCost;
    }
    return check;
  }
}
