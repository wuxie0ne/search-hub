import { tokenizeQuery } from "../core/case-extractor.js";
import { createHash } from "node:crypto";

/** Offline read-only `search_logs` aggregation: counts only, never raw query/URL/ID output. */

export const REPEAT_WINDOW_MS = 5 * 60_000;
const MAX_TOKEN_GROUPS = 4_096;
const MAX_RECENT_PER_TOKEN = 16;
const MAX_QUERY_CHARS = 512;
const MAX_ERROR_CODES = 24;
const DEDUP_COLUMNS = ["dedup_hit", "deduplicated", "is_duplicate", "dedup"] as const;
const SAFE_CODE = /^[A-Za-z0-9._:-]{1,48}$/;

export interface QualityDatabase {
  prepare(sql: string): {
    iterate(...params: unknown[]): Iterable<unknown>;
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
}

export interface QualityReport {
  generatedAt: string;
  since: string | null;
  until: string | null;
  totals: {
    searches: number;
    success: number;
    partial: number;
    empty: number;
    error: number;
    successRate: number;
    partialRate: number;
    emptyRate: number;
    failureRate: number;
    cacheHits: number;
    cacheHitRate: number;
    dedupHits: number | null;
    dedupHitRate: number | null;
  };
  latencyMs: { p50: number | null; p95: number | null; samples: number };
  repeats: {
    windowMinutes: number;
    querySearches: number;
    repeated: number;
    reformulated: number;
    repeatRate: number;
    reformulationRate: number;
    tokenGroups: number;
  };
  failuresByCode: Readonly<Record<string, number>>;
  dedupAvailable: boolean;
}

interface TokenState {
  words: Set<string>;
  lastAt: number;
  lastHash: string | null;
  recent: Map<string, number>;
}

const rate = (part: number, total: number): number => (total > 0 ? part / total : 0);
const truthy = (value: unknown): boolean => value === true || value === 1 || value === "1";
const hashKey = (value: string): string =>
  createHash("sha256").update(value).digest("hex").slice(0, 24);
const diff = (current: number | null, baseline: number | null): number | null =>
  current === null || baseline === null ? null : current - baseline;

function normalizeQuery(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const flat = value.trim().replace(/\s+/g, " ").toLowerCase().slice(0, MAX_QUERY_CHARS);
  return flat.length > 0 ? flat : null;
}

function toMillis(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function sanitizeCode(value: unknown): string {
  const code = typeof value === "string" ? value.trim() : "";
  return SAFE_CODE.test(code) ? code.toLowerCase() : "other";
}

class RepeatTracker {
  readonly #tokens = new Map<string, TokenState>();
  #querySearches = 0;
  #repeated = 0;
  #reformulated = 0;

  add(apiTokenId: unknown, query: unknown, at: number): void {
    const normalized = normalizeQuery(query);
    if (!normalized) return;
    this.#querySearches += 1;
    const key = hashKey(typeof apiTokenId === "string" && apiTokenId ? apiTokenId : "anonymous");
    let stateKey = key;
    let state = this.#tokens.get(key);
    if (!state && this.#tokens.size >= MAX_TOKEN_GROUPS) {
      this.#tokens.delete(this.#tokens.keys().next().value!);
    }
    if (!state) {
      state = { words: new Set(), lastAt: at, lastHash: null, recent: new Map() };
      this.#tokens.set(stateKey, state);
    }
    if (at < state.lastAt) {
      state.recent.clear();
      state.lastAt = at;
      state.lastHash = null;
    }
    const hash = hashKey(normalized);
    const words = new Set([...tokenizeQuery(normalized)].slice(0, 40).map(hashKey));
    if (state.lastHash && at - state.lastAt <= REPEAT_WINDOW_MS) {
      const seenAt = state.recent.get(hash);
      if (hash === state.lastHash || (seenAt !== undefined && at - seenAt <= REPEAT_WINDOW_MS))
        this.#repeated += 1;
      else {
        const shared = [...words].filter((word) => state.words.has(word)).length;
        if (shared && shared / (words.size + state.words.size - shared) >= 0.33)
          this.#reformulated += 1;
      }
    }
    state.words = words;
    state.recent.set(hash, at);
    if (state.recent.size > MAX_RECENT_PER_TOKEN) {
      state.recent = new Map(
        [...state.recent]
          .filter(([, seenAt]) => at - seenAt <= REPEAT_WINDOW_MS)
          .slice(-MAX_RECENT_PER_TOKEN)
      );
    }
    state.lastAt = at;
    state.lastHash = hash;
  }

  build(): QualityReport["repeats"] {
    return {
      windowMinutes: REPEAT_WINDOW_MS / 60_000,
      querySearches: this.#querySearches,
      repeated: this.#repeated,
      reformulated: this.#reformulated,
      repeatRate: rate(this.#repeated, this.#querySearches),
      reformulationRate: rate(this.#reformulated, this.#querySearches),
      tokenGroups: this.#tokens.size
    };
  }
}

export function detectDedupColumn(db: QualityDatabase): string | null {
  try {
    const columns = db.prepare("PRAGMA table_info(search_logs)").all() as Array<{ name?: unknown }>;
    const names = new Set(
      columns.map((column) => (typeof column.name === "string" ? column.name : ""))
    );
    return DEDUP_COLUMNS.find((candidate) => names.has(candidate)) ?? null;
  } catch {
    return null;
  }
}

function readLatency(
  db: QualityDatabase,
  whereSql: string,
  params: readonly unknown[]
): QualityReport["latencyMs"] {
  const filter = whereSql
    ? `${whereSql} AND latency_ms IS NOT NULL`
    : " WHERE latency_ms IS NOT NULL";
  const row = db.prepare(`SELECT COUNT(*) AS samples FROM search_logs${filter}`).get(...params) as
    { samples?: unknown } | undefined;
  const samples = Number(row?.samples ?? 0);
  if (!Number.isFinite(samples) || samples <= 0) return { p50: null, p95: null, samples: 0 };
  const at = (percentile: number): number | null => {
    const offset = Math.min(samples - 1, Math.max(0, Math.ceil(percentile * samples) - 1));
    const value = db
      .prepare(
        `SELECT latency_ms AS value FROM search_logs${filter} ORDER BY latency_ms ASC LIMIT 1 OFFSET ?`
      )
      .get(...params, offset) as { value?: unknown } | undefined;
    const latency = Number(value?.value);
    return Number.isFinite(latency) ? latency : null;
  };
  return { p50: at(0.5), p95: at(0.95), samples };
}

export function analyzeSearchLogs(
  db: QualityDatabase,
  options: { since?: Date; until?: Date; now?: Date } = {}
): QualityReport {
  const dedupColumn = detectDedupColumn(db);
  const columns = [
    "api_token_id",
    "substr(query, 1, 512) AS query",
    "status",
    "cache_hit",
    "latency_ms",
    "error_code",
    "created_at"
  ]
    .concat(dedupColumn ? [dedupColumn] : [])
    .join(", ");
  const filters: string[] = [];
  const params: unknown[] = [];
  if (options.since) {
    filters.push("created_at >= ?");
    params.push(options.since.getTime());
  }
  if (options.until) {
    filters.push("created_at < ?");
    params.push(options.until.getTime());
  }
  const whereSql = filters.length > 0 ? ` WHERE ${filters.join(" AND ")}` : "";

  let searches = 0,
    success = 0,
    partial = 0,
    empty = 0,
    error = 0,
    cacheHits = 0,
    dedupHits = 0;
  const failures = new Map<string, number>();
  const tracker = new RepeatTracker();
  const rows = db
    .prepare(
      `SELECT ${columns} FROM search_logs${whereSql} ORDER BY api_token_id ASC, created_at ASC`
    )
    .iterate(...params);
  for (const raw of rows) {
    const row = raw as Record<string, unknown>;
    searches += 1;
    const status = typeof row.status === "string" ? row.status.toLowerCase() : "error";
    if (status === "success") success += 1;
    else if (status === "partial") partial += 1;
    else if (status === "empty") empty += 1;
    else error += 1;
    if (truthy(row.cache_hit)) cacheHits += 1;
    if (dedupColumn && truthy(row[dedupColumn])) dedupHits += 1;
    if (status === "error") {
      const code = sanitizeCode(row.error_code);
      failures.set(code, (failures.get(code) ?? 0) + 1);
    }
    const at = toMillis(row.created_at);
    if (at !== null) tracker.add(row.api_token_id, row.query, at);
  }
  const failuresByCode = Object.fromEntries(
    [...failures.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, MAX_ERROR_CODES)
  );

  return {
    generatedAt: (options.now ?? new Date()).toISOString(),
    since: options.since?.toISOString() ?? null,
    until: options.until?.toISOString() ?? null,
    totals: {
      searches,
      success,
      partial,
      empty,
      error,
      successRate: rate(success, searches),
      partialRate: rate(partial, searches),
      emptyRate: rate(empty, searches),
      failureRate: rate(error, searches),
      cacheHits,
      cacheHitRate: rate(cacheHits, searches),
      dedupHits: dedupColumn ? dedupHits : null,
      dedupHitRate: dedupColumn ? rate(dedupHits, searches) : null
    },
    latencyMs: readLatency(db, whereSql, params),
    repeats: tracker.build(),
    failuresByCode,
    dedupAvailable: dedupColumn !== null
  };
}
/** Baseline (`until` = split point) versus future (`since` = split point). */
export function compareQualityReports(baseline: QualityReport, current: QualityReport) {
  const base = baseline.totals;
  const next = current.totals;
  return {
    searches: next.searches - base.searches,
    successRate: next.successRate - base.successRate,
    emptyRate: next.emptyRate - base.emptyRate,
    failureRate: next.failureRate - base.failureRate,
    cacheHitRate: next.cacheHitRate - base.cacheHitRate,
    repeatRate: current.repeats.repeatRate - baseline.repeats.repeatRate,
    reformulationRate: current.repeats.reformulationRate - baseline.repeats.reformulationRate,
    p50Ms: diff(current.latencyMs.p50, baseline.latencyMs.p50),
    p95Ms: diff(current.latencyMs.p95, baseline.latencyMs.p95)
  };
}

export type QualityDelta = ReturnType<typeof compareQualityReports>;
