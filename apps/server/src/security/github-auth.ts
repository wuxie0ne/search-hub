import { FetchError } from "./fetch-diagnostics.js";
import type { HttpResult, requestPublicHttp } from "./ssrf.js";

const API_ROOT = "https://api.github.com";
const API_MAX_BYTES = 1024 * 1024;
const REPO_ENDPOINT = /^https:\/\/api\.github\.com\/repos\/([^/?#]+)\/([^/?#]+)(?:[/?#]|$)/;
const TOKEN_PATTERN = /^(?:gh[pousr]_[A-Za-z\d]{16,}|github_pat_[A-Za-z\d_]{22,})$/;

export const GITHUB_HEADERS: Record<string, string> = {
  "User-Agent": "SearchHub",
  Accept: "application/vnd.github+json"
};

export type GithubGet = (url: string, headers?: Record<string, string>) => Promise<HttpResult>;

export type GithubGetOptions = {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Explicit token for tests; `undefined` reads SEARCHHUB_GITHUB_TOKEN, `null` disables auth. */
  githubToken?: string | null | undefined;
};

/** Public GitHub API GETs only use a syntactically valid token from the environment. */
export function readGithubToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.SEARCHHUB_GITHUB_TOKEN?.trim();
  return raw && TOKEN_PATTERN.test(raw) ? raw : undefined;
}

/**
 * GitHub API client with an optional token.
 *
 * Safety rules:
 * - The token is never sent to a redirected host (`redirectLimit: 0`); on a redirect the
 *   request is retried anonymously so a public endpoint still works.
 * - A token is only used after an anonymous request proved the repository is public, so a
 *   private repository can never be read with the operator's credentials.
 */
export function createGithubGet(
  fetcher: typeof requestPublicHttp,
  options: GithubGetOptions
): GithubGet {
  const token =
    options.githubToken === null ? undefined : (options.githubToken ?? readGithubToken());
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const publicRepos = new Map<string, boolean>();

  const request = (
    url: string,
    headers: Record<string, string>,
    withToken: boolean
  ): Promise<HttpResult> =>
    fetcher({
      url,
      headers: withToken && token ? { ...headers, Authorization: `Bearer ${token}` } : headers,
      signal,
      timeoutMs: options.timeoutMs,
      maxBytes: API_MAX_BYTES,
      strictContentEncoding: true,
      ...(withToken ? { redirectLimit: 0 as const } : {})
    });

  function confirmsPublic(response: HttpResult, key: string): boolean {
    if (response.status !== 200 || response.url.toLowerCase() !== API_ROOT + "/repos/" + key)
      return false;
    try {
      const meta = JSON.parse(response.body.toString("utf8"));
      return meta.private === false && meta.full_name?.toLowerCase() === key;
    } catch {
      return false;
    }
  }

  const verifyPublic = async (owner: string, repo: string): Promise<boolean> => {
    const key = `${owner}/${repo}`.toLowerCase();
    const cached = publicRepos.get(key);
    if (cached !== undefined) return cached;
    const response = await request(`${API_ROOT}/repos/${owner}/${repo}`, GITHUB_HEADERS, false);
    const isPublic = confirmsPublic(response, key);
    publicRepos.set(key, isPublic);
    return isPublic;
  };

  return async (url, headers = GITHUB_HEADERS) => {
    if (!token) return request(url, headers, false);
    const match = REPO_ENDPOINT.exec(url);
    const owner = match?.[1];
    const repo = match?.[2];
    if (
      !owner ||
      !repo ||
      !/^[a-z0-9_.-]+$/i.test(owner) ||
      !/^[a-z0-9_.-]+$/i.test(repo) ||
      new URL(url).href !== url ||
      /\/releases(?:[/?]|$)/.test(url)
    )
      return request(url, headers, false);

    if (url === `${API_ROOT}/repos/${owner}/${repo}`) {
      // Public-repository probe: always anonymous, never leaks the token into a 404 page.
      const response = await request(url, headers, false);
      publicRepos.set(
        `${owner}/${repo}`.toLowerCase(),
        confirmsPublic(response, `${owner}/${repo}`.toLowerCase())
      );
      return response;
    }

    if (!(await verifyPublic(owner, repo))) return request(url, headers, false);

    try {
      const response = await request(url, headers, true);
      if (response.status === 401) return request(url, headers, false);
      return response;
    } catch (error) {
      if (error instanceof FetchError && error.code === "too_many_redirects") {
        return request(url, headers, false);
      }
      throw error;
    }
  };
}
