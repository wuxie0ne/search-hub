import { z } from "zod";

export const README = z.object({
  content: z.string(),
  encoding: z.string().nullish()
});

export const REPO = z.object({
  full_name: z.string().optional(),
  name: z.string().optional(),
  description: z.string().nullish(),
  html_url: z.string().optional(),
  default_branch: z.string().nullish(),
  stargazers_count: z.number().int().nonnegative().optional(),
  forks_count: z.number().int().nonnegative().optional(),
  open_issues_count: z.number().int().nonnegative().optional(),
  subscribers_count: z.number().int().nonnegative().optional(),
  language: z.string().nullish(),
  license: z.object({ spdx_id: z.string().nullish(), name: z.string().nullish() }).nullish(),
  topics: z.array(z.string()).optional(),
  homepage: z.string().nullish(),
  archived: z.boolean().optional(),
  fork: z.boolean().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  pushed_at: z.string().nullish()
});

const CONTENT_ENTRY = z.object({
  name: z.string(),
  path: z.string(),
  type: z.string(),
  size: z.number().int().nonnegative().optional(),
  html_url: z.string().nullish()
});
export const CONTENTS = z.union([z.array(CONTENT_ENTRY), CONTENT_ENTRY]);

export const RELEASE = z.object({
  tag_name: z.string(),
  name: z.string().nullish(),
  body: z.string().nullish(),
  draft: z.boolean().optional(),
  prerelease: z.boolean().optional(),
  published_at: z.string().nullish(),
  created_at: z.string().optional(),
  html_url: z.string().optional(),
  author: z.object({ login: z.string() }).nullish(),
  assets: z
    .array(
      z.object({
        name: z.string(),
        size: z.number().int().nonnegative(),
        download_count: z.number().int().nonnegative().optional()
      })
    )
    .optional()
});

export const COMMIT = z.object({
  sha: z.string(),
  html_url: z.string().optional(),
  commit: z.object({
    message: z.string(),
    author: z.object({ name: z.string().nullish(), date: z.string().nullish() }).nullish(),
    committer: z.object({ date: z.string().nullish() }).nullish(),
    verification: z.object({ verified: z.boolean().optional() }).nullish()
  }),
  stats: z
    .object({
      additions: z.number().int().nonnegative(),
      deletions: z.number().int().nonnegative(),
      total: z.number().int().nonnegative()
    })
    .optional(),
  files: z
    .array(
      z.object({
        filename: z.string(),
        previous_filename: z.string().nullish(),
        status: z.string(),
        html_url: z.string().nullish(),
        additions: z.number().int().nonnegative().optional(),
        deletions: z.number().int().nonnegative().optional(),
        changes: z.number().int().nonnegative().optional(),
        patch: z.string().nullish()
      })
    )
    .optional(),
  author: z.object({ login: z.string() }).nullish()
});

const COMPARE_COMMIT = z.object({
  sha: z.string(),
  html_url: z.string().nullish(),
  commit: z
    .object({
      message: z.string(),
      author: z.object({ date: z.string().nullish() }).nullish()
    })
    .nullish()
});

export const COMPARE = z.object({
  status: z.string().nullish(),
  ahead_by: z.number().int().nonnegative().optional(),
  behind_by: z.number().int().nonnegative().optional(),
  total_commits: z.number().int().nonnegative().optional(),
  html_url: z.string().nullish(),
  commits: z.array(COMPARE_COMMIT).optional(),
  files: z
    .array(
      z.object({
        filename: z.string(),
        status: z.string(),
        additions: z.number().int().nonnegative().optional(),
        deletions: z.number().int().nonnegative().optional(),
        changes: z.number().int().nonnegative().optional(),
        patch: z.string().nullish()
      })
    )
    .optional()
});
