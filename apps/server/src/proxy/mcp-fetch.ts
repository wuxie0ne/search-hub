import { Readable } from "node:stream";
import { requestProxyStream } from "../security/public-http.js";
import type { ProxyEndpoint } from "./feed.js";
import { ProviderError } from "../core/types.js";
import { classifyHttpStatus, parseRetryAfter } from "../providers/base.js";

// One selected proxy for the entire initialize/notifications/tool/SSE exchange.
export function mcpProxyFetch(proxy: ProxyEndpoint, origin: string, parent: AbortSignal) {
  return async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input);
    if (url.origin !== origin || (init.body != null && typeof init.body !== "string"))
      throw new Error("Unexpected remote MCP request");
    const signal = init.signal ? AbortSignal.any([parent, init.signal]) : parent;
    const headers = new Headers(init.headers);
    headers.set("accept-encoding", "identity");
    const res = await requestProxyStream(proxy, url, {
      method: init.method ?? "GET",
      headers: Object.fromEntries(headers),
      body: init.body ?? undefined,
      signal
    });
    const status = res.statusCode ?? 502;
    if ([402, 403, 429].includes(status) || (status >= 500 && res.headers["retry-after"])) {
      res.destroy();
      throw new ProviderError(
        classifyHttpStatus(status, parseRetryAfter(res.headers["retry-after"]))
      );
    }
    const responseHeaders = new Headers();
    for (const [key, value] of Object.entries(res.headers)) {
      if (typeof value === "string") responseHeaders.set(key, value);
    }
    if ([204, 205, 304].includes(status)) {
      res.resume();
      return new Response(null, { status, headers: responseHeaders });
    }
    let received = 0;
    const stream = Readable.toWeb(res) as ReadableStream<Uint8Array>;
    const bounded = stream.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          received += chunk.byteLength;
          if (received > 8 * 1024 * 1024) throw new Error("MCP response too large");
          controller.enqueue(chunk);
        }
      })
    );
    return new Response(bounded, { status, headers: responseHeaders });
  };
}
