import type { FetchedPage, FetchQualityNote } from "../core/types.js";
import type { TtlCache } from "../router/cache.js";

/** Conditional-request metadata kept beside a cached page (never returned publicly). */
export type PageValidators = { etag?: string; lastModified?: string };

export type PageLoaderResult = FetchedPage & {
  validators?: PageValidators;
  notModified?: boolean;
  noStore?: boolean;
};

export interface PageCacheOptions {
  /** Injectable clock, primarily for deterministic tests. */
  readonly now?: () => number;
  /** How long a stale copy may be served after an outage (default 1h). */
  readonly staleTtlSeconds?: number;
  /** Extra retention past the freshness TTL for revalidation (default 1h). */
  readonly revalidateGraceSeconds?: number;
}

/** Freshness policy in seconds. */
export const PAGE_TTL = {
  docs: 6 * 3_600,
  versionedDocs: 24 * 3_600,
  commit: 7 * 86_400,
  githubIssue: 5 * 60,
  ordinary: 3_600
} as const;

const KIND = "page";
const STALE_TTL = 3_600;
const REVALIDATE_GRACE = 3_600;
const STALE_NOTE = "stale_cache";
const UNCACHEABLE_NOTES = new Set([
  "captcha_challenge",
  "login_required",
  "paywall_detected",
  "javascript_shell",
  "boilerplate_content",
  "fallback_rejected",
  "wall",
  "paywall",
  "empty",
  "extract_empty",
  "blocked"
]);
const TRANSIENT_CODES = new Set(
  "timeout fetch_timeout read_timeout network_error dns_error upstream_unavailable fetch_failed internal_error econnreset".split(
    " "
  )
);
const VERSION_SEGMENT = /^v?\d+(?:\.\d+)+(?:-[\w.]+)?$/i;
const DOCS_HOSTS = ["docs.", "developer.", "developers.", "learn.", "api."];
const DOCS_DOMAINS = [
  "readthedocs.io",
  "readthedocs.org",
  "gitbook.io",
  "docs.rs",
  "docusaurus.io"
];
const DOCS_PATHS = ["/docs", "/documentation", "/reference/", "/api/", "/handbook"];

interface PageEntry {
  readonly cacheEntry: typeof KIND;
  readonly page: FetchedPage;
  readonly validators?: PageValidators;
  /** Wall-clock ms of freshness; the cache entry lives slightly longer. */
  readonly freshUntil: number;
}

type LoadedEnvelope = PageEntry & { notModified?: boolean; noStore?: boolean };

/** Freshness window for a page URL. */
export function pageTtlSeconds(url: string): number {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return PAGE_TTL.ordinary;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const path = parsed.pathname.toLowerCase();
  if (host === "raw.githubusercontent.com")
    return /^\/[^/]+\/[^/]+\/[a-f0-9]{40}\//.test(path) ? PAGE_TTL.commit : PAGE_TTL.ordinary;
  if (host === "github.com" || host === "gist.github.com") {
    if (/^\/[^/]+\/[^/]+\/(?:commit|blob)\/[a-f0-9]{40}(?:\/|$)/.test(path)) return PAGE_TTL.commit;
    if (/^\/[^/]+\/[^/]+\/(?:issues|discussions?|pull)\/\d+/.test(path))
      return PAGE_TTL.githubIssue;
    return PAGE_TTL.ordinary;
  }
  const docs =
    DOCS_HOSTS.some((prefix) => host.startsWith(prefix)) ||
    DOCS_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`)) ||
    DOCS_PATHS.some((prefix) => path.startsWith(prefix)) ||
    path.includes("/docs/");
  if (!docs) return PAGE_TTL.ordinary;
  const versioned =
    /^v\d+\./.test(host) ||
    path.split("/").some((segment) => VERSION_SEGMENT.test(segment) || /^v\d+$/.test(segment));
  return versioned ? PAGE_TTL.versionedDocs : PAGE_TTL.docs;
}

/**
 * Reads a page through the cache with validators-based revalidation. Expired or
 * refreshed entries revalidate on the same URL only, a `304` keeps the cached
 * body, `noStore`/wall/empty pages are never persisted, and a transient outage
 * serves a stale-marked copy for at most one hour. Aborts, policy and busy
 * errors propagate; validators never leak into `value`.
 */
export async function loadPage(
  cache: TtlCache,
  key: string,
  url: string,
  loader: (signal: AbortSignal, validators?: PageValidators) => Promise<PageLoaderResult>,
  signal?: AbortSignal,
  refresh = false,
  options: PageCacheOptions = {}
): Promise<{ value: FetchedPage; cacheHit: boolean }> {
  const now = options.now ?? Date.now;
  const policyTtl = pageTtlSeconds(url);
  const entryTtl = policyTtl + (options.revalidateGraceSeconds ?? REVALIDATE_GRACE);
  const staleTtl = options.staleTtlSeconds ?? STALE_TTL;

  signal?.throwIfAborted();
  const prior = toEntry(cache.get<unknown>(key));
  if (prior && !refresh && now() < prior.freshUntil) {
    return { value: prior.page, cacheHit: true };
  }
  const validators = prior && prior.page.url === url ? prior.validators : undefined;
  const entry = (page: FetchedPage, next: PageValidators | undefined, at: number): PageEntry => ({
    cacheEntry: KIND,
    page,
    ...(next ? { validators: next } : {}),
    freshUntil: at + policyTtl * 1_000
  });

  try {
    // ttl 0 keeps coalescing without persisting; retention is decided below.
    const { value } = await cache.load<LoadedEnvelope>(
      key,
      0,
      async (sharedSignal) => {
        const {
          validators: next,
          notModified,
          noStore,
          ...page
        } = await loader(sharedSignal, validators);
        return {
          cacheEntry: KIND,
          page,
          ...(next ? { validators: next } : {}),
          ...(notModified ? { notModified: true } : {}),
          ...(noStore ? { noStore: true } : {}),
          freshUntil: 0
        };
      },
      signal,
      true
    );
    const at = now();
    if (value.notModified && prior) {
      const kept = entry(
        {
          ...prior.page,
          qualityNotes: (prior.page.qualityNotes ?? []).filter((n) => n.code !== STALE_NOTE)
        },
        value.validators ?? prior.validators,
        at
      );
      if (value.noStore) cache.delete(key);
      else cache.set(key, kept, entryTtl, at);
      return { value: kept.page, cacheHit: true };
    }
    if (value.noStore || isUncacheable(value.page)) {
      cache.delete(key);
      return { value: value.page, cacheHit: false };
    }
    const stored = entry(value.page, value.validators, at);
    cache.set(key, stored, entryTtl, at);
    return { value: stored.page, cacheHit: false };
  } catch (cause) {
    const at = now();
    // An authoritative denial/removal supersedes any still-fresh cached copy.
    if (
      cause &&
      typeof cause === "object" &&
      "httpStatus" in cause &&
      [401, 403, 404, 410, 451].some((status) => status === cause.httpStatus)
    )
      cache.delete(key);
    const stale =
      prior && !refresh && !signal?.aborted && prior.page.url === url && isTransientFailure(cause)
        ? {
            cacheEntry: KIND,
            page: withStaleNote(prior.page, at),
            ...(prior.validators ? { validators: prior.validators } : {}),
            freshUntil: at + staleTtl * 1_000
          }
        : undefined;
    if (!stale) throw cause;
    cache.set(key, stale, staleTtl, at);
    return { value: stale.page, cacheHit: true };
  }
}

/** Accepts both wrapped entries and legacy directly-seeded `FetchedPage` values. */
function toEntry(raw: unknown): PageEntry | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Partial<PageEntry> & Partial<FetchedPage>;
  const wrapped = record.cacheEntry === KIND;
  const page = wrapped ? record.page : (raw as FetchedPage);
  if (!page || typeof page.url !== "string" || typeof page.content !== "string") return undefined;
  if (typeof page.fetchedAt !== "string" || typeof page.kind !== "string") return undefined;
  const freshUntil = wrapped ? Number(record.freshUntil) : Number.POSITIVE_INFINITY;
  return {
    cacheEntry: KIND,
    page,
    ...(record.validators ? { validators: record.validators } : {}),
    freshUntil: Number.isFinite(freshUntil) ? freshUntil : Number.POSITIVE_INFINITY
  };
}

function isUncacheable(page: FetchedPage): boolean {
  return (
    page.content.trim().length === 0 ||
    (page.qualityNotes ?? []).some((note) => UNCACHEABLE_NOTES.has(note.code))
  );
}

const staleAge = (page: FetchedPage, at: number): string => {
  const fetchedAtMs = Date.parse(page.fetchedAt);
  if (!Number.isFinite(fetchedAtMs)) return "cached";
  return `${Math.max(0, Math.round((at - fetchedAtMs) / 1_000))}s old`;
};

function withStaleNote(page: FetchedPage, at: number): FetchedPage {
  const note: FetchQualityNote = {
    code: STALE_NOTE,
    message: `Served ${staleAge(page, at)} copy after upstream failure.`
  };
  const kept = (page.qualityNotes ?? []).filter((existing) => existing.code !== STALE_NOTE);
  return { ...page, qualityNotes: [...kept, note] };
}

function isTransientFailure(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const error = cause as { name?: string; code?: unknown; httpStatus?: number };
  if (error.name === "AbortError" || error.name === "BusyError") return false;
  if (error.code === "http_error") return (error.httpStatus ?? 0) >= 500;
  if (typeof error.code === "string") {
    const code = error.code.toLowerCase();
    return code !== "busy" && TRANSIENT_CODES.has(code);
  }
  if (typeof error.httpStatus === "number") return error.httpStatus >= 500;
  return false;
}
