import { describe, expect, it } from "vitest";
import { normalizeUrl } from "../core/normalizer.js";
import {
  classifyDeveloperIntent,
  extractIssueNumbers,
  extractQuotedPhrases,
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

describe("optional routing intents", () => {
  it("treats a bare error code as an error_debug signal", () => {
    for (const query of ["ENOENT", "TS2345", "PGRST116", "ERR_MODULE_NOT_FOUND", "`ENOENT`"]) {
      expect(classifyDeveloperIntent(query)).toBe("error_debug");
      expect(parseDeveloperQuery(query).intent).toBe("error_debug");
    }
  });

  it("does not turn unrelated words into error codes", () => {
    expect(classifyDeveloperIntent("express middleware performance")).toBe("general");
    expect(classifyDeveloperIntent("user_id ordering performance")).toBe("general");
    expect(classifyDeveloperIntent("best coffee brewing ratio")).toBe("general");
  });

  it("detects quoted, backticked, and CJK-quoted exact phrases", () => {
    expect(extractQuotedPhrases('TypeError "cannot read properties of undefined"')).toContain(
      "cannot read properties of undefined"
    );
    expect(extractQuotedPhrases("`ENOENT` on startup")).toEqual(["enoent"]);
    expect(extractQuotedPhrases("「模块未找到」").length).toBe(1);
    expect(classifyDeveloperIntent('"maximum call stack size exceeded"')).toBe("error_debug");
    expect(parseDeveloperQuery('"cannot find module"').exactPatterns).toContain(
      "cannot find module"
    );
  });

  it("captures explicit issue numbers", () => {
    expect(extractIssueNumbers("GitHub issue #51234 and #998")).toEqual(["51234", "998"]);
    expect(extractIssueNumbers("next.js issue 51234")).toEqual(["51234"]);
    expect(parseDeveloperQuery("ENOENT issue #51234").issueNumbers).toContain("51234");
  });
});

describe("dedupe keeps distinct same-host pages", () => {
  it("keeps locale variants that share a title and host", () => {
    const en = mk(
      "Config Reference",
      "https://vitejs.dev/config/",
      "Vite configuration reference for the English docs."
    );
    const zh = mk("Config Reference", "https://vitejs.dev/zh/config/", "Vite 配置参考文档。");
    const ranked = rerank("Vite configuration reference documentation", [en, zh]);
    expect(ranked.map((item) => item.normalizedUrl)).toEqual(
      expect.arrayContaining([en.normalizedUrl, zh.normalizedUrl])
    );
  });

  it("keeps distinct versioned paths that share a title and host", () => {
    const v1 = mk("Router options", "https://example.com/docs/v1/router", "v1 router options.");
    const v2 = mk("Router options", "https://example.com/docs/v2/router", "v2 router options.");
    const ranked = rerank("router options documentation", [v1, v2]);
    expect(ranked).toHaveLength(2);
  });

  it("keeps distinct GitHub issues with identical titles", () => {
    const older = mk(
      "Cannot read properties of undefined",
      "https://github.com/acme/app/issues/111",
      "TypeError: Cannot read properties of undefined at render."
    );
    const exact = mk(
      "Cannot read properties of undefined",
      "https://github.com/acme/app/issues/222",
      "TypeError: Cannot read properties of undefined at render."
    );
    const ranked = rerank("TypeError cannot read properties of undefined issue 222", [
      older,
      exact
    ]);
    expect(ranked).toHaveLength(2);
    expect(ranked[0]?.normalizedUrl).toBe(exact.normalizedUrl);
  });

  it("still collapses true duplicates at the same path identity", () => {
    const lower = mk("Migration Guide", "https://example.com/docs/guide", "migration guide steps");
    const mixed = mk("Migration Guide", "https://example.com/Docs/Guide", "migration guide steps");
    const ranked = rerank("drizzle migration guide documentation", [lower, mixed]);
    expect(ranked).toHaveLength(1);
  });
});

describe("evidence ranking", () => {
  it("prioritizes official version evidence over version-tagged blogs", () => {
    const blog = mk(
      "React 19 changelog and breaking changes",
      "https://medium.com/@dev/react-19",
      "React 19 changelog: upgrade notes and breaking changes for hooks."
    );
    const official = mk(
      "React v19 – React",
      "https://react.dev/blog/2024/12/05/react-19",
      "Official React 19 release notes with the upgrade guide and breaking changes."
    );
    const ranked = rerank("React 19 changelog breaking changes", [blog, official]);
    expect(ranked[0]?.normalizedUrl).toBe(official.normalizedUrl);
  });

  it("prefers exact GitHub issues over unrelated issues from the same repo", () => {
    const unrelated = mk(
      "Windows build fails",
      "https://github.com/acme/app/issues/77",
      "Unrelated Windows build failure report."
    );
    const exact = mk(
      "ENOENT spawn node",
      "https://github.com/acme/app/issues/88",
      "ENOENT spawn node when starting the CLI."
    );
    const scored = scoreResults("ENOENT spawn node issue", [unrelated, exact]);
    expect(scored[1]?.signals.issue).toBeGreaterThan(scored[0]?.signals.issue ?? 0);
    const ranked = rerank("ENOENT spawn node issue", [unrelated, exact]);
    expect(ranked[0]?.normalizedUrl).toBe(exact.normalizedUrl);
  });

  it("keeps general ordering conservative for same-host equal-score results", () => {
    const a = mk("Coffee ratio", "https://example.com/coffee/a", "coffee ratio guide");
    const b = mk("Coffee ratio", "https://example.com/coffee/b", "coffee ratio guide");
    expect(rerank("coffee ratio", [a, b])).toEqual([a, b]);
  });
});
