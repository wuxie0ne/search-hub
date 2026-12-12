/** Select Markdown blocks (tables, fenced code, links) while respecting code fences. */

export type MarkdownBlockKind = "tables" | "codeBlocks" | "links";

interface BlockLine {
  readonly text: string;
  readonly inFence: boolean;
  readonly opensFence: boolean;
  readonly closesFence: boolean;
}

const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const LINK = /(!?)\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g;

function splitLines(markdown: string): BlockLine[] {
  const lines: BlockLine[] = [];
  let fence: string | undefined;

  for (const match of markdown.matchAll(/(?:^|\r\n|\r|\n)([^\r\n]*)/g)) {
    const text = match[1] ?? "";
    const fenceMatch = FENCE_LINE.exec(text);
    const marker = fenceMatch?.[1];
    const info = fenceMatch?.[2] ?? "";

    if (fence) {
      const closes = Boolean(
        marker && marker[0] === fence[0] && marker.length >= fence.length && !info.trim()
      );
      if (closes) fence = undefined;
      lines.push({ text, inFence: true, opensFence: false, closesFence: closes });
      continue;
    }
    if (marker && (marker[0] === "~" || !info.includes("`"))) {
      fence = marker;
      lines.push({ text, inFence: true, opensFence: true, closesFence: false });
      continue;
    }
    lines.push({ text, inFence: false, opensFence: false, closesFence: false });
  }

  return lines;
}

function join(lines: readonly BlockLine[], from: number, to: number): string {
  return lines
    .slice(from, to + 1)
    .map((line) => line.text)
    .join("\n");
}

/** GFM tables, copied verbatim (header row, delimiter row, body rows). */
export function extractTables(markdown: string): string[] {
  const lines = splitLines(markdown);
  const tables: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const header = lines[i]!;
    const delimiter = lines[i + 1];
    if (header.inFence || !delimiter || delimiter.inFence) continue;
    if (!header.text.includes("|") || !delimiter.text.includes("|")) continue;
    if (!TABLE_DELIMITER.test(delimiter.text)) continue;
    let end = i + 2;
    while (
      end < lines.length &&
      !lines[end]!.inFence &&
      lines[end]!.text.trim() &&
      lines[end]!.text.includes("|")
    ) {
      end++;
    }
    tables.push(join(lines, i, end - 1));
    i = end - 1;
  }
  return tables;
}

/** Fenced code blocks including their fence markers and info string. */
export function extractCodeBlocks(markdown: string): string[] {
  const lines = splitLines(markdown);
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]!.opensFence) continue;
    let end = i + 1;
    while (end < lines.length && !lines[end]!.closesFence) end++;
    const last = Math.min(end, lines.length - 1);
    blocks.push(join(lines, i, last));
    i = last;
  }
  return blocks;
}

/** Markdown links as a de-duplicated list, skipping images and fenced code. */
export function extractLinks(markdown: string): string[] {
  const links: string[] = [];
  const seen = new Set<string>();
  for (const line of splitLines(markdown)) {
    if (line.inFence) continue;
    for (const match of line.text.matchAll(LINK)) {
      if (match[1] === "!") continue;
      const target = match[3] ?? "";
      if (!target || seen.has(target)) continue;
      seen.add(target);
      const label = (match[2] ?? "").trim() || target;
      links.push(`- [${label}](${target})`);
    }
  }
  return links;
}

const JOINERS: Record<MarkdownBlockKind, string> = {
  tables: "\n\n",
  codeBlocks: "\n\n",
  links: "\n"
};

export function isMarkdownBlockKind(value: string): value is MarkdownBlockKind {
  return value === "tables" || value === "codeBlocks" || value === "links";
}

export function extractMarkdownBlocks(markdown: string, kind: MarkdownBlockKind): string {
  const blocks =
    kind === "tables"
      ? extractTables(markdown)
      : kind === "codeBlocks"
        ? extractCodeBlocks(markdown)
        : extractLinks(markdown);
  return blocks.join(JOINERS[kind]);
}
