import { expect, it } from "vitest";
import { selectText } from "../core/select-text.js";
const page = {
  url: "https://example.org",
  kind: "markdown" as const,
  fetchedAt: "",
  content: "# Guide\nA.B\na.b\naxb\n中文"
};
it("finds literal strings with stable full-page offsets and continuation", () => {
  const first = selectText(page, true, { find: "a.b", maxMatches: 1, contextCharacters: 0 });
  expect(first.matches).toEqual([{ offset: 8, content: "A.B", heading: "Guide" }]);
  expect(first.nextOffset).toBe(12);
  expect(selectText(page, true, { find: "a.b", offset: 12 }).matches).toHaveLength(1);
  expect(selectText(page, true, { find: "中文" }).matches).toHaveLength(1);
});
it("restricts reading to inclusive source lines", () => {
  expect(selectText(page, false, { startLine: 2, endLine: 3 })).toMatchObject({
    offset: 8,
    content: "A.B\na.b\n",
    nextOffset: null
  });
});
