export interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
  providers: string[];
  rrfScore?: number;
}

export interface SearchAttempt {
  provider: string;
  status: string;
  latencyMs: number;
  resultCount: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface SearchOutput {
  requestId: string;
  status: string;
  results: SearchResultItem[];
  providersUsed: string[];
  deduplicatedCount: number;
  cacheHit: boolean;
  latencyMs: number;
  ignoredFilters?: string[];
  unverifiedFreshnessCount?: number;
  attempts: SearchAttempt[];
}

export interface ProviderSummary {
  id: string;
  name: string;
  enabled: boolean;
  credentialMode: "required" | "optional";
  capabilities: string[];
}

export interface AdminProviderRow {
  id: string;
  name: string;
  enabled: boolean;
  credentialMode: "required" | "optional";
  capabilities: string[];
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

export function distinctDomainCount(results: readonly { url: string }[]): number {
  const domains = new Set<string>();
  for (const result of results) {
    const host = hostOf(result.url).toLowerCase();
    if (host) domains.add(host);
  }
  return domains.size;
}
