import { estimateBytes } from "./cache-size.js";
export { estimateBytes } from "./cache-size.js";
export interface TtlCacheOptions {
  /** Maximum number of resident entries. Defaults to 1_000. */
  readonly maxEntries?: number;
  /** Maximum total estimated bytes. Defaults to 32 MiB. Use `Infinity` to disable. */
  readonly maxBytes?: number;
  /** Maximum estimated bytes for a single entry. Defaults to `maxBytes`. */
  readonly maxEntryBytes?: number;
  /** Lazy sweep cadence in milliseconds. `0` disables automatic sweeps. */
  readonly sweepIntervalMs?: number;
  /** Approximate value size estimator. Defaults to `estimateBytes`. */
  readonly sizeOf?: (value: unknown) => number;
  /** Injectable clock, primarily for deterministic tests. */
  readonly now?: () => number;
}

export interface TtlCacheStats {
  readonly entries: number;
  readonly bytes: number;
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly maxEntryBytes: number;
  readonly inflight: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly expired: number;
  readonly coalesced: number;
  readonly abandoned: number;
}

export interface TtlCacheLoadResult<T> {
  readonly value: T;
  readonly cacheHit: boolean;
}

interface CacheEntry {
  readonly value: unknown;
  readonly expiresAt: number;
  readonly bytes: number;
}

interface InflightRecord {
  readonly controller: AbortController;
  readonly promise: Promise<unknown>;
  waiters: number;
  abandoned: boolean;
  settled: boolean;
}

const DEFAULT_MAX_ENTRIES = 1_000;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_SWEEP_INTERVAL_MS = 30_000;
function normalizeLimit(value: number): number {
  if (!Number.isFinite(value)) return value > 0 ? Number.POSITIVE_INFINITY : 0;
  return Math.max(0, Math.floor(value));
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const error = new Error(
    "The operation was aborted",
    reason === undefined ? undefined : { cause: reason }
  );
  error.name = "AbortError";
  return error;
}

export class TtlCache {
  readonly #store = new Map<string, CacheEntry>();
  readonly #inflight = new Map<string, InflightRecord>();
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #maxEntryBytes: number;
  readonly #sweepIntervalMs: number;
  readonly #sizeOf: (value: unknown) => number;
  readonly #now: () => number;

  #bytes = 0;
  #lastSweepAt: number;
  #hits = 0;
  #misses = 0;
  #evictions = 0;
  #expired = 0;
  #coalesced = 0;
  #abandoned = 0;

  constructor(maxEntriesOrOptions: number | TtlCacheOptions = DEFAULT_MAX_ENTRIES) {
    const options: TtlCacheOptions =
      typeof maxEntriesOrOptions === "number"
        ? { maxEntries: maxEntriesOrOptions }
        : maxEntriesOrOptions;
    this.#maxEntries = normalizeLimit(options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.#maxBytes = normalizeLimit(options.maxBytes ?? DEFAULT_MAX_BYTES);
    this.#maxEntryBytes = normalizeLimit(options.maxEntryBytes ?? this.#maxBytes);
    this.#sweepIntervalMs = normalizeLimit(options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);
    this.#sizeOf = options.sizeOf ?? estimateBytes;
    this.#now = options.now ?? Date.now;
    this.#lastSweepAt = this.#now();
  }

  get size(): number {
    return this.#store.size;
  }

  get bytes(): number {
    return this.#bytes;
  }

  get<T>(key: string, now = this.#now()): T | undefined {
    this.#maybeSweep(now);
    const entry = this.#read(key, now);
    return entry ? (entry.value as T) : undefined;
  }

  set<T>(key: string, value: T, ttlSeconds: number, now = this.#now()): void {
    this.#maybeSweep(now);
    this.#write(key, value, ttlSeconds, now);
  }

  delete(key: string): boolean {
    const entry = this.#store.get(key);
    if (!entry) return false;
    this.#store.delete(key);
    this.#bytes = Math.max(0, this.#bytes - entry.bytes);
    return true;
  }

  clear(): void {
    for (const record of this.#inflight.values()) {
      record.abandoned = true;
      record.controller.abort(toAbortError(undefined));
    }
    this.#inflight.clear();
    this.#store.clear();
    this.#bytes = 0;
    this.#lastSweepAt = this.#now();
  }

  /** Removes expired entries eagerly and returns how many were evicted. */
  sweep(now = this.#now()): number {
    let removed = 0;
    for (const [key, entry] of this.#store) {
      if (entry.expiresAt <= now) {
        this.#store.delete(key);
        this.#bytes = Math.max(0, this.#bytes - entry.bytes);
        removed += 1;
      }
    }
    this.#expired += removed;
    this.#lastSweepAt = now;
    return removed;
  }

  stats(): TtlCacheStats {
    return {
      entries: this.#store.size,
      bytes: this.#bytes,
      maxEntries: this.#maxEntries,
      maxBytes: this.#maxBytes,
      maxEntryBytes: this.#maxEntryBytes,
      inflight: this.#inflight.size,
      hits: this.#hits,
      misses: this.#misses,
      evictions: this.#evictions,
      expired: this.#expired,
      coalesced: this.#coalesced,
      abandoned: this.#abandoned
    };
  }

  /**
   * Reads through the cache with per-key request coalescing.
   *
   * Concurrent callers share one loader invocation. Each caller is independently
   * cancellable through its own `signal`; the shared loader signal is aborted
   * only once every waiter has gone away, and an abandoned load is never cached.
   */
  async load<T>(
    key: string,
    ttlSeconds: number,
    loader: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    refresh = false
  ): Promise<TtlCacheLoadResult<T>> {
    const now = this.#now();
    this.#maybeSweep(now);

    if (signal?.aborted === true) throw toAbortError(signal.reason);

    const existingFlight = this.#inflight.get(key);
    if (existingFlight) {
      this.#coalesced += 1;
      return this.#awaitFlight<T>(key, existingFlight, signal);
    }

    if (!refresh) {
      const entry = this.#read(key, now);
      if (entry) return { value: entry.value as T, cacheHit: true };
    } else {
      this.#misses += 1;
    }

    const controller = new AbortController();
    const promise = (async () => loader(controller.signal))();
    const record: InflightRecord = {
      controller,
      promise,
      waiters: 0,
      abandoned: false,
      settled: false
    };
    this.#inflight.set(key, record);

    void promise.then(
      (value) => {
        record.settled = true;
        this.#releaseFlight(key, record);
        if (!record.abandoned && ttlSeconds > 0) {
          this.#write(key, value, ttlSeconds, this.#now());
        }
      },
      () => {
        record.settled = true;
        this.#releaseFlight(key, record);
      }
    );

    return this.#awaitFlight<T>(key, record, signal);
  }

  #awaitFlight<T>(
    key: string,
    flight: InflightRecord,
    signal?: AbortSignal
  ): Promise<TtlCacheLoadResult<T>> {
    flight.waiters += 1;

    return new Promise<TtlCacheLoadResult<T>>((resolve, reject) => {
      let finished = false;
      let onAbort = (): void => undefined;

      const settleWaiter = (): boolean => {
        if (finished) return false;
        finished = true;
        if (signal) signal.removeEventListener("abort", onAbort);
        flight.waiters = Math.max(0, flight.waiters - 1);
        return true;
      };

      onAbort = () => {
        if (flight.settled) return;
        if (!settleWaiter()) return;
        this.#abandonFlight(key, flight);
        reject(toAbortError(signal?.reason));
      };

      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      void flight.promise.then(
        (value) => {
          if (!settleWaiter()) return;
          resolve({ value: value as T, cacheHit: false });
        },
        (error: unknown) => {
          if (!settleWaiter()) return;
          reject(error);
        }
      );
    });
  }

  #abandonFlight(key: string, flight: InflightRecord): void {
    if (flight.settled || flight.waiters > 0) return;
    flight.abandoned = true;
    this.#abandoned += 1;
    this.#releaseFlight(key, flight);
    flight.controller.abort(toAbortError(undefined));
  }

  #releaseFlight(key: string, flight: InflightRecord): void {
    if (this.#inflight.get(key) === flight) this.#inflight.delete(key);
  }

  #maybeSweep(now: number): void {
    if (this.#sweepIntervalMs <= 0) return;
    if (now - this.#lastSweepAt < this.#sweepIntervalMs) return;
    this.sweep(now);
  }

  #read(key: string, now: number): CacheEntry | undefined {
    const entry = this.#store.get(key);
    if (!entry) {
      this.#misses += 1;
      return undefined;
    }
    if (entry.expiresAt <= now) {
      this.#store.delete(key);
      this.#bytes = Math.max(0, this.#bytes - entry.bytes);
      this.#expired += 1;
      this.#misses += 1;
      return undefined;
    }
    // Touch for LRU recency.
    this.#store.delete(key);
    this.#store.set(key, entry);
    this.#hits += 1;
    return entry;
  }

  #write(key: string, value: unknown, ttlSeconds: number, now: number): boolean {
    if (!(ttlSeconds > 0)) return false;
    if (this.#maxEntries <= 0 || this.#maxBytes <= 0) return false;

    const bytes = this.#measure(key, value);
    if (bytes > this.#maxBytes || bytes > this.#maxEntryBytes) return false;

    const existing = this.#store.get(key);
    if (existing) {
      this.#store.delete(key);
      this.#bytes = Math.max(0, this.#bytes - existing.bytes);
    }

    while (
      this.#store.size > 0 &&
      (this.#store.size >= this.#maxEntries || this.#bytes + bytes > this.#maxBytes)
    ) {
      const victimKey = this.#store.keys().next().value;
      if (victimKey === undefined) break;
      const victim = this.#store.get(victimKey);
      this.#store.delete(victimKey);
      if (victim) this.#bytes = Math.max(0, this.#bytes - victim.bytes);
      this.#evictions += 1;
    }

    if (this.#bytes + bytes > this.#maxBytes) return false;

    this.#store.set(key, { value, expiresAt: now + ttlSeconds * 1_000, bytes });
    this.#bytes += bytes;
    return true;
  }

  #measure(key: string, value: unknown): number {
    const keyBytes = Buffer.byteLength(key);
    let valueBytes: number;
    try {
      valueBytes = this.#sizeOf(value);
    } catch {
      valueBytes = 4_096;
    }
    if (Number.isNaN(valueBytes) || valueBytes < 0) valueBytes = 0;
    if (!Number.isFinite(valueBytes)) valueBytes = Number.MAX_SAFE_INTEGER;
    return keyBytes + Math.floor(valueBytes);
  }
}
