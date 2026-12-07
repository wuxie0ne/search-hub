import type { FetchHeading } from "./types.js";

const MAX_HEADINGS = 50;
const MAX_OUTLINE_CHARACTERS = 4_000;

/** Index ATX headings in the final Markdown using the same UTF-16 offsets as String.slice. */
export function indexMarkdownHeadings(markdown: string): {
  headings: FetchHeading[];
  headingsTruncated: boolean;
} {
  const headings: FetchHeading[] = [];
  let fence: string | undefined;
  let serializedLength = 2; // Array brackets

  for (const match of markdown.matchAll(/(?:^|\r\n|\r|\n)([^\r\n]*)/g)) {
    const line = match[1] ?? "";
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const marker = fenceMatch?.[1];
    const info = fenceMatch?.[2] ?? "";
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && !info.trim()) {
        fence = undefined;
      }
      continue;
    }
    if (marker && (marker[0] === "~" || !info.includes("`"))) {
      fence = marker;
      continue;
    }

    const headingMatch = /^ {0,3}(#{1,6})(?=[ \t]|$)(.*)$/.exec(line);
    if (!headingMatch) continue;
    const [, hashes = "", content = ""] = headingMatch;
    const text = content.replace(/[ \t]+#+[ \t]*$/, "").trim();
    if (!text) continue;
    if (
      headings.length >= MAX_HEADINGS ||
      text.length + serializedLength > MAX_OUTLINE_CHARACTERS
    ) {
      return { headings, headingsTruncated: true };
    }

    const offset = match.index + match[0].length - line.length;
    const heading = { level: hashes.length, text, offset };
    serializedLength += JSON.stringify(heading).length + (headings.length > 0 ? 1 : 0);
    if (serializedLength > MAX_OUTLINE_CHARACTERS) return { headings, headingsTruncated: true };
    headings.push(heading);
  }

  return { headings, headingsTruncated: false };
}
