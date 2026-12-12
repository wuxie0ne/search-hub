import { z } from "zod";
import { type FetchedPage, type FetchQualityNote } from "../core/types.js";
import { describeFetchError } from "./fetch-diagnostics.js";
import { README, REPO, CONTENTS } from "./github-models.js";
import {
  README_LIMIT,
  MAX_TREE_ENTRIES,
  MAX_TREE_REF_SEGMENTS,
  type TreeParsed,
  type Parsed,
  type Get,
  readJson,
  clip,
  cleanText,
  cleanMarkdown,
  formatBytes,
  formatCount,
  dateOnly,
  addNote,
  buildPage,
  repoApi
} from "./github-common.js";
function encodePath(path: string): string {
  return path
    .split("/")
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join("/");
}

function decodeReadme(data: z.infer<typeof README>): string {
  if (data.encoding && data.encoding !== "base64") return data.content;
  return Buffer.from(data.content, "base64").toString("utf8");
}

async function loadReadme(owner: string, repo: string, get: Get): Promise<string | undefined> {
  const response = await get(`${repoApi(owner, repo)}/readme`);
  if (response.status === 404) return undefined;
  const text = decodeReadme(readJson(response, README));
  return text.trim() ? text : undefined;
}

export async function loadRepository(
  parsed: Extract<Parsed, { kind: "repo" }>,
  canonical: string,
  get: Get,
  options: { timeoutMs: number; signal?: AbortSignal; githubToken?: string | null }
): Promise<FetchedPage> {
  const meta = readJson(await get(repoApi(parsed.owner, parsed.repo)), REPO);
  const fullName = cleanText(meta.full_name) || `${parsed.owner}/${parsed.repo}`;
  const notes: FetchQualityNote[] = [];
  let readme: string | undefined;

  try {
    readme = await loadReadme(parsed.owner, parsed.repo, get);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const { details } = describeFetchError(error);
    addNote(
      notes,
      "github_readme_unavailable",
      `The README could not be loaded. ${details.hint}`,
      "retryAfterSec" in details && typeof details.retryAfterSec === "number"
        ? { retryAfterSec: details.retryAfterSec }
        : {}
    );
  }

  const lines = [`# ${fullName}`];
  const description = cleanText(meta.description);
  if (description) lines.push(`> ${clip(description, 500)}`);

  const facts: string[] = [`[${fullName}](${meta.html_url ?? canonical})`];
  if (typeof meta.stargazers_count === "number") {
    facts.push(`Stars: ${formatCount(meta.stargazers_count)}`);
  }
  if (typeof meta.forks_count === "number") facts.push(`Forks: ${formatCount(meta.forks_count)}`);
  if (typeof meta.open_issues_count === "number") {
    facts.push(`Open issues/PRs: ${formatCount(meta.open_issues_count)}`);
  }
  if (meta.language) facts.push(`Language: ${cleanText(meta.language)}`);
  const license = cleanText(meta.license?.spdx_id) || cleanText(meta.license?.name);
  if (license && license !== "NOASSERTION") facts.push(`License: ${license}`);
  if (meta.archived) facts.push("Archived");
  if (meta.fork) facts.push("Fork");
  lines.push(facts.join(" · "));

  const topics = (meta.topics ?? []).map(cleanText).filter(Boolean);
  if (topics.length > 0) lines.push(`Topics: ${topics.slice(0, 12).join(", ")}`);

  const details: string[] = [];
  if (meta.default_branch) details.push(`Default branch: ${cleanText(meta.default_branch)}`);
  const pushed = dateOnly(meta.pushed_at) ?? dateOnly(meta.updated_at);
  if (pushed) details.push(`Last push: ${pushed}`);
  const created = dateOnly(meta.created_at);
  if (created) details.push(`Created: ${created}`);
  const homepage = cleanText(meta.homepage);
  if (homepage) details.push(`Homepage: ${clip(homepage, 200)}`);
  if (details.length > 0) lines.push(details.join(" · "));

  const base = `https://github.com/${fullName}`;
  const commitsPath = meta.default_branch
    ? `/commits/${encodeURIComponent(cleanText(meta.default_branch))}`
    : "/commits";
  lines.push(
    "",
    "## Links",
    "",
    [
      `[Issues](${base}/issues)`,
      `[Open pull requests](${base}/pulls?q=is%3Apr+is%3Aopen)`,
      `[Discussions](${base}/discussions)`,
      `[Releases](${base}/releases)`,
      `[Commits](${base}${commitsPath})`
    ].join(" · ")
  );

  if (readme) {
    const cleaned = cleanMarkdown(readme);
    if (cleaned) {
      if (cleaned.length > README_LIMIT) {
        addNote(
          notes,
          "github_repository_truncated",
          `The README was trimmed to ${README_LIMIT} characters. Open the repository for the full document.`
        );
      }
      lines.push("", "## README", "", clip(cleaned, README_LIMIT));
    }
  }

  return buildPage(canonical, fullName, lines.join("\n"), notes);
}

interface TreeTarget {
  readonly ref: string;
  readonly path: string;
}

function resolveTreeTargets(parsed: TreeParsed): TreeTarget[] {
  const targets: TreeTarget[] = [];
  const max = Math.min(MAX_TREE_REF_SEGMENTS, parsed.segments.length);
  for (let split = 1; split <= max; split++) {
    targets.push({
      ref: parsed.segments.slice(0, split).join("/"),
      path: parsed.segments.slice(split).join("/")
    });
  }
  return targets;
}

export async function loadTree(
  parsed: TreeParsed,
  canonical: string,
  get: Get
): Promise<FetchedPage | null> {
  const targets = resolveTreeTargets(parsed);
  let contents: z.infer<typeof CONTENTS> | undefined;
  let chosen: TreeTarget | undefined;

  for (const [index, target] of targets.entries()) {
    const encodedPath = target.path ? `/${encodePath(target.path)}` : "";
    const endpoint = `${repoApi(
      parsed.owner,
      parsed.repo
    )}/contents${encodedPath}?ref=${encodeURIComponent(target.ref)}`;
    const response = await get(endpoint);
    if (response.status === 404 && index < targets.length - 1) continue;
    contents = readJson(response, CONTENTS);
    chosen = { ref: target.ref, path: target.path };
    break;
  }

  if (!contents || !chosen) return null;
  if (!Array.isArray(contents)) return null;

  const fullName = `${parsed.owner}/${parsed.repo}`;
  const location = chosen.path ? `/${chosen.path}` : "";
  const sorted = [...contents].sort(
    (a, b) => Number(b.type === "dir") - Number(a.type === "dir") || a.name.localeCompare(b.name)
  );
  const notes: FetchQualityNote[] = [];
  if (sorted.length > MAX_TREE_ENTRIES) {
    addNote(
      notes,
      "github_repository_truncated",
      `Showing ${MAX_TREE_ENTRIES} of ${sorted.length} entries. Open the directory on GitHub for the complete listing.`
    );
  }

  const lines = [
    `# ${fullName}${location} @ ${chosen.ref}`,
    "",
    `[Browse on GitHub](${canonical})`,
    ""
  ];
  if (sorted.length === 0) {
    lines.push("> This directory is empty.");
  } else {
    for (const entry of sorted.slice(0, MAX_TREE_ENTRIES)) {
      const name = entry.type === "dir" ? `${entry.name}/` : entry.name;
      const label = entry.html_url ? `[${name}](${entry.html_url})` : `\`${name}\``;
      const kind =
        entry.type === "dir"
          ? "directory"
          : `${entry.type}${typeof entry.size === "number" ? ` · ${formatBytes(entry.size)}` : ""}`;
      lines.push(`- ${label} · ${kind}`);
    }
  }

  return buildPage(canonical, `${fullName}${location} @ ${chosen.ref}`, lines.join("\n"), notes);
}
