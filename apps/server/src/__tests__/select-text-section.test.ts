import { expect, it } from "vitest";
import { selectText } from "../core/select-text.js";

const markdown = [
  "# Guide",
  "Intro text.",
  "",
  "## Install",
  "",
  "Run the installer:",
  "",
  "```bash",
  "npm i foo",
  "| not | a table |",
  "```",
  "",
  "| Name | Value |",
  "| --- | --- |",
  "| a | 1 |",
  "",
  "See [Docs](https://example.org/docs) and [Docs again](https://example.org/docs).",
  "![Logo](https://example.org/logo.png)",
  "",
  "### Details",
  "",
  "Nested [API](https://example.org/api).",
  "",
  "## Usage",
  "",
  "Usage body."
].join("\n");

const page = {
  url: "https://example.org",
  kind: "markdown" as const,
  fetchedAt: "",
  content: markdown
};
const table = "| Name | Value |\n| --- | --- |\n| a | 1 |";
const code = ["```bash", "npm i foo", "| not | a table |", "```"].join("\n");

it("selects a heading section inclusive of nested headings until the next peer", () => {
  const install = selectText(page, true, { section: "install" });
  expect(install.content.startsWith("## Install")).toBe(true);
  expect(install.content).toContain("### Details");
  expect(install.content).not.toContain("Usage body");
  expect(install.totalLength).toBe(install.content.length);
});

it("resolves nested section paths to the innermost range", () => {
  expect(selectText(page, true, { section: "Install > Details" }).content).toBe(
    "### Details\n\nNested [API](https://example.org/api)."
  );
});

it("returns empty text and adds a quality note when the section is missing", () => {
  const missing = selectText(page, true, { section: "Deploy" });
  expect(missing.qualityNotes?.at(-1)).toMatchObject({ code: "section_not_found" });
  expect(missing.content).toBe("");
  expect(missing.totalLength).toBe(0);
});

it("extracts tables and code blocks without leaking fenced content", () => {
  expect(selectText(page, true, { extract: "tables" }).content).toBe(table);
  expect(selectText(page, true, { extract: "codeBlocks" }).content).toBe(code);
  expect(selectText(page, true, { section: "Install", extract: "tables" }).content).toBe(table);
});

it("extracts de-duplicated links outside fences and images", () => {
  expect(selectText(page, true, { extract: "links" }).content).toBe(
    "- [Docs](https://example.org/docs)\n- [API](https://example.org/api)"
  );
});

it("notes an empty extraction and returns no unrelated text", () => {
  const empty = selectText(page, true, { section: "Usage", extract: "tables" });
  expect(empty.qualityNotes?.at(-1)).toMatchObject({ code: "extract_empty" });
  expect(empty.content).toBe("");
});

it("paginates inside the selected content", () => {
  const section = selectText(page, true, { section: "Install" });
  const first = selectText(page, true, { section: "Install", maxCharacters: 40 });
  expect(first.totalLength).toBe(section.content.length);
  expect(first.truncated).toBe(true);
  expect(first.nextOffset).toBe(40);
  const rest = selectText(page, true, {
    section: "Install",
    maxCharacters: 5_000,
    offset: first.nextOffset ?? 0
  });
  expect(first.content + rest.content).toBe(section.content);
});

it("keeps find scoped to the selected content", () => {
  const found = selectText(page, true, {
    section: "Install",
    find: "Nested",
    contextCharacters: 10
  });
  expect(found.matches).toHaveLength(1);
  expect(found.matches?.[0]?.heading).toBe("Details");
  expect(selectText(page, true, { section: "Install", find: "Usage body" }).matches).toHaveLength(
    0
  );
});

it("builds the outline from the selected section only", () => {
  const outline = selectText(page, true, { section: "Install", headingsOnly: true });
  expect(outline.headings?.map((heading) => heading.text)).toEqual(["Install", "Details"]);
  expect(outline.content).toBe("");
});
