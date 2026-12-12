import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeSearchLogs,
  compareQualityReports,
  detectDedupColumn,
  type QualityDatabase
} from "../app/quality-report.js";

const DDL = `
CREATE TABLE search_logs (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  api_token_id TEXT,
  query TEXT,
  strategy TEXT NOT NULL DEFAULT 'auto',
  intent TEXT NOT NULL DEFAULT 'general',
  status TEXT NOT NULL,
  providers_used TEXT NOT NULL DEFAULT '[]',
  result_count INTEGER NOT NULL DEFAULT 0,
  cache_hit INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  attempts_json TEXT NOT NULL DEFAULT '[]',
  error_code TEXT,
  created_at INTEGER NOT NULL
)`;

const T0 = Date.UTC(2025, 0, 1);
const databases: Database.Database[] = [];

function open(dedup = false): Database.Database {
  const db = new Database(":memory:");
  db.exec(dedup ? `${DDL.slice(0, -1)}, dedup_hit INTEGER NOT NULL DEFAULT 0)` : DDL);
  databases.push(db);
  return db;
}

let seq = 0;
function insert(
  db: Database.Database,
  row: {
    token?: string | null;
    query?: string | null;
    status?: string;
    cacheHit?: boolean;
    latencyMs?: number;
    errorCode?: string | null;
    createdAt: number;
    dedupHit?: boolean;
  }
): void {
  seq += 1;
  db.prepare(
    `INSERT INTO search_logs
      (id, request_id, api_token_id, query, status, cache_hit, latency_ms, error_code, created_at${
        "dedupHit" in row ? ", dedup_hit" : ""
      })
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?${"dedupHit" in row ? ", ?" : ""})`
  ).run(
    `id-${seq}`,
    `req-${seq}`,
    row.token === undefined ? "token-a" : row.token,
    row.query === undefined ? null : row.query,
    row.status ?? "success",
    row.cacheHit ? 1 : 0,
    row.latencyMs ?? 100,
    row.errorCode ?? null,
    row.createdAt,
    ...("dedupHit" in row ? [row.dedupHit ? 1 : 0] : [])
  );
}

const analyze = (db: Database.Database, options?: Parameters<typeof analyzeSearchLogs>[1]) =>
  analyzeSearchLogs(db as unknown as QualityDatabase, options);

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

describe("analyzeSearchLogs", () => {
  it("reports totals, exact p50/p95, cache, dedup and sanitized failures", () => {
    const db = open(true);
    const rows: Array<{
      status: string;
      latencyMs: number;
      cacheHit?: boolean;
      dedupHit?: boolean;
      errorCode?: string;
    }> = [
      { status: "success", latencyMs: 10, cacheHit: true, dedupHit: true },
      { status: "success", latencyMs: 20 },
      { status: "partial", latencyMs: 30 },
      { status: "empty", latencyMs: 40 },
      { status: "error", latencyMs: 50, errorCode: "UPSTREAM_TIMEOUT" },
      { status: "error", latencyMs: 60, errorCode: "https://example.com/?q=secret" }
    ];
    rows.forEach((row, index) =>
      insert(db, { ...row, query: `query ${index}`, createdAt: T0 + index })
    );

    const report = analyze(db);

    expect(report.totals).toMatchObject({
      searches: 6,
      success: 2,
      partial: 1,
      empty: 1,
      error: 2,
      cacheHits: 1,
      dedupHits: 1,
      dedupHitRate: 1 / 6
    });
    expect(report.totals.successRate).toBeCloseTo(2 / 6);
    expect(report.totals.failureRate).toBeCloseTo(2 / 6);
    expect(report.latencyMs).toEqual({ p50: 30, p95: 60, samples: 6 });
    expect(report.failuresByCode).toEqual({ upstream_timeout: 1, other: 1 });
    expect(report.dedupAvailable).toBe(true);
  });

  it("marks dedup as unavailable when the database has no dedup column", () => {
    const db = open(false);
    insert(db, { query: "docker buildx arm64", createdAt: T0 });

    const report = analyze(db);

    expect(report.dedupAvailable).toBe(false);
    expect(report.totals.dedupHits).toBeNull();
    expect(report.totals.dedupHitRate).toBeNull();
    expect(detectDedupColumn(db as unknown as QualityDatabase)).toBeNull();
  });

  it("counts repeats and reformulations per token inside a 5-minute window", () => {
    const db = open();
    insert(db, { token: "token-a", query: "  Foo   Bar ", createdAt: T0 });
    insert(db, { token: "token-a", query: "foo bar", createdAt: T0 + 60_000 });
    insert(db, { token: "token-a", query: "foo baz", createdAt: T0 + 120_000 });
    insert(db, { token: "token-a", query: "foo bar", createdAt: T0 + 500_000 });
    insert(db, { token: "token-b", query: "foo bar", createdAt: T0 + 30_000 });
    insert(db, { token: null, query: "anon", createdAt: T0 + 5_000 });

    const report = analyze(db);

    expect(report.repeats).toMatchObject({
      windowMinutes: 5,
      querySearches: 6,
      repeated: 1,
      reformulated: 1,
      tokenGroups: 3
    });
    expect(report.repeats.repeatRate).toBeCloseTo(1 / 6);
    expect(report.repeats.reformulationRate).toBeCloseTo(1 / 6);
  });

  it("splits baseline and future windows and compares rates", () => {
    const db = open();
    const split = new Date(T0 + 90_000);
    insert(db, { query: "old success", status: "success", latencyMs: 100, createdAt: T0 });
    insert(db, {
      query: "old cache",
      status: "success",
      latencyMs: 200,
      cacheHit: true,
      createdAt: T0 + 1_000
    });
    insert(db, { query: "old error", status: "error", latencyMs: 300, createdAt: T0 + 2_000 });
    insert(db, { query: "new empty", status: "empty", latencyMs: 400, createdAt: T0 + 100_000 });
    insert(db, { query: "new error", status: "error", latencyMs: 500, createdAt: T0 + 101_000 });

    const baseline = analyze(db, { until: split });
    const current = analyze(db, { since: split });
    const delta = compareQualityReports(baseline, current);

    expect(baseline.totals.searches).toBe(3);
    expect(current.totals.searches).toBe(2);
    expect(baseline.latencyMs).toEqual({ p50: 200, p95: 300, samples: 3 });
    expect(delta.searches).toBe(-1);
    expect(delta.successRate).toBeCloseTo(0 - 2 / 3);
    expect(delta.emptyRate).toBeCloseTo(0.5);
    expect(delta.failureRate).toBeCloseTo(0.5 - 1 / 3);
    expect(delta.cacheHitRate).toBeCloseTo(0 - 1 / 3);
  });

  it("never exposes queries, URLs, token IDs or request IDs in its output", () => {
    const db = open();
    insert(db, {
      token: "token-secret-123",
      query: "https://example.com/private?token=token-secret-123",
      errorCode: "https://example.com/?q=token-secret-123",
      status: "error",
      createdAt: T0
    });

    const serialized = JSON.stringify(analyze(db, { now: new Date(T0) }));

    expect(serialized).not.toContain("token-secret-123");
    expect(serialized).not.toContain("example.com");
    expect(serialized).not.toContain("req-");
    expect(serialized).not.toContain("query ");
  });
});
