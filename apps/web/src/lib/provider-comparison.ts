import {
  distinctDomainCount,
  type ProviderSummary,
  type SearchOutput,
  type SearchResultItem
} from "./search";
import { estimateTokens } from "./fetch-workbench";

export type RequestImpl = (path: string, init?: RequestInit) => Promise<unknown>;

export interface ComparisonEntry {
  provider: string;
  label: string;
  ok: boolean;
  latencyMs: number;
  serverLatencyMs: number | null;
  cacheHit: boolean;
  resultCount: number;
  distinctDomains: number;
  estimatedTokens: number;
  results: SearchResultItem[];
  errorMessage: string | null;
}

export interface CompareProvidersOptions {
  query: string;
  providers: readonly ProviderSummary[];
  maxResults: number;
  requestImpl: RequestImpl;
  now?: () => number;
}

export const MAX_COMPARE_PROVIDERS = 4;
export const COMPARE_ENDPOINT = "/api/admin/v1/search/playground";

export async function compareProviders(
  options: CompareProvidersOptions
): Promise<ComparisonEntry[]> {
  const query = options.query.trim();
  const selected = options.providers.slice(0, MAX_COMPARE_PROVIDERS);
  if (!query || selected.length === 0) return [];

  const now = options.now ?? (() => performance.now());
  const maxResults = Math.min(50, Math.max(1, Math.round(options.maxResults)));

  return Promise.all(
    selected.map(async (provider): Promise<ComparisonEntry> => {
      const startedAt = now();
      try {
        const payload = await options.requestImpl(COMPARE_ENDPOINT, {
          method: "POST",
          body: JSON.stringify({
            query,
            strategy: "single",
            maxResults,
            providers: [provider.id]
          })
        });
        const output = payload as SearchOutput;
        const results = Array.isArray(output.results) ? output.results : [];
        return {
          provider: provider.id,
          label: provider.name,
          ok: true,
          latencyMs: Math.max(0, Math.round(now() - startedAt)),
          serverLatencyMs: typeof output.latencyMs === "number" ? output.latencyMs : null,
          cacheHit: output.cacheHit === true,
          resultCount: results.length,
          distinctDomains: distinctDomainCount(results),
          estimatedTokens: estimateTokens(
            results.map((item) => `${item.title}\n${item.snippet}`).join("\n")
          ),
          results,
          errorMessage: null
        };
      } catch (error) {
        return {
          provider: provider.id,
          label: provider.name,
          ok: false,
          latencyMs: Math.max(0, Math.round(now() - startedAt)),
          serverLatencyMs: null,
          cacheHit: false,
          resultCount: 0,
          distinctDomains: 0,
          estimatedTokens: 0,
          results: [],
          errorMessage: error instanceof Error ? error.message : "请求失败"
        };
      }
    })
  );
}
