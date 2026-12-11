import { MAX_RAW_BYTES, captureRaw, contentDigest, captureExists, preview, readBounded, sha256 } from "./capture.mjs";
import { MAX_RETAINED_BYTES, suppressionHeaders, byteLength, validPayload } from "./protocol.mjs";
import { RAW_QUEUE_KIND, emailDeferred, restoreDeferredPayload } from "./deferred.mjs";

const INBOUND_ENDPOINT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 8_192;
const RETRY_DELAY_SECONDS = 60;
const BUFFER_RETRY_SECONDS = 300;
const QUEUE_KIND = "support-intake-v1";
export function createEmailWorker(parse) {
  return {
    async email(message, env) {
      if (env.INBOUND_DEFERRED_PARSE === "true") return emailDeferred(message, env);
      const receivedAt = new Date().toISOString();
      const rawId = crypto.randomUUID();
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

      let rawCapture;
      try {
        rawCapture = await captureRaw(bytes, message, receivedAt, rawId, env.SUPPORT_RAW);
      } catch {
        console.log("inbound_raw_storage_unavailable");
      }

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
      const subject = parsed.subject || message.headers.get("subject") || "";
      const fullText = parsed.text || "";
      const fullHtml = parsed.html || "";
      const text = preview(fullText);
      const html = preview(fullHtml);
      const textTruncated = parseFailed || text !== fullText;
      const htmlTruncated = parseFailed || html !== fullHtml;
      const requiresRaw = parseFailed || textTruncated || htmlTruncated || (parsed.attachments?.length ?? 0) > 0;
      if (!rawCapture && requiresRaw) {
        message.setReject("Support intake cannot safely retain this complete message right now. Please try again later.");
        return;
      }

      let capture;
      if (rawCapture) {
        try {
          const contentSha256 = parseFailed
            ? await sha256(`support-unparsed-v1:${rawCapture.rawSha256}`)
            : await contentDigest(parsed, subject);
          capture = { ...rawCapture, contentSha256, textTruncated, htmlTruncated };
        } catch {
          // The complete raw object still exists for private orphan reconciliation.
          console.log("inbound_raw_only_requires_recovery");
          return;
        }
      }
      const payload = {
        messageId: message.headers.get("message-id")?.trim() || parsed.messageId?.trim() || `inbound-${rawId}`,
        from: message.from, fromName: parsed.from?.name || undefined, to: message.to,
        subject, text, html: html || undefined, headers: suppressionHeaders(message.headers),
        receivedAt, ...(capture ? { capture } : {}),
      };
      const pending = { ...payload, humanHandoff: {
        status: "not_configured", observedAt: receivedAt, errorCode: "fallback_not_configured",
      } };
      if (!validPayload(pending) || byteLength({ kind: QUEUE_KIND, payload: pending }) > MAX_RETAINED_BYTES) {
        if (rawCapture) console.log("inbound_raw_only_requires_recovery");
        else message.setReject("Support intake cannot retain this message. Please resend a smaller request.");
        return;
      }

      const fallback = env.HUMAN_FALLBACK_ADDRESS;
      let handoffStatus = "not_configured";
      if (fallback) {
        try {
          await message.forward(fallback);
          handoffStatus = "delivered";
        } catch {
          handoffStatus = "failed";
          console.log("inbound_human_forward_failed");
        }
      }
      payload.humanHandoff = {
        status: handoffStatus, observedAt: new Date().toISOString(),
        errorCode: handoffStatus === "failed" ? "forward_failed"
          : handoffStatus === "not_configured" ? "fallback_not_configured" : null,
      };

      let queued = false;
      try {
        if (!env.SUPPORT_INTAKE_QUEUE?.send) throw new Error("binding");
        await env.SUPPORT_INTAKE_QUEUE.send({ kind: QUEUE_KIND, payload }, { contentType: "json" });
        queued = true;
      } catch {
        console.log("inbound_queue_unavailable");
      }

      // The safe cutover default is buffering. Only this exact string enables API calls.
      if (env.INBOUND_API_ENABLED !== "true") {
        if (!queued && !rawCapture) message.setReject("Support intake is unavailable and your request was not durably recorded. Please try again later.");
        else if (!queued) console.log("inbound_raw_only_requires_recovery");
        return;
      }
      if (!queued) {
        if (!await recordIntakeOnly(payload, env)) {
          if (rawCapture) console.log("inbound_raw_only_requires_recovery");
          else message.setReject("Support intake is unavailable and your request was not durably recorded. Please try again later.");
        }
        return;
      }
      // Never draft a response from a partial preview or unseen attachments.
      await postInbound(requiresRaw ? { ...payload, deliveryMode: "intake_only" } : payload, env);
    },

    async queue(batch, env) {
      for (const message of batch.messages) {
        if (env.INBOUND_API_ENABLED !== "true") {
          message.retry({ delaySeconds: BUFFER_RETRY_SECONDS });
          continue;
        }
        try {
          const envelope = message.body;
          let payload;
          // The producer flag never disables recovery of already queued v2 mail.
          if (envelope?.kind === RAW_QUEUE_KIND) {
            payload = await restoreDeferredPayload(envelope, env.SUPPORT_RAW, parse);
          } else {
            if (!envelope || envelope.kind !== QUEUE_KIND || !validPayload(envelope.payload)
              || byteLength(envelope) > MAX_RETAINED_BYTES) throw new Error("invalid");
            if (envelope.payload.capture && !await captureExists(envelope.payload.capture, env.SUPPORT_RAW)) throw new Error("missing capture");
            payload = envelope.payload;
          }
          if (await recordIntakeOnly(payload, env)) {
            message.ack();
            continue;
          }
        } catch {
          console.log("inbound_queue_invalid_or_missing_capture");
        }
        // Exhausted retries go to the configured bounded DLQ, not case closure.
        message.retry({ delaySeconds: RETRY_DELAY_SECONDS });
      }
    },
  };
}

async function recordIntakeOnly(payload, env) {
  const receipt = await postInbound({ ...payload, deliveryMode: "intake_only" }, env);
  return receipt?.durableIntake === true && receipt.deliveryMode === "intake_only"
    && receipt.messageId === payload.messageId
    && (!payload.capture || receipt.captureContentSha256 === payload.capture.contentSha256);
}

async function postInbound(payload, env) {
  if (env.INBOUND_API_ENABLED !== "true") return;
  const endpoint = env.INBOUND_ENDPOINT;
  const secret = env.INBOUND_SECRET;
  if (!endpoint || !secret) {
    console.log("inbound_api_not_configured");
    return;
  }
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", "x-inbound-secret": secret },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(INBOUND_ENDPOINT_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.log(`inbound_api_failed_status_${res.status}`);
      await res.body?.cancel();
      return;
    }
    const bytes = await readBounded(res.body, MAX_RESPONSE_BYTES);
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    console.log("inbound_api_unreachable_or_invalid_receipt");
  }
}
