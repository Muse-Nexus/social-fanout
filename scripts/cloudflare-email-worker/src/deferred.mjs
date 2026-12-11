import { MAX_RAW_BYTES, captureRaw, contentDigest, preview, readBounded, sha256, validCapture } from "./capture.mjs";
import { MAX_RETAINED_BYTES, byteLength, suppressionHeaders, validPayload } from "./protocol.mjs";

export const RAW_QUEUE_KIND = "support-raw-v2";
const MAX_RAW_ENVELOPE_BYTES = 16_384;
const RAW_FIELDS = ["rawKey", "rawSha256", "rawBytes", "capturedAt", "expiresAt"];
const SOURCE_FIELDS = ["messageId", "from", "to", "subject", "headers", "receivedAt"];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// This path is opt-in. No MIME parser or API runs on the email invocation.
export async function emailDeferred(message, env) {
  const receivedAt = new Date().toISOString();
  const rawId = crypto.randomUUID();
  const payload = {
    messageId: message.headers.get("message-id")?.trim() || `inbound-${rawId}`,
    from: message.from, to: message.to, subject: message.headers.get("subject") || "",
    headers: suppressionHeaders(message.headers), receivedAt,
    humanHandoff: { status: "not_configured", observedAt: receivedAt, errorCode: "fallback_not_configured" },
  };
  if (!validPayload({ ...payload, text: "" }) || byteLength(payload) > MAX_RAW_ENVELOPE_BYTES - 1024) {
    message.setReject("Support intake cannot retain these message headers. Please resend a smaller request.");
    return;
  }

  let bytes;
  try {
    if (message.rawSize > MAX_RAW_BYTES) throw new Error("size");
    bytes = await readBounded(message.raw, MAX_RAW_BYTES);
    if (!bytes.byteLength) throw new Error("empty");
  } catch {
    console.log("inbound_content_rejected");
    message.setReject("Support intake could not read this message. Please resend a valid email no larger than 25 MiB.");
    return;
  }
  try {
    payload.rawCapture = await captureRaw(bytes, message, receivedAt, rawId, env.SUPPORT_RAW, await sourceDigest(payload));
  } catch {
    // Without parsing, there is no complete plain-text fallback to certify.
    console.log("inbound_raw_storage_unavailable");
    message.setReject("Support intake cannot safely retain this complete message right now. Please try again later.");
    return;
  }

  const envelope = { kind: RAW_QUEUE_KIND, payload };
  if (!validRawEnvelope(envelope)) {
    console.log("inbound_raw_only_requires_recovery");
    return;
  }
  // Only the email event owns forward(); queue retries never repeat it.
  if (env.HUMAN_FALLBACK_ADDRESS) {
    let status = "delivered";
    try {
      await message.forward(env.HUMAN_FALLBACK_ADDRESS);
    } catch {
      status = "failed";
      console.log("inbound_human_forward_failed");
    }
    payload.humanHandoff = {
      status, observedAt: new Date().toISOString(), errorCode: status === "failed" ? "forward_failed" : null,
    };
  }
  try {
    if (!env.SUPPORT_INTAKE_QUEUE?.send) throw new Error("binding");
    await env.SUPPORT_INTAKE_QUEUE.send(envelope, { contentType: "json" });
  } catch {
    // Full raw capture remains private. Do not parse or send an automatic reply
    // as a fallback; operators must reconcile this orphan before its expiry.
    console.log("inbound_queue_unavailable");
    console.log("inbound_raw_only_requires_recovery");
  }
}

export async function restoreDeferredPayload(envelope, bucket, parse) {
  if (!validRawEnvelope(envelope) || !bucket?.get) throw new Error("invalid raw reference");
  const retained = envelope.payload;
  const raw = retained.rawCapture;
  if (Date.parse(raw.expiresAt) <= Date.now()) throw new Error("expired capture");
  const stored = await bucket.get(raw.rawKey);
  const body = stored?.body;
  const metadata = stored?.customMetadata;
  if (!body || stored.size !== raw.rawBytes
    || metadata?.rawSha256 !== raw.rawSha256 || metadata?.capturedAt !== raw.capturedAt
    || metadata?.expiresAt !== raw.expiresAt || metadata?.receivedAt !== retained.receivedAt
    || metadata?.envelopeFrom !== retained.from || metadata?.envelopeTo !== retained.to
    || metadata?.fallbackMessageId !== `inbound-${raw.rawKey.slice(8, -4)}`
    || metadata?.sourceSha256 !== await sourceDigest(retained)) {
    await body?.cancel();
    throw new Error("capture metadata mismatch");
  }
  // Read no more than the exact declared length; neither R2 metadata nor a
  // matching HEAD response alone attests the bytes the parser will consume.
  const bytes = await readBounded(body, raw.rawBytes);
  if (bytes.byteLength !== raw.rawBytes || await sha256(bytes) !== raw.rawSha256) throw new Error("capture bytes mismatch");

  let parsed;
  let parseFailed = false;
  try {
    parsed = await parse(bytes.buffer);
    if (!parsed || ["text", "html", "subject"].some(key => parsed[key] !== undefined && typeof parsed[key] !== "string")) throw new Error("parse");
  } catch {
    parseFailed = true;
    parsed = { text: "Message parsing failed. Human review of the privately retained original is required." };
    console.log("inbound_parse_requires_raw_review");
  }
  // Match v1 canonical identity: decoded subject takes precedence over the
  // original header, and full parsed content/attachments determine the digest.
  const subject = parsed.subject || retained.subject;
  const fullText = parsed.text || "";
  const fullHtml = parsed.html || "";
  const text = preview(fullText);
  const html = preview(fullHtml);
  const contentSha256 = parseFailed
    ? await sha256(`support-unparsed-v1:${raw.rawSha256}`)
    : await contentDigest(parsed, subject);
  const payload = {
    messageId: retained.messageId, from: retained.from, to: retained.to,
    fromName: parsed.from?.name || undefined, subject, text, html: html || undefined,
    headers: retained.headers, receivedAt: retained.receivedAt, humanHandoff: retained.humanHandoff,
    capture: { ...raw, contentSha256, textTruncated: parseFailed || text !== fullText, htmlTruncated: parseFailed || html !== fullHtml },
  };
  if (!validPayload(payload) || byteLength({ ...payload, deliveryMode: "intake_only" }) > MAX_RETAINED_BYTES
    || Date.parse(raw.expiresAt) <= Date.now()) throw new Error("invalid parsed payload");
  return payload;
}

function validRawEnvelope(envelope) {
  if (!exactKeys(envelope, ["kind", "payload"]) || envelope.kind !== RAW_QUEUE_KIND
    || byteLength(envelope) > MAX_RAW_ENVELOPE_BYTES) return false;
  const payload = envelope.payload;
  if (!exactKeys(payload, [...SOURCE_FIELDS, "humanHandoff", "rawCapture"])
    || !exactKeys(payload.rawCapture, RAW_FIELDS)
    || !exactKeys(payload.humanHandoff, ["status", "observedAt", "errorCode"])) return false;
  if (![payload.receivedAt, payload.humanHandoff.observedAt].every(value => typeof value === "string" && ISO_DATE.test(value))) return false;
  // Reuse v1 capture validation without pretending a canonical digest exists.
  const capture = { ...payload.rawCapture, contentSha256: "0".repeat(64), textTruncated: false, htmlTruncated: false };
  return validCapture(capture) && validPayload({ ...payload, text: "", capture });
}

function exactKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

async function sourceDigest(payload) {
  return sha256(JSON.stringify([
    "support-source-v2", payload.messageId, payload.from, payload.to, payload.subject,
    Object.entries(payload.headers).sort(([a], [b]) => a.localeCompare(b)), payload.receivedAt,
  ]));
}
