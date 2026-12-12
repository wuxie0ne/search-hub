import type { FetchedPage, FetchQualityNote } from "../core/types.js";
import { FetchError } from "./fetch-diagnostics.js";
import { requestPublicHttp, validatePublicUrl } from "./ssrf.js";

const INDEX_TIMEOUT_MS = 4_000;
const MAX_INDEX_BYTES = 512 * 1024;
const MAX_ENTRIES = 500;
const MAX_LINKS = 40;
const INDEX_ACCEPT = "text/plain,text/markdown,application/xml,text/xml;q=0.9,*/*;q=0.5";

interface Candidate {
  readonly url: string;
  readonly title: string;
  readonly source: "llms" | "sitemap";
}
interface IndexResult {
  readonly url: string;
  readonly body: string | null;
  readonly error: string | null;
}

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, "");
}
function resolveSameHostLink(raw: string, base: URL): URL | null {
  let url: URL;
  try {
    url = new URL(raw.trim(), base);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (normalizeHost(url.hostname) !== normalizeHost(base.hostname)) return null;
  try {
    validatePublicUrl(url);
  } catch {
    return null;
  }
  url.hash = "";
  return url;
}

function titleFromUrl(url: URL): string {
  const tail = url.pathname.split("/").filter(Boolean).pop() ?? url.hostname;
  let decoded = tail;
  try {
    decoded = decodeURIComponent(tail);
  } catch {
    /* keep encoded segment */
  }
  const cleaned = decoded
    .replace(/\.(?:mdx?|markdown|html?|txt|xml)$/i, "")
    .replace(/[-_]+/g, " ")
    .trim();
  return cleaned || url.hostname;
}
function normalizeTitle(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().replace(/\]/g, "\\]");
}
function parseLlmsTxt(text: string, indexUrl: URL): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Set<string>();
  const push = (raw: string, title: string) => {
    if (out.length >= MAX_ENTRIES) return;
    const link = resolveSameHostLink(raw, indexUrl);
    if (!link || seen.has(link.toString())) return;
    seen.add(link.toString());
    out.push({
      url: link.toString(),
      title: normalizeTitle(title) || titleFromUrl(link),
      source: "llms"
    });
  };
  for (const line of text.split(/\r?\n/)) {
    if (out.length >= MAX_ENTRIES) break;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const md = /^(?:[-*+]\s*)?\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/.exec(trimmed);
    if (md?.[2]) {
      push(md[2], md[1] || "");
      continue;
    }
    const bare = /^(?:[-*+]\s*)?(https?:\/\/\S+)\s*$/.exec(trimmed);
    if (bare?.[1]) push(bare[1], "");
  }
  if (/\bllms-full\.txt\b/i.test(text)) push("llms-full.txt", "llms-full.txt (complete index)");
  return out;
}

function parseSitemap(xml: string, indexUrl: URL): Candidate[] {
  if (/<sitemapindex\b/i.test(xml)) return [];
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const match of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
    if (out.length >= MAX_ENTRIES) break;
    const raw = (match[1] ?? "").replace(/&amp;/g, "&").trim();
    const link = resolveSameHostLink(raw, indexUrl);
    if (!link || seen.has(link.toString())) continue;
    seen.add(link.toString());
    out.push({ url: link.toString(), title: titleFromUrl(link), source: "sitemap" });
  }
  return out;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length > 1 || /^\d$/.test(t));
}
function extractVersions(text: string): string[] {
  const matches = text.toLowerCase().matchAll(/\bv?(\d+(?:\.\d+)+)\b/g);
  return Array.from(matches, (m) => m[1] ?? "").filter(Boolean);
}

function isMarkdownCounterpart(url: string): boolean {
  const { pathname } = new URL(url);
  return /\.(?:mdx?|markdown|txt)$/i.test(pathname) || /\/llms-full\.txt$/i.test(pathname);
}

function scoreCandidate(candidate: Candidate, tokens: string[], versions: string[]): number {
  const titleTokens = new Set(tokenize(candidate.title));
  const haystack = new Set(tokenize(`${candidate.title} ${candidate.url}`));
  const lowerUrl = candidate.url.toLowerCase();
  const lowerTitle = candidate.title.toLowerCase();
  let score = 0;
  for (const token of tokens) {
    if (titleTokens.has(token)) score += 3;
    else if (haystack.has(token)) score += 1.2;
  }
  for (const version of versions) {
    if (lowerUrl.includes(version) || lowerTitle.includes(version)) score += 2;
  }
  if (isMarkdownCounterpart(candidate.url)) score += 1.5;
  if (candidate.source === "llms") score += 0.5;
  const depth = new URL(candidate.url).pathname.split("/").filter(Boolean).length;
  return score - Math.min(depth, 6) * 0.2;
}

async function fetchIndex(
  base: URL,
  path: string,
  signal: AbortSignal,
  fetcher: typeof requestPublicHttp
): Promise<IndexResult> {
  const target = new URL(path, base).toString();
  try {
    validatePublicUrl(target);
    const res = await fetcher({
      url: target,
      headers: { Accept: INDEX_ACCEPT },
      timeoutMs: INDEX_TIMEOUT_MS,
      maxBytes: MAX_INDEX_BYTES,
      signal
    });
    if (res.url && normalizeHost(new URL(res.url).hostname) !== normalizeHost(base.hostname))
      return { url: target, body: null, error: "offsite_redirect" };
    if (res.status < 200 || res.status >= 300) {
      return { url: target, body: null, error: `HTTP ${res.status}` };
    }
    return { url: res.url || target, body: res.body.toString("utf8"), error: null };
  } catch (error) {
    const reason = error instanceof FetchError ? error.code : "fetch_failed";
    return { url: target, body: null, error: reason };
  }
}

/**
 * Bounded, same-host discovery: reads `/llms.txt` and `/sitemap.xml`, ranks the
 * advertised links against the query, and returns a capped Markdown link list.
 * Never crawls or follows discovered links.
 */
export async function discover(
  url: string,
  query: string,
  signal: AbortSignal,
  fetcher: typeof requestPublicHttp
): Promise<FetchedPage> {
  signal.throwIfAborted();
  const base = new URL(validatePublicUrl(url).origin + "/");
  const llms = await fetchIndex(base, "/llms.txt", signal, fetcher);
  signal.throwIfAborted();
  const sitemap = await fetchIndex(base, "/sitemap.xml", signal, fetcher);
  signal.throwIfAborted();

  const notes: FetchQualityNote[] = [];
  for (const [name, result] of [
    ["llms.txt", llms],
    ["sitemap.xml", sitemap]
  ] as const) {
    if (result.error) {
      notes.push({
        code: "discovery_source_unavailable",
        message: `${name} could not be read (${result.error}).`
      });
    }
  }
  const candidates = [
    ...(llms.body ? parseLlmsTxt(llms.body, new URL(llms.url)) : []),
    ...(sitemap.body ? parseSitemap(sitemap.body, new URL(sitemap.url)) : [])
  ];
  if (sitemap.body && /<sitemapindex\b/i.test(sitemap.body)) {
    notes.push({
      code: "discovery_sitemap_index",
      message: "The sitemap is an index of child sitemaps; child sitemaps were not crawled."
    });
  }

  const tokens = Array.from(new Set(tokenize(query)));
  const versions = extractVersions(query);
  const byUrl = new Map<string, { candidate: Candidate; score: number }>();
  for (const candidate of candidates) {
    const score = scoreCandidate(candidate, tokens, versions);
    const existing = byUrl.get(candidate.url);
    if (!existing || score > existing.score) byUrl.set(candidate.url, { candidate, score });
  }
  const ranked = [...byUrl.values()]
    .sort((a, b) => b.score - a.score || a.candidate.url.length - b.candidate.url.length)
    .slice(0, MAX_LINKS)
    .map((entry) => entry.candidate);

  const host = normalizeHost(base.hostname);
  const lines = [`# Discovery index for ${host}`];
  if (query.trim()) lines.push("", `Query: ${query.trim()}`);
  lines.push("");
  if (ranked.length === 0) {
    lines.push("_No llms.txt or sitemap.xml entries matched this site._");
  } else {
    lines.push(...ranked.map((candidate) => `- [${candidate.title}](${candidate.url})`));
    if (candidates.length > ranked.length) {
      lines.push("", `_Showing ${ranked.length} of ${candidates.length} discovered links._`);
    }
  }

  return {
    url: base.toString(),
    title: `Discovery: ${host}`,
    kind: "markdown",
    contentType: "text/markdown",
    content: lines.join("\n"),
    fetchedAt: new Date().toISOString(),
    ...(notes.length ? { qualityNotes: notes } : {})
  };
}
