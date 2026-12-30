import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SearchRequestSchema } from "../core/types.js";
import { openDatabase } from "../db/index.js";
import { KeenableAdapter } from "../providers/adapters/keenable.js";
import { PUBLIC_INTERVAL_MS, PUBLIC_SOURCES, type ProxyEndpoint } from "../proxy/feed.js";
import { ProxyPool } from "../proxy/pool.js";
import { PublicStateStore } from "../proxy/state.js";

const a = "1.1.1.1:8080";
const b = "8.8.8.8:3128";
const c = "8.8.4.4:443";
const start = Date.UTC(2026, 11, 19);
const input = SearchRequestSchema.parse({ query: "not part of the probe" });
const ctx = { signal: new AbortController().signal, timeoutMs: 1000, requestId: "test" };
const response = {
  status: 200,
  headers: {},
  text: JSON.stringify({ results: [{ url: "https://example.org/" }] })
};
const success = new KeenableAdapter(async () => response);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("public proxy admission", () => {
  it("interleaves and deduplicates sources, rejects invalid addresses and only admits verified nodes", async () => {
    const collect = vi.fn(async (url: string) =>
      url === PUBLIC_SOURCES[0].url
        ? [a, c, "8.8.8.8:22", "127.0.0.1:3128"].join("\n")
        : [b, a, "192.168.1.1:80"].join("\n")
    );
    const check = vi.fn(async (node: ProxyEndpoint) => {
      if (node.port === 443) throw new Error("TLS verification failed");
      return node.port === 3128;
    });
    const pool = new ProxyPool("public", undefined, collect, check);
    await Promise.all([pool.refresh(), pool.refresh()]);
    expect(collect.mock.calls.map(([url]) => url)).toEqual(PUBLIC_SOURCES.map((s) => s.url));
    expect(check.mock.calls.map(([node]) => node.port)).toEqual([8080, 3128, 443]);
    expect(pool.snapshot("keenable")).toMatchObject({
      sources: [
        { name: "monosans", count: 2, checked: 2, passed: 0 },
        { name: "IPLocate", count: 2, checked: 1, passed: 1 },
        { name: "Proxifly", count: 2, checked: 0, passed: 0 },
        { name: "TheSpeedX", count: 2, checked: 0, passed: 0 }
      ],
      intervalSeconds: 43200,
      checked: 3,
      checkTotal: 3,
      passed: 1,
      nodes: [
        { id: b, checkedAt: start, latencyMs: null, success: 0, empty: 0, failures: 0, score: 50 }
      ]
    });
    await pool.search(
      new KeenableAdapter(async (req) => {
        expect(req.proxy?.port).toBe(3128);
        return response;
      }),
      input,
      ctx
    );
    expect(pool.snapshot("keenable").nodes[0]?.success).toBe(1);
    expect(JSON.stringify(check.mock.calls)).not.toContain(input.query);
  });

  it("tolerates a broken source, checks at most 100 nodes with four workers and routes directly until verified", async () => {
    let active = 0,
      peak = 0;
    const collect = vi.fn(async () =>
      Array.from({ length: 150 }, (_, i) => `1.1.1.${i + 1}:8080`).join("\n")
    );
    collect.mockRejectedValueOnce(new Error("source failed"));
    const pool = new ProxyPool("public", undefined, collect, async () => {
      active++;
      peak = Math.max(active, peak);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return true;
    });
    const pending = pool.refresh();
    await vi.advanceTimersByTimeAsync(25);
    expect(pool.snapshot("keenable")).toMatchObject({
      refreshing: true,
      checked: 4,
      passed: 4,
      checkTotal: 100,
      nodes: []
    });
    await pool.search(
      new KeenableAdapter(async (req) => {
        expect(req.proxy).toBeUndefined();
        return response;
      }),
      input,
      ctx
    );
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect(peak).toBe(4);
    expect(pool.snapshot("keenable")).toMatchObject({
      refreshFailed: false,
      sources: [
        { count: 0, checked: 0 },
        { count: 150, checked: 100, passed: 100 },
        { count: 150, checked: 0 },
        { count: 150, checked: 0 }
      ],
      checked: 100,
      passed: 100
    });
  });

  it("drops an old node immediately on a failed recheck and never publishes an all-failed batch", async () => {
    const check = vi.fn(async () => true);
    const pool = new ProxyPool("public", undefined, async () => [a, b].join("\n"), check);
    await pool.refresh();
    await pool.search(success, input, ctx);
    await pool.search(success, input, ctx);
    check.mockResolvedValueOnce(false).mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 4000));
      throw new Error("timeout");
    });
    const pending = pool.refresh();
    await vi.advanceTimersByTimeAsync(1);
    expect(pool.snapshot("keenable").nodes.map((n) => n.id)).toEqual([b]);
    await vi.advanceTimersByTimeAsync(4000);
    await pending;
    expect(pool.snapshot("keenable")).toMatchObject({
      refreshFailed: true,
      checked: 2,
      passed: 0,
      nodes: []
    });
    await pool.search(
      new KeenableAdapter(async (req) => {
        expect(req.proxy).toBeUndefined();
        return response;
      }),
      input,
      ctx
    );
  });

  it("aborts pending checks and discards their outcomes on disable", async () => {
    let signal: AbortSignal | undefined;
    const pool = new ProxyPool(
      "public",
      undefined,
      async () => a,
      async (_, s) => {
        signal = s;
        await new Promise((r) => setTimeout(r, 100));
        return true;
      }
    );
    const pending = pool.refresh();
    await vi.advanceTimersByTimeAsync(1);
    pool.configure(undefined);
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    await pending;
    expect(pool.snapshot("keenable")).toMatchObject({
      enabled: false,
      refreshing: false,
      passed: 0,
      nodes: []
    });
  });
});

describe("public proxy continuity", () => {
  it("resumes the remaining 12-hour delay, saves search scores on exit and rechecks missing high-quality nodes only", async () => {
    const { db, sqlite } = openDatabase(":memory:");
    const store = new PublicStateStore(db);
    const collect = vi.fn(async () => [a, b].join("\n"));
    const check = vi.fn(async () => true);
    const create = () => new ProxyPool("public", undefined, collect, check, store);
    const first = create();
    first.start();
    await first.refresh();
    await first.search(success, input, ctx);
    await first.search(success, input, ctx);
    first.stop();
    const raw = sqlite
      .prepare("SELECT value_json FROM settings WHERE key='proxyPublicSnapshot'")
      .pluck()
      .get();
    expect(raw).not.toContain(input.query);
    expect(raw).not.toContain("inflight");
    check.mockClear();
    collect.mockClear().mockResolvedValue(c);
    await vi.advanceTimersByTimeAsync(3600_000);
    const pool = create();
    pool.start();
    expect(pool.snapshot("keenable").nodes[0]).toMatchObject({
      id: a,
      success: 2,
      inflight: 0,
      score: 79
    });
    expect(pool.snapshot("keenable").nextRefreshAt).toBe(start + 43_200_000);
    await vi.advanceTimersByTimeAsync(PUBLIC_INTERVAL_MS - 3600_001);
    expect(collect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(collect).toHaveBeenCalledTimes(PUBLIC_SOURCES.length);
    expect(check).toHaveBeenCalledTimes(2);
    expect(pool.snapshot("keenable").nodes).toMatchObject([
      { id: a, success: 2, retained: true, available: true, checkedAt: start + PUBLIC_INTERVAL_MS },
      { id: c, success: 0, retained: false, available: true }
    ]);
    expect(pool.snapshot("duckduckgo").nodes.find((n) => n.id === a)?.available).toBe(false);
    await vi.advanceTimersByTimeAsync(PUBLIC_INTERVAL_MS * 2);
    expect(pool.snapshot("keenable").nodes.map((n) => n.id)).toEqual([c]);
    pool.stop();
    sqlite.close();
  });

  it("rechecks during list outages, never extends stale listings and falls back after expiry", async () => {
    const collect = vi.fn(async () => a);
    const check = vi.fn(async () => true);
    const pool = new ProxyPool("public", undefined, collect, check);
    await pool.refresh();
    collect.mockRejectedValue(new Error("offline"));
    await vi.advanceTimersByTimeAsync(PUBLIC_INTERVAL_MS);
    expect(pool.snapshot("keenable").nodes[0]?.available).toBe(false);
    await pool.refresh();
    expect(pool.snapshot("keenable")).toMatchObject({
      refreshFailed: true,
      lastSuccessAt: start,
      passed: 1,
      nodes: [{ id: a, available: true }]
    });
    expect(check).toHaveBeenCalledTimes(2);
    vi.setSystemTime(start + 3 * PUBLIC_INTERVAL_MS);
    await pool.refresh();
    expect(pool.snapshot("keenable")).toMatchObject({ expired: true, passed: 0, nodes: [] });
    expect(check).toHaveBeenCalledTimes(2);
  });
});
