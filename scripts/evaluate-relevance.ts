import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeUrl } from "../apps/server/src/core/normalizer.js";
import { needsMoreEvidence, rerank } from "../apps/server/src/core/relevance.js";
import type { SearchResult } from "../apps/server/src/core/types.js";

export interface LabeledResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly grade: number;
  readonly official?: boolean;
  readonly providers?: readonly string[];
}

export interface RelevanceCase {
  readonly id: string;
  readonly query: string;
  readonly topic?: string;
  readonly officialDomains?: readonly string[];
  readonly results: readonly LabeledResult[];
}

export interface RelevanceBenchmarkFile {
  readonly version?: number;
  readonly cases: readonly RelevanceCase[];
}

export interface CaseMetrics {
  readonly hit1: number;
  readonly hit3: number;
  readonly mrr: number;
  readonly ndcg5: number;
  readonly official3: number;
  readonly duplicate5: number;
  readonly avgGrade: number;
}

export interface AggregateMetrics extends CaseMetrics {
  readonly cases: number;
}

export interface CaseReport {
  readonly id: string;
  readonly query: string;
  readonly topic: string;
  readonly baseline: CaseMetrics;
  readonly reranked: CaseMetrics;
  readonly needsMoreEvidence: boolean;
}

export interface BenchmarkReport {
  readonly cases: readonly CaseReport[];
  readonly baseline: AggregateMetrics;
  readonly reranked: AggregateMetrics;
}

interface CliOptions {
  readonly casesPath: string;
  readonly resultsPath?: string;
  readonly json: boolean;
  readonly verbose: boolean;
}

const DEFAULT_CASES_PATH = "docs/relevance-cases.json";
const RELEVANT_GRADE = 2;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function hostMatches(host: string, domain: string): boolean {
  const clean = domain
    .trim()
    .toLowerCase()
    .replace(/^www\./, "");
  return Boolean(clean) && (host === clean || host.endsWith(`.${clean}`));
}

function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
    .trim();
}

function normalizedUrlOf(url: string): string {
  return normalizeUrl(url) ?? url.trim();
}

export function toSearchResult(item: LabeledResult): SearchResult {
  return {
    title: item.title,
    url: item.url,
    normalizedUrl: normalizedUrlOf(item.url),
    snippet: item.snippet,
    providers: [...(item.providers ?? ["benchmark"])]
  };
}

export function rankMetrics(
  grades: readonly number[],
  officials: readonly boolean[],
  duplicates: readonly boolean[],
  k = 5
): CaseMetrics {
  const topGrades = grades.slice(0, k);
  const idealGrades = [...grades].sort((a, b) => b - a).slice(0, k);
  const dcg = topGrades.reduce((sum, grade, index) => {
    return sum + (2 ** grade - 1) / Math.log2(index + 2);
  }, 0);
  const idcg = idealGrades.reduce((sum, grade, index) => {
    return sum + (2 ** grade - 1) / Math.log2(index + 2);
  }, 0);
  const firstRelevant = grades.findIndex((grade) => grade >= RELEVANT_GRADE);
  const topDuplicates = duplicates.slice(0, k);
  const sumGrades = topGrades.reduce((sum, grade) => sum + grade, 0);
  return {
    hit1: (grades[0] ?? 0) >= RELEVANT_GRADE ? 1 : 0,
    hit3: grades.slice(0, 3).some((grade) => grade >= RELEVANT_GRADE) ? 1 : 0,
    mrr: firstRelevant >= 0 ? 1 / (firstRelevant + 1) : 0,
    ndcg5: idcg > 0 ? dcg / idcg : 0,
    official3: officials.slice(0, 3).some(Boolean) ? 1 : 0,
    duplicate5: topDuplicates.length
      ? topDuplicates.filter(Boolean).length / topDuplicates.length
      : 0,
    avgGrade: topGrades.length ? sumGrades / topGrades.length : 0
  };
}

function meanMetric(reports: readonly CaseMetrics[], key: keyof CaseMetrics): number {
  if (reports.length === 0) return 0;
  return reports.reduce((sum, report) => sum + report[key], 0) / reports.length;
}

export function aggregateMetrics(reports: readonly CaseMetrics[]): AggregateMetrics {
  return {
    cases: reports.length,
    hit1: meanMetric(reports, "hit1"),
    hit3: meanMetric(reports, "hit3"),
    mrr: meanMetric(reports, "mrr"),
    ndcg5: meanMetric(reports, "ndcg5"),
    official3: meanMetric(reports, "official3"),
    duplicate5: meanMetric(reports, "duplicate5"),
    avgGrade: meanMetric(reports, "avgGrade")
  };
}

function labelMaps(labels: readonly LabeledResult[]): {
  byUrl: Map<string, LabeledResult>;
  byTitle: Map<string, LabeledResult>;
} {
  const byUrl = new Map<string, LabeledResult>();
  const byTitle = new Map<string, LabeledResult>();
  for (const label of labels) {
    const urlKey = normalizedUrlOf(label.url);
    const existing = byUrl.get(urlKey);
    if (!existing || label.grade > existing.grade) byUrl.set(urlKey, label);
    const titleKey = `${hostOf(label.url)}|${normalizeTitle(label.title)}`;
    const existingTitle = byTitle.get(titleKey);
    if (!existingTitle || label.grade > existingTitle.grade) byTitle.set(titleKey, label);
  }
  return { byUrl, byTitle };
}

function duplicateFlags(results: readonly SearchResult[]): boolean[] {
  const seenUrls = new Set<string>();
  const seenTitles = new Set<string>();
  return results.map((result) => {
    const urlKey = result.normalizedUrl || result.url;
    const titleKey = `${hostOf(result.url)}|${normalizeTitle(result.title)}`;
    const duplicate = seenUrls.has(urlKey) || (titleKey !== "|" && seenTitles.has(titleKey));
    seenUrls.add(urlKey);
    if (titleKey !== "|") seenTitles.add(titleKey);
    return duplicate;
  });
}

export function measureResults(
  results: readonly SearchResult[],
  labels: readonly LabeledResult[],
  officialDomains: readonly string[] = []
): CaseMetrics {
  const { byUrl, byTitle } = labelMaps(labels);
  const grades: number[] = [];
  const officials: boolean[] = [];
  for (const result of results) {
    const urlKey = result.normalizedUrl || normalizedUrlOf(result.url);
    const titleKey = `${hostOf(result.url)}|${normalizeTitle(result.title)}`;
    const label = byUrl.get(urlKey) ?? byTitle.get(titleKey);
    grades.push(label?.grade ?? 0);
    officials.push(
      Boolean(label?.official) ||
        officialDomains.some((domain) => hostMatches(hostOf(result.url), domain))
    );
  }
  return rankMetrics(grades, officials, duplicateFlags(results));
}

function coerceSuppliedResult(
  raw: unknown,
  labels: readonly LabeledResult[]
): LabeledResult | null {
  if (!isRecord(raw)) return null;
  const title = typeof raw.title === "string" ? raw.title : undefined;
  const url = typeof raw.url === "string" ? raw.url : undefined;
  if (!title || !url) return null;
  const urlKey = normalizedUrlOf(url);
  const label = labels.find((item) => normalizedUrlOf(item.url) === urlKey);
  const grade = typeof raw.grade === "number" ? raw.grade : (label?.grade ?? 0);
  const official = typeof raw.official === "boolean" ? raw.official : label?.official;
  const providers = Array.isArray(raw.providers)
    ? raw.providers.filter((item): item is string => typeof item === "string")
    : undefined;
  return {
    title,
    url,
    snippet: typeof raw.snippet === "string" ? raw.snippet : (label?.snippet ?? ""),
    grade,
    ...(official !== undefined ? { official } : {}),
    ...(providers ? { providers } : {})
  };
}

function suppliedEntries(parsed: unknown): Array<{ id: string; results: readonly unknown[] }> {
  if (Array.isArray(parsed)) {
    return parsed.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.id !== "string") return [];
      return [{ id: entry.id, results: Array.isArray(entry.results) ? entry.results : [] }];
    });
  }
  if (!isRecord(parsed)) return [];
  if (Array.isArray(parsed.cases)) return suppliedEntries(parsed.cases);
  return Object.entries(parsed).flatMap(([id, value]) =>
    Array.isArray(value) ? [{ id, results: value }] : []
  );
}

/** Parse a supplied-results file keyed by case id, or a full cases array with result overrides. */
export function loadSuppliedResults(
  path: string,
  cases: readonly RelevanceCase[]
): Map<string, LabeledResult[]> {
  const parsed = JSON.parse(readFileSync(resolve(path), "utf8")) as unknown;
  const byId = new Map(cases.map((item) => [item.id, item]));
  const out = new Map<string, LabeledResult[]>();
  for (const entry of suppliedEntries(parsed)) {
    const benchmarkCase = byId.get(entry.id);
    if (!benchmarkCase) continue;
    const results = entry.results
      .map((item) => coerceSuppliedResult(item, benchmarkCase.results))
      .filter((item): item is LabeledResult => item !== null);
    out.set(entry.id, results);
  }
  return out;
}

/** Run baseline-vs-rerank evaluation for every labeled case without network access. */
export function runBenchmark(
  file: RelevanceBenchmarkFile,
  supplied?: ReadonlyMap<string, readonly LabeledResult[]>
): BenchmarkReport {
  const cases = file.cases.map((benchmarkCase): CaseReport => {
    const baselineItems = supplied?.get(benchmarkCase.id) ?? benchmarkCase.results;
    const baseline = baselineItems.map(toSearchResult);
    const reranked = rerank(benchmarkCase.query, baseline, { sourceQuality: true });
    return {
      id: benchmarkCase.id,
      query: benchmarkCase.query,
      topic: benchmarkCase.topic ?? "general",
      baseline: measureResults(
        baseline,
        benchmarkCase.results,
        benchmarkCase.officialDomains ?? []
      ),
      reranked: measureResults(
        reranked,
        benchmarkCase.results,
        benchmarkCase.officialDomains ?? []
      ),
      needsMoreEvidence: needsMoreEvidence(benchmarkCase.query, reranked)
    };
  });
  return {
    cases,
    baseline: aggregateMetrics(cases.map((item) => item.baseline)),
    reranked: aggregateMetrics(cases.map((item) => item.reranked))
  };
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: { casesPath: string; resultsPath?: string; json: boolean; verbose: boolean } = {
    casesPath: DEFAULT_CASES_PATH,
    json: false,
    verbose: false
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === "--json") options.json = true;
    else if (arg === "--verbose") options.verbose = true;
    else if (arg === "--cases" && next) {
      options.casesPath = next;
      index += 1;
    } else if (arg === "--results" && next) {
      options.resultsPath = next;
      index += 1;
    }
  }
  return options;
}

function formatNumber(value: number): string {
  return value.toFixed(3);
}

function metricRow(label: string, metrics: CaseMetrics, cases = ""): string {
  return [
    label.padEnd(24),
    cases.padStart(5),
    formatNumber(metrics.hit1).padStart(7),
    formatNumber(metrics.hit3).padStart(7),
    formatNumber(metrics.mrr).padStart(7),
    formatNumber(metrics.ndcg5).padStart(8),
    formatNumber(metrics.official3).padStart(11),
    formatNumber(metrics.duplicate5).padStart(7),
    formatNumber(metrics.avgGrade).padStart(8)
  ].join(" | ");
}

function printTextReport(report: BenchmarkReport, options: CliOptions): void {
  console.log("SearchHub offline relevance benchmark");
  console.log(`Cases: ${report.cases.length} | cases file: ${options.casesPath}`);
  if (options.resultsPath) console.log(`Supplied results: ${options.resultsPath}`);
  console.log("");
  const header = [
    "Mode".padEnd(24),
    "N".padStart(5),
    "hit@1".padStart(7),
    "hit@3".padStart(7),
    "MRR".padStart(7),
    "nDCG@5".padStart(8),
    "official@3".padStart(11),
    "dup@5".padStart(7),
    "avgGrade".padStart(8)
  ].join(" | ");
  console.log(header);
  console.log("-".repeat(header.length));
  console.log(metricRow("baseline (input order)", report.baseline, String(report.baseline.cases)));
  console.log(metricRow("rerank (relevance.ts)", report.reranked, String(report.reranked.cases)));
  const delta: CaseMetrics = {
    hit1: report.reranked.hit1 - report.baseline.hit1,
    hit3: report.reranked.hit3 - report.baseline.hit3,
    mrr: report.reranked.mrr - report.baseline.mrr,
    ndcg5: report.reranked.ndcg5 - report.baseline.ndcg5,
    official3: report.reranked.official3 - report.baseline.official3,
    duplicate5: report.reranked.duplicate5 - report.baseline.duplicate5,
    avgGrade: report.reranked.avgGrade - report.baseline.avgGrade
  };
  console.log(metricRow("delta (rerank - base)", delta));
  console.log("");
  console.log(
    `needsMoreEvidence: ${report.cases.filter((item) => item.needsMoreEvidence).length}/${report.cases.length}`
  );
  if (options.verbose) {
    console.log("");
    console.log("Per-case nDCG@5 / hit@3:");
    for (const item of report.cases) {
      console.log(
        `${item.id.padEnd(32)} base=${formatNumber(item.baseline.ndcg5)} hit3=${item.baseline.hit3} -> rerank=${formatNumber(item.reranked.ndcg5)} hit3=${item.reranked.hit3}${item.needsMoreEvidence ? " [needs evidence]" : ""}`
      );
    }
  }
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const file = JSON.parse(
    readFileSync(resolve(options.casesPath), "utf8")
  ) as RelevanceBenchmarkFile;
  if (!Array.isArray(file.cases) || file.cases.length === 0) {
    throw new Error(`No cases found in ${options.casesPath}`);
  }
  const supplied = options.resultsPath
    ? loadSuppliedResults(options.resultsPath, file.cases)
    : undefined;
  const report = runBenchmark(file, supplied);
  if (options.json) {
    console.log(JSON.stringify({ ...report, casesPath: options.casesPath }, null, 2));
    return;
  }
  printTextReport(report, options);
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
