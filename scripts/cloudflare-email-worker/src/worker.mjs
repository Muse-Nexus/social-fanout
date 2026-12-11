import PostalMime from "postal-mime";
import { createEmailWorker } from "./worker-core.mjs";

/**
 * Cloudflare Email Worker — the bridge between Cloudflare Email Routing and the
 * Social Fanout inbound-email endpoint.
 *
 * Cloudflare Email Routing can only (a) forward mail to a verified mailbox, or
 * (b) hand the message to a Worker. This Worker privately captures raw MIME,
 * attempts a human copy, durably queues a bounded preview, then optionally
 * POSTs it to the API. The default cutover mode buffers without API calls. Queue retries
 * use intake_only and never send another reply or forward another copy.
 * The API persists the
 * observed forwarding outcome separately from its automatic reply status.
 * A configured destination is not evidence of delivery or staffed review.
 *
 * Wire it up:
 *   1. Email Routing rule:  hello@socialfanout.com  ->  "Send to a Worker"  ->  this worker
 *   2. Vars/secrets (wrangler.toml [vars] + `wrangler secret put`):
 *        INBOUND_ENDPOINT   e.g. https://socialfanout.com/v1/inbound/email
 *        INBOUND_SECRET     must equal INBOUND_EMAIL_SHARED_SECRET on the API
 *        HUMAN_FALLBACK_ADDRESS  a verified destination; delivery is checked separately
 *        SUPPORT_INTAKE_QUEUE   bounded queue + dead-letter queue
 *        SUPPORT_RAW            private R2 original-message capture with verified lifecycle
 *        INBOUND_API_ENABLED    only the literal string true enables the reviewed API
 *        INBOUND_DEFERRED_PARSE optional literal true moves parsing to queue-only intake
 */
export default createEmailWorker((raw) => PostalMime.parse(raw, {
  attachmentEncoding: "arraybuffer", forceRfc822Attachments: true,
  maxNestingDepth: 64, maxHeadersSize: 128 * 1024,
}));
