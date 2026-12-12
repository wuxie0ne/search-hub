import type { FetchQualityNote } from "./types.js";
import { extractMarkdownBlocks, isMarkdownBlockKind } from "./markdown-blocks.js";
import { findSectionRange } from "./markdown-section.js";

export interface SelectionOptions {
  readonly section?: string | undefined;
  readonly extract?: string | undefined;
}

export interface Selection {
  /** Text that pagination offsets, find matches, and totalLength all refer to. */
  readonly text: string;
  readonly notes: FetchQualityNote[];
}

const LABELS = {
  tables: "tables",
  codeBlocks: "code blocks",
  links: "links"
} as const;

/**
 * Narrow a fetched page to a heading section and/or one kind of Markdown block.
 * Missing selections never fail silently: they return empty content and add a
 * `qualityNotes` entry so callers know the request was not honoured.
 */
export function resolveSelection(markdown: string, options: SelectionOptions): Selection {
  const section = options.section?.trim();
  const extract = options.extract?.trim();
  const notes: FetchQualityNote[] = [];
  if (!section && !extract) return { text: markdown, notes };

  let text = markdown;
  let sectionLabel = "";
  if (section) {
    const range = findSectionRange(markdown, section);
    if (!range) {
      notes.push({
        code: "section_not_found",
        message: `Heading "${section}" was not found. Use headingsOnly=true to list headings.`
      });
      return { text: "", notes };
    } else {
      text = markdown.slice(range.start, range.end);
      sectionLabel = ` in section "${range.heading.text}"`;
    }
  }

  if (extract && isMarkdownBlockKind(extract)) {
    const blocks = extractMarkdownBlocks(text, extract);
    if (blocks.trim()) {
      text = blocks;
    } else {
      notes.push({
        code: "extract_empty",
        message: `No Markdown ${LABELS[extract]} were found${sectionLabel || (section ? ` in section "${section}"` : "")}.`
      });
      text = "";
    }
  }

  return { text, notes };
}
