import { describe, expect, it } from "vitest";
import { normalizeProviderResults, normalizeUrl } from "../core/normalizer.js";
import { reciprocalRankFusion } from "../core/ranking.js";
import { SecretBox } from "../security/crypto.js";
import { htmlToCleanMarkdown, isBlockedIpAddress, validatePublicUrl } from "../security/ssrf.js";

describe("core normalizer & ranking", () => {
  it("normalizes URLs and strips tracking parameters", () => {
    expect(normalizeUrl("HTTPS://Example.COM:443/?utm_source=x&b=2&a=1#frag")).toBe(
      "https://example.com/?a=1&b=2"
    );
    expect(normalizeUrl("https://example.com/")).toBe("https://example.com");
    expect(normalizeUrl("ftp://example.com/file")).toBeNull();
  });

  it("deduplicates and merges parallel results with RRF", () => {
    const listA = normalizeProviderResults("tavily", [
      { title: "A1", url: "https://a.dev/?utm_medium=web", snippet: "short" },
      { title: "B1", url: "https://b.dev/post", snippet: "from tavily" }
    ]);
    const listB = normalizeProviderResults("exa", [
      { title: "A2", url: "https://a.dev", snippet: "much longer snippet from exa" },
      { title: "C1", url: "https://c.dev", snippet: "only exa" }
    ]);

    const { results, deduplicatedCount } = reciprocalRankFusion([listA, listB]);
    expect(deduplicatedCount).toBe(1);
    expect(results[0]?.normalizedUrl).toBe("https://a.dev");
    expect(results[0]?.providers).toEqual(["tavily", "exa"]);
    expect(results[0]?.snippet).toBe("much longer snippet from exa");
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
});
