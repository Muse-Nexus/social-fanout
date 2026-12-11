// Engagement Inbox API: list ingested comments/messages, perform supported
// explicit replies/moderation actions, or dismiss locally. API-key scoped
// exactly like /v1/connections
// — every read and write is filtered to the caller's apiKeyFingerprint, so
// one key can never see or act on another key's engagement events.

import { Router, type Request, type Response } from "express";
import type {
  EngagementEvent,
  EngagementStatus,
  EngagementStore,
} from "../lib/engagement-store.js";
import { ENGAGEMENT_STATUSES } from "../lib/engagement-store.js";
import type { ConnectionsStore } from "../lib/connections-store.js";
import type { WebhookEmitter } from "../lib/outbound-webhooks.js";
import type {
  ClaimInstagramCommentModerationActionInput,
  ClaimInstagramCommentModerationActionResult,
  InstagramCommentModerationAction,
  InstagramCommentModerationStore,
} from "../lib/instagram-comment-moderation-store.js";
import {
  fingerprintInstagramCommentModerationRequest,
  fingerprintInstagramCommentModerationTarget,
  InstagramCommentConnectionDeletingError,
  InstagramCommentConnectionUnavailableError,
} from "../lib/instagram-comment-moderation-store.js";
import {
  DEFAULT_INSTAGRAM_API_VERSION,
  hasActiveInstagramCommentsGrant,
  parseInstagramConnectionCredentials,
  resolveInstagramCommentsAccessToken,
} from "../providers/instagram.js";
import type {
  InstagramMessagesSendAction,
  InstagramMessagesSendStore,
} from "../lib/instagram-messages-send-store.js";
import {
  fingerprintInstagramMessagesSendRequest,
  fingerprintInstagramMessagesSendValue,
  instagramMessagesReplyWindow,
} from "../lib/instagram-messages-send-store.js";
import {
  deriveInstagramMessagesFenceOwnerId,
  type InstagramMessagesFenceReservation,
  type InstagramMessagesOperationStore,
} from "../lib/instagram-messages-operation-store.js";
import {
  hasActiveInstagramMessagesGrant,
  INSTAGRAM_MESSAGES_TEXT_REPLY_MAX_CHARACTERS,
  parseInstagramMessagesConnectionCredentials,
  sendInstagramTextMessage,
} from "../providers/instagram-messages.js";
import { parseMetaConnectionCredentials } from "../providers/meta.js";
import { ENGAGEMENT_UPGRADE_URL } from "../lib/upgrade-links.js";
import {
  InstagramMessagesRenewalError,
  resolveInstagramMessagesCredentials,
} from "../providers/instagram-messages-refresh.js";
import {
  FACEBOOK_MESSAGES_TEXT_REPLY_MAX_CHARACTERS,
  facebookMessagesReplyWindow,
  fingerprintFacebookValue,
  hasActiveFacebookEngagementGrant,
  parseFacebookEngagementConnectionCredentials,
  resolveActiveFacebookEngagementCredentials,
  sendFacebookTextMessage,
} from "../providers/facebook-engagement.js";
import {
  listRecentFacebookPageComments,
  listRecentFacebookPageMessages,
} from "../providers/facebook-reconciliation.js";
import {
  hasActiveTikTokCommentsGrant,
  TikTokCommentsRequestError,
  listTikTokBusinessComments,
  listTikTokBusinessVideoIds,
  parseTikTokCommentsConnectionCredentials,
  refreshTikTokCommentsCredentials,
  replyToTikTokBusinessComment,
  setTikTokBusinessCommentHidden,
  DEFAULT_TIKTOK_BUSINESS_API_VERSION,
  TIKTOK_COMMENTS_PROVIDER_ID,
  type TikTokCommentsConnectionCredentials,
} from "../providers/tiktok-comments.js";

export type InboxRouterOptions = {
  engagementStore: EngagementStore;
  moderationActionStore: InstagramCommentModerationStore;
  connectionsStore: ConnectionsStore;
  graphApiVersion?: string;
  fetchImpl?: typeof fetch;
  facebookCommentsAppId?: string;
  facebookCommentsAppSecret?: string;
  facebookCommentsGraphApiVersion?: string;
  facebookCommentsFetchImpl?: typeof fetch;
  facebookMessagesAppId?: string;
  facebookMessagesAppSecret?: string;
  facebookMessagesGraphApiVersion?: string;
  facebookMessagesFetchImpl?: typeof fetch;
  instagramApiVersion?: string;
  instagramFetchImpl?: typeof fetch;
  instagramMessagesApiVersion?: string;
  instagramMessagesFetchImpl?: typeof fetch;
  instagramMessagesReplyTimeoutMs?: number;
  instagramMessagesOperationStore: InstagramMessagesOperationStore;
  instagramMessagesSendStore: InstagramMessagesSendStore;
  tiktokCommentsClientId?: string;
  tiktokCommentsClientSecret?: string;
  tiktokCommentsApiVersion?: string;
  tiktokCommentsFetchImpl?: typeof fetch;
  emitWebhook?: WebhookEmitter;
  replyTimeoutMs?: number;
  now?: () => number;
};

const DEFAULT_GRAPH_API_VERSION = "v21.0";

function requireApiKeyFingerprint(
  request: Request,
  response: Response,
): string | undefined {
  const apiKeyId = request.apiKeyFingerprint;
  if (apiKeyId) return apiKeyId;
  response.status(401).json({
    ok: false,
    error: { code: "unauthorized", message: "A valid API key is required." },
  });
  return undefined;
}

function requireIdempotencyKey(
  request: Request,
  response: Response,
): string | undefined {
  const value = request.get("idempotency-key")?.trim();
  if (value && value.length <= 200) return value;
  response.status(400).json({
    ok: false,
    error: {
      code: "idempotency_key_required",
      message:
        "A non-empty Idempotency-Key header of at most 200 characters is required for native engagement actions.",
    },
  });
  return undefined;
}

export function createInboxRouter(options: InboxRouterOptions): Router {
  const router = Router();
  // Comments and messages are a Pro (and trial) feature. Static operator keys
  // carry no entitlements and keep the inbox.
  router.use("/v1/inbox", (request, response, next) => {
    const entitlements = request.apiKeyEntitlements;
    if (!entitlements || entitlements.engagement) {
      next();
      return;
    }
    response.status(402).json({
      ok: false,
      error: {
        code: "engagement_plan_required",
        message:
          "Comments and messages are on the Pro plan. Upgrade this key to use the inbox.",
      },
      upgrade_url: ENGAGEMENT_UPGRADE_URL,
    });
  });
  const fetchImpl = options.fetchImpl ?? fetch;
  const facebookCommentsFetchImpl =
    options.facebookCommentsFetchImpl ?? fetchImpl;
  const facebookMessagesFetchImpl =
    options.facebookMessagesFetchImpl ?? fetchImpl;
  const graphApiVersion = options.graphApiVersion ?? DEFAULT_GRAPH_API_VERSION;
  const facebookCommentsGraphApiVersion =
    options.facebookCommentsGraphApiVersion ?? graphApiVersion;
  const facebookMessagesGraphApiVersion =
    options.facebookMessagesGraphApiVersion ?? graphApiVersion;
  const instagramApiVersion = normalizeApiVersion(
    options.instagramApiVersion ?? DEFAULT_INSTAGRAM_API_VERSION,
  );
  const instagramFetchImpl = options.instagramFetchImpl ?? fetch;
  const instagramMessagesFetchImpl =
    options.instagramMessagesFetchImpl ?? fetch;
  const tiktokCommentsApiVersion =
    options.tiktokCommentsApiVersion ?? DEFAULT_TIKTOK_BUSINESS_API_VERSION;
  const tiktokCommentsFetchImpl = options.tiktokCommentsFetchImpl ?? fetch;
  const replyTimeoutMs = options.replyTimeoutMs ?? 15_000;
  const instagramMessagesReplyTimeoutMs =
    options.instagramMessagesReplyTimeoutMs ?? replyTimeoutMs;
  const now = options.now ?? Date.now;

  router.get("/v1/inbox", async (request, response, next) => {
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;

      const statusParam = firstString(request.query.status);
      if (
        statusParam &&
        !ENGAGEMENT_STATUSES.includes(statusParam as EngagementStatus)
      ) {
        response.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message: `status must be one of: ${ENGAGEMENT_STATUSES.join(", ")}`,
          },
        });
        return;
      }
      const limitParam = firstString(request.query.limit);
      const limit = limitParam ? Number(limitParam) : undefined;

      const events = await options.engagementStore.list(apiKeyId, {
        status: statusParam as EngagementStatus | undefined,
        provider: firstString(request.query.provider),
        limit,
      });
      response.json({ ok: true, events: events.map(toPublicEvent) });
    } catch (error) {
      next(error);
    }
  });

  // Resolve only the parent recorded on an owned comment, never a caller URL.
  router.get("/v1/inbox/:id/post", async (request, response, next) => {
    response.set("Cache-Control", "no-store");
    try {
      const key = requireApiKeyFingerprint(request, response);
      if (!key) return;
      const event = await options.engagementStore.get(String(request.params.id), key);
      if (!event) {
        response.status(404).json({ ok: false, error: { code: "not_found", message: "Comment not found." } });
        return;
      }
      const unavailable = () => response.status(409).json({ ok: false, error: { code: "post_unavailable", message: "The original post link is unavailable. Check the post in the connected network." } });
      if (event.eventType !== "comment" || !event.connectionId || !event.parentExternalId ||
          !((event.provider === "instagram_comments" && event.platform === "instagram") ||
            (event.provider === "facebook_comments" && event.platform === "facebook"))) {
        unavailable(); return;
      }
      const owned = (await options.connectionsStore.list(key)).find(connection => connection.id === event.connectionId && connection.provider === event.provider);
      if (!owned) { unavailable(); return; }
      const credentials = await options.connectionsStore.getCredentials(event.connectionId);
      let permalink: string | undefined;
      if (event.provider === "facebook_comments") {
        const parsed = parseFacebookEngagementConnectionCredentials(credentials);
        const match = event.parentExternalId.match(/^(\d+)_(\d+)$/);
        if (!hasActiveFacebookEngagementGrant(parsed, "comments", now()) || !match || match[1] !== event.pageId || !parsed?.pages.some(page => page.id === event.pageId)) {
          unavailable(); return;
        }
        // A Page post ID contains both the verified Page and post IDs.
        permalink = `https://www.facebook.com/${match[1]}/posts/${match[2]}`;
      } else {
        const parsed = parseInstagramConnectionCredentials(credentials);
        if (!hasActiveInstagramCommentsGrant(parsed, now()) || parsed?.instagramUserId !== event.pageId || !parsed?.commentsAccessToken || !/^\d+$/.test(event.parentExternalId)) {
          unavailable(); return;
        }
        const url = new URL(`https://graph.instagram.com/${instagramApiVersion}/${encodeURIComponent(event.parentExternalId)}`);
        url.searchParams.set("fields", "id,permalink");
        try {
          const result = await instagramFetchImpl(url, { headers: { Authorization: `Bearer ${parsed.commentsAccessToken}` }, redirect: "error", signal: AbortSignal.timeout(replyTimeoutMs) });
          const data = JSON.parse(await result.text()) as { id?: string; permalink?: string };
          if (!result.ok || data.id !== event.parentExternalId) { unavailable(); return; }
          permalink = safeInstagramPostPermalink(data.permalink);
        } catch { unavailable(); return; }
      }
      // Disconnects/key reassignment during the read must invalidate its result.
      const current = await options.engagementStore.get(event.id, key);
      const stillOwned = (await options.connectionsStore.list(key)).some(connection => connection.id === event.connectionId && connection.provider === event.provider);
      const currentCredentials = await options.connectionsStore.getCredentials(event.connectionId);
      if (!permalink || !stillOwned || current?.parentExternalId !== event.parentExternalId || current?.connectionId !== event.connectionId || current?.pageId !== event.pageId || JSON.stringify(currentCredentials) !== JSON.stringify(credentials)) {
        unavailable(); return;
      }
      response.json({ ok: true, post: { url: permalink, platform: event.platform } });
    } catch (error) { next(error); }
  });

  router.post("/v1/inbox/sync", async (request, response, next) => {
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;
      const body = (request.body ?? {}) as Record<string, unknown>;
      const provider = firstString(body.provider);
      if (
        provider !== "facebook_comments" &&
        provider !== "facebook_messages" &&
        provider !== TIKTOK_COMMENTS_PROVIDER_ID
      ) {
        response.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message:
              'provider must be "facebook_comments", "facebook_messages", or "tiktok_comments"',
          },
        });
        return;
      }

      const result =
        provider === TIKTOK_COMMENTS_PROVIDER_ID
          ? await synchronizeTikTokComments({
              apiKeyId,
              options,
              apiVersion: tiktokCommentsApiVersion,
              fetchImpl: tiktokCommentsFetchImpl,
              now,
            })
          : await synchronizeFacebookEngagement({
              provider,
              apiKeyId,
              refreshRequestScope: request.apiKeyRecordId&&request.apiKeyOwnerUserId ? {keyId:request.apiKeyRecordId,keyFingerprint:apiKeyId,ownerId:request.apiKeyOwnerUserId}:undefined,
              engagementStore: options.engagementStore,
              connectionsStore: options.connectionsStore,
              appId:
                provider === "facebook_comments"
                  ? options.facebookCommentsAppId
                  : options.facebookMessagesAppId,
              appSecret:
                provider === "facebook_comments"
                  ? options.facebookCommentsAppSecret
                  : options.facebookMessagesAppSecret,
              graphApiVersion:
                provider === "facebook_comments"
                  ? facebookCommentsGraphApiVersion
                  : facebookMessagesGraphApiVersion,
              fetchImpl:
                provider === "facebook_comments"
                  ? facebookCommentsFetchImpl
                  : facebookMessagesFetchImpl,
              emitWebhook: options.emitWebhook,
              now,
            });
      if (result.connections === 0) {
        response.status(409).json({
          ok: false,
          error: {
            code: "no_connection",
            message: `No active ${
              provider === "facebook_comments"
                ? "Facebook Comments"
                : provider === "facebook_messages"
                  ? "Facebook Messenger"
                  : "TikTok Comments"
            } grant is available for this API key.`,
          },
        });
        return;
      }
      response.json({
        ok: true,
        provider,
        source:
          provider === TIKTOK_COMMENTS_PROVIDER_ID
            ? "official_tiktok_business_api"
            : "official_graph_api",
        ...result,
      });
    } catch (error) {
      const detail = safeProviderDetail(
        error instanceof Error ? error.message : undefined,
      );
      if (detail) {
        response.status(502).json({
          ok: false,
          error: {
            code: "provider_error",
            message: detail,
          },
        });
        return;
      }
      next(error);
    }
  });

  router.post("/v1/inbox/:id/reply", async (request, response, next) => {
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;

      const id = String(request.params.id ?? "");
      const body = (request.body ?? {}) as Record<string, unknown>;
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) {
        response.status(400).json({
          ok: false,
          error: { code: "invalid_request", message: "text is required" },
        });
        return;
      }

      const event = await options.engagementStore.get(id, apiKeyId);
      if (!event) {
        response.status(404).json({
          ok: false,
          error: { code: "not_found", message: "Engagement event not found" },
        });
        return;
      }
      if (
        event.provider === "instagram_messages" &&
        event.platform === "instagram" &&
        event.eventType === "message"
      ) {
        await handleInstagramMessageReply({
          request,
          response,
          event,
          apiKeyId,
          text,
          options,
          fetchImpl: instagramMessagesFetchImpl,
          timeoutMs: instagramMessagesReplyTimeoutMs,
          now,
        });
        return;
      }
      if (
        event.provider === "facebook_messages" &&
        event.platform === "facebook" &&
        event.eventType === "message"
      ) {
        await handleFacebookMessageReply({
          request,
          response,
          event,
          apiKeyId,
          text,
          options,
          fetchImpl: facebookMessagesFetchImpl,
          graphApiVersion: facebookMessagesGraphApiVersion,
          timeoutMs: replyTimeoutMs,
          now,
        });
        return;
      }
      if (event.eventType === "message") {
        response.status(400).json({
          ok: false,
          error: {
            code: "not_supported",
            message:
              "Replying to messages isn't supported yet — this slice covers comments only.",
          },
        });
        return;
      }
      if (event.provider === "meta" && event.platform === "instagram") {
        response.status(400).json({
          ok: false,
          error: {
            code: "not_supported",
            message:
              "This is a legacy Page-linked Instagram inbox row and is read-only. Enable standalone Instagram Comments to receive and reply to new Instagram comments.",
          },
        });
        return;
      }
      if (
        event.provider === TIKTOK_COMMENTS_PROVIDER_ID &&
        event.platform === "tiktok" &&
        event.eventType === "comment"
      ) {
        await handleTikTokCommentReply({
          request,
          response,
          event,
          apiKeyId,
          text,
          options,
          apiVersion: tiktokCommentsApiVersion,
          fetchImpl: tiktokCommentsFetchImpl,
          now,
        });
        return;
      }
      if (
        event.provider !== "meta" &&
        event.provider !== "instagram_comments" &&
        event.provider !== "facebook_comments"
      ) {
        response.status(400).json({
          ok: false,
          error: {
            code: "not_supported",
            message: `Replies are supported only for connected Facebook or Instagram comments (event provider is "${event.provider}").`,
          },
        });
        return;
      }
      if (!event.connectionId) {
        response.status(400).json({
          ok: false,
          error: {
            code: "no_connection",
            message:
              "This event isn't linked to the connected account that received it.",
          },
        });
        return;
      }

      const ownedConnection = (
        await options.connectionsStore.list(apiKeyId)
      ).find(
        (connection) =>
          connection.id === event.connectionId &&
          connection.provider === event.provider,
      );
      if (!ownedConnection) {
        response.status(400).json({
          ok: false,
          error: {
            code: "no_connection",
            message:
              "Could not resolve this event to an active connection owned by the selected API key.",
          },
        });
        return;
      }

      if (event.provider === "instagram_comments") {
        await handleInstagramCommentReply({
          request,
          response,
          event,
          apiKeyId,
          text,
          options,
          instagramApiVersion,
          instagramFetchImpl,
          replyTimeoutMs,
        });
        return;
      }

      if (
        event.provider === "facebook_comments" &&
        !requireIdempotencyKey(request, response)
      ) {
        return;
      }

      if (event.status !== "new") {
        sendReplyConflict(response, event.status);
        return;
      }

      let sendProviderReply: (() => Promise<string>) | undefined;
      try {
        const rawCredentials = await options.connectionsStore.getCredentials(
          event.connectionId,
        );
        let page: { id: string; accessToken: string } | undefined;
        if (event.provider === "facebook_comments") {
          const parsedCredentials =
            parseFacebookEngagementConnectionCredentials(rawCredentials);
          const credentials = parsedCredentials
            ? await resolveActiveFacebookEngagementCredentials({
                credentials: parsedCredentials,
                connectionId: event.connectionId,
                refreshRequestScope: request.apiKeyRecordId&&request.apiKeyOwnerUserId ? {keyId:request.apiKeyRecordId,keyFingerprint:apiKeyId,ownerId:request.apiKeyOwnerUserId}:undefined,
                lane: "comments",
                appId: options.facebookCommentsAppId,
                appSecret: options.facebookCommentsAppSecret,
                graphApiVersion: facebookCommentsGraphApiVersion,
                connectionsStore: options.connectionsStore,
                fetchImpl: facebookCommentsFetchImpl,
                now,
              })
            : undefined;
          page = credentials?.pages.find((candidate) => candidate.id === event.pageId);
          if (
            !hasActiveFacebookEngagementGrant(credentials, "comments", now()) ||
            !page
          ) {
            response.status(400).json({
              ok: false,
              error: {
                code: "no_connection",
                message:
                  "Could not resolve an active Page Comments grant for this event — reconnect Facebook Comments.",
              },
            });
            return;
          }
        } else {
          const credentials = parseMetaConnectionCredentials(rawCredentials);
          page = credentials?.pages.find((candidate) => candidate.id === event.pageId);
        }
        if (!page) {
          response.status(400).json({
            ok: false,
            error: {
              code: "no_connection",
              message:
                "Could not resolve a Page access token for this event's connection — reconnect Facebook.",
            },
          });
          return;
        }
        if (event.provider === "facebook_comments") {
          sendProviderReply = async () => {
            const claimedEvent = await options.engagementStore.get(id, apiKeyId);
            const renewedRawCredentials =
              await options.connectionsStore.getCredentials(event.connectionId!);
            const renewedCredentials =
              parseFacebookEngagementConnectionCredentials(
                renewedRawCredentials,
              );
            const renewedPage = renewedCredentials?.pages.find(
              (candidate) => candidate.id === event.pageId,
            );
            if (
              !claimedEvent ||
              claimedEvent.status !== "replying" ||
              claimedEvent.connectionId !== event.connectionId ||
              claimedEvent.externalId !== event.externalId ||
              !hasActiveFacebookEngagementGrant(
                renewedCredentials,
                "comments",
                now(),
              ) ||
              !renewedPage
            ) {
              throw new ProviderReplyError(
                "The Facebook Comments grant or event changed before send. No reply was posted.",
                true,
              );
            }
            return postMetaCommentReply({
              commentId: event.externalId,
              pageAccessToken: renewedPage.accessToken,
              text,
              graphApiVersion: facebookCommentsGraphApiVersion,
              fetchImpl: facebookCommentsFetchImpl,
              timeoutMs: replyTimeoutMs,
            });
          };
        } else {
          sendProviderReply = () =>
            postMetaCommentReply({
              commentId: event.externalId,
              pageAccessToken: page.accessToken,
              text,
              graphApiVersion,
              fetchImpl,
              timeoutMs: replyTimeoutMs,
            });
        }
      } catch (error) {
        response.status(502).json({
          ok: false,
          error: {
            code: "provider_error",
            message:
              safeProviderDetail(
                error instanceof Error ? error.message : undefined,
              ) ?? "The comment reply provider could not be prepared.",
          },
        });
        return;
      }

      if (!sendProviderReply) {
        response.status(500).json({
          ok: false,
          error: {
            code: "reply_not_prepared",
            message: "The comment reply could not be prepared.",
          },
        });
        return;
      }

      // Reserve the row before the external POST. Both the memory and
      // Supabase stores make this a compare-and-set from new -> replying, so
      // concurrent requests cannot publish the same reply twice.
      const claimed = await options.engagementStore.claimReply(id, apiKeyId);
      if (!claimed) {
        const current = await options.engagementStore.get(id, apiKeyId);
        if (!current) {
          response.status(404).json({
            ok: false,
            error: { code: "not_found", message: "Engagement event not found" },
          });
          return;
        }
        sendReplyConflict(response, current.status);
        return;
      }

      let repliedId: string;
      try {
        repliedId = await sendProviderReply();
      } catch (error) {
        const definitiveFailure =
          error instanceof ProviderReplyError && error.definitiveFailure;
        let released = false;
        if (definitiveFailure) {
          try {
            released = Boolean(
              await options.engagementStore.releaseReplyClaim(id, apiKeyId),
            );
          } catch {
            // A failed release intentionally leaves the row in replying so an
            // operator cannot accidentally send a duplicate while storage is
            // unhealthy.
          }
        }
        const detail = safeProviderDetail(
          error instanceof Error ? error.message : undefined,
        );
        response.status(502).json({
          ok: false,
          error: {
            code: !definitiveFailure
              ? "provider_reply_outcome_unknown"
              : released
                ? "provider_error"
                : "provider_error_reply_locked",
            message: !definitiveFailure
              ? "The provider reply outcome is unknown and this item stays locked. Do not retry; verify the comment natively, then contact support for reconciliation."
              : released
                ? (detail ?? "The provider rejected the comment reply.")
                : "The provider rejected the reply, but its safety claim could not be released. Do not retry until storage is reconciled.",
          },
        });
        return;
      }

      let updated: EngagementEvent | undefined;
      try {
        updated = await options.engagementStore.completeReply(
          id,
          apiKeyId,
          repliedId,
          text,
        );
      } catch {
        // The provider already accepted the public reply. Leave the row in
        // replying and report that exact partial success so a retry cannot
        // create a second public reply.
      }
      if (!updated) {
        response.status(502).json({
          ok: false,
          error: {
            code: "reply_receipt_save_failed",
            message:
              "The public reply succeeded, but its receipt could not be saved, so this item stays locked. Do not retry; contact support for reconciliation.",
          },
        });
        return;
      }
      response.json({ ok: true, event: toPublicEvent(updated) });
    } catch (error) {
      next(error);
    }
  });

  router.post("/v1/inbox/:id/visibility", async (request, response, next) => {
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;
      const idempotencyKey = requireIdempotencyKey(request, response);
      if (!idempotencyKey) return;
      const body = (request.body ?? {}) as Record<string, unknown>;
      if (typeof body.hidden !== "boolean") {
        response.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message: "hidden must be a boolean",
          },
        });
        return;
      }

      const requestedEvent = await options.engagementStore.get(
        String(request.params.id ?? ""),
        apiKeyId,
      );
      if (
        requestedEvent?.provider === TIKTOK_COMMENTS_PROVIDER_ID &&
        requestedEvent.platform === "tiktok" &&
        requestedEvent.eventType === "comment"
      ) {
        await handleTikTokCommentVisibility({
          response,
          event: requestedEvent,
          apiKeyId,
          hidden: body.hidden,
          options,
          apiVersion: tiktokCommentsApiVersion,
          fetchImpl: tiktokCommentsFetchImpl,
          now,
        });
        return;
      }

      const context = await resolveInstagramCommentsActionContext(
        String(request.params.id ?? ""),
        apiKeyId,
        options,
        response,
      );
      if (!context) return;
      const { event, rawCredentials } = context;
      const targetFingerprint =
        fingerprintInstagramCommentModerationTarget(event.externalId);
      const claim = await claimModerationActionOrRespond(
        options.moderationActionStore,
        {
          apiKeyFingerprint: apiKeyId,
          connectionId: event.connectionId!,
          engagementEventId: event.id,
          operation: "visibility_set",
          targetFingerprint,
          idempotencyKey,
          requestFingerprint: fingerprintInstagramCommentModerationRequest([
            "visibility_set",
            event.id,
            targetFingerprint,
            body.hidden,
          ]),
          desiredHidden: body.hidden,
        },
        response,
      );
      if (!claim) return;
      if (
        await sendClaimReplayOrConflict(
          claim,
          event,
          options.engagementStore,
          apiKeyId,
          response,
        )
      ) {
        return;
      }

      let accessToken: string | undefined;
      try {
        accessToken = await resolveInstagramCommentsAccessToken(
          rawCredentials,
          event.connectionId!,
          {
            connectionsStore: options.connectionsStore,
            fetchImpl: instagramFetchImpl,
          },
        );
      } catch (error) {
        await rejectBeforeProviderWrite(
          claim.action,
          options.moderationActionStore,
          response,
          "comments_token_unavailable",
          error,
        );
        return;
      }
      if (!accessToken) {
        await rejectBeforeProviderWrite(
          claim.action,
          options.moderationActionStore,
          response,
          "comments_token_unavailable",
        );
        return;
      }
      if (
        !(await renewModerationActionOrRespond(
          claim.action,
          options.moderationActionStore,
          response,
        ))
      ) {
        return;
      }

      let providerStatus: number | undefined;
      try {
        const result = await setInstagramCommentVisibility({
          commentId: event.externalId,
          accessToken,
          hidden: body.hidden,
          apiVersion: instagramApiVersion,
          fetchImpl: instagramFetchImpl,
          timeoutMs: replyTimeoutMs,
        });
        providerStatus = result.providerHttpStatus;
      } catch (error) {
        await finishProviderFailure(
          claim.action,
          options.moderationActionStore,
          response,
          error,
          "visibility",
        );
        return;
      }

      let updated: EngagementEvent | undefined;
      try {
        updated = await options.engagementStore.setProviderVisibility(
          event.id,
          apiKeyId,
          body.hidden,
        );
      } catch {
        // The provider state was confirmed, but local state was not. Keep the
        // durable claim locked and surface the reconciliation requirement.
      }
      if (!updated) {
        await markOutcomeUnknown(
          claim.action,
          options.moderationActionStore,
          providerStatus,
          "visibility_local_completion_failed",
        );
        sendLocalCompletionFailure(response, "visibility");
        return;
      }
      const completed = await finishConfirmed(
        claim.action,
        options.moderationActionStore,
        providerStatus,
        targetFingerprint,
      );
      if (!completed) {
        sendLocalCompletionFailure(response, "visibility");
        return;
      }
      response.json({
        ok: true,
        event: toPublicEvent(updated),
        moderation: toPublicModerationAction(completed),
      });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/v1/inbox/:id/reply", async (request, response, next) => {
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;
      const idempotencyKey = requireIdempotencyKey(request, response);
      if (!idempotencyKey) return;
      const context = await resolveInstagramCommentsActionContext(
        String(request.params.id ?? ""),
        apiKeyId,
        options,
        response,
      );
      if (!context) return;
      const { event, rawCredentials } = context;
      if (event.status !== "replied") {
        response.status(409).json({
          ok: false,
          error: {
            code: "no_app_reply",
            message: "This inbox event has no app-created reply to delete.",
          },
        });
        return;
      }
      const targetFingerprint =
        event.replyProviderIdFingerprint ??
        (event.repliedPostId
          ? fingerprintInstagramCommentModerationTarget(event.repliedPostId)
          : undefined);
      if (!targetFingerprint) {
        response.status(409).json({
          ok: false,
          error: {
            code: "no_app_reply",
            message:
              "The stored reply has no provider receipt and cannot be deleted safely.",
          },
        });
        return;
      }

      const claim = await claimModerationActionOrRespond(
        options.moderationActionStore,
        {
          apiKeyFingerprint: apiKeyId,
          connectionId: event.connectionId!,
          engagementEventId: event.id,
          operation: "reply_delete",
          targetFingerprint,
          idempotencyKey,
          requestFingerprint: fingerprintInstagramCommentModerationRequest([
            "reply_delete",
            event.id,
            targetFingerprint,
          ]),
        },
        response,
      );
      if (!claim) return;
      if (
        await sendClaimReplayOrConflict(
          claim,
          event,
          options.engagementStore,
          apiKeyId,
          response,
        )
      ) {
        return;
      }
      if (!event.repliedPostId || event.replyDeletedAt) {
        await rejectBeforeProviderWrite(
          claim.action,
          options.moderationActionStore,
          response,
          "reply_already_redacted",
        );
        return;
      }

      let accessToken: string | undefined;
      try {
        accessToken = await resolveInstagramCommentsAccessToken(
          rawCredentials,
          event.connectionId!,
          {
            connectionsStore: options.connectionsStore,
            fetchImpl: instagramFetchImpl,
          },
        );
      } catch (error) {
        await rejectBeforeProviderWrite(
          claim.action,
          options.moderationActionStore,
          response,
          "comments_token_unavailable",
          error,
        );
        return;
      }
      if (!accessToken) {
        await rejectBeforeProviderWrite(
          claim.action,
          options.moderationActionStore,
          response,
          "comments_token_unavailable",
        );
        return;
      }
      if (
        !(await renewModerationActionOrRespond(
          claim.action,
          options.moderationActionStore,
          response,
        ))
      ) {
        return;
      }

      let providerStatus: number;
      try {
        providerStatus = await deleteInstagramCommentReply({
          replyId: event.repliedPostId,
          accessToken,
          fetchImpl: instagramFetchImpl,
          timeoutMs: replyTimeoutMs,
        });
      } catch (error) {
        await finishProviderFailure(
          claim.action,
          options.moderationActionStore,
          response,
          error,
          "reply deletion",
        );
        return;
      }

      let updated: EngagementEvent | undefined;
      try {
        updated = await options.engagementStore.completeReplyDeletion(
          event.id,
          apiKeyId,
          event.repliedPostId,
        );
      } catch {
        // The provider confirmed deletion. Keep the ledger claim locked when
        // the local tombstone cannot be stored.
      }
      if (!updated) {
        await markOutcomeUnknown(
          claim.action,
          options.moderationActionStore,
          providerStatus,
          "reply_delete_local_completion_failed",
        );
        sendLocalCompletionFailure(response, "reply deletion");
        return;
      }
      const completed = await finishConfirmed(
        claim.action,
        options.moderationActionStore,
        providerStatus,
        targetFingerprint,
      );
      if (!completed) {
        sendLocalCompletionFailure(response, "reply deletion");
        return;
      }
      response.json({
        ok: true,
        event: toPublicEvent(updated),
        moderation: toPublicModerationAction(completed),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/v1/inbox/:id/dismiss", async (request, response, next) => {
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;

      const id = String(request.params.id ?? "");
      const event = await options.engagementStore.get(id, apiKeyId);
      if (!event) {
        response.status(404).json({
          ok: false,
          error: { code: "not_found", message: "Engagement event not found" },
        });
        return;
      }
      if (event.status !== "new") {
        response.status(409).json({
          ok: false,
          error: {
            code: "event_not_actionable",
            message: `Only a new event can be dismissed (current status: ${event.status}).`,
          },
        });
        return;
      }
      const updated = await options.engagementStore.setStatus(
        id,
        apiKeyId,
        "dismissed",
      );
      if (!updated) {
        const current = await options.engagementStore.get(id, apiKeyId);
        response.status(409).json({
          ok: false,
          error: {
            code: "event_not_actionable",
            message: current
              ? `Only a new event can be dismissed (current status: ${current.status}).`
              : "The event changed before it could be dismissed.",
          },
        });
        return;
      }
      response.json({ ok: true, event: toPublicEvent(updated) });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

type FacebookSyncProvider = "facebook_comments" | "facebook_messages";

async function synchronizeFacebookEngagement(input: {
  refreshRequestScope?: import("../lib/facebook-refresh-lifecycle.js").FacebookRefreshRequestScope;
  provider: FacebookSyncProvider;
  apiKeyId: string;
  engagementStore: EngagementStore;
  connectionsStore: ConnectionsStore;
  appId?: string;
  appSecret?: string;
  graphApiVersion: string;
  fetchImpl: typeof fetch;
  emitWebhook: WebhookEmitter | undefined;
  now: () => number;
}): Promise<{
  connections: number;
  pages: number;
  scanned: number;
  ingested: number;
  duplicates: number;
}> {
  const lane = input.provider === "facebook_comments" ? "comments" : "messages";
  const connections = (
    await input.connectionsStore.list(input.apiKeyId)
  ).filter((connection) => connection.provider === input.provider);
  let activeConnections = 0;
  let pages = 0;
  let scanned = 0;
  let ingested = 0;

  for (const connection of connections) {
    const rawCredentials = await input.connectionsStore.getCredentials(
      connection.id,
    );
    const parsedCredentials =
      parseFacebookEngagementConnectionCredentials(rawCredentials);
    const credentials = parsedCredentials
      ? await resolveActiveFacebookEngagementCredentials({
          credentials: parsedCredentials,
          connectionId: connection.id,
          refreshRequestScope: input.refreshRequestScope,
          lane,
          appId: input.appId,
          appSecret: input.appSecret,
          graphApiVersion: input.graphApiVersion,
          connectionsStore: input.connectionsStore,
          fetchImpl: input.fetchImpl,
          now: input.now,
        })
      : undefined;
    if (
      !hasActiveFacebookEngagementGrant(credentials, lane, input.now()) ||
      !credentials
    ) {
      continue;
    }
    activeConnections += 1;
    for (const page of credentials.pages) {
      pages += 1;
      if (input.provider === "facebook_comments") {
        const comments = await listRecentFacebookPageComments(
          page.id,
          page.accessToken,
          {
            graphApiVersion: input.graphApiVersion,
            fetchImpl: input.fetchImpl,
          },
        );
        scanned += comments.length;
        for (const comment of comments) {
          const event = await input.engagementStore.ingest({
            connectionId: connection.id,
            apiKeyFingerprint: input.apiKeyId,
            provider: input.provider,
            platform: "facebook",
            eventType: "comment",
            externalId: comment.externalId,
            parentExternalId: comment.parentExternalId,
            pageId: page.id,
            authorId: comment.authorId,
            authorName: comment.authorName,
            text: comment.text,
            providerOccurredAt: comment.providerOccurredAt,
            raw: {},
          });
          if (!event) continue;
          ingested += 1;
          input.emitWebhook?.(input.apiKeyId, "comment.received", {
            id: event.id,
            provider: input.provider,
            platform: "facebook",
            eventType: "comment",
            externalId: event.externalId,
            parentExternalId: event.parentExternalId,
            authorName: event.authorName,
            text: event.text,
            providerOccurredAt: event.providerOccurredAt,
            receivedAt: event.receivedAt,
          });
        }
        continue;
      }

      const messages = await listRecentFacebookPageMessages(
        page.id,
        page.accessToken,
        {
          graphApiVersion: input.graphApiVersion,
          fetchImpl: input.fetchImpl,
        },
      );
      scanned += messages.length;
      for (const message of messages) {
        const event = await input.engagementStore.ingest({
          connectionId: connection.id,
          apiKeyFingerprint: input.apiKeyId,
          provider: input.provider,
          platform: "facebook",
          eventType: "message",
          externalId: message.externalId,
          pageId: page.id,
          authorId: message.authorId,
          authorName: message.authorName,
          text: message.text,
          providerOccurredAt: message.providerOccurredAt,
          raw: {},
        });
        if (!event) continue;
        ingested += 1;
        input.emitWebhook?.(input.apiKeyId, "message.received", {
          id: event.id,
          provider: input.provider,
          platform: "facebook",
          eventType: "message",
          externalId: event.externalId,
          authorName: event.authorName,
          text: event.text,
          providerOccurredAt: event.providerOccurredAt,
          receivedAt: event.receivedAt,
        });
      }
    }
  }

  return {
    connections: activeConnections,
    pages,
    scanned,
    ingested,
    duplicates: scanned - ingested,
  };
}

async function synchronizeTikTokComments(input: {
  apiKeyId: string;
  options: InboxRouterOptions;
  apiVersion: string;
  fetchImpl: typeof fetch;
  now: () => number;
}): Promise<{
  connections: number;
  videos: number;
  scanned: number;
  ingested: number;
  duplicates: number;
}> {
  const connections = (
    await input.options.connectionsStore.list(input.apiKeyId)
  ).filter(
    (connection) => connection.provider === TIKTOK_COMMENTS_PROVIDER_ID,
  );
  let activeConnections = 0;
  let videos = 0;
  let scanned = 0;
  let ingested = 0;

  for (const connection of connections) {
    const credentials = await resolveActiveTikTokCommentsCredentials({
      connectionId: connection.id,
      options: input.options,
      apiVersion: input.apiVersion,
      fetchImpl: input.fetchImpl,
      now: input.now,
    });
    if (!credentials) continue;
    activeConnections += 1;
    const videoIds = await listTikTokBusinessVideoIds({
      accessToken: credentials.accessToken,
      businessId: credentials.businessId,
      apiVersion: input.apiVersion,
      fetchImpl: input.fetchImpl,
    });
    videos += videoIds.length;
    for (const videoId of videoIds) {
      const comments = await listTikTokBusinessComments({
        accessToken: credentials.accessToken,
        businessId: credentials.businessId,
        videoId,
        apiVersion: input.apiVersion,
        fetchImpl: input.fetchImpl,
      });
      scanned += comments.length;
      for (const comment of comments) {
        const event = await input.options.engagementStore.ingest({
          connectionId: connection.id,
          apiKeyFingerprint: input.apiKeyId,
          provider: TIKTOK_COMMENTS_PROVIDER_ID,
          platform: "tiktok",
          eventType: "comment",
          externalId: comment.id,
          parentExternalId: videoId,
          pageId: credentials.businessId,
          authorId: comment.authorId,
          authorName: comment.authorName,
          text: comment.text,
          providerOccurredAt: comment.createdAt,
          providerHidden: comment.hidden,
          raw: {},
        });
        if (!event) continue;
        ingested += 1;
        input.options.emitWebhook?.(input.apiKeyId, "comment.received", {
          id: event.id,
          provider: TIKTOK_COMMENTS_PROVIDER_ID,
          platform: "tiktok",
          eventType: "comment",
          externalId: event.externalId,
          parentExternalId: event.parentExternalId,
          authorName: event.authorName,
          text: event.text,
          providerOccurredAt: event.providerOccurredAt,
          receivedAt: event.receivedAt,
        });
      }
    }
  }

  return {
    connections: activeConnections,
    videos,
    scanned,
    ingested,
    duplicates: scanned - ingested,
  };
}

async function handleTikTokCommentReply(input: {
  request: Request;
  response: Response;
  event: EngagementEvent;
  apiKeyId: string;
  text: string;
  options: InboxRouterOptions;
  apiVersion: string;
  fetchImpl: typeof fetch;
  now: () => number;
}): Promise<void> {
  if (!requireIdempotencyKey(input.request, input.response)) return;
  if (
    !input.event.connectionId ||
    !input.event.parentExternalId ||
    !input.event.pageId
  ) {
    input.response.status(409).json({
      ok: false,
      error: {
        code: "comment_target_unavailable",
        message:
          "This TikTok comment has no verified connection, video, or Business Account target.",
      },
    });
    return;
  }
  if (input.event.status !== "new") {
    sendReplyConflict(input.response, input.event.status);
    return;
  }
  const ownedConnection = (
    await input.options.connectionsStore.list(input.apiKeyId)
  ).find(
    (connection) =>
      connection.id === input.event.connectionId &&
      connection.provider === TIKTOK_COMMENTS_PROVIDER_ID,
  );
  if (!ownedConnection) {
    input.response.status(409).json({
      ok: false,
      error: {
        code: "no_connection",
        message:
          "Could not resolve this comment to an active TikTok Comments connection owned by this API key.",
      },
    });
    return;
  }
  const credentials = await resolveActiveTikTokCommentsCredentials({
    connectionId: input.event.connectionId,
    options: input.options,
    apiVersion: input.apiVersion,
    fetchImpl: input.fetchImpl,
    now: input.now,
  });
  if (!credentials || credentials.businessId !== input.event.pageId) {
    input.response.status(409).json({
      ok: false,
      error: {
        code: "comments_grant_unavailable",
        message:
          "The TikTok Comments grant is unavailable, expired, or no longer matches this Business Account. Reconnect TikTok Comments.",
      },
    });
    return;
  }

  const claimed = await input.options.engagementStore.claimReply(
    input.event.id,
    input.apiKeyId,
  );
  if (!claimed) {
    const current = await input.options.engagementStore.get(
      input.event.id,
      input.apiKeyId,
    );
    if (!current) {
      input.response.status(404).json({
        ok: false,
        error: { code: "not_found", message: "Engagement event not found" },
      });
      return;
    }
    sendReplyConflict(input.response, current.status);
    return;
  }

  let replyId: string;
  let providerRequestStarted = false;
  try {
    const current = await input.options.engagementStore.get(
      input.event.id,
      input.apiKeyId,
    );
    const renewed = await resolveActiveTikTokCommentsCredentials({
      connectionId: input.event.connectionId,
      options: input.options,
      apiVersion: input.apiVersion,
      fetchImpl: input.fetchImpl,
      now: input.now,
    });
    if (
      !current ||
      current.status !== "replying" ||
      current.connectionId !== input.event.connectionId ||
      current.externalId !== input.event.externalId ||
      current.parentExternalId !== input.event.parentExternalId ||
      current.pageId !== input.event.pageId ||
      !renewed ||
      renewed.businessId !== input.event.pageId
    ) {
      throw new Error(
        "The TikTok Comments grant or inbox event changed before send. No reply was posted.",
      );
    }
    providerRequestStarted = true;
    replyId = await replyToTikTokBusinessComment({
      accessToken: renewed.accessToken,
      businessId: renewed.businessId,
      videoId: input.event.parentExternalId,
      commentId: input.event.externalId,
      text: input.text,
      apiVersion: input.apiVersion,
      fetchImpl: input.fetchImpl,
      timeoutMs: input.options.replyTimeoutMs,
    });
  } catch (error) {
    const detail = safeProviderDetail(
      error instanceof Error ? error.message : undefined,
    );
    const definitiveFailure =
      !providerRequestStarted ||
      (error instanceof TikTokCommentsRequestError && error.outcome === "rejected");
    let released = false;
    if (definitiveFailure) {
      try {
        released = Boolean(
          await input.options.engagementStore.releaseReplyClaim(
            input.event.id,
            input.apiKeyId,
          ),
        );
      } catch {
        // Fail closed: an unreleased claim prevents a duplicate public reply.
      }
    }
    input.response.status(502).json({
      ok: false,
      error: {
        code: definitiveFailure
          ? released
            ? "provider_error"
            : "reply_claim_release_failed"
          : "reply_outcome_unknown",
        message:
          definitiveFailure && released
            ? (detail ?? "TikTok rejected the comment reply.")
            : "TikTok did not return a definitive reply outcome. This item stays locked; do not retry until reconciled.",
      },
    });
    return;
  }

  let updated: EngagementEvent | undefined;
  try {
    updated = await input.options.engagementStore.completeReply(
      input.event.id,
      input.apiKeyId,
      replyId,
      input.text,
    );
  } catch {
    // Provider accepted the public reply; leave the row locked on local failure.
  }
  if (!updated) {
    input.response.status(502).json({
      ok: false,
      error: {
        code: "reply_receipt_save_failed",
        message:
          "The TikTok reply succeeded, but its receipt could not be saved. Do not retry; contact support for reconciliation.",
      },
    });
    return;
  }
  input.response.json({ ok: true, event: toPublicEvent(updated) });
}

async function handleTikTokCommentVisibility(input: {
  response: Response;
  event: EngagementEvent;
  apiKeyId: string;
  hidden: boolean;
  options: InboxRouterOptions;
  apiVersion: string;
  fetchImpl: typeof fetch;
  now: () => number;
}): Promise<void> {
  if (
    !input.event.connectionId ||
    !input.event.parentExternalId ||
    !input.event.pageId
  ) {
    input.response.status(409).json({
      ok: false,
      error: {
        code: "comment_target_unavailable",
        message:
          "This TikTok comment has no verified connection, video, or Business Account target.",
      },
    });
    return;
  }
  const ownedConnection = (
    await input.options.connectionsStore.list(input.apiKeyId)
  ).find(
    (connection) =>
      connection.id === input.event.connectionId &&
      connection.provider === TIKTOK_COMMENTS_PROVIDER_ID,
  );
  if (!ownedConnection) {
    input.response.status(409).json({
      ok: false,
      error: {
        code: "no_connection",
        message:
          "Could not resolve this comment to a TikTok Comments connection owned by this API key.",
      },
    });
    return;
  }
  const credentials = await resolveActiveTikTokCommentsCredentials({
    connectionId: input.event.connectionId,
    options: input.options,
    apiVersion: input.apiVersion,
    fetchImpl: input.fetchImpl,
    now: input.now,
  });
  if (!credentials || credentials.businessId !== input.event.pageId) {
    input.response.status(409).json({
      ok: false,
      error: {
        code: "comments_grant_unavailable",
        message:
          "The TikTok Comments grant is unavailable or expired. Reconnect TikTok Comments.",
      },
    });
    return;
  }
  try {
    await setTikTokBusinessCommentHidden({
      accessToken: credentials.accessToken,
      businessId: credentials.businessId,
      videoId: input.event.parentExternalId,
      commentId: input.event.externalId,
      hidden: input.hidden,
      apiVersion: input.apiVersion,
      fetchImpl: input.fetchImpl,
    });
  } catch (error) {
    input.response.status(502).json({
      ok: false,
      error: {
        code: "provider_error",
        message:
          safeProviderDetail(
            error instanceof Error ? error.message : undefined,
          ) ?? "TikTok rejected the visibility change.",
      },
    });
    return;
  }
  let updated: EngagementEvent | undefined;
  try {
    updated = await input.options.engagementStore.setProviderVisibility(
      input.event.id,
      input.apiKeyId,
      input.hidden,
    );
  } catch {
    // Provider state is confirmed; surface the local reconciliation requirement.
  }
  if (!updated) {
    input.response.status(502).json({
      ok: false,
      error: {
        code: "visibility_receipt_save_failed",
        message:
          "TikTok changed the comment visibility, but the local receipt could not be saved. Refresh before taking another action.",
      },
    });
    return;
  }
  input.response.json({ ok: true, event: toPublicEvent(updated) });
}

async function resolveActiveTikTokCommentsCredentials(input: {
  connectionId: string;
  options: InboxRouterOptions;
  apiVersion: string;
  fetchImpl: typeof fetch;
  now: () => number;
}): Promise<TikTokCommentsConnectionCredentials | undefined> {
  const raw = await input.options.connectionsStore.getCredentials(
    input.connectionId,
  );
  const parsed = parseTikTokCommentsConnectionCredentials(raw);
  if (!parsed || parsed.grantState !== "active") return undefined;
  if (hasActiveTikTokCommentsGrant(parsed, input.now() + 60_000)) {
    return parsed;
  }
  if (
    !input.options.tiktokCommentsClientId ||
    !input.options.tiktokCommentsClientSecret
  ) {
    return undefined;
  }
  return refreshTikTokCommentsCredentials({
    credentials: parsed,
    connectionId: input.connectionId,
    clientId: input.options.tiktokCommentsClientId,
    clientSecret: input.options.tiktokCommentsClientSecret,
    connectionsStore: input.options.connectionsStore,
    apiVersion: input.apiVersion,
    fetchImpl: input.fetchImpl,
    now: input.now,
  });
}

type InstagramCommentsActionContext = {
  event: EngagementEvent;
  rawCredentials: Record<string, unknown>;
};

async function handleFacebookMessageReply(input: {
  request: Request;
  response: Response;
  event: EngagementEvent;
  apiKeyId: string;
  text: string;
  options: InboxRouterOptions;
  fetchImpl: typeof fetch;
  graphApiVersion: string;
  timeoutMs: number;
  now: () => number;
}): Promise<void> {
  if (!requireIdempotencyKey(input.request, input.response)) return;
  const body = (input.request.body ?? {}) as Record<string, unknown>;
  if (Object.keys(body).some((key) => key !== "text")) {
    input.response.status(400).json({
      ok: false,
      error: {
        code: "invalid_request",
        message:
          "Facebook Messenger replies accept text only. The recipient is derived from the signed inbound event.",
      },
    });
    return;
  }
  if (input.text.length > FACEBOOK_MESSAGES_TEXT_REPLY_MAX_CHARACTERS) {
    input.response.status(400).json({
      ok: false,
      error: {
        code: "invalid_request",
        message: `Facebook Messenger reply text must be at most ${FACEBOOK_MESSAGES_TEXT_REPLY_MAX_CHARACTERS} characters.`,
      },
    });
    return;
  }
  if (
    !input.event.connectionId ||
    !input.event.authorId ||
    !input.event.pageId
  ) {
    input.response.status(409).json({
      ok: false,
      error: {
        code: "message_recipient_unavailable",
        message:
          "This message has no verified connection, sender, or receiving Page and cannot be replied to.",
      },
    });
    return;
  }
  const ownedConnection = (
    await input.options.connectionsStore.list(input.apiKeyId)
  ).find(
    (connection) =>
      connection.id === input.event.connectionId &&
      connection.provider === "facebook_messages",
  );
  if (!ownedConnection) {
    input.response.status(409).json({
      ok: false,
      error: {
        code: "no_connection",
        message:
          "Could not resolve this message to an active Facebook Messenger connection owned by this API key.",
      },
    });
    return;
  }

  let window = facebookMessagesReplyWindow(input.event, input.now());
  if (!window) {
    input.response.status(409).json({
      ok: false,
      error: {
        code: "message_reply_window_unavailable",
        message:
          "The signed Facebook event has no trustworthy provider-authored timestamp, so the standard reply window cannot be proven.",
      },
    });
    return;
  }
  if (input.now() >= window.expiresAtMs) {
    input.response.status(409).json({
      ok: false,
      error: {
        code: "message_reply_window_expired",
        message:
          "The standard 24-hour Facebook Messenger reply window has expired. No message was sent.",
      },
    });
    return;
  }

  const rawCredentials =
    await input.options.connectionsStore.getCredentials(
      input.event.connectionId,
    );
  const parsedCredentials =
    parseFacebookEngagementConnectionCredentials(rawCredentials);
  const credentials = parsedCredentials
    ? await resolveActiveFacebookEngagementCredentials({
        credentials: parsedCredentials,
        connectionId: input.event.connectionId,
        refreshRequestScope: input.request.apiKeyRecordId&&input.request.apiKeyOwnerUserId ? {keyId:input.request.apiKeyRecordId,keyFingerprint:input.apiKeyId,ownerId:input.request.apiKeyOwnerUserId}:undefined,
        lane: "messages",
        appId: input.options.facebookMessagesAppId,
        appSecret: input.options.facebookMessagesAppSecret,
        graphApiVersion: input.graphApiVersion,
        connectionsStore: input.options.connectionsStore,
        fetchImpl: input.fetchImpl,
        now: input.now,
      })
    : undefined;
  let page = credentials?.pages.find(
    (candidate) => candidate.id === input.event.pageId,
  );
  if (
    !hasActiveFacebookEngagementGrant(
      credentials,
      "messages",
      input.now(),
    ) ||
    !page
  ) {
    input.response.status(409).json({
      ok: false,
      error: {
        code: "messages_grant_unavailable",
        message:
          "The dedicated Facebook Messenger grant is unavailable or expired. Reconnect Messenger before replying.",
      },
    });
    return;
  }

  const claimed = await input.options.engagementStore.claimReply(
    input.event.id,
    input.apiKeyId,
  );
  if (!claimed) {
    const current = await input.options.engagementStore.get(
      input.event.id,
      input.apiKeyId,
    );
    if (!current) {
      input.response.status(404).json({
        ok: false,
        error: { code: "not_found", message: "Engagement event not found" },
      });
      return;
    }
    sendReplyConflict(input.response, current.status);
    return;
  }

  const claimedEvent = await input.options.engagementStore.get(
    input.event.id,
    input.apiKeyId,
  );
  const renewedRawCredentials =
    await input.options.connectionsStore.getCredentials(
      input.event.connectionId,
    );
  const renewedCredentials =
    parseFacebookEngagementConnectionCredentials(renewedRawCredentials);
  const renewedPage = renewedCredentials?.pages.find(
    (candidate) => candidate.id === input.event.pageId,
  );
  const renewedWindow = claimedEvent
    ? facebookMessagesReplyWindow(claimedEvent, input.now())
    : undefined;
  if (
    !claimedEvent ||
    claimedEvent.status !== "replying" ||
    claimedEvent.provider !== input.event.provider ||
    claimedEvent.connectionId !== input.event.connectionId ||
    claimedEvent.pageId !== input.event.pageId ||
    claimedEvent.authorId !== input.event.authorId ||
    !hasActiveFacebookEngagementGrant(
      renewedCredentials,
      "messages",
      input.now(),
    ) ||
    !renewedPage ||
    !renewedWindow ||
    input.now() >= renewedWindow.expiresAtMs
  ) {
    let released = false;
    try {
      released = Boolean(
        await input.options.engagementStore.releaseReplyClaim(
          input.event.id,
          input.apiKeyId,
        ),
      );
    } catch {
      // A failed release remains locked to prevent a write after state drift.
    }
    input.response.status(409).json({
      ok: false,
      error: {
        code: released
          ? "message_reply_state_changed"
          : "message_reply_state_changed_locked",
        message: released
          ? "The Facebook Messenger grant, event, or response window changed before send. No message was sent; refresh and retry."
          : "The Facebook Messenger grant, event, or response window changed before send and the safety claim could not be released. No message was sent; reconcile the Inbox item before retrying.",
      },
    });
    return;
  }
  page = renewedPage;
  window = renewedWindow;

  const result = await sendFacebookTextMessage({
    pageId: page.id,
    recipientPsid: input.event.authorId,
    pageAccessToken: page.accessToken,
    text: input.text,
    graphApiVersion: input.graphApiVersion,
    fetchImpl: input.fetchImpl,
    timeoutMs: input.timeoutMs,
  });
  if (result.status !== "confirmed" || !result.messageId) {
    let released = false;
    if (result.status === "rejected") {
      try {
        released = Boolean(
          await input.options.engagementStore.releaseReplyClaim(
            input.event.id,
            input.apiKeyId,
          ),
        );
      } catch {
        // A failed release remains locked to prevent a duplicate message.
      }
    }
    input.response.status(502).json({
      ok: false,
      error: {
        code:
          result.status === "outcome_unknown"
            ? "provider_reply_outcome_unknown"
            : released
              ? "provider_error"
              : "provider_error_reply_locked",
        message:
          result.status === "outcome_unknown"
            ? "The Facebook Messenger send outcome is unknown and this item stays locked. Do not retry; verify the conversation natively."
            : released
              ? (safeProviderDetail(result.error) ??
                "Facebook rejected the message reply.")
              : "Facebook rejected the message, but its safety claim could not be released. Do not retry until storage is reconciled.",
      },
    });
    return;
  }

  const updated = await input.options.engagementStore.completeMessageReply(
    input.event.id,
    input.apiKeyId,
    fingerprintFacebookValue(result.messageId),
    input.text,
  );
  if (!updated) {
    input.response.status(502).json({
      ok: false,
      error: {
        code: "reply_receipt_save_failed",
        message:
          "Facebook accepted the message, but its receipt could not be saved. This item stays locked; do not retry.",
      },
    });
    return;
  }
  input.response.json({
    ok: true,
    event: toPublicEvent(updated),
    replyWindow: {
      anchor: new Date(window.anchorMs).toISOString(),
      expiresAt: new Date(window.expiresAtMs).toISOString(),
    },
  });
}

async function handleInstagramMessageReply(input: {
  request: Request;
  response: Response;
  event: EngagementEvent;
  apiKeyId: string;
  text: string;
  options: InboxRouterOptions;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  now: () => number;
}): Promise<void> {
  const idempotencyKey = requireIdempotencyKey(
    input.request,
    input.response,
  );
  if (!idempotencyKey) return;
  if (input.text.length > INSTAGRAM_MESSAGES_TEXT_REPLY_MAX_CHARACTERS) {
    input.response.status(400).json({
      ok: false,
      error: {
        code: "invalid_request",
        message: `Instagram message reply text must be at most ${INSTAGRAM_MESSAGES_TEXT_REPLY_MAX_CHARACTERS} characters.`,
      },
    });
    return;
  }
  const body = (input.request.body ?? {}) as Record<string, unknown>;
  if (Object.keys(body).some((key) => key !== "text")) {
    input.response.status(400).json({
      ok: false,
      error: {
        code: "invalid_request",
        message:
          "Instagram message replies accept only text. The recipient is derived from the signed inbound event.",
      },
    });
    return;
  }
  if (
    !input.event.connectionId ||
    !input.event.authorId ||
    !input.event.pageId
  ) {
    input.response.status(409).json({
      ok: false,
      error: {
        code: "message_recipient_unavailable",
        message:
          "This message has no verified connection, sender, or receiving account and cannot be replied to.",
      },
    });
    return;
  }
  const ownedConnection = (
    await input.options.connectionsStore.list(input.apiKeyId)
  ).find(
    (connection) =>
      connection.id === input.event.connectionId &&
      connection.provider === "instagram_messages",
  );
  if (!ownedConnection) {
    input.response.status(409).json({
      ok: false,
      error: {
        code: "no_connection",
        message:
          "Could not resolve this message to an active Instagram Messages connection owned by this API key.",
      },
    });
    return;
  }

  const recipientFingerprint = fingerprintInstagramMessagesSendValue(
    input.event.authorId,
  );
  let gate;
  try {
    gate = await input.options.instagramMessagesOperationStore.claim({
      connectionId: input.event.connectionId,
      operation: "send",
      ownerId: deriveInstagramMessagesFenceOwnerId([
        "message_send",
        input.apiKeyId,
        input.event.connectionId,
        input.event.id,
        idempotencyKey,
      ]),
      expectedApiKeyFingerprint: input.apiKeyId,
    });
  } catch {
    input.response.status(503).json({
      ok: false,
      error: {
        code: "message_send_fence_unavailable",
        message:
          "The Instagram Messages safety fence is unavailable. No message was sent; retry after storage recovers.",
      },
    });
    return;
  }
  if (gate.kind === "scope_mismatch") {
    input.response.status(409).json({
      ok: false,
      error: {
        code: "connection_ownership_changed",
        message:
          "The Instagram Messages connection changed before this reply could be reserved.",
      },
    });
    return;
  }
  if (gate.kind === "blocked") {
    input.response.status(409).json({
      ok: false,
      error: {
        code:
          gate.blockingOperation === "send"
            ? "message_send_locked"
            : "connection_messages_locked",
        message:
          gate.blockingOperation === "send"
            ? "Another reply on this Instagram Messages connection is in progress. Retry only with the original Idempotency-Key after it settles."
            : "Instagram Messages activation, reconciliation, or deletion is in progress. No message was sent; retry shortly.",
      },
    });
    return;
  }

  // Renew while the connection fence excludes activation/deletion/other sends,
  // before the send ledger fingerprints the current dedicated token.
  try {
    const currentEvent = await input.options.engagementStore.get(input.event.id, input.apiKeyId);
    const currentWindow = currentEvent && instagramMessagesReplyWindow(currentEvent);
    // Completed/locked receipts and invalid reply windows are handled by the
    // ledger without touching the provider token on an idempotent replay.
    if (currentEvent?.status === "new" && currentWindow && input.now() < currentWindow.expiresAtMs) {
      await resolveInstagramMessagesCredentials({
      connectionId: input.event.connectionId,
      expectedApiKeyId: input.apiKeyId,
      expectedInstagramUserId: input.event.pageId,
      connectionsStore: input.options.connectionsStore,
      operationStore: input.options.instagramMessagesOperationStore,
      reservation: gate.reservation,
      apiVersion: input.options.instagramMessagesApiVersion,
      fetchImpl: input.fetchImpl,
      timeoutMs: input.timeoutMs,
      now: input.now,
      });
    }
  } catch (error) {
    try { await input.options.instagramMessagesOperationStore.release(gate.reservation); }
    catch { /* No send ledger claim/provider message exists; the lease expires. */ }
    const reconnect = error instanceof InstagramMessagesRenewalError && error.reason !== "unavailable";
    input.response.status(reconnect ? 409 : 503).json({
      ok: false,
      error: {
        code: reconnect ? "messages_grant_unavailable" : "messages_renewal_unavailable",
        message: reconnect
          ? "The dedicated Instagram Messages grant changed or requires reconnect. No message was sent."
          : "Instagram Messages token renewal could not be confirmed. No message was sent; retry after it recovers.",
      },
    });
    return;
  }

  let claim;
  try {
    claim = await input.options.instagramMessagesSendStore.claim({
      reservation: gate.reservation,
      apiKeyFingerprint: input.apiKeyId,
      engagementEventId: input.event.id,
      recipientFingerprint,
      idempotencyKey,
      requestFingerprint: fingerprintInstagramMessagesSendRequest([
        "instagram_message_send",
        input.event.connectionId,
        input.event.id,
        recipientFingerprint,
        input.text,
      ]),
    });
  } catch {
    // The claim RPC may have committed before a delayed/lost response. Keep
    // the fence retryable so no second provider edge can assume it failed.
    await deferMessagesSendFence(input.options, gate.reservation);
    input.response.status(503).json({
      ok: false,
      error: {
        code: "message_send_store_unavailable",
        message:
          "The durable message-send ledger is unavailable. No message was sent; retry after storage recovers.",
      },
    });
    return;
  }
  if (claim.kind !== "claimed") {
    await sendInstagramMessageClaimResult({ ...input, claim });
    return;
  }

  let freshEvent: EngagementEvent | undefined;
  let rawCredentials: Record<string, unknown> | undefined;
  try {
    [freshEvent, rawCredentials] = await Promise.all([
      input.options.engagementStore.get(input.event.id, input.apiKeyId),
      input.options.connectionsStore.getCredentials(input.event.connectionId),
    ]);
  } catch {
    await deferMessagesSendFence(input.options, gate.reservation);
    sendMessageLocalLock(input.response, "message_send_preflight_unavailable");
    return;
  }
  const credentials = parseInstagramMessagesConnectionCredentials(
    rawCredentials,
  );
  if (
    !freshEvent ||
    freshEvent.connectionId !== input.event.connectionId ||
    freshEvent.authorId !== input.event.authorId ||
    freshEvent.pageId !== input.event.pageId
  ) {
    await rejectInstagramMessageBeforeProvider({
      ...input,
      reservation: gate.reservation,
      action: claim.action,
      errorCode: "message_event_scope_changed",
      statusCode: 409,
      message:
        "The signed message event changed before the reply boundary. No message was sent.",
    });
    return;
  }
  const replyWindow = instagramMessagesReplyWindow(freshEvent);
  if (!replyWindow) {
    await rejectInstagramMessageBeforeProvider({
      ...input,
      reservation: gate.reservation,
      action: claim.action,
      errorCode: "message_reply_window_unavailable",
      statusCode: 409,
      message:
        "This message has no valid provider-authored timestamp, so the standard reply window cannot be proven. No message was sent.",
    });
    return;
  }
  const claimedReplyWindowAnchorMs = Date.parse(
    claim.action.replyWindowAnchor,
  );
  const claimedReplyWindowExpiresAtMs = Date.parse(
    claim.action.replyWindowExpiresAt,
  );
  if (
    !Number.isFinite(claimedReplyWindowAnchorMs) ||
    claimedReplyWindowAnchorMs !== replyWindow.anchorMs ||
    !Number.isFinite(claimedReplyWindowExpiresAtMs) ||
    claimedReplyWindowExpiresAtMs !== replyWindow.expiresAtMs
  ) {
    await rejectInstagramMessageBeforeProvider({
      ...input,
      reservation: gate.reservation,
      action: claim.action,
      errorCode: "message_reply_window_binding_changed",
      statusCode: 409,
      message:
        "The stored reply-window receipt changed before sending. No message was sent.",
    });
    return;
  }
  if (input.now() >= replyWindow.expiresAtMs) {
    await rejectInstagramMessageBeforeProvider({
      ...input,
      reservation: gate.reservation,
      action: claim.action,
      errorCode: "message_reply_window_expired",
      statusCode: 409,
      message:
        "The standard 24-hour Instagram reply window has expired. No message was sent.",
    });
    return;
  }
  if (
    !credentials ||
    !hasActiveInstagramMessagesGrant(credentials, input.now()) ||
    credentials.instagramUserId !== freshEvent.pageId ||
    !credentials.messagesAccessToken ||
    fingerprintInstagramMessagesSendValue(
      credentials.messagesAccessToken,
    ) !== claim.action.tokenFingerprint
  ) {
    await rejectInstagramMessageBeforeProvider({
      ...input,
      reservation: gate.reservation,
      action: claim.action,
      errorCode: "messages_grant_unavailable",
      statusCode: 409,
      message:
        "This account has no active dedicated Instagram Messages grant. Reconnect Messages; no message was sent.",
    });
    return;
  }

  let renewed = false;
  try {
    renewed = await input.options.instagramMessagesSendStore.renew({
      reservation: gate.reservation,
      actionId: claim.action.id,
      apiKeyFingerprint: input.apiKeyId,
      engagementEventId: input.event.id,
    });
  } catch {
    // A storage error is indistinguishable from a lost current fence.
  }
  if (!renewed) {
    await deferMessagesSendFence(input.options, gate.reservation);
    input.response.status(409).json({
      ok: false,
      error: {
        code: "message_send_fenced",
        message:
          "This reply lost its current connection, action, or reply-window fence. No message was sent; do not change keys until the claim is reconciled.",
      },
    });
    return;
  }

  let providerResult: Awaited<ReturnType<typeof sendInstagramTextMessage>>;
  try {
    providerResult = await sendInstagramTextMessage({
      accessToken: credentials.messagesAccessToken,
      instagramUserId: credentials.instagramUserId,
      recipientId: freshEvent.authorId!,
      text: input.text,
      apiVersion: input.options.instagramMessagesApiVersion,
      fetchImpl: input.fetchImpl,
      timeoutMs: input.timeoutMs,
    });
  } catch {
    // Once the provider helper owns the external edge, an unexpected failure
    // is conservatively ambiguous. Lock the action instead of risking a retry.
    providerResult = { status: "outcome_unknown" };
  }
  if (providerResult.status === "rejected") {
    const rejected = await safeFinishMessagesSend(
      input.options.instagramMessagesSendStore,
      {
        reservation: gate.reservation,
        actionId: claim.action.id,
        apiKeyFingerprint: input.apiKeyId,
        status: "rejected",
        providerHttpStatus: providerResult.httpStatus,
        errorCode: "provider_rejected",
      },
    );
    if (!rejected) {
      await deferMessagesSendFence(input.options, gate.reservation);
      sendMessageLocalLock(input.response, "message_rejection_save_failed");
      return;
    }
    input.response.status(502).json({
      ok: false,
      error: {
        code: "provider_error",
        message:
          "Instagram definitively rejected the message. Correct the connection or request before using a new Idempotency-Key.",
      },
      send: toPublicInstagramMessagesSendAction(rejected),
    });
    return;
  }
  if (providerResult.status === "outcome_unknown") {
    const unknown = await safeFinishMessagesSend(
      input.options.instagramMessagesSendStore,
      {
        reservation: gate.reservation,
        actionId: claim.action.id,
        apiKeyFingerprint: input.apiKeyId,
        status: "outcome_unknown",
        ...(providerResult.httpStatus === undefined
          ? {}
          : { providerHttpStatus: providerResult.httpStatus }),
        errorCode: "provider_message_outcome_unknown",
      },
    );
    if (!unknown) {
      await deferMessagesSendFence(input.options, gate.reservation);
    }
    input.response.status(502).json({
      ok: false,
      error: {
        code: "provider_message_outcome_unknown",
        message:
          "Instagram's message outcome is unknown. This event stays locked; do not retry with this or another key. Verify the native conversation and reconcile the receipt.",
      },
      ...(unknown
        ? { send: toPublicInstagramMessagesSendAction(unknown) }
        : {}),
    });
    return;
  }

  const receiptFingerprint = fingerprintInstagramMessagesSendValue(
    providerResult.messageId,
  );
  const confirmed = await safeFinishMessagesSend(
    input.options.instagramMessagesSendStore,
    {
      reservation: gate.reservation,
      actionId: claim.action.id,
      apiKeyFingerprint: input.apiKeyId,
      status: "confirmed",
      providerReceiptFingerprint: receiptFingerprint,
      providerHttpStatus: providerResult.httpStatus,
      replyText: input.text,
    },
  );
  if (!confirmed) {
    await safeFinishMessagesSend(input.options.instagramMessagesSendStore, {
      reservation: gate.reservation,
      actionId: claim.action.id,
      apiKeyFingerprint: input.apiKeyId,
      status: "outcome_unknown",
      providerHttpStatus: providerResult.httpStatus,
      errorCode: "message_local_completion_failed",
    });
    await deferMessagesSendFence(input.options, gate.reservation);
    input.response.status(502).json({
      ok: false,
      error: {
        code: "message_receipt_save_failed",
        message:
          "Instagram confirmed the message, but its complete local receipt could not be acknowledged. Do not retry; verify the native conversation and reconcile storage.",
      },
    });
    return;
  }
  const updated = await input.options.engagementStore.get(
    input.event.id,
    input.apiKeyId,
  );
  if (!updated) {
    input.response.status(502).json({
      ok: false,
      error: {
        code: "message_receipt_read_failed",
        message:
          "Instagram confirmed the message and its send receipt, but the inbox event could not be reloaded. Do not retry.",
      },
      send: toPublicInstagramMessagesSendAction(confirmed),
    });
    return;
  }
  input.response.json({
    ok: true,
    event: toPublicEvent(updated),
    send: toPublicInstagramMessagesSendAction(confirmed),
  });
}

async function sendInstagramMessageClaimResult(input: {
  response: Response;
  event: EngagementEvent;
  apiKeyId: string;
  options: InboxRouterOptions;
  claim: Exclude<
    Awaited<ReturnType<InstagramMessagesSendStore["claim"]>>,
    { kind: "claimed" }
  >;
}): Promise<void> {
  const { claim, response } = input;
  if (claim.kind === "mismatch") {
    response.status(409).json({
      ok: false,
      error: {
        code: "idempotency_key_reused",
        message:
          "This Idempotency-Key is already bound to a different Instagram message reply.",
      },
      send: toPublicInstagramMessagesSendAction(claim.action),
    });
    return;
  }
  if (claim.kind === "replay") {
    if (claim.action.status === "confirmed") {
      const current = await input.options.engagementStore.get(
        input.event.id,
        input.apiKeyId,
      );
      response.json({
        ok: true,
        ...(current ? { event: toPublicEvent(current) } : {}),
        send: toPublicInstagramMessagesSendAction(claim.action),
        replayed: true,
      });
      return;
    }
    if (claim.action.status === "rejected") {
      response.status(409).json({
        ok: false,
        error: {
          code: "message_send_rejected",
          message:
            "This idempotent message reply was definitively rejected. Correct the issue before using a new key.",
        },
        send: toPublicInstagramMessagesSendAction(claim.action),
      });
      return;
    }
    response.status(409).json({
      ok: false,
      error: {
        code: "message_send_locked",
        message:
          "This message reply is in progress or has an unknown outcome. Do not retry; verify it natively and reconcile the action.",
      },
      send: toPublicInstagramMessagesSendAction(claim.action),
    });
    return;
  }
  if (claim.kind === "target_conflict") {
    response.status(409).json({
      ok: false,
      error: {
        code:
          claim.action.status === "confirmed"
            ? "already_replied"
            : "message_send_locked",
        message:
          claim.action.status === "confirmed"
            ? "This inbound Instagram message already has a confirmed app reply."
            : "This inbound Instagram message has a send in progress or an unknown outcome. Do not retry with another key.",
      },
      send: toPublicInstagramMessagesSendAction(claim.action),
    });
    return;
  }
  if (claim.kind === "window_unavailable") {
    response.status(409).json({
      ok: false,
      error: {
        code: "message_reply_window_unavailable",
        message:
          "This message has no valid provider-authored timestamp, so the standard reply window cannot be proven. No message was sent.",
      },
    });
    return;
  }
  if (claim.kind === "window_expired") {
    response.status(409).json({
      ok: false,
      error: {
        code: "message_reply_window_expired",
        message:
          "The standard 24-hour Instagram reply window has expired. No message was sent.",
      },
    });
    return;
  }
  if (claim.kind === "grant_unavailable") {
    response.status(409).json({
      ok: false,
      error: {
        code: "messages_grant_unavailable",
        message:
          "This account has no active dedicated Instagram Messages grant. Reconnect Messages; no message was sent.",
      },
    });
    return;
  }
  if (claim.kind === "event_not_actionable") {
    const current = await input.options.engagementStore.get(
      input.event.id,
      input.apiKeyId,
    );
    if (current) {
      sendReplyConflict(response, current.status);
      return;
    }
  }
  response.status(409).json({
    ok: false,
    error: {
      code:
        claim.kind === "scope_mismatch"
          ? "message_event_scope_changed"
          : "message_send_fenced",
      message:
        "The Instagram message event or its current send fence changed. No message was sent; refresh the inbox before retrying.",
    },
  });
}

async function rejectInstagramMessageBeforeProvider(input: {
  response: Response;
  options: InboxRouterOptions;
  apiKeyId: string;
  reservation: InstagramMessagesFenceReservation;
  action: InstagramMessagesSendAction;
  errorCode: string;
  statusCode: number;
  message: string;
}): Promise<void> {
  const rejected = await safeFinishMessagesSend(
    input.options.instagramMessagesSendStore,
    {
      reservation: input.reservation,
      actionId: input.action.id,
      apiKeyFingerprint: input.apiKeyId,
      status: "rejected",
      errorCode: input.errorCode,
    },
  );
  if (!rejected) {
    await deferMessagesSendFence(input.options, input.reservation);
    sendMessageLocalLock(input.response, input.errorCode);
    return;
  }
  input.response.status(input.statusCode).json({
    ok: false,
    error: { code: input.errorCode, message: input.message },
    send: toPublicInstagramMessagesSendAction(rejected),
  });
}

async function safeFinishMessagesSend(
  store: InstagramMessagesSendStore,
  input: Parameters<InstagramMessagesSendStore["finish"]>[0],
): Promise<InstagramMessagesSendAction | undefined> {
  try {
    return await store.finish(input);
  } catch {
    return undefined;
  }
}

async function deferMessagesSendFence(
  options: InboxRouterOptions,
  reservation: InstagramMessagesFenceReservation,
): Promise<void> {
  try {
    await options.instagramMessagesOperationStore.defer(reservation);
  } catch {
    // Retaining the active lease is safer than enabling a second provider edge.
  }
}

function sendMessageLocalLock(response: Response, errorCode: string): void {
  response.status(503).json({
    ok: false,
    error: {
      code: "message_send_locked",
      message: `No safe completion receipt was stored (${errorCode}). The message action remains locked; do not retry until storage is reconciled.`,
    },
  });
}

function toPublicInstagramMessagesSendAction(
  action: InstagramMessagesSendAction,
) {
  return {
    id: action.id,
    status: action.status,
    replyWindowAnchor: action.replyWindowAnchor,
    replyWindowExpiresAt: action.replyWindowExpiresAt,
    ...(action.providerReceiptFingerprint
      ? { providerReceiptFingerprint: action.providerReceiptFingerprint }
      : {}),
    ...(action.providerHttpStatus === undefined
      ? {}
      : { providerHttpStatus: action.providerHttpStatus }),
    ...(action.errorCode ? { errorCode: action.errorCode } : {}),
    createdAt: action.createdAt,
    updatedAt: action.updatedAt,
    ...(action.completedAt ? { completedAt: action.completedAt } : {}),
  };
}

async function resolveInstagramCommentsActionContext(
  id: string,
  apiKeyId: string,
  options: InboxRouterOptions,
  response: Response,
): Promise<InstagramCommentsActionContext | undefined> {
  const event = await options.engagementStore.get(id, apiKeyId);
  if (!event) {
    response.status(404).json({
      ok: false,
      error: { code: "not_found", message: "Engagement event not found" },
    });
    return undefined;
  }
  if (
    event.provider !== "instagram_comments" ||
    event.platform !== "instagram" ||
    event.eventType !== "comment"
  ) {
    response.status(400).json({
      ok: false,
      error: {
        code: "not_supported",
        message:
          "Native moderation is available only for standalone Instagram Comments events.",
      },
    });
    return undefined;
  }
  if (!event.connectionId) {
    response.status(400).json({
      ok: false,
      error: {
        code: "no_connection",
        message: "This event is not linked to its Comments connection.",
      },
    });
    return undefined;
  }
  const ownedConnection = (await options.connectionsStore.list(apiKeyId)).find(
    (connection) =>
      connection.id === event.connectionId &&
      connection.provider === "instagram_comments",
  );
  if (!ownedConnection) {
    response.status(400).json({
      ok: false,
      error: {
        code: "no_connection",
        message:
          "Could not resolve this event to an active Instagram Comments connection owned by this API key.",
      },
    });
    return undefined;
  }
  const rawCredentials = await options.connectionsStore.getCredentials(
    event.connectionId,
  );
  const credentials = parseInstagramConnectionCredentials(rawCredentials);
  if (
    !rawCredentials ||
    !hasActiveInstagramCommentsGrant(credentials) ||
    credentials?.instagramUserId !== event.pageId ||
    !credentials?.commentsAccessToken
  ) {
    response.status(400).json({
      ok: false,
      error: {
        code: "no_connection",
        message:
          "This account has no active dedicated Instagram Comments grant. Reconnect Instagram Comments.",
      },
    });
    return undefined;
  }
  return { event, rawCredentials };
}

async function handleInstagramCommentReply(input: {
  request: Request;
  response: Response;
  event: EngagementEvent;
  apiKeyId: string;
  text: string;
  options: InboxRouterOptions;
  instagramApiVersion: string;
  instagramFetchImpl: typeof fetch;
  replyTimeoutMs: number;
}): Promise<void> {
  const idempotencyKey = requireIdempotencyKey(
    input.request,
    input.response,
  );
  if (!idempotencyKey) return;
  const targetFingerprint = fingerprintInstagramCommentModerationTarget(
    input.event.externalId,
  );
  const claim = await claimModerationActionOrRespond(
    input.options.moderationActionStore,
    {
      apiKeyFingerprint: input.apiKeyId,
      connectionId: input.event.connectionId!,
      engagementEventId: input.event.id,
      operation: "reply_create",
      targetFingerprint,
      idempotencyKey,
      requestFingerprint: fingerprintInstagramCommentModerationRequest([
        "reply_create",
        input.event.id,
        targetFingerprint,
        input.text,
      ]),
    },
    input.response,
  );
  if (!claim) return;
  if (
    await sendClaimReplayOrConflict(
      claim,
      input.event,
      input.options.engagementStore,
      input.apiKeyId,
      input.response,
    )
  ) {
    return;
  }

  const rawCredentials = await input.options.connectionsStore.getCredentials(
    input.event.connectionId!,
  );
  const credentials = parseInstagramConnectionCredentials(rawCredentials);
  if (
    !rawCredentials ||
    !hasActiveInstagramCommentsGrant(credentials) ||
    credentials?.instagramUserId !== input.event.pageId ||
    !credentials?.commentsAccessToken
  ) {
    const released = await finishRejected(
      claim.action,
      input.options.moderationActionStore,
      undefined,
      "comments_grant_unavailable",
    );
    if (!released) {
      sendReplyStorageLock(input.response);
      return;
    }
    input.response.status(400).json({
      ok: false,
      error: {
        code: "no_connection",
        message:
          "This account has no active dedicated Instagram Comments grant. Reconnect Instagram Comments.",
      },
    });
    return;
  }

  const replyClaim = await input.options.engagementStore.claimReply(
    input.event.id,
    input.apiKeyId,
  );
  if (!replyClaim) {
    const ledgerReleased = await finishRejected(
      claim.action,
      input.options.moderationActionStore,
      undefined,
      "event_not_actionable",
    );
    if (!ledgerReleased) {
      sendReplyStorageLock(input.response);
      return;
    }
    const current = await input.options.engagementStore.get(
      input.event.id,
      input.apiKeyId,
    );
    if (!current) {
      input.response.status(404).json({
        ok: false,
        error: { code: "not_found", message: "Engagement event not found" },
      });
      return;
    }
    sendReplyConflict(input.response, current.status);
    return;
  }

  let accessToken: string | undefined;
  try {
    accessToken = await resolveInstagramCommentsAccessToken(
      rawCredentials,
      input.event.connectionId!,
      {
        connectionsStore: input.options.connectionsStore,
        fetchImpl: input.instagramFetchImpl,
      },
    );
  } catch (error) {
    await rejectInstagramReplyBeforeWrite(input, claim.action, error);
    return;
  }
  if (!accessToken) {
    await rejectInstagramReplyBeforeWrite(input, claim.action);
    return;
  }
  if (
    !(await renewModerationActionOrRespond(
      claim.action,
      input.options.moderationActionStore,
      input.response,
    ))
  ) {
    return;
  }

  let providerResult: { id: string; providerHttpStatus: number };
  try {
    providerResult = await postInstagramCommentReply({
      commentId: input.event.externalId,
      accessToken,
      text: input.text,
      apiVersion: input.instagramApiVersion,
      fetchImpl: input.instagramFetchImpl,
      timeoutMs: input.replyTimeoutMs,
    });
  } catch (error) {
    const definitive =
      error instanceof ProviderReplyError && error.definitiveFailure;
    if (definitive) {
      const eventReleased = await safeReleaseReplyClaim(
        input.options.engagementStore,
        input.event.id,
        input.apiKeyId,
      );
      const actionReleased = await finishRejected(
        claim.action,
        input.options.moderationActionStore,
        error.providerHttpStatus,
        "provider_rejected",
      );
      if (eventReleased && actionReleased) {
        input.response.status(502).json({
          ok: false,
          error: {
            code: "provider_error",
            message:
              safeProviderDetail(error.message) ??
              "Instagram rejected the comment reply.",
          },
        });
      } else {
        sendReplyStorageLock(input.response);
      }
      return;
    }
    await markOutcomeUnknown(
      claim.action,
      input.options.moderationActionStore,
      error instanceof ProviderReplyError
        ? error.providerHttpStatus
        : undefined,
      "provider_reply_outcome_unknown",
    );
    input.response.status(502).json({
      ok: false,
      error: {
        code: "provider_reply_outcome_unknown",
        message:
          "The provider reply outcome is unknown and this item stays locked. Do not retry; verify the comment natively, then contact support for reconciliation.",
      },
    });
    return;
  }

  const replyFingerprint = fingerprintInstagramCommentModerationTarget(
    providerResult.id,
  );
  let updated: EngagementEvent | undefined;
  try {
    updated = await input.options.engagementStore.completeReply(
      input.event.id,
      input.apiKeyId,
      providerResult.id,
      input.text,
      replyFingerprint,
    );
  } catch {
    // Provider write already succeeded. The row and action remain locked.
  }
  if (!updated) {
    await markOutcomeUnknown(
      claim.action,
      input.options.moderationActionStore,
      providerResult.providerHttpStatus,
      "reply_local_completion_failed",
    );
    sendLocalCompletionFailure(input.response, "reply");
    return;
  }
  const completed = await finishConfirmed(
    claim.action,
    input.options.moderationActionStore,
    providerResult.providerHttpStatus,
    replyFingerprint,
  );
  if (!completed) {
    sendLocalCompletionFailure(input.response, "reply");
    return;
  }
  input.response.json({
    ok: true,
    event: toPublicEvent(updated),
    moderation: toPublicModerationAction(completed),
  });
}

async function rejectInstagramReplyBeforeWrite(
  input: Parameters<typeof handleInstagramCommentReply>[0],
  action: InstagramCommentModerationAction,
  error?: unknown,
): Promise<void> {
  const eventReleased = await safeReleaseReplyClaim(
    input.options.engagementStore,
    input.event.id,
    input.apiKeyId,
  );
  const actionReleased = await finishRejected(
    action,
    input.options.moderationActionStore,
    undefined,
    "comments_token_unavailable",
  );
  if (!eventReleased || !actionReleased) {
    sendReplyStorageLock(input.response);
    return;
  }
  input.response.status(502).json({
    ok: false,
    error: {
      code: "provider_error",
      message:
        safeProviderDetail(error instanceof Error ? error.message : undefined) ??
        "The dedicated Instagram Comments token could not be prepared.",
    },
  });
}

async function safeReleaseReplyClaim(
  store: EngagementStore,
  eventId: string,
  apiKeyId: string,
): Promise<boolean> {
  try {
    return Boolean(await store.releaseReplyClaim(eventId, apiKeyId));
  } catch {
    return false;
  }
}

function sendReplyStorageLock(response: Response): void {
  response.status(502).json({
    ok: false,
    error: {
      code: "provider_error_reply_locked",
      message:
        "The reply was not sent, but its safety claim could not be released. Do not retry until storage is reconciled.",
    },
  });
}

async function sendClaimReplayOrConflict(
  claim: ClaimInstagramCommentModerationActionResult,
  event: EngagementEvent,
  engagementStore: EngagementStore,
  apiKeyId: string,
  response: Response,
): Promise<boolean> {
  if (claim.kind === "claimed") return false;
  if (claim.kind === "mismatch") {
    response.status(409).json({
      ok: false,
      error: {
        code: "idempotency_key_reused",
        message:
          "This Idempotency-Key is already bound to a different moderation request.",
      },
    });
    return true;
  }
  if (claim.kind === "replay" && claim.action.status === "confirmed") {
    const current = await engagementStore.get(event.id, apiKeyId);
    const currentEvent = current ?? event;
    const superseded =
      (claim.action.operation === "visibility_set" &&
        currentEvent.providerHidden !== claim.action.desiredHidden) ||
      (claim.action.operation === "reply_create" &&
        Boolean(currentEvent.replyDeletedAt));
    if (superseded) {
      response.status(409).json({
        ok: false,
        error: {
          code: "moderation_action_superseded",
          message:
            "This moderation action was confirmed earlier, but a later action changed its result. No provider write was retried; use the current event state.",
        },
        event: toPublicEvent(currentEvent),
        moderation: toPublicModerationAction(claim.action),
        replayed: true,
        superseded: true,
      });
      return true;
    }
    response.json({
      ok: true,
      event: toPublicEvent(currentEvent),
      moderation: toPublicModerationAction(claim.action),
      replayed: true,
    });
    return true;
  }
  if (claim.action.status === "rejected") {
    response.status(409).json({
      ok: false,
      error: {
        code: "moderation_action_rejected",
        message:
          "This idempotent moderation request was definitively rejected. Use a new key only after correcting the request or connection.",
      },
      moderation: toPublicModerationAction(claim.action),
    });
    return true;
  }
  if (claim.action.status === "confirmed") {
    response.status(409).json({
      ok: false,
      error: {
        code: "moderation_action_already_confirmed",
        message:
          "A non-idempotent moderation action for this provider target is already confirmed.",
      },
      moderation: toPublicModerationAction(claim.action),
    });
    return true;
  }
  response.status(409).json({
    ok: false,
    error: {
      code: "moderation_action_locked",
      message:
        "A moderation action is in progress or has an unknown outcome. Do not retry or change keys until it is reconciled.",
    },
    moderation: toPublicModerationAction(claim.action),
  });
  return true;
}

async function claimModerationActionOrRespond(
  store: InstagramCommentModerationStore,
  input: ClaimInstagramCommentModerationActionInput,
  response: Response,
): Promise<ClaimInstagramCommentModerationActionResult | undefined> {
  try {
    return await store.claim(input);
  } catch (error) {
    if (error instanceof InstagramCommentConnectionUnavailableError) {
      response.status(409).json({
        ok: false,
        error: {
          code: "connection_unavailable",
          message:
            "This Instagram Comments connection changed or was revoked. No provider action was attempted; refresh or reconnect before retrying.",
        },
      });
      return undefined;
    }
    if (!(error instanceof InstagramCommentConnectionDeletingError)) {
      throw error;
    }
    response.status(409).json({
      ok: false,
      error: {
        code: "connection_deleting",
        message:
          "This Instagram Comments connection is being deleted. No provider action was attempted; refresh your connections before retrying.",
      },
    });
    return undefined;
  }
}

async function renewModerationActionOrRespond(
  action: InstagramCommentModerationAction,
  store: InstagramCommentModerationStore,
  response: Response,
): Promise<boolean> {
  try {
    const renewed = await store.renew({
      actionId: action.id,
      apiKeyFingerprint: action.apiKeyFingerprint,
      connectionId: action.connectionId,
      engagementEventId: action.engagementEventId,
    });
    if (renewed) return true;
    response.status(409).json({
      ok: false,
      error: {
        code: "moderation_action_fenced",
        message:
          "This moderation action lost its current connection fence. No provider action was attempted; refresh before retrying.",
      },
    });
    return false;
  } catch {
    response.status(503).json({
      ok: false,
      error: {
        code: "moderation_fence_unavailable",
        message:
          "The moderation safety fence could not be renewed. No provider action was attempted; retry after storage recovers.",
      },
    });
    return false;
  }
}

async function rejectBeforeProviderWrite(
  action: InstagramCommentModerationAction,
  store: InstagramCommentModerationStore,
  response: Response,
  errorCode: string,
  error?: unknown,
): Promise<void> {
  const rejected = await finishRejected(action, store, undefined, errorCode);
  if (!rejected) {
    response.status(502).json({
      ok: false,
      error: {
        code: "moderation_action_locked",
        message:
          "No provider write was attempted, but the safety claim could not be released. Do not retry until storage is reconciled.",
      },
    });
    return;
  }
  response.status(502).json({
    ok: false,
    error: {
      code: errorCode,
      message:
        safeProviderDetail(error instanceof Error ? error.message : undefined) ??
        "The dedicated Instagram Comments token could not be prepared.",
    },
    moderation: toPublicModerationAction(rejected),
  });
}

async function finishProviderFailure(
  action: InstagramCommentModerationAction,
  store: InstagramCommentModerationStore,
  response: Response,
  error: unknown,
  label: string,
): Promise<void> {
  const providerError =
    error instanceof ProviderReplyError ? error : undefined;
  if (providerError?.definitiveFailure) {
    const rejected = await finishRejected(
      action,
      store,
      providerError.providerHttpStatus,
      "provider_rejected",
    );
    if (!rejected) {
      response.status(502).json({
        ok: false,
        error: {
          code: "moderation_action_locked",
          message: `Instagram rejected the ${label}, but the safety claim could not be released. Do not retry until storage is reconciled.`,
        },
      });
      return;
    }
    response.status(502).json({
      ok: false,
      error: {
        code: "provider_error",
        message:
          safeProviderDetail(providerError.message) ??
          `Instagram rejected the ${label}.`,
      },
      moderation: toPublicModerationAction(rejected),
    });
    return;
  }
  const unknown = await markOutcomeUnknown(
    action,
    store,
    providerError?.providerHttpStatus,
    `${label.replace(/\s+/g, "_")}_outcome_unknown`,
  );
  response.status(502).json({
    ok: false,
    error: {
      code: "moderation_outcome_unknown",
      message: `The Instagram ${label} outcome is unknown and remains locked. Do not retry; verify natively and reconcile the stored action.`,
    },
    ...(unknown ? { moderation: toPublicModerationAction(unknown) } : {}),
  });
}

async function finishRejected(
  action: InstagramCommentModerationAction,
  store: InstagramCommentModerationStore,
  providerHttpStatus: number | undefined,
  errorCode: string,
): Promise<InstagramCommentModerationAction | undefined> {
  try {
    return await store.finish({
      actionId: action.id,
      apiKeyFingerprint: action.apiKeyFingerprint,
      status: "rejected",
      ...(providerHttpStatus === undefined ? {} : { providerHttpStatus }),
      errorCode,
    });
  } catch {
    return undefined;
  }
}

async function markOutcomeUnknown(
  action: InstagramCommentModerationAction,
  store: InstagramCommentModerationStore,
  providerHttpStatus: number | undefined,
  errorCode: string,
): Promise<InstagramCommentModerationAction | undefined> {
  try {
    return await store.finish({
      actionId: action.id,
      apiKeyFingerprint: action.apiKeyFingerprint,
      status: "outcome_unknown",
      ...(providerHttpStatus === undefined ? {} : { providerHttpStatus }),
      errorCode,
    });
  } catch {
    return undefined;
  }
}

async function finishConfirmed(
  action: InstagramCommentModerationAction,
  store: InstagramCommentModerationStore,
  providerHttpStatus: number | undefined,
  providerReceiptFingerprint: string,
): Promise<InstagramCommentModerationAction | undefined> {
  try {
    return await store.finish({
      actionId: action.id,
      apiKeyFingerprint: action.apiKeyFingerprint,
      status: "confirmed",
      ...(providerHttpStatus === undefined ? {} : { providerHttpStatus }),
      providerReceiptFingerprint,
    });
  } catch {
    return undefined;
  }
}

function sendLocalCompletionFailure(response: Response, label: string): void {
  response.status(502).json({
    ok: false,
    error: {
      code: "moderation_receipt_save_failed",
      message: `The provider ${label} was confirmed, but its complete local receipt could not be saved. The action stays locked; do not retry until storage is reconciled.`,
    },
  });
}

function toPublicModerationAction(action: InstagramCommentModerationAction) {
  return {
    id: action.id,
    operation: action.operation,
    status: action.status,
    ...(action.desiredHidden === undefined
      ? {}
      : { desiredHidden: action.desiredHidden }),
    ...(action.providerHttpStatus === undefined
      ? {}
      : { providerHttpStatus: action.providerHttpStatus }),
    ...(action.errorCode ? { errorCode: action.errorCode } : {}),
    createdAt: action.createdAt,
    updatedAt: action.updatedAt,
    ...(action.completedAt ? { completedAt: action.completedAt } : {}),
  };
}

/** Reply through the standalone Instagram Login API, not Facebook Graph. */
async function postInstagramCommentReply(input: {
  commentId: string;
  accessToken: string;
  text: string;
  apiVersion: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<{ id: string; providerHttpStatus: number }> {
  const url = new URL(
    `https://graph.instagram.com/${input.apiVersion}/${encodeURIComponent(input.commentId)}/replies`,
  );
  const response = await fetchWithTimeout(
    input.fetchImpl,
    url.toString(),
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ message: input.text }),
    },
    input.timeoutMs,
  );
  const raw = await response.text();
  let parsed: { id?: unknown; error?: { message?: unknown; code?: unknown } } =
    {};
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    // Non-JSON provider bodies are intentionally not reflected to callers.
  }
  if (!response.ok) {
    const detail = safeProviderDetail(parsed.error?.message);
    const code = safeProviderDetail(parsed.error?.code);
    throw new ProviderReplyError(
      `Instagram comment reply failed (${response.status})${code ? ` code ${code}` : ""}${detail ? `: ${detail}` : ""}`,
      isDefinitiveProviderRejection(response.status),
      response.status,
    );
  }
  const id = typeof parsed.id === "string" ? parsed.id : undefined;
  if (!id) {
    throw new ProviderReplyError(
      "Instagram comment reply returned no reply id",
      false,
      response.status,
    );
  }
  return { id, providerHttpStatus: response.status };
}

async function setInstagramCommentVisibility(input: {
  commentId: string;
  accessToken: string;
  hidden: boolean;
  apiVersion: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<{ providerHttpStatus?: number }> {
  const writeUrl = new URL(
    `https://graph.instagram.com/${encodeURIComponent(input.commentId)}`,
  );
  writeUrl.searchParams.set("hide", String(input.hidden));
  let providerHttpStatus: number | undefined;
  let ambiguousDetail = "visibility write could not be confirmed";
  try {
    const writeResponse = await fetchWithTimeout(
      input.fetchImpl,
      writeUrl.toString(),
      {
        method: "POST",
        headers: { Authorization: `Bearer ${input.accessToken}` },
      },
      input.timeoutMs,
    );
    providerHttpStatus = writeResponse.status;
    const parsed = await readProviderJson(writeResponse);
    if (!writeResponse.ok && isDefinitiveProviderRejection(writeResponse.status)) {
      throw new ProviderReplyError(
        `Instagram comment visibility failed (${writeResponse.status})${providerErrorSuffix(parsed)}`,
        true,
        writeResponse.status,
      );
    }
    if (!writeResponse.ok) {
      ambiguousDetail = `visibility write returned ${writeResponse.status}`;
    } else if (!isProviderSuccess(parsed)) {
      ambiguousDetail = "visibility write returned no success receipt";
    }
  } catch (error) {
    if (error instanceof ProviderReplyError && error.definitiveFailure) {
      throw error;
    }
    ambiguousDetail =
      error instanceof Error ? error.message : "visibility write timed out";
  }

  const readUrl = new URL(
    `https://graph.instagram.com/${input.apiVersion}/${encodeURIComponent(input.commentId)}`,
  );
  readUrl.searchParams.set("fields", "hidden");
  try {
    const readResponse = await fetchWithTimeout(
      input.fetchImpl,
      readUrl.toString(),
      {
        method: "GET",
        headers: { Authorization: `Bearer ${input.accessToken}` },
      },
      input.timeoutMs,
    );
    const parsed = await readProviderJson(readResponse);
    const hidden = providerHiddenValue(parsed);
    if (readResponse.ok && hidden === input.hidden) {
      return providerHttpStatus === undefined ? {} : { providerHttpStatus };
    }
  } catch {
    // The absolute readback is the confirmation boundary. Any failure or
    // mismatched state leaves the original write outcome locked.
  }
  throw new ProviderReplyError(
    `Instagram ${ambiguousDetail}; hidden readback did not match`,
    false,
    providerHttpStatus,
  );
}

async function deleteInstagramCommentReply(input: {
  replyId: string;
  accessToken: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<number> {
  const url = new URL(
    `https://graph.instagram.com/${encodeURIComponent(input.replyId)}`,
  );
  const response = await fetchWithTimeout(
    input.fetchImpl,
    url.toString(),
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${input.accessToken}` },
    },
    input.timeoutMs,
  );
  const parsed = await readProviderJson(response);
  if (!response.ok) {
    throw new ProviderReplyError(
      `Instagram reply deletion failed (${response.status})${providerErrorSuffix(parsed)}`,
      isDefinitiveProviderRejection(response.status),
      response.status,
    );
  }
  if (!isProviderSuccess(parsed)) {
    throw new ProviderReplyError(
      "Instagram reply deletion returned no success receipt",
      false,
      response.status,
    );
  }
  return response.status;
}

async function readProviderJson(response: globalThis.Response): Promise<unknown> {
  const raw = await response.text();
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function isProviderSuccess(value: unknown): boolean {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).success === true
  );
}

function providerHiddenValue(value: unknown): boolean | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const hidden = (value as Record<string, unknown>).hidden;
  return typeof hidden === "boolean" ? hidden : undefined;
}

function providerErrorSuffix(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const error = (value as Record<string, unknown>).error;
  if (!error || typeof error !== "object" || Array.isArray(error)) return "";
  const detail = safeProviderDetail(
    (error as Record<string, unknown>).message,
  );
  return detail ? `: ${detail}` : "";
}

/**
 * Reply to a Facebook Page comment via POST /{comment-id}/comments using the
 * owning Page's token. Standalone Instagram replies use the separate helper
 * and graph.instagram.com path above.
 */
async function postMetaCommentReply(input: {
  commentId: string;
  pageAccessToken: string;
  text: string;
  graphApiVersion: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<string> {
  const url = new URL(
    `https://graph.facebook.com/${input.graphApiVersion}/${encodeURIComponent(input.commentId)}/comments`,
  );
  const response = await fetchWithTimeout(
    input.fetchImpl,
    url.toString(),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        message: input.text,
        access_token: input.pageAccessToken,
      }),
    },
    input.timeoutMs,
  );
  const raw = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = raw;
  }
  if (!response.ok) {
    const message = (parsed as { error?: { message?: string } })?.error
      ?.message;
    throw new ProviderReplyError(
      `Meta comment reply failed (${response.status})${safeProviderDetail(message) ? `: ${safeProviderDetail(message)}` : ""}`,
      isDefinitiveProviderRejection(response.status),
    );
  }
  const id = (parsed as { id?: string })?.id;
  if (!id) {
    throw new ProviderReplyError(
      "Meta comment reply returned no reply id",
      false,
    );
  }
  return id;
}

function toPublicEvent(
  event: EngagementEvent,
): Omit<EngagementEvent, "raw" | "apiKeyFingerprint"> {
  // Never surface the raw provider payload over the API — it may carry more
  // than the safe fields we've extracted (e.g. provider-side internal ids).
  const {
    raw: _raw,
    apiKeyFingerprint: _apiKeyFingerprint,
    ...publicFields
  } = event;
  return publicFields;
}

function firstString(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (Array.isArray(value)) return firstString(value[0]);
  return undefined;
}

function normalizeApiVersion(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

function sendReplyConflict(response: Response, status: EngagementStatus): void {
  if (status === "replied") {
    response.status(409).json({
      ok: false,
      error: {
        code: "already_replied",
        message: "This event already has a reply recorded.",
      },
    });
    return;
  }
  if (status === "replying") {
    response.status(409).json({
      ok: false,
      error: {
        code: "reply_in_progress",
        message:
          "A reply is in progress or locked after an uncertain outcome. Do not retry; verify natively and contact support if it remains locked.",
      },
    });
    return;
  }
  response.status(409).json({
    ok: false,
    error: {
      code: "event_not_actionable",
      message: `Only a new event can be replied to (current status: ${status}).`,
    },
  });
}

function safeProviderDetail(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const detail = String(value)
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\bIG[A-Za-z0-9_-]{16,}\b/g, "[redacted]")
    .replace(
      /\b(access_token|client_secret|app_secret)\s*[=:]\s*[^\s,&]+/gi,
      "$1=[redacted]",
    )
    .trim();
  return detail ? detail.slice(0, 300) : undefined;
}

class ProviderReplyError extends Error {
  constructor(
    message: string,
    readonly definitiveFailure: boolean,
    readonly providerHttpStatus?: number,
  ) {
    super(message);
    this.name = "ProviderReplyError";
  }
}

function isDefinitiveProviderRejection(status: number): boolean {
  // A returned 4xx means the provider rejected the request before accepting a
  // reply. HTTP 408 is itself an ambiguous timeout, so keep the safety claim.
  return status >= 400 && status < 500 && status !== 408;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  timeout.unref?.();
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function safeInstagramPostPermalink(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !["instagram.com", "www.instagram.com"].includes(url.hostname) || url.port || url.username || url.password || !/^\/(p|reel|tv)\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) return undefined;
    // Never forward provider query parameters, signed tokens, or fragments.
    return `https://www.instagram.com${url.pathname}`;
  } catch { return undefined; }
}
