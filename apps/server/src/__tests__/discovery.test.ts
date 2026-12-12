import { describe, expect, it } from "vitest";
import { discover } from "../security/discovery.js";
import { FetchError, requestPublicHttp } from "../security/ssrf.js";

type Route = string | { status: number; body?: string };

function harness(routes: Record<string, Route>) {
  const calls: string[] = [];
  const fetcher = async (options: { url: string }) => {
    calls.push(options.url);
    const route = routes[options.url];
    if (route === undefined) throw new Error(`Missing fixture for ${options.url}`);
    const spec = typeof route === "string" ? { status: 200, body: route } : route;
    return {
      status: spec.status,
      url: options.url,
      headers: {},
      body: Buffer.from(spec.body ?? "")
    };
  };
  return { fetcher: fetcher as unknown as typeof requestPublicHttp, calls };
}

const signal = new AbortController().signal;
const start = "https://example.com/docs/start";

describe("discover", () => {
  it("reads llms.txt and sitemap.xml and keeps only same-host links", async () => {
    const llms = [
      "# Example",
      "- [Rust async guide](https://example.com/docs/rust/async)",
      "- [Other site](https://other.example.net/docs/rust)",
      "- [Relative python](/docs/python)",
      "> Full index: https://example.com/llms-full.txt"
    ].join("\n");
    const sitemap = [
      "<urlset>",
      "<url><loc>https://example.com/docs/rust/async</loc></url>",
      "<url><loc>https://example.com/docs/js/</loc></url>",
      "<url><loc>https://evil.example.org/docs/rust</loc></url>",
      "</urlset>"
    ].join("");
    const { fetcher, calls } = harness({
      "https://example.com/llms.txt": llms,
      "https://example.com/sitemap.xml": sitemap
    });

    const page = await discover(start, "rust async", signal, fetcher);

    expect(calls.sort()).toEqual([
      "https://example.com/llms.txt",
      "https://example.com/sitemap.xml"
    ]);
    expect(page.kind).toBe("markdown");
    expect(page.title).toBe("Discovery: example.com");
    expect(page.content).toContain("](https://example.com/docs/rust/async)");
    expect(page.content).toContain("](https://example.com/docs/python)");
    expect(page.content).toContain("](https://example.com/llms-full.txt)");
    expect(page.content).not.toContain("other.example.net");
    expect(page.content).not.toContain("evil.example.org");
    expect(page.content.indexOf("rust/async")).toBeLessThan(page.content.indexOf("docs/python"));
  });

  it("prefers a version match from the query", async () => {
    const llms = [
      "- [Async runtime 1.x](https://example.com/docs/async-1)",
      "- [Async runtime 2.0](https://example.com/docs/async-2)"
    ].join("\n");
    const { fetcher } = harness({
      "https://example.com/llms.txt": llms,
      "https://example.com/sitemap.xml": "<urlset></urlset>"
    });

    const page = await discover(start, "async 2.0", signal, fetcher);

    expect(page.content.indexOf("async-2")).toBeLessThan(page.content.indexOf("async-1"));
  });

  it("prefers Markdown counterparts", async () => {
    const llms = [
      "- [Guide](https://example.com/docs/guide)",
      "- [Guide source](https://example.com/docs/guide.md)"
    ].join("\n");
    const { fetcher } = harness({
      "https://example.com/llms.txt": llms,
      "https://example.com/sitemap.xml": "<urlset></urlset>"
    });

    const page = await discover(start, "guide", signal, fetcher);

    expect(page.content.indexOf("guide.md")).toBeLessThan(
      page.content.indexOf("](https://example.com/docs/guide)")
    );
  });

  it("degrades gracefully when an index is unavailable", async () => {
    const { fetcher } = harness({
      "https://example.com/llms.txt": "- [Only](https://example.com/only)",
      "https://example.com/sitemap.xml": { status: 503 }
    });

    const page = await discover(start, "", signal, fetcher);

    expect(page.content).toContain("](https://example.com/only)");
    expect(page.qualityNotes).toEqual([
      expect.objectContaining({ code: "discovery_source_unavailable" })
    ]);
  });

  it("does not crawl child sitemaps", async () => {
    const { fetcher, calls } = harness({
      "https://example.com/llms.txt": "",
      "https://example.com/sitemap.xml":
        "<sitemapindex><sitemap><loc>https://example.com/sitemap-1.xml</loc></sitemap></sitemapindex>"
    });

    const page = await discover(start, "anything", signal, fetcher);

    expect(calls).toHaveLength(2);
    expect(page.content).not.toContain("sitemap-1.xml");
    expect(page.content).toContain("No llms.txt or sitemap.xml entries matched");
    expect(page.qualityNotes).toEqual([
      expect.objectContaining({ code: "discovery_sitemap_index" })
    ]);
  });

  it("caps the markdown link list", async () => {
    const entries = Array.from(
      { length: 60 },
      (_, i) => `<url><loc>https://example.com/docs/page-${i + 1}</loc></url>`
    ).join("");
    const { fetcher } = harness({
      "https://example.com/llms.txt": "",
      "https://example.com/sitemap.xml": `<urlset>${entries}</urlset>`
    });

    const page = await discover(start, "docs", signal, fetcher);

    expect(page.content.match(/\]\(https:\/\/example\.com\//g)).toHaveLength(40);
    expect(page.content).toContain("Showing 40 of 60 discovered links");
  });

  it("propagates an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort(new FetchError("timeout", "Request aborted"));
    const { fetcher, calls } = harness({});

    await expect(discover(start, "q", controller.signal, fetcher)).rejects.toBeInstanceOf(
      FetchError
    );
    expect(calls).toHaveLength(0);
  });
});
