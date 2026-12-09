import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import {
  analyzeSearchHistory,
  anonymizeSessionId,
  formatAnalysisAsMarkdown,
  parseOpenCodeToolPart,
  parseTranscriptJsonl,
  sanitizeSourcePath,
  type ExtractedBenchmarkCase,
  type RawSearchEvent
} from "../apps/server/src/core/case-extractor.js";

interface CliOptions {
  dbPath?: string;
  dbBeforeMs?: number;
  noDb: boolean;
  opencodeDbPaths: string[];
  transcripts: string[];
  excludeSessions: string[];
  windowMinutes: number;
  minUnique: number;
  similarity: number;
  maxCases: number;
  outPath?: string;
  merge: boolean;
  markdown: boolean;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = {
    dbPath: "./data/searchhub.db",
    noDb: false,
    opencodeDbPaths: [],
    transcripts: [],
    excludeSessions: [],
    windowMinutes: 15,
    minUnique: 2,
    similarity: 0.28,
    maxCases: 30,
    merge: false,
    markdown: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = argv[i + 1];
    if (arg === "--no-db") opts.noDb = true;
    else if (arg === "--merge") opts.merge = true;
    else if (arg === "--markdown") opts.markdown = true;
    else if (arg === "--db" && next) {
      opts.dbPath = next;
      i += 1;
    } else if (arg === "--db-before" && next) {
      const ts = Date.parse(next);
      if (Number.isFinite(ts)) opts.dbBeforeMs = ts;
      i += 1;
    } else if (arg === "--opencode-db" && next) {
      opts.opencodeDbPaths.push(next);
      i += 1;
    } else if (arg === "--transcripts" && next) {
      opts.transcripts.push(next);
      i += 1;
    } else if (arg === "--exclude-session" && next) {
      opts.excludeSessions.push(next);
      i += 1;
    } else if (arg === "--window-minutes" && next) {
      opts.windowMinutes = Math.max(1, Number(next) || 15);
      i += 1;
    } else if (arg === "--min-unique" && next) {
      opts.minUnique = Math.max(1, Number(next) || 2);
      i += 1;
    } else if (arg === "--similarity" && next) {
      opts.similarity = Math.min(1, Math.max(0.05, Number(next) || 0.28));
      i += 1;
    } else if (arg === "--max-cases" && next) {
      opts.maxCases = Math.max(1, Number(next) || 30);
      i += 1;
    } else if (arg === "--out" && next) {
      opts.outPath = next;
      i += 1;
    }
  }
  return opts;
}

function collectJsonlFiles(targetPath: string, depth = 0): string[] {
  if (depth > 4 || !existsSync(targetPath)) return [];
  const st = statSync(targetPath);
  if (st.isFile()) return targetPath.endsWith(".jsonl") ? [targetPath] : [];
  if (!st.isDirectory()) return [];
  const entries = readdirSync(targetPath);
  const hasCompactTranscript = entries.includes("transcript.jsonl");
  const files: string[] = [];
  for (const entry of entries) {
    if (hasCompactTranscript && entry === "transcript_full.jsonl") continue;
    files.push(...collectJsonlFiles(join(targetPath, entry), depth + 1));
  }
  return files;
}

function readDbEvents(dbPath: string, dbBeforeMs?: number): RawSearchEvent[] {
  const abs = resolve(dbPath);
  if (!existsSync(abs)) return [];
  const sqlite = new Database(abs, { readonly: true });
  try {
    const sql = dbBeforeMs
      ? `SELECT api_token_id, query, strategy, intent, status, result_count, created_at
         FROM search_logs
         WHERE query IS NOT NULL AND TRIM(query) != '' AND created_at < ?
         ORDER BY created_at ASC`
      : `SELECT api_token_id, query, strategy, intent, status, result_count, created_at
         FROM search_logs
         WHERE query IS NOT NULL AND TRIM(query) != ''
         ORDER BY created_at ASC`;
    const stmt = sqlite.prepare(sql);
    const rows = (dbBeforeMs ? stmt.all(dbBeforeMs) : stmt.all()) as Array<{
      api_token_id: string | null;
      query: string;
      strategy: string;
      intent: string;
      status: string;
      result_count: number;
      created_at: number;
    }>;

    return rows.map((r) => ({
      query: r.query,
      timestampMs: Number(r.created_at),
      sessionId: r.api_token_id ? anonymizeSessionId(r.api_token_id, "token") : "playground",
      source: "searchhub_db" as const,
      intent:
        r.intent === "news" || r.intent === "academic" || r.intent === "general"
          ? r.intent
          : "general",
      strategy: r.strategy,
      status: r.status,
      resultCount: r.result_count
    }));
  } finally {
    sqlite.close();
  }
}

function readOpenCodeDbEvents(
  dbPath: string,
  excludeSessions: ReadonlySet<string>
): RawSearchEvent[] {
  const abs = resolve(dbPath);
  if (!existsSync(abs)) return [];
  const sqlite = new Database(abs, { readonly: true });
  try {
    const rows = sqlite
      .prepare(
        `SELECT session_id, time_created, data
         FROM session_part
         WHERE type = 'tool'
         ORDER BY time_created ASC`
      )
      .all() as Array<{ session_id: string; time_created: number; data: string }>;
    const events: RawSearchEvent[] = [];
    for (const r of rows) {
      if (excludeSessions.has(r.session_id)) continue;
      events.push(
        ...parseOpenCodeToolPart(
          r.data,
          anonymizeSessionId(r.session_id, "opencode"),
          Number(r.time_created)
        )
      );
    }
    return events;
  } finally {
    sqlite.close();
  }
}

function mergeCases(
  existing: readonly ExtractedBenchmarkCase[],
  incoming: readonly ExtractedBenchmarkCase[],
  maxCases: number
): ExtractedBenchmarkCase[] {
  const map = new Map<string, ExtractedBenchmarkCase>();
  for (const item of [...existing, ...incoming]) {
    const key = item.canonicalQuery.toLowerCase().replace(/\s+/g, " ").trim();
    const prev = map.get(key);
    if (!prev) {
      map.set(key, item);
    } else {
      const mergedReformulations = [...new Set([...prev.reformulations, ...item.reformulations])];
      map.set(key, {
        ...prev,
        reformulations: mergedReformulations,
        uniqueReformulations: mergedReformulations.length,
        totalSearches: Math.max(prev.totalSearches, item.totalSearches),
        hadFailureOrEmpty: prev.hadFailureOrEmpty || item.hadFailureOrEmpty,
        score: Math.max(prev.score, item.score),
        sourceSessions: [...new Set([...prev.sourceSessions, ...item.sourceSessions])]
      });
    }
  }
  return [...map.values()].sort((a, b) => b.score - a.score).slice(0, maxCases);
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  const excludeSet = new Set(opts.excludeSessions);
  const events: RawSearchEvent[] = [];
  const sources: string[] = [];

  if (!opts.noDb && opts.dbPath && existsSync(resolve(opts.dbPath))) {
    const dbEvents = readDbEvents(opts.dbPath, opts.dbBeforeMs);
    events.push(...dbEvents);
    sources.push(`sqlite:${sanitizeSourcePath(opts.dbPath)} (${dbEvents.length} events)`);
  }

  for (const ocPath of opts.opencodeDbPaths) {
    const ocEvents = readOpenCodeDbEvents(ocPath, excludeSet);
    events.push(...ocEvents);
    sources.push(`opencode:${sanitizeSourcePath(ocPath)} (${ocEvents.length} events)`);
  }

  for (const tPath of opts.transcripts) {
    const files = collectJsonlFiles(resolve(tPath));
    for (const f of files) {
      if (opts.excludeSessions.some((id) => f.includes(id))) continue;
      const text = readFileSync(f, "utf8");
      const rawSessionId =
        f.split("/").slice(-4, -3)[0] || f.split("/").slice(-3, -1).join("/") || f;
      const anonSessionId = anonymizeSessionId(rawSessionId, "transcript");
      const parsed = parseTranscriptJsonl(text, anonSessionId);
      events.push(...parsed);
      if (parsed.length > 0) sources.push(`${anonSessionId} (${parsed.length} events)`);
    }
  }

  const analysis = analyzeSearchHistory(events, {
    windowMs: opts.windowMinutes * 60_000,
    similarityThreshold: opts.similarity,
    minUniqueQueries: opts.minUnique,
    maxCases: opts.maxCases
  });
  let cases = [...analysis.complexMultiSearchCases];

  if (opts.outPath) {
    const absOut = resolve(opts.outPath);
    if (opts.merge && existsSync(absOut)) {
      try {
        const prev = JSON.parse(readFileSync(absOut, "utf8")) as {
          cases?: ExtractedBenchmarkCase[];
        };
        if (Array.isArray(prev.cases)) {
          cases = mergeCases(prev.cases, cases, opts.maxCases);
        }
      } catch {
        // Overwrite if previous JSON is invalid
      }
    }
    mkdirSync(dirname(absOut), { recursive: true });
    writeFileSync(
      absOut,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          sources,
          totalEventsScanned: events.length,
          querySyntaxStats: analysis.querySyntaxStats,
          commonPatterns: analysis.commonPatterns,
          cases
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
    console.log(
      `Extracted ${cases.length} multi-search case(s) from ${events.length} total search events -> ${opts.outPath}`
    );
  } else {
    console.log(
      `Extracted ${cases.length} multi-search case(s) from ${events.length} total search events`
    );
  }

  if (opts.markdown) {
    console.log("\n" + formatAnalysisAsMarkdown({ ...analysis, complexMultiSearchCases: cases }));
  }
}

main();
