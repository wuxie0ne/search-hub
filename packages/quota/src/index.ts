export type QuotaSource = "official_api" | "local_estimate" | "manual" | "unknown";
export type QuotaConfidence = "verified" | "estimated" | "unknown";

export interface ProviderQuota {
  readonly remaining: number | null;
  readonly total: number | null;
  readonly unit: string;
  readonly source: QuotaSource;
  readonly confidence: QuotaConfidence;
  readonly resetAt?: string;
  readonly fetchedAt: string;
}

export interface LocalQuotaCount {
  readonly used: number;
  readonly limit: number | null;
  readonly unit: string;
}

export function localQuotaCount(count: LocalQuotaCount): ProviderQuota {
  return {
    remaining: count.limit === null ? null : Math.max(0, count.limit - count.used),
    total: count.limit,
    unit: count.unit,
    source: "local_estimate",
    confidence: count.limit === null ? "unknown" : "estimated",
    fetchedAt: new Date().toISOString()
  };
}

export function isExhausted(quota: ProviderQuota): boolean {
  return quota.remaining !== null && quota.remaining <= 0 && quota.confidence !== "unknown";
}
