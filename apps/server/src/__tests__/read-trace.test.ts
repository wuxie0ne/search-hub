import { describe, expect, it } from "vitest";
import { ReadTrace, type ReadTraceEvent } from "../app/read-trace.js";

function event(overrides: Partial<ReadTraceEvent> = {}): ReadTraceEvent {
  return {
    kind: "search",
    requestId: "req-0001-abcd-efgh",
    status: "ok",
    latencyMs: 42,
    ...overrides
  };
}

describe("ReadTrace", () => {
  it("lists newest first with ISO timestamps from the injected clock", () => {
    let now = 1_700_000_000_000;
    const trace = new ReadTrace({ capacity: 10, now: () => now });

    trace.add(event({ requestId: "req-first" }));
    now += 1_000;
    trace.add(event({ requestId: "req-second", kind: "fetch" }));
    now += 1_000;
    trace.add(event({ requestId: "req-third", kind: "snapshot" }));

    const reads = trace.list();
    expect(reads.map((read) => read.requestId)).toEqual(["req-third", "req-second", "req-first"]);
    expect(reads.map((read) => read.kind)).toEqual(["snapshot", "fetch", "search"]);
    expect(reads[0]?.time).toBe(new Date(1_700_000_002_000).toISOString());
    expect(reads.map((read) => read.seq)).toEqual([3, 2, 1]);
  });

  it("never exposes a full search ID and keeps a correlatable mask", () => {
    const trace = new ReadTrace({ capacity: 5 });
    const searchId = "snp_abcdefghijklmnopqrstuvwxyz012345";

    trace.add(event({ kind: "snapshot", searchId }));
    trace.add(event({ kind: "fetch", searchId }));

    const reads = trace.list();
    expect(reads).toHaveLength(2);
    for (const read of reads) {
      expect(read.searchId).toBeDefined();
      expect(read.searchId).not.toBe(searchId);
      expect(read.searchId).not.toContain(searchId);
      expect(read.searchId?.length).toBeLessThan(searchId.length);
      expect(searchId.startsWith("snp_abcdefghij")).toBe(true);
      expect(read.searchId?.startsWith("snp_")).toBe(true);
      expect(JSON.stringify(read)).not.toContain(searchId);
    }
    expect(reads[0]?.searchId).toBe(reads[1]?.searchId);

    trace.add(event({ requestId: "req-tiny", searchId: "short" }));
    expect(trace.list()[0]?.searchId).toBe("•••••");
  });

  it("redacts URLs, queries and credential shapes from free-text fields", () => {
    const trace = new ReadTrace({ capacity: 5 });

    trace.add({
      ...event({
        requestId: "req-safe-1",
        status: "https://example.com/search?q=secret",
        source: "Bearer abc.def.ghi",
        errorCode: "token=sk-live-123",
        latencyMs: 12.7
      }),
      // Callers may pass richer objects at runtime; extras must be ignored.
      query: "private search terms",
      url: "https://example.com/private",
      token: "sk-live-123"
    } as unknown as ReadTraceEvent);

    const read = trace.list()[0];
    expect(read).toBeDefined();
    expect(read?.status).toBe("[redacted]");
    expect(read?.source).toBe("[redacted]");
    expect(read?.errorCode).toBe("[redacted]");
    expect(read?.latencyMs).toBe(13);
    const serialized = JSON.stringify(read);
    expect(serialized).not.toContain("example.com");
    expect(serialized).not.toContain("private");
    expect(serialized).not.toContain("sk-live");
    expect(serialized).not.toContain("Bearer");
    expect(read).not.toHaveProperty("query");
    expect(read).not.toHaveProperty("url");
    expect(read).not.toHaveProperty("token");
  });

  it("marks failures and cache hits without changing the contract", () => {
    const trace = new ReadTrace({ capacity: 5 });
    trace.add(
      event({
        kind: "fetch",
        requestId: "req-cached",
        status: "ok",
        cacheHit: true,
        source: "readability",
        latencyMs: 3
      })
    );
    trace.add(
      event({
        kind: "fetch",
        requestId: "req-timeout",
        status: "error",
        cacheHit: false,
        errorCode: "ETIMEDOUT",
        source: "ssrf"
      })
    );

    const [timeout, cached] = trace.list();
    expect(timeout).toMatchObject({
      requestId: "req-timeout",
      status: "error",
      errorCode: "ETIMEDOUT",
      source: "ssrf",
      cacheHit: false
    });
    expect(cached).toMatchObject({ cacheHit: true, source: "readability" });
    expect(cached).not.toHaveProperty("errorCode");
  });

  it("bounds memory with a ring and keeps the most recent entries", () => {
    const trace = new ReadTrace({ capacity: 3 });
    for (let i = 1; i <= 5; i += 1) {
      trace.add(event({ requestId: `req-${i}` }));
    }

    expect(trace.size).toBe(3);
    expect(trace.capacity).toBe(3);
    expect(trace.list().map((read) => read.requestId)).toEqual(["req-5", "req-4", "req-3"]);
    expect(trace.list(2).map((read) => read.requestId)).toEqual(["req-5", "req-4"]);
    expect(trace.list(0)).toEqual([]);
  });

  it("defaults to a 200-entry ring", () => {
    const trace = new ReadTrace();
    expect(trace.capacity).toBe(200);
    for (let i = 0; i < 250; i += 1) trace.add(event({ requestId: `req-${i}` }));
    expect(trace.size).toBe(200);
    expect(trace.list()[0]?.requestId).toBe("req-249");
    expect(trace.list().at(-1)?.requestId).toBe("req-50");
  });

  it("drops malformed events instead of storing partial diagnostics", () => {
    const trace = new ReadTrace({ capacity: 5 });
    const bad: unknown[] = [
      { kind: "index", requestId: "req-1", status: "ok", latencyMs: 1 },
      { kind: "search", requestId: "", status: "ok", latencyMs: 1 },
      { kind: "search", status: "ok", latencyMs: 1 },
      null,
      undefined,
      "search"
    ];

    for (const candidate of bad) trace.add(candidate as ReadTraceEvent);
    expect(trace.size).toBe(0);
    expect(trace.list()).toEqual([]);

    trace.add(event({ latencyMs: Number.NaN, status: "" }));
    expect(trace.list()[0]).toMatchObject({ latencyMs: 0, status: "unknown" });
  });

  it("clears all diagnostics and never mutates listed entries", () => {
    const trace = new ReadTrace({ capacity: 5 });
    trace.add(event({ requestId: "req-a" }));

    const first = trace.list()[0]!;
    (first as { status: string }).status = "mutated";
    expect(trace.list()[0]?.status).toBe("ok");

    trace.clear();
    expect(trace.size).toBe(0);
    expect(trace.list()).toEqual([]);

    trace.add(event({ requestId: "req-b" }));
    expect(trace.list().map((read) => read.requestId)).toEqual(["req-b"]);
  });
});
