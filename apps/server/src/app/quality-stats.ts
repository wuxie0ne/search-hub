import { adapterCalls, countCalls } from "./attempts.js";
import { createHmac, randomBytes } from "node:crypto";
import type { AttemptRecord, FetchQualityNote, SearchResult } from "../core/types.js";
/** Bounded rolling quality diagnostics: queries/scopes are HMAC-hashed; URLs/hosts are never stored. */
export interface QualitySearchInput {
  readonly query: string;
  readonly scope: string;
  readonly status: string;
  readonly latencyMs: number;
  readonly cacheHit: boolean;
  readonly attempts: readonly AttemptRecord[];
  readonly results: readonly SearchResult[];
  readonly deduplicatedCount: number;
}
export interface QualityReadInput {
  readonly url: string;
  readonly qualityNotes?: readonly FetchQualityNote[] | undefined;
  readonly failed: boolean;
  readonly cacheHit: boolean;
  readonly length: number;
}
export type QualitySnapshotSource = "miss" | "provider" | "fetch";
export type SearchOutcome = "success" | "partial" | "empty" | "failure";
export interface QualityCount {
  readonly code: string;
  readonly count: number;
}
export interface QualitySummary {
  readonly generatedAt: string;
  readonly capacity: number;
  readonly sampled: number;
  readonly searches: {
    readonly total: number;
    readonly success: number;
    readonly partial: number;
    readonly empty: number;
    readonly failure: number;
    readonly cacheHits: number;
    readonly cacheHitRate: number;
    readonly repeated: number;
    readonly similar: number;
    readonly attempts: number;
    readonly retries: number;
    readonly refinements: number;
    readonly attemptFailures: number;
    readonly avgResults: number;
    readonly deduplicated: number;
    readonly avgLatencyMs: number;
    readonly p95LatencyMs: number;
  };
  readonly reads: {
    readonly total: number;
    readonly failed: number;
    readonly cacheHits: number;
    readonly empty: number;
    readonly problemNotes: number;
    readonly avgLength: number;
    readonly problemCodes: readonly QualityCount[];
  };
  readonly snapshots: {
    readonly total: number;
    readonly miss: number;
    readonly provider: number;
    readonly fetch: number;
  };
  readonly attemptCodes: readonly QualityCount[];
}

interface Event {
  seq: number;
  kind: "search" | "read" | "snapshot";
  cacheHit: boolean;
  latencyMs: number;
  outcome?: SearchOutcome;
  repeated?: boolean;
  similar?: boolean;
  results?: number;
  deduplicated?: number;
  attempts?: number;
  retries?: number;
  refinements?: number;
  failures?: number;
  codes?: readonly string[];
  failed?: boolean;
  length?: number;
  source?: QualitySnapshotSource;
}
type AttemptWithRefinement = AttemptRecord & { readonly refinement?: boolean };

const DEFAULT_CAPACITY = 200;
const REPEAT_WINDOW_MS = 5 * 60_000;
const MAX_HASHES = 512;
const MAX_CODES = 8;
const MAX_ATTEMPTS = 64;
const SAFE_TOKEN = /^[A-Za-z0-9._:-]{1,40}$/;
const SAFE_CODE = /^[A-Za-z0-9._-]{1,32}$/;
const SOURCES: ReadonlySet<string> = new Set(["miss", "provider", "fetch"]);
const SUM_KEYS = [
  "attempts",
  "retries",
  "refinements",
  "failures",
  "results",
  "deduplicated"
] as const;

function finite(value: unknown, max = 600_000): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(max, Math.round(value)));
}
/** Machine tokens only; prose, URLs and query text collapse to `other`. */
function codeOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const code = value.trim();
  return code ? (SAFE_CODE.test(code) ? code : "other") : undefined;
}
function outcomeOf(
  status: string,
  results: number,
  attempts: readonly AttemptRecord[]
): SearchOutcome {
  const token = typeof status === "string" ? status.trim().toLowerCase() : "";
  if (token === "partial") return "partial";
  if (token === "failure" || token === "failed" || token === "error") return "failure";
  if (results > 0) return "success";
  return attempts.length > 0 &&
    attempts.every((a) => a.status === "failure" || a.status === "timeout")
    ? "failure"
    : "empty";
}
function tally(counts: Map<string, number>): QualityCount[] {
  return [...counts]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}
function p95(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
}
/** Sorted, de-duplicated word bag: a stable "similar query" signal without keeping the text. */
function words(query: string): string {
  const text = typeof query === "string" ? query.toLowerCase() : "";
  return text
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .sort()
    .slice(0, 32)
    .join(" ");
}
function pushCode(codes: string[], code: string | undefined): void {
  if (code && codes.length < MAX_CODES && !codes.includes(code)) codes.push(code);
}
export class QualityStats {
  readonly #capacity: number;
  readonly #ring: (Event | undefined)[];
  readonly #now: () => number;
  readonly #key: string;
  /** Query hashes -> last-seen epoch millis; bounded to MAX_HASHES. */
  readonly #hashes = new Map<string, number>();
  #next = 0;
  #count = 0;
  #seq = 0;

  constructor(options: { capacity?: number; now?: () => number; key?: string } = {}) {
    const requested = Math.floor(options.capacity ?? DEFAULT_CAPACITY);
    this.#capacity = Math.max(
      1,
      Math.min(2_000, Number.isFinite(requested) ? requested : DEFAULT_CAPACITY)
    );
    this.#ring = new Array(this.#capacity);
    this.#now = options.now ?? Date.now;
    this.#key = options.key ?? randomBytes(16).toString("hex");
  }
  search(input: QualitySearchInput): void {
    const now = this.#now();
    const attempts = Array.isArray(input.attempts) ? input.attempts.slice(0, MAX_ATTEMPTS) : [];
    const results = Array.isArray(input.results) ? input.results.length : 0;
    const scope = (input.scope ?? "").trim();
    const scopeKey = this.#hash(scope);
    const flat = (input.query ?? "").trim().replace(/\s+/g, " ").toLowerCase();
    const exact = this.#hash(`${scopeKey}\u0000${flat}`);
    const bag = words(input.query);
    const similarKey = bag ? this.#hash(`bag:${scopeKey}\u0000${bag}`) : exact;
    const repeated = this.#seen(exact, now);
    const similar = !repeated && similarKey !== exact && this.#seen(similarKey, now);
    this.#remember(exact, now);
    this.#remember(similarKey, now);
    const codes: string[] = [];
    let failures = 0,
      retries = 0,
      refinements = 0;
    attempts.forEach((attempt, index) => {
      if (!adapterCalls(attempt)) return;
      if (attempt.phase ? attempt.phase !== "primary" : index > 0) retries += 1;
      if (attempt.cancelReason || attempt.status === "skipped") return;
      if ((attempt as AttemptWithRefinement).refinement === true) refinements += 1;
      if (attempt.status === "failure" || attempt.status === "timeout" || attempt.errorCode) {
        failures += 1;
        pushCode(codes, codeOf(attempt.errorCode) ?? attempt.status);
      }
    });
    this.#push({
      kind: "search",
      cacheHit: input.cacheHit === true,
      latencyMs: finite(input.latencyMs),
      outcome: outcomeOf(input.status, results, attempts),
      repeated,
      similar,
      results,
      deduplicated: finite(input.deduplicatedCount, 1_000_000),
      attempts: countCalls(attempts),
      retries,
      refinements,
      failures,
      codes
    });
  }
  /** `url` exists for producer symmetry only; it is never read, hashed or stored. */
  read(input: QualityReadInput): void {
    const codes: string[] = [];
    for (const note of Array.isArray(input.qualityNotes) ? input.qualityNotes : [])
      pushCode(codes, codeOf(note?.code));
    const length = finite(input.length, 100_000_000);
    this.#push({
      kind: "read",
      cacheHit: input.cacheHit === true,
      latencyMs: 0,
      failed: input.failed === true,
      length,
      codes
    });
  }
  snapshot(source: QualitySnapshotSource): void {
    if (!SOURCES.has(source)) return;
    this.#push({ kind: "snapshot", cacheHit: false, latencyMs: 0, source });
  }
  summary(): QualitySummary {
    const outcome: Record<SearchOutcome, number> = { success: 0, partial: 0, empty: 0, failure: 0 };
    const lat: number[] = [];
    const attemptCodes = new Map<string, number>(),
      readCodes = new Map<string, number>();
    const snapshots = { miss: 0, provider: 0, fetch: 0 };
    const sums: Record<(typeof SUM_KEYS)[number], number> = {
      attempts: 0,
      retries: 0,
      refinements: 0,
      failures: 0,
      results: 0,
      deduplicated: 0
    };
    let searches = 0,
      cacheHits = 0,
      repeated = 0,
      similar = 0;
    let reads = 0,
      readFailed = 0,
      readCache = 0,
      readEmpty = 0,
      readNotes = 0,
      readLength = 0;
    for (let i = 0; i < this.#count; i += 1) {
      const event = this.#ring[(this.#next - this.#count + i + this.#capacity) % this.#capacity];
      if (!event) continue;
      if (event.kind === "search") {
        searches += 1;
        lat.push(event.latencyMs);
        outcome[event.outcome ?? "empty"] += 1;
        cacheHits += event.cacheHit ? 1 : 0;
        repeated += event.repeated ? 1 : 0;
        similar += event.similar ? 1 : 0;
        for (const key of SUM_KEYS) sums[key] += event[key] ?? 0;
        for (const code of event.codes ?? [])
          attemptCodes.set(code, (attemptCodes.get(code) ?? 0) + 1);
      } else if (event.kind === "read") {
        reads += 1;
        readFailed += event.failed ? 1 : 0;
        readCache += event.cacheHit ? 1 : 0;
        readEmpty += event.length ? 0 : 1;
        readNotes += event.codes?.length ? 1 : 0;
        readLength += event.length ?? 0;
        for (const code of event.codes ?? []) readCodes.set(code, (readCodes.get(code) ?? 0) + 1);
      } else if (event.source) snapshots[event.source] += 1;
    }
    return {
      generatedAt: new Date(this.#now()).toISOString(),
      capacity: this.#capacity,
      sampled: this.#count,
      searches: {
        total: searches,
        success: outcome.success,
        partial: outcome.partial,
        empty: outcome.empty,
        failure: outcome.failure,
        cacheHits,
        cacheHitRate: searches ? Math.round((cacheHits / searches) * 100) : 0,
        repeated,
        similar,
        attempts: sums.attempts,
        retries: sums.retries,
        refinements: sums.refinements,
        attemptFailures: sums.failures,
        avgResults: searches ? Math.round(sums.results / searches) : 0,
        deduplicated: sums.deduplicated,
        avgLatencyMs: lat.length ? Math.round(lat.reduce((s, v) => s + v, 0) / lat.length) : 0,
        p95LatencyMs: p95(lat)
      },
      reads: {
        total: reads,
        failed: readFailed,
        cacheHits: readCache,
        empty: readEmpty,
        problemNotes: readNotes,
        avgLength: reads ? Math.round(readLength / reads) : 0,
        problemCodes: tally(readCodes)
      },
      snapshots: { total: snapshots.miss + snapshots.provider + snapshots.fetch, ...snapshots },
      attemptCodes: tally(attemptCodes)
    };
  }
  #push(event: Omit<Event, "seq">): void {
    this.#seq += 1;
    this.#ring[this.#next] = { ...event, seq: this.#seq };
    this.#next = (this.#next + 1) % this.#capacity;
    this.#count = Math.min(this.#count + 1, this.#capacity);
  }
  #hash(value: string): string {
    return createHmac("sha256", this.#key).update(value).digest("hex");
  }
  #seen(key: string, now: number): boolean {
    const last = this.#hashes.get(key);
    return last !== undefined && now - last <= REPEAT_WINDOW_MS;
  }
  #remember(key: string, now: number): void {
    this.#hashes.delete(key);
    this.#hashes.set(key, now);
    if (this.#hashes.size <= MAX_HASHES) return;
    for (const [hash, seen] of this.#hashes)
      if (now - seen > REPEAT_WINDOW_MS) this.#hashes.delete(hash);
    while (this.#hashes.size > MAX_HASHES)
      this.#hashes.delete(this.#hashes.keys().next().value as string);
  }
}
