import { lookup as dnsLookup } from "node:dns/promises";
import { addAbortListener } from "node:events";
import { isIP } from "node:net";
import { FetchError } from "./fetch-diagnostics.js";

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

export async function resolvePublicIp(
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
