import { describe, expect, it } from "vitest";
import { indexMarkdownHeadings } from "../core/markdown-headings.js";

describe("Markdown outlines", () => {
  it("uses UTF-16 offsets in the original text and skips fenced and indented code", () => {
    const markdown = [
      "# 简介 🚀 #",
      "````markdown",
      "## Hidden",
      "```",
      "# Still hidden",
      "````",
      "~~~js",
      "### Hidden as well",
      "~~~",
      "    ### Indented code",
      "### 6.2 Model Variations ###",
      "####### Too many hashes",
      "#missingSpace"
    ].join("\r\n");
    const outline = indexMarkdownHeadings(markdown);
    expect(outline).toEqual({
      headings: [
        { level: 1, text: "简介 🚀", offset: 0 },
        { level: 3, text: "6.2 Model Variations", offset: markdown.indexOf("### 6.2") }
      ],
      headingsTruncated: false
    });
  });

  it("caps both the number of headings and the serialized outline length", () => {
    const many = indexMarkdownHeadings("# Heading\n".repeat(60));
    expect(many.headings).toHaveLength(50);
    expect(many.headingsTruncated).toBe(true);

    const long = indexMarkdownHeadings(`# ${'"'.repeat(200)}\n`.repeat(50));
    expect(Buffer.byteLength(JSON.stringify(long.headings))).toBeLessThanOrEqual(4_000);
    expect(long.headings.length).toBeLessThan(50);
    expect(long.headingsTruncated).toBe(true);
  });
});
