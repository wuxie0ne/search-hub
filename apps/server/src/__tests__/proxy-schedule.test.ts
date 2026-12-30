import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/index.js";
import { PUBLIC_SOURCES } from "../proxy/feed.js";
import { ProxyPool } from "../proxy/pool.js";
import { PublicStateStore } from "../proxy/state.js";

const hour = 3600_000;
const start = Date.UTC(2026, 11, 19);
const endpoint = "1.1.1.1:8080";
const sources = PUBLIC_SOURCES.length;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("public collection schedule", () => {
  it("moves the deadline relative to the last start and keeps verified nodes usable on a longer interval", async () => {
    const collect = vi.fn(async () => endpoint);
    const pool = new ProxyPool("public", undefined, collect, async () => true);
    pool.start();
    await pool.refresh();
    const before = pool.snapshot("exa");
    await vi.advanceTimersByTimeAsync(hour);
    pool.configure("public", 24 * hour);
    expect(pool.snapshot("exa")).toMatchObject({
      lastAttemptAt: start,
      nextRefreshAt: start + 24 * hour,
      intervalSeconds: 86400,
      nodes: before.nodes
    });
    await vi.advanceTimersByTimeAsync(23 * hour - 1);
    expect(collect).toHaveBeenCalledTimes(sources);
    expect(pool.snapshot("exa").nodes[0]?.available).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(collect).toHaveBeenCalledTimes(sources * 2);
    expect(pool.snapshot("exa").nextRefreshAt).toBe(start + 48 * hour);
    pool.stop();
  });

  it("starts a single overdue collection and cancels the old timer when shortening the interval", async () => {
    const collect = vi.fn(async () => endpoint);
    const pool = new ProxyPool("public", undefined, collect, async () => true);
    pool.start();
    await pool.refresh();
    await vi.advanceTimersByTimeAsync(2 * hour);
    pool.configure("public", 90 * 60_000);
    expect(pool.snapshot("exa")).toMatchObject({
      refreshing: true,
      lastAttemptAt: start + 2 * hour
    });
    await pool.refresh();
    expect(collect).toHaveBeenCalledTimes(sources * 2);
    expect(pool.snapshot("exa").nextRefreshAt).toBe(start + 3.5 * hour);
    await vi.advanceTimersByTimeAsync(10 * hour);
    expect(collect).toHaveBeenCalledTimes(sources * 8);
    pool.stop();
  });

  it("edits an active batch without interrupting checks, then fires on the new deadline", async () => {
    const collect = vi.fn(async () => endpoint);
    const check = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 2000));
      return true;
    });
    const pool = new ProxyPool("public", undefined, collect, check);
    pool.start();
    await vi.advanceTimersByTimeAsync(500);
    expect(check).toHaveBeenCalledOnce();
    pool.configure("public", 300_000);
    await vi.advanceTimersByTimeAsync(1500);
    expect(pool.snapshot("exa")).toMatchObject({
      passed: 1,
      checked: 1,
      lastAttemptAt: start,
      lastSuccessAt: start + 2000,
      nextRefreshAt: start + 300_000
    });
    expect(check).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(298_000);
    expect(check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(pool.snapshot("exa").nextRefreshAt).toBe(start + 600_000);
    pool.stop();
  });

  it("samples four independent lists within the unchanged 100-check budget", async () => {
    const pool = new ProxyPool(
      "public",
      undefined,
      async (url) => {
        const index = PUBLIC_SOURCES.findIndex((s) => s.url === url);
        return Array.from({ length: 100 }, (_, i) => `1.1.${index + 1}.${i + 1}:8080`).join("\n");
      },
      async ({ address }) => address.startsWith("1.1.3.")
    );
    await pool.refresh();
    expect(pool.snapshot("exa")).toMatchObject({
      checked: 100,
      passed: 25,
      sources: PUBLIC_SOURCES.map(({ name }, index) => ({
        name,
        count: 100,
        checked: 25,
        passed: index === 2 ? 25 : 0
      }))
    });
  });

  it("loads older two-source snapshots without inventing per-source check results or refreshing early", async () => {
    const { db, sqlite } = openDatabase(":memory:");
    const collect = vi.fn(async () => endpoint);
    const create = () =>
      new ProxyPool("public", undefined, collect, async () => true, new PublicStateStore(db));
    const original = create();
    await original.refresh();
    original.stop();
    const legacy = PUBLIC_SOURCES.slice(0, 2).map(({ name }) => ({ name, count: 10 }));
    sqlite
      .prepare(
        "UPDATE settings SET value_json=json_set(value_json,'$.sources',json(?)) WHERE key='proxyPublicSnapshot'"
      )
      .run(JSON.stringify(legacy));
    const restored = create();
    restored.start();
    expect(restored.snapshot("exa")).toMatchObject({
      passed: 1,
      nodes: [{ id: endpoint, available: true }]
    });
    expect(restored.snapshot("exa").sources).toEqual([
      ...legacy,
      ...PUBLIC_SOURCES.slice(2).map(({ name }) => ({ name, count: null }))
    ]);
    expect(collect).toHaveBeenCalledTimes(sources);
    restored.stop();
    sqlite.close();
  });
});

it("updates a peer's existing timer from SQLite when the Web interval changes", async () => {
  const { db, sqlite } = openDatabase(":memory:");
  const collect = vi.fn(async () => endpoint);
  const pool = new ProxyPool(
    "public",
    undefined,
    collect,
    async () => true,
    new PublicStateStore(db)
  );
  const save = sqlite.prepare(
    "INSERT OR REPLACE INTO settings (key,value_json,updated_at) VALUES ('proxyPublicSchedule',json_object('intervalSeconds',?),?)"
  );
  pool.start();
  await pool.refresh();
  save.run(86400, Date.now());
  await vi.advanceTimersByTimeAsync(60_000);
  expect(pool.snapshot("exa")).toMatchObject({
    intervalSeconds: 86400,
    nextRefreshAt: start + 24 * hour
  });
  await vi.advanceTimersByTimeAsync(12 * hour);
  expect(collect).toHaveBeenCalledTimes(sources);
  save.run(3600, Date.now());
  await vi.advanceTimersByTimeAsync(60_000);
  expect(collect).toHaveBeenCalledTimes(sources * 2);
  expect(pool.snapshot("exa")).toMatchObject({
    intervalSeconds: 3600,
    nextRefreshAt: Date.now() + hour
  });
  pool.stop();
  sqlite.close();
});
