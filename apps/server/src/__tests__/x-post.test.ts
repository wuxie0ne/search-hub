import { expect, it, vi } from "vitest";
import { downloadPhotos, fetchXPost } from "../security/x-post.js";
import type { requestPublicHttp } from "../security/public-http.js";

const source = new URL("https://twitter.com/Test/status/123/photo/1?private=1");
const options = { timeoutMs: 1000, signal: new AbortController().signal };
const cdn = "https://pbs.twimg.com/media/sample.png";
const json = (value: unknown) => ({
  url: "",
  status: 200,
  headers: {},
  body: Buffer.from(JSON.stringify(value))
});

it("rejects unrelated hosts and mismatched posts, strips tracking and filters media", async () => {
  const request = vi
    .fn<typeof requestPublicHttp>()
    .mockResolvedValueOnce(
      json({ tweet: { id: "124", author: { screen_name: "Test" }, text: "wrong" } })
    )
    .mockResolvedValueOnce(
      json({
        tweetID: "123",
        user_screen_name: "test",
        text: "",
        media_extended: [
          { type: "image", url: cdn + "?token=secret" },
          { type: "image", url: "https://pbs.twimg.com.evil/media/a.png" },
          { type: "video", url: cdn + "2.png" }
        ]
      })
    );
  expect(
    await fetchXPost(new URL("https://x.com.evil/Test/status/123"), options, request)
  ).toBeNull();
  const page = await fetchXPost(source, options, request);
  expect(page).toMatchObject({
    mirror: "api.vxtwitter.com",
    imageUrls: [cdn + "?name=orig"],
    content: expect.stringContaining(cdn)
  });
  expect(request.mock.calls.map(([r]) => r.url)).toEqual([
    "https://api.fxtwitter.com/Test/status/123",
    "https://api.vxtwitter.com/Test/status/123"
  ]);
});

it("falls back to normal extraction after unusable mirrors and stops on abort", async () => {
  const request = vi
    .fn<typeof requestPublicHttp>()
    .mockRejectedValueOnce(new Error())
    .mockResolvedValue(json({}));
  expect(await fetchXPost(source, options, request)).toBeNull();
  await expect(
    fetchXPost(source, { ...options, signal: AbortSignal.abort() }, request)
  ).rejects.toMatchObject({ code: "timeout" });
  expect(request).toHaveBeenCalledTimes(2);
});

it("retries the bare CDN URL, rejects fake images and private URLs, and preserves order", async () => {
  const request = vi.fn<typeof requestPublicHttp>().mockImplementation(async ({ url }) => ({
    url,
    status: 200,
    headers: { "content-type": "image/png" },
    body: url === cdn ? Buffer.from("89504e470d0a1a0a", "hex") : Buffer.from("<html>")
  }));
  const images = await downloadPhotos(
    [cdn, "http://localhost/a.png", cdn.replace("sample", "bad")],
    1000,
    options.signal,
    request
  );
  expect(images).toMatchObject([
    { mimeType: "image/png" },
    { error: "image_unavailable" },
    { error: "image_unavailable" }
  ]);
  expect(request).toHaveBeenCalledTimes(4);
  for (const [r] of request.mock.calls) {
    expect(r.url).toMatch(/^https:\/\/pbs\.twimg\.com\/media\//);
    expect(r).toMatchObject({ redirectLimit: 0, maxBytes: 2097152 });
  }
  await expect(downloadPhotos([cdn], 1000, AbortSignal.abort(), request)).rejects.toMatchObject({
    code: "timeout"
  });
});
