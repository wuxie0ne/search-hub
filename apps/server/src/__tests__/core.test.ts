import { describe, expect, it } from "vitest";
import { RateLimiter } from "../app/rate-limiter.js";
import {
  DEFAULT_SNIPPET_MAX_CHARS,
  filterNegativeTerms,
  normalizeProviderResults,
  normalizeUrl,
  parseInlineQueryOperators,
  relaxBooleanQuery,
  truncateSnippet
} from "../core/normalizer.js";
import { reciprocalRankFusion } from "../core/ranking.js";
import { SecretBox } from "../security/crypto.js";
import {
  htmlToCleanMarkdown,
  isBlockedIpAddress,
  toGithubRawUrl,
  validatePublicUrl
} from "../security/ssrf.js";

describe("core normalizer & ranking", () => {
  it("normalizes URLs, strips www/trailing slashes/tracking params, and canonicalizes GitHub raw URLs", () => {
    expect(normalizeUrl("HTTPS://Example.COM:443/?utm_source=x&b=2&a=1#frag")).toBe(
      "https://example.com/?a=1&b=2"
    );
    expect(normalizeUrl("https://example.com/")).toBe("https://example.com");
    expect(normalizeUrl("https://www.Example.com/docs/guide/")).toBe(
      "https://example.com/docs/guide"
    );
    expect(normalizeUrl("https://github.com/org/repo/raw/refs/heads/main/README.md")).toBe(
      "https://raw.githubusercontent.com/org/repo/main/README.md"
    );
    expect(
      normalizeUrl("https://raw.githubusercontent.com/org/repo/refs/heads/main/README.md")
    ).toBe("https://raw.githubusercontent.com/org/repo/main/README.md");
    expect(normalizeUrl("ftp://example.com/file")).toBeNull();
  });

  it("truncates oversized snippets at natural boundaries", () => {
    const longText = `${"word ".repeat(260)}tail`;
    const truncated = truncateSnippet(longText);
    expect(truncated.length).toBeLessThanOrEqual(DEFAULT_SNIPPET_MAX_CHARS + 3);
    expect(truncated.endsWith("...")).toBe(true);
    expect(
      normalizeProviderResults("exa", [
        { title: "Doc", url: "https://a.dev", snippet: longText }
      ])[0]?.snippet.length
    ).toBeLessThanOrEqual(DEFAULT_SNIPPET_MAX_CHARS + 3);
  });

  it("deduplicates and merges parallel results with weighted RRF and lossless metadata", () => {
    const listA = normalizeProviderResults("tavily", [
      {
        title: "A1",
        url: "https://a.dev/?utm_medium=web",
        snippet: "short",
        publishedAt: "2026-12-01T00:00:00Z"
      },
      { title: "B1", url: "https://b.dev/post", snippet: "from tavily" }
    ]);
    const listB = normalizeProviderResults("exa", [
      {
        title: "A2",
        url: "https://a.dev",
        snippet: "much longer snippet from exa",
        content: "full text"
      },
      { title: "C1", url: "https://c.dev", snippet: "only exa" }
    ]);

    const { results, deduplicatedCount } = reciprocalRankFusion([
      { items: listA, weight: 1 },
      { items: listB, weight: 2 }
    ]);
    expect(deduplicatedCount).toBe(1);
    expect(results[0]?.normalizedUrl).toBe("https://a.dev");
    expect(results[0]?.providers).toEqual(["tavily", "exa"]);
    expect(results[0]?.snippet).toBe("much longer snippet from exa");
    expect(results[0]?.publishedAt).toBe("2026-12-01T00:00:00Z");
    expect(results[0]?.content).toBe("full text");
    // C1 (weight 2, rank 2) should outrank B1 (weight 1, rank 2)
    expect(results[1]?.normalizedUrl).toBe("https://c.dev");
  });

  it("applies freshness post-calibration and per-domain diversity cap", () => {
    const now = Date.parse("2026-12-02T12:00:00Z");
    const list = normalizeProviderResults("tavily", [
      {
        title: "Stale 2023",
        url: "https://seo.dev/1",
        snippet: "old",
        publishedAt: "2023-05-01T00:00:00Z"
      },
      {
        title: "SEO 2",
        url: "https://seo.dev/2",
        snippet: "two",
        publishedAt: "2026-12-01T00:00:00Z"
      },
      {
        title: "SEO 3",
        url: "https://seo.dev/3",
        snippet: "three",
        publishedAt: "2026-12-01T01:00:00Z"
      },
      { title: "Undated", url: "https://undated.dev/p", snippet: "nodate" },
      {
        title: "Fresh",
        url: "https://fresh.dev/p",
        snippet: "new",
        publishedAt: "2026-12-02T01:00:00Z"
      }
    ]);

    const { results } = reciprocalRankFusion([{ items: list, weight: 1 }], {
      freshness: "week",
      maxPerDomain: 2,
      now
    });

    // Verified fresh items rank ahead of undated and stale items; seo.dev is capped to 2 in primary slice
    const staleIdx = results.findIndex((r) => r.normalizedUrl === "https://seo.dev/1");
    const freshIdx = results.findIndex((r) => r.normalizedUrl === "https://fresh.dev/p");
    const undatedIdx = results.findIndex((r) => r.normalizedUrl === "https://undated.dev/p");
    expect(freshIdx).toBeLessThan(undatedIdx);
    expect(undatedIdx).toBeLessThan(staleIdx);
    const firstThreeDomains = results.slice(0, 3).map((r) => new URL(r.url).hostname);
    expect(firstThreeDomains.filter((d) => d === "seo.dev").length).toBeLessThanOrEqual(2);

    const strict = reciprocalRankFusion([{ items: list, weight: 1 }], {
      freshness: "week",
      strictFreshness: true,
      now
    });
    expect(strict.results.some((r) => r.normalizedUrl === "https://seo.dev/1")).toBe(false);
    expect(strict.results.some((r) => r.normalizedUrl === "https://fresh.dev/p")).toBe(true);
    expect(strict.results.some((r) => r.normalizedUrl === "https://undated.dev/p")).toBe(true);
    expect(strict.unverifiedFreshnessCount).toBe(1);
  });

  it("supports multi-unit cost checks in RateLimiter without partial consumption", () => {
    const limiter = new RateLimiter();
    const t0 = 1_000_000;
    expect(limiter.consume("daily", "tok-1", 5, 60_000, t0, 3)).toMatchObject({
      allowed: true,
      remaining: 2
    });
    expect(limiter.consume("daily", "tok-1", 5, 60_000, t0, 3)).toMatchObject({
      allowed: false,
      remaining: 0
    });
    expect(limiter.consume("daily", "tok-1", 5, 60_000, t0, 2)).toMatchObject({
      allowed: true,
      remaining: 0
    });
  });

  it("parses inline site:/-site:/-term operators without treating negative error codes as exclusions", () => {
    const repoSite = parseInlineQueryOperators("site:github.com/rinchao0721/Melodia");
    expect(repoSite.includeDomains).toEqual(["github.com"]);
    expect(repoSite.cleanedQuery).toBe("rinchao0721/Melodia");

    const pureSite = parseInlineQueryOperators("site:docs.hono.dev -site:csdn.net Hono middleware");
    expect(pureSite.includeDomains).toEqual(["docs.hono.dev"]);
    expect(pureSite.excludeDomains).toEqual(["csdn.net"]);
    expect(pureSite.cleanedQuery).toBe("Hono middleware");

    const errAndNeg = parseInlineQueryOperators(
      '"/api/radio/like" eapi 301 -460 "egoist/mygo" -mygo-cloudmusic'
    );
    expect(errAndNeg.negativeTerms).toEqual(["mygo-cloudmusic"]);
    expect(errAndNeg.hasBooleanOrQuotes).toBe(true);
    expect(relaxBooleanQuery('"NeteaseCloudMusicApi" "eapi" OR "weapi"')).toBe(
      "NeteaseCloudMusicApi eapi weapi"
    );

    const items = normalizeProviderResults("tavily", [
      {
        title: "mygo-cloudmusic",
        url: "https://github.com/egoist/mygo-cloudmusic",
        snippet: "music"
      },
      { title: "mygo", url: "https://github.com/egoist/mygo", snippet: "go native ui" }
    ]);
    const filtered = filterNegativeTerms(items, errAndNeg.negativeTerms);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.url).toBe("https://github.com/egoist/mygo");
  });
});

describe("security primitives", () => {
  it("blocks private, loopback, and metadata IPs and URLs", () => {
    expect(isBlockedIpAddress("127.0.0.1")).toBe(true);
    expect(isBlockedIpAddress("10.0.0.5")).toBe(true);
    expect(isBlockedIpAddress("169.254.169.254")).toBe(true);
    expect(isBlockedIpAddress("192.168.1.1")).toBe(true);
    expect(isBlockedIpAddress("::1")).toBe(true);
    expect(isBlockedIpAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedIpAddress("8.8.8.8")).toBe(false);

    expect(() => validatePublicUrl("http://localhost:8080/test")).toThrow();
    expect(() => validatePublicUrl("http://169.254.169.254/latest/meta-data")).toThrow();
    expect(() => validatePublicUrl("https://api.tavily.com/search")).not.toThrow();
  });

  it("encrypts and decrypts secrets with AAD binding", () => {
    const key = Buffer.alloc(32, 7).toString("base64");
    const box = new SecretBox(key);
    const enc = box.encrypt("tvly-secret-123", "credential:tavily:1");
    expect(box.decrypt(enc, "credential:tavily:1")).toBe("tvly-secret-123");
    expect(() => box.decrypt(enc, "credential:exa:1")).toThrow();
  });

  it("extracts clean Markdown with headings, links, and fenced code blocks while stripping nav/footer", () => {
    const html = `
      <html>
        <head><title>Test Doc</title></head>
        <body>
          <nav><a href="/home">Home</a></nav>
          <main>
            <article>
              <h1>API Guide</h1>
              <p>Read the <a href="https://example.com/docs">official docs</a>.</p>
              <pre><code class="language-ts">const x = 1;</code></pre>
            </article>
          </main>
          <footer>Copyright 2026</footer>
        </body>
      </html>
    `;
    const { title, markdown } = htmlToCleanMarkdown(html, "https://example.com/guide");
    expect(title).toBe("Test Doc");
    expect(markdown).toContain("# API Guide");
    expect(markdown).toContain("[official docs](https://example.com/docs)");
    expect(markdown).toContain("```ts");
    expect(markdown).toContain("const x = 1;");
    expect(markdown).not.toContain("Copyright 2026");
  });

  it("converts GitHub blob URLs to raw URLs and cleans VitePress/MkDocs/title edge cases", () => {
    expect(toGithubRawUrl("https://github.com/drizzle-team/drizzle-orm/blob/main/README.md")).toBe(
      "https://raw.githubusercontent.com/drizzle-team/drizzle-orm/main/README.md"
    );
    expect(toGithubRawUrl("https://github.com/honojs/hono/issues/2493")).toBeNull();

    const viteMkdocsHtml = `
      <html>
        <head><meta property="og:title" content="Custom Response" /></head>
        <body>
          <main>
            <article>
              <h1>Custom Response</h1>
              <h2>Section <a class="header-anchor" href="#section">\u200b</a></h2>
              <img src="data:image/png;base64,AAA" alt="inline" />
              <img src="https://github.com/org/repo/raw/main/dark.svg#gh-dark-mode-only" alt="" />
              <div class="highlight language-python">
                <pre><code>print("hello")</code></pre>
              </div>
            </article>
          </main>
        </body>
      </html>
    `;
    const { title, markdown } = htmlToCleanMarkdown(
      viteMkdocsHtml,
      "https://vite.dev/guide/migration"
    );
    expect(title).toBe("Custom Response");
    expect(markdown).not.toContain("\u200b");
    expect(markdown).not.toContain("data:image/");
    expect(markdown).not.toContain("#gh-dark-mode-only");
    expect(markdown).toContain("```python");
    expect(markdown).toContain('print("hello")');
  });

  it("extracts publishedAt from metadata/JSON-LD and drops nameless image noise", () => {
    const newsHtml = `
      <html>
        <head>
          <meta name="twitter:title" content="AI Model Release" />
          <meta property="article:published_time" content="2026-12-04T16:56:51+08:00" />
        </head>
        <body>
          <article>
            <h1>AI Model Release</h1>
            <p><img id="wx_img" src="https://cdn.example.com/pixel.png" /></p>
            <p><img src="https://cdn.example.com/arch.png" alt="Architecture diagram" /></p>
            <p>First paragraph of the news report.</p>
          </article>
        </body>
      </html>
    `;
    const parsed = htmlToCleanMarkdown(newsHtml, "https://news.example.com/post/1");
    expect(parsed.title).toBe("AI Model Release");
    expect(parsed.publishedAt).toBe("2026-12-04T16:56:51+08:00");
    expect(parsed.markdown).not.toContain("pixel.png");
    expect(parsed.markdown).toContain("Architecture diagram");

    const jsonLdHtml = `
      <html>
        <head>
          <title>JSON-LD Article</title>
          <script type="application/ld+json">{"@type":"NewsArticle","datePublished":"2026-12-03T09:00:00Z"}</script>
        </head>
        <body><article><p>Body content here for readability.</p></article></body>
      </html>
    `;
    const parsedLd = htmlToCleanMarkdown(jsonLdHtml, "https://news.example.com/post/2");
    expect(parsedLd.publishedAt).toBe("2026-12-03T09:00:00Z");
  });
});
