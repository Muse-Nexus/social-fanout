import { isVideoMediaUrl } from './media-url.js';
/** Ordinary Facebook video only; never infer native publication from acceptance. */
export function isFacebookVideoRequest(value: {platform?: string; provider?: string; mediaUrls?: readonly string[]; mediaAssetIds?: readonly string[]}): boolean {
  return value.platform === 'facebook' && value.provider === 'meta' && !value.mediaAssetIds?.length && Boolean(value.mediaUrls?.[0] && isVideoMediaUrl(value.mediaUrls[0]));
}
export const FACEBOOK_VIDEO_UNKNOWN = 'Facebook video outcome is unconfirmed. Check the native Page before considering another post. This attempt will not be automatically resent.';
export const FACEBOOK_VIDEO_REPLAY_HOLD = 'This Facebook video cannot be safely replayed because an earlier attempt may have reached Facebook. Check the native Page first; correcting a rejected draft requires a deliberate new post.';
/** Constructed only after invocation of the actual video HTTP boundary. No raw response retained. */
export class FacebookVideoOutcomeUnknown extends Error {
  constructor() { super(FACEBOOK_VIDEO_UNKNOWN); this.name = 'FacebookVideoOutcomeUnknown'; }
}
