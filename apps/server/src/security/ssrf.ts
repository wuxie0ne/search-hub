import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readability } from "@mozilla/readability";
import { load } from "cheerio";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";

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
    return blocked.some(([prefix, net]) => val >> BigInt(32 - prefix) === net >> BigInt(32 - prefix));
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
    if (blocked.some(([prefix, net]) => val >> BigInt(128 - prefix) === net >> BigInt(128 - prefix))) {
      return true;
    }
    const v4MappedPrefix = 0xffffn << 32n;
    if ((val >> 32n) === 0xffffn || (val & ~0xffffffffn) === v4MappedPrefix) {
      const v4 = `${(val >> 24n) & 0xffn}.${(val >> 16n) & 0xffn}.${(val >> 8n) & 0xffn}.${val & 0xffn}`;
      return isBlockedIpAddress(v4);
    }
    return false;
  }
  return true;
}

export function validatePublicUrl(input: string | URL): URL {
  const url = typeof input === "string" ? new URL(input) : new URL(input.toString());
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http and https URLs are allowed");
  }
  if (url.username || url.password) {
    throw new Error("URLs with embedded credentials are not allowed");
  }
  if (!ALLOWED_PORTS.has(url.port)) {
    throw new Error("Only standard HTTP/HTTPS ports (80, 443) are allowed");
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || BLOCKED_HOSTS.has(host) || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Blocked target hostname");
  }
  if (isIP(host) && isBlockedIpAddress(host)) {
    throw new Error("Blocked private or reserved IP address");
  }
  return url;
}

async function resolvePublicIp(hostname: string): Promise<{ address: string; family: 4 | 6 }> {
  const bare = hostname.replace(/^\[|\]$/g, "");
  const ipVer = isIP(bare);
  if (ipVer === 4 || ipVer === 6) {
    if (isBlockedIpAddress(bare)) throw new Error("Blocked private or reserved IP address");
    return { address: bare, family: ipVer };
  }
  const records = await dnsLookup(bare, { all: true, verbatim: true });
  const safe = records.find((r) => !isBlockedIpAddress(r.address));
  if (!safe) throw new Error("Target host resolved to a blocked IP address");
  return { address: safe.address, family: safe.family === 6 ? 6 : 4 };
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
  signal?: AbortSignal;
}): Promise<HttpResult> {
  let current = validatePublicUrl(options.url);
  const maxBytes = options.maxBytes ?? 8 * 1024 * 1024;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const resolved = await resolvePublicIp(current.hostname);
    const lookup: LookupFunction = (_host, opts, cb) => {
      if (opts && typeof opts === "object" && opts.all) {
        (cb as unknown as (err: null, addresses: Array<{ address: string; family: number }>) => void)(
          null,
          [{ address: resolved.address, family: resolved.family }]
        );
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
          headers: options.headers,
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
      if (redirects === MAX_REDIRECTS) throw new Error("Too many redirects");
      current = validatePublicUrl(new URL(res.headers.location, current));
      continue;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of res) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        res.destroy();
        throw new Error(`Response exceeded ${maxBytes} bytes limit`);
      }
      chunks.push(buf);
    }
    return {
      status: res.statusCode ?? 500,
      url: current.toString(),
      headers: res.headers,
      body: Buffer.concat(chunks)
    };
  }
  throw new Error("Too many redirects");
}

export function htmlToCleanMarkdown(rawHtml: string, url: string): { title?: string; markdown: string } {
  let extractedTitle: string | undefined;
  let contentHtml = rawHtml;
  try {
    const { document } = parseHTML(rawHtml);
    Object.defineProperty(document, "baseURI", { value: url, configurable: true });
    const article = new Readability(document as unknown as Document, { keepClasses: true }).parse();
    if (article?.content) {
      contentHtml = article.content;
      if (article.title?.trim()) extractedTitle = article.title.trim();
    }
  } catch {
    // Fall back to direct Cheerio sanitization when Readability cannot parse
  }

  const $ = load(contentHtml);
  if (!extractedTitle) {
    extractedTitle = $("title").first().text().trim() || undefined;
  }
  $(
    "script, style, noscript, iframe, svg, nav, footer, header, aside, .ads, .cookie-banner, [role='navigation'], [role='banner'], [role='contentinfo']"
  ).remove();

  $("*").each((_, el) => {
    const attribs = (el as { attribs?: Record<string, string> }).attribs;
    if (!attribs) return;
    for (const attr of Object.keys(attribs)) {
      if (attr === "class" && attribs[attr]?.includes("language-")) continue;
      if (attr === "href" || attr === "src") continue;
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
  turndown.addRule("noEmptyLinks", {
    filter: (node) => node.nodeName === "A" && !node.getAttribute("href"),
    replacement: (content) => content
  });

  const markdown = turndown
    .turndown($.html())
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    ...(extractedTitle ? { title: extractedTitle } : {}),
    markdown
  };
}

export async function fetchPublicText(
  url: string,
  options: { maxCharacters: number; timeoutMs: number; signal?: AbortSignal }
): Promise<{ url: string; title?: string; content: string; truncated: boolean; fetchedAt: string }> {
  const res = await requestPublicHttp({
    url,
    method: "GET",
    headers: {
      "User-Agent": "SearchHub/0.2 (+https://github.com/searchhub)",
      Accept: "text/html, text/plain, text/markdown, application/json;q=0.9"
    },
    timeoutMs: options.timeoutMs,
    maxBytes: 2 * 1024 * 1024,
    ...(options.signal ? { signal: options.signal } : {})
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Upstream returned HTTP ${res.status}`);
  }
  const contentType = String(res.headers["content-type"] ?? "").toLowerCase();
  const raw = res.body.toString("utf8");
  let title: string | undefined;
  let text = raw;
  if (contentType.includes("html") || /^\s*<!doctype html|^\s*<html/i.test(raw)) {
    const converted = htmlToCleanMarkdown(raw, res.url);
    title = converted.title;
    text = converted.markdown;
  }
  const truncated = text.length > options.maxCharacters;
  return {
    url: res.url,
    ...(title ? { title } : {}),
    content: text.slice(0, options.maxCharacters),
    truncated,
    fetchedAt: new Date().toISOString()
  };
}
