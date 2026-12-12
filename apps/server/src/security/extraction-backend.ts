import type { FetchedPage } from "../core/types.js";
import type { requestPublicHttp } from "./ssrf.js";

export interface ExtractionServices {
  readonly extractEndpoint?: string;
  readonly renderEndpoint?: string;
}

/** Explicitly configured processors see the final public URL. Only send it on a thin HTML read. */
export async function improveExtraction(
  page: FetchedPage,
  services: ExtractionServices,
  signal: AbortSignal,
  request: typeof requestPublicHttp,
  toMarkdown: (html: string, url: string) => { markdown: string }
): Promise<FetchedPage> {
  if (page.kind !== "html" || !page.qualityNotes?.some((note) => note.code === "thin_extraction"))
    return page;
  for (const [method, endpoint] of [
    ["extract", services.extractEndpoint],
    ["render", services.renderEndpoint]
  ] as const) {
    if (!endpoint) continue;
    signal.throwIfAborted();
    try {
      const target = new URL(endpoint);
      if (target.protocol !== "https:") continue;
      const res = await request({
        url: target.href,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: page.url }),
        maxBytes: 2 * 1024 * 1024,
        signal,
        redirectLimit: 0,
        strictContentEncoding: true
      });
      if (res.status !== 200) continue;
      const raw = res.body.toString("utf8");
      const content: unknown =
        method === "render" ? toMarkdown(raw, page.url).markdown : JSON.parse(raw)?.markdown;
      if (
        typeof content !== "string" ||
        content.trim().length <= Math.max(120, page.content.length)
      )
        continue;
      return {
        ...page,
        content: content.trim(),
        qualityNotes: [
          ...page.qualityNotes.filter((note) => note.code !== "thin_extraction"),
          {
            code: method === "render" ? "browser_rendered" : "external_extraction",
            message: "An optional processor supplied the page text."
          }
        ]
      };
    } catch {
      signal.throwIfAborted();
      // Retain the direct read on processor failures. Never surface endpoint credentials.
    }
  }
  return page;
}
