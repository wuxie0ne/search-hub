import { existsSync } from "node:fs";
import { resolve } from "node:path";
import Database from "better-sqlite3";
import {
  analyzeSearchLogs,
  compareQualityReports,
  type QualityDelta,
  type QualityDatabase,
  type QualityReport
} from "../apps/server/src/app/quality-report.js";

interface CliOptions {
  dbPath: string;
  since?: Date;
  json: boolean;
  help: boolean;
}

const USAGE = `SearchHub offline search-quality report (read-only)

Usage:
  pnpm exec tsx scripts/search-quality-report.ts [options]

Options:
  --db <path>       SQLite database (default: data/searchhub.db)
  --since <ISO>     Split point; compares all logs before it with logs after it
  --json            Machine-readable report
  -h, --help        Show this help

Reports aggregate totals, p50/p95 latency, empty/partial/error rates, cache and
dedup hits when the column exists, plus repeated/reformulated queries per API
token within a 5-minute window. Queries, URLs, IDs and credentials are never
read into the output; query text is normalized and hashed in memory only.`;

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = { dbPath: "data/searchhub.db", json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = argv[i + 1];
    if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--db" && next) {
      options.dbPath = next;
      i += 1;
    } else if (arg === "--since" && next) {
      const parsed = new Date(next);
      if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid --since timestamp: ${next}`);
      options.since = parsed;
      i += 1;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

const pct = (value: number | null): string =>
  value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
const ms = (value: number | null): string => (value === null ? "n/a" : `${value} ms`);
const signed = (value: number, format: (v: number) => string): string =>
  `${value >= 0 ? "+" : ""}${format(value)}`;
const points = (value: number | null): string =>
  value === null ? "n/a" : signed(value * 100, (v) => `${v.toFixed(1)}pp`);
const deltaMs = (value: number | null): string =>
  value === null ? "n/a" : signed(value, (v) => `${v} ms`);

function printReport(report: QualityReport): void {
  const { totals, latencyMs, repeats } = report;
  const window = `${report.since ?? "beginning"} → ${report.until ?? "now"}`;
  console.log(`Window: ${window}  (${totals.searches} searches)`);
  console.log(
    `Status: success ${totals.success} (${pct(totals.successRate)}), ` +
      `partial ${totals.partial} (${pct(totals.partialRate)}), ` +
      `empty ${totals.empty} (${pct(totals.emptyRate)}), ` +
      `error ${totals.error} (${pct(totals.failureRate)})`
  );
  console.log(
    `Latency: p50 ${ms(latencyMs.p50)}, p95 ${ms(latencyMs.p95)} ` +
      `(${latencyMs.samples} samples)`
  );
  console.log(`Cache: ${totals.cacheHits} hits (${pct(totals.cacheHitRate)})`);
  console.log(
    report.dedupAvailable
      ? `Dedup: ${totals.dedupHits} hits (${pct(totals.dedupHitRate)})`
      : "Dedup: not available in this database"
  );
  console.log(
    `Repeats (per token, ≤${repeats.windowMinutes} min): ` +
      `${repeats.repeated} repeated (${pct(repeats.repeatRate)}), ` +
      `${repeats.reformulated} reformulated (${pct(repeats.reformulationRate)}) ` +
      `across ${repeats.tokenGroups} token group(s)`
  );
  const codes = Object.entries(report.failuresByCode);
  if (codes.length > 0) {
    console.log(`Failures: ${codes.map(([code, count]) => `${code}=${count}`).join(", ")}`);
  }
}

function printComparison(
  baseline: QualityReport,
  current: QualityReport,
  delta: QualityDelta
): void {
  console.log("\nBaseline vs future (delta = future − baseline):");
  console.log(`  Searches:       ${current.totals.searches} (${signed(delta.searches, String)})`);
  console.log(
    `  Success rate:   ${pct(current.totals.successRate)} (${points(delta.successRate)})`
  );
  console.log(`  Empty rate:     ${pct(current.totals.emptyRate)} (${points(delta.emptyRate)})`);
  console.log(
    `  Failure rate:   ${pct(current.totals.failureRate)} (${points(delta.failureRate)})`
  );
  console.log(
    `  Cache hit rate: ${pct(current.totals.cacheHitRate)} (${points(delta.cacheHitRate)})`
  );
  console.log(`  Repeat rate:    ${pct(current.repeats.repeatRate)} (${points(delta.repeatRate)})`);
  console.log(
    `  Reformulation:  ${pct(current.repeats.reformulationRate)} (${points(delta.reformulationRate)})`
  );
  console.log(
    `  p50 latency:    ${ms(current.latencyMs.p50)} (${deltaMs(delta.p50Ms)}), ` +
      `baseline ${ms(baseline.latencyMs.p50)}`
  );
  console.log(
    `  p95 latency:    ${ms(current.latencyMs.p95)} (${deltaMs(delta.p95Ms)}), ` +
      `baseline ${ms(baseline.latencyMs.p95)}`
  );
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const dbPath = resolve(options.dbPath);
  if (!existsSync(dbPath)) throw new Error(`Database not found: ${options.dbPath}`);

  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const current = analyzeSearchLogs(db as unknown as QualityDatabase, { since: options.since });
    const baseline = options.since
      ? analyzeSearchLogs(db as unknown as QualityDatabase, { until: options.since })
      : null;
    const delta = baseline ? compareQualityReports(baseline, current) : null;
    if (options.json) {
      console.log(JSON.stringify({ report: current, baseline, delta }, null, 2));
      return;
    }
    if (baseline && delta) {
      console.log("Baseline (before --since):");
      printReport(baseline);
      console.log("\nFuture (from --since):");
      printReport(current);
      printComparison(baseline, current, delta);
    } else {
      printReport(current);
    }
  } finally {
    db.close();
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Quality report failed");
  process.exitCode = 1;
}
