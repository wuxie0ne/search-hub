import { and, eq } from "drizzle-orm";
import { quotaWindows, type AppDatabase } from "../db/index.js";

interface WindowRecord {
  count: number;
  resetAt: number;
}

/**
 * Namespaces whose counters outlive the process (daily/monthly token quotas).
 * The persisted window keeps its original `resetAt`, so a restart resumes the
 * same window instead of restarting the counter.
 */
export const PERSISTENT_QUOTA_NAMESPACES = ["token-daily", "token-monthly"] as const;

export interface RateLimiterOptions {
  readonly persistentNamespaces?: readonly string[];
}

export class RateLimiter {
  readonly #buckets = new Map<string, WindowRecord>();
  readonly #db: AppDatabase | undefined;
  readonly #persistentNamespaces: ReadonlySet<string>;

  constructor(db?: AppDatabase, options: RateLimiterOptions = {}) {
    this.#db = db;
    this.#persistentNamespaces = new Set(
      options.persistentNamespaces ?? PERSISTENT_QUOTA_NAMESPACES
    );
  }

  #bucketKey(namespace: string, key: string): string {
    return `${namespace}:${key}`;
  }

  #persists(namespace: string): boolean {
    return this.#db !== undefined && this.#persistentNamespaces.has(namespace);
  }

  /** Returns the live window record, hydrating persisted windows from SQLite on demand. */
  #current(namespace: string, key: string, now: number): WindowRecord | undefined {
    const bucketKey = this.#bucketKey(namespace, key);
    const cached = this.#buckets.get(bucketKey);
    if (cached && cached.resetAt > now) return cached;
    if (this.#persists(namespace)) {
      const row = this.#db!.select()
        .from(quotaWindows)
        .where(and(eq(quotaWindows.namespace, namespace), eq(quotaWindows.key, key)))
        .get();
      if (row) {
        const record: WindowRecord = { count: row.count, resetAt: row.resetAt.getTime() };
        if (record.resetAt > now) {
          this.#buckets.set(bucketKey, record);
          return record;
        }
      }
    }
    if (cached) this.#buckets.delete(bucketKey);
    return undefined;
  }

  #persist(namespace: string, key: string, record: WindowRecord): void {
    if (!this.#persists(namespace)) return;
    const resetAt = new Date(record.resetAt);
    const updatedAt = new Date();
    this.#db!.insert(quotaWindows)
      .values({ namespace, key, count: record.count, resetAt, updatedAt })
      .onConflictDoUpdate({
        target: [quotaWindows.namespace, quotaWindows.key],
        set: { count: record.count, resetAt, updatedAt }
      })
      .run();
  }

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
    const current = this.#current(namespace, key, now);
    if (!current) {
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
    const current = this.#current(namespace, key, now);
    const next: WindowRecord = current
      ? { count: current.count + safeCost, resetAt: current.resetAt }
      : { count: safeCost, resetAt: now + windowMs };
    this.#buckets.set(this.#bucketKey(namespace, key), next);
    this.#persist(namespace, key, next);
    return check;
  }
}
