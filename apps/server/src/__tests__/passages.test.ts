import { expect, it } from "vitest";
import { selectPassages } from "../core/passages.js";
import { selectText } from "../core/select-text.js";

const doc = [
  "# Install",
  "Run pnpm install to install dependencies.",
  "",
  "# Retry Policy",
  "The retry policy uses exponential backoff with jitter.",
  "Configure the retry policy with retry.maxAttempts.",
  "",
  "```ts",
  "const retry = { maxAttempts: 3 };",
  "```",
  "",
  "# Telemetry",
  "Telemetry exports OpenTelemetry spans."
].join("\n");

const page = { url: "https://example.org", kind: "markdown" as const, fetchedAt: "", content: doc };

it("ranks the relevant excerpt and keeps original offsets and heading context", () => {
  const selection = selectPassages(doc, "retry policy exponential backoff");
  expect(selection.truncated).toBe(false);
  expect(selection.notes).toEqual([]);
  expect(selection.matches).toHaveLength(1);
  const [match] = selection.matches;
  expect(match!.heading).toBe("Retry Policy");
  expect(match!.content).toContain("exponential backoff");
  expect(match!.content).toContain("maxAttempts: 3");
  expect(doc.slice(match!.offset, match!.offset + match!.content.length)).toBe(match!.content);
});

it("supports Chinese queries through CJK bigram tokens", () => {
  const text = "# 安装\n使用 pnpm 安装依赖。\n\n# 重试策略\n重试策略使用指数退避和抖动。";
  const selection = selectPassages(text, "重试 退避");
  expect(selection.matches).toHaveLength(1);
  expect(selection.matches[0]!.heading).toBe("重试策略");
  expect(selection.matches[0]!.content).toContain("指数退避");
});

it("does not return the same passage twice", () => {
  const text = "# A\nshared answer text goes here\n\n# B\nshared answer text goes here";
  const selection = selectPassages(text, "shared answer");
  expect(selection.matches).toHaveLength(1);
});

it("caps output characters and points nextOffset at the continuation", () => {
  const paragraphs = ["a", "b", "c"].map(
    (fill, index) => `needle section ${index} ${fill.repeat(180)}`
  );
  const text = paragraphs.join("\n\n");
  const selection = selectPassages(text, "needle", { maxCharacters: 250 });
  expect(selection.matches).toHaveLength(2);
  expect(selection.matches[0]!.content.length).toBe(paragraphs[0]!.length);
  expect(selection.matches[1]!.content.length).toBe(250 - paragraphs[0]!.length);
  expect(selection.truncated).toBe(true);
  expect(selection.nextOffset).toBe(
    selection.matches[1]!.offset + selection.matches[1]!.content.length
  );
});

it("returns an actionable note instead of unrelated excerpts", () => {
  const selection = selectPassages(doc, "kubernetes helm chart");
  expect(selection.matches).toEqual([]);
  expect(selection.notes[0]?.code).toBe("no_relevant_passage");
  expect(selection.notes[0]?.message).toContain("find=");
});

it("bounds analysis on very large inputs", () => {
  const text = "lorem ipsum dolor sit amet\n\n".repeat(12_000);
  const selection = selectPassages(text, "lorem");
  expect(selection.notes[0]?.code).toBe("passage_scan_limited");
  expect(selection.matches.length).toBeGreaterThan(0);
});

it("integrates with selectText pagination, section, find, and headings", () => {
  const first = selectText(page, false, { query: "retry policy backoff" });
  expect(first.matches?.[0]?.content).toContain("exponential backoff");

  const next = selectText(page, false, {
    query: "retry policy backoff",
    offset: first.nextOffset ?? 0
  });
  expect(next.matches?.every((match) => match.offset >= (first.nextOffset ?? 0))).toBe(true);

  const literal = selectText(page, false, { query: "telemetry", find: "exponential" });
  expect(literal.matches?.[0]?.offset).toBe(doc.indexOf("exponential"));

  const section = selectText(page, false, { query: "backoff", section: "Retry Policy" });
  expect(section.matches?.[0]?.heading).toBe("Retry Policy");
  expect(section.totalLength).toBeLessThan(doc.length);

  const headings = selectText(page, false, { query: "retry", headingsOnly: true });
  expect(headings.headings).toHaveLength(3);
  expect(headings.matches).toBeUndefined();

  const missing = selectText(page, false, { query: "kubernetes helm" });
  expect(missing.matches).toEqual([]);
  expect(missing.qualityNotes?.some((note) => note.code === "no_relevant_passage")).toBe(true);
});

it("keeps the actual evidence and accurate offsets in a long paragraph", () => {
  const text = "irrelevant ".repeat(300) + " DNS timeout solution";
  const result = selectPassages(text, "DNS timeout", { maxCharacters: 200 });
  const match = result.matches[0]!;
  expect(match.content).toContain("DNS timeout");
  expect(match.content.length).toBeLessThanOrEqual(200);
  expect(text.slice(match.offset, match.offset + match.content.length)).toBe(match.content);
});
it("does not collapse distinct answers with the same opening", () => {
  const prefix = "Shared paragraph ".repeat(20);
  const text = prefix + " option alpha\n\n" + prefix + " option beta";
  expect(selectPassages(text, "option").matches).toHaveLength(2);
});
