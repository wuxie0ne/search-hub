import { z } from "zod";
import { type FetchedPage, type FetchQualityNote } from "../core/types.js";
import { RELEASE, COMMIT } from "./github-models.js";
import {
  RELEASE_BODY_LIMIT,
  SINGLE_RELEASE_BODY_LIMIT,
  COMMIT_BODY_LIMIT,
  MAX_RELEASES,
  MAX_FILES,
  MAX_PATCHES,
  PATCH_LIMIT,
  MAX_ASSETS,
  type Parsed,
  type Get,
  readJson,
  clip,
  cleanText,
  formatBytes,
  formatCount,
  dateOnly,
  addNote,
  buildPage,
  firstPatchLine,
  blobUrl,
  repoApi
} from "./github-common.js";

function renderRelease(
  release: z.infer<typeof RELEASE>,
  bodyLimit: number,
  notes: FetchQualityNote[]
): string {
  const title = cleanText(release.name) || release.tag_name;
  const tag = release.html_url
    ? `[${release.tag_name}](${release.html_url})`
    : `\`${release.tag_name}\``;
  const published = dateOnly(release.published_at);
  const facts = [
    tag,
    published ? `Published: ${published}` : undefined,
    release.author ? `@${release.author.login}` : undefined,
    release.draft ? "Draft" : undefined,
    release.prerelease ? "Prerelease" : undefined
  ].filter((part): part is string => Boolean(part));
  const body = release.body?.trim() ?? "";
  if (body.length > bodyLimit) {
    addNote(
      notes,
      "github_repository_truncated",
      "Release notes were trimmed. Open the release on GitHub for the complete notes."
    );
  }
  return [
    `## ${clip(title, 200)}`,
    facts.join(" · "),
    ...(body ? ["", clip(body, bodyLimit)] : [])
  ].join("\n");
}

export async function loadReleases(
  parsed: Extract<Parsed, { kind: "releases" }>,
  canonical: string,
  get: Get
): Promise<FetchedPage> {
  const fullName = `${parsed.owner}/${parsed.repo}`;
  const releases = readJson(
    await get(`${repoApi(parsed.owner, parsed.repo)}/releases?per_page=${MAX_RELEASES}`),
    z.array(RELEASE)
  );
  const notes: FetchQualityNote[] = [];
  const lines = [`# Releases · ${fullName}`, "", `[Repository](${canonical})`];

  if (releases.length === 0) {
    lines.push("", "> No releases have been published.");
  } else {
    if (releases.length >= MAX_RELEASES) {
      addNote(
        notes,
        "github_repository_truncated",
        `Showing at most ${MAX_RELEASES} releases. Open GitHub for the full list.`
      );
    }
    for (const [index, release] of releases.slice(0, MAX_RELEASES).entries()) {
      lines.push("", renderRelease(release, RELEASE_BODY_LIMIT, notes));
      const previous = releases[index + 1];
      if (previous) {
        const range = `${encodeURIComponent(previous.tag_name)}...${encodeURIComponent(
          release.tag_name
        )}`;
        lines.push(
          "",
          `Changelog: [${previous.tag_name}...${release.tag_name}](https://github.com/${fullName}/compare/${range})`
        );
      }
    }
  }

  return buildPage(canonical, `${fullName} releases`, lines.join("\n"), notes);
}

export async function loadRelease(
  parsed: Extract<Parsed, { kind: "release" }>,
  canonical: string,
  get: Get
): Promise<FetchedPage> {
  const fullName = `${parsed.owner}/${parsed.repo}`;
  const release = readJson(
    await get(
      `${repoApi(parsed.owner, parsed.repo)}/releases/tags/${encodeURIComponent(parsed.tag)}`
    ),
    RELEASE
  );
  const notes: FetchQualityNote[] = [];
  const lines = [`# ${cleanText(release.name) || release.tag_name}`, ""];
  lines.push(renderRelease(release, SINGLE_RELEASE_BODY_LIMIT, notes));

  const assets = release.assets ?? [];
  if (assets.length > 0) {
    lines.push("", "## Assets", "");
    for (const asset of assets.slice(0, MAX_ASSETS)) {
      const downloads =
        typeof asset.download_count === "number"
          ? ` · ${formatCount(asset.download_count)} downloads`
          : "";
      lines.push(`- ${asset.name} · ${formatBytes(asset.size)}${downloads}`);
    }
    if (assets.length > MAX_ASSETS) {
      addNote(
        notes,
        "github_repository_truncated",
        `Showing ${MAX_ASSETS} of ${assets.length} assets. Open the release on GitHub for the full list.`
      );
    }
  }

  return buildPage(
    canonical,
    `${fullName} ${release.tag_name}`,
    lines.join("\n"),
    notes,
    release.published_at ?? release.created_at ?? undefined
  );
}

export async function loadCommit(
  parsed: Extract<Parsed, { kind: "commit" }>,
  canonical: string,
  get: Get
): Promise<FetchedPage> {
  const fullName = `${parsed.owner}/${parsed.repo}`;
  const commit = readJson(
    await get(`${repoApi(parsed.owner, parsed.repo)}/commits/${encodeURIComponent(parsed.sha)}`),
    COMMIT
  );
  const notes: FetchQualityNote[] = [];
  const shortSha = commit.sha.slice(0, 7);
  const [firstLine = "", ...rest] = commit.commit.message.split("\n");
  const title = clip(cleanText(firstLine) || shortSha, 300);
  const committed = dateOnly(commit.commit.author?.date ?? commit.commit.committer?.date);
  const facts = [
    `[${fullName}@${shortSha}](${commit.html_url ?? canonical})`,
    commit.author ? `@${commit.author.login}` : undefined,
    committed ? `Committed: ${committed}` : undefined,
    commit.commit.verification?.verified ? "Verified" : undefined
  ].filter((part): part is string => Boolean(part));

  const lines = [`# ${title}`, facts.join(" · ")];
  const body = rest.join("\n").trim();
  if (body) {
    if (body.length > COMMIT_BODY_LIMIT) {
      addNote(
        notes,
        "github_repository_truncated",
        "The commit message was trimmed. Open the commit on GitHub for the full message."
      );
    }
    lines.push("", clip(body, COMMIT_BODY_LIMIT));
  }

  if (commit.stats) {
    lines.push(
      "",
      `Files changed: ${commit.stats.total} · +${commit.stats.additions} / -${commit.stats.deletions}`
    );
  }

  const files = commit.files ?? [];
  if (files.length > 0) {
    lines.push("", "## Changed files", "");
    for (const file of files.slice(0, MAX_FILES)) {
      const changes =
        typeof file.additions === "number" || typeof file.deletions === "number"
          ? ` · +${file.additions ?? 0} / -${file.deletions ?? 0}`
          : "";
      const previous = file.previous_filename ? ` (from \`${file.previous_filename}\`)` : "";
      const line = firstPatchLine(file.patch);
      const where = line
        ? ` · [L${line}](${
            file.html_url ?? blobUrl(parsed.owner, parsed.repo, commit.sha, file.filename)
          }#L${line})`
        : "";
      lines.push(`- \`${file.filename}\`${previous} · ${file.status}${changes}${where}`);
    }
    if (files.length > MAX_FILES) {
      addNote(
        notes,
        "github_commit_diff_truncated",
        `Showing ${MAX_FILES} of ${files.length} changed files. Open the commit on GitHub for the full diff.`
      );
    }

    const patched = files
      .filter((file) => typeof file.patch === "string" && file.patch.trim().length > 0)
      .slice(0, MAX_PATCHES);
    for (const file of patched) {
      const patch = file.patch ?? "";
      if (patch.length > PATCH_LIMIT) {
        addNote(
          notes,
          "github_commit_diff_truncated",
          "Some diff hunks were trimmed. Open the commit on GitHub for the complete diff."
        );
      }
      lines.push("", `### \`${file.filename}\``, "", "```diff", clip(patch, PATCH_LIMIT), "```");
    }
    if (files.filter((file) => (file.patch?.trim().length ?? 0) > 0).length > patched.length) {
      addNote(
        notes,
        "github_commit_diff_truncated",
        "Only the first diff hunks are shown. Open the commit on GitHub for the complete diff."
      );
    }
  }

  return buildPage(
    canonical,
    title,
    lines.join("\n"),
    notes,
    commit.commit.author?.date ?? commit.commit.committer?.date ?? undefined
  );
}
