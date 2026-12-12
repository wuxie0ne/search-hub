import { describe, expect, it } from "vitest";
import { extractPdf, PdfExtractionError } from "../security/pdf.js";

const TIMEOUT = 20_000;

function signal(): AbortSignal {
  return AbortSignal.timeout(15_000);
}

function escapePdfText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function buildPdf(pageTexts: readonly string[], title = "Fixture document"): Buffer {
  const pageCount = pageTexts.length;
  const fontId = 3 + pageCount * 2;
  const infoId = fontId + 1;
  const size = infoId + 1;
  const objects: (string | undefined)[] = [];

  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageTexts
    .map((_, index) => `${3 + index} 0 R`)
    .join(" ")}] /Count ${pageCount} >>`;

  pageTexts.forEach((text, index) => {
    const pageId = 3 + index;
    const contentId = 3 + pageCount + index;
    const stream = `BT\n/F1 18 Tf\n72 720 Td\n(${escapePdfText(text)}) Tj\nET\n`;
    objects[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${Math.max(612, text.length * 20 + 100)} 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`;
    objects[contentId] =
      `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}endstream`;
  });

  objects[fontId] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  objects[infoId] = `<< /Title (${escapePdfText(title)}) /Producer (SearchHub tests) >>`;

  const header = Buffer.from("%PDF-1.7\n%\xE2\xE3\xCF\xD3\n", "latin1");
  const chunks = [header];
  const offsets: number[] = [];
  let offset = header.length;

  for (let id = 1; id < size; id++) {
    const object = Buffer.from(`${id} 0 obj\n${objects[id] ?? ""}\nendobj\n`, "latin1");
    offsets[id] = offset;
    chunks.push(object);
    offset += object.length;
  }

  const xref = [
    "xref",
    `0 ${size}`,
    "0000000000 65535 f ",
    ...Array.from({ length: size - 1 }, (_, index) => {
      const id = index + 1;
      return `${String(offsets[id] ?? 0).padStart(10, "0")} 00000 n `;
    }),
    "trailer",
    `<< /Size ${size} /Root 1 0 R /Info ${infoId} 0 R >>`,
    "startxref",
    String(offset),
    "%%EOF",
    ""
  ];
  chunks.push(Buffer.from(xref.join("\n"), "latin1"));
  return Buffer.concat(chunks);
}

describe("PDF extraction", () => {
  it(
    "extracts the default page set and metadata from a real PDF fixture",
    async () => {
      const pdf = buildPdf(
        ["First page text", "Second page text", "Third page text"],
        "A generated fixture"
      );
      const result = await extractPdf(pdf, undefined, signal());
      expect(result).toMatchObject({
        pageCount: 3,
        pagesRead: [1, 2, 3],
        title: "A generated fixture"
      });
      expect(result.content).toContain("First page text");
      expect(result.content).toContain("Second page text");
      expect(result.content).toContain("Third page text");
    },
    TIMEOUT
  );

  it(
    "honours page ranges and page numbers",
    async () => {
      const pdf = buildPdf(["Page one", "Page two", "Page three", "Page four"]);
      const result = await extractPdf(pdf, "2-3", signal());
      expect(result.pagesRead).toEqual([2, 3]);
      expect(result.content).toContain("Page two");
      expect(result.content).toContain("Page three");
      expect(result.content).not.toContain("Page one");
      expect(result.content).not.toContain("Page four");
    },
    TIMEOUT
  );

  it(
    "defaults to the first 20 pages and never reads more than 20",
    async () => {
      const pdf = buildPdf(Array.from({ length: 22 }, (_, index) => `Page ${index + 1} text`));
      const defaults = await extractPdf(pdf, undefined, signal());
      expect(defaults.pageCount).toBe(22);
      expect(defaults.pagesRead).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));
      expect(defaults.content).toContain("Page 20 text");
      expect(defaults.content).not.toContain("Page 21 text");

      const explicit = await extractPdf(pdf, "1-22", signal());
      expect(explicit.pagesRead).toHaveLength(20);
      expect(explicit.pagesRead[19]).toBe(20);
    },
    TIMEOUT
  );

  it(
    "clips extracted content to 500,000 characters",
    async () => {
      const pdf = buildPdf(["A".repeat(510_000)]);
      const result = await extractPdf(pdf, "1", signal());
      expect(result.pageCount).toBe(1);
      expect(result.pagesRead).toEqual([1]);
      expect(result.content).toHaveLength(500_000);
    },
    TIMEOUT
  );

  it(
    "rejects invalid page selectors, malformed PDFs, and pre-aborted signals",
    async () => {
      const pdf = buildPdf(["Page one"]);
      await expect(extractPdf(pdf, "not-a-page", signal())).rejects.toMatchObject({
        code: "pdf_extraction_failed",
        message: expect.stringContaining("Invalid pages value")
      });
      await expect(extractPdf(Buffer.from("not a PDF"), undefined, signal())).rejects.toMatchObject(
        {
          code: "invalid_pdf"
        }
      );
      await expect(extractPdf(Buffer.alloc(0), undefined, signal())).rejects.toMatchObject({
        code: "invalid_pdf"
      });

      const controller = new AbortController();
      controller.abort();
      await expect(extractPdf(pdf, undefined, controller.signal)).rejects.toMatchObject({
        name: "AbortError"
      });
    },
    TIMEOUT
  );

  it(
    "exposes a typed extraction error",
    async () => {
      await expect(
        extractPdf(Buffer.from("not a PDF"), undefined, signal())
      ).rejects.toBeInstanceOf(PdfExtractionError);
    },
    TIMEOUT
  );
});
