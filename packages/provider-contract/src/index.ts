import { z } from "zod";

export const ProviderCapabilitySchema = z.enum([
  "web_search",
  "news_search",
  "academic_search",
  "image_search",
  "shopping_search",
  "maps_search",
  "extract",
  "crawl",
  "research"
]);
export type ProviderCapability = z.infer<typeof ProviderCapabilitySchema>;

export const CredentialModeSchema = z.enum(["required", "optional", "anonymous_only"]);
export type CredentialMode = z.infer<typeof CredentialModeSchema>;

export const ProtocolSchema = z.enum(["rest", "mcp", "mixed"]);
export type ProviderProtocol = z.infer<typeof ProtocolSchema>;

export const ProviderImplementationStatusSchema = z.enum([
  "planned",
  "implemented",
  "simulated",
  "live_verified",
  "degraded",
  "deprecated"
]);
export type ProviderImplementationStatus = z.infer<typeof ProviderImplementationStatusSchema>;

export const SupportedFiltersSchema = z
  .object({
    language: z.boolean(),
    region: z.boolean(),
    freshness: z.boolean(),
    includeDomains: z.boolean(),
    excludeDomains: z.boolean(),
    pagination: z.boolean()
  })
  .strict();
export type SupportedFilters = z.infer<typeof SupportedFiltersSchema>;

export const ProviderMetadataSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    name: z.string().min(1),
    description: z.string().min(1),
    credentialMode: CredentialModeSchema,
    capabilities: z.array(ProviderCapabilitySchema).min(1),
    supportedFilters: SupportedFiltersSchema,
    maxResults: z.number().int().positive(),
    protocol: ProtocolSchema,
    implementationStatus: ProviderImplementationStatusSchema,
    website: z.url().optional(),
    documentationUrl: z.url().optional(),
    signupUrl: z.url().optional()
  })
  .strict();
export type ProviderMetadata = z.infer<typeof ProviderMetadataSchema>;

export const FreshnessSchema = z.enum(["day", "week", "month", "year"]);
export type Freshness = z.infer<typeof FreshnessSchema>;

export const SearchIntentSchema = z.enum(["general", "news", "technical", "academic"]);
export type SearchIntent = z.infer<typeof SearchIntentSchema>;

const domainSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .transform((value) => value.toLowerCase().replace(/^\.*/, ""))
  .refine((value) => !value.includes("://") && !value.includes("/") && !value.includes(":"), {
    message: "Expected a hostname without a protocol, path, or port"
  });

export const ProviderSearchInputSchema = z
  .object({
    query: z.string().trim().min(1).max(2_000),
    intent: SearchIntentSchema.default("general"),
    language: z.string().trim().min(2).max(35).optional(),
    region: z.string().trim().min(2).max(35).optional(),
    freshness: FreshnessSchema.optional(),
    maxResults: z.number().int().min(1).max(100).default(10),
    includeDomains: z.array(domainSchema).max(20).default([]),
    excludeDomains: z.array(domainSchema).max(20).default([]),
    page: z.number().int().min(1).max(100).optional()
  })
  .strict()
  .refine(
    (value) => value.includeDomains.every((domain) => !value.excludeDomains.includes(domain)),
    { message: "A domain cannot be both included and excluded", path: ["excludeDomains"] }
  );
export type ProviderSearchInput = z.infer<typeof ProviderSearchInputSchema>;

export const ProviderConfigSchema = z
  .object({
    baseUrl: z.url().optional(),
    settings: z.record(z.string(), z.unknown()).default({}),
    timeoutMs: z.number().int().min(500).max(120_000).default(10_000)
  })
  .strict();
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export interface ProviderContext {
  readonly credential?: string;
  readonly credentialType?: string;
  readonly endpoint?: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly requestId: string;
}

export interface ProviderSearchResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly content?: string;
  readonly publishedAt?: string;
  readonly author?: string;
  readonly providerScore?: number;
  readonly language?: string;
  readonly rawMetadata?: Readonly<Record<string, unknown>>;
}

export interface ProviderSearchResponse {
  readonly results: readonly ProviderSearchResult[];
  readonly rawResultCount: number;
  readonly quotaConsumed?: number;
  readonly quotaUnit?: string;
  readonly estimatedCost?: number;
  readonly credentialId?: string;
}

export interface ProviderExtractInput {
  readonly url: string;
  readonly maxCharacters: number;
}

export interface ProviderExtractResponse {
  readonly url: string;
  readonly title?: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly fetchedAt: string;
}

export interface ProviderQuota {
  readonly remaining: number | null;
  readonly total: number | null;
  readonly unit: string;
  readonly source: "official_api" | "local_estimate" | "manual" | "unknown";
  readonly confidence: "verified" | "estimated" | "unknown";
  readonly resetAt?: string;
  readonly fetchedAt: string;
}

export interface ProviderHealth {
  readonly ok: boolean;
  readonly checkedAt: string;
  readonly latencyMs?: number;
  readonly message?: string;
}

export interface ValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

export const ProviderErrorCodeSchema = z.enum([
  "invalid_credential",
  "forbidden",
  "quota_exhausted",
  "rate_limited",
  "timeout",
  "upstream_unavailable",
  "invalid_response",
  "unsupported_filter",
  "bad_request",
  "aborted",
  "configuration",
  "network",
  "unknown"
]);
export type ProviderErrorCode = z.infer<typeof ProviderErrorCodeSchema>;

export interface ProviderFailure {
  readonly code: ProviderErrorCode;
  readonly message: string;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;
  readonly retryable: boolean;
  readonly affectsCredential: boolean;
}

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly httpStatus: number | undefined;
  readonly retryAfterMs: number | undefined;
  readonly retryable: boolean;
  readonly affectsCredential: boolean;

  constructor(failure: ProviderFailure, options?: ErrorOptions) {
    super(failure.message, options);
    this.name = "ProviderError";
    this.code = failure.code;
    this.httpStatus = failure.httpStatus;
    this.retryAfterMs = failure.retryAfterMs;
    this.retryable = failure.retryable;
    this.affectsCredential = failure.affectsCredential;
  }

  toFailure(): ProviderFailure {
    return {
      code: this.code,
      message: this.message,
      ...(this.httpStatus === undefined ? {} : { httpStatus: this.httpStatus }),
      ...(this.retryAfterMs === undefined ? {} : { retryAfterMs: this.retryAfterMs }),
      retryable: this.retryable,
      affectsCredential: this.affectsCredential
    };
  }
}

export interface ProviderAdapter {
  readonly metadata: ProviderMetadata;

  validateConfig(config: ProviderConfig): Promise<ValidationResult>;

  search(input: ProviderSearchInput, context: ProviderContext): Promise<ProviderSearchResponse>;

  extract?(input: ProviderExtractInput, context: ProviderContext): Promise<ProviderExtractResponse>;

  getQuota?(context: ProviderContext): Promise<ProviderQuota>;

  healthCheck?(context: ProviderContext): Promise<ProviderHealth>;
}

export const SearchStrategySchema = z.enum(["auto", "fallback", "parallel", "single"]);
export type SearchStrategy = z.infer<typeof SearchStrategySchema>;

export const SearchRequestSchema = z
  .object({
    query: z.string().trim().min(1).max(2_000),
    intent: SearchIntentSchema.default("general"),
    language: z.string().trim().min(2).max(35).optional(),
    region: z.string().trim().min(2).max(35).optional(),
    freshness: FreshnessSchema.optional(),
    maxResults: z.number().int().min(1).max(50).default(10),
    strategy: SearchStrategySchema.default("auto"),
    providers: z
      .array(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/))
      .max(10)
      .default([]),
    includeDomains: z.array(domainSchema).max(20).default([]),
    excludeDomains: z.array(domainSchema).max(20).default([]),
    minResults: z.number().int().min(0).max(100).default(1),
    cache: z.enum(["default", "bypass", "refresh"]).default("default")
  })
  .strict()
  .superRefine((value, context) => {
    if (value.strategy === "single" && value.providers.length !== 1) {
      context.addIssue({
        code: "custom",
        path: ["providers"],
        message: "single strategy requires exactly one provider"
      });
    }
  });
export type SearchRequest = z.infer<typeof SearchRequestSchema>;

export const UnifiedSearchResultSchema = z
  .object({
    id: z.string().min(1),
    title: z.string(),
    url: z.url().refine((value) => ["http:", "https:"].includes(new URL(value).protocol)),
    snippet: z.string(),
    content: z.string().optional(),
    publishedAt: z.iso.datetime({ offset: true }).optional(),
    author: z.string().optional(),
    domain: z.string().optional(),
    provider: z.string(),
    providerRank: z.number().int().positive(),
    providerScore: z.number().optional(),
    normalizedScore: z.number().optional(),
    language: z.string().optional(),
    rawMetadata: z.record(z.string(), z.unknown()).optional()
  })
  .strict();
export type UnifiedSearchResult = z.infer<typeof UnifiedSearchResultSchema>;
