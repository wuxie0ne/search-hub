import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";

import { load } from "cheerio";

const MAX_REDIRECTS = 5;
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024;
const ALLOWED_PORTS = new Set(["", "80", "443"]);
const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "instance-data",
  "instance-data.ec2.internal"
]);

function ipv4ToBigInt(address: string): bigint | null {
  const parts = address.split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return null;
  }
  return parts.reduce((value, part) => (value << 8n) | BigInt(part), 0n);
}

function ipv6ToBigInt(address: string): bigint | null {
  const withoutZone = address.split("%")[0] ?? address;
  let normalized = withoutZone.toLowerCase();
  if (normalized.includes(".")) {
    const lastColon = normalized.lastIndexOf(":");
    const ipv4 = ipv4ToBigInt(normalized.slice(lastColon + 1));
    if (ipv4 === null || lastColon < 0) return null;
    normalized = `${normalized.slice(0, lastColon)}:${(ipv4 >> 16n).toString(16)}:${(ipv4 & 0xffffn).toString(16)}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.reduce((value, group) => (value << 16n) | BigInt(parseInt(group, 16)), 0n);
}

function inIpv6Range(address: bigint, prefix: number, network: bigint): boolean {
  const shift = BigInt(128 - prefix);
  return address >> shift === network >> shift;
}

export function isBlockedIpAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const value = ipv4ToBigInt(address);
    if (value === null) return true;
    const excluded: readonly [number, bigint][] = [
      [8, 0x7f000000n], // loopback
      [8, 0x0a000000n], // private
      [10, 0x64400000n], // carrier-grade NAT
      [12, 0xac100000n], // private
      [16, 0xc0a80000n], // private
      [16, 0xa9fe0000n], // link-local, including cloud metadata
      [4, 0xe0000000n], // multicast
      [4, 0xf0000000n], // reserved
      [8, 0x00000000n] // "this" network and unspecified
    ];
    return excluded.some(
      ([prefix, network]) => value >> BigInt(32 - prefix) === network >> BigInt(32 - prefix)
    );
  }
  if (version === 6) {
    const value = ipv6ToBigInt(address);
    if (value === null) return true;
    const excluded: readonly [number, bigint][] = [
      [128, 0n], // unspecified
      [128, 1n], // loopback
      [7, 0xfc000000000000000000000000000000n], // unique local
      [10, 0xfe800000000000000000000000000000n], // link local
      [8, 0xff000000000000000000000000000000n], // multicast
      [96, 0xffff0000000000000000000000000000n] // IPv4-mapped; inspect resulting v4 below
    ];
    if (value >> 32n === 0xffffn) {
      const mapped = `::ffff:${[24, 16, 8, 0].map((shift) => Number((value >> BigInt(shift)) & 0xffn)).join(".")}`;
      return isBlockedIpAddress(mapped.slice(7));
    }
    return excluded.some(([prefix, network]) => inIpv6Range(value, prefix, network));
  }
  return true;
}

export function validateFetchUrl(input: string | URL): URL {
  let url: URL;
  try {
    url = input instanceof URL ? new URL(input.href) : new URL(input);
  } catch {
    throw new Error("URL must be absolute and valid");
  }
  if (!["http:", "https:"].includes(url.protocol))
    throw new Error("Only http and https URLs are allowed");
  if (url.username || url.password) throw new Error("URL credentials are not allowed");
  if (url.hash) throw new Error("URL fragments are not sent to servers");
  if (!ALLOWED_PORTS.has(url.port))
    throw new Error("Only HTTP and HTTPS default ports are allowed");
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith(".localhost")) {
    throw new Error("Local and metadata hostnames are not allowed");
  }
  if (isIP(hostname) && isBlockedIpAddress(hostname)) {
    throw new Error("Private, loopback, link-local, and metadata IP addresses are not allowed");
  }
  return url;
}

export type AddressResolver = (
  hostname: string
) => Promise<readonly { address: string; family: number }[]>;

export async function resolvePublicAddresses(
  hostname: string,
  resolver: AddressResolver = async (host) => dnsLookup(host, { all: true, verbatim: true })
): Promise<readonly { address: string; family: number }[]> {
  const bareHost = hostname.replace(/^\[|\]$/g, "");
  if (isIP(bareHost)) {
    if (isBlockedIpAddress(bareHost)) throw new Error("Resolved address is not public");
    return [{ address: bareHost, family: isIP(bareHost) }];
  }
  const addresses = await resolver(bareHost);
  if (addresses.length === 0) throw new Error("Hostname did not resolve to an address");
  if (addresses.some(({ address }) => isBlockedIpAddress(address))) {
    throw new Error("Hostname resolves to a non-public address");
  }
  return addresses;
}

function decodeBody(buffer: Buffer, contentType: string): string {
  const charset = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(buffer);
  } catch {
    return new TextDecoder("utf-8").decode(buffer);
  }
}

function responseText(response: IncomingMessage, maxBytes = MAX_DOWNLOAD_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        response.destroy(new Error("Response exceeds download limit"));
        return;
      }
      chunks.push(chunk);
    });
    response.once("end", () => resolve(Buffer.concat(chunks)));
    response.once("error", reject);
  });
}

export function createPinnedLookup(
  addresses: readonly { readonly address: string; readonly family: number }[]
): LookupFunction {
  let cursor = 0;
  return (_hostname, options, callback) => {
    const eligible =
      options.family === 4 || options.family === 6
        ? addresses.filter((address) => address.family === options.family)
        : addresses;
    if (eligible.length === 0) {
      callback(new Error("No public address available"), "", 0);
      return;
    }
    if (options.all) {
      callback(
        null,
        eligible.map((address) => ({ ...address }))
      );
      return;
    }
    const candidate = eligible[cursor % eligible.length]!;
    cursor += 1;
    callback(null, candidate.address, candidate.family);
  };
}

async function requestPinned(
  url: URL,
  signal: AbortSignal,
  timeoutMs: number,
  options: { method?: string; headers?: Readonly<Record<string, string>>; body?: string } = {}
): Promise<IncomingMessage> {
  const addresses = await resolvePublicAddresses(url.hostname);
  return new Promise((resolve, reject) => {
    const requestFn = url.protocol === "https:" ? httpsRequest : httpRequest;
    const request = requestFn(
      url,
      {
        method: options.method ?? "GET",
        signal,
        headers: {
          Accept:
            "text/markdown,text/html,text/plain,application/json,application/xml;q=0.9,*/*;q=0.1",
          "Accept-Encoding": "identity",
          "User-Agent": "SearchHub/0.1 (+https://github.com/wuxie0ne/search-hub)",
          ...(options.body === undefined
            ? {}
            : { "Content-Length": String(Buffer.byteLength(options.body)) }),
          ...options.headers
        },
        timeout: timeoutMs,
        lookup: createPinnedLookup(addresses)
      },
      resolve
    );
    request.once("timeout", () => request.destroy(new Error("Request timed out")));
    request.once("error", reject);
    request.end(options.body);
  });
}

export interface PublicHttpResponse {
  readonly url: string;
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly body: string;
}

export async function requestPublicHttp(
  input: string | URL,
  options: {
    method?: "GET" | "POST" | "PATCH" | "DELETE";
    headers?: Readonly<Record<string, string>>;
    body?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    maxBytes?: number;
  } = {}
): Promise<PublicHttpResponse> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const signal = options.signal ?? new AbortController().signal;
  let current = validateFetchUrl(input);
  const originalOrigin = current.origin;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const response = await requestPinned(current, signal, timeoutMs, {
      ...(options.method ? { method: options.method } : {}),
      ...(options.headers ? { headers: options.headers } : {}),
      ...(options.body === undefined ? {} : { body: options.body })
    });
    const statusCode = response.statusCode ?? 0;
    if ([301, 302, 303, 307, 308].includes(statusCode)) {
      const location = response.headers.location;
      response.resume();
      if (!location) throw new Error("Redirect response did not include a Location header");
      if (redirects === MAX_REDIRECTS) throw new Error("Too many redirects");
      const next = validateFetchUrl(new URL(location, current));
      if (next.origin !== originalOrigin) throw new Error("Cross-origin redirects are not allowed");
      await resolvePublicAddresses(next.hostname);
      current = next;
      continue;
    }
    const raw = await responseText(response, options.maxBytes);
    const headers: Record<string, string | readonly string[] | undefined> = {};
    for (const [name, value] of Object.entries(response.headers))
      headers[name.toLowerCase()] = value;
    return {
      url: current.href,
      statusCode,
      headers,
      body: decodeBody(raw, String(response.headers["content-type"] ?? "application/octet-stream"))
    };
  }
  throw new Error("Too many redirects");
}

export async function openPublicResponse(
  input: RequestInfo | URL,
  init: RequestInit = {}
): Promise<Response> {
  const request = input instanceof Request ? input : new Request(input, init);
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => {
    if (!["host", "content-length", "connection"].includes(name.toLowerCase()))
      headers[name] = value;
  });
  const method = request.method.toUpperCase();
  if (!["GET", "POST", "PATCH", "DELETE"].includes(method)) {
    throw new Error(`Unsupported public HTTP method ${method}`);
  }
  const body = method === "GET" || method === "HEAD" ? undefined : await request.text();
  let current = validateFetchUrl(request.url);
  const origin = current.origin;
  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
    const response = await requestPinned(current, request.signal, 120_000, {
      method,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { "Content-Length": String(Buffer.byteLength(body)) })
      },
      ...(body === undefined ? {} : { body })
    });
    if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
      const location = response.headers.location;
      response.resume();
      if (!location) throw new Error("Redirect response did not include a Location header");
      const next = validateFetchUrl(new URL(location, current));
      if (next.origin !== origin) throw new Error("Cross-origin redirects are not allowed");
      current = next;
      continue;
    }
    const responseHeaders = new Headers();
    for (const [name, value] of Object.entries(response.headers)) {
      if (Array.isArray(value)) for (const item of value) responseHeaders.append(name, item);
      else if (typeof value === "string") responseHeaders.set(name, value);
    }
    return new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, {
      status: response.statusCode ?? 500,
      headers: responseHeaders
    });
  }
  throw new Error("Too many redirects");
}

export async function publicFetch(
  input: RequestInfo | URL,
  init: RequestInit = {}
): Promise<Response> {
  return openPublicResponse(input, init);
}

function escapeMarkdown(text: string): string {
  return text
    .replace(/([\\`*_[\]<>])/g, "\\$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function htmlToSafeMarkdown(html: string): { title?: string; content: string } {
  const $ = load(html);
  $(
    "script,style,noscript,template,svg,iframe,object,embed,form,[hidden],[aria-hidden='true']"
  ).remove();
  const title = $("title").first().text().trim() || undefined;
  const root = $("article").first().length
    ? $("article").first()
    : $("main").first().length
      ? $("main").first()
      : $("body");
  const lines: string[] = [];
  root.find("h1,h2,h3,h4,h5,h6,p,li,pre,blockquote").each((_index, element) => {
    const node = $(element);
    const raw = node.text().replace(/\s+/g, " ").trim();
    if (!raw) return;
    if (/^h[1-6]$/i.test(element.tagName))
      lines.push(`${"#".repeat(Number(element.tagName[1]))} ${escapeMarkdown(raw)}`);
    else if (element.tagName.toLowerCase() === "li") lines.push(`- ${escapeMarkdown(raw)}`);
    else if (element.tagName.toLowerCase() === "pre")
      lines.push(`\n\`\`\`\n${node.text().trim()}\n\`\`\``);
    else if (element.tagName.toLowerCase() === "blockquote") lines.push(`> ${escapeMarkdown(raw)}`);
    else lines.push(escapeMarkdown(raw));
  });
  const content = lines.join("\n\n").trim() || escapeMarkdown(root.text());
  return { ...(title ? { title } : {}), content };
}

export interface FetchTextResult {
  readonly url: string;
  readonly title?: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly fetchedAt: string;
  readonly contentType: string;
}

export async function fetchPublicText(
  input: string,
  options: { maxCharacters: number; timeoutMs?: number; signal?: AbortSignal }
): Promise<FetchTextResult> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const signal = options.signal ?? new AbortController().signal;
  let current = validateFetchUrl(input);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const response = await requestPinned(current, signal, timeoutMs);
    if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
      const location = response.headers.location;
      response.resume();
      if (!location) throw new Error("Redirect response did not include a Location header");
      if (redirects === MAX_REDIRECTS) throw new Error("Too many redirects");
      current = validateFetchUrl(new URL(location, current));
      continue;
    }
    if ((response.statusCode ?? 500) < 200 || (response.statusCode ?? 500) >= 300) {
      response.resume();
      throw new Error(`Upstream returned HTTP ${response.statusCode ?? "unknown"}`);
    }
    const contentType = String(response.headers["content-type"] ?? "application/octet-stream");
    if (
      !/(text\/|application\/(?:json|xml|xhtml\+xml|markdown)|application\/[^;]+\+json)/i.test(
        contentType
      )
    ) {
      response.destroy();
      throw new Error(`Unsupported content type: ${contentType.split(";")[0]}`);
    }
    const text = decodeBody(await responseText(response), contentType);
    const extracted = /html|xhtml/i.test(contentType)
      ? htmlToSafeMarkdown(text)
      : { content: text.trim() };
    const content = extracted.content.slice(0, options.maxCharacters);
    return {
      url: current.href,
      ...(extracted.title ? { title: extracted.title } : {}),
      content,
      truncated: extracted.content.length > content.length,
      fetchedAt: new Date().toISOString(),
      contentType: contentType.split(";")[0] ?? "application/octet-stream"
    };
  }
  throw new Error("Too many redirects");
}
