import {
  ProviderError,
  type ProviderFailure,
  type ProviderMetadata,
  type ProviderResultItem,
  type SearchRequest
} from "../core/types.js";
import type { ProxyEndpoint } from "../proxy/feed.js";
import { requestPublicHttp } from "../security/public-http.js";
import { validatePublicUrl } from "../security/public-url.js";

export interface ProviderContext {
  readonly proxy?: ProxyEndpoint;
  readonly credential?: string;
  readonly endpoint?: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly requestId: string;
}

export interface ProviderSearchOutput {
  readonly items: readonly ProviderResultItem[];
  readonly rawCount: number;
}

export interface ProviderAdapter {
  readonly metadata: ProviderMetadata;
  search(input: SearchRequest, context: ProviderContext): Promise<ProviderSearchOutput>;
}

export type JsonFetcher = (input: {
  proxy?: ProxyEndpoint;
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  signal: AbortSignal;
}) => Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}>;

const defaultFetcher: JsonFetcher = async (input) => {
  const res = await requestPublicHttp(input);
  return {
    status: res.status,
    headers: res.headers,
    text: res.body.toString("utf8")
  };
};

export function parseRetryAfter(
  value: string | string[] | undefined,
  now = Date.now()
): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000);
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? Math.max(0, ts - now) : undefined;
}

export function classifyHttpStatus(status: number, retryAfterMs?: number): ProviderFailure {
  const base = { httpStatus: status, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  if (status === 401) {
    return {
      ...base,
      code: "invalid_credential",
      message: "Provider rejected credential",
      retryable: false,
      affectsCredential: true
    };
  }
  if (status === 402) {
    return {
      ...base,
      code: "quota_exhausted",
      message: "Provider quota exhausted",
      retryable: false,
      affectsCredential: true
    };
  }
  if (status === 403) {
    return {
      ...base,
      code: "forbidden",
      message: "Provider denied access",
      retryable: false,
      affectsCredential: true
    };
  }
  if (status === 408) {
    return {
      ...base,
      code: "timeout",
      message: "Provider request timed out",
      retryable: true,
      affectsCredential: false
    };
  }
  if (status === 429) {
    return {
      ...base,
      code: "rate_limited",
      message: "Provider rate limit reached",
      retryable: true,
      affectsCredential: true
    };
  }
  if (status >= 500) {
    return {
      ...base,
      code: "upstream_unavailable",
      message: `Provider HTTP ${status}`,
      retryable: true,
      affectsCredential: false
    };
  }
  return {
    ...base,
    code: "bad_response",
    message: `Provider HTTP ${status}`,
    retryable: false,
    affectsCredential: false
  };
}

export function assertSupportedFilters(metadata: ProviderMetadata, input: SearchRequest): void {
  const missing: string[] = [];
  if (input.language && !metadata.supportedFilters.language) missing.push("language");
  if (input.region && !metadata.supportedFilters.region) missing.push("region");
  if (input.freshness && !metadata.supportedFilters.freshness) missing.push("freshness");
  if (input.includeDomains.length && !metadata.supportedFilters.includeDomains)
    missing.push("includeDomains");
  if (input.excludeDomains.length && !metadata.supportedFilters.excludeDomains)
    missing.push("excludeDomains");
  if (missing.length > 0) {
    throw new ProviderError({
      code: "unsupported_filters",
      message: `${metadata.name} does not support filters: ${missing.join(", ")}`,
      retryable: false,
      affectsCredential: false
    });
  }
}

export function requireCredential(context: ProviderContext, providerName: string): string {
  const cred = context.credential?.trim();
  if (!cred) {
    throw new ProviderError({
      code: "configuration",
      message: `${providerName} requires an API credential`,
      retryable: false,
      affectsCredential: false
    });
  }
  return cred;
}

export function resolveEndpoint(custom: string | undefined, fallback: string): string {
  const target = custom?.trim() || fallback;
  try {
    return validatePublicUrl(target).toString();
  } catch (error) {
    throw new ProviderError({
      code: "configuration",
      message: error instanceof Error ? error.message : "Invalid provider endpoint",
      retryable: false,
      affectsCredential: false
    });
  }
}

export async function requestJson(
  options: {
    proxy?: ProxyEndpoint;
    url: string;
    method: "GET" | "POST";
    headers: Record<string, string>;
    body?: unknown;
    timeoutMs: number;
    signal: AbortSignal;
  },
  fetcher: JsonFetcher = defaultFetcher
): Promise<Record<string, unknown>> {
  let res: Awaited<ReturnType<JsonFetcher>>;
  try {
    res = await fetcher({
      ...(options.proxy ? { proxy: options.proxy } : {}),
      url: options.url,
      method: options.method,
      headers: options.headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      timeoutMs: options.timeoutMs,
      signal: options.signal
    });
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    const isAbort =
      error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
    throw new ProviderError({
      code: isAbort ? "timeout" : "network_error",
      message: error instanceof Error ? error.message : "Network request failed",
      retryable: true,
      affectsCredential: false
    });
  }

  if (res.status < 200 || res.status >= 300) {
    throw new ProviderError(
      classifyHttpStatus(res.status, parseRetryAfter(res.headers["retry-after"]))
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(res.text);
  } catch {
    throw new ProviderError({
      code: "bad_response",
      message: "Provider returned invalid JSON",
      retryable: false,
      affectsCredential: false
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ProviderError({
      code: "bad_response",
      message: "Provider returned unexpected payload shape",
      retryable: false,
      affectsCredential: false
    });
  }
  return parsed as Record<string, unknown>;
}

export function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

export function asArray(val: unknown): unknown[] {
  return Array.isArray(val) ? val : [];
}

export function str(val: unknown): string | undefined {
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

export function num(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}
