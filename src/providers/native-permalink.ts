/** Public post URLs a provider may return for a numeric media id. Anything else is rejected. */
export const INSTAGRAM_PERMALINK = /^https:\/\/www\.instagram\.com\/(?:p|reel|tv)\/[A-Za-z0-9_-]{1,64}\/?$/;
export const THREADS_PERMALINK = /^https:\/\/www\.threads\.(?:com|net)\/@[A-Za-z0-9._]{1,64}\/post\/[A-Za-z0-9_-]{1,64}\/?$/;

/**
 * Reads one provider permalink for an exact numeric media id. Never creates or
 * changes a post, never follows redirects, and returns only an allowlisted URL.
 */
export async function readNativePermalink(input: {
  fetchImpl: typeof fetch;
  url: URL;
  postId: string;
  accessToken: unknown;
  allowed: RegExp;
}): Promise<string> {
  if (!/^\d{1,40}$/.test(input.postId) || typeof input.accessToken !== "string" || !input.accessToken) {
    throw new Error("native_permalink_unavailable");
  }
  input.url.searchParams.set("fields", "permalink");
  input.url.searchParams.set("access_token", input.accessToken);
  const response = await input.fetchImpl(input.url.toString(), { redirect: "error", signal: AbortSignal.timeout(10000) });
  const body = (await response.json().catch(() => ({}))) as { permalink?: unknown };
  if (!response.ok || typeof body.permalink !== "string" || !input.allowed.test(body.permalink)) {
    throw new Error("native_permalink_unavailable");
  }
  return body.permalink;
}
