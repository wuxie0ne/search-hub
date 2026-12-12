import { describe, expect, it, vi } from "vitest";
import {
  loadPage,
  PAGE_TTL,
  pageTtlSeconds,
  type PageLoaderResult,
  type PageValidators
} from "../app/page-cache.js";
import { TtlCache } from "../router/cache.js";
import { FetchError } from "../security/fetch-diagnostics.js";

function createClock(start = 1_000_000) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
      return current;
    }
  };
}

function setup() {
  const clock = createClock();
  const cache = new TtlCache({ now: clock.now, sweepIntervalMs: 0 });
  const load = (
    loader: (signal: AbortSignal, validators?: PageValidators) => Promise<PageLoaderResult>,
    url = "https://example.com/blog/post",
    options: { signal?: AbortSignal; refresh?: boolean } = {}
  ) => loadPage(cache, "page:1", url, loader, options.signal, options.refresh, { now: clock.now });
  return { clock, cache, load };
}

const page = (overrides: Partial<PageLoaderResult> = {}): PageLoaderResult => ({
  url: "https://example.com/blog/post",
  content: "hello world",
  kind: "html",
  fetchedAt: "2024-01-01T00:00:00.000Z",
  ...overrides
});

describe("pageTtlSeconds", () => {
  it("assigns the documented freshness windows", () => {
    expect(pageTtlSeconds("https://example.com/blog")).toBe(PAGE_TTL.ordinary);
    expect(pageTtlSeconds("https://docs.example.com/guide")).toBe(PAGE_TTL.docs);
    expect(pageTtlSeconds("https://docs.example.com/v2.1/guide")).toBe(PAGE_TTL.versionedDocs);
    expect(
      pageTtlSeconds("https://github.com/a/b/commit/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
    ).toBe(PAGE_TTL.commit);
    expect(pageTtlSeconds("https://github.com/a/b/issues/12")).toBe(PAGE_TTL.githubIssue);
    expect(pageTtlSeconds("https://github.com/a/b/pull/12")).toBe(PAGE_TTL.githubIssue);
    expect(pageTtlSeconds("not a url")).toBe(PAGE_TTL.ordinary);
  });
});

describe("loadPage", () => {
  it("caches a page and reports hits without re-running the loader", async () => {
    const { cache, load, clock } = setup();
    const loader = vi.fn(async () => page());

    await expect(load(loader)).resolves.toMatchObject({ cacheHit: false });
    await expect(load(loader)).resolves.toMatchObject({ cacheHit: true });
    expect(loader).toHaveBeenCalledTimes(1);

    clock.advance(PAGE_TTL.ordinary * 1_000);
    await load(loader);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(cache.get("page:1")).toBeDefined();
  });

  it("coalesces concurrent loads into one loader call", async () => {
    const { load } = setup();
    const loader = vi.fn(async () => page());

    const results = await Promise.all([load(loader), load(loader), load(loader)]);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.cacheHit)).toEqual([false, false, false]);
  });

  it("revalidates expired entries with validators and honours 304", async () => {
    const { load, clock } = setup();
    const validators = { etag: '"v1"', lastModified: "Mon, 01 Jan 2024 00:00:00 GMT" };
    const first = vi.fn(async () => page({ validators }));
    await load(first);

    clock.advance(PAGE_TTL.ordinary * 1_000 + 1);
    const seen: (PageValidators | undefined)[] = [];
    const second = vi.fn(async (_signal: AbortSignal, received?: PageValidators) => {
      seen.push(received);
      return page({ notModified: true });
    });

    await expect(load(second)).resolves.toMatchObject({
      cacheHit: true,
      value: { content: "hello world" }
    });
    expect(seen[0]).toEqual(validators);

    // 304 refreshed the entry for another full window.
    await expect(load(second)).resolves.toMatchObject({ cacheHit: true });
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("never sends validators for a different URL", async () => {
    const { load } = setup();
    await load(async () => page({ validators: { etag: '"v1"' } }));

    let received: PageValidators | undefined = { etag: "sentinel" };
    await load(
      async (_signal, validators) => {
        received = validators;
        return page({ url: "https://example.com/moved" });
      },
      "https://example.com/moved",
      { refresh: true }
    );
    expect(received).toBeUndefined();
  });

  it("strips validators and loader metadata from the public value", async () => {
    const { load } = setup();
    const result = await load(async () => page({ validators: { etag: '"x"' }, noStore: false }));
    expect(Object.keys(result.value).sort()).toEqual(["content", "fetchedAt", "kind", "url"]);
    expect(result.value).not.toHaveProperty("validators");
  });

  it("never persists noStore responses or wall/empty pages", async () => {
    const { cache, load } = setup();
    const loader = vi.fn(async () => page({ noStore: true }));
    await expect(load(loader)).resolves.toMatchObject({ cacheHit: false });
    expect(cache.get("page:1")).toBeUndefined();

    const wall = vi.fn(async () =>
      page({ content: "   ", qualityNotes: [{ code: "wall", message: "login required" }] })
    );
    await load(wall);
    expect(cache.get("page:1")).toBeUndefined();
    await load(wall);
    expect(wall).toHaveBeenCalledTimes(2);
  });

  it("serves a stale-marked copy for one hour on transient outages", async () => {
    const { load, clock } = setup();
    await load(async () => page());

    clock.advance(PAGE_TTL.ordinary * 1_000 + 1);
    const failing = vi.fn(async (): Promise<PageLoaderResult> => {
      throw new FetchError("timeout", "Request timed out after 15000ms");
    });

    const stale = await load(failing);
    expect(stale.cacheHit).toBe(true);
    expect(stale.value.content).toBe("hello world");
    expect(stale.value.qualityNotes?.at(-1)?.code).toBe("stale_cache");
    expect(stale.value.fetchedAt).toBe("2024-01-01T00:00:00.000Z");

    // Still served inside the stale window, refreshed upstream after it.
    await expect(load(failing)).resolves.toMatchObject({ cacheHit: true });
    expect(failing).toHaveBeenCalledTimes(1);

    clock.advance(3_600_001);
    await expect(load(failing)).rejects.toMatchObject({ code: "timeout" });
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it("propagates errors instead of serving stale on refresh, abort, policy, or busy", async () => {
    const { load, clock } = setup();
    await load(async () => page());
    clock.advance(PAGE_TTL.ordinary * 1_000 + 1);

    const timeout = async () => {
      throw new FetchError("timeout", "slow");
    };
    await expect(load(timeout, undefined, { refresh: true })).rejects.toMatchObject({
      code: "timeout"
    });
    await expect(
      load(async () => {
        throw new FetchError("ssrf_blocked", "Blocked target hostname");
      })
    ).rejects.toMatchObject({ code: "ssrf_blocked" });
    await expect(
      load(async () => {
        throw Object.assign(new Error("Concurrency limit reached"), {
          name: "BusyError",
          code: "busy"
        });
      })
    ).rejects.toMatchObject({ name: "BusyError" });

    const controller = new AbortController();
    controller.abort();
    await expect(load(timeout, undefined, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError"
    });
  });

  it("keeps backwards compatibility with directly seeded FetchedPage entries", async () => {
    const { cache, load } = setup();
    cache.set("page:1", page({ content: "seeded" }), 3_600);

    const loader = vi.fn(async () => page({ content: "fresh" }));
    await expect(load(loader)).resolves.toMatchObject({
      cacheHit: true,
      value: { content: "seeded" }
    });
    expect(loader).not.toHaveBeenCalled();
  });
});

it("does not return a cached body after a refresh confirms removal", async () => {
  const { load } = setup();
  await load(async () => page());
  const removed = async () => {
    throw new FetchError("http_error", "removed", 410);
  };
  await expect(load(removed, undefined, { refresh: true })).rejects.toMatchObject({
    httpStatus: 410
  });
  await expect(load(removed)).rejects.toMatchObject({ httpStatus: 410 });
});
