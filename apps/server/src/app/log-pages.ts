import { setImmediate } from "node:timers/promises";
import type Database from "better-sqlite3";
// Release SQLite between pages so long reports cannot block new searches or log writes.
// The high-water mark excludes concurrent inserts, even with identical timestamps.
export async function* logPages(sqlite: Database.Database, since: number, now: number) {
  const limit = 512;
  const lastRow = sqlite.prepare("SELECT max(rowid) FROM search_logs").pluck().get() as
    number | null;
  if (lastRow === null) return;
  const logs = sqlite.prepare<
    [number, number, number, number, number],
    {
      id: number;
      createdAt: number;
      attempts: string;
      status: string;
      cacheHit: number;
      dedupHit: number;
      latencyMs: number;
    }
  >(`
    SELECT rowid AS id, created_at AS createdAt, attempts_json AS attempts,status,cache_hit AS cacheHit,dedup_hit AS dedupHit,latency_ms AS latencyMs FROM search_logs
    WHERE (created_at,rowid) > (?,?) AND created_at <= ? AND rowid <= ?
    ORDER BY created_at, rowid LIMIT ?
  `);
  let timestamp = since,
    id = 0;
  while (true) {
    const rows = logs.all(timestamp, id, now, lastRow, limit);
    yield rows;
    if (rows.length < limit) break;
    const tail = rows[rows.length - 1]!;
    timestamp = tail.createdAt;
    id = tail.id;
    await setImmediate();
  }
}
