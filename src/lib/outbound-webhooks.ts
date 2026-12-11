// Outbound signed webhooks.
//
// API-key-scoped subscriptions that receive POST callbacks when publish jobs
// move to a terminal state. Signature scheme is Stripe-style:
//
//   socialfanout-signature: t=<unix>,v1=<hex>
//   (also emitted as the legacy postfizz-signature header during the rebrand)
//
// where the signed payload is `${t}.${jsonBody}` HMAC-SHA256'd with the
// subscription's secret. The secret is returned once at registration and
// stored server-side so we can sign deliveries.

import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  isSafePublicUrl,
  fetchSafePublicUrl,
  BlockedUrlError,
} from "./ssrf.js";

export const OUTBOUND_WEBHOOK_EVENTS = [
  "publish.accepted",
  "publish.succeeded",
  "publish.failed",
  "publish.action_required",
  "publish.scheduled",
  // Engagement inbox (slice 1: Meta comments). Fired once per newly-ingested,
  // deduped engagement_events row — never for a duplicate delivery.
  "comment.received",
  "message.received",
] as const;
export type OutboundWebhookEvent = (typeof OUTBOUND_WEBHOOK_EVENTS)[number];

export type OutboundWebhook = {
  id: string;
  apiKeyId: string;
  url: string;
  events: OutboundWebhookEvent[];
  secret: string;
  secretPreview: string;
  active: boolean;
  createdAt: string;
};

export type PublicOutboundWebhook = Omit<OutboundWebhook, "secret">;

export type OutboundWebhookStore = {
  create(input: {
    apiKeyId: string;
    url: string;
    events: OutboundWebhookEvent[];
  }): Promise<OutboundWebhook>;
  list(apiKeyId: string): Promise<OutboundWebhook[]>;
  listByEvent(event: OutboundWebhookEvent): Promise<OutboundWebhook[]>;
  delete(id: string, apiKeyId: string): Promise<boolean>;
};

export function createMemoryOutboundWebhookStore(): OutboundWebhookStore {
  const rows: OutboundWebhook[] = [];

  return {
    async create({ apiKeyId, url, events }) {
      const secret = `whsec_${randomBytes(24).toString("hex")}`;
      const record: OutboundWebhook = {
        id: `wh_${randomUUID()}`,
        apiKeyId,
        url,
        events: dedupeEvents(events),
        secret,
        secretPreview: `${secret.slice(0, 10)}…`,
        active: true,
        createdAt: new Date().toISOString(),
      };
      rows.push(record);
      return { ...record };
    },
    async list(apiKeyId) {
      return rows
        .filter((r) => r.apiKeyId === apiKeyId)
        .map((r) => ({ ...r }));
    },
    async listByEvent(event) {
      return rows
        .filter((r) => r.active && r.events.includes(event))
        .map((r) => ({ ...r }));
    },
    async delete(id, apiKeyId) {
      const i = rows.findIndex((r) => r.id === id && r.apiKeyId === apiKeyId);
      if (i === -1) return false;
      rows.splice(i, 1);
      return true;
    },
  };
}

export function publicWebhook(w: OutboundWebhook): PublicOutboundWebhook {
  const { secret: _omit, ...rest } = w;
  return rest;
}

export function dedupeEvents(events: OutboundWebhookEvent[]): OutboundWebhookEvent[] {
  return Array.from(new Set(events));
}

export function isOutboundWebhookEvent(value: unknown): value is OutboundWebhookEvent {
  return (
    typeof value === "string" &&
    (OUTBOUND_WEBHOOK_EVENTS as readonly string[]).includes(value)
  );
}

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

export const OUTBOUND_SIGNATURE_HEADER = "socialfanout-signature";
// Emitted alongside the canonical header during the rebrand so consumers still
// verifying `postfizz-signature` keep working. Remove after the deprecation window.
export const OUTBOUND_SIGNATURE_HEADER_LEGACY = "postfizz-signature";

export type SignedDelivery = {
  body: string;
  headers: Record<string, string>;
};

export function buildSignedDelivery(
  payload: unknown,
  secret: string,
  now: Date = new Date(),
): SignedDelivery {
  const ts = Math.floor(now.getTime() / 1000).toString();
  const body = JSON.stringify(payload);
  const signed = `${ts}.${body}`;
  const v1 = createHmac("sha256", secret).update(signed, "utf8").digest("hex");
  return {
    body,
    headers: {
      "content-type": "application/json",
      [OUTBOUND_SIGNATURE_HEADER]: `t=${ts},v1=${v1}`,
      [OUTBOUND_SIGNATURE_HEADER_LEGACY]: `t=${ts},v1=${v1}`,
      "user-agent": "socialfanout-webhooks/1.0",
    },
  };
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export type DispatchResult = {
  ok: boolean;
  status?: number;
  error?: string;
  attempts: number;
};

export type DispatchOptions = {
  fetchImpl?: typeof fetch;
  maxAttempts?: number;
  backoffMs?: (attempt: number) => number;
  timeoutMs?: number;
};

export async function deliverWebhook(
  webhook: OutboundWebhook,
  event: OutboundWebhookEvent,
  payload: Record<string, unknown>,
  options: DispatchOptions = {},
): Promise<DispatchResult> {
  const maxAttempts = options.maxAttempts ?? 3;
  const backoff = options.backoffMs ?? ((n) => Math.min(30_000, 500 * 2 ** n));
  const timeoutMs = options.timeoutMs ?? 10_000;

  // Defense in depth against SSRF: never deliver to a private/internal host,
  // even if a stored row predates the registration-time guard.
  if (!isSafePublicUrl(webhook.url, { protocols: ["https:"] })) {
    return { ok: false, error: "blocked_internal_url", attempts: 0 };
  }

  const envelope = {
    id: `evt_${randomUUID()}`,
    type: event,
    createdAt: new Date().toISOString(),
    data: payload,
  };

  let lastError: string | undefined;
  let lastStatus: number | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const signed = buildSignedDelivery(envelope, webhook.secret);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchSafePublicUrl(webhook.url, {
        fetchImpl: options.fetchImpl,
        maxBytes: 64 * 1024,
        maxRedirects: 0,
        deadlineMs: timeoutMs,
        method: "POST",
        headers: signed.headers,
        body: signed.body,
        signal: controller.signal,
      });
      lastStatus = res.status;
      await res.body?.cancel();
      if (res.status >= 200 && res.status < 300) {
        return { ok: true, status: res.status, attempts: attempt + 1 };
      }
      // 4xx (except 408/429) is not retried
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        return {
          ok: false,
          status: res.status,
          error: `non-retriable status ${res.status}`,
          attempts: attempt + 1,
        };
      }
      lastError = `status ${res.status}`;
    } catch (error) {
      if (error instanceof BlockedUrlError)
        return {
          ok: false,
          error: "blocked_remote_destination",
          attempts: attempt + 1,
        };
      lastError = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(timer);
    }
    if (attempt < maxAttempts - 1) {
      await sleep(backoff(attempt));
    }
  }

  return {
    ok: false,
    status: lastStatus,
    error: lastError ?? "delivery failed",
    attempts: maxAttempts,
  };
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Emitter — fan-out helper used by publish routes / scheduled worker.
// ---------------------------------------------------------------------------

export type WebhookEmitter = (
  apiKeyId: string | undefined,
  event: OutboundWebhookEvent,
  payload: Record<string, unknown>,
) => void;

export function createWebhookEmitter(
  store: OutboundWebhookStore | undefined,
  dispatch: typeof deliverWebhook = deliverWebhook,
  options: DispatchOptions = {},
): WebhookEmitter {
  if (!store) {
    return () => undefined;
  }
  return (apiKeyId, event, payload) => {
    if (!apiKeyId) return;
    void (async () => {
      try {
        const subs = await store.listByEvent(event);
        const targets = subs.filter((s) => s.apiKeyId === apiKeyId);
        if (targets.length === 0) return;
        await Promise.all(
          targets.map(async (sub) => {
            try {
              const result = await dispatch(sub, event, payload, options);
              if (!result.ok) {
                console.warn(
                  JSON.stringify({
                    event: "outbound_webhook_failed",
                    webhookId: sub.id,
                    type: event,
                    attempts: result.attempts,
                    status: result.status,
                  }),
                );
              }
            } catch {
              console.warn(
                JSON.stringify({
                  event: "outbound_webhook_dispatch_threw",
                  webhookId: sub.id,
                  type: event,
                }),
              );
            }
          }),
        );
      } catch {
        console.warn(
          JSON.stringify({ event: "outbound_webhook_fanout_failed", type: event }),
        );
      }
    })();
  };
}
