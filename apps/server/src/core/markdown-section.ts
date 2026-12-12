/** Locate a Markdown heading section: the heading line plus everything nested beneath it. */

export interface ScannedHeading {
  readonly level: number;
  readonly text: string;
  readonly offset: number;
}

export interface MarkdownSection {
  readonly start: number;
  readonly end: number;
  readonly heading: ScannedHeading;
}

interface Scope {
  start: number;
  end: number;
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Scan ATX headings outside fenced code blocks, keeping the same UTF-16 offsets as String.slice. */
export function scanHeadings(markdown: string): ScannedHeading[] {
  const headings: ScannedHeading[] = [];
  let fence: string | undefined;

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
    headings.push({
      level: hashes.length,
      text,
      offset: match.index + match[0].length - line.length
    });
  }

  return headings;
}

function bounds(
  markdown: string,
  headings: readonly ScannedHeading[],
  heading: ScannedHeading
): Scope {
  let end = markdown.length;
  for (const other of headings) {
    if (other.offset <= heading.offset) continue;
    if (other.level <= heading.level) {
      end = other.offset;
      break;
    }
  }
  while (end > heading.offset && /\s/.test(markdown[end - 1] ?? "")) end--;
  return { start: heading.offset, end };
}

function pick(
  headings: readonly ScannedHeading[],
  target: string,
  scope: Scope
): ScannedHeading | undefined {
  let best: ScannedHeading | undefined;
  let bestScore = 0;
  for (const heading of headings) {
    if (heading.offset < scope.start || heading.offset >= scope.end) continue;
    const text = normalize(heading.text);
    const score = text === target ? 3 : text.endsWith(target) ? 2 : text.includes(target) ? 1 : 0;
    if (score > bestScore) {
      best = heading;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Resolve `section` to a Markdown range. Supports nested paths such as
 * `"Install > Linux"`; the final segment wins and the range ends at the next
 * heading of the same or a shallower level.
 */
export function findSectionRange(markdown: string, section: string): MarkdownSection | undefined {
  const segments = section.split(/>+/).map(normalize).filter(Boolean);
  if (!segments.length) return undefined;

  const headings = scanHeadings(markdown);
  let scope: Scope = { start: 0, end: markdown.length };
  let found: ScannedHeading | undefined;

  for (const segment of segments) {
    found = pick(headings, segment, scope);
    if (!found) return undefined;
    scope = bounds(markdown, headings, found);
  }

  return found ? { ...scope, heading: found } : undefined;
}
