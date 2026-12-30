import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SearchRequestSchema } from "../core/types.js";
import { KeenableAdapter } from "../providers/adapters/keenable.js";
import { openDatabase } from "../db/index.js";
import { ProxyPool } from "../proxy/pool.js";
import { PublicStateStore } from "../proxy/state.js";
import { mergePublicNodes, newStats, type NodeEntry } from "../proxy/health.js";
import { PUBLIC_INTERVAL_MS, PUBLIC_SOURCES, parseFeed } from "../proxy/feed.js";

const first = "1.1.1.1:8080";
const second = "8.8.8.8:3128";
afterEach(() => vi.useRealTimers());

it("shares a single public collection across two connections without holding SQLite during probes", async () => {
  vi.useFakeTimers();
  const root = mkdtempSync(join(tmpdir(), "searchhub-collection-"));
  const file = join(root, "db.sqlite");
  const a = openDatabase(file);
  const b = openDatabase(file);
  const collect = vi.fn(async () => first);
  const check = vi.fn(async () => {
    expect(a.sqlite.inTransaction || b.sqlite.inTransaction).toBe(false);
    await new Promise((r) => setTimeout(r, 100));
    return true;
  });
  const pools = [a, b].map(
    ({ db }) => new ProxyPool("public", undefined, collect, check, new PublicStateStore(db))
  );
  try {
    for (const pool of pools) pool.start();
    await vi.advanceTimersByTimeAsync(2500);
    expect(collect).toHaveBeenCalledTimes(PUBLIC_SOURCES.length);
    expect(check).toHaveBeenCalledTimes(1);
    expect(pools[0]!.snapshot("exa")).toMatchObject({ refreshing: false, nodes: [{ id: first }] });
    expect(pools[1]!.snapshot("exa")).toEqual(pools[0]!.snapshot("exa"));
    collect.mockResolvedValue(second);
    await vi.advanceTimersByTimeAsync(PUBLIC_INTERVAL_MS);
    expect(collect).toHaveBeenCalledTimes(PUBLIC_SOURCES.length * 2);
    expect(check).toHaveBeenCalledTimes(2);
    for (const pool of pools)
      expect(pool.snapshot("exa")).toMatchObject({ refreshing: false, nodes: [{ id: second }] });
  } finally {
    for (const pool of pools) pool.stop();
    a.sqlite.close();
    b.sqlite.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("reclaims abandoned collection leases, preserves newer state and validates restored endpoints", async () => {
  vi.useFakeTimers();
  const { db, sqlite } = openDatabase(":memory:");
  const stale = new PublicStateStore(db);
  await stale.begin(null, new AbortController().signal);
  vi.setSystemTime(Date.now() + 181_000);
  const current = new PublicStateStore(db);
  const collect = vi.fn(async () => first);
  const pool = new ProxyPool("public", undefined, collect, async () => true, current);
  await pool.refresh();
  expect(pool.snapshot("exa")).toMatchObject({ nodes: [{ id: first }] });
  const old = current.load()!;
  collect.mockResolvedValue(second);
  vi.setSystemTime(Date.now() + 1000);
  await pool.refresh();
  stale.release();
  stale.save(old);
  expect([...current.load()!.nodes.keys()]).toEqual([second]);
  const query = sqlite.prepare(
    "UPDATE settings SET value_json=json_set(value_json,'$.nodes[0].id',?) WHERE key='proxyPublicSnapshot'"
  );
  for (const id of ["127.0.0.1:80", "10.0.0.1:8080", "8.8.8.8:22"]) {
    query.run(id);
    expect(current.load()!.nodes.size).toBe(0);
  }
  current.clear();
  stale.save(old);
  expect(current.load()).toBeUndefined();
  pool.stop();
  sqlite.close();
});

it("combines independently observed results without double counting before selecting retained nodes", async () => {
  vi.useFakeTimers();
  const { db, sqlite } = openDatabase(":memory:");
  const collect = vi.fn(async () => first);
  const create = () =>
    new ProxyPool("public", undefined, collect, async () => true, new PublicStateStore(db));
  const a = create();
  await a.refresh();
  const b = create();
  const scheduler = create();
  const adapter = new KeenableAdapter(async () => ({
    status: 200,
    headers: {},
    text: JSON.stringify({ results: [{ url: "https://example.org/" }] })
  }));
  const query = SearchRequestSchema.parse({ query: "public observations" });
  const ctx = { signal: new AbortController().signal, timeoutMs: 1000, requestId: "test" };
  await Promise.all([a.search(adapter, query, ctx), b.search(adapter, query, ctx)]);
  await vi.advanceTimersByTimeAsync(1100);
  expect(create().snapshot("keenable").nodes[0]).toMatchObject({ success: 2, score: 79 });
  await a.search(adapter, query, ctx);
  await vi.advanceTimersByTimeAsync(1100);
  expect(create().snapshot("keenable").nodes[0]).toMatchObject({ success: 3, score: 86 });
  collect.mockResolvedValue(second);
  await scheduler.refresh();
  expect(scheduler.snapshot("keenable").nodes[0]).toMatchObject({
    id: first,
    success: 3,
    score: 86,
    retained: true,
    available: true
  });
  expect(create().snapshot("keenable").nodes[0]).toMatchObject({
    id: first,
    success: 3,
    score: 86,
    retained: true
  });
  for (const p of [a, b, scheduler]) p.stop();
  sqlite.close();
});

it("reserves the best 30 slots, drops old or unreliable scores and retains space for new candidates", () => {
  const now = Date.now();
  const previous = new Map<string, NodeEntry>();
  for (let i = 1; i <= 35; i++) {
    const address = "1.1.1." + i;
    const stats = { ...newStats(), quality: 0.7 + i * 0.008, success: 3, lastHit: now - 1000 };
    if (i === 35) stats.lastHit = now - PUBLIC_INTERVAL_MS * 3;
    if (i === 34) stats.consecutiveFailures = 1;
    if (i === 33) stats.cooldownUntil = now + 1000;
    if (i === 32) stats.success = 1;
    if (i === 31) stats.inflight = 4;
    previous.set(address + ":8080", {
      endpoint: { address, port: 8080 },
      checkedAt: now - 1000,
      stats: new Map([["exa", stats]]),
      lastListedAt: now - 2000,
      retained: false
    });
  }
  const incoming = parseFeed(
    Array.from({ length: 100 }, (_, i) => "8.8.8." + (i + 1) + ":8080").join("\n")
  );
  const merged = mergePublicNodes(previous, incoming, now);
  expect(merged.size).toBe(100);
  const retained = [...merged].filter(([, n]) => n.retained).map(([id]) => id);
  expect(retained).toHaveLength(30);
  expect(retained[0]).toBe("1.1.1.31:8080");
  expect(new Set(retained)).toEqual(
    new Set(Array.from({ length: 30 }, (_, i) => "1.1.1." + (i + 2) + ":8080"))
  );
});
