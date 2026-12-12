import type { FetchPayloadKind, FetchQualityNote } from "../core/types.js";

export type FetchErrorCode =
  | "fetch_busy"
  | "invalid_url"
  | "ssrf_blocked"
  | "dns_error"
  | "tls_error"
  | "timeout"
  | "http_error"
  | "response_too_large"
  | "too_many_redirects"
  | "network_error"
  | "rate_limited"
  | "unsupported_content_type"
  | "invalid_content_encoding";

interface FetchErrorDetails {
  readonly contentType?: string;
  readonly kind?: FetchPayloadKind;
  readonly alternates?: readonly { kind: "full-text" | "abstract"; url: string }[];
  readonly retryAfterSec?: number;
}

const hints: Record<FetchErrorCode, string> = {
  fetch_busy: "Retry in a few seconds or reduce concurrent reads.",
  invalid_url: "Use an absolute public HTTP or HTTPS URL.",
  ssrf_blocked: "Use a public HTTP or HTTPS URL on a standard port, without embedded credentials.",
  dns_error: "Check the hostname or search for the current public URL.",
  tls_error: "Check the hostname or use another authoritative HTTPS source.",
  timeout:
    "Try a smaller page or a direct Markdown/API URL. A smaller maxCharacters only changes the output.",
  http_error: "Check the upstream status and look for a public URL with the same content.",
  response_too_large:
    "Use a smaller document, a specific chapter URL, or a text/API version. Pagination limits output only.",
  too_many_redirects: "Find the canonical URL and fetch it directly.",
  network_error: "Try again once or fetch an alternative public source.",
  rate_limited:
    "Wait until the GitHub rate limit resets or search for an alternative public source.",
  unsupported_content_type: "Fetch an HTML, Markdown, or plain-text version of this resource.",
  invalid_content_encoding:
    "Find another text version of this resource or try again if the server error is temporary."
};

export class FetchError extends Error {
  constructor(
    readonly code: FetchErrorCode,
    message: string,
    readonly httpStatus?: number,
    readonly details?: FetchErrorDetails
  ) {
    super(message);
    this.name = "FetchError";
  }
}

export function describeFetchError(error: unknown) {
  if (!(error instanceof FetchError)) {
    return {
      code: "fetch_failed",
      message: error instanceof Error ? error.message : "Failed to fetch URL",
      details: { hint: "Try again once or search for an alternative public source." }
    };
  }

  let hint = hints[error.code];
  if (error.details?.alternates?.some((alternate) => alternate.kind === "full-text")) {
    hint =
      "Try the arXiv HTML candidate for full text. Use the abstract candidate if HTML is unavailable.";
  } else if (error.details?.alternates?.length) {
    hint = "Try the arXiv abstract or search for another source containing the full text.";
  } else if (error.httpStatus === 404 || error.httpStatus === 410) {
    hint = "Search for the current URL or an authoritative copy of this page.";
  } else if (error.code === "http_error" && error.httpStatus === 429) {
    hint = "Wait before retrying or use another public source.";
  }

  return {
    code: error.code,
    message: error.message,
    details: {
      hint,
      ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
      ...error.details
    }
  };
}

function arxivAlternates(url: string, route: "pdf" | "html"): FetchErrorDetails["alternates"] {
  const parsed = new URL(url);
  if (!["arxiv.org", "www.arxiv.org", "export.arxiv.org"].includes(parsed.hostname)) return;
  const match =
    /^\/(pdf|html)\/((?:\d{4}\.\d{4,5}|[a-z][a-z.-]*\/\d{7})(?:v\d+)?)(?:\.pdf)?\/?$/i.exec(
      parsed.pathname
    );
  if (match?.[1] !== route) return;
  const abs = { kind: "abstract", url: `https://arxiv.org/abs/${match[2]}` } as const;
  return route === "html"
    ? [abs]
    : [{ kind: "full-text", url: `https://arxiv.org/html/${match[2]}` }, abs];
}

export function upstreamFetchError(status: number, url: string): FetchError {
  const alternates = status === 404 || status === 410 ? arxivAlternates(url, "html") : undefined;
  return new FetchError(
    "http_error",
    `Upstream returned HTTP ${status}`,
    status,
    alternates ? { alternates } : undefined
  );
}

export function readMediaType(header: string | undefined): string | undefined {
  const mediaType = header?.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType && /^[a-z0-9!#$%&'+.^_`|~-]+\/[a-z0-9!#$%&'+.^_`|~-]+$/.test(mediaType)
    ? mediaType
    : undefined;
}

export function sniffPayload(
  body: Buffer,
  contentType: string | undefined,
  url: string
): FetchPayloadKind {
  const prefix = body.subarray(0, 4_096);
  if (/(?:^|[\r\n])%PDF-\d/.test(prefix.subarray(0, 1_024).toString("latin1"))) return "pdf";
  const sample = prefix.toString("utf8").trimStart();
  if (/^<(?:!doctype\s+html\b|html[\s>])/i.test(sample)) return "html";
  if (contentType === "application/pdf") return "pdf";
  if (
    prefix.includes(0) ||
    (sample.match(/\uFFFD/g)?.length ?? 0) > Math.max(2, sample.length * 0.05)
  ) {
    return "binary";
  }
  if (contentType === "text/html" || contentType === "application/xhtml+xml") return "html";
  if (
    contentType?.endsWith("/json") ||
    contentType?.endsWith("+json") ||
    /^(?:\{\s*(?:"[^"]*"\s*:|\})|\[\s*(?:\{|\]|"[^"]*"\s*[,\]]))/.test(sample)
  )
    return "json";
  if (
    /^(?:image|audio|video|font|model)\//.test(contentType ?? "") &&
    contentType !== "image/svg+xml"
  )
    return "binary";
  if (contentType === "text/markdown" || /\.(?:md|mdx|markdown)$/i.test(new URL(url).pathname)) {
    return "markdown";
  }
  return "text";
}

export function looksLikeMarkdownSource(kind: FetchPayloadKind, text: string): boolean {
  if (kind !== "text" && kind !== "markdown") return false;
  const sample = text.slice(0, 8_000);
  return (
    /^---\r?\n[\s\S]{0,2000}?\r?\n---[ \t]*\r?\n/.test(sample) ||
    (sample.match(/^ {0,3}<\/?[A-Z][\w.$:-]*(?=[\s/>])/gm)?.length ?? 0) >= 3 ||
    sample.includes("{/*")
  );
}

export function unsupportedPayload(
  kind: "pdf" | "binary",
  contentType: string | undefined,
  url: string
): FetchError {
  const alternates = kind === "pdf" ? arxivAlternates(url, "pdf") : undefined;
  return new FetchError(
    "unsupported_content_type",
    kind === "pdf"
      ? "PDF text extraction is unavailable."
      : "Binary responses cannot be read as text.",
    undefined,
    { kind, ...(contentType ? { contentType } : {}), ...(alternates ? { alternates } : {}) }
  );
}

export function assessHtmlExtraction(
  content: string,
  htmlBytes: number
): FetchQualityNote | undefined {
  const extractedChars = content.length;
  const veryShort = extractedChars < 120;
  const smallRelativeToHtml = extractedChars < 2_000 && extractedChars / htmlBytes < 0.01;
  if (
    extractedChars !== 0 &&
    !(veryShort && htmlBytes >= 2_000) &&
    !(smallRelativeToHtml && htmlBytes >= 100_000)
  )
    return;
  return {
    code: "thin_extraction",
    message:
      "Little readable text was extracted. Try a raw/API URL or search for an authoritative copy.",
    htmlBytes,
    extractedChars
  };
}
