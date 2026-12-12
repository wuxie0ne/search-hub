import { z } from "zod";
import { type FetchedPage, type FetchQualityNote } from "../core/types.js";
import { COMPARE } from "./github-models.js";
import {
  MAX_FILES,
  PATCH_LIMIT,
  type Parsed,
  type Get,
  readJson,
  clip,
  cleanText,
  dateOnly,
  formatCount,
  addNote,
  buildPage,
  firstPatchLine,
  blobUrl,
  repoApi
} from "./github-common.js";

const MAX_COMPARE_COMMITS = 12;
const MAX_COMPARE_PATCHES = 2;

type CompareCommit = NonNullable<z.infer<typeof COMPARE>["commits"]>[number];

function renderCommit(commit: CompareCommit): string {
  const first = cleanText(commit.commit?.message?.split("\n")[0]) || commit.sha.slice(0, 7);
  const short = commit.sha.slice(0, 7);
  const link = commit.html_url ? `[${short}](${commit.html_url})` : `\`${short}\``;
  const date = dateOnly(commit.commit?.author?.date);
  return `- ${link} · ${clip(first, 160)}${date ? ` · ${date}` : ""}`;
}

export async function loadCompare(
  parsed: Extract<Parsed, { kind: "compare" }>,
  canonical: string,
  get: Get
): Promise<FetchedPage> {
  const fullName = `${parsed.owner}/${parsed.repo}`;
  const endpoint = `${repoApi(parsed.owner, parsed.repo)}/compare/${encodeURIComponent(
    parsed.base
  )}...${encodeURIComponent(parsed.head)}`;
  const compare = readJson(await get(endpoint), COMPARE);
  const notes: FetchQualityNote[] = [];
  const title = `${fullName} ${parsed.base}...${parsed.head}`;
  const lines = [`# ${title}`, `[Compare on GitHub](${compare.html_url ?? canonical})`];

  const facts = [
    compare.status ? `Status: ${cleanText(compare.status)}` : undefined,
    typeof compare.ahead_by === "number" ? `Ahead: ${formatCount(compare.ahead_by)}` : undefined,
    typeof compare.behind_by === "number" ? `Behind: ${formatCount(compare.behind_by)}` : undefined,
    typeof compare.total_commits === "number"
      ? `Commits: ${formatCount(compare.total_commits)}`
      : undefined
  ].filter((part): part is string => Boolean(part));
  if (facts.length > 0) lines.push(facts.join(" · "));

  const commits = compare.commits ?? [];
  if (commits.length > 0) {
    lines.push("", "## Commits", "");
    for (const commit of commits.slice(0, MAX_COMPARE_COMMITS)) lines.push(renderCommit(commit));
    if (commits.length > MAX_COMPARE_COMMITS || (compare.total_commits ?? 0) > commits.length) {
      addNote(
        notes,
        "github_compare_truncated",
        `Showing ${Math.min(commits.length, MAX_COMPARE_COMMITS)} commits. Open the compare view on GitHub for the full changelog.`
      );
    }
  } else {
    lines.push("", "> No commits differ between these refs.");
  }

  const files = compare.files ?? [];
  if (files.length > 0) {
    lines.push("", "## Changed files", "");
    for (const file of files.slice(0, MAX_FILES)) {
      const changes =
        typeof file.additions === "number" || typeof file.deletions === "number"
          ? ` · +${file.additions ?? 0} / -${file.deletions ?? 0}`
          : "";
      const line = firstPatchLine(file.patch);
      const location = line
        ? ` · [L${line}](${blobUrl(parsed.owner, parsed.repo, parsed.head, file.filename, line)})`
        : "";
      lines.push(`- \`${file.filename}\` · ${file.status}${changes}${location}`);
    }
    if (files.length > MAX_FILES) {
      addNote(
        notes,
        "github_compare_truncated",
        `Showing ${MAX_FILES} of ${files.length} changed files. Open the compare view on GitHub for the full diff.`
      );
    }

    const patched = files
      .filter((file) => typeof file.patch === "string" && file.patch.trim().length > 0)
      .slice(0, MAX_COMPARE_PATCHES);
    for (const file of patched) {
      const patch = file.patch ?? "";
      if (patch.length > PATCH_LIMIT) {
        addNote(
          notes,
          "github_compare_truncated",
          "Some diff hunks were trimmed. Open the compare view on GitHub for the complete diff."
        );
      }
      lines.push("", `### \`${file.filename}\``, "", "```diff", clip(patch, PATCH_LIMIT), "```");
    }
    if (files.filter((file) => (file.patch?.trim().length ?? 0) > 0).length > patched.length) {
      addNote(
        notes,
        "github_compare_truncated",
        "Only the first diff hunks are shown. Open the compare view on GitHub for the complete diff."
      );
    }
  }

  return buildPage(canonical, title, lines.join("\n"), notes);
}
