import { createHash } from "node:crypto";

export interface RawSearchEvent {
  readonly query: string;
  readonly timestampMs: number;
  readonly sessionId: string;
  readonly source: "searchhub_db" | "transcript" | "opencode_db";
  readonly intent?: "general" | "news" | "academic";
  readonly strategy?: string;
  readonly status?: string;
  readonly resultCount?: number;
  readonly toolName?: string;
}

export interface QuerySyntaxStats {
  readonly totalEvents: number;
  readonly uniqueQueries: number;
  readonly avgLength: number;
  readonly inlineSiteCount: number;
  readonly quotedPhraseCount: number;
  readonly booleanOrCount: number;
  readonly negativeExcludeCount: number;
  readonly yearTagCount: number;
  readonly cjkCount: number;
}

export interface CommonPatternSummary {
  readonly id:
    | "github_repo_ecosystem"
    | "exact_symbol_and_error"
    | "framework_api_docs"
    | "chinese_mixed_tech"
    | "realtime_version_release";
  readonly name: string;
  readonly count: number;
  readonly percentage: number;
  readonly traits: {
    readonly inlineSite: number;
    readonly quotes: number;
    readonly booleanOr: number;
    readonly negativeExclude: number;
    readonly yearTag: number;
    readonly cjk: number;
  };
  readonly samples: readonly string[];
}

export interface SearchHistoryAnalysis {
  readonly totalEvents: number;
  readonly querySyntaxStats: QuerySyntaxStats;
  readonly commonPatterns: readonly CommonPatternSummary[];
  readonly complexMultiSearchCases: readonly ExtractedBenchmarkCase[];
}

export type CaseCategory =
  "error_debug" | "api_docs" | "chinese_dev" | "realtime" | "architecture" | "general_dev";

export interface ExtractedBenchmarkCase {
  readonly id: string;
  readonly label: string;
  readonly canonicalQuery: string;
  readonly intent: "general" | "news" | "academic";
  readonly category: CaseCategory;
  readonly reformulations: readonly string[];
  readonly totalSearches: number;
  readonly uniqueReformulations: number;
  readonly hadFailureOrEmpty: boolean;
  readonly score: number;
  readonly reason: string;
  readonly sourceSessions: readonly string[];
  readonly sampleTimestamp: string;
}

export interface ExtractOptions {
  readonly windowMs?: number;
  readonly similarityThreshold?: number;
  readonly minSearches?: number;
  readonly minUniqueQueries?: number;
  readonly includeFailedRetries?: boolean;
  readonly maxCases?: number;
}

const STOP_WORDS = new Set([
  "the",
  "how",
  "to",
  "for",
  "and",
  "with",
  "in",
  "of",
  "on",
  "is",
  "vs",
  "use",
  "using",
  "what",
  "why",
  "best",
  "practices",
  "guide",
  "example",
  "examples",
  "的",
  "了",
  "在",
  "和",
  "与",
  "怎么",
  "如何",
  "什么",
  "为什么",
  "解决",
  "问题",
  "方法",
  "实践",
  "指南"
]);

const SEARCH_TOOL_NAME_RE =
  /search_web|search_many|web_search|websearch|(?:tavily|exa|searchhub)[_.-]+search|search[_.-]+(?:tavily|exa)/i;

/** Redact tokens, keys, emails, and user home directories before storing extracted queries. */
export function redactSensitiveText(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sh_live|tvly|sk|exa)_[A-Za-z0-9_-]{6,}\b/g, "[REDACTED]")
    .replace(/\b(?:sk|tvly)-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, "[REDACTED]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
    .replace(/\/(?:home|Users)\/[A-Za-z0-9._-]+\//g, "/home/user/")
    .trim();
}

/** Replace local OS user home directory prefixes with `~/` for safe diagnostic source labels. */
export function sanitizeSourcePath(pathStr: string): string {
  return pathStr
    .replace(/\/(?:home|Users)\/[^/\s]+\//g, "~/")
    .replace(/C:\\Users\\[^\\\s]+\\/gi, "~\\");
}

/** Deterministically hash a session or API token ID into an anonymous 8-char label. */
export function anonymizeSessionId(rawId: string, prefix?: string): string {
  if (rawId === "playground") return "playground";
  const hash = createHash("sha256").update(rawId).digest("hex").slice(0, 8);
  return prefix ? `${prefix}:${hash}` : hash;
}

/** Tokenize English/code identifiers and CJK bigrams while removing common stop words. */
export function tokenizeQuery(query: string): Set<string> {
  const lower = query.toLowerCase();
  const tokens = new Set<string>();

  for (const m of lower.matchAll(/[a-z0-9][a-z0-9._+-]{1,}/g)) {
    const tok = m[0];
    if (!STOP_WORDS.has(tok) && tok !== "site") tokens.add(tok);
  }
  for (const m of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seg = m[0];
    if (seg.length === 1) {
      if (!STOP_WORDS.has(seg)) tokens.add(seg);
      continue;
    }
    for (let i = 0; i < seg.length - 1; i++) {
      const bg = seg.slice(i, i + 2);
      if (!STOP_WORDS.has(bg)) tokens.add(bg);
    }
  }
  return tokens;
}

/** Compute blended Jaccard + overlap similarity in [0, 1] between two queries. */
export function querySimilarity(a: string, b: string): number {
  const na = a.trim().toLowerCase().replace(/\s+/g, " ");
  const nb = b.trim().toLowerCase().replace(/\s+/g, " ");
  if (!na || !nb) return 0;
  if (na === nb) return 1;

  const setA = tokenizeQuery(na);
  const setB = tokenizeQuery(nb);
  if (setA.size === 0 || setB.size === 0) return 0;

  let inter = 0;
  for (const tok of setA) {
    if (setB.has(tok)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  const jaccard = union > 0 ? inter / union : 0;
  const overlap = inter / Math.min(setA.size, setB.size);
  return 0.6 * jaccard + 0.4 * overlap;
}

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1_000;
  }
  if (typeof raw === "string" && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num)) return num > 1e12 ? num : num * 1_000;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

function parseIntent(raw: unknown): "general" | "news" | "academic" | undefined {
  return raw === "general" || raw === "news" || raw === "academic" ? raw : undefined;
}

function unwrapJsonString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const inner = JSON.parse(trimmed) as unknown;
      if (typeof inner === "string") return inner.trim();
    } catch {
      // Not a wrapped JSON string literal
    }
  }
  return trimmed;
}

function pushQueriesFromArgs(
  out: RawSearchEvent[],
  args: Record<string, unknown>,
  meta: {
    timestampMs: number;
    sessionId: string;
    toolName?: string;
    source?: "transcript" | "opencode_db";
  }
): void {
  const intent = parseIntent(args.intent);
  const strategy = typeof args.strategy === "string" ? args.strategy : undefined;
  const source = meta.source ?? "transcript";
  const pushOne = (q: string) => {
    const trimmed = unwrapJsonString(q);
    if (!trimmed) return;
    out.push({
      query: trimmed,
      timestampMs: meta.timestampMs,
      sessionId: meta.sessionId,
      source,
      ...(intent ? { intent } : {}),
      ...(strategy ? { strategy } : {}),
      ...(meta.toolName ? { toolName: meta.toolName } : {})
    });
  };
  if (typeof args.query === "string") pushOne(args.query);
  else if (typeof args.q === "string") pushOne(args.q);
  if (Array.isArray(args.queries)) {
    for (const q of args.queries) {
      if (typeof q === "string") pushOne(q);
    }
  }
}

/** Parse an OpenCode `session_part.data` JSON blob into search events when it represents a web search tool call. */
export function parseOpenCodeToolPart(
  dataJson: string,
  sessionId: string,
  timeCreatedMs: number
): RawSearchEvent[] {
  let obj: unknown;
  try {
    obj = JSON.parse(dataJson);
  } catch {
    return [];
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
  const rec = obj as Record<string, unknown>;
  const toolName =
    typeof rec.tool === "string" ? rec.tool : typeof rec.name === "string" ? rec.name : undefined;
  if (!toolName || !SEARCH_TOOL_NAME_RE.test(toolName)) return [];
  const state =
    rec.state && typeof rec.state === "object" && !Array.isArray(rec.state)
      ? (rec.state as Record<string, unknown>)
      : undefined;
  const rawArgs = state?.input ?? rec.input ?? rec.args ?? rec.arguments;
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return [];
  const events: RawSearchEvent[] = [];
  pushQueriesFromArgs(events, rawArgs as Record<string, unknown>, {
    timestampMs: timeCreatedMs,
    sessionId,
    toolName,
    source: "opencode_db"
  });
  return events;
}

function walkTranscriptNode(
  node: unknown,
  out: RawSearchEvent[],
  meta: { timestampMs: number; sessionId: string },
  depth: number
): void {
  if (depth > 5 || !node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkTranscriptNode(item, out, meta, depth + 1);
    return;
  }
  const obj = node as Record<string, unknown>;
  const nodeTs = parseTimestampMs(
    obj.timestamp ?? obj.createdAt ?? obj.created_at ?? obj.time,
    meta.timestampMs
  );

  // Shape 1 & 2: { name: "search_web", input: { query } } or { toolName, args }
  const toolName =
    typeof obj.name === "string"
      ? obj.name
      : typeof obj.toolName === "string"
        ? obj.toolName
        : typeof obj.tool === "string"
          ? obj.tool
          : undefined;
  if (toolName && SEARCH_TOOL_NAME_RE.test(toolName)) {
    const rawArgs = obj.input ?? obj.arguments ?? obj.args ?? obj.params;
    if (typeof rawArgs === "string") {
      try {
        const parsed = JSON.parse(rawArgs) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          pushQueriesFromArgs(out, parsed as Record<string, unknown>, {
            timestampMs: nodeTs,
            sessionId: meta.sessionId,
            toolName
          });
        }
      } catch {
        // Ignore non-JSON argument string
      }
    } else if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
      pushQueriesFromArgs(out, rawArgs as Record<string, unknown>, {
        timestampMs: nodeTs,
        sessionId: meta.sessionId,
        toolName
      });
    }
  }

  // Shape 3: Codex / OpenAI function_call wrapper { function: { name, arguments } }
  if (obj.function && typeof obj.function === "object" && !Array.isArray(obj.function)) {
    walkTranscriptNode(
      obj.function,
      out,
      { timestampMs: nodeTs, sessionId: meta.sessionId },
      depth + 1
    );
  }

  // Shape 1b: Direct top-level search event { query, timestamp }
  if (depth === 0 && typeof obj.query === "string" && !toolName) {
    pushQueriesFromArgs(out, obj, { timestampMs: nodeTs, sessionId: meta.sessionId });
  }

  for (const [k, v] of Object.entries(obj)) {
    if (k === "function" || k === "input" || k === "arguments" || k === "args") continue;
    if (v && typeof v === "object") {
      walkTranscriptNode(v, out, { timestampMs: nodeTs, sessionId: meta.sessionId }, depth + 1);
    }
  }
}

/** Parse Claude/Codex/Antigravity JSONL session transcripts into normalized search events. */
export function parseTranscriptJsonl(jsonlText: string, sessionId: string): RawSearchEvent[] {
  const events: RawSearchEvent[] = [];
  let lineIndex = 0;
  for (const line of jsonlText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    lineIndex += 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    walkTranscriptNode(parsed, events, { timestampMs: lineIndex * 1_000, sessionId }, 0);
  }
  return events;
}

function inferCategory(query: string, events: readonly RawSearchEvent[]): CaseCategory {
  if (
    /\b(?:error|exception|typeerror|sqlite_busy|oomkilled|exit code|err_[a-z0-9_]+|cannot find|failed)\b|报错|排查|异常/i.test(
      query
    )
  ) {
    return "error_debug";
  }
  if (
    events.some((e) => e.intent === "news") ||
    /\b(?:2025|2026|latest|today|cve|release|announcement)\b|最新|今日|动态|发布/i.test(query)
  ) {
    return "realtime";
  }
  if (/[\u4e00-\u9fff]/.test(query)) return "chinese_dev";
  if (/\b(?:vs|tradeoff|comparison|performance|index|architecture|benchmark)\b/i.test(query)) {
    return "architecture";
  }
  if (/\b(?:docs|api|hook|orm|sql|nginx|docker|middleware|config|toml|sdk)\b/i.test(query)) {
    return "api_docs";
  }
  return "general_dev";
}

function inferIntent(
  events: readonly RawSearchEvent[],
  query: string
): "general" | "news" | "academic" {
  if (
    events.some((e) => e.intent === "academic") ||
    /\b(?:arxiv|paper|doi|retrieval|fusion)\b/i.test(query)
  ) {
    return "academic";
  }
  if (events.some((e) => e.intent === "news")) return "news";
  return "general";
}

function makeCaseId(canonicalQuery: string): string {
  const asciiSlug = canonicalQuery
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  const hash = createHash("sha1").update(canonicalQuery.toLowerCase()).digest("hex").slice(0, 6);
  return asciiSlug ? `${asciiSlug}-${hash}` : `case-${hash}`;
}

function makeLabel(category: CaseCategory, canonicalQuery: string): string {
  const prefix: Record<CaseCategory, string> = {
    error_debug: "报错排查",
    api_docs: "文档/API",
    chinese_dev: "中文开发",
    realtime: "实时动态",
    architecture: "架构选型",
    general_dev: "通用开发"
  };
  const compact = canonicalQuery.replace(/\s+/g, " ").trim();
  const short = compact.length > 36 ? `${compact.slice(0, 36)}...` : compact;
  return `${prefix[category]}: ${short}`;
}

function isFailedOrEmpty(ev: RawSearchEvent): boolean {
  return (
    ev.status === "error" ||
    ev.status === "empty" ||
    ev.status === "partial" ||
    (ev.resultCount !== undefined && ev.resultCount === 0)
  );
}

/** Cluster repeated/reformulated searches within a session window and rank high-value benchmark cases. */
export function extractValuableCases(
  events: readonly RawSearchEvent[],
  options: ExtractOptions = {}
): ExtractedBenchmarkCase[] {
  const windowMs = options.windowMs ?? 15 * 60_000;
  const similarityThreshold = options.similarityThreshold ?? 0.28;
  const minSearches = options.minSearches ?? 2;
  const minUniqueQueries = options.minUniqueQueries ?? 2;
  const includeFailedRetries = options.includeFailedRetries ?? true;
  const maxCases = options.maxCases ?? 30;

  const bySession = new Map<string, RawSearchEvent[]>();
  for (const ev of events) {
    if (!ev.query.trim()) continue;
    const list = bySession.get(ev.sessionId) ?? [];
    list.push(ev);
    bySession.set(ev.sessionId, list);
  }

  interface Cluster {
    sessionId: string;
    events: RawSearchEvent[];
    lastTimestampMs: number;
  }
  const clusters: Cluster[] = [];

  for (const [sessionId, sessionEvents] of bySession) {
    const sorted = [...sessionEvents].sort((a, b) => a.timestampMs - b.timestampMs);
    const sessionClusters: Cluster[] = [];

    for (const ev of sorted) {
      let target: Cluster | undefined;
      let bestSim = 0;
      for (const c of sessionClusters) {
        if (ev.timestampMs - c.lastTimestampMs > windowMs) continue;
        for (const existing of c.events) {
          const sim = querySimilarity(ev.query, existing.query);
          if (sim >= similarityThreshold && sim >= bestSim) {
            bestSim = sim;
            target = c;
          }
        }
      }
      if (target) {
        target.events.push(ev);
        target.lastTimestampMs = Math.max(target.lastTimestampMs, ev.timestampMs);
      } else {
        sessionClusters.push({ sessionId, events: [ev], lastTimestampMs: ev.timestampMs });
      }
    }
    clusters.push(...sessionClusters);
  }

  const deduped = new Map<string, ExtractedBenchmarkCase>();

  for (const c of clusters) {
    const uniqueRaw: string[] = [];
    const seenNorm = new Set<string>();
    for (const ev of c.events) {
      const redacted = redactSensitiveText(ev.query);
      const norm = redacted.toLowerCase().replace(/\s+/g, " ");
      if (!norm || seenNorm.has(norm)) continue;
      seenNorm.add(norm);
      uniqueRaw.push(redacted);
    }

    const totalSearches = c.events.length;
    const uniqueReformulations = uniqueRaw.length;
    const hadFailureOrEmpty = c.events.some(isFailedOrEmpty);

    const qualifies =
      uniqueReformulations >= minUniqueQueries ||
      (includeFailedRetries && totalSearches >= minSearches && hadFailureOrEmpty);
    if (!qualifies) continue;

    const nonFailed = c.events.filter((ev) => !isFailedOrEmpty(ev));
    const chosenEvent = nonFailed[nonFailed.length - 1] ?? c.events[c.events.length - 1]!;
    const canonicalQuery = redactSensitiveText(chosenEvent.query);
    const canonicalNorm = canonicalQuery.toLowerCase().replace(/\s+/g, " ");

    const category = inferCategory(canonicalQuery, c.events);
    const intent = inferIntent(c.events, canonicalQuery);
    const score = Number(
      (
        uniqueReformulations * 3 +
        (hadFailureOrEmpty ? 3 : 0) +
        (category === "error_debug" ? 2 : 0) +
        (category === "realtime" ? 1.5 : 0) +
        Math.min(totalSearches, 6) * 0.5
      ).toFixed(2)
    );

    const failCount = c.events.filter(isFailedOrEmpty).length;
    const reason =
      uniqueReformulations >= 2
        ? `同一问题改写搜索 ${uniqueReformulations} 次（共 ${totalSearches} 次${failCount > 0 ? `，含 ${failCount} 次失败/空结果` : ""}）`
        : `同查询重试 ${totalSearches} 次（含 ${failCount} 次失败/空结果）`;

    const existing = deduped.get(canonicalNorm);
    if (!existing) {
      deduped.set(canonicalNorm, {
        id: makeCaseId(canonicalQuery),
        label: makeLabel(category, canonicalQuery),
        canonicalQuery,
        intent,
        category,
        reformulations: uniqueRaw,
        totalSearches,
        uniqueReformulations,
        hadFailureOrEmpty,
        score,
        reason,
        sourceSessions: [c.sessionId],
        sampleTimestamp: new Date(c.lastTimestampMs).toISOString()
      });
    } else {
      const mergedReformulations = [...new Set([...existing.reformulations, ...uniqueRaw])];
      deduped.set(canonicalNorm, {
        ...existing,
        reformulations: mergedReformulations,
        totalSearches: existing.totalSearches + totalSearches,
        uniqueReformulations: mergedReformulations.length,
        hadFailureOrEmpty: existing.hadFailureOrEmpty || hadFailureOrEmpty,
        score: Math.max(existing.score, score),
        sourceSessions: [...new Set([...existing.sourceSessions, c.sessionId])]
      });
    }
  }

  return [...deduped.values()].sort((a, b) => b.score - a.score).slice(0, maxCases);
}

/** Format extracted benchmark cases as a Markdown table for quality evaluation docs. */
export function formatCasesAsMarkdown(cases: readonly ExtractedBenchmarkCase[]): string {
  if (cases.length === 0) return "_No multi-search benchmark cases extracted._\n";
  const lines = [
    "| ID | 类别 | 意图 | 改写/搜索次数 | 评分 | 代表查询 (`canonicalQuery`) | 提取依据 |",
    "| :--- | :--- | :---: | :---: | :---: | :--- | :--- |"
  ];
  for (const c of cases) {
    const q = c.canonicalQuery.replace(/\|/g, "\\|");
    lines.push(
      `| \`${c.id}\` | \`${c.category}\` | \`${c.intent}\` | ${c.uniqueReformulations} / ${c.totalSearches} | ${c.score} | ${q} | ${c.reason} |`
    );
  }
  return `${lines.join("\n")}\n`;
}

function queryTraits(query: string) {
  return {
    inlineSite: /(?:^|\s)-?site:\S+/i.test(query),
    quotes: /"[^"]+"/.test(query),
    booleanOr: /\sOR\s/.test(query),
    negativeExclude: /(?:^|\s)-[a-z_][a-z0-9._-]*/i.test(query),
    yearTag: /\b202[4-7]\b|最新|今日/.test(query),
    cjk: /[\u4e00-\u9fff]/.test(query)
  };
}

const PATTERN_DEFS: Array<{
  id: CommonPatternSummary["id"];
  name: string;
  match: (q: string) => boolean;
}> = [
  {
    id: "github_repo_ecosystem",
    name: "GitHub 仓库 / 开源生态与源码定位",
    match: (q) =>
      /\bgithub\b|site:github\.com|[a-z0-9_.-]+\/[a-z0-9_.-]+|\bstars\b|\bchangelog\b|\brelease\b/i.test(
        q
      )
  },
  {
    id: "exact_symbol_and_error",
    name: "精确符号 / 引号短语 / 错误码排查",
    match: (q) =>
      /"[^"]+"|\sOR\s|\b(?:err_[a-z0-9_]+|typeerror|sqlite_busy|oomkilled)\b|(?:^|\s)-\d+\b|\/api\/[a-z0-9_/-]+|\b[a-z]+_[a-z0-9_]+\b/i.test(
        q
      )
  },
  {
    id: "chinese_mixed_tech",
    name: "中英混合技术与国内生态 API",
    match: (q) => /[\u4e00-\u9fff]/.test(q)
  },
  {
    id: "realtime_version_release",
    name: "版本演进与时效性动态（含年份/最新）",
    match: (q) => /\b202[4-7]\b|\blatest\b|\btoday\b|\bcve\b|最新|今日|发布/i.test(q)
  },
  {
    id: "framework_api_docs",
    name: "框架 / 基础设施官方文档与最佳实践",
    match: (q) =>
      /\b(?:docs|documentation|guide|hook|orm|sql|postgres|nginx|docker|kubernetes|react|next\.js|fastapi|redis|mongodb|git|oauth|jwt|cors)\b/i.test(
        q
      )
  }
];

/** Analyze real search history into Bucket 1 (common patterns & syntax stats) and Bucket 2 (complex multi-search cases). */
export function analyzeSearchHistory(
  events: readonly RawSearchEvent[],
  options: ExtractOptions = {}
): SearchHistoryAnalysis {
  const redactedQueries = events.map((e) => redactSensitiveText(e.query)).filter(Boolean);
  const uniqueSet = new Set(redactedQueries.map((q) => q.toLowerCase().replace(/\s+/g, " ")));
  const totalEvents = redactedQueries.length;

  let totalLen = 0;
  let inlineSiteCount = 0;
  let quotedPhraseCount = 0;
  let booleanOrCount = 0;
  let negativeExcludeCount = 0;
  let yearTagCount = 0;
  let cjkCount = 0;

  for (const q of redactedQueries) {
    totalLen += q.length;
    const t = queryTraits(q);
    if (t.inlineSite) inlineSiteCount += 1;
    if (t.quotes) quotedPhraseCount += 1;
    if (t.booleanOr) booleanOrCount += 1;
    if (t.negativeExclude) negativeExcludeCount += 1;
    if (t.yearTag) yearTagCount += 1;
    if (t.cjk) cjkCount += 1;
  }

  const commonPatterns: CommonPatternSummary[] = PATTERN_DEFS.map((def) => {
    const matched = redactedQueries.filter(def.match);
    const uniqueSamples: string[] = [];
    const seen = new Set<string>();
    const traits = {
      inlineSite: 0,
      quotes: 0,
      booleanOr: 0,
      negativeExclude: 0,
      yearTag: 0,
      cjk: 0
    };
    for (const q of matched) {
      const t = queryTraits(q);
      if (t.inlineSite) traits.inlineSite += 1;
      if (t.quotes) traits.quotes += 1;
      if (t.booleanOr) traits.booleanOr += 1;
      if (t.negativeExclude) traits.negativeExclude += 1;
      if (t.yearTag) traits.yearTag += 1;
      if (t.cjk) traits.cjk += 1;
      const norm = q.toLowerCase();
      if (!seen.has(norm) && uniqueSamples.length < 5) {
        seen.add(norm);
        uniqueSamples.push(q);
      }
    }
    return {
      id: def.id,
      name: def.name,
      count: matched.length,
      percentage: totalEvents > 0 ? Number(((matched.length / totalEvents) * 100).toFixed(1)) : 0,
      traits,
      samples: uniqueSamples
    };
  }).sort((a, b) => b.count - a.count);

  const complexMultiSearchCases = extractValuableCases(events, options);

  return {
    totalEvents,
    querySyntaxStats: {
      totalEvents,
      uniqueQueries: uniqueSet.size,
      avgLength: totalEvents > 0 ? Math.round(totalLen / totalEvents) : 0,
      inlineSiteCount,
      quotedPhraseCount,
      booleanOrCount,
      negativeExcludeCount,
      yearTagCount,
      cjkCount
    },
    commonPatterns,
    complexMultiSearchCases
  };
}

/** Format both Bucket 1 (common patterns) and Bucket 2 (complex multi-search cases) as Markdown. */
export function formatAnalysisAsMarkdown(analysis: SearchHistoryAnalysis): string {
  const s = analysis.querySyntaxStats;
  const pct = (n: number) =>
    s.totalEvents > 0 ? `${Math.round((n / s.totalEvents) * 100)}%` : "0%";
  const lines = [
    `### 查询语法特征统计（共 ${s.totalEvents} 条有效检索，去重 ${s.uniqueQueries} 条，均长 ${s.avgLength} 字符）`,
    "",
    `- 内联 \`site:\`：${s.inlineSiteCount} (${pct(s.inlineSiteCount)}) | 精确引号 \`"..."\`：${s.quotedPhraseCount} (${pct(s.quotedPhraseCount)}) | 布尔 \`OR\`：${s.booleanOrCount} (${pct(s.booleanOrCount)}) | 负向 \`-exclude\`：${s.negativeExcludeCount} (${pct(s.negativeExcludeCount)}) | 年份词：${s.yearTagCount} (${pct(s.yearTagCount)}) | 含中文：${s.cjkCount} (${pct(s.cjkCount)})`,
    "",
    "### 第一类：大多数相似问题的搜索（高频查询模式）",
    "",
    "| 模式分类 | 命中次数 / 占比 | 代表性真实查询示例 |",
    "| :--- | :---: | :--- |"
  ];
  for (const p of analysis.commonPatterns) {
    const sampleStr = p.samples
      .slice(0, 2)
      .map((x) => `\`${x.replace(/\|/g, "\\|")}\``)
      .join("；");
    lines.push(`| ${p.name} | ${p.count} (${p.percentage}%) | ${sampleStr || "-"} |`);
  }
  lines.push(
    "",
    "### 第二类：有价值/复杂问题的搜索（同一问题重复多次检索）",
    "",
    formatCasesAsMarkdown(analysis.complexMultiSearchCases).trimEnd()
  );
  return `${lines.join("\n")}\n`;
}
