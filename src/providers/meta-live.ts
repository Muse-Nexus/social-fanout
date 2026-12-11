import { FacebookVideoOutcomeUnknown } from '../lib/facebook-video-outcome.js';
import type { MetaInstagramBusinessAccount, MetaPage } from "./meta.js";
import { publishFacebookPagePhotos } from "./facebook-page-photos.js";

export type MetaConnectionPage = MetaPage & {
  instagramBusinessAccount?: MetaInstagramBusinessAccount;
};

/**
 * Stored credentials for a Meta connection (as persisted by the OAuth
 * callback). The connection blob holds the user's long-lived token plus a
 * list of Pages with their Page-scoped tokens. We resolve the right Page
 * lazily at publish time using the request's accountId/connectionId.
 */
export type MetaConnectionCredentials = {
  userAccessToken: string;
  /**
   * Epoch-ms expiry of the long-lived user token. Stamped on refresh (and, for
   * connections made after this shipped, at OAuth-connect). Undefined on older
   * connections — treated as "refresh on next publish to stamp it". Drives the
   * auto-refresh gate so a connection no longer silently dies at the ~60d cliff.
   */
  userAccessTokenExpiresAt?: number;
  pages: MetaConnectionPage[];
  /**
   * Default Page id to publish to when the request does not pin one.
   * The OAuth callback stores the first discovered Page here as a sane
   * default; callers can override per-publish later.
   */
  defaultPageId?: string;
  /**
   * Instagram Business Account id linked to the default page (if any).
   * Legacy compatibility field: new Facebook OAuth callbacks no longer
   * discover or populate it. Required only for publishing through an existing
   * stored Page-linked Instagram bridge connection.
   */
  igAccountId?: string;
  /**
   * Legacy Instagram username for the linked IG Business Account (display
   * only). New Facebook OAuth callbacks leave it unset.
   */
  igUsername?: string;
};

export type MetaPublishAdapter = {
  /**
   * Publish a post to a Facebook Page feed.
   * Returns the Graph API post id (e.g. "1234567890_9876543210").
   */
  publishFacebookPagePost(input: {
    pageId: string;
    pageAccessToken: string;
    text: string;
    /** Optional image URL. When present, the post is published as a photo. */
    imageUrl?: string;
    /** Ordered public URLs for a multi-photo feed post. */
    imageUrls?: readonly string[];
    /**
     * Optional hosted video URL. When present, the post is published as a Page
     * video via POST /{page}/videos (file_url). Covered by the pages_manage_posts
     * scope every Meta connection already carries — no separate permission or
     * reconnect needed.
     */
    videoUrl?: string;
  }): Promise<{ id: string }>;

  /**
   * Publish an image or Reel (video) to an Instagram Business Account.
   * Uses the two-step Graph API flow:
   *   1. POST /{ig-user-id}/media  → returns container id
   *      (image_url for photos; media_type=REELS + video_url for video)
   *   2. POST /{ig-user-id}/media_publish  → returns published media id
   * Exactly one of imageUrl / videoUrl must be provided.
   */
  publishInstagramPost(input: {
    igAccountId: string;
    pageAccessToken: string;
    imageUrl?: string;
    videoUrl?: string;
    caption?: string;
  }): Promise<{ id: string }>;
};

export type CreateMetaPublishAdapterOptions = {
  graphApiVersion?: string;
  fetchImpl?: typeof fetch;
  /**
   * Sleep between Instagram media-container readiness polls. Injectable so
   * tests don't actually wait. Defaults to a real setTimeout-based delay.
   */
  sleep?: (ms: number) => Promise<void>;
  /** Max Instagram container readiness polls before giving up (default 12). */
  instagramReadyMaxAttempts?: number;
  /** Delay between Instagram container readiness polls, ms (default 2000). */
  instagramReadyIntervalMs?: number;
  /**
   * Max readiness polls for video (Reels) containers (default 40). Video
   * transcodes far slower than images, so it gets its own, longer budget.
   */
  instagramVideoReadyMaxAttempts?: number;
  /** Delay between video container readiness polls, ms (default 3000). */
  instagramVideoReadyIntervalMs?: number;
};

const DEFAULT_GRAPH_API_VERSION = "v21.0";

/**
 * Default live publish adapter that calls the Graph API directly.
 * Pure HTTP — no SDK. Tests inject a stub fetch instead of using this.
 */
export function createMetaPublishAdapter(
  options: CreateMetaPublishAdapterOptions = {},
): MetaPublishAdapter {
  const fetchImpl = options.fetchImpl ?? fetch;
  const graphApiVersion = options.graphApiVersion ?? DEFAULT_GRAPH_API_VERSION;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const igReadyMaxAttempts = options.instagramReadyMaxAttempts ?? 12;
  const igReadyIntervalMs = options.instagramReadyIntervalMs ?? 2000;
  const igVideoReadyMaxAttempts = options.instagramVideoReadyMaxAttempts ?? 40;
  const igVideoReadyIntervalMs = options.instagramVideoReadyIntervalMs ?? 3000;

  return {
    async publishFacebookPagePost({
      pageId,
      pageAccessToken,
      text,
      imageUrl,
      imageUrls,
      videoUrl,
    }) {
      if (!pageId) throw new Error("Meta Facebook publish requires a pageId");
      if (!pageAccessToken) {
        throw new Error("Meta Facebook publish requires a Page access token");
      }
      const pageUrl = `https://graph.facebook.com/${graphApiVersion}/${encodeURIComponent(pageId)}`;
      if (imageUrls !== undefined) {
        if (imageUrl !== undefined || videoUrl !== undefined) {
          throw new Error("Facebook Page photo sets cannot be combined with other media");
        }
        return publishFacebookPagePhotos({ pageUrl, pageId, pageAccessToken, text, imageUrls, fetchImpl });
      }
      const hasImage = Boolean(imageUrl && imageUrl.trim());
      const hasVideo = Boolean(videoUrl && videoUrl.trim());
      if (!hasImage && !hasVideo && (!text || !text.trim())) {
        throw new Error(
          "Meta Facebook publish requires non-empty text, an image, or a video",
        );
      }

      // Videos publish through POST /{page}/videos with a hosted file_url —
      // Graph downloads and transcodes async, but the video id returns
      // immediately. Images publish as photo posts (POST /{page}/photos),
      // everything else as a plain text feed post (POST /{page}/feed).
      const endpoint = hasVideo ? "videos" : hasImage ? "photos" : "feed";
      const url = new URL(`${pageUrl}/${endpoint}`);

      if (hasVideo) {
        // Serialization is local; after invoking fetch, every unverified response is unknown.
        const body = JSON.stringify({file_url: videoUrl, description: text ?? "", access_token: pageAccessToken});
        try {
          const response = await fetchImpl(url.toString(), {method: "POST", redirect:"error", signal:AbortSignal.timeout(15000), headers: {"content-type":"application/json"}, body});
          if (!response.ok || !response.body) { await response.body?.cancel().catch(()=>undefined); throw new FacebookVideoOutcomeUnknown(); }
          const reader = response.body.getReader();
          let size = 0; const chunks: Uint8Array[] = [];
          try {
            while (true) { const next = await reader.read(); if (next.done) break; size += next.value.byteLength; if (size > 65536) { await reader.cancel(); throw new FacebookVideoOutcomeUnknown(); } chunks.push(next.value); }
          } finally { reader.releaseLock(); }
          const data: unknown = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(Buffer.concat(chunks)));
          if (!response.ok || !data || typeof data !== "object" || Array.isArray(data) || "error" in data || !("id" in data) || typeof data.id !== "string" || !/^[0-9]{1,100}$/.test(data.id)) throw new FacebookVideoOutcomeUnknown();
          return {id: data.id};
        } catch { throw new FacebookVideoOutcomeUnknown(); }
      }

      const response = await fetchImpl(url.toString(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          hasVideo
            ? {
                file_url: videoUrl,
                description: text ?? "",
                access_token: pageAccessToken,
              }
            : hasImage
              ? {
                  url: imageUrl,
                  message: text ?? "",
                  access_token: pageAccessToken,
                }
              : { message: text, access_token: pageAccessToken },
        ),
      });

      const rawText = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = rawText;
      }

      if (!response.ok) {
        const error = new Error(
          `Meta Facebook publish failed (${response.status})`,
        ) as Error & { status?: number; body?: unknown };
        error.status = response.status;
        error.body = parsed;
        throw error;
      }

      // /photos returns { id: <photo id>, post_id: <page post id> }; /feed
      // returns { id: <post id> }. Prefer the page post id when present.
      const data = parsed as { id?: string; post_id?: string };
      const id = data.post_id ?? data.id;
      if (!id) {
        throw new Error(
          "Meta Facebook publish returned no post id; response: " + rawText,
        );
      }
      return { id };
    },

    async publishInstagramPost({
      igAccountId,
      pageAccessToken,
      imageUrl,
      videoUrl,
      caption,
    }) {
      if (!igAccountId)
        throw new Error("Meta Instagram publish requires an igAccountId");
      if (!pageAccessToken)
        throw new Error("Meta Instagram publish requires a Page access token");
      if (!imageUrl && !videoUrl)
        throw new Error(
          "Meta Instagram publish requires an imageUrl or a videoUrl",
        );
      if (imageUrl && videoUrl)
        throw new Error(
          "Meta Instagram publish takes either imageUrl or videoUrl, not both",
        );

      const base = `https://graph.facebook.com/${graphApiVersion}`;

      // Step 1: create the media container. Video publishes as a Reel
      // (media_type=REELS is the only video type the Content Publishing API
      // accepts); share_to_feed keeps it visible on the profile grid too.
      const containerUrl = new URL(
        `${base}/${encodeURIComponent(igAccountId)}/media`,
      );
      const containerResponse = await fetchImpl(containerUrl.toString(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          videoUrl
            ? {
                media_type: "REELS",
                video_url: videoUrl,
                caption: caption ?? "",
                share_to_feed: true,
                access_token: pageAccessToken,
              }
            : {
                image_url: imageUrl,
                caption: caption ?? "",
                access_token: pageAccessToken,
              },
        ),
      });

      const containerRaw = await containerResponse.text();
      let containerData: unknown;
      try {
        containerData = JSON.parse(containerRaw);
      } catch {
        containerData = containerRaw;
      }

      if (!containerResponse.ok) {
        const error = new Error(
          `Meta Instagram container creation failed (${containerResponse.status})`,
        ) as Error & { status?: number; body?: unknown };
        error.status = containerResponse.status;
        error.body = containerData;
        throw error;
      }

      const containerId = (containerData as { id?: string }).id;
      if (!containerId) {
        throw new Error(
          "Meta Instagram container creation returned no id; response: " +
            containerRaw,
        );
      }

      // Step 1.5: wait for the container to finish processing. Instagram builds
      // the media container asynchronously (it fetches and transcodes the
      // media URL). Calling media_publish before status_code=FINISHED returns a
      // 400 — the cause of "media_publish failed (400)". Poll until ready.
      // Video containers get a longer budget: Reels transcoding routinely takes
      // 30–90s where images finish in seconds.
      const readyMaxAttempts = videoUrl
        ? igVideoReadyMaxAttempts
        : igReadyMaxAttempts;
      const readyIntervalMs = videoUrl
        ? igVideoReadyIntervalMs
        : igReadyIntervalMs;
      let containerStatus = "";
      for (let attempt = 0; attempt < readyMaxAttempts; attempt++) {
        const statusUrl = new URL(`${base}/${encodeURIComponent(containerId)}`);
        statusUrl.searchParams.set("fields", "status_code");
        statusUrl.searchParams.set("access_token", pageAccessToken);
        const statusResponse = await fetchImpl(statusUrl.toString(), {
          method: "GET",
        });
        const statusRaw = await statusResponse.text();
        let statusData: unknown;
        try {
          statusData = JSON.parse(statusRaw);
        } catch {
          statusData = statusRaw;
        }
        containerStatus =
          (statusData as { status_code?: string }).status_code ?? "";
        if (containerStatus === "FINISHED") break;
        if (containerStatus === "ERROR" || containerStatus === "EXPIRED") {
          const error = new Error(
            `Meta Instagram media container ${containerStatus.toLowerCase()} before publish`,
          ) as Error & { status?: number; body?: unknown };
          error.status = 400;
          error.body = statusData;
          throw error;
        }
        // Still IN_PROGRESS (or status unknown) — wait and re-check.
        if (attempt < readyMaxAttempts - 1) await sleep(readyIntervalMs);
      }
      if (containerStatus !== "FINISHED") {
        const error = new Error(
          `Meta Instagram media container not ready after ${readyMaxAttempts} attempts (last status: ${containerStatus || "unknown"})`,
        ) as Error & { status?: number };
        error.status = 504;
        throw error;
      }

      // Step 2: publish the container
      const publishUrl = new URL(
        `${base}/${encodeURIComponent(igAccountId)}/media_publish`,
      );
      const publishResponse = await fetchImpl(publishUrl.toString(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          creation_id: containerId,
          access_token: pageAccessToken,
        }),
      });

      const publishRaw = await publishResponse.text();
      let publishData: unknown;
      try {
        publishData = JSON.parse(publishRaw);
      } catch {
        publishData = publishRaw;
      }

      if (!publishResponse.ok) {
        const error = new Error(
          `Meta Instagram media_publish failed (${publishResponse.status})`,
        ) as Error & { status?: number; body?: unknown };
        error.status = publishResponse.status;
        error.body = publishData;
        throw error;
      }

      const publishedId = (publishData as { id?: string }).id;
      if (!publishedId) {
        throw new Error(
          "Meta Instagram media_publish returned no id; response: " +
            publishRaw,
        );
      }

      return { id: publishedId };
    },
  };
}

/**
 * Resolve which Page to publish to from a connection blob.
 *
 * Strategy:
 *   0. If pageId is explicitly supplied, require that exact current Page.
 *   1. If accountId looks like a Page id present in the connection, use it.
 *   2. Else use the connection's defaultPageId if present.
 *   3. Else use the first Page in the list.
 *   4. Else throw — the connection has no Pages.
 */
export function resolveTargetPage(
  credentials: MetaConnectionCredentials,
  hint: { accountId?: string; connectionId?: string; pageId?: string },
): MetaConnectionPage {
  if (!credentials.pages || credentials.pages.length === 0) {
    throw new Error(
      "Meta connection has no Pages — re-run the OAuth flow to grant Page access",
    );
  }

  if (hint.pageId !== undefined) {
    const selected = credentials.pages.find((page) => page.id === hint.pageId?.trim());
    if (!selected) throw new Error("Selected Meta pageId is not available on this connection; choose a current Page before publishing");
    return selected;
  }
  const accountIdHint = hint.accountId?.trim();
  if (accountIdHint) {
    const match = credentials.pages.find((page) => page.id === accountIdHint);
    if (match) return match;
  }

  if (credentials.defaultPageId) {
    const def = credentials.pages.find(
      (page) => page.id === credentials.defaultPageId,
    );
    if (def) return def;
  }

  return credentials.pages[0];
}
