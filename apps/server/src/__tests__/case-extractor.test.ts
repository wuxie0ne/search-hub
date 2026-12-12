import { describe, expect, it } from "vitest";
import {
  analyzeSearchHistory,
  anonymizeSessionId,
  extractValuableCases,
  formatAnalysisAsMarkdown,
  formatCasesAsMarkdown,
  parseOpenCodeToolPart,
  parseTranscriptJsonl,
  querySimilarity,
  redactSensitiveText,
  sanitizeSourcePath,
  tokenizeQuery,
  type RawSearchEvent
} from "../core/case-extractor.js";

describe("case extractor", () => {
  it("redacts tokens, API keys, emails, session IDs, and user home paths", () => {
    const raw =
      "Bearer sh_live_example_dummyToken1234567890 tvly-dev-abcdef12345 user@example.com /home/alice/src/search-hub";
    const cleaned = redactSensitiveText(raw);
    expect(cleaned).not.toContain("sh_live_example");
    expect(cleaned).not.toContain("tvly-dev-abcdef12345");
    expect(cleaned).not.toContain("user@example.com");
    expect(cleaned).not.toContain("/home/alice/");
    expect(cleaned).toContain("/home/user/");
    expect(cleaned).toContain("[REDACTED_EMAIL]");

    expect(sanitizeSourcePath("/home/alice/.local/share/opencode/opencode.db")).toBe(
      "~/.local/share/opencode/opencode.db"
    );
    expect(anonymizeSessionId("playground", "token")).toBe("playground");
    const rawUuid = "11111111-2222-3333-4444-555555555555";
    const anon1 = anonymizeSessionId(rawUuid, "transcript");
    const anon2 = anonymizeSessionId(rawUuid, "transcript");
    expect(anon1).toBe(anon2);
    expect(anon1).toMatch(/^transcript:[a-f0-9]{8}$/);
    expect(anon1).not.toContain("11111111");
  });

  it("tokenizes English code identifiers and CJK bigrams and computes query similarity", () => {
    const tokens = tokenizeQuery("PostgreSQL 慢查询优化 EXPLAIN ANALYZE 索引");
    expect(tokens.has("postgresql")).toBe(true);
    expect(tokens.has("explain")).toBe(true);
    expect(tokens.has("慢查")).toBe(true);

    const simSameTopic = querySimilarity(
      "React 19 useEffect cleanup function official documentation",
      "React useEffect cleanup function best practices memory leak"
    );
    const simDifferentTopic = querySimilarity(
      "React 19 useEffect cleanup function official documentation",
      "Docker buildx linux/arm64 better-sqlite3 alpine error"
    );
    expect(simSameTopic).toBeGreaterThanOrEqual(0.35);
    expect(simDifferentTopic).toBeLessThan(0.15);
  });

  it("parses Claude tool_use, Codex function_call, Antigravity nested calls, and search_many arrays", () => {
    const jsonl = [
      "not valid json line",
      JSON.stringify({
        timestamp: "2026-12-02T04:20:00Z",
        message: {
          content: [
            {
              type: "tool_use",
              name: "search_web",
              input: { query: "React 19 upgrade guide", intent: "general", strategy: "auto" }
            }
          ]
        }
      }),
      JSON.stringify({
        timestamp: "2026-12-02T04:21:00Z",
        function: {
          name: "mcp__searchhub__search_many",
          arguments: JSON.stringify({
            queries: ["React 19 use hook docs", "Hono CORS credentials"]
          })
        }
      }),
      JSON.stringify({
        createdAt: 1764649300,
        event: {
          toolCall: {
            toolName: "web_search",
            args: { query: "Python 3.14 release date new features", intent: "news" }
          }
        }
      })
    ].join("\n");

    const events = parseTranscriptJsonl(jsonl, "sess-1");
    expect(events).toHaveLength(4);
    expect(events.map((e) => e.query)).toEqual([
      "React 19 upgrade guide",
      "React 19 use hook docs",
      "Hono CORS credentials",
      "Python 3.14 release date new features"
    ]);
    expect(events[3]?.intent).toBe("news");
  });

  it("clusters multi-hop reformulations and failed retries within time window into ranked cases", () => {
    const base = Date.parse("2026-12-02T04:20:00Z");
    const events: RawSearchEvent[] = [
      // Cluster 1: 3 reformulations within 4 minutes + 1 error -> high-value error_debug case
      {
        query: "PostgreSQL 慢查询优化 EXPLAIN ANALYZE",
        timestampMs: base,
        sessionId: "s1",
        source: "searchhub_db",
        status: "error",
        resultCount: 0
      },
      {
        query: "PostgreSQL 慢查询优化 EXPLAIN ANALYZE 索引",
        timestampMs: base + 120_000,
        sessionId: "s1",
        source: "searchhub_db",
        status: "success",
        resultCount: 5
      },
      {
        query: "PostgreSQL index types B-tree GIN when to use",
        timestampMs: base + 180_000,
        sessionId: "s1",
        source: "searchhub_db",
        status: "success",
        resultCount: 5
      },
      // Cluster 2: same query retried after failure -> kept because includeFailedRetries=true
      {
        query: "Node.js JWT authentication httpOnly cookie",
        timestampMs: base + 300_000,
        sessionId: "s1",
        source: "searchhub_db",
        status: "error",
        resultCount: 0
      },
      {
        query: "Node.js JWT authentication httpOnly cookie",
        timestampMs: base + 330_000,
        sessionId: "s1",
        source: "searchhub_db",
        status: "success",
        resultCount: 3
      },
      // Single-shot query -> ignored
      {
        query: "CSS Grid layout responsive 2 column auto-fit minmax",
        timestampMs: base + 400_000,
        sessionId: "s1",
        source: "searchhub_db",
        status: "success",
        resultCount: 3
      },
      // Outside 15-min window from cluster 1 -> separate single-shot, ignored
      {
        query: "PostgreSQL 慢查询优化 EXPLAIN ANALYZE 索引",
        timestampMs: base + 25 * 60_000,
        sessionId: "s1",
        source: "searchhub_db",
        status: "success",
        resultCount: 5
      }
    ];

    const cases = extractValuableCases(events, { windowMs: 15 * 60_000 });
    expect(cases).toHaveLength(2);
    expect(cases[0]?.uniqueReformulations).toBeGreaterThanOrEqual(2);
    expect(cases[0]?.hadFailureOrEmpty).toBe(true);
    expect(cases[0]?.canonicalQuery).toContain("PostgreSQL");
    expect(cases[1]?.canonicalQuery).toBe("Node.js JWT authentication httpOnly cookie");
    expect(formatCasesAsMarkdown(cases)).toContain("| ID |");
  });

  it("unwraps Antigravity double-quoted queries, parses OpenCode tool parts, and runs two-bucket analysis", () => {
    const agLine = JSON.stringify({
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-01T04:26:44Z",
      tool_calls: [
        {
          name: "search_web",
          args: { query: '"\\"login/qrcode/unikey\\" \\"type\\" 1 3 NeteaseCloudMusicApiEnhanced"' }
        }
      ]
    });
    const agEvents = parseTranscriptJsonl(agLine, "ag-sess");
    expect(agEvents).toHaveLength(1);
    expect(agEvents[0]?.query).toBe(
      '"login/qrcode/unikey" "type" 1 3 NeteaseCloudMusicApiEnhanced'
    );

    const ocData = JSON.stringify({
      tool: "websearch",
      state: { input: { query: 'github "mygo" "android" app "egoist/mygo" -mygo-cloudmusic' } }
    });
    const ocEvents = parseOpenCodeToolPart(ocData, "opencode:ses_1", 1795955604155);
    expect(ocEvents).toHaveLength(1);
    expect(ocEvents[0]?.source).toBe("opencode_db");

    const allEvents = [
      ...agEvents,
      ...ocEvents,
      {
        query: "site:github.com/rinchao0721/Melodia",
        timestampMs: Date.parse("2026-11-29T13:32:26Z"),
        sessionId: "ag-2",
        source: "transcript" as const
      },
      {
        query: '"rinchao0721/Melodia" github android UI layout',
        timestampMs: Date.parse("2026-11-29T13:32:30Z"),
        sessionId: "ag-2",
        source: "transcript" as const
      }
    ];
    const analysis = analyzeSearchHistory(allEvents);
    expect(analysis.querySyntaxStats.totalEvents).toBe(4);
    expect(analysis.querySyntaxStats.inlineSiteCount).toBe(1);
    expect(analysis.querySyntaxStats.negativeExcludeCount).toBe(1);
    expect(analysis.commonPatterns.length).toBeGreaterThan(0);
    expect(analysis.complexMultiSearchCases).toHaveLength(1);
    expect(formatAnalysisAsMarkdown(analysis)).toContain("第一类");
  });
});

it("recognizes direct provider search calls but ignores URL readers", () => {
  const lines = ["mcp__tavily__tavily_search", "mcp__exa__search", "mcp__exa__fetch"].map((name) =>
    JSON.stringify({ payload: { name, arguments: JSON.stringify({ q: "public docs" }) } })
  );
  expect(parseTranscriptJsonl(lines.join("\n"), "example").map((e) => e.query)).toEqual([
    "public docs",
    "public docs"
  ]);
});
