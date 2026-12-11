// Inbound email route — receives mail from a Cloudflare Email Worker (or any
// caller with the shared secret), drafts an AI reply with Claude, sends it
// via Resend, and logs the thread to public.inbound_emails. Intake and reply
// claims deduplicate by message_id. A provider-accepted reply followed by a
// failed final status write still requires reconciliation; this is not an outbox.
//
// Expected POST body (JSON):
//   {
//     "messageId": "<unique-id>",   // RFC 5322 Message-ID; used for dedup
//     "from": "sender@example.com",
//     "fromName": "Optional Name",
//     "to": "hello@socialfanout.com",
//     "subject": "Hi",
//     "text": "plain-text body",
//     "html": "<html body, optional>",
//     "headers": { ... optional },
//     "deliveryMode": "intake_only", // optional: durable retry, never AI/reply
//     "receivedAt": "<worker-entry ISO timestamp, not email Date>",
//     "humanHandoff": { "status": "delivered|failed|not_configured",
//       "observedAt": "<ISO timestamp>", "errorCode": "<fixed code or null>" }
//   }
//
// Authentication: header `x-inbound-secret: <INBOUND_EMAIL_SHARED_SECRET>`

import { PUBLIC_PLAN_SUMMARY } from "../lib/public-plan-copy.js";
import { Router, type Request } from "express";
import { timingSafeEqual } from "node:crypto";

import type {
  AnthropicClient,
  AnthropicMessage,
  AnthropicToolDefinition,
} from "../lib/anthropic.js";
import { createInboxTools } from "../lib/inbox-tools.js";
import { BRAND } from "../lib/brand.js";
import type { Mailer } from "../lib/mailer.js";
import type { Analytics } from "../lib/analytics.js";
import type { ErrorLogger } from "../lib/error-log.js";

export type InboundEmailRouterOptions = {
  sharedSecret?: string;
  anthropic?: AnthropicClient;
  mailer?: Mailer;
  analytics?: Analytics;
  errorLogger?: ErrorLogger;
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  systemPrompt?: string;
  inboxTools?: AnthropicToolDefinition[];
  fetchImpl?: typeof fetch;
  now?: () => Date;
};

type InboundEmailPayload = {
  messageId?: string;
  from?: string;
  fromName?: string;
  to?: string;
  subject?: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
  receivedAt?: unknown;
  humanHandoff?: unknown;
  deliveryMode?: unknown;
  capture?: unknown;
};

type RawCapture = {
  rawKey: string;
  rawSha256: string;
  contentSha256: string;
  rawBytes: number;
  capturedAt: string;
  expiresAt: string;
  textTruncated: boolean;
  htmlTruncated: boolean;
};

type IntakeMetadata = {
  firstReceivedAt: string | null;
  handoffStatus: "unknown" | "delivered" | "failed" | "not_configured";
  handoffObservedAt: string | null;
};

type IntakeReceipt = {
  inbound_id: string;
  reply_status: string;
  reply_claimed: boolean;
  human_handoff_status: IntakeMetadata["handoffStatus"];
  human_review_required: boolean;
  first_received_at: string | null;
  capture_content_sha256?: string | null;
};

const DEFAULT_SYSTEM_PROMPT = `You are the ${BRAND.name} support assistant replying to email at ${BRAND.supportEmail}.

${BRAND.name} is an API-first social publishing platform. One request can target eligible connected destinations and returns one result per target. Check the registry for available destinations because provider approval, account permissions, and live status determine which ones a customer can use. ${PUBLIC_PLAN_SUMMARY}

Reply in plain text, friendly but concise. Sign as "— The ${BRAND.name} team".

If the question is about pricing, point to ${BRAND.url}. If technical, point to ${BRAND.docsUrl}. If it looks like spam, marketing outreach, or a sales pitch, reply with a polite 1-line decline.

For factual questions about pricing, supported platforms, the API, connecting accounts, or rate limits, call the lookup_help tool first and base specifics — numbers, plan names, links — on what it returns rather than on memory. lookup_help has no access to any customer's account, so keep handling account-specific questions per the rule below.

Do NOT try to handle legal, privacy, data-deletion, GDPR/CCPA, DMCA, or billing-dispute/refund/chargeback requests yourself — explain that human review is required and stop. Never confirm, deny, or quote account-specific details (a customer's plan, usage, connected accounts, billing status, or whether an account exists); you do not have access to accounts. Never claim a human is assigned, has reviewed the request, or will follow up on a schedule. Never claim deletion or other account changes have occurred. Never promise refunds, credits, deadlines, or uptime/SLA guarantees.

Never invent features. If unsure, say human review is required.`;

// Hard cap on each Supabase REST call so a slow/unreachable database can never
// hang the request past the edge timeout (which surfaces as an opaque 502).
const SUPABASE_TIMEOUT_MS = 8_000;

// Cap the inbound body fed to Claude so a huge (or hostile) email can't run up
// an unbounded input-token bill. Output is already capped via max_tokens.
const MAX_BODY_CHARS = 8_000;

// Max AI auto-replies to one sender within the trailing hour. The global IP
// rate limiter keys on the Cloudflare worker, not the sender, so this is the
// per-sender backstop against reply floods / loops.
const REPLY_CAP_PER_SENDER_PER_HOUR = 5;

// Thread memory: how far back to look for prior turns from a sender, how many
// exchanges to actually replay to Claude, and the per-message char cap for that
// replayed history (kept smaller than MAX_BODY_CHARS to bound token spend).
const THREAD_LOOKBACK = 12;
const MAX_THREAD_TURNS = 4;
const MAX_HISTORY_CHARS = 2_000;

export function createInboundEmailRouter(
  options: InboundEmailRouterOptions = {},
): Router {
  const router = Router();
  const now = options.now ?? (() => new Date());
  const fetchImpl = options.fetchImpl ?? fetch;
  const systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
  const inboxTools = options.inboxTools ?? createInboxTools();

  router.post("/v1/inbound/email", async (request, response) => {
    // 1. Auth
    if (!options.sharedSecret) {
      response.status(503).json({
        ok: false,
        error: {
          code: "inbound_not_configured",
          message: "Inbound email shared secret not set",
        },
      });
      return;
    }

    if (!verifySharedSecret(request, options.sharedSecret)) {
      response.status(401).json({
        ok: false,
        error: {
          code: "invalid_inbound_secret",
          message: "Missing or invalid x-inbound-secret header",
        },
      });
      return;
    }

    // 2. Parse + validate
    const payload = (request.body ?? {}) as InboundEmailPayload;
    if (!payload.from || !payload.to) {
      response.status(400).json({
        ok: false,
        error: {
          code: "missing_email_fields",
          message: "from and to are required",
        },
      });
      return;
    }

    const intakeOnly = payload.deliveryMode === "intake_only";
    if (payload.deliveryMode !== undefined && !intakeOnly) {
      response.status(400).json({
        ok: false,
        error: { code: "invalid_delivery_mode", message: "Unsupported inbound delivery mode" },
      });
      return;
    }
    // Queue retries need the original identity. A generated replacement could
    // create a second case after an ambiguous successful database write.
    if (intakeOnly && (typeof payload.messageId !== "string" || !payload.messageId.trim())) {
      response.status(400).json({
        ok: false,
        error: { code: "missing_retry_message_id", message: "Intake-only delivery requires a stable messageId" },
      });
      return;
    }

    const metadata = parseIntakeMetadata(payload, now());
    if (!metadata) {
      response.status(400).json({
        ok: false,
        error: {
          code: "invalid_intake_metadata",
          message: "Invalid receipt timestamp or human-handoff metadata",
        },
      });
      return;
    }
    const capture = parseRawCapture(payload.capture, metadata, now());
    if (payload.capture !== undefined && !capture) {
      response.status(400).json({
        ok: false,
        error: { code: "invalid_raw_capture", message: "Invalid private raw-message capture receipt" },
      });
      return;
    }
    if (capture && (capture.textTruncated || capture.htmlTruncated) && !intakeOnly) {
      response.status(400).json({
        ok: false,
        error: { code: "excerpt_requires_intake_only", message: "Captured excerpts require intake-only delivery" },
      });
      return;
    }
    const messageId = payload.messageId?.trim() || synthesizeMessageId(payload, now());
    const supabaseConfigured = Boolean(options.supabaseUrl && options.supabaseServiceRoleKey);
    const skipReason = autoReplySkipReason(payload);
    let intake: IntakeReceipt | undefined;
    if (supabaseConfigured) {
      try {
        intake = await recordInboundIntake(
          options.supabaseUrl!,
          options.supabaseServiceRoleKey!,
          messageId,
          payload,
          metadata,
          !skipReason && !intakeOnly,
          fetchImpl,
          capture,
        );
      } catch {
        // Never log response bodies, sender addresses, provider errors, or tokens.
        console.error("[inbound-email] durable_intake_unavailable");
      }
    }
    if (!intake) {
      // A forwarded copy can exist without an inbox row. Report only that fact;
      // don't send an untracked automatic reply or claim durable acceptance.
      const forwarded = metadata.handoffStatus === "delivered";
      response.status(forwarded ? 202 : 503).json({
        ok: forwarded,
        status: forwarded ? "forwarded" : "intake_unavailable",
        replied: false,
        durableIntake: false,
        humanHandoffStatus: metadata.handoffStatus,
        ...(forwarded ? {} : {
          error: {
            code: "durable_intake_unavailable",
            message: "The request was not durably recorded and human delivery is unconfirmed",
          },
        }),
      });
      return;
    }
    const inboundRowId = intake.inbound_id;
    const intakeFacts = {
      durableIntake: true,
      humanHandoffStatus: intake.human_handoff_status,
      humanReviewRequired: intake.human_review_required,
      ...(capture ? { captureContentSha256: intake.capture_content_sha256 } : {}),
    };

    // A retry after an uncertain HTTP result must only merge durable intake.
    // Never reclaim an old reply, invoke tools/AI, or send another email here.
    if (intakeOnly) {
      response.status(200).json({
        ok: true, status: "recorded", deliveryMode: "intake_only",
        messageId, replied: false, ...intakeFacts,
      });
      return;
    }

    // All messages are durably recorded for human review before reply suppression.
    // Handoff retries are merged atomically even when an auto-reply already exists.
    if (skipReason) {
      options.analytics?.record({
        eventType: "email_skipped",
        userEmail: payload.from,
        properties: { reason: skipReason, subject: payload.subject ?? null },
      });
      response.status(202).json({
        ok: true, status: "skipped", replied: false,
        reason: skipReason, ...intakeFacts,
      });
      return;
    }
    if (!intake.reply_claimed) {
      response.status(200).json({
        ok: true, dedup: true, messageId,
        status: intake.reply_status, ...intakeFacts,
      });
      return;
    }

    // A count-query error doesn't erase durable intake or handoff evidence.
    const sinceIso = new Date(now().getTime() - 60 * 60 * 1000).toISOString();
    const recentReplies = await recentRepliedCount(
      options.supabaseUrl!,
      options.supabaseServiceRoleKey!,
      payload.from,
      sinceIso,
      fetchImpl,
    ).catch(() => 0);
    if (recentReplies >= REPLY_CAP_PER_SENDER_PER_HOUR) {
      options.analytics?.record({
        eventType: "email_skipped",
        userEmail: payload.from,
        properties: { reason: "rate_capped", recentReplies },
      });
      response.status(202).json({
        ok: true, messageId, status: "rate_capped",
        replied: false, reason: "rate_capped", ...intakeFacts,
      });
      return;
    }

    options.analytics?.record({
      eventType: "email_received",
      userEmail: payload.from,
      properties: {
        to: payload.to,
        subject: payload.subject ?? null,
        messageId,
      },
    });

    // No model promise can stand in for a human delivery receipt. If forwarding
    // is unknown/failed, only acknowledge the durable review record deterministically.
    const neutralAcknowledgment = intake.human_handoff_status !== "delivered";
    if ((!neutralAcknowledgment && !options.anthropic?.isConfigured()) || !options.mailer?.isConfigured()) {
      response.status(202).json({
        ok: true,
        messageId,
        status: "received",
        replied: false,
        reason: !options.mailer?.isConfigured() ? "mailer_not_configured" : "anthropic_not_configured",
        ...intakeFacts,
      });
      return;
    }

    const rawBody =
      (payload.text && payload.text.trim()) ||
      (payload.html && stripHtml(payload.html)) ||
      "(no body)";
    const userBody =
      rawBody.length > MAX_BODY_CHARS
        ? `${rawBody.slice(0, MAX_BODY_CHARS)}\n…[truncated]`
        : rawBody;

    const currentContent = `Inbound email from ${payload.fromName ? `${payload.fromName} <${payload.from}>` : payload.from}\nSubject: ${payload.subject ?? "(no subject)"}\n\n${userBody}`;

    // Replay prior turns in this thread (same sender + normalized subject) so the
    // reply is coherent across a back-and-forth instead of answering each mail in
    // isolation. Fail open — a history-query error must not block the reply.
    let threadHistory: ThreadTurn[] = [];
    if (supabaseConfigured) {
      const normalizedSubject = normalizeSubject(payload.subject);
      if (normalizedSubject) {
        threadHistory = await fetchThreadHistory(
          options.supabaseUrl!,
          options.supabaseServiceRoleKey!,
          payload.from,
          normalizedSubject,
          fetchImpl,
        ).catch(() => []);
      }
    }

    let aiResult: {
      text: string;
      model: string;
      usage: { inputTokens: number; outputTokens: number };
    };
    try {
      const completion = neutralAcknowledgment ? {
        text: "Your message has been recorded for human review. No account changes or data deletion have been completed by this automatic acknowledgment.",
        model: "deterministic-intake", usage: { inputTokens: 0, outputTokens: 0 },
      } : await options.anthropic!.complete({
        system: systemPrompt,
        maxTokens: 800,
        messages: buildThreadMessages(threadHistory, currentContent),
        tools: inboxTools,
      });
      aiResult = {
        text: completion.text,
        model: completion.model,
        usage: completion.usage,
      };
    } catch (aiError) {
      const message = aiError instanceof Error ? aiError.message : String(aiError);
      options.errorLogger?.record({
        source: "inbound-email",
        severity: "error",
        endpoint: "POST /v1/inbound/email",
        errorCode: "anthropic_failed",
        message,
        payload: { messageId, from: payload.from },
      });
      if (supabaseConfigured && inboundRowId) {
        await markFailed(
          options.supabaseUrl!,
          options.supabaseServiceRoleKey!,
          inboundRowId,
          message,
          fetchImpl,
        ).catch(() => undefined);
      }
      response.status(502).json({
        ok: false,
        error: { code: "ai_reply_failed", message },
      });
      return;
    }

    // Never send a blank email — if the model produced no usable text (e.g. it
    // exhausted its tool round-trips), surface it as a failure instead.
    if (!aiResult.text.trim()) {
      const message = "Model returned an empty reply";
      options.errorLogger?.record({
        source: "inbound-email",
        severity: "error",
        endpoint: "POST /v1/inbound/email",
        errorCode: "empty_ai_reply",
        message,
        payload: { messageId, from: payload.from },
      });
      if (supabaseConfigured && inboundRowId) {
        await markFailed(
          options.supabaseUrl!,
          options.supabaseServiceRoleKey!,
          inboundRowId,
          message,
          fetchImpl,
        ).catch(() => undefined);
      }
      response.status(502).json({
        ok: false,
        error: { code: "ai_reply_failed", message },
      });
      return;
    }

    // 6. Send the reply via Resend
    const replySubject = payload.subject
      ? payload.subject.toLowerCase().startsWith("re:")
        ? payload.subject
        : `Re: ${payload.subject}`
      : "Re: your message";

    try {
      await options.mailer.send({
        to: [payload.from],
        subject: replySubject,
        text: aiResult.text,
        html: textToHtml(aiResult.text),
        replyTo: BRAND.supportEmail,
      });
    } catch (sendError) {
      const message = sendError instanceof Error ? sendError.message : String(sendError);
      options.errorLogger?.record({
        source: "inbound-email",
        severity: "error",
        endpoint: "POST /v1/inbound/email",
        errorCode: "resend_send_failed",
        message,
        payload: { messageId, from: payload.from },
      });
      if (supabaseConfigured && inboundRowId) {
        await markFailed(
          options.supabaseUrl!,
          options.supabaseServiceRoleKey!,
          inboundRowId,
          message,
          fetchImpl,
        ).catch(() => undefined);
      }
      response.status(502).json({
        ok: false,
        error: { code: "reply_send_failed", message },
      });
      return;
    }

    // 7. Mark replied + analytics
    if (supabaseConfigured && inboundRowId) {
      await markReplied(
        options.supabaseUrl!,
        options.supabaseServiceRoleKey!,
        inboundRowId,
        { subject: replySubject, body: aiResult.text, model: aiResult.model },
        fetchImpl,
      ).catch(() => undefined);
    }

    options.analytics?.record({
      eventType: "email_replied",
      userEmail: payload.from,
      properties: {
        subject: replySubject,
        model: aiResult.model,
        messageId,
        inputTokens: aiResult.usage.inputTokens,
        outputTokens: aiResult.usage.outputTokens,
      },
    });

    response.status(200).json({
      ok: true,
      messageId,
      status: "replied",
      replied: true,
      model: aiResult.model,
      ...intakeFacts,
    });
  });

  return router;
}

function verifySharedSecret(request: Request, expected: string): boolean {
  const provided = request.header("x-inbound-secret");
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function synthesizeMessageId(payload: InboundEmailPayload, when: Date): string {
  return `synthetic-${when.getTime()}-${(payload.from ?? "unknown").replace(/[^a-z0-9@.]/gi, "")}`;
}

function autoReplySkipReason(payload: InboundEmailPayload): string | undefined {
  const from = (payload.from ?? "").toLowerCase();
  if (
    /(?:^|<)(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounce[sd]?|notifications?)@/.test(
      from,
    ) ||
    from.includes("mailer-daemon") ||
    from.includes("postmaster")
  ) {
    return "no_reply_sender";
  }
  const headers = lowercaseHeaders(payload.headers);
  const autoSubmitted = (headers["auto-submitted"] ?? "").toLowerCase();
  if (autoSubmitted && autoSubmitted !== "no") return "auto_submitted";
  const precedence = (headers["precedence"] ?? "").toLowerCase();
  if (precedence === "bulk" || precedence === "list" || precedence === "junk") {
    return "bulk_precedence";
  }
  if (
    headers["list-unsubscribe"] ||
    headers["list-id"] ||
    headers["x-auto-response-suppress"] ||
    headers["x-autoreply"] ||
    headers["x-autorespond"]
  ) {
    return "mailing_list_or_autoresponder";
  }
  return undefined;
}

function lowercaseHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") out[key.toLowerCase()] = value;
  }
  return out;
}

async function recentRepliedCount(
  supabaseUrl: string,
  serviceRoleKey: string,
  fromEmail: string,
  sinceIso: string,
  fetchImpl: typeof fetch,
): Promise<number> {
  const url = `${supabaseUrl.replace(/\/$/, "")}/rest/v1/inbound_emails?select=id&status=eq.replied&from_email=eq.${encodeURIComponent(fromEmail)}&ai_reply_sent_at=gte.${encodeURIComponent(sinceIso)}&limit=${REPLY_CAP_PER_SENDER_PER_HOUR + 1}`;
  const response = await fetchImpl(url, {
    method: "GET",
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
    },
    signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
  });
  if (!response.ok) return 0;
  const rows = (await response.json()) as unknown[];
  return Array.isArray(rows) ? rows.length : 0;
}

type ThreadTurn = { inbound: string; reply: string };

function buildThreadMessages(
  history: ThreadTurn[],
  currentContent: string,
): AnthropicMessage[] {
  // Guaranteed shape: alternating user/assistant turns, first turn user, last
  // turn the current inbound message (also user). The Messages API requires the
  // first message to be user and roles to alternate.
  const messages: AnthropicMessage[] = [];
  for (const turn of history) {
    messages.push({ role: "user", content: turn.inbound });
    messages.push({ role: "assistant", content: turn.reply });
  }
  messages.push({ role: "user", content: currentContent });
  return messages;
}

async function fetchThreadHistory(
  supabaseUrl: string,
  serviceRoleKey: string,
  fromEmail: string,
  normalizedSubject: string,
  fetchImpl: typeof fetch,
): Promise<ThreadTurn[]> {
  const url = `${supabaseUrl.replace(/\/$/, "")}/rest/v1/inbound_emails?select=subject,body_text,ai_reply_body,received_at&from_email=eq.${encodeURIComponent(fromEmail)}&status=eq.replied&order=received_at.desc&limit=${THREAD_LOOKBACK}`;
  const response = await fetchImpl(url, {
    method: "GET",
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
    },
    signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
  });
  if (!response.ok) return [];
  const rows = (await response.json()) as Array<{
    subject?: string | null;
    body_text?: string | null;
    ai_reply_body?: string | null;
  }>;
  if (!Array.isArray(rows)) return [];

  const turns: ThreadTurn[] = [];
  for (const row of rows) {
    // Same-subject rows only — keeps unrelated threads from the same sender out.
    if (normalizeSubject(row.subject) !== normalizedSubject) continue;
    const inbound = (row.body_text ?? "").trim();
    const reply = (row.ai_reply_body ?? "").trim();
    if (!inbound || !reply) continue;
    turns.push({ inbound: capHistory(inbound), reply: capHistory(reply) });
    if (turns.length >= MAX_THREAD_TURNS) break;
  }
  // Rows are newest-first; replay oldest-first so the model reads the thread in
  // chronological order.
  return turns.reverse();
}

function normalizeSubject(subject: string | null | undefined): string {
  return (subject ?? "")
    .replace(/^(?:\s*(?:re|fwd|fw)\s*:\s*)+/i, "")
    .trim()
    .toLowerCase();
}

function capHistory(text: string): string {
  return text.length > MAX_HISTORY_CHARS
    ? `${text.slice(0, MAX_HISTORY_CHARS)}\n…[truncated]`
    : text;
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function textToHtml(text: string): string {
  const escaped = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  const paragraphs = escaped
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/\n/g, "<br>")}</p>`)
    .join("\n");
  return `<div style="font-family:-apple-system,sans-serif;color:#1a1612;line-height:1.5">${paragraphs}</div>`;
}

function parseIntakeMetadata(payload: InboundEmailPayload, now: Date): IntakeMetadata | undefined {
  if (payload.receivedAt === undefined && payload.humanHandoff === undefined) {
    return { firstReceivedAt: null, handoffStatus: "unknown", handoffObservedAt: null };
  }
  if (!payload.humanHandoff || typeof payload.humanHandoff !== "object" || Array.isArray(payload.humanHandoff)) return;
  const handoff = payload.humanHandoff as Record<string, unknown>;
  if (handoff.status !== "delivered" && handoff.status !== "failed" && handoff.status !== "not_configured") return;
  const expectedError = handoff.status === "failed" ? "forward_failed"
    : handoff.status === "not_configured" ? "fallback_not_configured" : null;
  if (handoff.errorCode !== expectedError) return;
  const clock = (value: unknown): number => typeof value === "string"
    && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
  const first = clock(payload.receivedAt);
  const observed = clock(handoff.observedAt);
  if (!Number.isFinite(first) || !Number.isFinite(observed) || observed < first
    || observed > now.getTime() + 5 * 60_000) return;
  return { firstReceivedAt: new Date(Math.min(first, now.getTime())).toISOString(),
    handoffStatus: handoff.status,
    handoffObservedAt: new Date(Math.min(observed, now.getTime())).toISOString() };
}

function parseRawCapture(value: unknown, metadata: IntakeMetadata, now: Date): RawCapture | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || !metadata.firstReceivedAt) return;
  const capture = value as Record<string, unknown>;
  const fields = ["rawKey", "rawSha256", "contentSha256", "rawBytes", "capturedAt", "expiresAt", "textTruncated", "htmlTruncated"];
  if (Object.keys(capture).length !== fields.length || !fields.every(field => Object.hasOwn(capture, field))) return;
  if (typeof capture.rawKey !== "string"
    || !/^inbound\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.eml$/.test(capture.rawKey)
    || typeof capture.rawSha256 !== "string" || !/^[a-f0-9]{64}$/.test(capture.rawSha256)
    || typeof capture.contentSha256 !== "string" || !/^[a-f0-9]{64}$/.test(capture.contentSha256)
    || typeof capture.rawBytes !== "number" || !Number.isSafeInteger(capture.rawBytes)
    || capture.rawBytes < 1 || capture.rawBytes > 25 * 1024 * 1024
    || typeof capture.textTruncated !== "boolean" || typeof capture.htmlTruncated !== "boolean") return;
  const timestamp = (value: unknown): number => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return NaN;
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 19) !== value.slice(0, 19)) return NaN;
    return parsed;
  };
  const captured = timestamp(capture.capturedAt);
  const expires = timestamp(capture.expiresAt);
  if (!Number.isFinite(captured) || !Number.isFinite(expires)
    || captured < Date.parse(metadata.firstReceivedAt) || captured > now.getTime() + 5 * 60_000
    || expires <= now.getTime() || expires - captured !== 3 * 24 * 60 * 60_000) return;
  return capture as RawCapture;
}

async function recordInboundIntake(
  supabaseUrl: string, serviceRoleKey: string, messageId: string,
  payload: InboundEmailPayload, metadata: IntakeMetadata, claimReply: boolean,
  fetchImpl: typeof fetch,
  capture?: RawCapture,
): Promise<IntakeReceipt> {
  const response = await fetchImpl(`${supabaseUrl.replace(/\/$/, "")}/rest/v1/rpc/record_inbound_email_intake`, {
    method: "POST",
    headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
    body: JSON.stringify({ p_message_id: messageId,
      p_payload: { from: payload.from, fromName: payload.fromName, to: payload.to,
        subject: payload.subject, text: payload.text, html: payload.html, headers: payload.headers,
        ...(capture ? { capture } : {}) },
      p_first_received_at: metadata.firstReceivedAt, p_handoff_status: metadata.handoffStatus,
      p_handoff_observed_at: metadata.handoffObservedAt, p_claim_reply: claimReply }),
  });
  if (!response.ok) throw new Error("Durable inbound intake failed");
  const rows = await response.json() as IntakeReceipt[];
  const row = rows[0];
  if (!row || typeof row.inbound_id !== "string" || !row.inbound_id
    || typeof row.reply_claimed !== "boolean" || typeof row.reply_status !== "string"
    || !["unknown", "delivered", "failed", "not_configured"].includes(row.human_handoff_status)
    || typeof row.human_review_required !== "boolean") throw new Error("Durable inbound intake receipt unavailable");
  if (capture && row.capture_content_sha256 !== capture.contentSha256) {
    throw new Error("Durable raw-capture receipt unavailable");
  }
  return row;
}

async function markReplied(
  supabaseUrl: string,
  serviceRoleKey: string,
  id: string,
  reply: { subject: string; body: string; model: string },
  fetchImpl: typeof fetch,
): Promise<void> {
  const url = `${supabaseUrl.replace(/\/$/, "")}/rest/v1/inbound_emails?id=eq.${encodeURIComponent(id)}`;
  await fetchImpl(url, {
    method: "PATCH",
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
    body: JSON.stringify({
      status: "replied",
      ai_reply_sent_at: new Date().toISOString(),
      ai_reply_subject: reply.subject,
      ai_reply_body: reply.body,
      ai_model: reply.model,
    }),
  });
}

async function markFailed(
  supabaseUrl: string,
  serviceRoleKey: string,
  id: string,
  errorMessage: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  const url = `${supabaseUrl.replace(/\/$/, "")}/rest/v1/inbound_emails?id=eq.${encodeURIComponent(id)}`;
  await fetchImpl(url, {
    method: "PATCH",
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
    body: JSON.stringify({
      status: "failed",
      ai_error: errorMessage.slice(0, 2000),
    }),
  });
}
