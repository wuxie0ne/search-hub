import { z } from "zod";

import type { ProviderMetadata, SearchRequest } from "@searchhub/provider-contract";
import type { RankedSearchResult } from "@searchhub/ranking";

export const McpSearchParamsSchema = z.object({
  query: z.string().trim().min(1).max(2_000),
  intent: z.enum(["general", "news", "technical", "academic"]).default("general"),
  language: z.string().trim().min(2).max(35).optional(),
  region: z.string().trim().min(2).max(35).optional(),
  freshness: z.enum(["day", "week", "month", "year"]).optional(),
  max_results: z.number().int().min(1).max(50).default(10),
  strategy: z.enum(["auto", "fallback", "parallel", "single"]).default("auto"),
  providers: z.array(z.string()).max(10).default([]),
  include_domains: z.array(z.string()).max(20).default([]),
  exclude_domains: z.array(z.string()).max(20).default([]),
  min_results: z.number().int().min(0).max(100).default(1)
});
export type McpSearchParams = z.infer<typeof McpSearchParamsSchema>;

export interface McpSearchOutput {
  readonly results: readonly RankedSearchResult[];
  readonly providersUsed: readonly string[];
  readonly deduplicatedCount: number;
  readonly latencyMs: number;
  readonly cacheHit: boolean;
}

export interface McpFetchOutput {
  readonly url: string;
  readonly title?: string;
  readonly content: string;
  readonly provider: string;
  readonly fetchedAt: string;
  readonly truncated: boolean;
}

export interface McpProviderStatus {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly health: "healthy" | "degraded" | "unavailable" | "disabled" | "unconfigured" | "unknown";
  readonly capabilities: readonly string[];
  readonly lastSuccessAt?: string;
  readonly successRate?: number;
  readonly averageLatencyMs?: number;
  readonly quotaAvailable: boolean | null;
}

export interface SearchHubApplication {
  search(input: SearchRequest, requestId: string, signal?: AbortSignal): Promise<McpSearchOutput>;
  fetch(
    url: string,
    maxCharacters: number,
    requestId: string,
    signal?: AbortSignal
  ): Promise<McpFetchOutput>;
  capabilities(): Promise<{
    readonly providers: readonly ProviderMetadata[];
    readonly capabilities: readonly string[];
    readonly languages: readonly string[];
    readonly regions: readonly string[];
  }>;
  providerStatus(providerId?: string): Promise<readonly McpProviderStatus[]>;
}

export function toSearchRequest(input: McpSearchParams): SearchRequest {
  return {
    query: input.query,
    intent: input.intent,
    ...(input.language ? { language: input.language } : {}),
    ...(input.region ? { region: input.region } : {}),
    ...(input.freshness ? { freshness: input.freshness } : {}),
    maxResults: input.max_results,
    strategy: input.strategy,
    providers: input.providers,
    includeDomains: input.include_domains,
    excludeDomains: input.exclude_domains,
    minResults: input.min_results,
    cache: "default"
  };
}
