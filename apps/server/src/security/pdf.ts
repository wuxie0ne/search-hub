import { PDF_WORKER_SOURCE } from "./pdf-worker.js";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

const MAX_CHARS = 500_000;
const MAX_PAGES = 20;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_CONCURRENT = 1;
const TIMEOUT_MS = 20_000;
const PDFJS_ENTRY = "pdfjs-dist/legacy/build/pdf.mjs";

export interface PdfExtractionResult {
  readonly content: string;
  readonly pageCount: number;
  readonly pagesRead: number[];
  readonly title?: string;
}

export type PdfExtractionErrorCode =
  "invalid_pdf" | "pdf_too_large" | "pdf_too_complex" | "pdf_timeout" | "pdf_extraction_failed";

export class PdfExtractionError extends Error {
  constructor(
    readonly code: PdfExtractionErrorCode,
    message: string
  ) {
    super(message);
    this.name = "PdfExtractionError";
  }
}

interface PdfWorkerData {
  readonly pdfjsUrl: string;
  readonly data: ArrayBuffer;
  readonly pages: string | undefined;
  readonly maxChars: number;
  readonly maxPages: number;
}

interface PdfWorkerResult {
  readonly ok: true;
  readonly content: string;
  readonly pageCount: number;
  readonly pagesRead: number[];
  readonly title?: string;
}

interface PdfWorkerFailure {
  readonly ok: false;
  readonly error: string;
}

let activeWorkers = 0;
const waiting: (() => void)[] = [];
let resolvedPdfjsUrl: string | undefined;

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("PDF extraction aborted", "AbortError");
}

function acquireSlot(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  if (activeWorkers < MAX_CONCURRENT) {
    activeWorkers++;
    return Promise.resolve();
  }
  if (waiting.length >= 4)
    return Promise.reject(new PdfExtractionError("pdf_extraction_failed", "PDF queue full"));
  return new Promise<void>((resolve, reject) => {
    function grant(): void {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }
    function onAbort(): void {
      const index = waiting.indexOf(grant);
      if (index >= 0) waiting.splice(index, 1);
      reject(abortReason(signal));
    }
    waiting.push(grant);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function releaseSlot(): void {
  const next = waiting.shift();
  if (next) next();
  else activeWorkers = Math.max(0, activeWorkers - 1);
}

function resolvePdfjsUrl(): string {
  if (resolvedPdfjsUrl) return resolvedPdfjsUrl;
  let url: string;
  try {
    url = import.meta.resolve(PDFJS_ENTRY);
  } catch {
    try {
      url = pathToFileURL(createRequire(import.meta.url).resolve(PDFJS_ENTRY)).href;
    } catch {
      throw new PdfExtractionError("pdf_extraction_failed", "PDF text extraction is unavailable.");
    }
  }
  resolvedPdfjsUrl = url;
  return url;
}

function clipContent(content: string): string {
  if (content.length <= MAX_CHARS) return content;
  const clipped = content.slice(0, MAX_CHARS);
  return /[\uD800-\uDBFF]$/u.test(clipped) ? clipped.slice(0, -1) : clipped;
}

function cleanError(value: unknown): string {
  const message =
    value instanceof Error
      ? value.message
      : typeof value === "string"
        ? value
        : "PDF text extraction failed.";
  return message.replace(/\s+/g, " ").trim().slice(0, 300) || "PDF text extraction failed.";
}

function isWorkerResult(value: unknown): value is PdfWorkerResult {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    record.ok === true &&
    typeof record.content === "string" &&
    typeof record.pageCount === "number" &&
    Number.isInteger(record.pageCount) &&
    record.pageCount >= 0 &&
    Array.isArray(record.pagesRead) &&
    record.pagesRead.every(
      (page) => typeof page === "number" && Number.isInteger(page) && page > 0
    ) &&
    (record.title === undefined || typeof record.title === "string")
  );
}

function isWorkerFailure(value: unknown): value is PdfWorkerFailure {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.ok === false && typeof record.error === "string";
}

function workerError(error: unknown): PdfExtractionError {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : "";
  if (code === "ERR_WORKER_OUT_OF_MEMORY") {
    return new PdfExtractionError(
      "pdf_too_complex",
      "The PDF is too complex to extract within resource limits."
    );
  }
  return new PdfExtractionError("pdf_extraction_failed", cleanError(error));
}

function runWorker(
  pdfjsUrl: string,
  data: ArrayBuffer,
  pages: string | undefined,
  signal: AbortSignal
): Promise<PdfExtractionResult> {
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(PDF_WORKER_SOURCE, {
        eval: true,
        env: {},
        name: "searchhub-pdf",
        workerData: {
          pdfjsUrl,
          data,
          pages,
          maxChars: MAX_CHARS,
          maxPages: MAX_PAGES
        } satisfies PdfWorkerData,
        transferList: [data],
        stdout: true,
        stderr: true,
        resourceLimits: {
          maxOldGenerationSizeMb: 128,
          maxYoungGenerationSizeMb: 32,
          stackSizeMb: 4
        }
      });
    } catch (error) {
      reject(workerError(error));
      return;
    }

    worker.stdout?.resume();
    worker.stderr?.resume();

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function cleanup(): void {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      void worker.terminate().catch(() => {});
    }

    function settle(action: () => void): void {
      if (settled) return;
      settled = true;
      cleanup();
      action();
    }

    function onAbort(): void {
      settle(() => reject(abortReason(signal)));
    }

    worker.on("message", (message: unknown) => {
      if (isWorkerResult(message)) {
        settle(() =>
          resolve({
            content: clipContent(message.content),
            pageCount: message.pageCount,
            pagesRead: [...message.pagesRead],
            ...(message.title ? { title: message.title } : {})
          })
        );
      } else if (isWorkerFailure(message)) {
        settle(() =>
          reject(new PdfExtractionError("pdf_extraction_failed", cleanError(message.error)))
        );
      } else {
        settle(() =>
          reject(
            new PdfExtractionError(
              "pdf_extraction_failed",
              "PDF text extraction returned an invalid response."
            )
          )
        );
      }
    });
    worker.on("error", (error) => settle(() => reject(workerError(error))));
    worker.on("exit", (code) => {
      if (!settled) {
        settle(() =>
          reject(
            new PdfExtractionError(
              "pdf_extraction_failed",
              `PDF text extraction stopped unexpectedly (code ${code}).`
            )
          )
        );
      }
    });

    signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      settle(() => reject(new PdfExtractionError("pdf_timeout", "PDF text extraction timed out.")));
    }, TIMEOUT_MS);
  });
}

/**
 * Extracts selectable text from a PDF in an isolated worker.
 *
 * `pages` accepts page numbers and ranges such as `1-3,7`. It defaults to the
 * first 20 pages; at most 20 pages and 500,000 characters are returned.
 */
export async function extractPdf(
  body: Buffer,
  pages: string | undefined,
  signal: AbortSignal
): Promise<PdfExtractionResult> {
  if (!Buffer.isBuffer(body) || body.length === 0) {
    throw new PdfExtractionError("invalid_pdf", "The PDF is empty.");
  }
  if (body.length > MAX_BYTES) {
    throw new PdfExtractionError("pdf_too_large", "The PDF is too large to extract.");
  }
  if (!/%PDF-\d/.test(body.subarray(0, 1_024).toString("latin1"))) {
    throw new PdfExtractionError("invalid_pdf", "The response is not a PDF document.");
  }
  if (signal.aborted) throw abortReason(signal);

  await acquireSlot(signal);
  try {
    if (signal.aborted) throw abortReason(signal);
    const pdfjsUrl = resolvePdfjsUrl();
    const data = Uint8Array.from(body).buffer as ArrayBuffer;
    return await runWorker(pdfjsUrl, data, pages, signal);
  } finally {
    releaseSlot();
  }
}
