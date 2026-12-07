import { EventEmitter } from "node:events";
import type { IncomingHttpHeaders, RequestOptions } from "node:http";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { describeFetchError } from "../security/fetch-diagnostics.js";
import { fetchPublicText, requestPublicHttp } from "../security/ssrf.js";

interface Fixture {
  headers: IncomingHttpHeaders;
  status?: number;
  body?: string | Buffer;
  onRead?: () => void;
}

const { fixtures, requests } = vi.hoisted(() => ({
  fixtures: new Map<string, Fixture>(),
  requests: [] as { url: string; options: RequestOptions }[]
}));

vi.mock("node:dns/promises", () => ({
  lookup: async () => [{ address: "8.8.8.8", family: 4 }]
}));

vi.mock("node:https", () => ({
  request: (url: URL, options: RequestOptions, respond: (res: Readable) => void) => {
    requests.push({ url: url.href, options });
    const fixture = fixtures.get(url.href);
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
    return Object.assign(new EventEmitter(), { end: () => respond(response) });
  }
}));

const options = { timeoutMs: 1_000 };

describe("public document fetching", () => {
  beforeEach(() => {
    fixtures.clear();
    requests.length = 0;
  });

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
