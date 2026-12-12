import { type FetchedPage } from "../core/types.js";
import { type requestPublicHttp } from "./ssrf.js";

import { type Parsed, createGet } from "./github-common.js";
import { loadRepository, loadTree } from "./github-contents.js";
import { loadReleases, loadRelease, loadCommit } from "./github-history.js";

const OWNER_PATTERN = /^[A-Za-z\d](?:[A-Za-z\d-]{0,38})$/;
const REPO_PATTERN = /^[A-Za-z\d._-]{1,100}$/;
const RESERVED_OWNERS = new Set([
  "about",
  "account",
  "apps",
  "codespaces",
  "collections",
  "contact",
  "dashboard",
  "enterprise",
  "events",
  "explore",
  "features",
  "gist",
  "github",
  "join",
  "login",
  "marketplace",
  "new",
  "notifications",
  "organizations",
  "orgs",
  "pricing",
  "reads",
  "search",
  "security",
  "settings",
  "signup",
  "site",
  "sponsors",
  "topics",
  "trending",
  "users"
]);

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function parseGithubRepositoryUrl(source: URL): Parsed | null {
  const host = source.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com") return null;
  const segments = source.pathname.split("/").filter(Boolean).map(decodeSegment);
  const [owner, repo, ...rest] = segments;
  if (
    !owner ||
    !repo ||
    rest.some((s) => s === "." || s === ".." || s.includes("/") || s.includes("\\"))
  )
    return null;
  if (RESERVED_OWNERS.has(owner.toLowerCase())) return null;
  if (!OWNER_PATTERN.test(owner) || !REPO_PATTERN.test(repo)) return null;
  if (repo === "." || repo === "..") return null;
  if (rest.length === 0) return { kind: "repo", owner, repo };

  const [route, ...tail] = rest;
  if (route === "tree") {
    if (tail.length === 0) return null;
    return { kind: "tree", owner, repo, segments: tail };
  }
  if (route === "releases") {
    if (tail.length === 0) return { kind: "releases", owner, repo };
    const [tagRoute, tag, ...extra] = tail;
    if (tagRoute === "tag" && tag && extra.length === 0) {
      return { kind: "release", owner, repo, tag };
    }
    return null;
  }
  if (route === "commit") {
    const [sha, ...extra] = tail;
    if (!sha || extra.length > 0) return null;
    return { kind: "commit", owner, repo, sha };
  }
  return null;
}

function webUrl(parsed: Parsed): string {
  const base = `https://github.com/${parsed.owner}/${parsed.repo}`;
  switch (parsed.kind) {
    case "repo":
      return base;
    case "tree":
      return `${base}/tree/${parsed.segments.map((part) => encodeURIComponent(part)).join("/")}`;
    case "releases":
      return `${base}/releases`;
    case "release":
      return `${base}/releases/tag/${encodeURIComponent(parsed.tag)}`;
    case "commit":
      return `${base}/commit/${encodeURIComponent(parsed.sha)}`;
  }
}

/**
 * Render a public GitHub repository page through the unauthenticated GitHub API.
 * Supports repository overview (metadata + README), tree listings, releases, and commits.
 * Returns `null` for URL shapes handled elsewhere (blobs, issues, pull requests) or unsupported.
 */
export async function fetchGithubRepository(
  source: URL,
  options: { timeoutMs: number; signal?: AbortSignal },
  fetcher: typeof requestPublicHttp
): Promise<FetchedPage | null> {
  const parsed = parseGithubRepositoryUrl(source);
  if (!parsed) return null;
  const canonical = webUrl(parsed);
  const get = createGet(fetcher, options);

  switch (parsed.kind) {
    case "repo":
      return loadRepository(parsed, canonical, get, options);
    case "tree":
      return loadTree(parsed, canonical, get);
    case "releases":
      return loadReleases(parsed, canonical, get);
    case "release":
      return loadRelease(parsed, canonical, get);
    case "commit":
      return loadCommit(parsed, canonical, get);
  }
}
