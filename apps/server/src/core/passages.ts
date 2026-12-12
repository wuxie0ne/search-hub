import type { FetchQualityNote } from "./types.js";

/** Query-aware excerpts for fetched content. Offsets index the already sectioned and line-clamped text;
 * scanned characters, blocks, passages, and output budget are all bounded. */
const ANALYSIS_LIMIT = 200_000;
const MAX_BLOCKS = 6_000;
const MAX_PASSAGE_CHARACTERS = 1_400;
const K1 = 1.2;
const B = 0.75;
const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const TOKEN = /[a-z0-9_]+|[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/gi;
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING_LINE = /^ {0,3}(#{1,6})(?=[ \t]|$)(.*)$/;
const CODE_QUERY =
  /[(){}[\]=;<>]|::|->|=>|\b(?:error|throw|import|function|const|await|async|npm|pnpm|pip|curl|docker)\b/i;

export interface PassageMatch {
  readonly offset: number;
  readonly content: string;
  readonly heading?: string;
}
export interface PassageSelection {
  readonly matches: PassageMatch[];
  readonly truncated: boolean;
  readonly nextOffset: number | null;
  readonly notes: FetchQualityNote[];
}
export interface PassageOptions {
  readonly maxPassages?: number | undefined;
  readonly maxCharacters?: number | undefined;
  readonly start?: number | undefined;
  readonly end?: number | undefined;
}

/** Lowercase word tokens plus CJK bigrams, so Chinese/Japanese queries match without a dictionary. */
export function tokenize(input: string): string[] {
  const tokens: string[] = [];
  for (const match of input.toLowerCase().matchAll(TOKEN)) {
    const run = match[0];
    if (CJK_CHAR.test(run)) {
      const chars = Array.from(run);
      if (chars.length === 1) tokens.push(run);
      else for (let i = 0; i + 1 < chars.length; i++) tokens.push(`${chars[i]}${chars[i + 1]}`);
    } else if (run.length >= 2) tokens.push(run);
  }
  return tokens;
}

interface Block {
  start: number;
  end: number;
  kind: "prose" | "code" | "heading";
  level?: number;
  text?: string;
}

function collectBlocks(
  text: string,
  from: number,
  to: number
): { blocks: Block[]; limited: boolean; scannedTo: number } {
  const limit = Math.min(to, from + ANALYSIS_LIMIT);
  const blocks: Block[] = [];
  let block: Block | undefined;
  let fence: string | undefined;
  let offset = from;
  const flush = () => {
    if (block) blocks.push(block);
    block = undefined;
  };
  for (const line of text.slice(from, limit).split("\n")) {
    if (blocks.length >= MAX_BLOCKS) {
      flush();
      break;
    }
    const start = offset;
    const end = start + line.length;
    offset = end + 1;
    const fenceMatch = FENCE_LINE.exec(line);
    const marker = fenceMatch?.[1];
    const info = fenceMatch?.[2] ?? "";
    if (fence) {
      if (!block) block = { start, end, kind: "code" };
      block.end = end;
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && !info.trim()) {
        fence = undefined;
        flush();
      }
      continue;
    }
    if (marker && (marker[0] === "~" || !info.includes("`"))) {
      flush();
      fence = marker;
      block = { start, end, kind: "code" };
      continue;
    }
    const heading = HEADING_LINE.exec(line);
    if (heading) {
      flush();
      if (blocks.length < MAX_BLOCKS)
        blocks.push({ start, end, kind: "heading", level: heading[1]!.length, text: line });
      continue;
    }
    if (!line.trim()) flush();
    else if (block) block.end = end;
    else block = { start, end, kind: "prose" };
  }
  flush();
  return {
    blocks,
    limited: limit < to || blocks.length >= MAX_BLOCKS,
    scannedTo: Math.min(offset, limit)
  };
}

interface Passage {
  start: number;
  end: number;
  kind: "prose" | "code";
  heading?: string;
  text: string;
}

/** Group blocks into reading-sized passages, keeping fenced code attached to its lead-in prose. */
function buildPassages(text: string, blocks: readonly Block[]): Passage[] {
  const passages: Passage[] = [];
  const stack: { level: number; text: string }[] = [];
  let current: Passage | undefined;
  const flush = () => {
    if (!current) return;
    current.text = text.slice(current.start, current.end);
    passages.push(current);
    current = undefined;
  };
  for (const block of blocks) {
    if (block.kind === "heading") {
      flush();
      const level = block.level ?? 1;
      while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop();
      const label = (block.text ?? "").replace(/^ {0,3}#{1,6}[ \t]*/, "").trim();
      if (label) stack.push({ level, text: label });
      continue;
    }
    const heading = stack[stack.length - 1]?.text;
    if (current && block.kind === "code" && block.end - current.start <= MAX_PASSAGE_CHARACTERS) {
      current.end = block.end;
      if (block.kind === "code") current.kind = "code";
      continue;
    }
    flush();
    current = { start: block.start, end: block.end, kind: block.kind, text: "" };
    if (heading) current.heading = heading;
  }
  flush();
  return passages;
}

interface ScoredPassage {
  readonly passage: Passage;
  readonly score: number;
}

/** BM25 over passages plus heading context, phrase, and code-intent boosts. */
function scorePassages(query: string, passages: readonly Passage[]): ScoredPassage[] {
  const terms = [...new Set(tokenize(query))].slice(0, 32);
  if (terms.length === 0) return [];
  const tokenSets = passages.map((passage) => tokenize(passage.text));
  const lengths = tokenSets.map((tokens) => tokens.length);
  const df = new Map<string, number>();
  for (const tokens of tokenSets)
    for (const term of new Set(tokens)) df.set(term, (df.get(term) ?? 0) + 1);
  const total = lengths.reduce((sum, length) => sum + length, 0);
  const avg = passages.length > 0 ? Math.max(1, total / passages.length) : 1;
  const phrase = query.trim().toLowerCase();
  const phraseEligible = phrase.length >= 3 && phrase.length <= 60;
  const codeQuery = CODE_QUERY.test(query);
  return passages.map((passage, index) => {
    const counts = new Map<string, number>();
    for (const token of tokenSets[index]!) counts.set(token, (counts.get(token) ?? 0) + 1);
    let lexical = 0;
    for (const term of terms) {
      const tf = counts.get(term) ?? 0;
      if (tf === 0) continue;
      const docs = df.get(term) ?? 0;
      const idf = Math.log(1 + (passages.length - docs + 0.5) / (docs + 0.5));
      lexical += idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * lengths[index]!) / avg)));
    }
    const headingTerms = new Set(tokenize(passage.heading ?? ""));
    const headingBoost =
      (terms.filter((term) => headingTerms.has(term)).length / terms.length) * 0.6;
    const phraseBoost = phraseEligible && passage.text.toLowerCase().includes(phrase) ? 0.8 : 0;
    const codeBoost =
      lexical + headingBoost + phraseBoost > 0 && codeQuery && passage.kind === "code" ? 0.25 : 0;
    return { passage, score: lexical + headingBoost + phraseBoost + codeBoost };
  });
}

function excerptStart(passage: Passage, query: string, remaining: number) {
  if (passage.text.length <= remaining) return passage.start;
  const lower = passage.text.toLowerCase();
  const phrase = query.trim().toLowerCase();
  let index = lower.indexOf(phrase);
  let length = phrase.length;
  if (index < 0) {
    const terms = [...new Set(tokenize(query))].sort((a, b) => b.length - a.length);
    const term = terms.find((t) => lower.includes(t));
    if (!term) return passage.start;
    index = lower.indexOf(term);
    length = term.length;
  }
  const before = Math.max(0, Math.floor((remaining - length) / 3));
  return passage.start + Math.min(Math.max(0, index - before), passage.text.length - remaining);
}

/** Rank query-relevant excerpts while preserving source offsets and the character budget. */
export function selectPassages(
  text: string,
  query: string,
  options: PassageOptions = {}
): PassageSelection {
  const notes: FetchQualityNote[] = [];
  const start = Math.max(0, Math.min(options.start ?? 0, text.length));
  const end = Math.max(start, Math.min(options.end ?? text.length, text.length));
  const maxPassages = Math.max(1, Math.min(options.maxPassages ?? 5, 20));
  const maxCharacters = Math.max(200, options.maxCharacters ?? 12_000);
  const { blocks, limited, scannedTo } = collectBlocks(text, start, end);
  if (limited)
    notes.push({
      code: "passage_scan_limited",
      message: `Only ${ANALYSIS_LIMIT} characters from offset ${start} were scanned for passages. Use offset= or startLine= to continue.`
    });
  const ranked = scorePassages(query, buildPassages(text, blocks))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.passage.start - b.passage.start);
  if (ranked.length === 0) {
    notes.push({
      code: "no_relevant_passage",
      message: `No excerpt matched "${query.trim().slice(0, 80)}". Retry with find= for a literal search, section= to narrow a heading, or headingsOnly=true to browse the outline.`
    });
    return { matches: [], truncated: limited, nextOffset: limited ? scannedTo : null, notes };
  }
  const seen = new Set<string>();
  const unique: ScoredPassage[] = [];
  for (const item of ranked) {
    const key = item.passage.text.trim().replace(/\s+/g, " ");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  const chosen = unique.slice(0, maxPassages);
  const matches: PassageMatch[] = [];
  let used = 0;
  let truncated = false;
  let nextOffset: number | null = null;
  for (const { passage } of chosen) {
    const remaining = maxCharacters - used;
    if (remaining <= 0) {
      truncated = true;
      nextOffset = passage.start;
      break;
    }
    const matchStart = excerptStart(passage, query, remaining);
    const excerptEnd = Math.min(passage.end, matchStart + remaining);
    const content = text.slice(matchStart, excerptEnd);
    matches.push({
      offset: matchStart,
      content,
      ...(passage.heading ? { heading: passage.heading } : {})
    });
    used += content.length;
    if (excerptEnd < passage.end) {
      truncated = true;
      nextOffset = excerptEnd;
      break;
    }
  }
  if (!truncated && limited && scannedTo < end) {
    truncated = true;
    nextOffset = scannedTo;
  }
  return { matches, truncated, nextOffset, notes };
}
