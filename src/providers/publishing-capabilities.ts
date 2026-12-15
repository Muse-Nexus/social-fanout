import type { ProviderCapabilities, ProviderPublishingContract, PublishingFormat } from "./types.js";
import { FACEBOOK_PAGE_PHOTO_MAX_ITEMS } from "./facebook-page-photos.js";

export const DISCORD_IMAGE_EMBED_LIMIT = 10;
export const BLUESKY_GALLERY_IMAGE_LIMIT = 10;
export const BLUESKY_IMAGE_BYTES = 2_000_000;

export const LINKEDIN_MAX_URL_IMAGES = 20;
export const LINKEDIN_MAX_VIDEO_BYTES = 500_000_000;

const text: PublishingFormat = { id: "text", media: { min: 0, max: 0 } };
const images = (max: number): PublishingFormat => ({ id: max === 1 ? "image" : "images", media: { min: 1, max } });
const video: PublishingFormat = { id: "video", media: { min: 1, max: 1 } };
export const INSTAGRAM_CAROUSEL_MAX_ITEMS = 20;
const base = (platform: ProviderPublishingContract["platform"], formats: PublishingFormat[], extra: Partial<ProviderPublishingContract> = {}): ProviderPublishingContract => ({
  platform, formats, mediaOverflow: "rejected", requiredFields: [], textLimit: null,
  scheduling: { supported: true, mode: "server_queue" },
  receipt: { adapterStates: ["published"], confirmation: "adapter_reported", notes: "Inspect the publish response and job receipt. Adapter status does not independently verify native visibility or delivery." },
  limitations: [], ...extra,
});

/** Adapter-owned contracts, referenced explicitly by each provider descriptor.
 * These are implemented request paths, not platform-wide feature catalogs or
 * proof that a particular connection has permission to use them. */
export const PUBLISHING_CONTRACTS = {
  // twitter.ts uses official twitter-text weights, at most 4 images or one video.
  twitter: [base("twitter", [text, images(4), video], { textLimit: { max: 280, unit: "twitter_weighted_characters" }, limitations: ["Video cannot be mixed with other media. Animated GIF processing uses the media upload path; no separate GIF guarantee is declared."] })],
  // linkedin.ts uploads public image URLs in post order or one video for a member or Page.
  linkedin: [base("linkedin", [text, images(LINKEDIN_MAX_URL_IMAGES), { ...video, maxBytesPerMedia: LINKEDIN_MAX_VIDEO_BYTES }], { limitations: ["Publish images together or one MP4 URL alone. The author comes from the stored member or organization connection."] })],
  // instagram.ts: one URL is an image or REELS post; multiple URLs become a CAROUSEL.
  instagram: [base("instagram", [images(1), { ...video, id: "reel" }, { id: "carousel", media: { min: 2, max: INSTAGRAM_CAROUSEL_MAX_ITEMS } }], { limitations: [`One image, one video Reel, or a carousel of 2 to ${INSTAGRAM_CAROUSEL_MAX_ITEMS} images and videos in request order. Stories are not implemented. Video selection uses the media URL extension; images must be public HTTPS JPEGs. Requires a Professional account and publishing grant.`] })],
  // threads.ts: TEXT, one IMAGE or VIDEO, or a CAROUSEL of 2-20 items.
  threads: [base("threads", [text, images(1), video, { id: "carousel", media: { min: 2, max: 20 } }], { limitations: ["Text, one image, one video, or a carousel of 2 to 20 images and videos in request order. Threaded replies are not implemented. Video selection uses the media URL extension."] })],
  // Ordinary Facebook Page photo sets use a feed post. Page-linked Instagram still accepts one URL.
  meta: [
    base("facebook", [text, images(FACEBOOK_PAGE_PHOTO_MAX_ITEMS), video], { limitations: ["Page posts only. Social Fanout accepts up to 20 photo URLs in post order, subject to Page eligibility and Meta acceptance, or one video URL. Select pageId explicitly: an explicit unmatched pageId is rejected. Without pageId, the legacy account/default/first-Page selection remains."] }),
    base("instagram", [images(1), { ...video, id: "reel" }], { limitations: ["Compatibility path requires a stored Page-linked Instagram account; this lookup does not verify that link. Select pageId explicitly: an explicit unmatched pageId is rejected. Without pageId, the legacy account/default/first-Page selection remains. Standalone Instagram uses provider instagram."] }),
  ],
  // tiktok.ts FILE_UPLOADs one video, or posts 1-35 images in photo mode via
  // signed relay URLs TikTok pulls; direct privacy is a fresh user choice.
  tiktok: [base("tiktok", [{ ...video, id: "video_direct" }, { ...video, id: "video_draft" }, { id: "photos", media: { min: 1, max: 35 }, maxBytesPerMedia: 20 * 1024 * 1024 }], {
    requiredFields: [{ field: "privacyLevel", when: "publishMode_direct_or_omitted", description: "The user must explicitly choose a value from fresh TikTok creator-info privacy options. There is no default." }],
    receipt: { adapterStates: ["queued"], confirmation: "adapter_reported", notes: "Queued is processing acceptance, not publication. Draft upload requires the user to finish in TikTok; reconcile provider status separately." },
    limitations: ["Public TikTok Direct Post is unavailable until TikTok approves it.", "Set publishMode to direct or draft. Direct captions over 2200 UTF-16 code units are rejected without truncation. Draft requires video.upload scope; caption, privacy and disclosure settings are completed in TikTok, not transferred by this video upload. Photo posts take 1 to 35 public HTTPS JPEG or WebP images (no video mixed in), in request order with the first as cover, and a description of up to 4000 characters. Creator-info is not fetched by this endpoint."],
  })],
  // youtube.ts uploads one video, derives title from text, and returns its video id.
  youtube: [base("youtube", [video], { limitations: ["One video upload. Title is derived from text; privacyLevel accepts public, unlisted or private and defaults to public. Processing/native visibility are not verified here."] })],
  // Pinterest requires an explicit public Board and one image or video.
  pinterest: [base("pinterest", [images(1), video], { requiredFields: [{ field: "pageId", when: "always", description: "An explicitly selected numeric Board id from GET /v1/connections/:id/targets." }], scheduling: { supported: false, mode: "none" }, limitations: ["Immediate image and video Pins. Videos require an MP4, M4V, or MOV URL. subject supplies the title (truncated to 100 characters); text supplies the description; optional link sets the Pin's destination URL (absolute http(s), at most 2048 characters). Do not reuse a prior Board choice without confirming the destination."] })],
  // reddit.ts submits a self post or a single URL link, never a native image upload.
  reddit: [base("reddit", [text, { id: "link", media: { min: 1, max: 1 } }], { requiredFields: [{ field: "pageId", when: "no_stored_default_target", description: "Subreddit or profile target; for example a subreddit name or u_username." }], limitations: ["mediaUrls[0] becomes a link post, not a native image/video upload. The first text line becomes a title truncated to 300 characters."] })],
  // The webhook API accepts ten URL image embeds. Reviewed file uploads use a separate path.
  discord: [base("discord", [text, { id: "image_embeds", media: { min: 1, max: DISCORD_IMAGE_EMBED_LIMIT } }], { limitations: ["Media URLs become image embeds, not uploaded attachments. The legacy adapter may return a placeholder ID if Discord omits its message ID; inspect the receipt."] })],
  // The Bluesky authoring contract supports ten gallery images, with two MB per image.
  bluesky: [base("bluesky", [text, { ...images(BLUESKY_GALLERY_IMAGE_LIMIT), maxBytesPerMedia: BLUESKY_IMAGE_BYTES }, { ...video, maxBytesPerMedia: 300_000_000 }], { limitations: ["Up to ten images or one MP4 video. Galleries of five or more use JPEG, PNG, GIF, or WebP URLs. Bluesky controls video eligibility and quotas. URL link facets are supported."] })],
  resend: [base("email", [text], { mediaOverflow: "not_applicable", requiredFields: [{ field: "accountId", when: "always", description: "Recipient email address(es), not a social connection id; email is a separate send surface." }], limitations: ["Attachments are not implemented; send no mediaUrls. A send receipt does not prove inbox delivery."] })],
  twilio: [base("sms", [text], { mediaOverflow: "not_applicable", textLimit: { max: 1600, unit: "utf16_code_units" }, requiredFields: [{ field: "accountId", when: "always", description: "Recipient phone number, not a social connection id; SMS is a separate send surface." }], limitations: ["MMS is not implemented; send no mediaUrls. A message SID does not prove delivery."] })],
} satisfies Record<string, ProviderPublishingContract[]>;

/** Legacy top-level `supportsSchedule`, derived from the per-platform
 * `publishing[].scheduling` contracts so the two can never disagree. True when
 * at least one implemented publishing path accepts a future `scheduledAt`
 * (our own server queue, not provider-native scheduling). Providers without a
 * publishing contract (engagement-only lanes, synthetic fixtures) keep their
 * declared value. Read `publishing[].scheduling` for per-platform truth. */
export function legacySupportsSchedule(capabilities: ProviderCapabilities): boolean {
  const publishing = capabilities.publishing;
  if (!publishing || publishing.length === 0) return capabilities.supportsSchedule;
  return publishing.some((contract) => contract.scheduling.supported);
}
