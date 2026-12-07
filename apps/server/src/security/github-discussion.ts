import { z } from "zod";
import type { FetchedPage, FetchQualityNote } from "../core/types.js";
import { describeFetchError, FetchError, upstreamFetchError } from "./fetch-diagnostics.js";
import type { HttpResult, requestPublicHttp } from "./ssrf.js";

const AUTHOR = z.object({ login: z.string().max(100) }).nullish();
const ISSUE = z.object({
  title: z.string(),
  state: z.enum(["open", "closed"]),
  user: AUTHOR,
  body: z.string().nullish(),
  created_at: z.string().optional(),
  labels: z.array(z.object({ name: z.string() })).optional(),
  comments: z.number().int().nonnegative(),
  pull_request: z.object({ merged_at: z.string().nullish() }).optional()
});
const COMMENTS = z.array(
  z.object({
    id: z.number().int().positive(),
    user: AUTHOR,
    body: z.string().nullish()
  })
);

const PAGE_LIMIT = 6_000;
const BODY_LIMIT = 4_000;
const COMMENT_LIMIT = 700;
const MAX_COMMENTS = 8;

function githubError(response: HttpResult): FetchError {
  const { headers, body, status, url } = response;
  const remaining = headers["x-ratelimit-remaining"];
  const retryAfter = headers["retry-after"];
  const reset = headers["x-ratelimit-reset"];
  const limited =
    status === 429 ||
    (status === 403 &&
      (remaining === "0" ||
        retryAfter !== undefined ||
        /rate limit/i.test(body.toString("utf8", 0, 4096))));

  if (!limited) return upstreamFetchError(status, url);
  const retryAfterSec =
    typeof retryAfter === "string" && /^\d+$/.test(retryAfter)
      ? Number(retryAfter)
      : remaining === "0" && typeof reset === "string" && /^\d+$/.test(reset)
        ? Math.max(0, Number(reset) - Math.floor(Date.now() / 1000))
        : undefined;
  return new FetchError(
    "rate_limited",
    "GitHub's public API rate limit was reached.",
    status,
    typeof retryAfterSec === "number" && Number.isSafeInteger(retryAfterSec)
      ? { retryAfterSec }
      : undefined
  );
}

function readJson<T>(response: HttpResult, schema: z.ZodType<T>): T {
  if (response.status < 200 || response.status >= 300) throw githubError(response);
  try {
    return schema.parse(JSON.parse(response.body.toString("utf8")));
  } catch {
    throw new FetchError("http_error", "GitHub returned an unexpected API response.");
  }
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text
    .slice(0, limit - 1)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd()}…`;
}

export async function fetchGithubDiscussion(
  source: URL,
  options: { timeoutMs: number; signal?: AbortSignal },
  request: typeof requestPublicHttp
): Promise<FetchedPage | undefined> {
  if (source.hostname !== "github.com") return;
  const match = /^\/([a-z\d-]+)\/([\w.-]+)\/(issues|pull)\/(\d+)\/?$/i.exec(source.pathname);
  if (!match) return;

  const [, owner, repo, path = "", number] = match;
  const route = path.toLowerCase();
  const url = `https://github.com/${owner}/${repo}/${route}/${number}`;
  const endpoint = `https://api.github.com/repos/${owner}/${repo}/issues/${number}`;
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const get = (apiUrl: string) =>
    request({
      url: apiUrl,
      headers: { "User-Agent": "SearchHub", Accept: "application/vnd.github+json" },
      signal,
      timeoutMs: options.timeoutMs,
      maxBytes: 2 * 1024 * 1024,
      strictContentEncoding: true
    });

  const issue = readJson(await get(endpoint), ISSUE);
  const title = clip(issue.title.replace(/\s+/g, " ").trim(), 300);
  const state = issue.pull_request?.merged_at ? "merged" : issue.state;
  const kind = issue.pull_request || route === "pull" ? "Pull request" : "Issue";
  const labels = issue.labels?.map((label) => label.name).join(", ");
  const body = issue.body?.trim() ?? "";
  const header = [
    `# ${title}`,
    `[${kind} #${number}](${url}) · ${state}${issue.user ? ` · @${issue.user.login}` : ""}`,
    ...(labels ? [`Labels: ${clip(labels, 240)}`] : [])
  ].join("\n\n");
  let content = body ? `${header}\n\n${clip(body, BODY_LIMIT)}` : header;
  let shown = 0;
  let commentClipped = false;
  const qualityNotes: FetchQualityNote[] = [];

  if (issue.comments > 0) {
    try {
      const comments = readJson(
        await get(`${endpoint}/comments?per_page=${MAX_COMMENTS}`),
        COMMENTS
      );
      for (const comment of comments.slice(0, MAX_COMMENTS)) {
        const author = comment.user ? `@${comment.user.login}` : "Comment";
        const prefix = `${shown === 0 ? "\n\n## Comments" : ""}\n\n[${author}](${url}#issuecomment-${comment.id})\n\n`;
        const commentBody = comment.body?.trim() ?? "";
        const available = Math.min(COMMENT_LIMIT, PAGE_LIMIT - content.length - prefix.length);
        if (available < 80) break;
        commentClipped ||= commentBody.length > available;
        content += prefix + clip(commentBody, available);
        shown++;
      }
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const { details } = describeFetchError(error);
      qualityNotes.push({
        code: "github_comments_unavailable",
        message: `GitHub comments could not be loaded. ${details.hint}`,
        ...("retryAfterSec" in details && typeof details.retryAfterSec === "number"
          ? { retryAfterSec: details.retryAfterSec }
          : {})
      });
    }
  }

  if (
    body.length > BODY_LIMIT ||
    commentClipped ||
    (shown < issue.comments && !qualityNotes.length)
  ) {
    qualityNotes.push({
      code: "github_discussion_truncated",
      message: `The GitHub view limits the description and comments. Showing ${shown} of ${issue.comments} comments. Open the discussion for the full thread.`
    });
  }

  return {
    url,
    title,
    ...(issue.created_at ? { publishedAt: issue.created_at } : {}),
    content,
    contentType: "text/markdown",
    kind: "markdown",
    ...(qualityNotes.length ? { qualityNotes } : {}),
    fetchedAt: new Date().toISOString()
  };
}
