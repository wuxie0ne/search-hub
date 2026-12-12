import { tokenizeQuery } from "./case-extractor.js";
export type DeveloperIntent =
  "error_debug" | "api_docs" | "version_release" | "issue_tracking" | "general";

export interface DeveloperQueryProfile {
  readonly intent: DeveloperIntent;
  readonly tokens: readonly string[];
  readonly exactPatterns: readonly string[];
  readonly versions: readonly string[];
  readonly wantsDocs: boolean;
  readonly wantsIssue: boolean;
  readonly wantsRelease: boolean;
}

const ERROR_QUERY_RE =
  /\b(?:error|errors|exception|stack\s?trace|traceback|failed|failure|cannot\s+find|not\s+found|does\s+not\s+exist|invalid|undefined|typeerror|referenceerror|syntaxerror|rangeerror|eaddrinuse|econnrefused|econnreset|enotfound|etimedout|sqlite_busy|oomkilled|segfault|crash|panic)\b|报错|异常|错误|排查|失败/i;

const ISSUE_QUERY_RE =
  /\b(?:github\s+issue|issues?|bug|bugs|regression|workaround|repro(?:duce|duction)?|discussion|broken)\b|缺陷/i;

const RELEASE_QUERY_RE =
  /\b(?:release|releases|changelog|version|upgrade|migration|migrate|breaking\s+changes|deprecated|what'?s\s+new|roadmap|v?\d+\.\d+(?:\.\d+)?)\b|版本|升级|发布|更新日志/i;

const DOCS_QUERY_RE =
  /\b(?:docs?|documentation|api|reference|guide|tutorial|official|manual|sdk|interface|signature|usage|config(?:uration)?|options?|hooks?|cli|schema)\b|文档|接口|用法|配置|官方/i;

const QUOTED_RE = /"([^"]{3,100})"|'([^']{3,100})'/g;

const KNOWN_ERROR_RE =
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|AssertionError|AggregateError|EACCES|EADDRINUSE|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ENOMEM|EPERM|ENOENT|EEXIST|EMFILE|ENOSPC|EISDIR|ENOTDIR|OOMKilled|SIGKILL|SIGSEGV|SQLITE_[A-Z_]+|ERR_[A-Z0-9_]+|TS\d{4,5}|ER_[A-Z0-9_]+|PGRST\d+|NEXT_[A-Z0-9_]+|VUE_[A-Z0-9_]+)\b/gi;

const KNOWN_ERROR_PHRASES = [
  "cannot find module",
  "is not a function",
  "cannot read properties of undefined",
  "maximum call stack size exceeded",
  "invalid hook call",
  "hydration failed",
  "database is locked"
] as const;

const SEMVER_RE = /\bv?\d+\.\d+(?:\.\d+){0,2}\b/gi;
const PRODUCT_VERSION_RE =
  /\b(?:node(?:\.js)?|react|vue|next(?:\.js)?|python|vite|typescript|angular|svelte|nuxt|go|rust|java|tailwind(?:css)?|drizzle|hono|docker|postgres(?:ql)?)\s+v?(\d+(?:\.\d+){0,2})\b/gi;

export function extractExactErrorPatterns(query: string): string[] {
  const lower = query.toLowerCase();
  const patterns = new Set<string>();
  for (const match of query.matchAll(QUOTED_RE)) {
    const raw = (match[1] ?? match[2] ?? "").trim().toLowerCase();
    if (raw.length >= 3) patterns.add(raw);
  }
  for (const match of query.matchAll(KNOWN_ERROR_RE)) {
    patterns.add(match[0].toLowerCase());
  }
  for (const phrase of KNOWN_ERROR_PHRASES) {
    if (lower.includes(phrase)) patterns.add(phrase);
  }
  return [...patterns].slice(0, 8);
}

/** Extract dotted versions and product-scoped major/minor versions from a query. */
export function extractVersions(query: string): string[] {
  const versions = new Set<string>();
  for (const match of query.matchAll(SEMVER_RE)) {
    const raw = match[0].replace(/^v/i, "");
    if (raw) versions.add(raw);
  }
  for (const match of query.matchAll(PRODUCT_VERSION_RE)) {
    const raw = match[1]?.replace(/^v/i, "");
    if (raw) versions.add(raw);
  }
  return [...versions].slice(0, 6);
}

/** Deterministically classify a query into a developer intent bucket. */
export function classifyDeveloperIntent(query: string): DeveloperIntent {
  const q = query.toLowerCase();
  if (ERROR_QUERY_RE.test(q)) return "error_debug";
  if (ISSUE_QUERY_RE.test(q)) return "issue_tracking";
  if (RELEASE_QUERY_RE.test(q)) return "version_release";
  if (DOCS_QUERY_RE.test(q)) return "api_docs";
  return "general";
}

/** Parse query intent, salient terms, exact errors, and versions for deterministic scoring. */
export function parseDeveloperQuery(query: string): DeveloperQueryProfile {
  const lower = query.toLowerCase();
  const intent = classifyDeveloperIntent(query);
  return {
    intent,
    tokens: [...tokenizeQuery(query)].slice(0, 32),
    exactPatterns: extractExactErrorPatterns(query),
    versions: extractVersions(query),
    wantsDocs: intent === "api_docs" || DOCS_QUERY_RE.test(lower),
    wantsIssue:
      intent === "error_debug" || intent === "issue_tracking" || ISSUE_QUERY_RE.test(lower),
    wantsRelease: intent === "version_release" || RELEASE_QUERY_RE.test(lower)
  };
}
