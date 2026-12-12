import type { IncomingHttpHeaders } from "node:http";
import { describe, expect, it } from "vitest";
import { FetchError } from "../security/fetch-diagnostics.js";
import { createGithubGet, readGithubToken } from "../security/github-auth.js";
import { requestPublicHttp, type HttpResult } from "../security/ssrf.js";

type Call = {
  url: string;
  headers: Record<string, string>;
  redirectLimit?: number;
};

function payload(status = 200): HttpResult {
  const headers: IncomingHttpHeaders = {};
  return {
    status,
    url: "",
    headers,
    body: Buffer.from(JSON.stringify({ private: false, full_name: "octo/demo" }))
  };
}

function harness(handler: (call: Call) => HttpResult) {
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
    return { ...handler(call), url: options.url };
  };
  return { fetcher: fetcher as unknown as typeof requestPublicHttp, calls };
}

const TOKEN = `ghp_${"a".repeat(20)}`;
const options = { timeoutMs: 1_000 };
const repoRoot = "https://api.github.com/repos/octo/demo";

describe("GitHub API token handling", () => {
  it("reads only well-formed SEARCHHUB_GITHUB_TOKEN values", () => {
    expect(readGithubToken({ SEARCHHUB_GITHUB_TOKEN: ` ${TOKEN} ` })).toBe(TOKEN);
    expect(readGithubToken({ SEARCHHUB_GITHUB_TOKEN: "not-a-token" })).toBeUndefined();
    expect(readGithubToken({})).toBeUndefined();
  });

  it("stays anonymous when no token is configured", async () => {
    const { fetcher, calls } = harness(() => payload());
    const get = createGithubGet(fetcher, { ...options, githubToken: null });
    await get(repoRoot);
    await get(`${repoRoot}/readme`);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.headers).not.toHaveProperty("Authorization");
      expect(call.redirectLimit).toBeUndefined();
    }
  });

  it("uses the token only after an anonymous request proves the repository is public", async () => {
    const { fetcher, calls } = harness(() => payload());
    const get = createGithubGet(fetcher, { ...options, githubToken: TOKEN });
    await get(repoRoot);
    await get(`${repoRoot}/readme`);
    expect(calls.map((call) => call.url)).toEqual([repoRoot, `${repoRoot}/readme`]);
    expect(calls[0]?.headers).not.toHaveProperty("Authorization");
    expect(calls[1]?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[1]?.redirectLimit).toBe(0);
  });

  it("verifies a deep endpoint's repository anonymously before sending the token", async () => {
    const { fetcher, calls } = harness(() => payload());
    const get = createGithubGet(fetcher, { ...options, githubToken: TOKEN });
    await get(`${repoRoot}/contents/src?ref=main`);
    expect(calls.map((call) => call.url)).toEqual([repoRoot, `${repoRoot}/contents/src?ref=main`]);
    expect(calls[0]?.headers).not.toHaveProperty("Authorization");
    expect(calls[1]?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("never sends the token for a private or missing repository", async () => {
    const { fetcher, calls } = harness((call) =>
      call.url === repoRoot ? payload(404) : payload(200)
    );
    const get = createGithubGet(fetcher, { ...options, githubToken: TOKEN });
    // The root request is itself the anonymous public check.
    await get(repoRoot).catch(() => undefined);
    await get(`${repoRoot}/readme`);
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.headers).not.toHaveProperty("Authorization");
  });

  it("retries anonymously instead of following a redirect with the token", async () => {
    let sawToken = false;
    const { fetcher, calls } = harness((call) => {
      if (call.headers.Authorization) {
        sawToken = true;
        throw new FetchError("too_many_redirects", "Too many redirects");
      }
      return payload();
    });
    const get = createGithubGet(fetcher, { ...options, githubToken: TOKEN });
    await get(repoRoot);
    const response = await get(`${repoRoot}/readme`);
    expect(response.status).toBe(200);
    expect(sawToken).toBe(true);
    expect(calls[calls.length - 1]?.headers).not.toHaveProperty("Authorization");
  });
});
