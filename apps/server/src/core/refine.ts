import { tokenizeQuery } from "./case-extractor.js";
import { parseDeveloperQuery, type DeveloperQueryProfile } from "./developer-query.js";
import { parseInlineQueryOperators } from "./normalizer.js";
import { needsMoreEvidence, scoreResults } from "./relevance.js";
import type { AttemptRecord, SearchRequest, SearchResult } from "./types.js";

/** Hard wall-clock budget for all compensation calls made after the first fusion. */
export const REFINEMENT_DEADLINE_MS = 1_800;
/** Maximum number of complementary queries *and* extra route calls (incl. boolean relaxation). */
export const MAX_REFINEMENT_QUERIES = 2;

export interface RefinementPlan {
  readonly needed: boolean;
  readonly queries: readonly string[];
}

function normalizeQuery(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Mark an attempt record as produced by smart-search compensation. */
export function markRefinement(attempt: AttemptRecord): AttemptRecord {
  return { ...attempt, refinement: true } as AttemptRecord;
}

/** Keep the caller's original `site:` / `-site:` / `-term` operators on every derived query. */
function operatorSuffix(query: string, negativeTerms: readonly string[]): string {
  const tokens = query.trim().split(/\s+/);
  const sites = tokens.filter((token) => /^-?site:\S+$/i.test(token));
  const negatives = [
    ...tokens.filter((token) => /^-[a-z][a-z0-9._-]*$/i.test(token)),
    ...negativeTerms.map((term) => `-${term}`)
  ];
  return [...new Set([...sites, ...negatives])].join(" ");
}

function joinParts(parts: readonly string[], suffix: string): string {
  return [...parts, suffix]
    .filter((part) => part.length > 0)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Exact-evidence angle: quoted error phrases/codes plus the requested version. */
function exactQuery(
  profile: DeveloperQueryProfile,
  cleaned: string,
  suffix: string
): string | undefined {
  if (profile.exactPatterns.length === 0 && profile.versions.length === 0) return undefined;
  const exact = profile.exactPatterns
    .slice(0, 2)
    .map((pattern) => (/\s/.test(pattern) ? `"${pattern}"` : pattern));
  const versions = profile.versions.slice(0, 2);
  const terms = [...tokenizeQuery(cleaned)]
    .filter((token) => !exact.some((pattern) => pattern.includes(token)))
    .filter((token) => !versions.includes(token) && !versions.includes(token.replace(/^v/i, "")))
    .slice(0, 4);
  return joinParts([...exact, ...versions, ...terms], suffix);
}

/** Intent angle: ask for the artifact the original query is missing (docs, issue, release, fix). */
function angleQuery(profile: DeveloperQueryProfile, cleaned: string, suffix: string): string {
  const hint =
    profile.intent === "error_debug"
      ? "solution workaround fix"
      : profile.intent === "issue_tracking"
        ? "issue workaround discussion"
        : profile.intent === "version_release"
          ? "changelog release notes breaking changes"
          : profile.wantsDocs
            ? "official documentation api reference"
            : "guide reference";
  return joinParts([cleaned, hint], suffix);
}

/**
 * Deterministic, complementary follow-up queries for developer lookups whose first
 * fusion lacks exact evidence. Pure: identical input always yields identical output.
 */
export function buildRefinementQueries(input: SearchRequest): string[] {
  const operators = parseInlineQueryOperators(input.query);
  const profile = parseDeveloperQuery(input.query);
  const cleaned = operators.cleanedQuery.replace(/(^|\s)-[a-z][a-z0-9._-]*(?=\s|$)/gi, " ").trim();
  const suffix = operatorSuffix(input.query, operators.negativeTerms);
  const candidates = [
    exactQuery(profile, cleaned, suffix),
    angleQuery(profile, cleaned, suffix)
  ].filter((query): query is string => Boolean(query && query.trim().length > 0));

  const seen = new Set([normalizeQuery(input.query)]);
  const queries: string[] = [];
  for (const candidate of candidates) {
    const key = normalizeQuery(candidate);
    if (!key || candidate.length > 2000 || seen.has(key)) continue;
    seen.add(key);
    queries.push(candidate);
    if (queries.length >= MAX_REFINEMENT_QUERIES) break;
  }
  return queries;
}

/**
 * True only for developer lookups (errors, versions, docs/issues/releases) whose fused
 * evidence is missing the exact signal the user asked for. Ordinary generic web
 * searches never trigger compensation.
 */
export function shouldRefine(input: SearchRequest, results: readonly SearchResult[]): boolean {
  const profile = parseDeveloperQuery(input.query);
  const developerLookup =
    profile.intent !== "general" || profile.versions.length > 0 || profile.wantsDocs;
  if (!developerLookup) return false;
  if (results.length === 0) return true;
  // A generic error keyword alone gives no precise evidence target.
  if (
    profile.intent === "error_debug" &&
    !profile.exactPatterns.length &&
    !profile.versions.length &&
    !profile.wantsDocs &&
    !profile.issueNumbers.length
  )
    return false;

  const scored = scoreResults(input.query, results).map((entry) => entry.signals);
  const hasExactError = scored.some((signals) => signals.exactError >= 0.75);
  if (profile.exactPatterns.length > 0 && !hasExactError) return true;
  if (profile.versions.length > 0 && !scored.some((signals) => signals.version >= 0.85)) {
    return true;
  }
  if (profile.wantsDocs && !scored.some((signals) => signals.docs >= 0.7)) return true;
  if (profile.intent === "issue_tracking" && !scored.some((signals) => signals.issue >= 0.5)) {
    return true;
  }
  if (
    profile.intent === "error_debug" &&
    !hasExactError &&
    !scored.some((signals) => signals.issue >= 0.5)
  ) {
    return true;
  }
  if (profile.wantsRelease && !scored.some((signals) => signals.release >= 0.6)) return true;
  return needsMoreEvidence(input.query, results);
}

/** Combined decision for callers that want both the flag and the derived queries. */
export function planRefinements(
  input: SearchRequest,
  results: readonly SearchResult[]
): RefinementPlan {
  if (!shouldRefine(input, results)) return { needed: false, queries: [] };
  return { needed: true, queries: buildRefinementQueries(input) };
}
