import { tunnelRequest } from "../proxy/tunnel.js";
import type { ProxyEndpoint } from "../proxy/feed.js";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { FetchError } from "./fetch-diagnostics.js";
import { validatePublicUrl, resolvePublicIp, isBlockedIpAddress } from "./public-url.js";

const MAX_REDIRECTS = 5;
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

export async function requestProxyStream(
  proxy: ProxyEndpoint,
  target: URL,
  options: Parameters<typeof tunnelRequest>[3]
) {
  const url = validatePublicUrl(target);
  if (isIP(proxy.address) !== 4 || isBlockedIpAddress(proxy.address))
    throw new FetchError("ssrf_blocked", "Blocked proxy address");
  const resolved = await resolvePublicIp(url.hostname, options.signal);
  return tunnelRequest(proxy, url, resolved.address, options);
}

export async function requestPublicHttp(options: {
  proxy?: ProxyEndpoint;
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
      let res: IncomingMessage;
      if (options.proxy) {
        res = await requestProxyStream(options.proxy, current, {
          method: options.method ?? "GET",
          headers: options.headers,
          body: options.body,
          signal
        });
      } else {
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
        res = await new Promise<IncomingMessage>((resolve, reject) => {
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
      }
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (options.proxy || redirects === (options.redirectLimit ?? MAX_REDIRECTS)) {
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
