import { validCapture } from "./capture.mjs";

export const MAX_RETAINED_BYTES = 90_000;
const SUPPRESSION_HEADERS = [
  "auto-submitted", "precedence", "list-id", "list-unsubscribe",
  "x-auto-response-suppress", "x-autoreply", "x-autorespond",
];

export function suppressionHeaders(headers) {
  const result = {};
  const autoSubmitted = headers.get("auto-submitted")?.trim().toLowerCase();
  if (autoSubmitted) result["auto-submitted"] = autoSubmitted === "no" ? "no" : "auto-generated";
  const precedence = headers.get("precedence")?.trim().toLowerCase();
  if (["bulk", "list", "junk"].includes(precedence)) result.precedence = precedence;
  for (const key of SUPPRESSION_HEADERS.slice(2)) {
    if (headers.get(key)) result[key] = "present";
  }
  return result;
}

export function byteLength(value) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

export function validPayload(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (["messageId", "from", "to", "subject", "text", "receivedAt"].some(key => typeof payload[key] !== "string")) return false;
  if (["messageId", "from", "to"].some(key => !payload[key].trim())) return false;
  if (["fromName", "html"].some(key => payload[key] !== undefined && typeof payload[key] !== "string")) return false;
  if (!payload.headers || typeof payload.headers !== "object" || Array.isArray(payload.headers)) return false;
  if (Object.entries(payload.headers).some(([key, value]) => !SUPPRESSION_HEADERS.includes(key) || typeof value !== "string")) return false;
  const first = Date.parse(payload.receivedAt);
  const observed = Date.parse(payload.humanHandoff?.observedAt);
  if (!Number.isFinite(first) || !Number.isFinite(observed) || observed < first) return false;
  if (payload.capture !== undefined && (!validCapture(payload.capture) || Date.parse(payload.capture.capturedAt) < first)) return false;
  const errors = { delivered: null, failed: "forward_failed", not_configured: "fallback_not_configured" };
  return Object.hasOwn(errors, payload.humanHandoff.status)
    && payload.humanHandoff.errorCode === errors[payload.humanHandoff.status];
}
