/**
 * Version-, locale-, and path-aware scoring helpers for same-host documentation
 * discovery. Pure functions only: no I/O, no network, no crawling, no state.
 */
export interface VersionToken {
  readonly raw: string;
  readonly segments: readonly number[];
}

const MAX_VERSION_TOKENS = 24;
const YEAR_MIN = 1990;
const YEAR_MAX = 2099;

const VERSION_RE = /(?:^|[^a-z0-9._])(?:version|ver|v)?\s?(\d+(?:\.\d+){0,3})(?![0-9])/gi;

const DOC_SECTION_RE =
  /^(?:docs?|documentation|reference|reference-?api|api|apis|guide|guides|manual|handbook|learn|tutorials?|concepts?|usage|configuration|config|cli|sdk|sdk-?reference)$/i;
const NOISE_SECTION_RE =
  /^(?:blog|news|pricing|plans|careers?|jobs?|login|sign-?in|sign-?up|register|account|cart|store|shop|legal|privacy|terms|cookies?|contact|about|events|partners|press|sponsors?)$/i;

/** Locale aliases, restricted to unambiguous path/TLD segments. */
const LOCALE_ALIASES: Readonly<Record<string, string>> = {
  zh: "zh",
  "zh-cn": "zh",
  "zh-tw": "zh",
  "zh-hans": "zh",
  "zh-hant": "zh",
  cn: "zh",
  tw: "zh",
  hk: "zh",
  chinese: "zh",
  ja: "ja",
  jp: "ja",
  jpn: "ja",
  japanese: "ja",
  ko: "ko",
  kr: "ko",
  kor: "ko",
  korean: "ko",
  en: "en",
  "en-us": "en",
  "en-gb": "en",
  english: "en",
  de: "de",
  fr: "fr",
  es: "es",
  pt: "pt",
  "pt-br": "pt",
  ru: "ru",
  nl: "nl",
  pl: "pl",
  tr: "tr",
  vi: "vi",
  th: "th",
  ar: "ar",
  sv: "sv",
  da: "da",
  fi: "fi",
  cs: "cs",
  uk: "uk",
  hi: "hi"
};

const KANA_RE = /[\u3040-\u30ff]/;
const HANGUL_RE = /[\uac00-\ud7af]/;
const HAN_RE = /[\u4e00-\u9fff]/;

/** Split a dotted version string into numeric segments (`3.1` -> `[3, 1]`). */
export function parseVersionSegments(raw: string): number[] {
  const out: number[] = [];
  for (const part of raw.toLowerCase().replace(/^v/, "").split(".").slice(0, 4)) {
    if (!/^\d{1,6}$/.test(part)) break;
    out.push(Number(part));
  }
  return out;
}

/** Extract boundary-aware version tokens, ignoring years such as `2024`. */
export function extractVersionTokens(text: string): VersionToken[] {
  const out: VersionToken[] = [];
  for (const match of text.matchAll(VERSION_RE)) {
    const segments = parseVersionSegments(match[1] ?? "");
    if (!segments.length) continue;
    if (segments.length === 1 && (segments[0] ?? 0) >= YEAR_MIN && (segments[0] ?? 0) <= YEAR_MAX)
      continue;
    out.push({ raw: segments.join("."), segments });
    if (out.length >= MAX_VERSION_TOKENS) break;
  }
  return out;
}

function relation(query: readonly number[], found: readonly number[]): number {
  if (query.length === found.length && query.every((value, i) => value === found[i])) return 3.2;
  const shared = Math.min(query.length, found.length);
  if (query.slice(0, shared).every((value, i) => value === found[i])) {
    // Document path is more specific (query `3.1` vs doc `3.1.4`) or less specific.
    return found.length > query.length ? 2.4 : 1.8;
  }
  if (query[0] === found[0]) return 0.5;
  return -1.6;
}

/**
 * Segment-wise version affinity so `1` never matches `10` and `3.1` never
 * matches `3.10`, while major-only queries (`19`) still match `19.2.0`.
 */
export function scoreVersionAffinity(queryVersions: readonly string[], haystack: string): number {
  const wanted = queryVersions.map(parseVersionSegments).filter((segments) => segments.length > 0);
  if (!wanted.length) return 0;
  const found = extractVersionTokens(haystack);
  if (!found.length) return 0;
  let total = 0;
  for (const query of wanted) {
    let best = Number.NEGATIVE_INFINITY;
    for (const token of found) best = Math.max(best, relation(query, token.segments));
    total += best;
  }
  return Math.max(-3, Math.min(5, total));
}

/** Detect the dominant locale of a query string (kana/hangul before Han). */
export function detectQueryLocale(query: string): string | null {
  if (KANA_RE.test(query)) return "ja";
  if (HANGUL_RE.test(query)) return "ko";
  if (HAN_RE.test(query)) return "zh";
  return null;
}

/** Tolerantly percent-decode a single URL segment (double-encoded links exist). */
export function decodeUrlSegment(raw: string): string {
  let value = raw;
  for (let i = 0; i < 2; i++) {
    try {
      const next = decodeURIComponent(value);
      if (next === value) break;
      value = next;
    } catch {
      break;
    }
  }
  return value;
}

/** Decoded, non-empty path segments of a URL. */
export function decodeUrlPath(url: URL): string[] {
  return url.pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => decodeUrlSegment(segment));
}

/** Lowercased decoded search text (title + path words + host) for a candidate. */
export function urlSearchText(url: URL, title = ""): string {
  const words = decodeUrlPath(url).map((segment) =>
    segment.replace(/\.(?:mdx?|markdown|html?|txt|xml)$/i, "").replace(/[-_+]+/g, " ")
  );
  return `${title} ${words.join(" ")} ${url.hostname}`.toLowerCase();
}

/** Explicit locale codes advertised by a URL path or ccTLD. */
export function urlLocaleCodes(url: URL): string[] {
  const codes = new Set<string>();
  for (const segment of decodeUrlPath(url)) {
    const code = LOCALE_ALIASES[segment.toLowerCase()];
    if (code) codes.add(code);
  }
  const tld = url.hostname.toLowerCase().split(".").pop() ?? "";
  const tldCode = LOCALE_ALIASES[tld];
  if (tldCode && tldCode !== "en") codes.add(tldCode);
  return [...codes];
}

/** Reward locale-matching docs paths; mildly demote explicit foreign locales. */
export function scoreLocaleAffinity(queryLocale: string | null, url: URL): number {
  const codes = urlLocaleCodes(url);
  if (!codes.length) return 0;
  if (queryLocale) {
    if (codes.includes(queryLocale)) return 2.2;
    if (codes.length === 1 && codes[0] === "en") return -0.6;
    return -1;
  }
  if (codes.length === 1 && codes[0] === "en") return 0.4;
  return -1.2;
}

/**
 * Score decoded path segments: exact leaf/section matches beat substring hits,
 * documentation sections are preferred, marketing and account pages demoted.
 */
export function scorePathSections(tokens: ReadonlySet<string>, url: URL): number {
  const segments = decodeUrlPath(url).map((segment) => segment.toLowerCase());
  if (!segments.length) return 0;
  const leaf = segments[segments.length - 1] ?? "";
  const joined = segments.join(" ");
  let score = 0;
  for (const token of tokens) {
    if (token.length < 2) continue;
    if (leaf === token) score += 1.6;
    else if (leaf.includes(token)) score += 1.2;
    else if (joined.includes(token)) score += 0.7;
  }
  score = Math.min(score, 4.5);
  if (segments.some((segment) => DOC_SECTION_RE.test(segment))) score += 0.7;
  const first = segments[0] ?? "";
  // Prefer documentation trees mounted at the site root; demote marketing roots.
  if (DOC_SECTION_RE.test(first)) score += 1.4;
  else if (NOISE_SECTION_RE.test(first)) score -= 2.6;
  const noise = segments.filter((segment) => NOISE_SECTION_RE.test(segment)).length;
  if (noise) score -= Math.min(noise, 2) * 1.6;
  return score;
}
