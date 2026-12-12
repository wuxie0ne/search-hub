import { describe, expect, it } from "vitest";
import { normalizeUrl } from "../core/normalizer.js";
import {
  classifyDeveloperIntent,
  domainQuality,
  extractExactErrorPatterns,
  extractVersions,
  needsMoreEvidence,
  parseDeveloperQuery,
  rerank,
  scoreResults
} from "../core/relevance.js";
import type { SearchResult } from "../core/types.js";

function mk(
  title: string,
  url: string,
  snippet: string,
  providers: readonly string[] = ["tavily"]
): SearchResult {
  return {
    title,
    url,
    normalizedUrl: normalizeUrl(url) ?? url,
    snippet,
    providers
  };
}

describe("developer query understanding", () => {
  it("classifies deterministic developer intents", () => {
    expect(classifyDeveloperIntent("TypeError: Cannot find module better-sqlite3")).toBe(
      "error_debug"
    );
    expect(classifyDeveloperIntent("Next.js hydration failed error issue 51234")).toBe(
      "error_debug"
    );
    expect(classifyDeveloperIntent("GitHub issue regression workaround needed")).toBe(
      "issue_tracking"
    );
    expect(classifyDeveloperIntent("Vite 8 changelog breaking changes")).toBe("version_release");
    expect(classifyDeveloperIntent("React use hook official documentation")).toBe("api_docs");
    expect(classifyDeveloperIntent("best coffee brewing ratio")).toBe("general");
  });

  it("extracts exact error patterns and versions", () => {
    expect(extractExactErrorPatterns("SQLITE_BUSY database is locked")).toContain("sqlite_busy");
    expect(extractExactErrorPatterns('TypeError "cannot read properties of undefined"')).toEqual(
      expect.arrayContaining(["typeerror", "cannot read properties of undefined"])
    );
    expect(extractVersions("Node.js 24 and React 19.1.0 upgrade")).toEqual(
      expect.arrayContaining(["24", "19.1.0"])
    );
    expect(parseDeveloperQuery("Vite 8 changelog").wantsRelease).toBe(true);
  });
});

describe("rerank", () => {
  it("promotes the exact error report over generic blog posts", () => {
    const exact = mk(
      "TypeError Cannot find module better-sqlite3",
      "https://github.com/WiseLibs/better-sqlite3/issues/1023",
      "TypeError: Cannot find module better-sqlite3 after Node.js upgrade."
    );
    const generic = mk(
      "Node.js modules overview",
      "https://medium.com/@dev/modules-overview",
      "A generic introduction to Node.js modules."
    );
    const docs = mk(
      "Modules: CommonJS modules | Node.js",
      "https://nodejs.org/api/modules.html",
      "Official Node.js documentation for CommonJS modules."
    );
    const ranked = rerank("TypeError Cannot find module better-sqlite3", [generic, docs, exact]);
    expect(ranked[0]).toBe(exact);
  });

  it("promotes official documentation for API questions", () => {
    const w3 = mk(
      "React hooks tutorial",
      "https://www.w3schools.com/react/react_hooks.asp",
      "Beginner React hooks tutorial."
    );
    const official = mk(
      "use – React",
      "https://react.dev/reference/react/use",
      "Official React 19 documentation for the use hook."
    );
    const blog = mk(
      "Understanding the use hook",
      "https://medium.com/@frontend/use-hook",
      "A blog post about React hooks."
    );
    const ranked = rerank("React 19 use hook official documentation", [w3, blog, official]);
    expect(ranked[0]).toBe(official);
  });

  it("promotes release notes and matching versions for release queries", () => {
    const old = mk(
      "Vite 5 build optimization tips",
      "https://medium.com/@frontend/vite-5-build",
      "Older Vite 5 build configuration advice."
    );
    const changelog = mk(
      "Vite 8 changelog",
      "https://vitejs.dev/changelog",
      "Official Vite 8 changelog covering rolldownOptions and codeSplitting."
    );
    const notes = mk(
      "Random build notes",
      "https://dev.to/example/build-notes",
      "Notes about codeSplitting."
    );
    const ranked = rerank("Vite 8 rolldownOptions codeSplitting changelog", [
      old,
      notes,
      changelog
    ]);
    expect(ranked[0]).toBe(changelog);
  });

  it("promotes tracked issues for failure reports", () => {
    const blog = mk(
      "Fixing hydration errors in Next.js",
      "https://medium.com/@frontend/fixing-nextjs-hydration",
      "General advice for hydration errors."
    );
    const issue = mk(
      "Hydration failed because the server rendered HTML didn't match #51234",
      "https://github.com/vercel/next.js/issues/51234",
      "Issue 51234: hydration failed error reproduction and workaround for Next.js."
    );
    const docs = mk(
      "Hydration error | Next.js",
      "https://nextjs.org/docs/messages/react-hydration-error",
      "Official Next.js documentation explaining hydration failed errors."
    );
    const ranked = rerank("Next.js hydration failed error issue 51234", [blog, docs, issue]);
    expect(ranked[0]).toBe(issue);
  });

  it("deduplicates normalized URLs while preserving the strongest copy", () => {
    const official = mk(
      "Migrations | Drizzle ORM",
      "https://orm.drizzle.team/docs/migrations",
      "Official drizzle-kit migrations documentation for SQLite foreign keys."
    );
    const duplicate = mk(
      "Migrations | Drizzle ORM",
      "https://orm.drizzle.team/docs/migrations?utm_source=newsletter",
      "Official drizzle-kit migrations documentation for SQLite foreign keys."
    );
    const blog = mk(
      "Drizzle migration notes",
      "https://medium.com/@data/drizzle-notes",
      "Notes about migrations."
    );
    const ranked = rerank("drizzle-kit migrations sqlite foreign keys official documentation", [
      duplicate,
      blog,
      official
    ]);
    expect(ranked).toHaveLength(2);
    expect(new Set(ranked.map((item) => item.normalizedUrl)).size).toBe(2);
    expect(ranked[0]?.normalizedUrl).toBe("https://orm.drizzle.team/docs/migrations");
  });

  it("keeps general queries conservative when scores are close", () => {
    const first = mk("Coffee brewing ratio", "https://example.com/a", "coffee brewing ratio guide");
    const second = mk(
      "Coffee brewing ratio",
      "https://example.org/b",
      "coffee brewing ratio guide"
    );
    const third = mk("Coffee brewing ratio", "https://example.net/c", "coffee brewing ratio guide");
    const ranked = rerank("best coffee brewing ratio", [first, second, third]);
    expect(ranked).toEqual([first, second, third]);
  });

  it("is deterministic and does not mutate its input", () => {
    const input = [
      mk("A", "https://medium.com/@a/a", "node net lookup"),
      mk("B", "https://nodejs.org/api/net.html", "Node.js net lookup options API documentation"),
      mk("C", "https://example.com/c", "unrelated")
    ];
    const snapshot = [...input];
    const first = rerank("Node.js net lookup options", input);
    const second = rerank("Node.js net lookup options", input);
    expect(first).toEqual(second);
    expect(input).toEqual(snapshot);
    expect(first).toHaveLength(3);
  });

  it("scores domain quality and exposes signal breakdown", () => {
    expect(domainQuality("https://nodejs.org/api/net.html")).toBe(1);
    expect(domainQuality("https://www.pinterest.com/pin/1")).toBeLessThan(0.2);
    const signals = scoreResults("React use hook documentation", [
      mk("use – React", "https://react.dev/reference/react/use", "Official documentation")
    ])[0]?.signals;
    expect(signals?.docs).toBe(1);
    expect(signals?.domainQuality).toBe(1);
    expect(signals?.score).toBeGreaterThan(0.5);
  });
});

describe("needsMoreEvidence", () => {
  it("requests evidence for empty or weak developer results", () => {
    expect(needsMoreEvidence("React use hook documentation", [])).toBe(true);
    expect(
      needsMoreEvidence("SQLITE_BUSY database is locked", [
        mk("SQLite tutorial", "https://medium.com/@data/sqlite", "A generic SQLite tutorial.")
      ])
    ).toBe(true);
    expect(
      needsMoreEvidence("TypeError Cannot find module better-sqlite3", [
        mk("Node modules", "https://medium.com/@dev/modules", "An introduction to modules.")
      ])
    ).toBe(true);
  });

  it("accepts strong authoritative evidence", () => {
    expect(
      needsMoreEvidence("React use hook official documentation", [
        mk("use – React", "https://react.dev/reference/react/use", "Official React documentation.")
      ])
    ).toBe(false);
    expect(
      needsMoreEvidence("SQLITE_BUSY database is locked WAL mode", [
        mk(
          "Write-Ahead Logging | SQLite",
          "https://sqlite.org/wal.html",
          "SQLITE_BUSY database is locked behavior under WAL mode."
        )
      ])
    ).toBe(false);
  });

  it("stays conservative for ordinary general queries", () => {
    expect(
      needsMoreEvidence("best coffee brewing ratio", [
        mk("Coffee brewing ratio", "https://example.com/coffee", "A coffee brewing ratio guide.")
      ])
    ).toBe(false);
  });
});
