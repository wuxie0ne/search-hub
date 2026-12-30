import { z } from "zod";
import type { FetchedPage, PostImage } from "../core/types.js";
import type { requestPublicHttp } from "./public-http.js";
import { FetchError } from "./fetch-diagnostics.js";

const headers = { "User-Agent": "SearchHub/1.0" };
const photo = z.object({ type: z.string(), url: z.string() });
const fx = z.object({
  tweet: z.object({
    id: z.string(),
    text: z.string(),
    author: z.object({ screen_name: z.string() }),
    media: z.object({ photos: z.array(photo).optional() }).nullish()
  })
});
const vx = z.object({
  tweetID: z.string(),
  text: z.string(),
  user_screen_name: z.string(),
  media_extended: z.array(photo).nullish()
});

function photoUrl(raw: string) {
  const path = /^https:\/\/pbs\.twimg\.com(\/media\/[\w-]+\.(?:jpg|jpeg|png|webp))(?:\?.*)?$/.exec(
    raw
  )?.[1];
  return path ? `https://pbs.twimg.com${path}?name=orig` : undefined;
}

export async function fetchXPost(
  source: URL,
  options: { signal: AbortSignal; timeoutMs: number },
  request: typeof requestPublicHttp
): Promise<FetchedPage | null> {
  if (!/^(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/.test(source.hostname)) return null;
  const match = /^\/([\w]{1,15}|i\/web)\/status\/(\d{1,20})(?:\/photo\/[1-4])?\/?$/.exec(
    source.pathname
  );
  if (!match) return null;
  const [, handle, id] = match;
  for (const mirror of ["api.fxtwitter.com", "api.vxtwitter.com"]) {
    if (options.signal.aborted) throw new FetchError("timeout", "Post read cancelled");
    try {
      const response = await request({
        url: `https://${mirror}/${handle}/status/${id}`,
        headers,
        signal: options.signal,
        timeoutMs: Math.min(3500, Math.ceil(options.timeoutMs / 3)),
        maxBytes: 512 * 1024,
        redirectLimit: 0
      });
      if (response.status !== 200) continue;
      const json: unknown = JSON.parse(response.body.toString());
      const post = mirror === "api.fxtwitter.com" ? fx.parse(json).tweet : vx.parse(json);
      const [postId, author, photos] =
        "id" in post
          ? [post.id, post.author.screen_name, post.media?.photos]
          : [post.tweetID, post.user_screen_name, post.media_extended];
      if (postId !== id || !/^\w{1,15}$/.test(author)) continue;
      if (handle !== "i" && handle !== "i/web" && handle?.toLowerCase() !== author.toLowerCase())
        continue;
      const imageUrls = [
        ...new Set(
          (photos ?? []).flatMap((p) => {
            const url = photoUrl(p.url);
            return url && (p.type === "photo" || p.type === "image") ? [url] : [];
          })
        )
      ].slice(0, 4);
      if (!post.text.trim() && !imageUrls.length) continue;
      return {
        url: `https://x.com/${author}/status/${id}`,
        title: `@${author} on X`,
        mirror,
        imageUrls,
        content: [post.text, ...imageUrls.map((url, i) => `![Photo ${i + 1}](${url})`)]
          .filter(Boolean)
          .join("\n\n"),
        kind: "markdown",
        contentType: "text/markdown",
        fetchedAt: new Date().toISOString()
      };
    } catch {
      if (options.signal.aborted) throw new FetchError("timeout", "Post read cancelled");
    }
  }
  return null;
}

function imageType(body: Buffer) {
  if (body.subarray(0, 3).toString("hex") === "ffd8ff") return "image/jpeg";
  if (body.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "image/png";
  if (body.toString("latin1", 0, 4) === "RIFF" && body.toString("latin1", 8, 12) === "WEBP")
    return "image/webp";
  return undefined;
}

export async function downloadPhotos(
  urls: readonly string[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
  request: typeof requestPublicHttp
): Promise<PostImage[]> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  return Promise.all(
    urls.slice(0, 4).map(async (url): Promise<PostImage> => {
      const original = photoUrl(url);
      if (original)
        for (const target of [original, original.split("?")[0]!]) {
          if (signal?.aborted) throw new FetchError("timeout", "Photo read cancelled");
          if (combined.aborted) break;
          try {
            const result = await request({
              url: target,
              headers,
              signal: combined,
              timeoutMs: Math.ceil(timeoutMs / 2),
              maxBytes: 2 * 1024 * 1024,
              redirectLimit: 0
            });
            const mimeType = imageType(result.body);
            if (
              result.status === 200 &&
              mimeType &&
              result.headers["content-type"]?.split(";")[0] === mimeType
            )
              return { url, mimeType, data: result.body.toString("base64") };
          } catch {
            if (signal?.aborted) throw new FetchError("timeout", "Photo read cancelled");
          }
        }
      return { url, error: "image_unavailable" };
    })
  );
}
