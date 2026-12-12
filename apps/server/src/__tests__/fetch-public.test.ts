import { EventEmitter } from "node:events";
import type { IncomingHttpHeaders, RequestOptions } from "node:http";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { describeFetchError, looksLikeMarkdownSource } from "../security/fetch-diagnostics.js";
import { fetchPublicText, requestPublicHttp } from "../security/ssrf.js";

interface Fixture {
  headers: IncomingHttpHeaders;
  status?: number;
  body?: string | Buffer;
  onRead?: () => void;
  delayMs?: number;
}

const { fixtures, htmlFixtures, requests, lookup } = vi.hoisted(() => ({
  fixtures: new Map<string, Fixture>(),
  htmlFixtures: new Map<string, Fixture>(),
  requests: [] as { url: string; options: RequestOptions }[],
  lookup: vi.fn()
}));

vi.mock("node:dns/promises", () => ({ lookup }));

vi.mock("node:https", () => ({
  request: (url: URL, options: RequestOptions, respond: (res: Readable) => void) => {
    requests.push({ url: url.href, options });
    const accept = (options.headers as Record<string, string> | undefined)?.Accept;
    const htmlFixture =
      accept && !accept.includes("text/markdown") ? htmlFixtures.get(url.href) : undefined;
    const fixture = htmlFixture ?? fixtures.get(url.href);
    if (!fixture) throw new Error(`Missing response fixture for ${url.href}`);
    const stream = new Readable({
      read() {
        fixture.onRead?.();
        this.push(fixture.body ?? null);
        this.push(null);
      }
    });
    const response = Object.assign(stream, {
      statusCode: fixture.status ?? 200,
      headers: fixture.headers
    });
    const request = new EventEmitter();
    return Object.assign(request, {
      end() {
        if (fixture.delayMs === undefined) {
          respond(response);
          return;
        }
        const signal = options.signal;
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          respond(response);
        }, fixture.delayMs);
        function onAbort() {
          clearTimeout(timer);
          request.emit("error", signal?.reason);
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      }
    });
  }
}));

const options = { timeoutMs: 1_000 };

beforeEach(() => {
  fixtures.clear();
  htmlFixtures.clear();
  requests.length = 0;
  lookup.mockReset().mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
});

describe("public document fetching", () => {
  it("rejects declared PDFs at the final response headers before reading the body", async () => {
    const url = "https://arxiv.org/pdf/1706.03762v7";
    const onRead = vi.fn();
    fixtures.set("https://example.com/paper", {
      status: 302,
      headers: { location: url, "content-type": "application/pdf" }
    });
    fixtures.set(url, {
      headers: { "content-type": "Application/PDF; charset=binary", "content-length": "2250000" },
      onRead
    });
    const error = await fetchPublicText("https://example.com/paper", options).catch(
      describeFetchError
    );
    expect(error).toMatchObject({
      code: "unsupported_content_type",
      details: {
        kind: "pdf",
        contentType: "application/pdf",
        hint: expect.any(String),
        alternates: [
          { kind: "full-text", url: "https://arxiv.org/html/1706.03762v7" },
          { kind: "abstract", url: "https://arxiv.org/abs/1706.03762v7" }
        ]
      }
    });
    expect(Buffer.byteLength(JSON.stringify(error))).toBeLessThan(1024);
    expect(onRead).not.toHaveBeenCalled();
  });

  it("detects a mislabeled PDF and retains the abstract candidate when arXiv HTML is missing", async () => {
    const pdfUrl = "https://arxiv.org/pdf/2604.10739v1";
    fixtures.set(pdfUrl, {
      body: gzipSync("%PDF-1.7\n%\x00\x00"),
      headers: { "content-type": "text/plain", "content-encoding": "gzip" }
    });
    await expect(fetchPublicText(pdfUrl, options)).rejects.toMatchObject({
      code: "unsupported_content_type",
      details: { kind: "pdf", contentType: "text/plain" }
    });
    const htmlUrl = "https://arxiv.org/html/2604.10739v1";
    fixtures.set(htmlUrl, { status: 404, headers: { "content-type": "application/pdf" } });
    await expect(fetchPublicText(htmlUrl, options)).rejects.toMatchObject({
      code: "http_error",
      httpStatus: 404,
      details: { alternates: [{ kind: "abstract", url: "https://arxiv.org/abs/2604.10739v1" }] }
    });
  });

  it("detects binary GitHub raw responses and preserves actual raw Markdown", async () => {
    const url = "https://github.com/example/repo/blob/main/README.md";
    const rawUrl = "https://raw.githubusercontent.com/example/repo/main/README.md";
    fixtures.set(rawUrl, {
      body: Buffer.from([0x00, 0x07]),
      headers: { "content-type": "text/plain" }
    });
    await expect(fetchPublicText(url, options)).rejects.toMatchObject({
      code: "unsupported_content_type",
      details: { kind: "binary" }
    });
    fixtures.set(rawUrl, {
      body: "# Readme\n\nExample.\n",
      headers: { "content-type": "text/plain" }
    });
    await expect(fetchPublicText(url, options)).resolves.toMatchObject({
      url: rawUrl,
      kind: "markdown",
      contentType: "text/plain",
      content: "# Readme\n\nExample."
    });
  });

  it("renders GitHub PR descriptions, labels, and comments within one Markdown budget", async () => {
    const url = "https://github.com/example/repo/pull/12";
    const api = "https://api.github.com/repos/example/repo/issues/12";
    const issue = {
      title: "Fix options",
      state: "closed",
      user: { login: "maintainer" },
      labels: [{ name: "bug" }],
      body: `Preserve the original request.\n\n${"x".repeat(4_500)}`,
      comments: 17,
      pull_request: { merged_at: "2026-11-30T12:00:00Z" }
    };
    fixtures.set(api, { body: JSON.stringify(issue), headers: {} });
    fixtures.set(`${api}/comments?per_page=8`, {
      body: JSON.stringify(
        Array.from({ length: 8 }, (_, i) => ({
          id: i + 1,
          body: "comment ".repeat(120),
          user: null
        }))
      ),
      headers: {}
    });
    const page = await fetchPublicText(url, options);
    expect(page).toMatchObject({
      url,
      kind: "markdown",
      contentType: "text/markdown",
      qualityNotes: [{ code: "github_discussion_truncated" }]
    });
    expect(page.content).toContain("Preserve the original request.");
    expect(page.content).toContain("· merged · @maintainer");
    expect(page.content).toContain("Labels: bug");
    expect(page.content).toContain(`${url}#issuecomment-1`);
    expect(page.content.length).toBeLessThanOrEqual(6_000);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.options.headers).not.toHaveProperty("Authorization");
  });

  it("reports GitHub rate limits and keeps the issue body when comments are limited", async () => {
    const url = "https://github.com/example/repo/issues/12";
    const api = "https://api.github.com/repos/example/repo/issues/12";
    const headers = { "retry-after": "45" };
    fixtures.set(api, { status: 403, headers });
    const error = await fetchPublicText(url, options).catch(describeFetchError);
    expect(error).toMatchObject({
      code: "rate_limited",
      details: { hint: expect.stringContaining("GitHub"), httpStatus: 403, retryAfterSec: 45 }
    });
    expect(requests.map(({ url }) => url)).toEqual([api]);

    fixtures.set(api, {
      headers: {},
      body: JSON.stringify({
        title: "Error report",
        state: "open",
        body: "Reproduction environment.",
        comments: 1
      })
    });
    fixtures.set(`${api}/comments?per_page=8`, { status: 429, headers });
    await expect(fetchPublicText(url, options)).resolves.toMatchObject({
      content: expect.stringContaining("Reproduction environment."),
      qualityNotes: [{ code: "github_comments_unavailable", retryAfterSec: 45 }]
    });
  });

  it("reads mislabeled HTML and marks thin extraction before output truncation", async () => {
    const url = "https://example.com/read";
    const content =
      "<!DOCTYPE html><html><body><main><h1>Doc</h1><p>An example.</p></main></body></html>";
    fixtures.set(url, { body: content, headers: { "content-type": "application/octet-stream" } });
    const page = await fetchPublicText(url, options);
    expect(page).toMatchObject({
      kind: "html",
      contentType: "application/octet-stream",
      content: "## Doc\n\nAn example."
    });
    expect(page.qualityNotes).toBeUndefined();

    const shell = content.replace("</body>", `<script>/*${"x".repeat(103_000)}*/</script></body>`);
    fixtures.set(url, { body: shell, headers: { "content-type": "text/html" } });
    await expect(fetchPublicText(url, { ...options, maxCharacters: 1 })).resolves.toMatchObject({
      content: "#",
      qualityNotes: [
        { code: "thin_extraction", htmlBytes: shell.length, extractedChars: page.content.length }
      ]
    });
  });

  it("keeps wire and decoded size limits and isolates document policy from provider requests", async () => {
    const url = "https://example.com/download";
    const bigText = Buffer.alloc(2 * 1024 * 1024 + 1, "x");
    fixtures.set(url, { body: bigText, headers: { "content-type": "text/plain" } });
    await expect(fetchPublicText(url, options)).rejects.toMatchObject({
      code: "response_too_large"
    });
    fixtures.set(url, {
      body: gzipSync(bigText),
      headers: { "content-type": "text/plain", "content-encoding": "gzip" }
    });
    await expect(fetchPublicText(url, options)).rejects.toMatchObject({
      code: "response_too_large"
    });
    fixtures.set(url, {
      body: "%PDF-1.7",
      headers: { "content-type": "application/pdf" }
    });
    await expect(requestPublicHttp({ url })).resolves.toMatchObject({
      body: Buffer.from("%PDF-1.7")
    });
  });

  it("validates destinations on redirects and keeps the pinned Node 24 lookup contract", async () => {
    const url = "https://example.com/redirect";
    fixtures.set(url, {
      status: 302,
      headers: { location: "https://127.0.0.1/" }
    });
    await expect(fetchPublicText(url, options)).rejects.toMatchObject({ code: "ssrf_blocked" });
    expect(requests).toHaveLength(1);
    const lookup = requests[0]?.options.lookup;
    const cb = vi.fn();
    lookup?.("example.com", { all: true }, cb);
    expect(cb).toHaveBeenCalledWith(null, [{ address: "8.8.8.8", family: 4 }]);
  });
});

describe("Markdown representation selection", () => {
  const url = "https://example.com/docs";
  const mdx =
    "---\r\ntitle: Guide\r\n---\r\n\r\n# Quick Start {/* heading */}\n\n<Intro />\n<Tabs>\n</Tabs>";
  const html =
    '<!doctype html><html><head><title>Rendered guide</title><meta property="article:published_time" content="2026-12-07T00:00:00Z"></head><body><main><h1>Quick Start</h1><p>Read this rendered text.</p></main></body></html>';

  it("recognizes each Markdown source signal in the first 8,000 characters", () => {
    expect(looksLikeMarkdownSource("text", "---\r\ntitle: Guide\r\n---\r\n")).toBe(true);
    expect(looksLikeMarkdownSource("markdown", "<Intro />\n<Tabs>\n</Tabs>")).toBe(true);
    expect(looksLikeMarkdownSource("text", "# Quick Start {/* slug */}")).toBe(true);
    expect(looksLikeMarkdownSource("text", "<Intro />\n<Tabs>")).toBe(false);
    expect(looksLikeMarkdownSource("text", `# Guide\n${"x".repeat(8_000)}{/* outside */}`)).toBe(
      false
    );
    for (const kind of ["html", "json", "pdf", "binary"] as const) {
      expect(looksLikeMarkdownSource(kind, mdx)).toBe(false);
    }
  });

  it("uses the HTML representation and changes only Accept", async () => {
    fixtures.set(url, { headers: { "content-type": "text/plain" }, body: mdx });
    htmlFixtures.set(url, { headers: { "content-type": "text/html; charset=utf-8" }, body: html });

    const page = await fetchPublicText(url, options);
    expect(page).toMatchObject({
      kind: "html",
      contentType: "text/html",
      title: "Rendered guide",
      publishedAt: "2026-12-07T00:00:00Z",
      qualityNotes: [
        {
          code: "markdown_representation_rejected",
          htmlBytes: html.length,
          extractedChars: mdx.length
        }
      ]
    });
    expect(page.content).toContain("Read this rendered text.");
    expect(page.content).not.toContain("{/*");
    expect(requests.map((request) => request.url)).toEqual([url, url]);
    const firstHeaders = requests[0]?.options.headers;
    expect(firstHeaders).toMatchObject({ Accept: expect.stringContaining("text/markdown") });
    expect(requests[1]?.options.headers).toEqual({
      ...firstHeaders,
      Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8"
    });
  });

  it("keeps clean Markdown byte-for-byte and requests it once", async () => {
    const routing = "# Routing\r\n\r\nOrdinary **Markdown**.\r\n";
    fixtures.set(url, { headers: { "content-type": "text/markdown" }, body: routing });
    const page = await fetchPublicText(url, options);
    expect(page).toMatchObject({ kind: "markdown", content: routing });
    expect(page.qualityNotes).toBeUndefined();
    expect(requests).toHaveLength(1);
  });

  it("reads an initial HTML representation once", async () => {
    fixtures.set(url, { headers: { "content-type": "text/html" }, body: html });
    const page = await fetchPublicText(url, options);
    expect(page).toMatchObject({ kind: "html", title: "Rendered guide" });
    expect(page.qualityNotes).toBeUndefined();
    expect(requests).toHaveLength(1);
  });

  it("reports thin extraction alongside the representation change", async () => {
    const thinHtml = html.replace("</body>", `<script>/*${"x".repeat(3_000)}*/</script></body>`);
    fixtures.set(url, { headers: { "content-type": "text/plain" }, body: mdx });
    htmlFixtures.set(url, { headers: { "content-type": "text/html" }, body: thinHtml });
    const page = await fetchPublicText(url, options);
    expect(page.qualityNotes?.map((note) => note.code)).toEqual([
      "markdown_representation_rejected",
      "thin_extraction"
    ]);
  });

  it.each([
    {
      name: "HTTP 500",
      fixture: { headers: {}, status: 500, body: "Untrusted response body" },
      reason: "500"
    },
    {
      name: "PDF",
      fixture: { headers: { "content-type": "application/pdf" }, body: "%PDF-1.7" },
      reason: "unsupported_content_type"
    },
    {
      name: "empty HTML",
      fixture: { headers: { "content-type": "text/html" }, body: "<html><body></body></html>" },
      reason: "no readable HTML"
    }
  ])(
    "keeps the original representation when the fallback returns $name",
    async ({ fixture, reason }) => {
      fixtures.set(url, { headers: { "content-type": "text/plain" }, body: mdx });
      htmlFixtures.set(url, fixture);
      const page = await fetchPublicText(url, options);
      expect(page).toMatchObject({
        kind: "text",
        content: mdx,
        qualityNotes: [
          { code: "markdown_fallback_failed", message: expect.stringContaining(reason) }
        ]
      });
      expect(page.qualityNotes?.[0]?.message).not.toContain("Untrusted response body");
      expect(requests).toHaveLength(2);
    }
  );

  it("keeps the first Markdown source when the site ignores HTML negotiation", async () => {
    fixtures.set(url, { headers: { "content-type": "text/plain" }, body: mdx });
    htmlFixtures.set(url, {
      headers: { "content-type": "text/markdown" },
      body: `${mdx}\nDraft 2`
    });
    await expect(fetchPublicText(url, options)).resolves.toMatchObject({
      kind: "text",
      content: mdx,
      qualityNotes: [{ code: "markdown_fallback_ineffective" }]
    });
    expect(requests).toHaveLength(2);
  });

  it("shares a single deadline across the first request and fallback", async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    try {
      fixtures.set(url, { headers: { "content-type": "text/plain" }, body: mdx, delayMs: 60 });
      htmlFixtures.set(url, { headers: { "content-type": "text/html" }, body: html, delayMs: 80 });
      const start = Date.now();
      const pending = fetchPublicText(url, { timeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(100);
      await expect(pending).resolves.toMatchObject({
        content: mdx,
        qualityNotes: [
          { code: "markdown_fallback_failed", message: expect.stringContaining("timeout") }
        ]
      });
      expect(Date.now() - start).toBe(100);
      expect(requests).toHaveLength(2);
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it("ends fallback DNS waiting on caller cancellation before opening a connection", async () => {
    fixtures.set(url, { headers: { "content-type": "text/plain" }, body: mdx });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let finishLookup!: (records: { address: string; family: number }[]) => void;
    const dns = new Promise<{ address: string; family: number }[]>((resolve) => {
      finishLookup = resolve;
    });
    lookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }]).mockImplementationOnce(() => {
      markStarted();
      return dns;
    });
    const controller = new AbortController();
    const pending = expect(
      fetchPublicText(url, { ...options, signal: controller.signal })
    ).rejects.toMatchObject({
      code: "timeout"
    });
    await started;
    controller.abort(new Error("Canceled by the test caller"));
    await pending;
    finishLookup([{ address: "8.8.8.8", family: 4 }]);
    expect(requests).toHaveLength(1);
  });

  it("preserves the Markdown when the fallback redirect targets a blocked address", async () => {
    fixtures.set(url, { headers: { "content-type": "text/plain" }, body: mdx });
    htmlFixtures.set(url, { status: 302, headers: { location: "https://127.0.0.1/" } });
    await expect(fetchPublicText(url, options)).resolves.toMatchObject({
      content: mdx,
      qualityNotes: [
        { code: "markdown_fallback_failed", message: expect.stringContaining("ssrf_blocked") }
      ]
    });
    expect(requests.map((request) => request.url)).toEqual([url, url]);
  });
});

it("revalidates original pages without forwarding validators to redirects", async () => {
  const url = "https://docs.example.com/start";
  const dest = "https://other.example.com/article";
  const validators = { etag: '"rev1"', lastModified: "Sat, 12 Dec 2026 00:00:00 GMT" };
  fixtures.set(url, { status: 304, headers: {} });
  expect(await fetchPublicText(url, { ...options, validators })).toMatchObject({
    notModified: true
  });
  expect(requests[0]?.options.headers).toMatchObject({
    "If-None-Match": validators.etag,
    "If-Modified-Since": validators.lastModified
  });
  fixtures.set(url, { status: 302, headers: { location: dest } });
  fixtures.set(dest, {
    headers: { "content-type": "text/plain", "cache-control": "no-store" },
    body: "article"
  });
  const page = await fetchPublicText(url, { ...options, validators });
  expect(page.noStore).toBe(true);
  expect(requests.at(-1)?.options.headers).not.toHaveProperty("If-None-Match");
  expect(requests.at(-1)?.options.headers).not.toHaveProperty("If-Modified-Since");
});
