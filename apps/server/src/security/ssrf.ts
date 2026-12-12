import type { PageLoaderResult, PageValidators } from "../app/page-cache.js";
import { fetchGithubRepository } from "./github-repository.js";
import { lookup as dnsLookup } from "node:dns/promises";
import { addAbortListener } from "node:events";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { Readability } from "@mozilla/readability";
import { load } from "cheerio";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import type { FetchedPage, FetchQualityNote } from "../core/types.js";
import {
  assessHtmlExtraction,
  FetchError,
  looksLikeMarkdownSource,
  readMediaType,
  sniffPayload,
  unsupportedPayload,
  upstreamFetchError
} from "./fetch-diagnostics.js";
import { improveExtraction, type ExtractionServices } from "./extraction-backend.js";
import { assessHtmlQuality, assessMarkdownQuality, isBlockingQualityNote } from "./page-quality.js";
import { extractPdf } from "./pdf.js";
import { fetchGithubDiscussion } from "./github-discussion.js";

export { FetchError, type FetchErrorCode } from "./fetch-diagnostics.js";

const MAX_REDIRECTS = 5;
const ALLOWED_PORTS = new Set(["", "80", "443"]);
const BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "instance-data",
  "instance-data.ec2.internal"
]);

function ipv4ToBigInt(address: string): bigint | null {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return null;
  }
  return parts.reduce((acc, p) => (acc << 8n) | BigInt(p), 0n);
}

function ipv6ToBigInt(address: string): bigint | null {
  const normalized = (address.split("%")[0] ?? address).toLowerCase();
  if (normalized.includes(".")) {
    const idx = normalized.lastIndexOf(":");
    const v4 = ipv4ToBigInt(normalized.slice(idx + 1));
    if (v4 === null || idx < 0) return null;
    const expanded = `${normalized.slice(0, idx)}:${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
    return ipv6ToBigInt(expanded);
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g, 16)), 0n);
}

export function isBlockedIpAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const val = ipv4ToBigInt(address);
    if (val === null) return true;
    const blocked: readonly [number, bigint][] = [
      [8, 0x7f000000n], // 127.0.0.0/8
      [8, 0x0a000000n], // 10.0.0.0/8
      [10, 0x64400000n], // 100.64.0.0/10
      [12, 0xac100000n], // 172.16.0.0/12
      [16, 0xc0a80000n], // 192.168.0.0/16
      [16, 0xa9fe0000n], // 169.254.0.0/16
      [4, 0xe0000000n], // 224.0.0.0/4
      [4, 0xf0000000n], // 240.0.0.0/4
      [8, 0x00000000n] // 0.0.0.0/8
    ];
    return blocked.some(
      ([prefix, net]) => val >> BigInt(32 - prefix) === net >> BigInt(32 - prefix)
    );
  }
  if (version === 6) {
    const val = ipv6ToBigInt(address);
    if (val === null) return true;
    const blocked: readonly [number, bigint][] = [
      [128, 0n], // ::
      [128, 1n], // ::1
      [7, 0xfc00n << 112n], // fc00::/7
      [10, 0xfe80n << 112n], // fe80::/10
      [8, 0xff00n << 112n] // ff00::/8
    ];
    if (
      blocked.some(([prefix, net]) => val >> BigInt(128 - prefix) === net >> BigInt(128 - prefix))
    ) {
      return true;
    }
    const v4MappedPrefix = 0xffffn << 32n;
    if (val >> 32n === 0xffffn || (val & ~0xffffffffn) === v4MappedPrefix) {
      const v4 = `${(val >> 24n) & 0xffn}.${(val >> 16n) & 0xffn}.${(val >> 8n) & 0xffn}.${val & 0xffn}`;
      return isBlockedIpAddress(v4);
    }
    return false;
  }
  return true;
}

export function validatePublicUrl(input: string | URL): URL {
  let url: URL;
  try {
    url = typeof input === "string" ? new URL(input) : new URL(input.toString());
  } catch {
    throw new FetchError("invalid_url", "Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new FetchError("invalid_url", "Only http and https URLs are allowed");
  }
  if (url.username || url.password) {
    throw new FetchError("ssrf_blocked", "URLs with embedded credentials are not allowed");
  }
  if (!ALLOWED_PORTS.has(url.port)) {
    throw new FetchError("ssrf_blocked", "Only standard HTTP/HTTPS ports (80, 443) are allowed");
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || BLOCKED_HOSTS.has(host) || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new FetchError("ssrf_blocked", "Blocked target hostname");
  }
  if (isIP(host) && isBlockedIpAddress(host)) {
    throw new FetchError("ssrf_blocked", "Blocked private or reserved IP address");
  }
  return url;
}

async function resolvePublicIp(
  hostname: string,
  signal: AbortSignal
): Promise<{ address: string; family: 4 | 6 }> {
  signal.throwIfAborted();
  const bare = hostname.replace(/^\[|\]$/g, "");
  const ipVer = isIP(bare);
  if (ipVer === 4 || ipVer === 6) {
    if (isBlockedIpAddress(bare)) {
      throw new FetchError("ssrf_blocked", "Blocked private or reserved IP address");
    }
    return { address: bare, family: ipVer };
  }
  let records: Array<{ address: string; family: number }>;
  let abortListener: Disposable | undefined;
  try {
    const aborted = new Promise<never>((_, reject) => {
      abortListener = addAbortListener(signal, () => reject(signal.reason));
    });
    records = await Promise.race([dnsLookup(bare, { all: true, verbatim: true }), aborted]);
  } catch (error) {
    signal.throwIfAborted();
    const msg = error instanceof Error ? error.message : "DNS lookup failed";
    throw new FetchError("dns_error", `DNS resolution failed for ${bare}: ${msg}`);
  } finally {
    abortListener?.[Symbol.dispose]();
  }
  const safe = records.find((r) => !isBlockedIpAddress(r.address));
  if (!safe) throw new FetchError("ssrf_blocked", "Target host resolved to a blocked IP address");
  return { address: safe.address, family: safe.family === 6 ? 6 : 4 };
}

function classifyHttpError(
  error: unknown,
  timeoutSignal: AbortSignal,
  timeoutMs: number
): FetchError {
  if (error instanceof FetchError) return error;
  if (timeoutSignal.aborted) {
    return new FetchError("timeout", `Request timed out after ${timeoutMs}ms`);
  }
  const errObj = error as { code?: string; name?: string; message?: string } | undefined;
  const code = errObj?.code ?? "";
  const msg =
    errObj?.message ?? (error instanceof Error ? error.message : "Network request failed");
  if (
    errObj?.name === "TimeoutError" ||
    code === "ETIMEDOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT"
  ) {
    return new FetchError("timeout", `Request timed out after ${timeoutMs}ms`);
  }
  if (errObj?.name === "AbortError") {
    return new FetchError("timeout", msg || "Request aborted");
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "ENODATA") {
    return new FetchError("dns_error", `DNS error (${code}): ${msg}`);
  }
  if (
    code.startsWith("ERR_TLS") ||
    code.includes("CERT") ||
    code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
  ) {
    return new FetchError("tls_error", `TLS error (${code}): ${msg}`);
  }
  return new FetchError("network_error", code ? `${code}: ${msg}` : msg);
}

export interface HttpResult {
  readonly status: number;
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: Buffer;
}

export async function requestPublicHttp(options: {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
  redirectLimit?: 0;
  signal?: AbortSignal;
  checkSuccessfulHeaders?: (headers: HttpResult["headers"], url: string) => void;
  strictContentEncoding?: boolean;
}): Promise<HttpResult> {
  let current = validatePublicUrl(options.url);
  const maxBytes = options.maxBytes ?? 8 * 1024 * 1024;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

  try {
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      const resolved = await resolvePublicIp(current.hostname, signal);
      signal.throwIfAborted();
      const lookup: LookupFunction = (_host, opts, cb) => {
        if (opts && typeof opts === "object" && opts.all) {
          (
            cb as unknown as (
              err: null,
              addresses: Array<{ address: string; family: number }>
            ) => void
          )(null, [{ address: resolved.address, family: resolved.family }]);
          return;
        }
        cb(null, resolved.address, resolved.family);
      };
      const isHttps = current.protocol === "https:";
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = (isHttps ? httpsRequest : httpRequest)(
          current,
          {
            method: options.method ?? "GET",
            headers:
              redirects && options.headers
                ? Object.fromEntries(
                    Object.entries(options.headers).filter(
                      ([name]) => !/^if-(none-match|modified-since)$/i.test(name)
                    )
                  )
                : options.headers,
            lookup,
            signal
          },
          resolve
        );
        req.on("error", reject);
        if (options.body) req.write(options.body);
        req.end();
      });

      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects === (options.redirectLimit ?? MAX_REDIRECTS)) {
          throw new FetchError("too_many_redirects", "Too many redirects");
        }
        current = validatePublicUrl(new URL(res.headers.location, current));
        continue;
      }

      const status = res.statusCode ?? 500;
      const finalUrl = current.toString();
      if (options.checkSuccessfulHeaders && status >= 200 && status < 300) {
        try {
          options.checkSuccessfulHeaders(res.headers, finalUrl);
        } catch (error) {
          res.destroy();
          throw error;
        }
      }

      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of res) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
          res.destroy();
          throw new FetchError("response_too_large", `Response exceeded ${maxBytes} bytes limit`);
        }
        chunks.push(buf);
      }
      const rawBody = Buffer.concat(chunks);
      const encoding = String(res.headers["content-encoding"] ?? "")
        .toLowerCase()
        .split(",")[0]
        ?.trim();
      let body = rawBody;
      const decompress =
        encoding === "gzip" || encoding === "x-gzip"
          ? gunzipSync
          : encoding === "deflate"
            ? inflateSync
            : encoding === "br"
              ? brotliDecompressSync
              : undefined;
      if (decompress) {
        try {
          body = decompress(rawBody, { maxOutputLength: maxBytes });
        } catch (error) {
          if (options.strictContentEncoding && status >= 200 && status < 300) {
            if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
              throw new FetchError(
                "response_too_large",
                `Decoded response exceeded ${maxBytes} bytes limit`
              );
            }
            throw new FetchError(
              "invalid_content_encoding",
              "Upstream response could not be decoded"
            );
          }
        }
      }

      return {
        status,
        url: finalUrl,
        headers: res.headers,
        body
      };
    }
    throw new FetchError("too_many_redirects", "Too many redirects");
  } catch (error) {
    throw classifyHttpError(error, signal, timeoutMs);
  }
}

const GITHUB_RAW_TEXT_EXT =
  /\.(?:md|mdx|txt|ts|tsx|js|jsx|mjs|cjs|py|go|rs|json|ya?ml|toml|sql|sh|css|html|xml)$/i;
const GITHUB_RAW_BASENAME = /^(?:Dockerfile|Makefile|LICENSE|README(?:\.[^.]+)?|\.env\.example)$/i;

/** Convert a GitHub `/blob/` text/code file URL to its `raw.githubusercontent.com` counterpart. */
export function toGithubRawUrl(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.hostname.toLowerCase() !== "github.com") return null;
  const match = /^\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/.exec(parsed.pathname);
  if (!match) return null;
  const [, owner, repo, ref, filePath] = match;
  if (!filePath) return null;
  const basename = filePath.split("/").pop() ?? "";
  if (!GITHUB_RAW_TEXT_EXT.test(filePath) && !GITHUB_RAW_BASENAME.test(basename)) {
    return null;
  }
  return `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${filePath}`;
}

function cleanGithubMarkdown(raw: string): string {
  return raw
    .replace(/<a\b[^>]*>[\s\S]*?#gh-(?:dark|light)-mode-only[\s\S]*?<\/a>/gi, "")
    .replace(/<img\b[^>]*#gh-(?:dark|light)-mode-only[^>]*>/gi, "")
    .replace(/!\[[^\]]*\]\([^)]*#gh-(?:dark|light)-mode-only[^)]*\)/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractJsonLdPublishedAt($: ReturnType<typeof load>): string | undefined {
  let found: string | undefined;
  $('script[type="application/ld+json"]').each((_, el) => {
    if (found) return;
    const raw = $(el).text().trim();
    if (!raw) return;
    try {
      const parsed: unknown = JSON.parse(raw);
      const queue: unknown[] = Array.isArray(parsed) ? [...parsed] : [parsed];
      while (queue.length > 0) {
        const node = queue.shift();
        if (!node || typeof node !== "object") continue;
        const obj = node as Record<string, unknown>;
        if (typeof obj.datePublished === "string" && obj.datePublished.trim()) {
          found = obj.datePublished.trim();
          return;
        }
        if (Array.isArray(obj["@graph"])) {
          queue.push(...obj["@graph"]);
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  });
  return found;
}

export function htmlToCleanMarkdown(
  rawHtml: string,
  url: string
): { title?: string; publishedAt?: string; markdown: string } {
  const $raw = load(rawHtml);
  const rawTitleFallback =
    $raw("title").first().text().trim() ||
    $raw('meta[property="og:title"]').attr("content")?.trim() ||
    $raw('meta[name="twitter:title"]').attr("content")?.trim() ||
    $raw('meta[name="title"]').attr("content")?.trim() ||
    $raw("h1").first().text().trim() ||
    undefined;

  const metaPublishedFallback =
    $raw('meta[property="article:published_time"]').attr("content")?.trim() ||
    $raw('meta[property="og:published_time"]').attr("content")?.trim() ||
    $raw('meta[name="pubdate"]').attr("content")?.trim() ||
    $raw('meta[name="publishdate"]').attr("content")?.trim() ||
    $raw('meta[name="date"]').attr("content")?.trim() ||
    $raw('meta[itemprop="datePublished"]').attr("content")?.trim() ||
    $raw("time[datetime]").first().attr("datetime")?.trim() ||
    extractJsonLdPublishedAt($raw) ||
    undefined;

  let extractedTitle: string | undefined;
  let extractedPublishedAt: string | undefined;
  let contentHtml = rawHtml;
  try {
    const { document } = parseHTML(rawHtml);
    Object.defineProperty(document, "baseURI", { value: url, configurable: true });
    const article = new Readability(document as unknown as Document, { keepClasses: true }).parse();
    if (article?.content) {
      // Documentation tables and examples can sit outside Readability's article.
      const main = $raw("main, [role=main], article").first();
      const blocks = "pre,table";
      contentHtml =
        main.find(blocks).length > load(article.content)(blocks).length
          ? main.toString()
          : article.content;
      if (article.title?.trim()) extractedTitle = article.title.trim();
      if (article.publishedTime?.trim()) extractedPublishedAt = article.publishedTime.trim();
    }
  } catch {
    // Fall back to direct Cheerio sanitization when Readability cannot parse
  }

  const $ = load(contentHtml);
  if (!extractedTitle) {
    extractedTitle =
      $("title").first().text().trim() || $("h1").first().text().trim() || rawTitleFallback;
  }
  const publishedAt =
    extractedPublishedAt ||
    $("time[datetime]").first().attr("datetime")?.trim() ||
    metaPublishedFallback;
  $(
    "script, style, noscript, iframe, svg, nav, footer, header, aside, .ads, .cookie-banner, .linenos, .linenodiv, td.linenos, [role='navigation'], [role='banner'], [role='contentinfo'], img[src^='data:image/'], img[src*='#gh-dark-mode-only'], img[src*='#gh-light-mode-only']"
  ).remove();

  // Propagate language-* class onto <code> inside highlight/MkDocs blocks before attribute stripping
  $("pre").each((_, pre) => {
    const $pre = $(pre);
    const $code = $pre.find("code").first();
    if ($code.length === 0) return;
    const sources = [
      $code.attr("class") ?? "",
      $pre.attr("class") ?? "",
      $pre.closest("div[class*='language-'], div.highlight").attr("class") ?? ""
    ];
    for (const cls of sources) {
      const match = /\blanguage-([a-zA-Z0-9_+-]+)\b/.exec(cls);
      if (match) {
        $code.addClass(`language-${match[1]}`);
        break;
      }
    }
  });

  $("*").each((_, el) => {
    const attribs = (el as { attribs?: Record<string, string> }).attribs;
    if (!attribs) return;
    for (const attr of Object.keys(attribs)) {
      if (attr === "class" && attribs[attr]?.includes("language-")) continue;
      if (attr === "href" || attr === "src" || attr === "alt") continue;
      $(el).removeAttr(attr);
    }
  });

  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "_"
  });
  turndown.use(gfm);
  turndown.addRule("noNamelessImages", {
    filter: (node) => node.nodeName === "IMG" && !node.getAttribute("alt")?.trim(),
    replacement: () => ""
  });
  turndown.addRule("noEmptyLinks", {
    filter: (node) => node.nodeName === "A" && !node.getAttribute("href"),
    replacement: (content) => content
  });
  turndown.addRule("noAnchorNoise", {
    filter: (node) => {
      if (node.nodeName !== "A") return false;
      const text = (node.textContent ?? "").replace(/[\u200B-\u200D\uFEFF\s]/g, "");
      if (!text) {
        const hasNamedImg = Array.from(node.querySelectorAll("img")).some((img) =>
          Boolean(img.getAttribute("alt")?.trim())
        );
        return !hasNamedImg;
      }
      return /^[#¶§]+$/.test(text);
    },
    replacement: () => ""
  });

  const markdown = turndown
    .turndown($.html())
    .replace(/\[[\u200B-\u200D\uFEFF\s]*\]\([^)]*\)/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    ...(extractedTitle ? { title: extractedTitle } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    markdown
  };
}

const DEFAULT_FETCH_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,text/markdown,text/plain;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9,zh-CN;q=0.8",
  "Accept-Encoding": "gzip, deflate, br"
};

const HTML_ONLY_ACCEPT = "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8";

function readPageRepresentation(res: HttpResult): Omit<FetchedPage, "fetchedAt"> {
  if (res.status < 200 || res.status >= 300) throw upstreamFetchError(res.status, res.url);

  const contentType = readMediaType(res.headers["content-type"]);
  const kind = sniffPayload(res.body, contentType, res.url);
  if (kind === "pdf" || kind === "binary") throw unsupportedPayload(kind, contentType, res.url);
  const raw = res.body.toString("utf8");
  const parsed = kind === "html" ? htmlToCleanMarkdown(raw, res.url) : undefined;
  const notes = kind === "html" && parsed ? assessHtmlQuality(raw, parsed.markdown).notes : [];
  return {
    url: res.url,
    kind,
    ...(contentType ? { contentType } : {}),
    ...(parsed?.title ? { title: parsed.title } : {}),
    ...(parsed?.publishedAt ? { publishedAt: parsed.publishedAt } : {}),
    content: parsed?.markdown ?? raw,
    ...(notes.length ? { qualityNotes: notes } : {})
  };
}

export async function fetchPublicText(
  url: string,
  options: ExtractionServices & {
    validators?: PageValidators;
    pages?: string;
    maxCharacters?: number;
    timeoutMs: number;
    signal?: AbortSignal;
  }
): Promise<PageLoaderResult & { truncated: boolean }> {
  const source = validatePublicUrl(url);
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const readPdf = async (
    originalResponse: HttpResult
  ): Promise<FetchedPage & { truncated: boolean }> => {
    const media = readMediaType(originalResponse.headers["content-type"]);
    if (originalResponse.body.length > 32) {
      try {
        const pdf = await extractPdf(originalResponse.body, options.pages, signal);
        if (!pdf.content.trim()) throw unsupportedPayload("pdf", media, originalResponse.url);
        const truncated =
          options.maxCharacters !== undefined && pdf.content.length > options.maxCharacters;
        return {
          ...pdf,
          content: pdf.content.slice(0, options.maxCharacters),
          url: originalResponse.url,
          kind: "pdf",
          contentType: "application/pdf",
          fetchedAt: new Date().toISOString(),
          truncated
        };
      } catch (error) {
        if (signal.aborted) throw new FetchError("timeout", "PDF reading timed out");
        if (error instanceof FetchError) throw error;
      }
    }
    throw unsupportedPayload("pdf", media, originalResponse.url);
  };

  const discussion =
    (await fetchGithubDiscussion(source, { ...options, signal }, requestPublicHttp)) ??
    (await fetchGithubRepository(
      source,
      { timeoutMs: options.timeoutMs, signal },
      requestPublicHttp
    ).catch((error) => {
      if (signal.aborted || (error instanceof FetchError && error.code === "rate_limited"))
        throw error;
      return null;
    }));
  if (discussion) {
    const limit = options.maxCharacters;
    const truncated = limit !== undefined && discussion.content.length > limit;
    return {
      ...discussion,
      content: truncated ? discussion.content.slice(0, limit) : discussion.content,
      truncated
    };
  }
  let noStore = false;
  const requestPage = async (
    target: string,
    headers: Record<string, string>,
    signal?: AbortSignal
  ) => {
    const response = await requestPublicHttp({
      url: target,
      headers,
      timeoutMs: options.timeoutMs,
      maxBytes: 2 * 1024 * 1024,
      ...(signal ? { signal } : {}),
      strictContentEncoding: true,
      checkSuccessfulHeaders(headers, finalUrl) {
        const contentType = readMediaType(headers["content-type"]);
        if (
          contentType === "application/pdf" &&
          Number(headers["content-length"]) > 2 * 1024 * 1024
        )
          throw unsupportedPayload("pdf", contentType, finalUrl);
      }
    });
    if (
      /\b(?:no-store|private|no-cache)\b|\bmax-age\s*=\s*0\b/i.test(
        response.headers["cache-control"] ?? ""
      )
    )
      noStore = true;
    return response;
  };
  const rawGithubUrl = toGithubRawUrl(source.toString());
  if (rawGithubUrl) {
    try {
      const rawRes = await requestPage(rawGithubUrl, DEFAULT_FETCH_HEADERS, signal);
      const contentType = readMediaType(rawRes.headers["content-type"]);
      if (rawRes.status >= 200 && rawRes.status < 300) {
        const kind = sniffPayload(rawRes.body, contentType, rawRes.url);
        if (kind === "pdf") return { ...(await readPdf(rawRes)), noStore };
        if (kind === "binary") throw unsupportedPayload(kind, contentType, rawRes.url);
        if (kind !== "html") {
          const sourceText = rawRes.body.toString("utf8");
          const rawText = /\.md(?:own|x)?$/i.test(source.pathname)
            ? cleanGithubMarkdown(sourceText)
            : sourceText;
          const parts = source.pathname.split("/").filter(Boolean);
          const repoTitle =
            parts.length >= 5 ? `${parts[1]}/${parts.slice(4).join("/")}` : undefined;
          const limit = options.maxCharacters;
          const truncated = limit !== undefined ? rawText.length > limit : false;
          return {
            url: rawRes.url,
            noStore,
            ...(repoTitle ? { title: repoTitle } : {}),
            ...(contentType ? { contentType } : {}),
            kind,
            content: limit !== undefined ? rawText.slice(0, limit) : rawText,
            truncated,
            fetchedAt: new Date().toISOString()
          };
        }
      }
    } catch (error) {
      if (
        options.signal?.aborted ||
        (error instanceof FetchError && error.code === "unsupported_content_type")
      ) {
        throw error;
      }
      // Fall back to fetching the original HTML URL
    }
  }

  const target = source.toString();
  const originalResponse = await requestPage(
    target,
    {
      ...DEFAULT_FETCH_HEADERS,
      ...(options.validators?.etag ? { "If-None-Match": options.validators.etag } : {}),
      ...(options.validators?.lastModified
        ? { "If-Modified-Since": options.validators.lastModified }
        : {})
    },
    signal
  );
  const { etag, "last-modified": lastModified } = originalResponse.headers;
  const validators =
    etag || lastModified
      ? { validators: { ...(etag ? { etag } : {}), ...(lastModified ? { lastModified } : {}) } }
      : {};
  if (originalResponse.status === 304 && options.validators && originalResponse.url === target) {
    return {
      url: target,
      kind: "text",
      content: "",
      truncated: false,
      fetchedAt: new Date().toISOString(),
      notModified: true,
      noStore,
      ...validators
    };
  }
  const media = readMediaType(originalResponse.headers["content-type"]);
  if (
    originalResponse.status === 200 &&
    sniffPayload(originalResponse.body, media, originalResponse.url) === "pdf"
  ) {
    return { ...(await readPdf(originalResponse)), noStore, ...validators };
  }
  const original = readPageRepresentation(originalResponse);
  let page = original;
  let bodyBytes = originalResponse.body.length;
  const qualityNotes: FetchQualityNote[] = [];

  if (!rawGithubUrl && looksLikeMarkdownSource(original.kind, original.content)) {
    try {
      const htmlResponse = await requestPage(
        target,
        { ...DEFAULT_FETCH_HEADERS, Accept: HTML_ONLY_ACCEPT },
        signal
      );
      const candidate = readPageRepresentation(htmlResponse);
      const blocked = candidate.qualityNotes?.some(isBlockingQualityNote) ?? false;
      if (candidate.kind === "html" && candidate.content && !blocked) {
        page = candidate;
        bodyBytes = htmlResponse.body.length;
        qualityNotes.push({
          code: "markdown_representation_rejected",
          message:
            "The negotiated Markdown representation was not usable; the HTML rendering was used instead.",
          htmlBytes: bodyBytes,
          extractedChars: original.content.length
        });
      } else if (blocked) {
        qualityNotes.push({
          code: "markdown_fallback_failed",
          message:
            "The HTML request returned an authentication, paywall, or challenge page. The original representation was kept."
        });
      } else if (looksLikeMarkdownSource(candidate.kind, candidate.content)) {
        qualityNotes.push({
          code: "markdown_fallback_ineffective",
          message:
            "The HTML request also returned Markdown source. The original representation was kept."
        });
      } else {
        qualityNotes.push({
          code: "markdown_fallback_failed",
          message:
            "The HTML request returned no readable HTML. The original representation was kept."
        });
      }
    } catch (error) {
      const reason =
        error instanceof FetchError ? (error.httpStatus ?? error.code) : "fetch_failed";
      qualityNotes.push({
        code: "markdown_fallback_failed",
        message: `The HTML request failed (${reason}). The original representation was kept.`
      });
    }
    if (options.signal?.aborted) throw new FetchError("timeout", "Request aborted");
  }
  if (page.kind === "html") {
    const extractionNote = assessHtmlExtraction(page.content, bodyBytes);
    if (extractionNote && !page.qualityNotes?.some((note) => note.code === "thin_extraction"))
      qualityNotes.push(extractionNote);
  }
  const pageNotes = page.qualityNotes ?? [];
  const merged = [...pageNotes, ...qualityNotes];
  const blockedPage = pageNotes.some(isBlockingQualityNote);
  let notes = merged;
  // A JS shell or boilerplate-only read is recoverable; mark it thin so the configured
  // extract/render processor is tried under the same deadline.
  if (
    page.kind === "html" &&
    !blockedPage &&
    pageNotes.some(
      (note) => note.code === "javascript_shell" || note.code === "boilerplate_content"
    ) &&
    !merged.some((note) => note.code === "thin_extraction")
  ) {
    notes = [
      ...merged,
      {
        code: "thin_extraction",
        message:
          "Little readable text was extracted. Try a raw/API URL or search for an authoritative copy."
      }
    ];
  }
  const base: FetchedPage = {
    ...page,
    fetchedAt: new Date().toISOString(),
    ...(notes.length ? { qualityNotes: notes } : {})
  };
  let improved = blockedPage
    ? base
    : await improveExtraction(base, options, signal, requestPublicHttp, htmlToCleanMarkdown);
  const usedProcessor =
    improved !== base &&
    (improved.qualityNotes ?? []).some(
      (note) => note.code === "browser_rendered" || note.code === "external_extraction"
    );
  if (usedProcessor) {
    const recheck = assessMarkdownQuality(improved.content, bodyBytes);
    const unusable =
      recheck.obstruction === "captcha" ||
      recheck.obstruction === "login" ||
      recheck.obstruction === "paywall" ||
      recheck.obstruction === "boilerplate" ||
      improved.content.trim().length < 120;
    if (unusable) {
      improved = {
        ...base,
        qualityNotes: [
          ...(base.qualityNotes ?? []).filter(
            (note) => note.code !== "thin_extraction" && note.code !== "javascript_shell"
          ),
          {
            code: "fallback_rejected",
            message:
              "The optional processor returned no usable page text (challenge, sign-in, paywall, or empty shell). The direct read was kept."
          }
        ]
      };
    } else {
      improved = {
        ...improved,
        qualityNotes: (improved.qualityNotes ?? []).filter(
          (note) => note.code !== "javascript_shell" && note.code !== "boilerplate_content"
        )
      };
    }
  }
  const limit = options.maxCharacters;
  return {
    ...improved,
    ...(noStore ? { noStore } : {}),
    ...(page === original && improved === base && originalResponse.url === target
      ? validators
      : {}),
    content: improved.content.slice(0, limit),
    truncated: limit !== undefined && improved.content.length > limit
  };
}
