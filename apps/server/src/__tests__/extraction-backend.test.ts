import { expect, it, vi } from "vitest";
import { improveExtraction } from "../security/extraction-backend.js";
import { htmlToCleanMarkdown, type requestPublicHttp } from "../security/ssrf.js";

it("only delegates low-quality public HTML to configured processors", async () => {
  const page = {
    url: "https://example.org/",
    kind: "html" as const,
    content: "loading",
    fetchedAt: "",
    qualityNotes: [{ code: "thin_extraction", message: "short" }]
  };
  const request = vi.fn<typeof requestPublicHttp>();
  const signal = new AbortController().signal;
  expect(await improveExtraction(page, {}, signal, request, htmlToCleanMarkdown)).toBe(page);
  expect(request).not.toHaveBeenCalled();
  const renderEndpoint = "https://browser.example.com/content";
  request.mockResolvedValue({
    status: 200,
    headers: {},
    url: renderEndpoint,
    body: Buffer.from("<main><p>" + "Rendered ".repeat(40) + "</p></main>")
  });
  const result = await improveExtraction(
    page,
    { renderEndpoint },
    signal,
    request,
    htmlToCleanMarkdown
  );
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({ redirectLimit: 0, body: JSON.stringify({ url: page.url }) })
  );
  expect(result.content).toContain("Rendered");
  expect(result.qualityNotes?.[0]?.code).toBe("browser_rendered");
});
