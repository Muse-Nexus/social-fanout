import { Router, type Request } from "express";
import { verifyMetaWebhookSignature } from "../providers/meta.js";
import type {
  EngagementEventType,
  EngagementStore,
  EngagementTargetResolver,
  InstagramMessagesTargetResolver,
} from "../lib/engagement-store.js";
import type { WebhookEmitter } from "../lib/outbound-webhooks.js";
import { fetchInstagramMessageSenderProfile } from "../providers/instagram-messages.js";

type RawBodyRequest = Request & { rawBody?: Buffer };

export type SocialWebhookRouterOptions = {
  metaAppSecret?: string;
  metaVerifyToken?: string;
  /** Separate Instagram Comments app secret; never falls back to publishing. */
  instagramCommentsAppSecret?: string;
  /** Dedicated verification token configured in the Comments app dashboard. */
  instagramCommentsVerifyToken?: string;
  /** Separate Instagram Messages app secret; never falls back to another app. */
  instagramMessagesAppSecret?: string;
  /** Dedicated verification token configured in the Messages app dashboard. */
  instagramMessagesVerifyToken?: string;
  /** Dedicated Facebook Comments app secret; never falls back to publishing. */
  facebookCommentsAppSecret?: string;
  facebookCommentsVerifyToken?: string;
  /** Dedicated Facebook Messenger app secret; never falls back to publishing. */
  facebookMessagesAppSecret?: string;
  facebookMessagesVerifyToken?: string;
  now?: () => Date;
  /** Engagement inbox (slice 1). Omit to keep this route ACK-only. */
  engagementStore?: EngagementStore;
  /** Maps a Meta Page/IG-account id to the connection + API key that own it. */
  resolveEngagementTarget?: EngagementTargetResolver;
  /** Maps an Instagram professional account id to its comments connection. */
  resolveInstagramEngagementTarget?: EngagementTargetResolver;
  /** Maps an Instagram professional account id to its Messages connection. */
  resolveInstagramMessagesTarget?: InstagramMessagesTargetResolver;
  /** Provider client/version for sender-handle resolution after ownership. */
  instagramMessagesFetchImpl?: typeof fetch;
  instagramMessagesApiVersion?: string;
  instagramMessagesProfileTimeoutMs?: number;
  resolveFacebookCommentsTarget?: EngagementTargetResolver;
  resolveFacebookMessagesTarget?: EngagementTargetResolver;
  emitWebhook?: WebhookEmitter;
};

const SUPPORTED_PROVIDERS = [
  "meta",
  "instagram",
  "instagram_comments",
  "instagram_messages",
  "threads",
  "twitter",
  "linkedin",
  "tiktok",
  "pinterest",
  "youtube",
] as const;

export function createSocialWebhookRouter(
  options: SocialWebhookRouterOptions = {},
): Router {
  const router = Router();

  registerFacebookEngagementWebhook({
    router,
    lane: "comments",
    path: "/v1/webhooks/facebook-comments",
    provider: "facebook_comments",
    appSecret: options.facebookCommentsAppSecret,
    verifyToken: options.facebookCommentsVerifyToken,
    targetResolver: options.resolveFacebookCommentsTarget,
    options,
  });
  registerFacebookEngagementWebhook({
    router,
    lane: "messages",
    path: "/v1/webhooks/facebook-messages",
    provider: "facebook_messages",
    appSecret: options.facebookMessagesAppSecret,
    verifyToken: options.facebookMessagesVerifyToken,
    targetResolver: options.resolveFacebookMessagesTarget,
    options,
  });

  router.get("/v1/webhooks/instagram-comments", (request, response) => {
    const hubMode = firstString(request.query["hub.mode"]);
    const hubChallenge = firstString(request.query["hub.challenge"]);
    const hubVerifyToken = firstString(request.query["hub.verify_token"]);

    if (hubMode === "subscribe" && hubChallenge) {
      if (!options.instagramCommentsVerifyToken) {
        response.status(503).json({
          ok: false,
          error: {
            code: "instagram_webhook_not_configured",
            message: "Instagram webhook verification is not configured",
          },
        });
        return;
      }
      if (hubVerifyToken !== options.instagramCommentsVerifyToken) {
        response.status(403).json({
          ok: false,
          error: {
            code: "invalid_webhook_verify_token",
            message: "Instagram webhook verify token did not match",
          },
        });
        return;
      }
      response.type("text/plain").send(hubChallenge);
      return;
    }

    response.json({
      ok: true,
      webhook: "instagram-comments",
      provider: "instagram_comments",
      subscribedFields: ["comments"],
      configured: {
        signatureVerification: Boolean(options.instagramCommentsAppSecret),
        verifyToken: Boolean(options.instagramCommentsVerifyToken),
        engagementStorage: Boolean(options.engagementStore),
        accountResolver: Boolean(options.resolveInstagramEngagementTarget),
      },
    });
  });

  router.post(
    "/v1/webhooks/instagram-comments",
    async (request: RawBodyRequest, response) => {
      if (!options.instagramCommentsAppSecret) {
        response.status(503).json({
          ok: false,
          error: {
            code: "instagram_webhook_not_configured",
            message:
              "Instagram webhook signature verification is not configured",
          },
        });
        return;
      }
      if (!request.rawBody) {
        response.status(503).json({
          ok: false,
          error: {
            code: "instagram_comments_raw_body_unavailable",
            message:
              "Instagram Comments raw request bytes are unavailable for signature verification",
          },
        });
        return;
      }
      const rawPayload = request.rawBody;
      const signature = firstHeader(request, "x-hub-signature-256");
      if (
        !verifyMetaWebhookSignature(
          rawPayload,
          signature,
          options.instagramCommentsAppSecret,
        )
      ) {
        response.status(401).json({
          ok: false,
          error: {
            code: "invalid_webhook_signature",
            message: "Instagram webhook signature did not match",
          },
        });
        return;
      }

      if (
        !options.engagementStore ||
        !options.resolveInstagramEngagementTarget
      ) {
        response.status(503).json({
          ok: false,
          error: {
            code: "instagram_comments_runtime_not_ready",
            message:
              "Instagram comments storage and account resolution are not ready",
          },
        });
        return;
      }

      try {
        await ingestInstagramCommentEvents(request.body, options);
      } catch (error) {
        console.warn(
          "[instagram-webhooks] comment ingest failed",
          error instanceof Error ? error.message : error,
        );
        // Do not acknowledge a valid matched comment that we failed to
        // persist. The 5xx asks Meta to retry; provider/external-id dedup makes
        // a later successful delivery idempotent.
        response.status(503).json({
          ok: false,
          error: {
            code: "instagram_comment_ingest_failed",
            message: "Instagram comment could not be persisted; retry later",
          },
        });
        return;
      }

      response.json({
        ok: true,
        received: true,
        provider: "instagram_comments",
        eventType: eventType(request.body),
        receivedAt: (options.now?.() ?? new Date()).toISOString(),
      });
    },
  );

  router.get("/v1/webhooks/instagram-messages", (request, response) => {
    const hubMode = firstString(request.query["hub.mode"]);
    const hubChallenge = firstString(request.query["hub.challenge"]);
    const hubVerifyToken = firstString(request.query["hub.verify_token"]);

    if (hubMode === "subscribe" && hubChallenge) {
      if (!options.instagramMessagesVerifyToken) {
        response.status(503).json({
          ok: false,
          error: {
            code: "instagram_messages_webhook_not_configured",
            message:
              "Instagram Messages webhook verification is not configured",
          },
        });
        return;
      }
      if (hubVerifyToken !== options.instagramMessagesVerifyToken) {
        response.status(403).json({
          ok: false,
          error: {
            code: "invalid_webhook_verify_token",
            message: "Instagram Messages webhook verify token did not match",
          },
        });
        return;
      }
      response.type("text/plain").send(hubChallenge);
      return;
    }

    response.json({
      ok: true,
      webhook: "instagram-messages",
      provider: "instagram_messages",
      subscribedFields: ["messages"],
      outboundRepliesEnabled: true,
      configured: {
        signatureVerification: Boolean(options.instagramMessagesAppSecret),
        verifyToken: Boolean(options.instagramMessagesVerifyToken),
        engagementStorage: Boolean(options.engagementStore),
        accountResolver: Boolean(options.resolveInstagramMessagesTarget),
      },
    });
  });

  router.post(
    "/v1/webhooks/instagram-messages",
    async (request: RawBodyRequest, response) => {
      if (!options.instagramMessagesAppSecret) {
        response.status(503).json({
          ok: false,
          error: {
            code: "instagram_messages_webhook_not_configured",
            message:
              "Instagram Messages webhook signature verification is not configured",
          },
        });
        return;
      }
      if (!request.rawBody) {
        response.status(503).json({
          ok: false,
          error: {
            code: "instagram_messages_raw_body_unavailable",
            message:
              "Instagram Messages raw request bytes are unavailable for signature verification",
          },
        });
        return;
      }
      const rawPayload = request.rawBody;
      const signature = firstHeader(request, "x-hub-signature-256");
      if (
        !verifyMetaWebhookSignature(
          rawPayload,
          signature,
          options.instagramMessagesAppSecret,
        )
      ) {
        response.status(401).json({
          ok: false,
          error: {
            code: "invalid_webhook_signature",
            message: "Instagram Messages webhook signature did not match",
          },
        });
        return;
      }
      if (!options.engagementStore || !options.resolveInstagramMessagesTarget) {
        response.status(503).json({
          ok: false,
          error: {
            code: "instagram_messages_runtime_not_ready",
            message:
              "Instagram Messages storage and account resolution are not ready",
          },
        });
        return;
      }

      try {
        await ingestInstagramMessageEvents(request.body, options);
      } catch (error) {
        console.warn(
          "[instagram-webhooks] message ingest failed",
          error instanceof Error ? error.message : error,
        );
        response.status(503).json({
          ok: false,
          error: {
            code: "instagram_message_ingest_failed",
            message: "Instagram message could not be persisted; retry later",
          },
        });
        return;
      }

      response.json({
        ok: true,
        received: true,
        provider: "instagram_messages",
        eventType: "message",
        receivedAt: (options.now?.() ?? new Date()).toISOString(),
      });
    },
  );

  router.get("/v1/webhooks/social", (request, response) => {
    const provider = inferProvider(request);
    const hubMode = firstString(request.query["hub.mode"]);
    const hubChallenge = firstString(request.query["hub.challenge"]);
    const hubVerifyToken = firstString(request.query["hub.verify_token"]);
    const isMetaVerification =
      provider === "meta" ||
      (provider === "unknown" &&
        hubMode === "subscribe" &&
        hubVerifyToken !== undefined);

    if (hubMode === "subscribe" && hubChallenge) {
      if (isMetaVerification && !options.metaVerifyToken) {
        response.status(503).json({
          ok: false,
          error: {
            code: "meta_webhook_not_configured",
            message: "Meta webhook verification is not configured",
          },
        });
        return;
      }
      if (isMetaVerification && hubVerifyToken !== options.metaVerifyToken) {
        response.status(403).json({
          ok: false,
          error: {
            code: "invalid_webhook_verify_token",
            message: "Webhook verify token did not match",
          },
        });
        return;
      }

      response.type("text/plain").send(hubChallenge);
      return;
    }

    const challenge = firstString(
      request.query.challenge ??
        request.query.crc_token ??
        request.query["hub.challenge"],
    );
    if (challenge) {
      response.json({ ok: true, provider, challenge });
      return;
    }

    response.json({
      ok: true,
      webhook: "social",
      provider,
      supportedProviders: SUPPORTED_PROVIDERS,
      configured: {
        metaSignatureVerification: Boolean(options.metaAppSecret),
        metaVerifyToken: Boolean(options.metaVerifyToken),
      },
    });
  });

  router.post(
    "/v1/webhooks/social",
    async (request: RawBodyRequest, response) => {
      const provider = inferProvider(request);
      const rawPayload =
        request.rawBody?.toString("utf8") ?? JSON.stringify(request.body ?? {});

      if (provider === "meta") {
        if (!options.metaAppSecret) {
          response.status(503).json({
            ok: false,
            error: {
              code: "meta_webhook_not_configured",
              message: "Meta webhook signature verification is not configured",
            },
          });
          return;
        }
        const signature = firstHeader(request, "x-hub-signature-256");
        if (
          !verifyMetaWebhookSignature(
            rawPayload,
            signature,
            options.metaAppSecret,
          )
        ) {
          response.status(401).json({
            ok: false,
            error: {
              code: "invalid_webhook_signature",
              message: "Meta webhook signature did not match",
            },
          });
          return;
        }
      }

      // Engagement inbox (slice 1): parse + persist Meta comment/message events.
      // This must NEVER cause the ACK below to fail or change shape — a parse or
      // store error here means the event doesn't reach anyone's inbox this
      // delivery, not that Meta gets a 5xx and starts retrying/backing off the
      // whole subscription.
      if (provider === "meta") {
        try {
          await ingestMetaEngagementEvents(request.body, options);
        } catch (error) {
          console.warn(
            "[social-webhooks] engagement ingest failed",
            error instanceof Error ? error.message : error,
          );
        }
      }

      response.json({
        ok: true,
        received: true,
        provider,
        eventId: eventId(request.body),
        eventType: eventType(request.body),
        receivedAt: (options.now?.() ?? new Date()).toISOString(),
      });
    },
  );

  return router;
}

type ParsedMetaEngagementEvent = {
  platform: "facebook" | "instagram";
  eventType: EngagementEventType;
  externalId: string;
  parentExternalId?: string;
  /** The FB Page id or IG Business Account id the event's entry belongs to. */
  pageId: string;
  authorId?: string;
  authorName?: string;
  text?: string;
  providerOccurredAt?: string;
  /** Instagram marks comments authored by the connected account itself. */
  isSelf?: boolean;
  raw: Record<string, unknown>;
};

async function ingestMetaEngagementEvents(
  body: unknown,
  options: SocialWebhookRouterOptions,
): Promise<void> {
  // The shared Meta route remains ACK-only when inbox storage is not wired.
  // Its Facebook Page path must never depend on the standalone Instagram
  // resolver, which belongs exclusively to /v1/webhooks/instagram-comments.
  if (!options.engagementStore || !options.resolveEngagementTarget) return;
  const parsed = parseMetaEngagementEvents(body);

  for (const event of parsed) {
    try {
      if (event.isSelf) continue;
      if (event.platform === "instagram") {
        // Instagram is deliberately split from Facebook. Comments are owned
        // by the dedicated Instagram Login webhook today; message-shaped
        // events are reserved for the future standalone Instagram DM lane.
        continue;
      }
      for (const target of await options.resolveEngagementTarget(event.pageId)) {
        const ingested = await options.engagementStore.ingest({
          connectionId: target.connectionId,
          apiKeyFingerprint: target.apiKeyFingerprint,
          provider: "meta",
          platform: event.platform,
          eventType: event.eventType,
          externalId: event.externalId,
          parentExternalId: event.parentExternalId,
          pageId: target.pageId,
          authorId: event.authorId,
          authorName: event.authorName,
          text: event.text,
          raw: event.raw,
        });
        // undefined = duplicate delivery (already ingested) — never re-emit.
        if (ingested) {
          options.emitWebhook?.(
            target.apiKeyFingerprint,
            ingested.eventType === "message"
              ? "message.received"
              : "comment.received",
            {
              id: ingested.id,
              provider: ingested.provider,
              platform: ingested.platform,
              eventType: ingested.eventType,
              externalId: ingested.externalId,
              parentExternalId: ingested.parentExternalId,
              authorName: ingested.authorName,
              text: ingested.text,
              receivedAt: ingested.receivedAt,
            },
          );
        }
      }
    } catch (error) {
      // One malformed/failed event must never sink the rest of the batch.
      console.warn(
        "[social-webhooks] engagement event ingest failed",
        error instanceof Error ? error.message : error,
      );
    }
  }
}

async function ingestInstagramCommentEvents(
  body: unknown,
  options: SocialWebhookRouterOptions,
): Promise<void> {
  if (!options.engagementStore || !options.resolveInstagramEngagementTarget) {
    throw new Error("Instagram comments runtime is not ready");
  }
  const parsed = parseMetaEngagementEvents(body).filter(
    (event) =>
      event.platform === "instagram" &&
      event.eventType === "comment" &&
      event.isSelf !== true,
  );

  for (const event of parsed) {
    // Do not retain unmatched provider content. Authorized comments
    // connections are resolvable by professional account id; an unmatched
    // event has no API-key owner and therefore no safe inbox destination.
    // Every key with an active connection for the account gets its own copy.
    for (const target of await options.resolveInstagramEngagementTarget(event.pageId)) {
      const ingested = await options.engagementStore.ingest({
        connectionId: target.connectionId,
        apiKeyFingerprint: target.apiKeyFingerprint,
        provider: "instagram_comments",
        platform: "instagram",
        eventType: "comment",
        externalId: event.externalId,
        parentExternalId: event.parentExternalId,
        pageId: target.pageId,
        authorId: event.authorId,
        authorName: event.authorName,
        text: event.text,
        // The normalized fields above are sufficient to render and reply.
        // Never retain the full signed webhook payload for this lane.
        raw: {},
      });
      if (ingested) {
        if (!ingested.apiKeyFingerprint) throw new Error("Instagram inbox event owner unavailable");
        options.emitWebhook?.(ingested.apiKeyFingerprint, "comment.received", {
          id: ingested.id,
          provider: "instagram_comments",
          platform: "instagram",
          eventType: "comment",
          externalId: ingested.externalId,
          parentExternalId: ingested.parentExternalId,
          authorName: ingested.authorName,
          text: ingested.text,
          receivedAt: ingested.receivedAt,
        });
      }
    }
  }
}

type ParsedInstagramMessageEvent = {
  externalId: string;
  pageId: string;
  senderId: string;
  text?: string;
  providerOccurredAt?: string;
};

async function ingestInstagramMessageEvents(
  body: unknown,
  options: SocialWebhookRouterOptions,
): Promise<void> {
  if (!options.engagementStore || !options.resolveInstagramMessagesTarget) {
    throw new Error("Instagram Messages runtime is not ready");
  }
  for (const event of parseInstagramMessageEvents(body)) {
    // Every key with an active connection for the account gets its own copy.
    const targets = await options.resolveInstagramMessagesTarget(event.pageId);
    if (targets.length === 0) continue;
    // One sender lookup serves every copy; any key's Messages token can read it.
    const profile = await fetchInstagramMessageSenderProfile({
      accessToken: targets[0]!.instagramMessagesAccessToken,
      senderId: event.senderId,
      apiVersion: options.instagramMessagesApiVersion,
      fetchImpl: options.instagramMessagesFetchImpl,
      timeoutMs: options.instagramMessagesProfileTimeoutMs,
    });
    if (profile.status === "unavailable") {
      // Deliberately omit ids, URLs, tokens, and provider response bodies.
      console.warn(
        "[instagram-webhooks] sender profile unavailable; using provider sender id",
        profile.reason,
      );
    }
    for (const target of targets) {
      const ingested = await options.engagementStore.ingest({
        connectionId: target.connectionId,
        apiKeyFingerprint: target.apiKeyFingerprint,
        provider: "instagram_messages",
        platform: "instagram",
        eventType: "message",
        externalId: event.externalId,
        pageId: target.pageId,
        authorId: event.senderId,
        ...(profile.status === "resolved"
          ? { authorName: profile.authorName }
          : {}),
        text: event.text,
        ...(event.providerOccurredAt
          ? { providerOccurredAt: event.providerOccurredAt }
          : {}),
        // Store only normalized fields. Signed webhook payloads can contain media
        // URLs and referral metadata that the text-reply slice does not need.
        raw: {},
      });
      if (ingested) {
        if (!ingested.apiKeyFingerprint) throw new Error("Instagram inbox event owner unavailable");
        options.emitWebhook?.(ingested.apiKeyFingerprint, "message.received", {
          id: ingested.id,
          provider: "instagram_messages",
          platform: "instagram",
          eventType: "message",
          externalId: ingested.externalId,
          authorName: ingested.authorName,
          text: ingested.text,
          providerOccurredAt: ingested.providerOccurredAt,
          receivedAt: ingested.receivedAt,
        });
      }
    }
  }
}

/**
 * Normalize only user-initiated inbound messages. App echoes, self/test events,
 * deletes, unsupported payloads, and outbound-direction items are ignored.
 */
export function parseInstagramMessageEvents(
  body: unknown,
): ParsedInstagramMessageEvent[] {
  if (Array.isArray(body)) {
    const seen = new Set<string>();
    return body.flatMap(parseInstagramMessageEvents).filter((event) => {
      if (seen.has(event.externalId)) return false;
      seen.add(event.externalId);
      return true;
    });
  }
  const record = isRecord(body) ? body : undefined;
  if (firstString(record?.object)?.toLowerCase() !== "instagram") return [];
  const entries = Array.isArray(record?.entry) ? record.entry : [];
  const events: ParsedInstagramMessageEvent[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const pageId = firstString(entry.id);
    if (!pageId) continue;
    const messaging = Array.isArray(entry.messaging) ? entry.messaging : [];
    for (const item of messaging) {
      if (!isRecord(item)) continue;
      const message = isRecord(item.message) ? item.message : undefined;
      const sender = isRecord(item.sender) ? item.sender : undefined;
      const recipient = isRecord(item.recipient) ? item.recipient : undefined;
      const externalId = message ? firstString(message.mid) : undefined;
      const senderId = sender ? firstString(sender.id) : undefined;
      const recipientId = recipient ? firstString(recipient.id) : undefined;
      if (!message || !externalId || !senderId || recipientId !== pageId)
        continue;
      if (
        senderId === pageId ||
        message.is_echo === true ||
        message.is_self === true ||
        item.is_self === true ||
        message.is_deleted === true ||
        message.is_unsupported === true
      ) {
        continue;
      }
      if (seen.has(externalId)) continue;
      seen.add(externalId);
      const providerOccurredAt = providerTimestampIso(item.timestamp);
      events.push({
        externalId,
        pageId,
        senderId,
        text: firstString(message.text),
        ...(providerOccurredAt ? { providerOccurredAt } : {}),
      });
    }
  }
  return events;
}

/**
 * Parse Meta's webhook payload shapes into engagement candidates:
 *  - object=page, entry[].changes[] field="feed" item="comment" → Facebook
 *    Page comment (ignores edits/removes — only verb="add" creates an event).
 *  - object=instagram, entry[].changes[] field="comments" or the official
 *    entry[].field/value variant → Instagram comment.
 *  - entry[].messaging[] (either object) → a message (stored; replying to
 *    messages is out of scope for this slice).
 * Unrecognized fields (mentions, story_insights, ratings, …) are ignored —
 * intentionally minimal for slice 1.
 */
export function parseMetaEngagementEvents(
  body: unknown,
): ParsedMetaEngagementEvent[] {
  if (Array.isArray(body)) {
    const seen = new Set<string>();
    return body.flatMap(parseMetaEngagementEvents).filter((event) => {
      const key = `${event.platform}:${event.eventType}:${event.externalId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  const record = isRecord(body) ? body : undefined;
  const object = firstString(record?.object)?.toLowerCase();
  const platform: "facebook" | "instagram" | undefined =
    object === "page"
      ? "facebook"
      : object === "instagram"
        ? "instagram"
        : undefined;
  if (!platform || !record) return [];

  const entries = Array.isArray(record.entry) ? record.entry : [];
  const events: ParsedMetaEngagementEvent[] = [];
  const seen = new Set<string>();

  const append = (event: ParsedMetaEngagementEvent): void => {
    const key = `${event.platform}:${event.eventType}:${event.externalId}`;
    if (seen.has(key)) return;
    seen.add(key);
    events.push(event);
  };

  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const pageId = firstString(entry.id);
    if (!pageId) continue;

    const changes = Array.isArray(entry.changes) ? [...entry.changes] : [];
    if (
      platform === "instagram" &&
      firstString(entry.field) === "comments" &&
      isRecord(entry.value)
    ) {
      changes.push({ field: entry.field, value: entry.value });
    }
    for (const change of changes) {
      if (!isRecord(change)) continue;
      const value = isRecord(change.value) ? change.value : undefined;
      if (!value) continue;
      const field = firstString(change.field);

      if (platform === "facebook" && field === "feed") {
        const item = firstString(value.item);
        const verb = firstString(value.verb) ?? "add";
        if (item !== "comment" || verb !== "add") continue;
        const externalId = firstString(value.comment_id);
        if (!externalId) continue;
        const from = isRecord(value.from) ? value.from : undefined;
        append({
          platform: "facebook",
          eventType: "comment",
          externalId,
          parentExternalId:
            firstString(value.post_id) ?? firstString(value.parent_id),
          pageId,
          authorId: from ? firstString(from.id) : undefined,
          authorName: from ? firstString(from.name) : undefined,
          text: firstString(value.message),
          raw: change,
        });
      } else if (platform === "instagram" && field === "comments") {
        const externalId =
          firstString(value.id) ?? firstString(value.comment_id);
        if (!externalId) continue;
        const from = isRecord(value.from) ? value.from : undefined;
        const media = isRecord(value.media) ? value.media : undefined;
        const authorId = from ? firstString(from.id) : undefined;
        append({
          platform: "instagram",
          eventType: "comment",
          externalId,
          parentExternalId:
            (media ? firstString(media.id) : undefined) ??
            firstString(value.media_id) ??
            firstString(value.post_id),
          pageId,
          authorId,
          authorName: from ? firstString(from.username) : undefined,
          text: firstString(value.text) ?? firstString(value.message),
          ...(Boolean(from && firstString(from.self_ig_scoped_id)) ||
          (authorId !== undefined && authorId === pageId)
            ? { isSelf: true }
            : {}),
          raw: change,
        });
      }
    }

    const messaging = Array.isArray(entry.messaging) ? entry.messaging : [];
    for (const item of messaging) {
      if (!isRecord(item)) continue;
      const message = isRecord(item.message) ? item.message : undefined;
      const externalId = message ? firstString(message.mid) : undefined;
      const sender = isRecord(item.sender) ? item.sender : undefined;
      const recipient = isRecord(item.recipient) ? item.recipient : undefined;
      const senderId = sender ? firstString(sender.id) : undefined;
      const recipientId = recipient ? firstString(recipient.id) : undefined;
      if (
        !message ||
        !externalId ||
        !senderId ||
        recipientId !== pageId ||
        senderId === pageId ||
        message.is_echo === true ||
        message.is_self === true ||
        item.is_self === true ||
        message.is_deleted === true ||
        message.is_unsupported === true
      ) {
        continue;
      }
      append({
        platform,
        eventType: "message",
        externalId,
        pageId,
        authorId: senderId,
        text: firstString(message.text),
        providerOccurredAt: providerTimestampIso(item.timestamp),
        raw: item,
      });
    }
  }

  return events;
}

function registerFacebookEngagementWebhook(input: {
  router: Router;
  lane: "comments" | "messages";
  path: string;
  provider: "facebook_comments" | "facebook_messages";
  appSecret?: string;
  verifyToken?: string;
  targetResolver?: EngagementTargetResolver;
  options: SocialWebhookRouterOptions;
}): void {
  input.router.get(input.path, (request, response) => {
    const mode = firstString(request.query["hub.mode"]);
    const challenge = firstString(request.query["hub.challenge"]);
    const verifyToken = firstString(request.query["hub.verify_token"]);
    if (mode === "subscribe" && challenge) {
      if (!input.verifyToken) {
        response.status(503).json({
          ok: false,
          error: {
            code: `${input.provider}_webhook_not_configured`,
            message: `${input.provider} webhook verification is not configured`,
          },
        });
        return;
      }
      if (verifyToken !== input.verifyToken) {
        response.status(403).json({
          ok: false,
          error: {
            code: "invalid_webhook_verify_token",
            message: "Facebook webhook verify token did not match",
          },
        });
        return;
      }
      response.type("text/plain").send(challenge);
      return;
    }
    response.json({
      ok: true,
      webhook: input.provider,
      provider: input.provider,
      subscribedFields: input.lane === "comments" ? ["feed"] : ["messages"],
      configured: {
        signatureVerification: Boolean(input.appSecret),
        verifyToken: Boolean(input.verifyToken),
        engagementStorage: Boolean(input.options.engagementStore),
        pageResolver: Boolean(input.targetResolver),
      },
    });
  });

  input.router.post(
    input.path,
    async (request: RawBodyRequest, response) => {
      if (!input.appSecret) {
        response.status(503).json({
          ok: false,
          error: {
            code: `${input.provider}_webhook_not_configured`,
            message: `${input.provider} webhook signature verification is not configured`,
          },
        });
        return;
      }
      if (!request.rawBody) {
        response.status(503).json({
          ok: false,
          error: {
            code: `${input.provider}_raw_body_unavailable`,
            message:
              "Raw request bytes are unavailable for Facebook signature verification",
          },
        });
        return;
      }
      if (
        !verifyMetaWebhookSignature(
          request.rawBody,
          firstHeader(request, "x-hub-signature-256"),
          input.appSecret,
        )
      ) {
        response.status(401).json({
          ok: false,
          error: {
            code: "invalid_webhook_signature",
            message: "Facebook webhook signature did not match",
          },
        });
        return;
      }
      if (
        !input.options.engagementStore ||
        !input.targetResolver
      ) {
        response.status(503).json({
          ok: false,
          error: {
            code: `${input.provider}_runtime_not_ready`,
            message: `${input.provider} storage and Page resolution are not ready`,
          },
        });
        return;
      }

      try {
        await ingestFacebookEngagementEvents({
          body: request.body,
          lane: input.lane,
          provider: input.provider,
          engagementStore: input.options.engagementStore,
          targetResolver: input.targetResolver,
          emitWebhook: input.options.emitWebhook,
        });
      } catch (error) {
        console.warn(
          `[${input.provider}] webhook ingest failed`,
          error instanceof Error ? error.message : error,
        );
        response.status(503).json({
          ok: false,
          error: {
            code: `${input.provider}_ingest_failed`,
            message:
              "Facebook engagement event could not be persisted; retry later",
          },
        });
        return;
      }
      response.json({
        ok: true,
        received: true,
        provider: input.provider,
        eventType: input.lane === "comments" ? "comment" : "message",
        receivedAt: (input.options.now?.() ?? new Date()).toISOString(),
      });
    },
  );
}

async function ingestFacebookEngagementEvents(input: {
  body: unknown;
  lane: "comments" | "messages";
  provider: "facebook_comments" | "facebook_messages";
  engagementStore: EngagementStore;
  targetResolver: EngagementTargetResolver;
  emitWebhook?: WebhookEmitter;
}): Promise<void> {
  const expectedType = input.lane === "comments" ? "comment" : "message";
  const events = parseMetaEngagementEvents(input.body).filter(
    (event) =>
      event.platform === "facebook" &&
      event.eventType === expectedType &&
      event.authorId !== event.pageId,
  );
  for (const event of events) {
    if (input.lane === "messages" && !event.authorId) continue;
    // Every key with an active connection for the Page gets its own copy.
    for (const target of await input.targetResolver(event.pageId)) {
      const ingested = await input.engagementStore.ingest({
        connectionId: target.connectionId,
        apiKeyFingerprint: target.apiKeyFingerprint,
        provider: input.provider,
        platform: "facebook",
        eventType: expectedType,
        externalId: event.externalId,
        parentExternalId: event.parentExternalId,
        pageId: target.pageId,
        authorId: event.authorId,
        authorName: event.authorName,
        text: event.text,
        ...(event.providerOccurredAt
          ? { providerOccurredAt: event.providerOccurredAt }
          : {}),
        raw: {},
      });
      if (!ingested) continue;
      input.emitWebhook?.(
        target.apiKeyFingerprint,
        expectedType === "message"
          ? "message.received"
          : "comment.received",
        {
          id: ingested.id,
          provider: input.provider,
          platform: "facebook",
          eventType: expectedType,
          externalId: ingested.externalId,
          parentExternalId: ingested.parentExternalId,
          authorName: ingested.authorName,
          text: ingested.text,
          providerOccurredAt: ingested.providerOccurredAt,
          receivedAt: ingested.receivedAt,
        },
      );
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inferProvider(request: Request): string {
  const explicit =
    firstString(request.query.provider) ??
    firstHeader(request, "x-socialfanout-provider") ??
    firstHeader(request, "x-postfizz-provider") ??
    firstHeader(request, "x-provider");
  if (explicit) return explicit.toLowerCase();

  if (firstHeader(request, "x-hub-signature-256")) return "meta";
  if (firstHeader(request, "x-twitter-webhooks-signature")) return "twitter";
  if (firstHeader(request, "x-linkedin-signature")) return "linkedin";
  if (
    firstHeader(request, "x-tt-signature") ||
    firstHeader(request, "x-tiktok-signature")
  )
    return "tiktok";
  if (
    firstHeader(request, "x-goog-channel-id") ||
    firstHeader(request, "x-goog-resource-state")
  )
    return "youtube";

  const body = request.body as Record<string, unknown> | undefined;
  const object =
    typeof body?.object === "string" ? body.object.toLowerCase() : "";
  if (["page", "instagram", "user"].includes(object)) return "meta";

  return "unknown";
}

function firstString(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (Array.isArray(value)) return firstString(value[0]);
  return undefined;
}

function firstHeader(request: Request, name: string): string | undefined {
  const value = request.headers[name.toLowerCase()];
  if (typeof value === "string" && value.length > 0) return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

function providerTimestampIso(value: unknown): string | undefined {
  const milliseconds =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : Number.NaN;
  // Instagram messaging webhooks use Unix milliseconds. Do not guess seconds:
  // a missing/invalid anchor must later fail the reply-window check closed.
  if (!Number.isFinite(milliseconds) || milliseconds < 100_000_000_000) {
    return undefined;
  }
  const date = new Date(milliseconds);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function eventId(body: unknown): string | undefined {
  const record = body as Record<string, unknown> | undefined;
  return firstString(record?.id ?? record?.event_id ?? record?.eventId);
}

function eventType(body: unknown): string | undefined {
  const record = body as Record<string, unknown> | undefined;
  return firstString(record?.type ?? record?.event ?? record?.object);
}
