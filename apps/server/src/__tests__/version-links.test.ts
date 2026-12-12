import { describe, expect, it } from "vitest";
import {
  decodeUrlPath,
  decodeUrlSegment,
  detectQueryLocale,
  extractVersionTokens,
  parseVersionSegments,
  scoreLocaleAffinity,
  scorePathSections,
  scoreVersionAffinity,
  urlSearchText
} from "../security/version-links.js";
import { discover } from "../security/discovery.js";
import { requestPublicHttp } from "../security/ssrf.js";

const signal = new AbortController().signal;
const start = "https://example.com/docs/start";

function harness(routes: Record<string, string>) {
  const calls: string[] = [];
  const fetcher = async (options: { url: string }) => {
    calls.push(options.url);
    const body = routes[options.url];
    if (body === undefined) throw new Error(`Missing fixture for ${options.url}`);
    return { status: 200, url: options.url, headers: {}, body: Buffer.from(body) };
  };
  return { fetcher: fetcher as unknown as typeof requestPublicHttp, calls };
}

function index(lines: string[]) {
  return harness({
    "https://example.com/llms.txt": lines.join("\n"),
    "https://example.com/sitemap.xml": "<urlset></urlset>"
  });
}

describe("version tokens", () => {
  it("parses dotted versions and ignores years", () => {
    expect(parseVersionSegments("v3.1.4")).toEqual([3, 1, 4]);
    expect(parseVersionSegments("latest")).toEqual([]);
    expect(extractVersionTokens("the 2024 report")).toEqual([]);
    expect(extractVersionTokens("upgrade to v10").map((token) => token.raw)).toEqual(["10"]);
  });

  it("never lets v1 match v10 or v3.1 match v3.10", () => {
    const v1 = scoreVersionAffinity(["1"], "https://example.com/docs/v10/install");
    const v10 = scoreVersionAffinity(["10"], "https://example.com/docs/v10/install");
    expect(v1).toBeLessThan(0);
    expect(v10).toBeGreaterThan(v1);

    const exact = scoreVersionAffinity(["3.10"], "https://example.com/docs/3.10/api");
    const near = scoreVersionAffinity(["3.10"], "https://example.com/docs/3.1/api");
    expect(exact).toBeGreaterThan(near);
    expect(scoreVersionAffinity(["3.1"], "https://example.com/docs/3.1/api")).toBeGreaterThan(
      scoreVersionAffinity(["3.1"], "https://example.com/docs/3.10/api")
    );
  });

  it("supports major-only queries and specific-doc prefixes", () => {
    expect(scoreVersionAffinity(["19"], "https://example.com/docs/19.2.0/api")).toBeGreaterThan(
      scoreVersionAffinity(["19"], "https://example.com/docs/18/api")
    );
    expect(scoreVersionAffinity(["3.1"], "https://example.com/docs/3.1.4/api")).toBeGreaterThan(0);
    expect(scoreVersionAffinity(["3.10"], "https://example.com/docs/guide")).toBe(0);
  });
});

describe("locale and path helpers", () => {
  it("detects query locales", () => {
    expect(detectQueryLocale("如何安装依赖")).toBe("zh");
    expect(detectQueryLocale("インストール方法")).toBe("ja");
    expect(detectQueryLocale("설치 방법")).toBe("ko");
    expect(detectQueryLocale("install dependencies")).toBeNull();
  });

  it("rewards matching locale paths and demotes foreign ones", () => {
    const zh = scoreLocaleAffinity("zh", new URL("https://example.com/zh/docs/install"));
    const en = scoreLocaleAffinity("zh", new URL("https://example.com/en/docs/install"));
    expect(zh).toBeGreaterThan(en);
    expect(scoreLocaleAffinity(null, new URL("https://example.com/ja/docs/install"))).toBeLessThan(
      scoreLocaleAffinity(null, new URL("https://example.com/docs/install"))
    );
  });

  it("decodes percent-encoded and double-encoded path segments", () => {
    const encoded = new URL("https://example.com/zh/docs/%E5%AE%89%E8%A3%85");
    expect(decodeUrlPath(encoded)).toEqual(["zh", "docs", "安装"]);
    expect(urlSearchText(encoded)).toContain("安装");
    expect(decodeUrlSegment("%25E5%25AE%2589")).toBe("安");
    expect(decodeUrlSegment("%E0%A4%A")).toBe("%E0%A4%A");
  });

  it("prefers relevant documentation sections over marketing pages", () => {
    const tokens = new Set(["install", "linux"]);
    const docs = scorePathSections(tokens, new URL("https://example.com/docs/install/linux"));
    const blog = scorePathSections(tokens, new URL("https://example.com/blog/install-linux"));
    expect(docs).toBeGreaterThan(blog);
    expect(scorePathSections(tokens, new URL("https://example.com/pricing"))).toBeLessThan(0);
  });
});

describe("discover with version and locale awareness", () => {
  it("distinguishes v1 from v10 and reports the best version", async () => {
    const { fetcher } = index([
      "- [Migration v1](https://example.com/docs/v1/migration)",
      "- [Migration v10](https://example.com/docs/v10/migration)"
    ]);

    const page = await discover(start, "v10 migration", signal, fetcher);

    expect(page.content.indexOf("v10/migration")).toBeLessThan(
      page.content.indexOf("v1/migration")
    );
    expect(page.qualityNotes).toBeUndefined();
  });

  it("keeps v3.1 and v3.10 apart", async () => {
    const { fetcher } = index([
      "- [API](https://example.com/docs/3.1/api)",
      "- [API](https://example.com/docs/3.10/api)"
    ]);

    const page = await discover(start, "vue 3.10 api", signal, fetcher);
    expect(page.content.indexOf("3.10/api")).toBeLessThan(page.content.indexOf("3.1/api"));

    const older = await discover(start, "vue 3.1 api", signal, fetcher);
    expect(older.content.indexOf("3.1/api")).toBeLessThan(older.content.indexOf("3.10/api"));
  });

  it("ranks decoded Chinese locale docs first for Chinese queries", async () => {
    const { fetcher } = index([
      "- [Install](https://example.com/docs/install)",
      "- [安装](https://example.com/zh/docs/%E5%AE%89%E8%A3%85)"
    ]);

    const page = await discover(start, "如何安装 指南", signal, fetcher);

    expect(page.content.indexOf("%E5%AE%89%E8%A3%85")).toBeLessThan(
      page.content.indexOf("docs/install")
    );
    expect(page.content).toContain("[安装](https://example.com/zh/docs/%E5%AE%89%E8%A3%85)");
  });

  it("prefers official docs over blog noise for English queries", async () => {
    const { fetcher } = index([
      "- [Install on Linux](https://example.com/blog/install-linux-2024)",
      "- [Install](https://example.com/docs/en/install)"
    ]);

    const page = await discover(start, "install linux", signal, fetcher);

    expect(page.content.indexOf("docs/en/install")).toBeLessThan(
      page.content.indexOf("blog/install-linux")
    );
  });

  it("notes when no discovered link matches the requested version", async () => {
    const { fetcher } = index(["- [Guide](https://example.com/docs/guide)"]);

    const page = await discover(start, "react 19 guide", signal, fetcher);

    expect(page.qualityNotes).toEqual([
      expect.objectContaining({ code: "discovery_version_unmatched" })
    ]);
  });

  it("still issues exactly two index requests and drops cross-site links", async () => {
    const { fetcher, calls } = index([
      "- [Docs](https://example.com/docs/v10/api)",
      "- [Mirror](https://mirror.example.net/docs/v10/api)"
    ]);

    const page = await discover(start, "v10 api", signal, fetcher);

    expect(calls).toHaveLength(2);
    expect(page.content).not.toContain("mirror.example.net");
  });
});
