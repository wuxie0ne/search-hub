import { z } from "zod";

export const ProviderCapabilitySchema = z.enum([
  "web_search",
  "news_search",
  "academic_search",
  "extract",
  "research"
]);
export type ProviderCapability = z.infer<typeof ProviderCapabilitySchema>;

export const SearchStrategySchema = z.enum(["auto", "fallback", "parallel", "single"]);
export type SearchStrategy = z.infer<typeof SearchStrategySchema>;

export const SearchIntentSchema = z.enum(["general", "news", "academic"]);
export type SearchIntent = z.infer<typeof SearchIntentSchema>;

export const FreshnessSchema = z.enum(["day", "week", "month", "year"]);
export type Freshness = z.infer<typeof FreshnessSchema>;

export interface SupportedFilters {
  readonly language: boolean;
  readonly region: boolean;
  readonly freshness: boolean;
  readonly includeDomains: boolean;
  readonly excludeDomains: boolean;
}

export interface ProviderMetadata {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly credentialMode: "required" | "optional";
  readonly capabilities: readonly ProviderCapability[];
  readonly supportedFilters: SupportedFilters;
  readonly anonymousSupportedFilters?: SupportedFilters;
  readonly maxResults: number;
  readonly website: string;
  readonly defaultEndpoint: string;
}

export const SearchRequestSchema = z
  .object({
    query: z.string().trim().min(1).max(2_000),
    strategy: SearchStrategySchema.default("auto"),
    providers: z.array(z.string().trim().min(1)).max(10).default([]),
    intent: SearchIntentSchema.default("general"),
    maxResults: z.number().int().min(1).max(50).default(10),
    minResults: z.number().int().min(0).max(50).default(1),
    language: z.string().trim().min(2).max(16).optional(),
    region: z.string().trim().min(2).max(16).optional(),
    freshness: FreshnessSchema.optional(),
    includeDomains: z.array(z.string().trim().min(1)).max(20).default([]),
    excludeDomains: z.array(z.string().trim().min(1)).max(20).default([]),
    includeContent: z.boolean().default(false),
    strictFilters: z.boolean().default(false)
  })
  .strict();

export type SearchRequest = z.infer<typeof SearchRequestSchema>;

export const FetchRequestSchema = z
  .object({
    url: z.url(),
    maxCharacters: z.number().int().min(200).max(100_000).default(12_000),
    offset: z.number().int().min(0).default(0),
    pages: z
      .string()
      .regex(/^[1-9]\d{0,4}(?:-[1-9]\d{0,4})?$/)
      .optional()
      .describe("PDF page or inclusive range, up to 20 pages"),
    query: z.string().trim().min(1).max(300).optional(),
    section: z.string().trim().min(1).max(300).optional(),
    extract: z.enum(["tables", "codeBlocks", "links"]).optional(),
    includeImages: z
      .boolean()
      .optional()
      .describe("Attach up to four photos for X status URLs. Use for visual context."),
    discover: z.boolean().optional(),
    discoveryQuery: z.string().trim().min(1).max(300).optional(),
    refresh: z.boolean().optional(),
    find: z.string().trim().min(1).max(200).optional(),
    maxMatches: z.number().int().min(1).max(20).optional(),
    contextCharacters: z.number().int().min(0).max(2000).optional(),
    startLine: z.number().int().min(1).max(2000000).optional(),
    endLine: z.number().int().min(1).max(2000000).optional(),
    headingsOnly: z
      .boolean()
      .default(false)
      .describe(
        "Return only the Markdown headings and their offsets. Pagination parameters are ignored in this mode."
      )
  })
  .strict();

export type FetchRequest = z.infer<typeof FetchRequestSchema>;

export type SourceKind = "official" | "repository" | "community" | "aggregator" | "other";
export interface SearchResult {
  readonly sourceKind?: SourceKind;
  readonly title: string;
  readonly url: string;
  readonly normalizedUrl: string;
  readonly snippet: string;
  readonly content?: string;
  readonly publishedAt?: string;
  readonly author?: string;
  readonly score?: number;
  readonly rrfScore?: number;
  readonly providers: readonly string[];
}

export interface ProviderResultItem {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly content?: string | undefined;
  readonly publishedAt?: string | undefined;
  readonly author?: string | undefined;
  readonly score?: number | undefined;
}

export type FailureCode =
  | "invalid_credential"
  | "quota_exhausted"
  | "forbidden"
  | "rate_limited"
  | "timeout"
  | "upstream_unavailable"
  | "bad_response"
  | "unsupported_filters"
  | "configuration"
  | "network_error"
  | "unknown";

export interface ProviderFailure {
  readonly code: FailureCode;
  readonly message: string;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;
  readonly retryable: boolean;
  readonly affectsCredential: boolean;
}

export class ProviderError extends Error {
  readonly failure: ProviderFailure;
  constructor(failure: ProviderFailure) {
    super(failure.message);
    this.name = "ProviderError";
    this.failure = failure;
  }
}

export interface AttemptRecord {
  readonly phase?: "primary" | "earlyFallback" | "fallback" | "relaxed" | "quality" | "refinement";
  readonly startMs?: number;
  readonly calls?: number;
  readonly cancelReason?: "enoughResults" | "followUpDeadline" | "aborted";
  readonly refinement?: boolean;
  readonly provider: string;
  readonly credentialId?: string;
  readonly status: "success" | "empty" | "failure" | "timeout" | "skipped";
  readonly latencyMs: number;
  readonly resultCount: number;
  readonly errorCode?: FailureCode;
  readonly errorMessage?: string;
}

export interface SearchResponse {
  readonly dedupHit?: boolean;
  readonly searchId?: string;
  readonly requestId: string;
  readonly status: "success" | "partial" | "empty";
  readonly results: readonly SearchResult[];
  readonly providersUsed: readonly string[];
  readonly deduplicatedCount: number;
  readonly cacheHit: boolean;
  readonly latencyMs: number;
  readonly ignoredFilters?: readonly string[];
  readonly unverifiedFreshnessCount?: number;
  readonly attempts: readonly AttemptRecord[];
}

export type FetchPayloadKind = "html" | "text" | "markdown" | "json" | "pdf" | "binary";

export interface FetchQualityNote {
  readonly code: string;
  readonly message: string;
  readonly htmlBytes?: number;
  readonly extractedChars?: number;
  readonly retryAfterSec?: number;
}

export type PostImage =
  { url: string; mimeType: string; data: string } | { url: string; error: "image_unavailable" };
export interface FetchedPage {
  readonly mirror?: string;
  readonly imageUrls?: readonly string[];
  readonly url: string;
  readonly title?: string;
  readonly publishedAt?: string;
  readonly content: string;
  readonly contentType?: string;
  readonly kind: Exclude<FetchPayloadKind, "binary">;
  readonly pagesRead?: readonly number[];
  readonly pageCount?: number;
  readonly qualityNotes?: readonly FetchQualityNote[];
  readonly fetchedAt: string;
}

export interface FetchHeading {
  readonly level: number;
  readonly text: string;
  readonly offset: number;
}

export interface FetchResponse extends FetchedPage {
  readonly images?: readonly PostImage[];
  readonly offset: number;
  readonly totalLength: number;
  readonly truncated: boolean;
  readonly nextOffset: number | null;
  readonly cacheHit: boolean;
  readonly matches?: readonly { offset: number; content: string; heading?: string }[];
  readonly headings?: readonly FetchHeading[];
  readonly headingsTruncated?: boolean;
}

export const ApiScopeSchema = z.enum(["search:read", "fetch:read", "providers:read"]);
export type ApiScope = z.infer<typeof ApiScopeSchema>;

export const SearchContentSchema = z
  .object({
    searchId: z.string().min(1).max(128),
    resultIndex: z.number().int().min(1).max(100),
    maxCharacters: FetchRequestSchema.shape.maxCharacters,
    offset: FetchRequestSchema.shape.offset
  })
  .strict();
export type SearchContentRequest = z.infer<typeof SearchContentSchema>;
