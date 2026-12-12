import { expect, it } from "vitest";
import { extractCodeBlocks, extractLinks, extractTables } from "../core/markdown-blocks.js";
import { findSectionRange, scanHeadings } from "../core/markdown-section.js";

const lines = (...input: string[]) => input.join("\n");

it("ignores headings, tables, and links inside fenced code", () => {
  const markdown = lines(
    "# Real",
    "~~~md",
    "# Fake",
    "| a | b |",
    "| --- | --- |",
    "[Inside](https://example.org/fence)",
    "~~~",
    "[Outside](https://example.org/out)"
  );
  expect(scanHeadings(markdown).map((heading) => heading.text)).toEqual(["Real"]);
  expect(findSectionRange(markdown, "Fake")).toBeUndefined();
  expect(extractTables(markdown)).toEqual([]);
  expect(extractLinks(markdown)).toEqual(["- [Outside](https://example.org/out)"]);
});

it("requires a delimiter row for tables and stops at blank lines", () => {
  const markdown = lines("| a | b |", "| --- | --- |", "| 1 | 2 |", "", "| not | a table |");
  expect(extractTables(markdown)).toEqual(["| a | b |\n| --- | --- |\n| 1 | 2 |"]);
});

it("keeps unterminated code fences to the end of the text", () => {
  expect(extractCodeBlocks(lines("intro", "```ts", "const a = 1;"))).toEqual([
    "```ts\nconst a = 1;"
  ]);
});

it("splits sections at the next peer and includes deeper headings", () => {
  const markdown = lines("# A", "a", "## A1", "a1", "### A1a", "deep", "## A2", "a2", "# B");
  const a1 = findSectionRange(markdown, "A1");
  expect(markdown.slice(a1!.start, a1!.end)).toBe("## A1\na1\n### A1a\ndeep");
  expect(findSectionRange(markdown, "B")?.heading.level).toBe(1);
});
