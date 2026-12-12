export type FetchKind = "html" | "text" | "markdown" | "json" | "pdf" | "binary";

export interface FetchQualityNote {
  code: string;
  message: string;
  htmlBytes?: number;
  extractedChars?: number;
  retryAfterSec?: number;
}

export interface FetchHeading {
  level: number;
  text: string;
  offset: number;
}

export interface FetchMatch {
  offset: number;
  content: string;
  heading?: string;
}

export interface FetchResponse {
  url: string;
  title?: string;
  publishedAt?: string;
  content: string;
  contentType?: string;
  kind: FetchKind;
  pagesRead?: number[];
  pageCount?: number;
  qualityNotes?: FetchQualityNote[];
  fetchedAt: string;
  offset: number;
  totalLength: number;
  truncated: boolean;
  nextOffset: number | null;
  cacheHit: boolean;
  headings?: FetchHeading[];
  headingsTruncated?: boolean;
  matches?: FetchMatch[];
  latencyMs?: number;
}

/** Single-select structural extraction mode for `fetch_url`. */
export const FETCH_EXTRACTS = ["tables", "codeBlocks", "links"] as const;
export type FetchExtract = (typeof FETCH_EXTRACTS)[number];
export type FetchExtractChoice = FetchExtract | "";

const EXTRACT_LABELS: Record<FetchExtract, string> = {
  tables: "表格",
  codeBlocks: "代码块",
  links: "链接"
};

export function isFetchExtract(value: unknown): value is FetchExtract {
  return typeof value === "string" && (FETCH_EXTRACTS as readonly string[]).includes(value);
}

export function extractLabel(value: string): string {
  return isFetchExtract(value) ? EXTRACT_LABELS[value] : value;
}

export const MAX_DISCOVERY_QUERY = 300;

/** Trim and bound the optional documentation-discovery query (dropped when discovery is off). */
export function normalizeDiscoveryQuery(input: string): string {
  return input.trim().slice(0, MAX_DISCOVERY_QUERY);
}

export const MAX_TOPIC = 300;

/**
 * Trim and bound the optional query hint used to focus excerpts.
 * Unlike `find` (literal matches) it narrows which passages are surfaced,
 * and unlike `discoveryQuery` it never switches the request into link discovery.
 */
export function normalizeTopic(input: string): string {
  return input.trim().slice(0, MAX_TOPIC);
}

export interface FetchRequestPayload {
  url: string;
  maxCharacters: number;
  headingsOnly: boolean;
  offset?: number;
  pages?: string;
  find?: string;
  refresh?: boolean;
  section?: string;
  extract?: FetchExtract;
  discover?: boolean;
  discoveryQuery?: string;
  query?: string;
}

export interface FetchForm {
  url: string;
  maxCharacters: number;
  pages: string;
  offset: number;
  headingsOnly: boolean;
  find: string;
  refresh: boolean;
  section: string;
  extract: FetchExtractChoice;
  discover: boolean;
  discoveryQuery: string;
  query: string;
}

export const MIN_PAGE_SIZE = 200;
export const MAX_PAGE_SIZE = 100_000;
export const DEFAULT_PAGE_SIZE = 12_000;

export function createFetchForm(overrides: Partial<FetchForm> = {}): FetchForm {
  return {
    url: "",
    maxCharacters: DEFAULT_PAGE_SIZE,
    pages: "",
    offset: 0,
    headingsOnly: false,
    find: "",
    refresh: false,
    section: "",
    extract: "",
    discover: false,
    discoveryQuery: "",
    query: "",
    ...overrides
  };
}

export function clampPageSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_PAGE_SIZE;
  return Math.min(MAX_PAGE_SIZE, Math.max(MIN_PAGE_SIZE, Math.round(value)));
}

const PAGE_RANGE_RE = /^(\d{1,6})(?:\s*-\s*(\d{1,6}))?$/;

export interface PageRange {
  start: number;
  end: number;
}

export function parsePagesInput(input: string): PageRange | null {
  const match = PAGE_RANGE_RE.exec(input.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : Number(match[2]);
  if (start < 1 || end < start || end - start >= 20 || end > 99999) return null;
  return { start, end };
}

export function normalizePagesInput(input: string): string | null {
  const range = parsePagesInput(input);
  if (!range) return null;
  return range.start === range.end ? `${range.start}` : `${range.start}-${range.end}`;
}

export function buildFetchPayload(form: FetchForm): FetchRequestPayload {
  const pages = normalizePagesInput(form.pages);
  const payload: FetchRequestPayload = {
    url: form.url.trim(),
    maxCharacters: clampPageSize(form.maxCharacters),
    headingsOnly: form.headingsOnly
  };
  if (pages) payload.pages = pages;
  payload.offset = Math.max(0, Math.floor(Number.isFinite(form.offset) ? form.offset : 0));
  const find = form.find.trim();
  if (find) payload.find = find;
  if (form.refresh) payload.refresh = true;
  const section = form.section.trim();
  if (section) payload.section = section;
  if (isFetchExtract(form.extract)) payload.extract = form.extract;
  if (form.discover) {
    payload.discover = true;
    const discoveryQuery = normalizeDiscoveryQuery(form.discoveryQuery);
    if (discoveryQuery) payload.discoveryQuery = discoveryQuery;
  }
  const query = normalizeTopic(form.query);
  if (query) payload.query = query;
  return payload;
}

function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff)
  );
}

/** Rough token estimate: CJK/emoji count as 1 token, everything else as 4 chars per token. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let wide = 0;
  let narrow = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (isWideCodePoint(code)) wide += 1;
    else narrow += 1;
  }
  return Math.max(1, Math.ceil(wide + narrow / 4));
}

/** Strip control characters (keeping newlines and tabs) before rendering untrusted text. */
export function sanitizePreviewText(content: string): string {
  return content.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

export function formatCount(value: number): string {
  const rounded = Math.max(0, Math.round(Number.isFinite(value) ? value : 0));
  return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

const KIND_LABELS: Record<FetchKind, string> = {
  html: "HTML",
  text: "纯文本",
  markdown: "Markdown",
  json: "JSON",
  pdf: "PDF",
  binary: "二进制"
};

export function kindLabel(kind: string): string {
  return KIND_LABELS[kind as FetchKind] || kind;
}

export function qualityNoteTone(code: string): "warn" | "info" {
  return code === "thin_extraction" ||
    code === "response_too_large" ||
    code === "timeout" ||
    code === "http_error" ||
    code === "dns_error" ||
    code === "tls_error"
    ? "warn"
    : "info";
}

export interface FetchSummary {
  pageIndex: number;
  pageCount: number;
  windowStart: number;
  windowEnd: number;
  totalLength: number;
  expectedTokens: number;
  hasPrevious: boolean;
  hasNext: boolean;
  truncated: boolean;
}

export function summarizeFetch(result: FetchResponse, pageSize: number): FetchSummary {
  const size = clampPageSize(pageSize);
  const totalLength = Math.max(0, result.totalLength);
  const windowStart = Math.min(Math.max(0, result.offset), totalLength);
  const windowEnd = Math.min(totalLength, windowStart + result.content.length);
  const pageCount = Math.max(1, Math.ceil(totalLength / size));
  return {
    pageIndex: Math.min(pageCount - 1, Math.floor(windowStart / size)),
    pageCount,
    windowStart,
    windowEnd,
    totalLength,
    expectedTokens: estimateTokens(result.content),
    hasPrevious: windowStart > 0,
    hasNext: result.nextOffset !== null,
    truncated: result.truncated
  };
}
