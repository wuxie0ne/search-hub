import {
  ProviderError,
  type ProviderFailure,
  type ProviderSearchResult
} from "@searchhub/provider-contract";
import { requestPublicHttp, validateFetchUrl } from "@searchhub/shared";

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export type Fetcher = typeof fetch;

export function validateProviderEndpoint(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new ProviderError({
      code: "configuration",
      message: "Provider endpoint must be an absolute URL",
      retryable: false,
      affectsCredential: false
    });
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new ProviderError({
      code: "configuration",
      message: "Provider endpoint must use http or https",
      retryable: false,
      affectsCredential: false
    });
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ProviderError({
      code: "configuration",
      message: "Provider endpoint must not contain credentials, query parameters, or fragments",
      retryable: false,
      affectsCredential: false
    });
  }
  return validateFetchUrl(url);
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000);
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : undefined;
}

export function classifyHttpFailure(status: number, retryAfterMs?: number): ProviderFailure {
  const common = { httpStatus: status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
  if (status === 401)
    return {
      ...common,
      code: "invalid_credential",
      message: "Provider rejected the credential",
      retryable: false,
      affectsCredential: true
    };
  if (status === 402)
    return {
      ...common,
      code: "quota_exhausted",
      message: "Provider quota is exhausted",
      retryable: false,
      affectsCredential: true
    };
  if (status === 403)
    return {
      ...common,
      code: "forbidden",
      message: "Provider denied access",
      retryable: false,
      affectsCredential: true
    };
  if (status === 408)
    return {
      ...common,
      code: "timeout",
      message: "Provider request timed out",
      retryable: true,
      affectsCredential: false
    };
  if (status === 429)
    return {
      ...common,
      code: "rate_limited",
      message: "Provider rate limit reached",
      retryable: true,
      affectsCredential: true
    };
  if (status >= 500)
    return {
      ...common,
      code: "upstream_unavailable",
      message: `Provider returned HTTP ${status}`,
      retryable: true,
      affectsCredential: false
    };
  if (status >= 400)
    return {
      ...common,
      code: "bad_request",
      message: `Provider returned HTTP ${status}`,
      retryable: false,
      affectsCredential: false
    };
  return {
    ...common,
    code: "unknown",
    message: `Unexpected provider response HTTP ${status}`,
    retryable: false,
    affectsCredential: false
  };
}

function sanitizeMessage(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const record = payload as Record<string, unknown>;
  const nested =
    record.error && typeof record.error === "object"
      ? (record.error as Record<string, unknown>)
      : {};
  for (const candidate of [
    record.message,
    record.msg,
    record.readableMessage,
    record.error,
    nested.message,
    nested.msg
  ]) {
    if (typeof candidate === "string") return candidate.slice(0, 500);
  }
  return "";
}

function redactSecrets(
  message: string,
  headers: Readonly<Record<string, string>>,
  url: string
): string {
  let redacted = message;
  const secrets = new Set<string>();
  for (const value of Object.values(headers)) {
    const token = value.replace(/^Bearer\s+/i, "").trim();
    if (token.length >= 8) secrets.add(token);
  }
  try {
    const parsed = new URL(url);
    for (const [key, value] of parsed.searchParams) {
      if (/(?:key|token|secret|auth)/i.test(key) && value.length >= 8) secrets.add(value);
    }
  } catch {
    // URL validation has already happened; leave non-URL values untouched.
  }
  for (const secret of secrets) redacted = redacted.split(secret).join("[REDACTED]");
  return redacted;
}

async function readLimited(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new ProviderError({
        code: "invalid_response",
        message: "Provider response exceeded size limit",
        retryable: false,
        affectsCredential: false
      });
    }
    chunks.push(value);
  }
  const combined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

export interface JsonRequestOptions {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly fetcher?: Fetcher;
}

export async function requestJson(options: JsonRequestOptions): Promise<unknown> {
  validateFetchUrl(options.url);
  if (!options.fetcher) {
    let upstream;
    try {
      upstream = await requestPublicHttp(options.url, {
        method: options.method,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": "SearchHub/0.1",
          ...options.headers
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        maxBytes: MAX_RESPONSE_BYTES
      });
    } catch (error) {
      if (options.signal.aborted)
        throw new ProviderError(
          {
            code: "aborted",
            message: "Provider request was cancelled",
            retryable: false,
            affectsCredential: false
          },
          { cause: error }
        );
      throw new ProviderError(
        {
          code: "network",
          message: "Provider endpoint failed network validation or connection",
          retryable: true,
          affectsCredential: false
        },
        { cause: error }
      );
    }
    let payload: unknown;
    try {
      payload = upstream.body ? JSON.parse(upstream.body) : {};
    } catch (error) {
      throw new ProviderError(
        {
          code: "invalid_response",
          message: "Provider returned invalid JSON",
          httpStatus: upstream.statusCode,
          retryable: false,
          affectsCredential: false
        },
        { cause: error }
      );
    }
    if (upstream.statusCode < 200 || upstream.statusCode >= 300) {
      const retryHeader = upstream.headers["retry-after"];
      const failure = classifyHttpFailure(
        upstream.statusCode,
        parseRetryAfter(
          Array.isArray(retryHeader) ? (retryHeader[0] ?? null) : (retryHeader ?? null)
        )
      );
      const detail = redactSecrets(sanitizeMessage(payload), options.headers, upstream.url);
      throw new ProviderError(
        detail ? { ...failure, message: `${failure.message}: ${detail}` } : failure
      );
    }
    return payload;
  }
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const signal = AbortSignal.any([options.signal, timeoutSignal]);
  let response: Response;
  try {
    response = await (options.fetcher ?? fetch)(options.url, {
      method: options.method,
      headers: { Accept: "application/json", "User-Agent": "SearchHub/0.1", ...options.headers },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      redirect: "error",
      signal
    });
  } catch (error) {
    if (options.signal.aborted) {
      throw new ProviderError(
        {
          code: "aborted",
          message: "Provider request was cancelled",
          retryable: false,
          affectsCredential: false
        },
        { cause: error }
      );
    }
    if (
      timeoutSignal.aborted ||
      (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name))
    ) {
      throw new ProviderError(
        {
          code: "timeout",
          message: "Provider request timed out",
          retryable: true,
          affectsCredential: false
        },
        { cause: error }
      );
    }
    throw new ProviderError(
      {
        code: "network",
        message: "Unable to reach provider",
        retryable: true,
        affectsCredential: false
      },
      { cause: error }
    );
  }

  const raw = await readLimited(response);
  let payload: unknown;
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch (error) {
    throw new ProviderError(
      {
        code: "invalid_response",
        message: "Provider returned invalid JSON",
        httpStatus: response.status,
        retryable: false,
        affectsCredential: false
      },
      { cause: error }
    );
  }
  if (!response.ok) {
    const failure = classifyHttpFailure(
      response.status,
      parseRetryAfter(response.headers.get("Retry-After"))
    );
    const detail = redactSecrets(sanitizeMessage(payload), options.headers, options.url);
    throw new ProviderError(
      detail ? { ...failure, message: `${failure.message}: ${detail}` } : failure
    );
  }
  return payload;
}

export function toSearchResult(input: {
  title?: unknown;
  url?: unknown;
  snippet?: unknown;
  content?: unknown;
  publishedAt?: unknown;
  author?: unknown;
  providerScore?: unknown;
}): ProviderSearchResult | null {
  if (typeof input.url !== "string") return null;
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol)) return null;
  const snippet = typeof input.snippet === "string" ? input.snippet.trim() : "";
  const content =
    typeof input.content === "string" && input.content.trim() ? input.content.trim() : undefined;
  return {
    title:
      typeof input.title === "string" && input.title.trim() ? input.title.trim() : url.hostname,
    url: url.href,
    snippet,
    ...(content ? { content } : {}),
    ...(typeof input.publishedAt === "string" && input.publishedAt.trim()
      ? { publishedAt: input.publishedAt.trim() }
      : {}),
    ...(typeof input.author === "string" && input.author.trim()
      ? { author: input.author.trim() }
      : {}),
    ...(typeof input.providerScore === "number" && Number.isFinite(input.providerScore)
      ? { providerScore: input.providerScore }
      : {})
  };
}

export function requireCredential(context: { credential?: string }, providerName: string): string {
  const credential = context.credential?.trim();
  if (!credential) {
    throw new ProviderError({
      code: "invalid_credential",
      message: `${providerName} requires a credential`,
      retryable: false,
      affectsCredential: false
    });
  }
  return credential;
}
