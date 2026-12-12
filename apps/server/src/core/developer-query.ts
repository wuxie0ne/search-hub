import { tokenizeQuery } from "./case-extractor.js";
export type DeveloperIntent =
  "error_debug" | "api_docs" | "version_release" | "issue_tracking" | "general";

export interface DeveloperQueryProfile {
  readonly intent: DeveloperIntent;
  readonly tokens: readonly string[];
  readonly exactPatterns: readonly string[];
  readonly versions: readonly string[];
  readonly issueNumbers: readonly string[];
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

const QUOTED_PATTERNS: readonly RegExp[] = [
  /"([^"]{3,100})"/g,
  /'([^']{3,100})'/g,
  /`([^`]{2,100})`/g,
  /「([^」]{2,100})」/g,
  /『([^』]{2,100})』/g
];

const ERROR_PHRASE_HINT_RE =
  /\b(?:cannot|can't|is not a function|undefined|null|failed|failure|exception|traceback|segfault|crash|denied|refused|timed out|timeout|not found|does not exist|locked|maximum call stack|out of memory)\b/i;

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

const ERROR_CODE_RE =
  /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|AssertionError|AggregateError|OOMKilled|SIGKILL|SIGSEGV)\b|\b(?:EACCES|EADDRINUSE|EADDRNOTAVAIL|ECONNABORTED|ECONNREFUSED|ECONNRESET|EEXIST|EFBIG|EISDIR|ELOOP|EMFILE|ENOENT|ENOMEM|ENOSPC|ENOTDIR|ENOTEMPTY|ENOTFOUND|EPERM|EPIPE|EROFS|ETIMEDOUT|EAI_AGAIN)\b|\b(?:SQLITE_[A-Z_]+|ERR_[A-Z0-9_]+|TS\d{4,5}|ER_[A-Z0-9_]+|PGRST\d+|HY\d{3}|CVE-\d{4}-\d+)\b/i;

const ISSUE_NUMBER_RE = /#\s?(\d{2,7})|\bissue[s]?\s+#?(\d{2,7})\b/gi;

const SEMVER_RE = /\bv?\d+\.\d+(?:\.\d+){0,2}\b/gi;
const PRODUCT_VERSION_RE =
  /\b(?:node(?:\.js)?|react|vue|next(?:\.js)?|python|vite|typescript|angular|svelte|nuxt|go|rust|java|tailwind(?:css)?|drizzle|hono|docker|postgres(?:ql)?)\s+v?(\d+(?:\.\d+){0,2})\b/gi;

/** Extract quoted, backticked, and CJK-quoted phrases as exact-match candidates. */
export function extractQuotedPhrases(query: string): string[] {
  const phrases = new Set<string>();
  for (const pattern of QUOTED_PATTERNS) {
    for (const match of query.matchAll(pattern)) {
      const raw = (match[1] ?? "").trim();
      if (raw.length >= 2) phrases.add(raw.toLowerCase());
    }
  }
  return [...phrases].slice(0, 8);
}

/** Extract explicit issue/PR numbers such as `#51234` or `issue 51234`. */
export function extractIssueNumbers(query: string): string[] {
  const numbers = new Set<string>();
  for (const match of query.matchAll(ISSUE_NUMBER_RE)) {
    const raw = (match[1] ?? match[2] ?? "").trim();
    if (raw) numbers.add(raw);
  }
  return [...numbers].slice(0, 4);
}

/** True when the query carries a bare, unambiguous error code (e.g. `ENOENT`, `TS2345`). */
export function hasExactErrorCode(query: string): boolean {
  return ERROR_CODE_RE.test(query);
}

export function extractExactErrorPatterns(query: string): string[] {
  const lower = query.toLowerCase();
  const patterns = new Set<string>();
  for (const phrase of extractQuotedPhrases(query)) {
    if (phrase.length >= 3) patterns.add(phrase);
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
  if (hasExactErrorCode(query)) return "error_debug";
  if (
    extractQuotedPhrases(query).some(
      (phrase) => hasExactErrorCode(phrase) || ERROR_PHRASE_HINT_RE.test(phrase)
    )
  ) {
    return "error_debug";
  }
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
    issueNumbers: extractIssueNumbers(query),
    wantsDocs: intent === "api_docs" || DOCS_QUERY_RE.test(lower),
    wantsIssue:
      intent === "error_debug" || intent === "issue_tracking" || ISSUE_QUERY_RE.test(lower),
    wantsRelease: intent === "version_release" || RELEASE_QUERY_RE.test(lower)
  };
}
