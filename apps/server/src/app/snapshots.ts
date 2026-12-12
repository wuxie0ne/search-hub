import { randomBytes } from "node:crypto";
import type { SearchResult } from "../core/types.js";
import type { SearchAccess } from "./search-service.js";

/**
 * Bounded, in-process store for search results that an agent wants to refer back to
 * by a short, opaque handle (e.g. `searchId` + 1-based `resultIndex`) instead of
 * paying the token cost of inlining every hit.
 *
 * Guarantees:
 * - IDs are random (`randomBytes`) and carry no information themselves.
 * - Entries are scoped to the exact API token that created them; `apiTokenId`
 *   must match, including `undefined === undefined` for tokenless sessions.
 * - Reading an entry with a restricted `allowedProviders` only exposes results
 *   whose contributing providers are all inside that allow-list.
 * - Memory is bounded by both an entry count and a serialized byte ceiling, with
 *   time-based expiry; the oldest entries are evicted first.
 */
export interface SearchSnapshotOptions {
  /** Lifetime of every snapshot measured from creation. Defaults to 15 minutes. */
  readonly ttlMs?: number;
  /** Hard ceiling for the serialized size of all snapshots combined. Defaults to 8 MiB. */
  readonly maxBytes?: number;
  /** Hard ceiling for the number of live snapshots. Defaults to 500. */
  readonly maxEntries?: number;
  /** Injectable clock (epoch millis) so expiry is testable. Defaults to `Date.now`. */
  readonly now?: () => number;
}

interface SnapshotEntry {
  readonly apiTokenId: string | undefined;
  readonly results: readonly SearchResult[];
  readonly bytes: number;
  readonly expiresAt: number;
}

const DEFAULT_TTL_MS = 15 * 60_000;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 500;
const ID_BYTES = 18;
const MAX_SWEEP_PER_CALL = 64;

function cloneResult(result: SearchResult): SearchResult {
  return { ...result, providers: [...result.providers] };
}

function normalizeAllowed(allowedProviders?: readonly string[]): ReadonlySet<string> | null {
  // An empty allow-list means "unrestricted", mirroring `SearchService#capabilities`.
  return allowedProviders && allowedProviders.length > 0 ? new Set(allowedProviders) : null;
}

/**
 * Copies the highest-ranked prefix of `results` that fits the byte budget.
 * Snapshots larger than the whole budget are truncated rather than rejected, so the
 * store never holds an entry that could push it over its ceiling.
 */
function copyWithinBudget(
  results: readonly SearchResult[],
  maxBytes: number
): { results: readonly SearchResult[]; bytes: number } {
  const kept: SearchResult[] = [];
  let bytes = 2; // "[]"
  for (const result of results) {
    const copy = cloneResult(result);
    const itemBytes = Buffer.byteLength(JSON.stringify(copy), "utf8");
    const next = bytes + itemBytes + (kept.length > 0 ? 1 : 0);
    if (next > maxBytes) break;
    kept.push(copy);
    bytes = next;
  }
  return { results: kept, bytes };
}

export class SearchSnapshots {
  readonly #store = new Map<string, SnapshotEntry>();
  readonly #ttlMs: number;
  readonly #maxBytes: number;
  readonly #maxEntries: number;
  readonly #now: () => number;
  #bytes = 0;

  constructor(options: SearchSnapshotOptions = {}) {
    this.#ttlMs = Math.max(1, Math.floor(options.ttlMs ?? DEFAULT_TTL_MS));
    this.#maxBytes = Math.max(2, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES));
    this.#maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.#now = options.now ?? Date.now;
  }

  /** Stores `results` under a fresh opaque ID owned by the calling access scope. */
  create(results: readonly SearchResult[], access: SearchAccess): string {
    const now = this.#now();
    this.#sweep(now);

    const searchId = this.#newId();
    const stored = copyWithinBudget(results, this.#maxBytes);
    const entry: SnapshotEntry = {
      apiTokenId: access.apiTokenId,
      results: stored.results,
      bytes: stored.bytes,
      expiresAt: now + this.#ttlMs
    };

    this.#store.set(searchId, entry);
    this.#bytes += entry.bytes;
    this.#evict(searchId);

    return searchId;
  }

  /**
   * Returns the snapshot result at the 1-based `resultIndex`, or `undefined` when the
   * ID is unknown/expired, the index is out of range, the caller is a different token,
   * or the result came from providers outside the caller's `allowedProviders`.
   */
  get(searchId: string, resultIndex: number, access: SearchAccess): SearchResult | undefined {
    const entry = this.#store.get(searchId);
    if (!entry) return undefined;

    if (entry.expiresAt <= this.#now()) {
      this.#drop(searchId, entry);
      return undefined;
    }

    if (entry.apiTokenId !== access.apiTokenId) return undefined;
    if (!Number.isInteger(resultIndex) || resultIndex < 1) return undefined;

    const result = entry.results[resultIndex - 1];
    if (!result) return undefined;

    const allowed = normalizeAllowed(access.allowedProviders);
    if (allowed && !result.providers.every((provider) => allowed.has(provider))) {
      return undefined;
    }

    return cloneResult(result);
  }

  /** Removes a snapshot the caller owns; useful when a session or token is retired. */
  delete(searchId: string, access: SearchAccess): boolean {
    const entry = this.#store.get(searchId);
    if (!entry || entry.apiTokenId !== access.apiTokenId) return false;
    this.#drop(searchId, entry);
    return true;
  }

  /** Drops every snapshot. Intended for tests and for shutdown paths. */
  clear(): void {
    this.#store.clear();
    this.#bytes = 0;
  }

  /** Number of stored snapshots; expired entries are swept lazily on create/get. */
  get size(): number {
    return this.#store.size;
  }

  #newId(): string {
    for (let attempts = 0; attempts < 8; attempts += 1) {
      const id = randomBytes(ID_BYTES).toString("base64url");
      if (!this.#store.has(id)) return id;
    }
    // Astronomically unlikely fallback; retiring the clash keeps the loop finite.
    for (;;) {
      const id = randomBytes(32).toString("base64url");
      const clash = this.#store.get(id);
      if (!clash) return id;
      this.#drop(id, clash);
    }
  }

  /** Entries expire in insertion order (uniform TTL), so the front of the map is enough. */
  #sweep(now: number): void {
    let checked = 0;
    for (const [searchId, entry] of this.#store) {
      if (checked >= MAX_SWEEP_PER_CALL) return;
      checked += 1;
      if (entry.expiresAt > now) return;
      this.#drop(searchId, entry);
    }
  }

  #evict(keepId: string): void {
    while (
      this.#store.size > 1 &&
      (this.#bytes > this.#maxBytes || this.#store.size > this.#maxEntries)
    ) {
      if (!this.#evictOldest(keepId)) return;
    }
  }

  #evictOldest(keepId: string): boolean {
    for (const [searchId, entry] of this.#store) {
      if (searchId === keepId) continue;
      this.#drop(searchId, entry);
      return true;
    }
    return false;
  }

  #drop(searchId: string, entry: SnapshotEntry): void {
    if (!this.#store.delete(searchId)) return;
    this.#bytes = Math.max(0, this.#bytes - entry.bytes);
  }
}
