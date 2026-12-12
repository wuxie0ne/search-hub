import type { FetchQualityNote, FetchRequest, FetchResponse, FetchedPage } from "./types.js";
import { indexMarkdownHeadings } from "./markdown-headings.js";
import { resolveSelection, type SelectionOptions } from "./markdown-selection.js";
import { selectPassages } from "./passages.js";

type SelectionRequest = Partial<FetchRequest> &
  SelectionOptions & { readonly query?: string | undefined };

function lineOffset(text: string, line: number) {
  let pos = 0;
  for (let i = 1; i < line; i++) {
    const newline = text.indexOf("\n", pos);
    if (newline < 0) return text.length;
    pos = newline + 1;
  }
  return pos;
}

/**
 * All positions refer to the complete selected text: the full extracted page when
 * no `section`/`extract` is requested, otherwise the narrowed subset, including
 * when filtering by line.
 */
export function selectText(
  page: FetchedPage,
  cacheHit: boolean,
  options: SelectionRequest
): FetchResponse {
  const { text, notes } = resolveSelection(page.content, options);
  const qualityNotes: FetchQualityNote[] = [...(page.qualityNotes ?? []), ...notes];
  const base = () => ({
    ...page,
    cacheHit,
    totalLength: text.length,
    offset: 0,
    content: "",
    truncated: false,
    nextOffset: null,
    ...(qualityNotes.length ? { qualityNotes } : {})
  });
  if (options.headingsOnly) return { ...base(), ...indexMarkdownHeadings(text) };
  const limit = options.maxCharacters ?? 12000;
  const end = options.endLine ? lineOffset(text, options.endLine + 1) : text.length;
  const offset = Math.min(
    end,
    Math.max(options.offset ?? 0, lineOffset(text, options.startLine ?? 1))
  );
  const query = options.query?.trim();
  if (query && !options.find) {
    const selection = selectPassages(text, query, {
      maxPassages: options.maxMatches ?? 5,
      maxCharacters: limit,
      start: offset,
      end
    });
    qualityNotes.push(...selection.notes);
    return {
      ...base(),
      offset,
      matches: [...selection.matches],
      truncated: selection.truncated,
      nextOffset: selection.nextOffset
    };
  }
  if (!options.find) {
    const content = text.slice(offset, Math.min(end, offset + limit));
    const truncated = offset + content.length < end;
    return {
      ...base(),
      offset,
      content,
      truncated,
      nextOffset: truncated ? offset + content.length : null
    };
  }
  const matches: NonNullable<FetchResponse["matches"]>[number][] = [];
  const { headings } = indexMarkdownHeadings(text);
  const pattern = new RegExp(
    Array.from(options.find, (char) => "\\u{" + char.codePointAt(0)!.toString(16) + "}").join(""),
    "giu"
  );
  pattern.lastIndex = offset;
  let remaining = limit;
  for (const match of text.matchAll(pattern)) {
    const pos = match.index;
    if (pos + match[0].length > end) break;
    if (matches.length >= (options.maxMatches ?? 5) || remaining < match[0].length)
      return { ...base(), offset, matches, truncated: true, nextOffset: pos };
    const context = Math.min(
      options.contextCharacters ?? 300,
      Math.floor((remaining - match[0].length) / 2)
    );
    const content = text.slice(
      Math.max(offset, pos - context),
      Math.min(end, pos + match[0].length + context)
    );
    const heading = headings.findLast((h) => h.offset <= pos)?.text;
    matches.push({ offset: pos, content, ...(heading ? { heading } : {}) });
    remaining -= content.length;
  }
  return { ...base(), offset, matches };
}
