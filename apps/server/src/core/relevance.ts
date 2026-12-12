import {
  parseDeveloperQuery,
  type DeveloperIntent,
  type DeveloperQueryProfile
} from "./developer-query.js";
import { domainQuality, hostOf, pathOf } from "./domain-quality.js";
import { classifySource } from "./source-quality.js";
export * from "./developer-query.js";
export { domainQuality } from "./domain-quality.js";
export { classifySource } from "./source-quality.js";
import type { SearchResult, SourceKind } from "./types.js";

export interface RelevanceSignals {
  readonly coverage: number;
  readonly exactError: number;
  readonly version: number;
  readonly docs: number;
  readonly issue: number;
  readonly release: number;
  readonly domainQuality: number;
  readonly consensus: number;
  readonly source: number;
  readonly sourceKind: SourceKind;
  readonly duplicate: number;
  readonly score: number;
}

/** Opt-in ranking controls. Omitted options keep the historical ordering untouched. */
export interface RerankOptions {
  /** Weight official repositories/docs above aggregators and mirrors for developer intents. */
  readonly sourceQuality?: boolean;
}

const SOURCE_SIGNAL: Readonly<Record<SourceKind, number>> = {
  official: 1,
  repository: 0.8,
  community: 0.55,
  aggregator: 0.1,
  other: 0.5
};

export interface ScoredResult {
  readonly result: SearchResult;
  readonly signals: RelevanceSignals;
  readonly originalIndex: number;
}

const WEIGHTS: Record<
  DeveloperIntent,
  Readonly<Record<keyof Omit<RelevanceSignals, "duplicate" | "score" | "sourceKind">, number>>
> = {
  general: {
    coverage: 0.55,
    exactError: 0,
    version: 0,
    docs: 0,
    issue: 0,
    release: 0,
    domainQuality: 0.35,
    consensus: 0.1,
    source: 0
  },
  error_debug: {
    coverage: 0.24,
    exactError: 0.24,
    version: 0.04,
    docs: 0.08,
    issue: 0.16,
    release: 0.04,
    domainQuality: 0.15,
    consensus: 0.05,
    source: 0.04
  },
  issue_tracking: {
    coverage: 0.26,
    exactError: 0.12,
    version: 0.04,
    docs: 0.08,
    issue: 0.24,
    release: 0.06,
    domainQuality: 0.15,
    consensus: 0.05,
    source: 0.04
  },
  version_release: {
    coverage: 0.22,
    exactError: 0.04,
    version: 0.18,
    docs: 0.12,
    issue: 0.06,
    release: 0.22,
    domainQuality: 0.11,
    consensus: 0.05,
    source: 0.04
  },
  api_docs: {
    coverage: 0.26,
    exactError: 0.05,
    version: 0.08,
    docs: 0.26,
    issue: 0.04,
    release: 0.06,
    domainQuality: 0.2,
    consensus: 0.05,
    source: 0.08
  }
};

const GENERAL_CONSERVATIVE_SPREAD = 0.18;

function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function wordMatch(text: string, value: string): boolean {
  return new RegExp(`(?:^|[^\\d.])v?${escapeRegExp(value)}(?:[^\\d.]|$)`).test(text);
}

function coverageSignal(
  tokens: readonly string[],
  title: string,
  body: string,
  urlText: string
): number {
  if (tokens.length === 0) return 0;
  let total = 0;
  for (const token of tokens) {
    if (title.includes(token)) total += 1;
    else if (body.includes(token)) total += 0.6;
    else if (urlText.includes(token)) total += 0.35;
  }
  return clamp01(total / tokens.length);
}

function exactErrorSignal(profile: DeveloperQueryProfile, text: string): number {
  if (profile.exactPatterns.length === 0) return 0;
  let best = 0;
  for (const pattern of profile.exactPatterns) {
    if (text.includes(pattern)) return 1;
    const parts = pattern.split(/\s+/).filter((part) => part.length >= 4);
    if (parts.length > 1 && parts.every((part) => text.includes(part))) {
      best = Math.max(best, 0.8);
    } else if (parts[0] && text.includes(parts[0])) {
      best = Math.max(best, 0.5);
    }
  }
  return best;
}

function versionSignal(
  profile: DeveloperQueryProfile,
  text: string,
  title: string,
  path: string,
  official: boolean
): number {
  if (profile.versions.length === 0) return 0;
  let best = 0;
  for (const version of profile.versions) {
    if (wordMatch(title, version)) best = Math.max(best, official ? 1 : 0.95);
    else if (wordMatch(path, version)) best = Math.max(best, official ? 0.98 : 0.9);
    else if (wordMatch(text, version)) best = Math.max(best, official ? 0.92 : 0.8);
    const major = version.split(".")[0];
    if (major && wordMatch(title, major)) best = Math.max(best, official ? 0.82 : 0.75);
    else if (major && wordMatch(text, major)) best = Math.max(best, official ? 0.7 : 0.62);
  }
  if (best === 0 && /\bv?\d+\.\d+(?:\.\d+)?\b/.test(text)) best = 0.25;
  return best;
}

function docsSignal(host: string, path: string, title: string, official: boolean): number {
  const titleDocs =
    /\b(?:documentation|docs|api reference|reference|guide|manual|official|getting started)\b/i.test(
      title
    );
  const pathDocs = /(?:^|\/)(?:docs?|documentation|reference|api|guide|manual|learn)(?:\/|$)/i.test(
    path
  );
  if (official && (titleDocs || pathDocs)) return 1;
  if (official) return 0.88;
  if (pathDocs) return 0.78;
  if (titleDocs) return 0.55;
  return 0;
}

function issueSignal(
  profile: DeveloperQueryProfile,
  host: string,
  path: string,
  title: string,
  text: string,
  exactError: number
): number {
  const githubIssue = /^\/[^/]+\/[^/]+\/(?:issues|discussions)\/(\d+)(?:\/|$)/.exec(path);
  if (host === "github.com" && githubIssue) {
    const number = githubIssue[1] ?? "";
    const exactNumber = number.length > 0 && profile.issueNumbers.includes(number);
    let score = exactNumber ? 1 : exactError >= 0.75 ? 0.94 : 0.74;
    if (profile.versions.some((version) => wordMatch(text, version))) {
      score = Math.min(1, score + 0.04);
    }
    return score;
  }
  if (host === "stackoverflow.com" || host.endsWith(".stackexchange.com")) return 0.95;
  if (
    /\b(?:issue|bug|regression|workaround)\b/i.test(title) &&
    /\b(?:error|exception|fail|crash)\b/i.test(text)
  ) {
    return 0.7;
  }
  return 0;
}

function releaseSignal(
  host: string,
  path: string,
  title: string,
  text: string,
  official: boolean,
  version: number
): number {
  let best = 0;
  if (host === "github.com" && /\/releases(?:\/|$)/i.test(path)) best = 1;
  else if (/(?:^|\/)(?:releases?|changelog|whats-new|what-s-new)(?:\/|$)/i.test(path)) {
    best = 0.95;
  }
  if (
    /\b(?:release notes?|changelog|what'?s new|breaking changes|migration guide)\b/i.test(title)
  ) {
    best = Math.max(best, 0.9);
  }
  if (/\bv?\d+\.\d+(?:\.\d+)?\b/.test(text)) {
    best = Math.max(best, /\b(?:released?|version|upgrade)\b/i.test(text) ? 0.6 : 0);
  }
  if (official && version >= 0.85) best = Math.max(best, 1);
  return best;
}

function consensusSignal(result: SearchResult): number {
  return clamp01((result.providers.length - 1) / 2);
}

function scoreOne(
  query: string,
  profile: DeveloperQueryProfile,
  result: SearchResult,
  sourceQuality: boolean
): RelevanceSignals {
  const title = result.title.toLowerCase();
  const snippet = result.snippet.toLowerCase();
  const content = (result.content ?? "").slice(0, 2_000).toLowerCase();
  const body = `${snippet}\n${content}`;
  const urlText = result.normalizedUrl.toLowerCase();
  const text = `${title}\n${body}\n${urlText}`;
  const host = hostOf(result.url);
  const path = pathOf(result.url);
  const quality = domainQuality(result.url);
  const official = quality >= 0.9;
  const coverage = coverageSignal(profile.tokens, title, body, urlText);
  const exactError =
    profile.wantsIssue || profile.intent === "error_debug" ? exactErrorSignal(profile, text) : 0;
  const version = versionSignal(profile, text, title, path, official);
  const docs = profile.wantsDocs ? docsSignal(host, path, title, official) : 0;
  const issue = profile.wantsIssue ? issueSignal(profile, host, path, title, text, exactError) : 0;
  const release = profile.wantsRelease
    ? releaseSignal(host, path, title, text, official, version)
    : 0;
  const consensus = consensusSignal(result);
  const sourceKind = result.sourceKind ?? classifySource(query, result);
  const source = SOURCE_SIGNAL[sourceKind] ?? 0.5;
  const weights = WEIGHTS[profile.intent];
  const sourceWeight = sourceQuality ? weights.source : 0;
  const score =
    coverage * weights.coverage +
    exactError * weights.exactError +
    version * weights.version +
    docs * weights.docs +
    issue * weights.issue +
    release * weights.release +
    quality * weights.domainQuality +
    consensus * weights.consensus +
    (source - 0.5) * sourceWeight;
  return {
    coverage,
    exactError,
    version,
    docs,
    issue,
    release,
    domainQuality: quality,
    consensus,
    source,
    sourceKind,
    duplicate: 0,
    score: Number(score.toFixed(6))
  };
}

/** Score each result without reordering, exposing the deterministic signal breakdown. */
export function scoreResults(
  query: string,
  results: readonly SearchResult[],
  options: RerankOptions = {}
): ScoredResult[] {
  const profile = parseDeveloperQuery(query);
  const sourceQuality = options.sourceQuality ?? false;
  return results.map((result, originalIndex) => ({
    result,
    signals: scoreOne(query, profile, result, sourceQuality),
    originalIndex
  }));
}

function titleFingerprint(title: string): string {
  return title
    .toLowerCase()
    .replace(/&[a-z]+;|&#\d+;/g, " ")
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
    .trim()
    .slice(0, 160);
}

/** Lowercase path plus significant query identity, keeping versions, locales, and issue numbers distinct. */
function pathIdentity(url: string): string {
  try {
    const parsed = new URL(url);
    const path =
      parsed.pathname
        .toLowerCase()
        .replace(/\/{2,}/g, "/")
        .replace(/\/+$/, "") || "/";
    const query = [...parsed.searchParams.entries()]
      .map(([key, value]) => `${key.toLowerCase()}=${value}`)
      .sort()
      .join("&");
    return query ? `${path}?${query}` : path;
  } catch {
    return url.toLowerCase();
  }
}

function nearDuplicateKey(result: SearchResult): string {
  const host = hostOf(result.url);
  const title = titleFingerprint(result.title);
  if (!host || !title) return "";
  const urlText = (result.normalizedUrl || result.url).toLowerCase();
  if (title === urlText) return "";
  return `${host}|${pathIdentity(result.normalizedUrl || result.url)}|${title}`;
}

function dedupe(scored: readonly ScoredResult[]): ScoredResult[] {
  const ordered = [...scored].sort(
    (a, b) => b.signals.score - a.signals.score || a.originalIndex - b.originalIndex
  );
  const seenUrls = new Set<string>();
  const seenTitles = new Set<string>();
  const kept: ScoredResult[] = [];
  for (const item of ordered) {
    const urlKey = item.result.normalizedUrl || item.result.url;
    const nearKey = nearDuplicateKey(item.result);
    if (seenUrls.has(urlKey) || (nearKey && seenTitles.has(nearKey))) continue;
    seenUrls.add(urlKey);
    if (nearKey) seenTitles.add(nearKey);
    kept.push(item);
  }
  return kept;
}

/** Rerank fused results with deterministic developer-relevance signals and conservative general behavior. */
export function rerank(
  query: string,
  results: readonly SearchResult[],
  options: RerankOptions = {}
): SearchResult[] {
  if (results.length <= 1) return [...results];
  const profile = parseDeveloperQuery(query);
  const sourceQuality = options.sourceQuality ?? false;
  const scored = results.map((result, originalIndex) => ({
    result,
    signals: scoreOne(query, profile, result, sourceQuality),
    originalIndex
  }));
  const unique = dedupe(scored);

  if (profile.intent === "general") {
    const scores = unique.map((item) => item.signals.score);
    const spread = Math.max(...scores) - Math.min(...scores);
    if (spread < GENERAL_CONSERVATIVE_SPREAD) {
      const kept = new Set(unique.map((item) => item.originalIndex));
      return results.filter((_, index) => kept.has(index));
    }
    return unique
      .sort((a, b) => b.signals.score - a.signals.score || a.originalIndex - b.originalIndex)
      .map((item) => item.result);
  }

  const hostCounts = new Map<string, number>();
  for (const [index, item] of unique.entries()) {
    const host = hostOf(item.result.url);
    if (!host) continue;
    const seen = hostCounts.get(host) ?? 0;
    hostCounts.set(host, seen + 1);
    if (seen === 0) continue;
    const strongEvidence =
      item.signals.exactError >= 0.75 ||
      (item.signals.version >= 0.85 && item.signals.domainQuality >= 0.9) ||
      (item.signals.issue >= 0.9 && item.signals.domainQuality >= 0.85);
    if (strongEvidence) continue;
    const penalty = seen === 1 ? 0.86 : 0.7;
    unique[index] = {
      ...item,
      signals: {
        ...item.signals,
        duplicate: clamp01(seen * 0.5),
        score: Number((item.signals.score * penalty).toFixed(6))
      }
    };
  }

  return unique
    .sort((a, b) => b.signals.score - a.signals.score || a.originalIndex - b.originalIndex)
    .map((item) => item.result);
}

/** Decide whether the current evidence is too weak to answer a developer query confidently. */
export function needsMoreEvidence(query: string, results: readonly SearchResult[]): boolean {
  if (results.length === 0) return true;
  const profile = parseDeveloperQuery(query);
  const scored = results.map((result) => scoreOne(query, profile, result, false));
  const topScore = Math.max(...scored.map((signals) => signals.score));
  const topCoverage = Math.max(...scored.map((signals) => signals.coverage));

  if (profile.intent === "general") {
    if (results.length < 2 && topCoverage < 0.5) return true;
    return topCoverage < 0.22;
  }

  if (topScore < 0.42 || topCoverage < 0.24) return true;

  switch (profile.intent) {
    case "error_debug":
      if (
        profile.exactPatterns.length > 0 &&
        !scored.some((signals) => signals.exactError >= 0.75)
      ) {
        return true;
      }
      return !scored.some((signals) => signals.issue >= 0.5 || signals.exactError >= 0.75);
    case "issue_tracking":
      return !scored.some((signals) => signals.issue >= 0.5);
    case "version_release":
      return !scored.some((signals) => signals.release >= 0.6 || signals.version >= 0.85);
    case "api_docs":
      return !scored.some((signals) => signals.docs >= 0.7);
    default:
      return false;
  }
}
