import { isIPv4 } from "node:net";
import { isBlockedIpAddress, validatePublicUrl } from "../security/public-url.js";
import { requestPublicHttp } from "../security/public-http.js";

export interface ProxyEndpoint {
  readonly address: string;
  readonly port: number;
}

export function validFeedUrl(value: string): boolean {
  try {
    const url = validatePublicUrl(value);
    return url.protocol === "https:" && !url.port && !url.hash;
  } catch {
    return false;
  }
}

export function parseFeed(text: string, limit = 100, publicOnly = false) {
  const endpoints = new Map<string, ProxyEndpoint>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^(?:http:\/\/)?([\d.]+):(\d{1,5})\/?$/.exec(line.trim());
    if (!match) continue;
    const address = match[1]!;
    const port = Number(match[2]);
    if (publicOnly && !publicPorts.has(port)) continue;
    if (!isIPv4(address) || isBlockedIpAddress(address) || port < 1 || port > 65535) continue;
    if (
      /^(?:192\.0\.(?:0|2)|192\.88\.99|198\.(?:18|19)\.\d+|198\.51\.100|203\.0\.113)\./.test(
        address
      )
    )
      continue;
    endpoints.set(`${address}:${port}`, { address, port });
    if (endpoints.size >= limit) break;
  }
  return endpoints;
}

export async function collectFeed(url: string, signal: AbortSignal) {
  if (!validFeedUrl(url)) throw new Error("Invalid proxy feed");
  const res = await requestPublicHttp({
    url,
    timeoutMs: 8_000,
    maxBytes: 256 * 1024,
    redirectLimit: 0,
    strictContentEncoding: true,
    signal,
    headers: { Accept: "text/plain" }
  });
  if (res.status !== 200) throw new Error("Proxy feed unavailable");
  return res.body.toString("utf8");
}

export const PUBLIC_INTERVAL_MS = 12 * 60 * 60 * 1000;
export const PUBLIC_SOURCES = [
  {
    name: "monosans",
    url: "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt"
  },
  {
    name: "IPLocate",
    url: "https://cdn.jsdelivr.net/gh/iplocate/free-proxy-list@main/protocols/http.txt"
  },
  {
    name: "Proxifly",
    url: "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/http/data.txt"
  },
  {
    name: "TheSpeedX",
    url: "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt"
  }
] as const;

export interface SourceResult {
  name: string;
  count: number;
  checked?: number | undefined;
  passed?: number | undefined;
}

export function sourceReport(results: SourceResult[]) {
  return PUBLIC_SOURCES.map(
    ({ name }) => results.find((s) => s.name === name) ?? { name, count: null }
  );
}

// Keep automatically sourced egress on conventional HTTP proxy ports.
const publicPorts = new Set([80, 443, 3128, 8000, 8080, 8081, 8082, 8090, 8181, 8443, 8888]);

export async function collectPublic(signal: AbortSignal, collect: typeof collectFeed) {
  const results = await Promise.all(
    PUBLIC_SOURCES.map(async ({ name, url }) => {
      try {
        const rows = parseFeed(await collect(url, signal), 12_000, true);
        return { name, count: rows.size, entries: rows.entries() };
      } catch {
        return { name, count: 0, entries: null };
      }
    })
  );
  signal.throwIfAborted();
  // The first source to contribute a unique candidate gets credit for its probe.
  const sources = results.map(({ name, count }) => ({ name, count, checked: 0, passed: 0 }));
  const owners = new Map<string, (typeof sources)[number]>();
  const candidates = new Map<string, ProxyEndpoint>();
  const longest = Math.max(...results.map((r) => r.count));
  for (let i = 0; i < longest; i++) {
    for (const [index, source] of results.entries()) {
      const next = source.entries?.next();
      if (!next || next.done || candidates.has(next.value[0])) continue;
      candidates.set(...next.value);
      owners.set(next.value[0], sources[index]!);
    }
  }
  return {
    candidates,
    sources,
    recordCheck(id: string, ok: boolean) {
      const owner = owners.get(id);
      if (!owner) return; // Retained endpoints can be absent from every current list.
      owner.checked++;
      if (ok) owner.passed++;
    }
  };
}
