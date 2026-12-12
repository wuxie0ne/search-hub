import type { IncomingHttpHeaders } from "node:http";
import { describe, expect, it } from "vitest";
import { fetchGithubDiscussion } from "../security/github-discussion.js";
import { fetchGithubRepository } from "../security/github-repository.js";
import { requestPublicHttp, type HttpResult } from "../security/ssrf.js";

type Call = { url: string; headers: Record<string, string>; redirectLimit?: number };
type Route = HttpResult | ((call: Call) => HttpResult);

function payload(body: unknown, status = 200): HttpResult {
  const headers: IncomingHttpHeaders = {};
  return {
    status,
    url: "",
    headers,
    body: Buffer.from(typeof body === "string" ? body : JSON.stringify(body))
  };
}

function harness(routes: Record<string, Route>) {
  const calls: Call[] = [];
  const fetcher = async (options: {
    url: string;
    headers?: Record<string, string>;
    redirectLimit?: number;
  }) => {
    const call: Call = {
      url: options.url,
      headers: options.headers ?? {},
      ...(options.redirectLimit !== undefined ? { redirectLimit: options.redirectLimit } : {})
    };
    calls.push(call);
    const route = routes[options.url];
    if (!route) throw new Error(`Missing fixture for ${options.url}`);
    const result = typeof route === "function" ? route(call) : route;
    return { ...result, url: options.url };
  };
  return { fetcher: fetcher as unknown as typeof requestPublicHttp, calls };
}

const options = { timeoutMs: 1_000, githubToken: null };
const repoApi = "https://api.github.com/repos/octo/demo";
const metadata = {
  private: false,
  full_name: "octo/demo",
  html_url: "https://github.com/octo/demo",
  default_branch: "main",
  open_issues_count: 4
};

describe("GitHub view enhancements", () => {
  it("adds maintainer-facing repository links", async () => {
    const { fetcher } = harness({
      [repoApi]: payload(metadata),
      [`${repoApi}/readme`]: payload({}, 404)
    });
    const page = await fetchGithubRepository(
      new URL("https://github.com/octo/demo"),
      options,
      fetcher
    );
    const content = page?.content ?? "";
    expect(content).toContain("[Issues](https://github.com/octo/demo/issues)");
    expect(content).toContain(
      "[Open pull requests](https://github.com/octo/demo/pulls?q=is%3Apr+is%3Aopen)"
    );
    expect(content).toContain("[Commits](https://github.com/octo/demo/commits/main)");
  });

  it("links release changelogs between bounded tags", async () => {
    const endpoint = `${repoApi}/releases?per_page=5`;
    const { fetcher } = harness({
      [endpoint]: payload([
        { tag_name: "v2.0.0", name: "Two", published_at: "2026-02-01T00:00:00Z" },
        { tag_name: "v1.0.0", name: "One", published_at: "2026-01-01T00:00:00Z" }
      ])
    });
    const page = await fetchGithubRepository(
      new URL("https://github.com/octo/demo/releases"),
      options,
      fetcher
    );
    expect(page?.content).toContain(
      "Changelog: [v1.0.0...v2.0.0](https://github.com/octo/demo/compare/v1.0.0...v2.0.0)"
    );
  });

  it("adds file line numbers to commit diffs", async () => {
    const sha = "abcdef1234567890";
    const { fetcher } = harness({
      [`${repoApi}/commits/${sha}`]: payload({
        sha,
        commit: { message: "Tweak parser" },
        files: [
          {
            filename: "src/parser.ts",
            status: "modified",
            additions: 1,
            deletions: 1,
            patch: "@@ -4,2 +8,3 @@\n-old\n+new"
          }
        ]
      })
    });
    const page = await fetchGithubRepository(
      new URL(`https://github.com/octo/demo/commit/${sha}`),
      options,
      fetcher
    );
    expect(page?.content).toContain(
      `[L8](https://github.com/octo/demo/blob/${sha}/src/parser.ts#L8)`
    );
  });

  it("renders a bounded compare changelog with commit and file links", async () => {
    const endpoint = `${repoApi}/compare/v1.0.0...v2.0.0`;
    const commits = Array.from({ length: 13 }, (_, index) => ({
      sha: `sha${String(index).padStart(7, "0")}`,
      html_url: `https://github.com/octo/demo/commit/sha${index}`,
      commit: { message: `Commit ${index}\n\nbody`, author: { date: "2026-02-02T00:00:00Z" } }
    }));
    const { fetcher } = harness({
      [endpoint]: payload({
        status: "ahead",
        ahead_by: 13,
        total_commits: 13,
        commits,
        files: [
          {
            filename: "src/app.ts",
            status: "modified",
            additions: 3,
            deletions: 1,
            patch: "@@ -1,2 +10,3 @@\n-old\n+new"
          }
        ]
      })
    });
    const page = await fetchGithubRepository(
      new URL("https://github.com/octo/demo/compare/v1.0.0...v2.0.0"),
      options,
      fetcher
    );
    const content = page?.content ?? "";
    expect(page?.title).toBe("octo/demo v1.0.0...v2.0.0");
    expect(content).toContain("Status: ahead · Ahead: 13 · Commits: 13");
    expect(content).toContain(
      "[sha0000](https://github.com/octo/demo/commit/sha0) · Commit 0 · 2026-02-02"
    );
    expect(content).toContain("- `src/app.ts` · modified · +3 / -1");
    expect(content).toContain("[L10](https://github.com/octo/demo/blob/v2.0.0/src/app.ts#L10)");
    expect(page?.qualityNotes).toEqual([
      { code: "github_compare_truncated", message: expect.stringContaining("12 commits") }
    ]);
  });

  it("never sends the configured token to a private repository", async () => {
    const { fetcher, calls } = harness({ [repoApi]: payload({ message: "Not Found" }, 404) });
    await fetchGithubRepository(
      new URL("https://github.com/octo/demo"),
      { ...options, githubToken: `ghp_${"a".repeat(20)}` },
      fetcher
    ).catch(() => undefined);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers).not.toHaveProperty("Authorization");
  });

  it("sends the token only to the anonymous-verified public API after the root check", async () => {
    const token = `ghp_${"b".repeat(20)}`;
    const { fetcher, calls } = harness({
      [repoApi]: payload(metadata),
      [`${repoApi}/readme`]: payload({ encoding: "base64", content: "UkVBRE1F" })
    });
    await fetchGithubRepository(
      new URL("https://github.com/octo/demo"),
      { ...options, githubToken: token },
      fetcher
    );
    expect(calls[0]?.headers).not.toHaveProperty("Authorization");
    expect(calls[1]?.headers.Authorization).toBe(`Bearer ${token}`);
    expect(calls[1]?.redirectLimit).toBe(0);
  });
});

describe("GitHub discussion enhancements", () => {
  it("prioritizes maintainer comments and links referenced issues", async () => {
    const endpoint = `${repoApi}/issues/7`;
    const { fetcher } = harness({
      [endpoint]: payload({
        title: "Parser fails",
        state: "closed",
        state_reason: "not_planned",
        author_association: "CONTRIBUTOR",
        milestone: { title: "v2" },
        user: { login: "reporter" },
        body: "Fixes #12 and octo/other#3",
        comments: 2,
        labels: [{ name: "bug" }]
      }),
      [`${endpoint}/comments?per_page=8`]: payload([
        {
          id: 1,
          user: { login: "reporter" },
          author_association: "NONE",
          body: "Any update?"
        },
        {
          id: 2,
          user: { login: "maint" },
          author_association: "OWNER",
          body: "Fixed in v2."
        }
      ])
    });
    const page = await fetchGithubDiscussion(
      new URL("https://github.com/octo/demo/issues/7"),
      options,
      fetcher
    );
    const content = page?.content ?? "";
    expect(content).toContain(
      "[Issue #7](https://github.com/octo/demo/issues/7) · closed (not planned)"
    );
    expect(content).toContain("Milestone: v2");
    expect(content).toContain("[octo/demo#12](https://github.com/octo/demo/issues/12)");
    expect(content).toContain("[octo/other#3](https://github.com/octo/other/issues/3)");
    expect(content.indexOf("@maint](")).toBeLessThan(content.indexOf("@reporter]("));
    expect(content).toContain(
      "@maint](https://github.com/octo/demo/issues/7#issuecomment-2) · maintainer"
    );
  });

  it("links PR commits and files changed", async () => {
    const endpoint = `${repoApi}/issues/8`;
    const { fetcher } = harness({
      [endpoint]: payload({
        title: "Add parser",
        state: "closed",
        user: { login: "dev" },
        body: "Implements parsing.",
        comments: 0,
        pull_request: { merged_at: "2026-05-01T00:00:00Z" }
      })
    });
    const page = await fetchGithubDiscussion(
      new URL("https://github.com/octo/demo/pull/8"),
      options,
      fetcher
    );
    const content = page?.content ?? "";
    expect(content).toContain("[Pull request #8](https://github.com/octo/demo/pull/8) · merged");
    expect(content).toContain("[Commits](https://github.com/octo/demo/pull/8/commits)");
    expect(content).toContain("[Files changed](https://github.com/octo/demo/pull/8/files)");
  });
});

it("reads the PR files link with bounded path and line statistics", async () => {
  const { fetcher } = harness({
    [`${repoApi}/pulls/8/files?per_page=31`]: payload([
      { filename: "src/index.ts", status: "modified", additions: 4, deletions: 2 }
    ])
  });
  const page = await fetchGithubDiscussion(
    new URL("https://github.com/octo/demo/pull/8/files"),
    options,
    fetcher
  );
  expect(page?.content).toContain("`src/index.ts` · modified · +4 / -2");
});
