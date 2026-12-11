import { PublishOutcomeUnknown } from "../lib/publish-outcome-unknown.js";
import { BlueskyClient } from "./bluesky-client.js";
import type {
  BlueskyPublishAdapter,
  BlueskyCredentials,
  BlueskyCredentialVerifier,
} from "./bluesky.js";
import { fetchSafePublicUrl } from "../lib/ssrf.js";
import { blueskyLinkFacets } from "./bluesky-richtext.js";
import { blueskyVideoUrl, buildBlueskyVideoEmbed, postBlueskyVideo } from "./bluesky-video.js";

import { inspectOwnedImage } from "../lib/ordinary-owned-v2-storage.js";
import { BLUESKY_GALLERY_IMAGE_LIMIT, BLUESKY_IMAGE_BYTES } from "./publishing-capabilities.js";

const LEGACY_IMAGE_LIMIT = 4;

type AspectRatio = { width: number; height: number };
type BlueskyImage = { image: unknown; alt: string };
type BlueskyImageEmbed =
  | { $type: "app.bsky.embed.images"; images: BlueskyImage[] }
  | { $type: "app.bsky.embed.gallery"; items: Array<BlueskyImage & { $type: "app.bsky.embed.gallery#image"; aspectRatio: AspectRatio }> };

function galleryAspectRatio(bytes: Uint8Array, contentType: string): AspectRatio {
  const mime = contentType.split(";", 1)[0].trim().toLowerCase();
  if (mime === "image/jpeg" || mime === "image/png") {
    try {
      const { width, height } = inspectOwnedImage(bytes, mime);
      return { width, height };
    } catch {
      throw new Error("Bluesky gallery image has invalid dimensions or file structure");
    }
  }

  // Read only the format headers. Decoding pixels is unnecessary and could
  // allocate far more memory than the bounded image download.
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (mime === "image/gif" && header.length >= 10 && /^GIF8[79]a$/.test(header.toString("ascii", 0, 6))) {
    const width = header.readUInt16LE(6);
    const height = header.readUInt16LE(8);
    if (width && height) return { width, height };
  }
  if (mime === "image/webp" && header.length >= 30 && header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP") {
    const kind = header.toString("ascii", 12, 16);
    if (kind === "VP8X") return { width: header.readUIntLE(24, 3) + 1, height: header.readUIntLE(27, 3) + 1 };
    if (kind === "VP8L" && header[20] === 0x2f) {
      const size = header.readUInt32LE(21);
      return { width: (size & 0x3fff) + 1, height: ((size >>> 14) & 0x3fff) + 1 };
    }
    if (kind === "VP8 " && header.subarray(23, 26).equals(Buffer.from([0x9d, 0x01, 0x2a]))) {
      const width = header.readUInt16LE(26) & 0x3fff;
      const height = header.readUInt16LE(28) & 0x3fff;
      if (width && height) return { width, height };
    }
  }
  throw new Error("Bluesky galleries require JPEG, PNG, GIF or WebP images with readable dimensions");
}

/**
 * Live AT Protocol publish adapter using bounded, guarded HTTP.
 * Authenticates per publish call using stored app-password credentials.
 * Supports images, ordered galleries, or a separately processed video.
 */
export function createLiveBlueskyPublishAdapter(
  options: { fetchImpl?: typeof fetch } = {},
): BlueskyPublishAdapter {
  return {
    async publishText({
      credentials,
      text,
      mediaUrls,
    }: {
      credentials: BlueskyCredentials;
      text: string;
      mediaUrls?: string[];
    }) {
      const videoUrl = blueskyVideoUrl(mediaUrls);
      assertMediaCount(mediaUrls);
      const agent = new BlueskyClient({
        service: credentials.service ?? "https://bsky.social",
        fetchImpl: options.fetchImpl,
      });

      await agent.login({
        identifier: credentials.identifier,
        password: credentials.appPassword,
      });

      const embed = videoUrl
        ? await buildBlueskyVideoEmbed(agent, videoUrl, options.fetchImpl)
        : await buildImageEmbed(agent, mediaUrls, options.fetchImpl);
      const facets = blueskyLinkFacets(text);

      const record = {
        text,
        createdAt: new Date().toISOString(),
        ...(embed ? { embed } : {}),
        ...(facets.length ? { facets } : {}),
      };
      if (videoUrl) return postBlueskyVideo(agent, record);
      try {
        const result = await agent.post(record);
        return { uri: result.uri };
      } catch (error) {
        const status = error instanceof Error ? (error as { status?: number }).status : undefined;
        if (embed?.$type === "app.bsky.embed.gallery" && (status === undefined || status === 408 || status >= 500)) {
          throw new PublishOutcomeUnknown("Bluesky gallery publication could not be confirmed. Check the original post on Bluesky before trying again.");
        }
        throw error;
      }
    },
  };
}

/**
 * Live connect-time credential verifier. Attempts an atproto login with the
 * supplied identifier + app password; resolves ok:true on success and a safe,
 * user-facing message on failure. Never throws — a network or auth failure
 * becomes an ok:false so the connect route can return a clean 400.
 */
export function createLiveBlueskyCredentialVerifier(options: { fetchImpl?: typeof fetch } = {}): BlueskyCredentialVerifier {
  return async (credentials: BlueskyCredentials) => {
    try {
      const agent = new BlueskyClient({
        service: credentials.service ?? "https://bsky.social", fetchImpl: options.fetchImpl,
      });
      await agent.login({
        identifier: credentials.identifier,
        password: credentials.appPassword,
      });
      return { ok: true };
    } catch {
      // atproto returns "Invalid identifier or password" for both a wrong
      // handle and a non-app password; keep the message generic + actionable.
      return {
        ok: false,
        message:
          "Bluesky rejected these credentials. Check the handle and that the " +
          "App Password is current (Settings → Privacy and Security → App Passwords).",
      };
    }
  };
}

function assertMediaCount(mediaUrls: string[] | undefined): void {
  if (mediaUrls && mediaUrls.length > BLUESKY_GALLERY_IMAGE_LIMIT) {
    throw new Error(
      `Bluesky publish supports at most ${BLUESKY_GALLERY_IMAGE_LIMIT} media URLs`,
    );
  }
}

// Exported for direct unit testing of the SSRF guard.
export async function buildImageEmbed(
  agent: Pick<BlueskyClient, "uploadBlob">,
  mediaUrls: string[] | undefined,
  fetchImpl?: typeof fetch,
): Promise<BlueskyImageEmbed | undefined> {
  assertMediaCount(mediaUrls);
  if (!mediaUrls || mediaUrls.length === 0) return undefined;

  const embed: BlueskyImageEmbed = mediaUrls.length > LEGACY_IMAGE_LIMIT
    ? { $type: "app.bsky.embed.gallery", items: [] }
    : { $type: "app.bsky.embed.images", images: [] };
  for (const url of mediaUrls) {
    // SSRF guard: media URLs come straight from the customer's publish request,
    // so refuse private/internal/metadata hosts (and non-https schemes) BEFORE
    // fetching — same protection the outbound-webhook dispatcher applies. Throws
    // BlockedUrlError with a clear message for blocked or malformed URLs.
    const res = await fetchSafePublicUrl(url, {
      fetchImpl,
      maxBytes: BLUESKY_IMAGE_BYTES,
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Bluesky media fetch failed (${res.status}) for ${url}`);
    }
    const encoding = res.headers.get("content-type") ?? "image/png";
    if (!encoding.startsWith("image/")) {
      await res.body?.cancel();
      throw new Error(
        `Bluesky embeds only support images; got ${encoding} for ${url}`,
      );
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > BLUESKY_IMAGE_BYTES) {
      throw new Error(
        `Bluesky image exceeds ${BLUESKY_IMAGE_BYTES} bytes (${bytes.byteLength}) for ${url}`,
      );
    }
    const aspectRatio = embed.$type === "app.bsky.embed.gallery" ? galleryAspectRatio(bytes, encoding) : undefined;
    const uploaded = await agent.uploadBlob(bytes, { encoding });
    const image = { image: uploaded.data.blob, alt: "" };
    if (embed.$type === "app.bsky.embed.images") {
      embed.images.push(image);
    } else {
      if (!aspectRatio) throw new Error("Bluesky gallery dimensions unavailable");
      embed.items.push({ $type: "app.bsky.embed.gallery#image", ...image, aspectRatio });
    }
  }

  return embed;
}
