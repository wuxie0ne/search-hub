import { describe, expect, it } from "vitest";
import {
  buildFetchPayload,
  clampPageSize,
  createFetchForm,
  DEFAULT_PAGE_SIZE,
  estimateTokens,
  formatCount,
  kindLabel,
  normalizePagesInput,
  parsePagesInput,
  qualityNoteTone,
  sanitizePreviewText,
  summarizeFetch,
  type FetchResponse
} from "../src/lib/fetch-workbench";

function page(overrides: Partial<FetchResponse> = {}): FetchResponse {
  return {
    url: "https://example.com/article",
    content: "x".repeat(12_000),
    kind: "html",
    fetchedAt: "2026-01-01T00:00:00.000Z",
    offset: 0,
    totalLength: 30_000,
    truncated: true,
    nextOffset: 12_000,
    cacheHit: false,
    ...overrides
  };
}

describe("estimateTokens", () => {
  it("counts empty text as zero", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("counts four narrow characters as one token", () => {
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
  });

  it("counts CJK characters as one token each", () => {
    expect(estimateTokens("中文")).toBe(2);
    expect(estimateTokens("abcd中文")).toBe(3);
  });
});

describe("pages input", () => {
  it("parses single pages and ranges", () => {
    expect(parsePagesInput("2")).toEqual({ start: 2, end: 2 });
    expect(parsePagesInput(" 1 - 3 ")).toEqual({ start: 1, end: 3 });
  });

  it("rejects malformed or inverted ranges", () => {
    expect(parsePagesInput("")).toBeNull();
    expect(parsePagesInput("0-2")).toBeNull();
    expect(parsePagesInput("3-1")).toBeNull();
    expect(parsePagesInput("a-b")).toBeNull();
    expect(parsePagesInput("1-3-5")).toBeNull();
  });

  it("normalizes valid input and drops padding", () => {
    expect(normalizePagesInput("1-3")).toBe("1-3");
    expect(normalizePagesInput(" 4 ")).toBe("4");
    expect(normalizePagesInput("3-1")).toBeNull();
  });
});

describe("buildFetchPayload", () => {
  it("retains the within-selection offset when a range is provided", () => {
    const payload = buildFetchPayload(
      createFetchForm({
        url: "  https://example.com/docs  ",
        maxCharacters: 30_000,
        pages: "1-3",
        offset: 500,
        headingsOnly: true,
        find: "  release  ",
        refresh: true
      })
    );

    expect(payload).toEqual({
      url: "https://example.com/docs",
      maxCharacters: 30_000,
      headingsOnly: true,
      pages: "1-3",
      offset: 500,
      find: "release",
      refresh: true
    });
  });

  it("falls back to offset and omits optional fields by default", () => {
    const payload = buildFetchPayload(createFetchForm({ url: "https://a.dev/x" }));

    expect(payload).toEqual({
      url: "https://a.dev/x",
      maxCharacters: DEFAULT_PAGE_SIZE,
      headingsOnly: false,
      offset: 0
    });
    expect("find" in payload).toBe(false);
    expect("refresh" in payload).toBe(false);
  });

  it("clamps offsets and ignores invalid ranges", () => {
    const payload = buildFetchPayload(
      createFetchForm({ url: "https://a.dev", offset: -20, pages: "3-1" })
    );

    expect(payload.offset).toBe(0);
    expect("pages" in payload).toBe(false);
  });

  it("clamps page size to the server bounds", () => {
    expect(clampPageSize(50)).toBe(200);
    expect(clampPageSize(5_000_000)).toBe(100_000);
    expect(clampPageSize(Number.NaN)).toBe(DEFAULT_PAGE_SIZE);
  });
});

describe("summarizeFetch", () => {
  it("describes a middle window", () => {
    const summary = summarizeFetch(page({ offset: 12000, nextOffset: 24000 }), 12_000);

    expect(summary).toMatchObject({
      pageIndex: 1,
      pageCount: 3,
      windowStart: 12_000,
      windowEnd: 24_000,
      totalLength: 30_000,
      hasPrevious: true,
      hasNext: true,
      truncated: true
    });
    expect(summary.expectedTokens).toBeGreaterThan(0);
  });

  it("describes the final window", () => {
    const summary = summarizeFetch(
      page({ offset: 24_000, content: "y".repeat(6_000), nextOffset: null }),
      12_000
    );

    expect(summary).toMatchObject({
      pageIndex: 2,
      pageCount: 3,
      windowStart: 24_000,
      windowEnd: 30_000,
      hasNext: false
    });
  });

  it("clamps offsets beyond the document length", () => {
    const summary = summarizeFetch(
      page({ offset: 99_999, content: "tail", nextOffset: null, truncated: false }),
      12_000
    );

    expect(summary.windowStart).toBe(30_000);
    expect(summary.windowEnd).toBe(30_000);
    expect(summary.pageIndex).toBe(2);
    expect(summary.hasPrevious).toBe(true);
  });

  it("handles outline-only responses without content", () => {
    const summary = summarizeFetch(
      page({ content: "", offset: 0, nextOffset: null, truncated: false }),
      12_000
    );

    expect(summary.windowEnd).toBe(0);
    expect(summary.expectedTokens).toBe(0);
    expect(summary.hasNext).toBe(false);
  });
});

describe("preview helpers", () => {
  it("keeps newlines and tabs but strips control characters", () => {
    const raw = "line1\n\tindent\u0000\u0007\u007fend";
    expect(sanitizePreviewText(raw)).toBe("line1\n\tindentend");
  });

  it("formats counts with grouping", () => {
    expect(formatCount(0)).toBe("0");
    expect(formatCount(1_234_567)).toBe("1,234,567");
    expect(formatCount(-5)).toBe("0");
  });

  it("labels known payload kinds and passes through unknown ones", () => {
    expect(kindLabel("markdown")).toBe("Markdown");
    expect(kindLabel("custom")).toBe("custom");
  });

  it("classifies extraction notes by severity", () => {
    expect(qualityNoteTone("thin_extraction")).toBe("warn");
    expect(qualityNoteTone("html_bytes")).toBe("info");
  });
});

describe("createFetchForm", () => {
  it("provides stable defaults with overrides", () => {
    expect(createFetchForm()).toMatchObject({
      url: "",
      maxCharacters: DEFAULT_PAGE_SIZE,
      pages: "",
      offset: 0,
      headingsOnly: false,
      find: "",
      refresh: false
    });
    expect(createFetchForm({ headingsOnly: true }).headingsOnly).toBe(true);
  });
});
