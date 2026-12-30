import { load } from "cheerio";
import type { ProviderMetadata, ProviderResultItem, SearchRequest } from "../../core/types.js";
import { ProviderError } from "../../core/types.js";
import { requestPublicHttp } from "../../security/ssrf.js";
import {
  assertSupportedFilters,
  parseRetryAfter,
  resolveEndpoint,
  type ProviderAdapter,
  type ProviderContext,
  type ProviderSearchOutput
} from "../base.js";

const FRESHNESS = { day: "d", week: "w", month: "m", year: "y" } as const;
const REGION_KL: Record<string, string> = {
  us: "us-en",
  uk: "uk-en",
  gb: "uk-en",
  cn: "cn-zh",
  tw: "tw-tzh",
  hk: "hk-tzh",
  jp: "jp-jp",
  kr: "kr-kr",
  de: "de-de",
  fr: "fr-fr",
  es: "es-es",
  it: "it-it",
  ru: "ru-ru",
  br: "br-pt",
  ca: "ca-en",
  au: "au-en",
  in: "in-en",
  sg: "sg-en"
};

function resolveDdgRegion(region: string, language?: string): string {
  const r = region.trim().toLowerCase();
  if (REGION_KL[r]) return REGION_KL[r];
  if (r.includes("-")) return r;
  const lang = language?.trim().toLowerCase();
  return `${r}-${lang || "en"}`;
}

export const duckduckgoMetadata: ProviderMetadata = {
  id: "duckduckgo",
  name: "DuckDuckGo",
  description: "Keyless HTML SERP search fallback (no API key required)",
  credentialMode: "optional",
  capabilities: ["web_search"],
  supportedFilters: {
    language: false,
    region: true,
    freshness: true,
    includeDomains: true,
    excludeDomains: true
  },
  maxResults: 20,
  website: "https://duckduckgo.com",
  defaultEndpoint: "https://html.duckduckgo.com/html/"
};

export type HtmlFetcher = (input: {
  proxy?: NonNullable<ProviderContext["proxy"]>;
  url: string;
  timeoutMs: number;
  signal: AbortSignal;
}) => Promise<{ status: number; text: string; retryAfterMs?: number }>;

const defaultHtmlFetcher: HtmlFetcher = async (input) => {
  const res = await requestPublicHttp({
    ...(input.proxy ? { proxy: input.proxy } : {}),
    url: input.url,
    method: "GET",
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; SearchHub/0.2; +https://github.com/searchhub)",
      Accept: "text/html,application/xhtml+xml"
    },
    timeoutMs: input.timeoutMs,
    signal: input.signal
  });
  const retryAfterMs = parseRetryAfter(res.headers["retry-after"]);
  return {
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    status: res.status,
    text: res.body.toString("utf8")
  };
};

function decodeDuckUrl(href: string): string {
  try {
    const parsed = new URL(href, "https://duckduckgo.com");
    const uddg = parsed.searchParams.get("uddg");
    if (uddg) return uddg;
    return parsed.toString();
  } catch {
    return href;
  }
}

export class DuckDuckGoAdapter implements ProviderAdapter {
  readonly metadata = duckduckgoMetadata;
  readonly #fetcher: HtmlFetcher;

  constructor(fetcher: HtmlFetcher = defaultHtmlFetcher) {
    this.#fetcher = fetcher;
  }

  async search(input: SearchRequest, context: ProviderContext): Promise<ProviderSearchOutput> {
    assertSupportedFilters(this.metadata, input);
    const includeExpr =
      input.includeDomains.length === 1
        ? [`site:${input.includeDomains[0]}`]
        : input.includeDomains.length > 1
          ? [`(${input.includeDomains.map((d) => `site:${d}`).join(" OR ")})`]
          : [];
    const query = [
      input.query,
      ...includeExpr,
      ...input.excludeDomains.map((d) => `-site:${d}`)
    ].join(" ");

    const url = new URL(resolveEndpoint(context.endpoint, this.metadata.defaultEndpoint));
    url.searchParams.set("q", query);
    if (input.region) url.searchParams.set("kl", resolveDdgRegion(input.region, input.language));
    if (input.freshness) url.searchParams.set("df", FRESHNESS[input.freshness]);

    let res: { status: number; text: string; retryAfterMs?: number };
    try {
      res = await this.#fetcher({
        url: url.href,
        timeoutMs: context.timeoutMs,
        ...(context.proxy ? { proxy: context.proxy } : {}),
        signal: context.signal
      });
    } catch (error) {
      throw new ProviderError({
        code: "network_error",
        message: error instanceof Error ? error.message : "DuckDuckGo request failed",
        retryable: true,
        affectsCredential: false
      });
    }

    if (res.status === 429 || res.status === 403 || res.status === 202) {
      throw new ProviderError({
        code: "rate_limited",
        ...(res.retryAfterMs !== undefined ? { retryAfterMs: res.retryAfterMs } : {}),
        message: `DuckDuckGo returned HTTP ${res.status}`,
        httpStatus: res.status,
        retryable: true,
        affectsCredential: false
      });
    }
    if (res.status < 200 || res.status >= 300) {
      throw new ProviderError({
        code: "upstream_unavailable",
        message: `DuckDuckGo HTTP ${res.status}`,
        httpStatus: res.status,
        retryable: true,
        affectsCredential: false
      });
    }

    const $ = load(res.text);
    const items: ProviderResultItem[] = [];
    $(".result").each((_, el) => {
      const link = $(el).find("a.result__a").first();
      const rawHref = link.attr("href");
      if (!rawHref) return;
      const targetUrl = decodeDuckUrl(rawHref);
      if (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://")) return;
      const title = link.text().trim() || targetUrl;
      const snippet = $(el).find(".result__snippet").first().text().trim();
      items.push({ title, url: targetUrl, snippet });
    });

    return { items: items.slice(0, input.maxResults), rawCount: items.length };
  }
}
