import { z } from "zod";

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  if (p < 0 || p > 1) throw new Error("Percentile must be between 0 and 1");
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.max(0, Math.ceil(sorted.length * p) - 1);
  return sorted[index] ?? 0;
}

export function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

export interface AttemptMetric {
  readonly status: "success" | "empty" | "failure" | "timeout" | "skipped";
  readonly latencyMs: number;
  readonly resultCount: number;
  readonly validUrlCount: number;
  readonly rawResultCount: number;
}

export interface SearchQualityStats {
  readonly requestCount: number;
  readonly apiSuccessRate: number;
  readonly nonEmptyRate: number;
  readonly validUrlRate: number;
  readonly averageResults: number;
  readonly duplicateRate: number;
  readonly averageLatencyMs: number;
  readonly p50LatencyMs: number;
  readonly p95LatencyMs: number;
  readonly p99LatencyMs: number;
}

export function aggregateAttempts(attempts: readonly AttemptMetric[]): SearchQualityStats {
  if (attempts.length === 0) {
    return {
      requestCount: 0,
      apiSuccessRate: 0,
      nonEmptyRate: 0,
      validUrlRate: 0,
      averageResults: 0,
      duplicateRate: 0,
      averageLatencyMs: 0,
      p50LatencyMs: 0,
      p95LatencyMs: 0,
      p99LatencyMs: 0
    };
  }
  const successes = attempts.filter(
    (attempt) => attempt.status === "success" || attempt.status === "empty"
  ).length;
  const nonEmpty = attempts.filter((attempt) => attempt.resultCount > 0).length;
  const raw = attempts.reduce((sum, attempt) => sum + attempt.rawResultCount, 0);
  const valid = attempts.reduce((sum, attempt) => sum + attempt.validUrlCount, 0);
  const returned = attempts.reduce((sum, attempt) => sum + attempt.resultCount, 0);
  const latencies = attempts.map((attempt) => attempt.latencyMs);
  return {
    requestCount: attempts.length,
    apiSuccessRate: successes / attempts.length,
    nonEmptyRate: nonEmpty / attempts.length,
    validUrlRate: raw === 0 ? 0 : valid / raw,
    averageResults: mean(attempts.map((attempt) => attempt.resultCount)),
    duplicateRate: valid === 0 ? 0 : Math.max(0, valid - returned) / valid,
    averageLatencyMs: mean(latencies),
    p50LatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    p99LatencyMs: percentile(latencies, 0.99)
  };
}

export const EvaluationQuerySchema = z.object({
  query: z.string().min(1),
  relevantUrls: z.array(z.url()).min(1),
  gradedRelevance: z.record(z.string(), z.number().nonnegative()).optional(),
  annotations: z.record(z.string(), z.string()).optional()
});
export type EvaluationQuery = z.infer<typeof EvaluationQuerySchema>;

export function precisionAtK(
  returnedUrls: readonly string[],
  relevantUrls: readonly string[],
  k: number
): number {
  if (k <= 0) throw new Error("k must be positive");
  const relevant = new Set(relevantUrls);
  return returnedUrls.slice(0, k).filter((url) => relevant.has(url)).length / k;
}

export function reciprocalRank(
  returnedUrls: readonly string[],
  relevantUrls: readonly string[]
): number {
  const relevant = new Set(relevantUrls);
  const index = returnedUrls.findIndex((url) => relevant.has(url));
  return index < 0 ? 0 : 1 / (index + 1);
}

export function ndcgAtK(
  returnedUrls: readonly string[],
  grades: Readonly<Record<string, number>>,
  k: number
): number {
  const dcg = returnedUrls
    .slice(0, k)
    .reduce((sum, url, index) => sum + (2 ** (grades[url] ?? 0) - 1) / Math.log2(index + 2), 0);
  const ideal = Object.values(grades)
    .sort((left, right) => right - left)
    .slice(0, k)
    .reduce((sum, grade, index) => sum + (2 ** grade - 1) / Math.log2(index + 2), 0);
  return ideal === 0 ? 0 : dcg / ideal;
}
