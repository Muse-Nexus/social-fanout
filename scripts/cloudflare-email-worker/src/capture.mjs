export const MAX_RAW_BYTES = 25 * 1024 * 1024;
const RETENTION_MS = 3 * 24 * 60 * 60 * 1000;

export async function sha256(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

// Canonical parsed content excludes transport headers and MIME boundaries.
// Hash body components individually to avoid serializing entire attachments.
export async function contentDigest(parsed, subject) {
  const attachments = [];
  for (const attachment of parsed.attachments ?? []) {
    if (!(attachment.content instanceof ArrayBuffer) && !ArrayBuffer.isView(attachment.content)) {
      throw new Error("Unsupported attachment encoding");
    }
    attachments.push([
      attachment.filename ?? null, attachment.mimeType ?? "", attachment.disposition ?? null,
      attachment.related === true, attachment.contentId ?? null, await sha256(attachment.content),
    ]);
  }
  return sha256(JSON.stringify([
    "support-content-v1", await sha256(subject), await sha256(parsed.text || ""),
    await sha256(parsed.html || ""), attachments,
  ]));
}

export async function captureRaw(bytes, message, receivedAt, rawId, bucket, sourceSha256) {
  if (sourceSha256 !== undefined && !/^[0-9a-f]{64}$/.test(sourceSha256)) {
    throw new Error("Invalid source metadata digest");
  }
  const rawSha256 = await sha256(bytes);
  const capturedAt = new Date().toISOString();
  const expiresAt = new Date(Date.parse(capturedAt) + RETENTION_MS).toISOString();
  const rawKey = `inbound/${rawId}.eml`;
  if (!bucket?.put) throw new Error("Raw storage binding unavailable");
  const stored = await bucket.put(rawKey, bytes, {
    sha256: rawSha256,
    httpMetadata: { contentType: "message/rfc822" },
    customMetadata: {
      receivedAt, capturedAt, expiresAt, rawSha256,
      // Private envelope facts are necessary to recover an orphan raw capture.
      envelopeFrom: message.from, envelopeTo: message.to,
      fallbackMessageId: `inbound-${rawId}`,
      ...(sourceSha256 ? { sourceSha256 } : {}),
    },
  });
  if (!stored) throw new Error("Raw storage did not confirm persistence");
  return { rawKey, rawSha256, rawBytes: bytes.byteLength, capturedAt, expiresAt };
}

export function validCapture(capture) {
  if (!capture || typeof capture !== "object") return false;
  const keys = ["rawKey", "rawSha256", "contentSha256", "rawBytes", "capturedAt", "expiresAt", "textTruncated", "htmlTruncated"];
  if (Object.keys(capture).length !== keys.length || keys.some(key => !Object.hasOwn(capture, key))) return false;
  if (!/^inbound\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.eml$/.test(capture.rawKey)) return false;
  if (![capture.rawSha256, capture.contentSha256].every(value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value))) return false;
  if (!Number.isInteger(capture.rawBytes) || capture.rawBytes < 1 || capture.rawBytes > MAX_RAW_BYTES) return false;
  if (typeof capture.textTruncated !== "boolean" || typeof capture.htmlTruncated !== "boolean") return false;
  if (![capture.capturedAt, capture.expiresAt].every(value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value))) return false;
  return Date.parse(capture.expiresAt) - Date.parse(capture.capturedAt) === RETENTION_MS;
}

export async function captureExists(capture, bucket) {
  if (!validCapture(capture) || !bucket?.head || Date.parse(capture.expiresAt) <= Date.now()) return false;
  const stored = await bucket.head(capture.rawKey);
  return stored?.size === capture.rawBytes
    && stored.customMetadata?.rawSha256 === capture.rawSha256
    && stored.customMetadata?.capturedAt === capture.capturedAt
    && stored.customMetadata?.expiresAt === capture.expiresAt;
}

export function preview(value, maxChars = 4096) {
  let result = value.slice(0, maxChars);
  const last = result.charCodeAt(result.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) result = result.slice(0, -1);
  return result;
}

export async function readBounded(body, limit) {
  const reader = new Response(body).body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error("Size limit exceeded");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
