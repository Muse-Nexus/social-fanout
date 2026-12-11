/** Preparatory upload policy. Not wired to production; no storage is created. */
export type UploadMime = "image/jpeg" | "image/png" | "video/mp4";
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const IMAGE_UPLOAD_BYTES = 8 * 1024 * 1024;
export const PROVIDER_UPLOAD_TOKEN_MS = 2 * 60 * 60 * 1000;
export const UPLOAD_ISSUANCE_WINDOW_MS = 60 * 1000;
// Cleanup reservation includes bounded issuance latency, not just token lifetime.
export const UPLOAD_AUTHORIZATION_MS = PROVIDER_UPLOAD_TOKEN_MS + UPLOAD_ISSUANCE_WINDOW_MS;
export const UPLOAD_TYPES: Record<UploadMime, { extension: string; maxBytes: number }> = {
  "image/jpeg": { extension: "jpg", maxBytes: IMAGE_UPLOAD_BYTES },
  "image/png": { extension: "png", maxBytes: IMAGE_UPLOAD_BYTES },
  "video/mp4": { extension: "mp4", maxBytes: MAX_UPLOAD_BYTES },
};
export function uploadIntent(value: unknown): { mime: UploadMime; bytes: number } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => !["mime", "bytes"].includes(key))) return;
  if (typeof input.mime !== "string" || !Object.hasOwn(UPLOAD_TYPES, input.mime)) return;
  const mime = input.mime as UploadMime;
  if (typeof input.bytes !== "number" || !Number.isSafeInteger(input.bytes) || input.bytes <= 0 || input.bytes > UPLOAD_TYPES[mime].maxBytes) return;
  return { mime, bytes: input.bytes };
}
export type InspectedUpload = { bytes: number; mime: string; prefix: Uint8Array; suffix: Uint8Array };
/** Bounded signature validation is not malware scanning or full codec decoding. */
export function verifyUpload(intent: { mime: UploadMime; bytes: number }, actual: InspectedUpload): boolean {
  if (!Number.isSafeInteger(actual.bytes) || actual.bytes !== intent.bytes || actual.bytes > UPLOAD_TYPES[intent.mime].maxBytes || actual.mime !== intent.mime) return false;
  const p = actual.prefix, s = actual.suffix;
  if (p.length > actual.bytes || s.length > actual.bytes) return false;
  if (intent.mime === "image/jpeg") return p.length >= 3 && p[0] === 255 && p[1] === 216 && p[2] === 255 && s.length >= 2 && s[s.length - 2] === 255 && s[s.length - 1] === 217;
  if (intent.mime === "image/png") {
    const header = [137,80,78,71,13,10,26,10];
    if (p.length < 24 || !header.every((byte,i) => p[i] === byte) || String.fromCharCode(...p.slice(12,16)) !== "IHDR") return false;
    const width = new DataView(p.buffer,p.byteOffset,p.byteLength).getUint32(16), height = new DataView(p.buffer,p.byteOffset,p.byteLength).getUint32(20);
    return width > 0 && height > 0 && width <= 10000 && height <= 10000 && s.length >= 12 && String.fromCharCode(...s.slice(-8,-4)) === "IEND";
  }
  if (p.length < 16 || String.fromCharCode(...p.slice(4,8)) !== "ftyp") return false;
  const boxSize = new DataView(p.buffer,p.byteOffset,p.byteLength).getUint32(0);
  const brand = String.fromCharCode(...p.slice(8,12));
  return boxSize >= 16 && boxSize <= actual.bytes && ["isom","iso2","mp41","mp42","avc1","M4V "].includes(brand);
}
