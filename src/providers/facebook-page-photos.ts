import { isVideoMediaUrl } from "../lib/media-url.js";
import { PublishOutcomeUnknown } from "../lib/publish-outcome-unknown.js";
import { isSafePublicUrl } from "../lib/ssrf.js";

// Keep the request and number of unpublished uploads bounded. Meta's Page
// Photos reference does not specify an attachment count for a feed post.
export const FACEBOOK_PAGE_PHOTO_MAX_ITEMS = 20;

export function validateFacebookPagePhotos(imageUrls: readonly string[]): void {
  if (imageUrls.length < 2 || imageUrls.length > FACEBOOK_PAGE_PHOTO_MAX_ITEMS) {
    throw new Error(`Facebook Page photo sets accept 2 to ${FACEBOOK_PAGE_PHOTO_MAX_ITEMS} image URLs in Social Fanout`);
  }
  if (imageUrls.some((url) =>
    isVideoMediaUrl(url) || !isSafePublicUrl(url, { protocols: ["https:", "http:"] }),
  )) {
    throw new Error("Facebook Page photo sets require public image URLs and cannot include video");
  }
}

export async function publishFacebookPagePhotos({
  pageUrl,
  pageId,
  pageAccessToken,
  text,
  imageUrls,
  fetchImpl,
}: {
  pageUrl: string;
  pageId: string;
  pageAccessToken: string;
  text: string;
  imageUrls: readonly string[];
  fetchImpl: typeof fetch;
}): Promise<{ id: string }> {
  validateFacebookPagePhotos(imageUrls);
  const attachments = new URLSearchParams({ access_token: pageAccessToken });
  if (text) attachments.set("message", text);

  const photosUrl = `${pageUrl}/photos`;
  const photoIds: string[] = [];
  const uploadSignal = AbortSignal.timeout(30_000);
  // Keep per-Page upload bursts bounded; Promise.all preserves input order.
  for (let start = 0; start < imageUrls.length; start += 4) {
    const photoBatch = await Promise.all(imageUrls.slice(start, start + 4).map(async (url) => {
      uploadSignal.throwIfAborted();
      const response = await fetchImpl(photosUrl, {
        method: "POST",
        redirect: "error",
        signal: uploadSignal,
        body: new URLSearchParams({ url, published: "false", access_token: pageAccessToken }),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw Object.assign(new Error(`Facebook Page photo upload rejected (HTTP ${response.status})`), { status: response.status });
      }
      const receipt = await readPhotoReceipt(response);
      if (receipt.error || receipt.post_id || typeof receipt.id !== "string" || !/^\d{1,100}$/.test(receipt.id)) {
        throw new Error("Facebook Page photo upload did not return an unpublished photo ID");
      }
      return receipt.id;
    }));
    photoIds.push(...photoBatch);
  }
  if (new Set(photoIds).size !== photoIds.length) {
    throw new Error("Facebook Page did not return a distinct ID for every unpublished photo");
  }
  photoIds.forEach((id, index) => attachments.set(`attached_media[${index}]`, JSON.stringify({ media_fbid: id })));

  const finalUrl = `${pageUrl}/feed`;
  try {
    const response = await fetchImpl(finalUrl, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      body: attachments,
    });
    const receipt = await readPhotoReceipt(response);
    const [returnedPageId, postId, extra] = typeof receipt.id === "string" ? receipt.id.split("_") : [];
    if (response.ok && !receipt.error && returnedPageId === pageId && postId && /^\d{1,100}$/.test(postId) && extra === undefined) {
      return { id: `${returnedPageId}_${postId}` };
    }
  } catch {
    // Once the final write starts, a timeout, response loss or malformed receipt
    // can mean the feed post exists. Never create a replacement automatically.
  }
  throw new PublishOutcomeUnknown(
    "Facebook Page photo post outcome is unconfirmed. Check the Page before considering another post. Nothing was retried.",
  );
}

async function readPhotoReceipt(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Facebook Page returned an empty response");
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let body = "";
    let bytes = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 65_536) throw new Error("Facebook Page response exceeded its size limit");
      body += decoder.decode(chunk.value, { stream: true });
    }
    const receipt: unknown = JSON.parse(body + decoder.decode());
    if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
      throw new Error("Facebook Page returned an invalid response");
    }
    return receipt as Record<string, unknown>;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
