// Hosted media URLs are routed to the right provider surface by extension:
// video extensions publish through each platform's native video path
// (IG Reels, FB Page video, X video, …), anything else as an image. Query
// strings and fragments don't defeat the match.
const VIDEO_URL_PATTERN = /\.(mp4|mov|m4v|webm)([?#]|$)/i;

export function isVideoMediaUrl(url: string): boolean {
  return VIDEO_URL_PATTERN.test(url);
}
