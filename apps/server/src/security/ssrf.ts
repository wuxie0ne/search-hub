import { requestPublicHttp, type HttpResult } from "./public-http.js";
import { validatePublicUrl } from "./public-url.js";
export { requestPublicHttp, type HttpResult } from "./public-http.js";
export { isBlockedIpAddress, validatePublicUrl } from "./public-url.js";
import type { PageLoaderResult, PageValidators } from "../app/page-cache.js";
import { fetchXPost } from "./x-post.js";
import { fetchGithubRepository } from "./github-repository.js";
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
    (await fetchXPost(source, { signal, timeoutMs: options.timeoutMs }, requestPublicHttp)) ??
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
