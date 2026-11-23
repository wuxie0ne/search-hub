interface CacheEntry<T> {
  readonly value: T;
  readonly expiresAt: number;
}

export class TtlCache {
  readonly #store = new Map<string, CacheEntry<unknown>>();
  readonly #maxEntries: number;

  constructor(maxEntries = 1_000) {
    this.#maxEntries = maxEntries;
  }

  get<T>(key: string, now = Date.now()): T | undefined {
    const entry = this.#store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.#store.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  set<T>(key: string, value: T, ttlSeconds: number, now = Date.now()): void {
    if (ttlSeconds <= 0) return;
    if (this.#store.size >= this.#maxEntries && !this.#store.has(key)) {
      const oldest = this.#store.keys().next().value;
      if (oldest !== undefined) this.#store.delete(oldest);
    }
    this.#store.set(key, { value, expiresAt: now + ttlSeconds * 1_000 });
  }

  clear(): void {
    this.#store.clear();
  }
}
