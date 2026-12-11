import type { MediaAsset } from "./media-asset-store.js";
import { MAX_UPLOAD_BYTES, UPLOAD_TYPES, type UploadMime } from "./media-upload-policy.js";
import { PUBLISHING_CONTRACTS } from "../providers/publishing-capabilities.js";
import type { ProviderPublishingContract, PublishingFormat } from "../providers/types.js";

export type MediaProviderVerdict =
  | { ok: true; kind: "image" | "video"; count: number }
  | { ok: false; code: "invalid_assets" | "asset_not_owned_verified" | "unsupported_destination" | "persistent_url_required" | "dedicated_flow_required" | "unsupported_media" | "media_limit" };
export function supportsOwnedMediaSnapshot(provider:string,platform:string):boolean {return ["linkedin/linkedin","linkedin-pages/linkedin","twitter/twitter","threads/threads","bluesky/bluesky","pinterest/pinterest","instagram/instagram","meta/facebook"].includes(`${provider}/${platform}`);}
// Private asset admission is a separate contract from public URL publishing.
export function supportsOwnedMediaVideo(provider: string, platform: string): boolean {
  return (provider === "twitter" && platform === "twitter") ||
    (provider === "instagram" && platform === "instagram") ||
    (provider === "meta" && platform === "facebook");
}
// Preserve the existing private-upload scope when the ordinary URL contract expands.
export function ownedMediaImageFormat(provider: string, format: PublishingFormat): PublishingFormat {
  if (provider === "bluesky") return { ...format, media: { min: 1, max: 4 }, maxBytesPerMedia: 1_000_000 };
  if (provider === "meta") return { ...format, media: { min: 1, max: 1 } };
  if (provider === "linkedin" || provider === "linkedin-pages") return { ...format, media: { min: 1, max: 9 } };
  return format;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Preparatory compatibility check only; never an authorization or publish gate by itself.
 * Caller MUST load current owned assets from the durable store and pin them atomically
 * before URL issuance. No trust is granted to browser-submitted asset metadata.
 */
export function validateOwnedMediaForProvider(input: {
  ownerKeyId: string; provider: string; platform: string; assets: readonly MediaAsset[];
}): MediaProviderVerdict {
  const deny = (code: Extract<MediaProviderVerdict, { ok: false }>["code"]): MediaProviderVerdict => ({ ok: false, code });
  if (!input || typeof input.ownerKeyId !== "string" || !input.ownerKeyId.trim() || !Array.isArray(input.assets) || input.assets.length < 1 || input.assets.length > 9) return deny("invalid_assets");
  const ids = new Set<string>();
  for (const asset of input.assets) {
    if (!asset || typeof asset !== "object" || typeof asset.id !== "string" || !uuid.test(asset.id) || ids.has(asset.id.toLowerCase()) ||
      typeof asset.mime !== "string" || !Object.hasOwn(UPLOAD_TYPES, asset.mime)) return deny("invalid_assets");
    const policy = UPLOAD_TYPES[asset.mime as UploadMime];
    if (asset.objectPath !== `assets/${asset.id}.${policy.extension}` || !Number.isSafeInteger(asset.bytes) || asset.bytes <= 0 || asset.bytes > policy.maxBytes ||
      !Number.isSafeInteger(asset.authorizationExpiresAt) || asset.authorizationExpiresAt <= 0) return deny("invalid_assets");
    if (asset.ownerKeyId !== input.ownerKeyId || asset.status !== "verified" || asset.reservedBytes !== MAX_UPLOAD_BYTES) return deny("asset_not_owned_verified");
    ids.add(asset.id.toLowerCase());
  }
  if (typeof input.provider !== "string" || typeof input.platform !== "string" || !Object.hasOwn(PUBLISHING_CONTRACTS, input.provider)) return deny("unsupported_destination");
  const contracts = PUBLISHING_CONTRACTS[input.provider as keyof typeof PUBLISHING_CONTRACTS] as ProviderPublishingContract[];
  const contract = contracts.find((value) => value.platform === input.platform);
  if (!contract) return deny("unsupported_destination");
  if (input.provider === "reddit" || input.provider === "discord") return deny("persistent_url_required");
  if (input.provider === "tiktok") return deny("dedicated_flow_required");
  if (input.provider === "resend" || input.provider === "twilio") return deny("unsupported_media");
  if(!supportsOwnedMediaSnapshot(input.provider,input.platform))return deny("unsupported_destination");
  const kind = input.assets[0].mime === "video/mp4" ? "video" : "image";
  if (input.assets.some((asset) => (asset.mime === "video/mp4" ? "video" : "image") !== kind)) return deny("unsupported_media");
  if (kind === "video" && !supportsOwnedMediaVideo(input.provider, input.platform)) return deny("unsupported_media");
  // Both standalone and legacy Instagram image publishing require JPEG.
  if (input.platform === "instagram" && input.assets.some((asset) => asset.mime === "image/png")) return deny("unsupported_media");
  const compatible = contract.formats.filter((format) => kind === "video"
    ? ["video", "reel"].includes(format.id)
    : ["image", "images"].includes(format.id))
    .map((format) => kind === "image" ? ownedMediaImageFormat(input.provider, format) : format);
  if (!compatible.length) return deny("unsupported_media");
  const format = compatible.find((value) => input.assets.length >= value.media.min && input.assets.length <= value.media.max);
  if (!format) return deny("media_limit");
  if (format.maxBytesPerMedia !== undefined && input.assets.some((asset) => asset.bytes > format.maxBytesPerMedia!)) return deny("media_limit");
  return { ok: true, kind, count: input.assets.length };
}
