import { z } from "zod";
import type { FetchedPage, FetchQualityNote } from "../core/types.js";
import { describeFetchError, FetchError, upstreamFetchError } from "./fetch-diagnostics.js";
import { createGithubGet } from "./github-auth.js";
import type { HttpResult, requestPublicHttp } from "./ssrf.js";

const AUTHOR = z.object({ login: z.string().max(100) }).nullish();
const ISSUE = z.object({
  title: z.string(),
  state: z.enum(["open", "closed"]),
  state_reason: z.string().nullish(),
  closed_at: z.string().nullish(),
  author_association: z.string().nullish(),
  milestone: z.object({ title: z.string() }).nullish(),
  assignees: z.array(z.object({ login: z.string() })).optional(),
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
    author_association: z.string().nullish(),
    body: z.string().nullish()
  })
);

const MAINTAINER_ROLES = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

function isMaintainer(association: string | null | undefined): boolean {
  return association ? MAINTAINER_ROLES.has(association) : false;
}

/** Bounded list of issue/PR references in the description, so agents can jump to linked context. */
function referencedLinks(body: string, owner: string, repo: string, current: string): string[] {
  const links = new Map<string, string>();
  const pattern = /(?:\b([A-Za-z\d-]{1,39})\/([A-Za-z\d._-]{1,100}))?#(\d{1,7})\b/g;
  for (const match of body.matchAll(pattern)) {
    const [, refOwner, refRepo, number] = match;
    if (!number || number === current) continue;
    const target = refOwner && refRepo ? `${refOwner}/${refRepo}` : `${owner}/${repo}`;
    const key = `${target}#${number}`;
    if (!links.has(key)) {
      links.set(key, `[${key}](https://github.com/${target}/issues/${number})`);
      if (links.size >= 6) break;
    }
  }
  return [...links.values()];
}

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
  options: { timeoutMs: number; signal?: AbortSignal; githubToken?: string | null },
  request: typeof requestPublicHttp
): Promise<FetchedPage | undefined> {
  if (source.hostname !== "github.com") return;
  const files = /^\/([a-z\d-]+)\/([\w.-]+)\/pull\/(\d+)\/files\/?$/i.exec(source.pathname);
  if (files) {
    const [, owner, repo, number] = files;
    const get = createGithubGet(request, options);
    const items = readJson(
      await get(`https://api.github.com/repos/${owner}/${repo}/pulls/${number}/files?per_page=31`),
      z.array(
        z.object({
          filename: z.string(),
          status: z.string(),
          additions: z.number(),
          deletions: z.number()
        })
      )
    );
    const title = `${owner}/${repo} PR #${number} changed files`;
    const lines = items
      .slice(0, 30)
      .map(
        (f) =>
          `- \`${clip(f.filename, 130)}\` · ${clip(f.status, 20)} · +${f.additions} / -${f.deletions}`
      );
    return {
      title,
      url: source.href,
      kind: "markdown",
      contentType: "text/markdown",
      fetchedAt: new Date().toISOString(),
      content: clip(["# " + title, ...lines].join("\n"), PAGE_LIMIT),
      ...(items.length > 30
        ? {
            qualityNotes: [
              { code: "github_files_truncated", message: "Showing the first 30 files." }
            ]
          }
        : {})
    };
  }
  const match = /^\/([a-z\d-]+)\/([\w.-]+)\/(issues|pull)\/(\d+)\/?$/i.exec(source.pathname);
  if (!match) return;

  const [, owner = "", repo = "", path = "", number = ""] = match;
  const route = path.toLowerCase();
  const url = `https://github.com/${owner}/${repo}/${route}/${number}`;
  const endpoint = `https://api.github.com/repos/${owner}/${repo}/issues/${number}`;
  const get = createGithubGet(request, options);

  const issue = readJson(await get(endpoint), ISSUE);
  const title = clip(issue.title.replace(/\s+/g, " ").trim(), 300);
  const state = issue.pull_request?.merged_at
    ? "merged"
    : issue.state === "closed" && issue.state_reason === "not_planned"
      ? "closed (not planned)"
      : issue.state;
  const kind = issue.pull_request || route === "pull" ? "Pull request" : "Issue";
  const repoRoot = `https://github.com/${owner}/${repo}`;
  const labels = issue.labels?.map((label) => label.name).join(", ");
  const assignees = issue.assignees?.map((user) => `@${user.login}`).join(", ");
  const references = referencedLinks(issue.body ?? "", owner, repo, number);
  const dates = [
    issue.created_at ? `Opened: ${issue.created_at.slice(0, 10)}` : undefined,
    issue.closed_at ? `Closed: ${issue.closed_at.slice(0, 10)}` : undefined
  ].filter((part): part is string => Boolean(part));
  const body = issue.body?.trim() ?? "";
  const discussionLinks = [
    `[Repository](${repoRoot})`,
    `[All issues](${repoRoot}/issues)`,
    kind === "Pull request" ? `[All pull requests](${repoRoot}/pulls)` : undefined,
    kind === "Pull request" ? `[Commits](${url}/commits)` : undefined,
    kind === "Pull request" ? `[Files changed](${url}/files)` : undefined
  ].filter((part): part is string => Boolean(part));
  const header = [
    `# ${title}`,
    `[${kind} #${number}](${url}) · ${state}${issue.user ? ` · @${issue.user.login}` : ""}${
      isMaintainer(issue.author_association) ? " · maintainer" : ""
    }`,
    discussionLinks.join(" · "),
    ...(dates.length ? [dates.join(" · ")] : []),
    ...(labels ? [`Labels: ${clip(labels, 240)}`] : []),
    ...(issue.milestone ? [`Milestone: ${clip(issue.milestone.title, 120)}`] : []),
    ...(assignees ? [`Assignees: ${clip(assignees, 200)}`] : []),
    ...(references.length ? [`Referenced: ${references.join(", ")}`] : [])
  ].join("\n\n");
  let content = clip(body ? `${header}\n\n${clip(body, BODY_LIMIT)}` : header, PAGE_LIMIT);
  let shown = 0;
  let commentClipped = false;
  const qualityNotes: FetchQualityNote[] = [];

  if (issue.comments > 0) {
    try {
      const comments = readJson(
        await get(`${endpoint}/comments?per_page=${MAX_COMMENTS}`),
        COMMENTS
      ).sort(
        (a, b) =>
          Number(isMaintainer(b.author_association)) - Number(isMaintainer(a.author_association))
      );
      for (const comment of comments.slice(0, MAX_COMMENTS)) {
        const author = comment.user ? `@${comment.user.login}` : "Comment";
        const role = isMaintainer(comment.author_association) ? " · maintainer" : "";
        const prefix = `${shown === 0 ? "\n\n## Comments" : ""}\n\n[${author}](${url}#issuecomment-${comment.id})${role}\n\n`;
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
