import { z } from "zod";
import { type FetchedPage, type FetchQualityNote } from "../core/types.js";
import { FetchError, upstreamFetchError } from "./fetch-diagnostics.js";
import { type requestPublicHttp, type HttpResult } from "./ssrf.js";
import { createGithubGet, type GithubGet, type GithubGetOptions } from "./github-auth.js";

const API_ROOT = "https://api.github.com";
const PAGE_LIMIT = 8_000;
export const README_LIMIT = 6_000;
export const RELEASE_BODY_LIMIT = 900;
export const SINGLE_RELEASE_BODY_LIMIT = 4_000;
export const COMMIT_BODY_LIMIT = 3_000;
export const MAX_RELEASES = 5;
export const MAX_TREE_ENTRIES = 120;
export const MAX_FILES = 30;
export const MAX_PATCHES = 3;
export const PATCH_LIMIT = 500;
export const MAX_ASSETS = 8;
export const MAX_TREE_REF_SEGMENTS = 3;
export type TreeParsed = {
  readonly kind: "tree";
  readonly owner: string;
  readonly repo: string;
  readonly segments: readonly string[];
};
export type Parsed =
  | { readonly kind: "repo"; readonly owner: string; readonly repo: string }
  | TreeParsed
  | { readonly kind: "releases"; readonly owner: string; readonly repo: string }
  | {
      readonly kind: "release";
      readonly owner: string;
      readonly repo: string;
      readonly tag: string;
    }
  | {
      readonly kind: "commit";
      readonly owner: string;
      readonly repo: string;
      readonly sha: string;
    }
  | {
      readonly kind: "compare";
      readonly owner: string;
      readonly repo: string;
      readonly base: string;
      readonly head: string;
    };

export type Get = GithubGet;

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

export function readJson<T>(response: HttpResult, schema: z.ZodType<T>): T {
  if (response.status < 200 || response.status >= 300) throw githubError(response);
  try {
    return schema.parse(JSON.parse(response.body.toString("utf8")));
  } catch {
    throw new FetchError("http_error", "GitHub returned an unexpected API response.");
  }
}

export function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text
    .slice(0, limit - 1)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd()}…`;
}

export function cleanText(text: string | null | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

export function cleanMarkdown(raw: string): string {
  return raw
    .replace(/<a\b[^>]*>[\s\S]*?#gh-(?:dark|light)-mode-only[\s\S]*?<\/a>/gi, "")
    .replace(/<img\b[^>]*#gh-(?:dark|light)-mode-only[^>]*>/gi, "")
    .replace(/!\[[^\]]*\]\([^)]*#gh-(?:dark|light)-mode-only[^)]*\)/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatCount(count: number): string {
  if (count < 1_000) return String(count);
  if (count < 1_000_000) return `${(count / 1_000).toFixed(1)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

export function dateOnly(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const match = /^\d{4}-\d{2}-\d{2}/.exec(value.trim());
  return match ? match[0] : clip(value.trim(), 40);
}

export function addNote(
  notes: FetchQualityNote[],
  code: string,
  message: string,
  extra?: { retryAfterSec?: number }
): void {
  if (notes.some((note) => note.code === code)) return;
  notes.push({ code, message, ...(extra ?? {}) });
}

export function buildPage(
  url: string,
  title: string,
  body: string,
  notes: FetchQualityNote[],
  publishedAt?: string
): FetchedPage {
  let content = body;
  if (content.length > PAGE_LIMIT) {
    content = clip(content, PAGE_LIMIT);
    addNote(
      notes,
      "github_repository_truncated",
      `The GitHub view was trimmed to ${PAGE_LIMIT} characters. Open the page on GitHub for the full content.`
    );
  }
  return {
    url,
    ...(title ? { title } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    content,
    contentType: "text/markdown",
    kind: "markdown",
    ...(notes.length ? { qualityNotes: notes } : {}),
    fetchedAt: new Date().toISOString()
  };
}

export function repoApi(owner: string, repo: string): string {
  return `${API_ROOT}/repos/${owner}/${repo}`;
}

export function createGet(fetcher: typeof requestPublicHttp, options: GithubGetOptions): Get {
  return createGithubGet(fetcher, options);
}

/** First new-file line of a unified diff, so views can point at real line numbers. */
export function firstPatchLine(patch: string | null | undefined): number | undefined {
  if (!patch) return undefined;
  const match = /^@@ -\d+(?:,\d+)? \+(\d+)/m.exec(patch);
  return match ? Number(match[1]) : undefined;
}

export function blobUrl(
  owner: string,
  repo: string,
  sha: string,
  path: string,
  line?: number
): string {
  const encoded = path
    .split("/")
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join("/");
  return `https://github.com/${owner}/${repo}/blob/${encodeURIComponent(sha)}/${encoded}${
    line ? `#L${line}` : ""
  }`;
}
