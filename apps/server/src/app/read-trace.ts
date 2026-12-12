/**
 * Bounded, in-memory ring of recent read-path diagnostics (search, snapshot, fetch)
 * exposed to the admin console as "what did agents search, snapshot and read recently".
 *
 * Redaction is structural, not best-effort: entries are rebuilt from an explicit
 * field allow-list, so query strings, URLs, tokens and any other caller-supplied
 * payload can never reach `list()`. Free-text fields (`status`, `errorCode`,
 * `source`) are additionally scrubbed of URL/query/login shapes. Search IDs are
 * masked on write, so the panel can correlate a read with the search that produced
 * it without leaking reusable handles.
 */
export type ReadTraceKind = "search" | "fetch" | "snapshot";

export interface ReadTraceEvent {
  readonly kind: ReadTraceKind;
  readonly requestId: string;
  readonly searchId?: string;
  readonly status: string;
  readonly latencyMs: number;
  readonly cacheHit?: boolean;
  readonly errorCode?: string;
  readonly source?: string;
}

export interface ReadTraceEntry {
  /** Monotonic insertion order; stable even after the ring wraps. */
  readonly seq: number;
  readonly time: string;
  readonly kind: ReadTraceKind;
  readonly requestId: string;
  /** Masked handle; the full `searchId` is never returned. */
  readonly searchId?: string;
  readonly status: string;
  readonly latencyMs: number;
  readonly cacheHit?: boolean;
  readonly errorCode?: string;
  readonly source?: string;
}

export interface ReadTraceOptions {
  /** Ring capacity. Defaults to 200. */
  readonly capacity?: number;
  /** Injectable clock in epoch millis, so `time` is testable. */
  readonly now?: () => number;
}

const DEFAULT_CAPACITY = 200;
const MAX_AGE_MS = 86_400_000;
const MAX_FIELD_CHARS = 48;
const KINDS: ReadonlySet<string> = new Set(["search", "fetch", "snapshot"]);
/** Field values are machine tokens: anything else (URLs, queries, prose, auth headers) is redacted. */
const SAFE_FIELD = /^[A-Za-z0-9._:-]+$/;

function scrub(value: unknown, max = MAX_FIELD_CHARS): string {
  if (typeof value !== "string") return "";
  const flat = value.trim();
  if (!flat) return "";
  if (!SAFE_FIELD.test(flat)) return "[redacted]";
  return flat.slice(0, max);
}

function maskId(value: string | undefined): string | undefined {
  const token = scrub(value, 64);
  if (!token) return undefined;
  if (token === "[redacted]") return token;
  // Short handles are hidden entirely; longer ones keep an unambiguous prefix/suffix
  // so an operator can correlate rows without seeing the full identifier.
  if (token.length <= 10) return "•".repeat(token.length);
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

function normalizeLatency(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(MAX_AGE_MS, Math.round(value)));
}

export class ReadTrace {
  readonly #capacity: number;
  readonly #ring: (ReadTraceEntry | undefined)[];
  readonly #now: () => number;
  #next = 0;
  #count = 0;
  #seq = 0;

  constructor(options: ReadTraceOptions = {}) {
    const requested = Math.floor(options.capacity ?? DEFAULT_CAPACITY);
    const capacity = Number.isFinite(requested) ? requested : DEFAULT_CAPACITY;
    this.#capacity = Math.max(1, Math.min(1_000, capacity));
    this.#ring = new Array(this.#capacity);
    this.#now = options.now ?? Date.now;
  }

  /** Records one redacted diagnostic. Malformed or unidentifiable events are dropped. */
  add(event: ReadTraceEvent): void {
    if (!event || typeof event !== "object") return;
    if (typeof event.kind !== "string" || !KINDS.has(event.kind)) return;

    const kind = event.kind as ReadTraceKind;
    const requestId = scrub(event.requestId, 64);
    if (!requestId) return;

    const errorCode = scrub(event.errorCode);
    const source = scrub(event.source);
    const searchId = maskId(event.searchId);
    const entry: ReadTraceEntry = {
      seq: this.#seq + 1,
      time: new Date(this.#now()).toISOString(),
      kind,
      requestId,
      ...(searchId ? { searchId } : {}),
      status: scrub(event.status) || "unknown",
      latencyMs: normalizeLatency(event.latencyMs),
      ...(typeof event.cacheHit === "boolean" ? { cacheHit: event.cacheHit } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(source ? { source } : {})
    };

    this.#seq = entry.seq;
    this.#ring[this.#next] = entry;
    this.#next = (this.#next + 1) % this.#capacity;
    this.#count = Math.min(this.#count + 1, this.#capacity);
  }

  /** Newest-first diagnostics. Full search IDs are never part of the result. */
  list(limit = this.#capacity): ReadTraceEntry[] {
    const requested = Number.isFinite(limit) ? Math.floor(limit) : this.#capacity;
    const size = Math.max(0, Math.min(this.#count, requested));
    const out: ReadTraceEntry[] = [];
    for (let i = 0; i < size; i += 1) {
      const index = (this.#next - 1 - i + this.#capacity * 2) % this.#capacity;
      const entry = this.#ring[index];
      if (!entry) continue;
      // Copy field-by-field so the raw search ID never leaves the ring.
      out.push({
        seq: entry.seq,
        time: entry.time,
        kind: entry.kind,
        requestId: entry.requestId,
        ...(entry.searchId ? { searchId: entry.searchId } : {}),
        status: entry.status,
        latencyMs: entry.latencyMs,
        ...(entry.cacheHit === undefined ? {} : { cacheHit: entry.cacheHit }),
        ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
        ...(entry.source ? { source: entry.source } : {})
      });
    }
    return out;
  }

  /** Drops every diagnostic; intended for tests and shutdown paths. */
  clear(): void {
    this.#ring.length = 0;
    this.#ring.length = this.#capacity;
    this.#next = 0;
    this.#count = 0;
  }

  get size(): number {
    return this.#count;
  }

  get capacity(): number {
    return this.#capacity;
  }
}
