import type { IncomingHttpHeaders } from "node:http";
import { describe, expect, it } from "vitest";
import { FetchError } from "../security/fetch-diagnostics.js";
import { fetchGithubRepository } from "../security/github-repository.js";
import { requestPublicHttp, type HttpResult } from "../security/ssrf.js";

type Route = HttpResult | ((url: string) => HttpResult);

function payload(body: unknown, status = 200, headers: IncomingHttpHeaders = {}): HttpResult {
  return {
    status,
    url: "https://api.github.com/",
    headers,
    body: Buffer.from(typeof body === "string" ? body : JSON.stringify(body))
  };
}

function encodedReadme(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function harness(routes: Record<string, Route>) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetcher = async (options: { url: string; headers?: Record<string, string> }) => {
    calls.push({ url: options.url, headers: options.headers ?? {} });
    const route = routes[options.url];
    if (!route) throw new Error(`Missing fixture for ${options.url}`);
    const result = typeof route === "function" ? route(options.url) : route;
    return { ...result, url: options.url };
  };
  return { fetcher: fetcher as unknown as typeof requestPublicHttp, calls };
}

const options = { timeoutMs: 1_000, githubToken: null };

describe("GitHub repository URL support", () => {
  it.each([
    "https://github.com/octo/demo/blob/main/README.md",
    "https://github.com/octo/demo/issues/1",
    "https://github.com/octo/demo/pull/2",
    "https://github.com/octo/demo/wiki",
    "https://github.com/octo/demo/discussions/3",
    "https://github.com/octo/demo/actions",
    "https://github.com/topics/typescript",
    "https://github.com/orgs/octo/repositories",
    "https://gist.github.com/octo/abc",
    "https://example.com/octo/demo"
  ])("returns null for unsupported URL %s", async (url) => {
    const { fetcher, calls } = harness({});
    await expect(fetchGithubRepository(new URL(url), options, fetcher)).resolves.toBeNull();
    expect(calls).toHaveLength(0);
  });
});

describe("GitHub repository overview", () => {
  const repoApi = "https://api.github.com/repos/octo/demo";
  const metadata = {
    full_name: "octo/demo",
    html_url: "https://github.com/octo/demo",
    description: "A demo repository for agents",
    default_branch: "main",
    stargazers_count: 1234,
    forks_count: 12,
    open_issues_count: 3,
    language: "TypeScript",
    license: { spdx_id: "MIT" },
    topics: ["search", "agents"],
    homepage: "https://demo.example",
    created_at: "2024-01-02T00:00:00Z",
    pushed_at: "2026-02-01T10:00:00Z",
    archived: false
  };

  it("renders metadata and a cleaned README without credentials", async () => {
    const { fetcher, calls } = harness({
      [repoApi]: payload(metadata),
      [`${repoApi}/readme`]: payload({
        encoding: "base64",
        content: encodedReadme(
          '# Demo\n\n<img src="logo.png" #gh-dark-mode-only>\n\nInstall with `pnpm add demo`.'
        )
      })
    });

    const page = await fetchGithubRepository(
      new URL("https://www.github.com/octo/demo"),
      options,
      fetcher
    );
    expect(page).toMatchObject({
      url: "https://github.com/octo/demo",
      title: "octo/demo",
      contentType: "text/markdown",
      kind: "markdown"
    });
    expect(page?.content).toContain("# octo/demo");
    expect(page?.content).toContain("> A demo repository for agents");
    expect(page?.content).toContain("Stars: 1.2k");
    expect(page?.content).toContain("Forks: 12");
    expect(page?.content).toContain("Language: TypeScript");
    expect(page?.content).toContain("License: MIT");
    expect(page?.content).toContain("Topics: search, agents");
    expect(page?.content).toContain("Default branch: main");
    expect(page?.content).toContain("Last push: 2026-02-01");
    expect(page?.content).toContain("Homepage: https://demo.example");
    expect(page?.content).toContain("## README");
    expect(page?.content).toContain("Install with `pnpm add demo`.");
    expect(page?.content).not.toContain("gh-dark-mode-only");
    expect(page?.qualityNotes).toBeUndefined();
    expect(calls.map((call) => call.url)).toEqual([repoApi, `${repoApi}/readme`]);
    for (const call of calls) {
      expect(call.headers).not.toHaveProperty("Authorization");
      expect(call.headers["User-Agent"]).toBe("SearchHub");
    }
  });

  it("keeps metadata when the repository has no README", async () => {
    const { fetcher } = harness({
      [repoApi]: payload(metadata),
      [`${repoApi}/readme`]: payload({}, 404)
    });
    const page = await fetchGithubRepository(
      new URL("https://github.com/octo/demo"),
      options,
      fetcher
    );
    expect(page?.content).toContain("# octo/demo");
    expect(page?.content).not.toContain("## README");
    expect(page?.qualityNotes).toBeUndefined();
  });

  it("keeps metadata and reports a rate-limited README", async () => {
    const { fetcher } = harness({
      [repoApi]: payload(metadata),
      [`${repoApi}/readme`]: payload("API rate limit exceeded", 403, { "retry-after": "45" })
    });
    const page = await fetchGithubRepository(
      new URL("https://github.com/octo/demo"),
      options,
      fetcher
    );
    expect(page?.content).toContain("# octo/demo");
    expect(page?.qualityNotes).toEqual([
      {
        code: "github_readme_unavailable",
        message: expect.stringContaining("GitHub"),
        retryAfterSec: 45
      }
    ]);
  });

  it("trims long READMEs and keeps the page bounded", async () => {
    const readme = `# Title\n\n${"x".repeat(7_000)}`;
    const { fetcher } = harness({
      [repoApi]: payload(metadata),
      [`${repoApi}/readme`]: payload({ encoding: "base64", content: encodedReadme(readme) })
    });
    const page = await fetchGithubRepository(
      new URL("https://github.com/octo/demo"),
      options,
      fetcher
    );
    expect(page?.content.length).toBeLessThanOrEqual(8_000);
    expect(page?.qualityNotes).toEqual([
      { code: "github_repository_truncated", message: expect.stringContaining("README") }
    ]);
  });

  it("surfaces GitHub API rate limits as fetch diagnostics", async () => {
    const { fetcher } = harness({
      [repoApi]: payload("API rate limit exceeded", 403, { "retry-after": "45" })
    });
    const error = await fetchGithubRepository(
      new URL("https://github.com/octo/demo"),
      options,
      fetcher
    ).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(FetchError);
    expect(error).toMatchObject({
      code: "rate_limited",
      httpStatus: 403,
      details: { retryAfterSec: 45 }
    });
  });

  it("surfaces missing repositories as HTTP errors", async () => {
    const { fetcher } = harness({ [repoApi]: payload({ message: "Not Found" }, 404) });
    await expect(
      fetchGithubRepository(new URL("https://github.com/octo/demo"), options, fetcher)
    ).rejects.toMatchObject({ code: "http_error", httpStatus: 404 });
  });
});

describe("GitHub repository trees", () => {
  it("lists directories first with sizes and links", async () => {
    const endpoint = "https://api.github.com/repos/octo/demo/contents/src?ref=main";
    const { fetcher, calls } = harness({
      [endpoint]: payload([
        {
          name: "beta.ts",
          path: "src/beta.ts",
          type: "file",
          size: 2_048,
          html_url: "https://github.com/octo/demo/blob/main/src/beta.ts"
        },
        {
          name: "components",
          path: "src/components",
          type: "dir",
          html_url: "https://github.com/octo/demo/tree/main/src/components"
        },
        { name: "alpha.ts", path: "src/alpha.ts", type: "file", size: 10 },
        { name: "link", path: "src/link", type: "symlink" }
      ])
    });

    const page = await fetchGithubRepository(
      new URL("https://github.com/octo/demo/tree/main/src"),
      options,
      fetcher
    );
    expect(calls.map((call) => call.url)).toEqual([endpoint]);
    expect(page).toMatchObject({
      url: "https://github.com/octo/demo/tree/main/src",
      title: "octo/demo/src @ main",
      kind: "markdown",
      contentType: "text/markdown"
    });
    const content = page?.content ?? "";
    expect(content).toContain("[Browse on GitHub](https://github.com/octo/demo/tree/main/src)");
    expect(content.indexOf("components/")).toBeLessThan(content.indexOf("alpha.ts"));
    expect(content).toContain(
      "[components/](https://github.com/octo/demo/tree/main/src/components) · directory"
    );
    expect(content).toContain(
      "[beta.ts](https://github.com/octo/demo/blob/main/src/beta.ts) · file · 2.0 KB"
    );
    expect(content).toContain("`alpha.ts` · file · 10 B");
    expect(content).toContain("`link` · symlink");
    expect(page?.qualityNotes).toBeUndefined();
  });

  it("resolves branch names containing slashes with bounded retries", async () => {
    const { fetcher, calls } = harness({
      "https://api.github.com/repos/octo/demo/contents/x/src?ref=feature": payload({}, 404),
      "https://api.github.com/repos/octo/demo/contents/src?ref=feature%2Fx": payload([
        { name: "only.ts", path: "src/only.ts", type: "file", size: 1 }
      ])
    });
    const page = await fetchGithubRepository(
      new URL("https://github.com/octo/demo/tree/feature/x/src"),
      options,
      fetcher
    );
    expect(calls).toHaveLength(2);
    expect(page).toMatchObject({
      url: "https://github.com/octo/demo/tree/feature/x/src",
      title: "octo/demo/src @ feature/x"
    });
    expect(page?.content).toContain("`only.ts`");
  });

  it("returns null when the tree path points at a file", async () => {
    const { fetcher } = harness({
      "https://api.github.com/repos/octo/demo/contents/src/only.ts?ref=main": payload({
        name: "only.ts",
        path: "src/only.ts",
        type: "file",
        size: 10
      })
    });
    await expect(
      fetchGithubRepository(
        new URL("https://github.com/octo/demo/tree/main/src/only.ts"),
        options,
        fetcher
      )
    ).resolves.toBeNull();
  });

  it("limits large directories and the total page size", async () => {
    const endpoint = "https://api.github.com/repos/octo/demo/contents?ref=main";
    const entries = Array.from({ length: 121 }, (_, index) => ({
      name: `file-${String(index).padStart(3, "0")}-${"x".repeat(60)}.ts`,
      path: `file-${index}.ts`,
      type: "file",
      size: index,
      html_url: `https://github.com/octo/demo/blob/main/${"y".repeat(60)}/${index}.ts`
    }));
    const { fetcher } = harness({ [endpoint]: payload(entries) });
    const page = await fetchGithubRepository(
      new URL("https://github.com/octo/demo/tree/main"),
      options,
      fetcher
    );
    expect(page?.content.length).toBeLessThanOrEqual(8_000);
    expect(page?.qualityNotes).toEqual([
      { code: "github_repository_truncated", message: expect.stringContaining("120 of 121") }
    ]);
  });
});

describe("GitHub releases", () => {
  it("renders the latest releases with clipped notes", async () => {
    const endpoint = "https://api.github.com/repos/octo/demo/releases?per_page=5";
    const releases = Array.from({ length: 5 }, (_, index) => ({
      tag_name: `v${5 - index}.0.0`,
      name: `Release ${5 - index}`,
      html_url: `https://github.com/octo/demo/releases/tag/v${5 - index}.0.0`,
      published_at: "2026-01-02T00:00:00Z",
      author: { login: "maintainer" },
      body: "notes ".repeat(400)
    }));
    const { fetcher, calls } = harness({ [endpoint]: payload(releases) });
    const page = await fetchGithubRepository(
      new URL("https://github.com/octo/demo/releases"),
      options,
      fetcher
    );
    expect(calls[0]?.headers).not.toHaveProperty("Authorization");
    expect(page).toMatchObject({
      url: "https://github.com/octo/demo/releases",
      title: "octo/demo releases"
    });
    expect(page?.content).toContain("## Release 5");
    expect(page?.content).toContain("[v5.0.0](https://github.com/octo/demo/releases/tag/v5.0.0)");
    expect(page?.content).toContain("Published: 2026-01-02 · @maintainer");
    expect(page?.qualityNotes).toEqual([
      { code: "github_repository_truncated", message: expect.stringContaining("at most 5") }
    ]);
  });

  it("renders a single release with bounded assets", async () => {
    const endpoint = "https://api.github.com/repos/octo/demo/releases/tags/v1.2.3";
    const { fetcher } = harness({
      [endpoint]: payload({
        tag_name: "v1.2.3",
        name: "Stable",
        html_url: "https://github.com/octo/demo/releases/tag/v1.2.3",
        published_at: "2026-03-04T00:00:00Z",
        author: { login: "maintainer" },
        prerelease: true,
        body: "Changelog details.",
        assets: Array.from({ length: 9 }, (_, index) => ({
          name: `asset-${index}.zip`,
          size: 1_024,
          download_count: index
        }))
      })
    });
    const page = await fetchGithubRepository(
      new URL("https://github.com/octo/demo/releases/tag/v1.2.3"),
      options,
      fetcher
    );
    expect(page).toMatchObject({
      url: "https://github.com/octo/demo/releases/tag/v1.2.3",
      title: "octo/demo v1.2.3",
      publishedAt: "2026-03-04T00:00:00Z"
    });
    expect(page?.content).toContain("## Stable");
    expect(page?.content).toContain("Prerelease");
    expect(page?.content).toContain("Changelog details.");
    expect(page?.content).toContain("## Assets");
    expect(page?.content).toContain("- asset-0.zip · 1.0 KB · 0 downloads");
    expect(page?.qualityNotes).toEqual([
      { code: "github_repository_truncated", message: expect.stringContaining("8 of 9") }
    ]);
  });
});

describe("GitHub commits", () => {
  it("renders the message, stats, changed files, and bounded diffs", async () => {
    const endpoint = "https://api.github.com/repos/octo/demo/commits/abcdef1234567890";
    const { fetcher, calls } = harness({
      [endpoint]: payload({
        sha: "abcdef1234567890",
        html_url: "https://github.com/octo/demo/commit/abcdef1234567890",
        commit: {
          message: "Fix the parser\n\nExplain the edge case in detail.",
          author: { name: "Dev", date: "2026-04-05T12:00:00Z" },
          verification: { verified: true }
        },
        stats: { additions: 12, deletions: 3, total: 3 },
        author: { login: "dev" },
        files: [
          {
            filename: "src/a.ts",
            status: "modified",
            additions: 10,
            deletions: 2,
            patch: "x".repeat(600)
          },
          {
            filename: "src/b.ts",
            status: "added",
            additions: 2,
            deletions: 1,
            patch: "short patch"
          },
          {
            filename: "src/c.ts",
            status: "renamed",
            previous_filename: "src/old.ts",
            changes: 0,
            patch: "rename patch"
          }
        ]
      })
    });
    const page = await fetchGithubRepository(
      new URL("https://github.com/octo/demo/commit/abcdef1234567890"),
      options,
      fetcher
    );
    expect(calls.map((call) => call.url)).toEqual([endpoint]);
    expect(page).toMatchObject({
      url: "https://github.com/octo/demo/commit/abcdef1234567890",
      title: "Fix the parser",
      publishedAt: "2026-04-05T12:00:00Z"
    });
    const content = page?.content ?? "";
    expect(content).toContain(
      "[octo/demo@abcdef1](https://github.com/octo/demo/commit/abcdef1234567890)"
    );
    expect(content).toContain("@dev");
    expect(content).toContain("Committed: 2026-04-05");
    expect(content).toContain("Verified");
    expect(content).toContain("Explain the edge case in detail.");
    expect(content).toContain("Files changed: 3 · +12 / -3");
    expect(content).toContain("- `src/a.ts` · modified · +10 / -2");
    expect(content).toContain("- `src/c.ts` (from `src/old.ts`) · renamed");
    expect(content).toContain("```diff");
    expect(content).toContain("short patch");
    expect(page?.qualityNotes).toEqual([
      {
        code: "github_commit_diff_truncated",
        message: expect.stringContaining("trimmed")
      }
    ]);
  });

  it("limits commits with many changed files", async () => {
    const endpoint = "https://api.github.com/repos/octo/demo/commits/feedface";
    const { fetcher } = harness({
      [endpoint]: payload({
        sha: "feedface",
        commit: { message: "Mass rename" },
        files: Array.from({ length: 31 }, (_, index) => ({
          filename: `src/file-${index}.ts`,
          status: "modified",
          additions: 1,
          deletions: 1
        }))
      })
    });
    const page = await fetchGithubRepository(
      new URL("https://github.com/octo/demo/commit/feedface"),
      options,
      fetcher
    );
    expect(page?.content).toContain("- `src/file-0.ts` · modified · +1 / -1");
    expect(page?.content).not.toContain("src/file-30.ts");
    expect(page?.qualityNotes).toEqual([
      { code: "github_commit_diff_truncated", message: expect.stringContaining("30 of 31") }
    ]);
  });
});
