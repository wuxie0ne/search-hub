import { afterEach, describe, expect, it, vi } from "vitest";
import { SearchRequestSchema } from "../core/types.js";
import { KeenableAdapter } from "../providers/adapters/keenable.js";
import { DuckDuckGoAdapter } from "../providers/adapters/duckduckgo.js";
import { parseFeed, validFeedUrl } from "../proxy/feed.js";
import { AnonymousCooldownError, ProxyPool } from "../proxy/pool.js";
import { requestPublicHttp } from "../security/public-http.js";

const input = SearchRequestSchema.parse({ query: "test" });
const ctx = { signal: new AbortController().signal, timeoutMs: 1000, requestId: "test" };
const url = "https://feed.example/list?key=private";
const nodes = "1.1.1.1:8080\n8.8.8.8:3128";
const ok = {
  status: 200,
  headers: {},
  text: JSON.stringify({ results: [{ url: "https://example.org/" }] })
};

afterEach(() => {
  vi.useRealTimers();
});

describe("anonymous proxy pool", () => {
  it("validates subscriptions, deduplicates public IPs and bounds collection", () => {
    expect(validFeedUrl(url)).toBe(true);
    for (const value of [
      "http://example.com",
      "https://127.0.0.1",
      "https://user:key@example.com",
      "https://[::1]",
      "https://example.com:8080",
      "not a url"
    ])
      expect(validFeedUrl(value)).toBe(false);
    expect([
      ...parseFeed(
        [
          nodes,
          "http://1.1.1.1:8080/",
          "host:3128",
          "http://user:pass@8.8.8.8:80",
          "10.1.1.1:443",
          "0.0.0.0:80",
          "100.68.1.1:8080",
          "169.254.169.254:80",
          "127.0.0.1:3128",
          "192.168.1.1:8080",
          "198.18.1.1:443",
          "192.0.2.1:443",
          "8.8.8.8:0",
          "8.8.8.8:65536",
          "999.8.8.8:80",
          "socks5://8.8.4.4:80"
        ].join("\r\n")
      ).keys()
    ]).toEqual(nodes.split("\n"));
    expect(
      parseFeed(Array.from({ length: 120 }, (_, i) => `1.1.1.1:${i + 1}`).join("\n")).size
    ).toBe(100);
  });
  it("rejects private proxies and private destinations before connecting", async () => {
    await expect(
      requestPublicHttp({ url: "https://example.com", proxy: { address: "127.0.0.1", port: 3128 } })
    ).rejects.toMatchObject({ code: "ssrf_blocked" });
    await expect(
      requestPublicHttp({
        url: "https://169.254.169.254",
        proxy: { address: "8.8.8.8", port: 3128 }
      })
    ).rejects.toMatchObject({ code: "ssrf_blocked" });
  });
  it("coalesces refresh, expires stale nodes, keeps health on refresh and shuts down", async () => {
    vi.useFakeTimers();
    const collect = vi.fn(async () => nodes);
    const pool = new ProxyPool(url, 60_000, collect);
    pool.start();
    await Promise.all([pool.refresh(), pool.refresh()]);
    expect(collect).toHaveBeenCalledTimes(1);
    await pool.search(new KeenableAdapter(async () => ok), input, ctx);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(collect).toHaveBeenCalledTimes(2);
    expect(pool.snapshot("keenable").nodes[0]?.success).toBe(1);
    collect.mockRejectedValueOnce(new Error(url)).mockResolvedValue("");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pool.snapshot("keenable")).toMatchObject({ refreshFailed: true, expired: false });
    expect(JSON.stringify(pool.snapshot("keenable"))).not.toContain("private");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(pool.snapshot("keenable").expired).toBe(true);
    await pool.search(
      new KeenableAdapter(async (req) => {
        expect(req.proxy).toBeUndefined();
        return ok;
      }),
      input,
      ctx
    );
    collect.mockResolvedValue("8.8.8.8:3128");
    await pool.refresh();
    expect(pool.snapshot("keenable").nodes.map((n) => n.id)).toEqual(["8.8.8.8:3128"]);
    pool.stop();
    collect.mockClear();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(collect).not.toHaveBeenCalled();
  });
  it("ranks results by channel, penalizes failures, and retries recovered nodes only on later calls", async () => {
    vi.useFakeTimers();
    const pool = new ProxyPool(url, 60_000, async () => nodes);
    await pool.refresh();
    const used: string[] = [];
    const adapter = new KeenableAdapter(async (req) => {
      used.push(req.proxy!.address);
      if (used.length === 1) throw new Error("offline");
      vi.setSystemTime(Date.now() + 100);
      return ok;
    });
    await expect(pool.search(adapter, input, ctx)).rejects.toThrow("offline");
    expect(used).toEqual(["1.1.1.1"]);
    expect(pool.snapshot("keenable").nodes[1]).toMatchObject({
      available: false,
      failures: 1,
      inflight: 0
    });
    expect(pool.snapshot("duckduckgo").nodes[0]).toMatchObject({ available: true, failures: 0 });
    await pool.search(adapter, input, ctx);
    expect(pool.snapshot("keenable").nodes[0]).toMatchObject({
      id: "8.8.8.8:3128",
      success: 1,
      latencyMs: 100
    });
    await vi.advanceTimersByTimeAsync(31_000);
    for (let i = 0; i < 8; i++) await pool.search(adapter, input, ctx);
    expect(used.slice(1, 9)).toEqual(Array(8).fill("8.8.8.8"));
    expect(used[9]).toBe("1.1.1.1");
  });
  it("ignores an old collection completing after a subscription is replaced or removed", async () => {
    let finish!: (text: string) => void;
    const old = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const pool = new ProxyPool(url, 60_000, async (source) =>
      source === url ? old : "8.8.8.8:3128"
    );
    const pending = pool.refresh();
    pool.configure("https://feed.example/new", 60_000);
    await pool.refresh();
    finish("1.1.1.1:8080");
    await pending;
    expect(pool.snapshot("exa").nodes.map((n) => n.id)).toEqual(["8.8.8.8:3128"]);
    pool.configure(undefined, 60_000);
    expect(pool.snapshot("exa")).toMatchObject({ enabled: false, nodes: [], refreshFailed: false });
    pool.stop();
  });

  it("spreads concurrent calls, then prefers the lower latency node given equal results", async () => {
    vi.useFakeTimers();
    const pool = new ProxyPool(url, 60_000, async () => nodes);
    await pool.refresh();
    const calls: string[] = [];
    const adapter = new KeenableAdapter(async (req) => {
      calls.push(req.proxy!.address);
      await new Promise((r) => setTimeout(r, req.proxy?.port === 8080 ? 1000 : 50));
      return ok;
    });
    const pending = Promise.all([
      pool.search(adapter, input, ctx),
      pool.search(adapter, input, ctx)
    ]);
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
    expect(calls).toEqual(["1.1.1.1", "8.8.8.8"]);
    const next = pool.search(adapter, input, ctx);
    await vi.advanceTimersByTimeAsync(50);
    await next;
    expect(calls[2]).toBe("8.8.8.8");
    expect(pool.snapshot("keenable").nodes[0]).toMatchObject({ latencyMs: 50, success: 2 });
  });

  it("respects Retry-After across nodes and isolates credentials and custom endpoints", async () => {
    vi.useFakeTimers();
    const pool = new ProxyPool(url, 60_000, async () => nodes);
    await pool.refresh();
    const calls: Array<string | undefined> = [];
    const adapter = new KeenableAdapter(async (req) => {
      calls.push(req.proxy?.address);
      if (calls.length === 1) return { status: 429, headers: { "retry-after": "90" }, text: "" };
      return ok;
    });
    await expect(pool.search(adapter, input, ctx)).rejects.toMatchObject({
      failure: { code: "rate_limited" }
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(pool.search(adapter, input, ctx)).rejects.toBeInstanceOf(AnonymousCooldownError);
    expect(calls).toHaveLength(1);
    await pool.search(adapter, input, { ...ctx, credential: "secret" });
    await pool.search(adapter, input, { ...ctx, endpoint: "https://example.org/" });
    await vi.advanceTimersByTimeAsync(30_001);
    await pool.search(adapter, input, ctx);
    expect(calls).toEqual(["1.1.1.1", undefined, undefined, "8.8.8.8"]);
  });
  it("does not penalize hedge cancellation or count empty pages as hits", async () => {
    const pool = new ProxyPool(url, 60_000, async () => nodes);
    await pool.refresh();
    const controller = new AbortController();
    const adapter = new DuckDuckGoAdapter(async (req) => {
      expect(req.proxy?.address).toBe("1.1.1.1");
      controller.abort();
      throw new Error("cancelled");
    });
    await expect(
      pool.search(adapter, input, { ...ctx, signal: controller.signal })
    ).rejects.toThrow();
    expect(
      pool.snapshot("duckduckgo").nodes.every((n) => n.failures === 0 && n.inflight === 0)
    ).toBe(true);
    await pool.search(new DuckDuckGoAdapter(async () => ({ status: 200, text: "" })), input, ctx);
    expect(pool.snapshot("duckduckgo").nodes[1]).toMatchObject({ empty: 1, success: 0 });
  });
});
