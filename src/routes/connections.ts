import {FACEBOOK_ERASURE_PROVIDERS} from '../lib/facebook-early-erasure.js';
import { Router, type Request, type Response } from "express";
import type { SocialPlatform } from "../adapters/types.js";
import { hasLinkedInPublishingGrant } from "../providers/linkedin.js";
import {
  providerAccountIdsFromCredentials,
  type ConnectionsStore,
} from "../lib/connections-store.js";
import type { EngagementStore } from "../lib/engagement-store.js";
import {
  deriveInstagramCommentConnectionDeletionOwnerId,
  type InstagramCommentConnectionDeletionBlockingStatus,
  type InstagramCommentConnectionDeletionReservation,
  type InstagramCommentModerationStore,
} from "../lib/instagram-comment-moderation-store.js";
import {
  deriveInstagramMessagesFenceOwnerId,
  type InstagramMessagesOperationStore,
} from "../lib/instagram-messages-operation-store.js";
import type { InstagramMessagesSendStore } from "../lib/instagram-messages-send-store.js";
import type { ProviderRegistry } from "../providers/types.js";
import type { Analytics } from "../lib/analytics.js";
import { parseMetaConnectionCredentials } from "../providers/meta.js";
import {
  hasActiveInstagramCommentsGrant,
  hasPendingInstagramCommentsGrant,
  parseInstagramConnectionCredentials,
  reservesInstagramCommentsOwnership,
} from "../providers/instagram.js";

export type ConnectionsRouterOptions = {
  store: ConnectionsStore;
  registry: ProviderRegistry;
  analytics?: Analytics;
  engagementStore?: EngagementStore;
  moderationActionStore?: InstagramCommentModerationStore;
  instagramMessagesOperationStore?: InstagramMessagesOperationStore;
  instagramMessagesSendStore?: InstagramMessagesSendStore;
  unsubscribeInstagramComments?: (input: {
    connectionId: string;
    credentials: Record<string, unknown>;
  }) => Promise<void>;
  unsubscribeInstagramMessages?: (input: {
    connectionId: string;
    credentials: Record<string, unknown>;
  }) => Promise<"unsubscribed" | "credential_invalid">;
};

const CURRENT_SOCIAL_PUBLISHING_PLATFORMS = new Set<SocialPlatform>([
  "instagram",
  "threads",
  "facebook",
  "tiktok",
  "twitter",
  "reddit",
  "bluesky",
  "discord",
  "linkedin",
]);

type PublishingConnection = {
  id: string;
  provider: string;
  handle: string;
  status: "active";
  brandLabel?: string;
  publishPlatforms: SocialPlatform[];
};

function apiKeyIdFromRequest(request: Request): string | undefined {
  return request.apiKeyFingerprint;
}

function requireApiKeyFingerprint(
  request: Request,
  response: Response,
): string | undefined {
  const apiKeyId = apiKeyIdFromRequest(request);
  if (apiKeyId) return apiKeyId;

  response.status(401).json({
    ok: false,
    error: {
      code: "unauthorized",
      message: "A valid API key is required.",
    },
  });
  return undefined;
}

export function createConnectionsRouter(
  options: ConnectionsRouterOptions,
): Router {
  const router = Router();

  // Narrow discovery surface for agent clients. Unlike the general connection
  // list, this omits engagement-only rows and exposes the exact publish
  // platforms each active connection can serve. Credential material and the
  // owning API-key fingerprint are never returned.
  router.get("/v1/publishing/connections", async (request, response, next) => {
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;
      const connections = await options.store.list(apiKeyId);
      const publishingConnections = await Promise.all(
        connections.map(async (connection): Promise<PublishingConnection | null> => {
          if (connection.status !== "active" || connection.apiKeyId !== apiKeyId) return null;

          const descriptor = options.registry.get(
            connection.provider === "x" ? "twitter" : connection.provider,
          )?.descriptor;
          if (!descriptor?.configured) return null;

          let publishPlatforms = descriptor.capabilities.platforms.filter(
            (platform) => CURRENT_SOCIAL_PUBLISHING_PLATFORMS.has(platform),
          );
          if (publishPlatforms.includes("linkedin")) {
            const lane = connection.provider;
            if (lane === "linkedin" || lane === "linkedin-pages") {
              const credentials = await options.store.getOwnedCredentials?.(connection.id, apiKeyId, lane);
              if (!credentials || !hasLinkedInPublishingGrant(lane, credentials)) return null;
            } else {
              publishPlatforms = publishPlatforms.filter(platform => platform !== "linkedin");
            }
          }
          if (connection.provider === "meta") {
            const credentials = await options.store.getCredentials(connection.id);
            const parsed = parseMetaConnectionCredentials(credentials);
            const hasPageLinkedInstagram = Boolean(
              parsed?.igAccountId ||
                parsed?.pages.some((page) => page.instagramBusinessAccount?.id),
            );
            publishPlatforms = publishPlatforms.filter(
              (platform) => platform !== "instagram" || hasPageLinkedInstagram,
            );
          }
          if (publishPlatforms.length === 0) return null;

          return {
            id: connection.id,
            provider: connection.provider,
            handle: connection.handle,
            status: "active",
            ...(connection.brandLabel ? { brandLabel: connection.brandLabel } : {}),
            publishPlatforms,
          };
        }),
      );
      response.json({
        ok: true,
        connections: publishingConnections.filter(
          (connection): connection is PublishingConnection => connection !== null,
        ),
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/v1/connections", async (request, response, next) => {
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;
      const connections = await options.store.list(apiKeyId);
      response.json({ ok: true, connections });
    } catch (error) {
      next(error);
    }
  });

  // Fetch safe, provider-owned publish destinations without persisting the
  // upstream response. Pinterest uses this for an explicit Board selector.
  router.get("/v1/connections/:id/targets", async (request, response, next) => {
    response.set({
      "Cache-Control": "no-store, max-age=0",
      Pragma: "no-cache",
      Expires: "0",
    });
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;
      const id = String(request.params.id ?? "");
      const connection = (await options.store.list(apiKeyId)).find(
        (candidate) => candidate.id === id,
      );
      if (!connection) {
        response.status(404).json({
          ok: false,
          error: { code: "not_found", message: "Connection not found" },
        });
        return;
      }
      const provider = options.registry.get(connection.provider);
      if (!provider?.listPublishingTargets) {
        response.status(400).json({
          ok: false,
          error: {
            code: "not_supported",
            message: `Publish targets are not available for provider "${connection.provider}".`,
          },
        });
        return;
      }
      const targets = await provider.listPublishingTargets(id);
      response.json({ ok: true, targets });
    } catch (error) {
      next(error);
    }
  });

  // Read a transient media snapshot for a tenant-owned Instagram Publishing
  // connection. The provider token never leaves SocialFanout, and CDN URLs
  // are intentionally not persisted.
  router.get("/v1/connections/:id/media", async (request, response, next) => {
    response.set({
      "Cache-Control": "no-store, max-age=0",
      Pragma: "no-cache",
      Expires: "0",
    });
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;
      const id = String(request.params.id ?? "");
      const connection = (await options.store.list(apiKeyId)).find(
        (candidate) => candidate.id === id,
      );
      if (!connection) {
        response.status(404).json({
          ok: false,
          error: { code: "not_found", message: "Connection not found" },
        });
        return;
      }
      if (connection.provider !== "instagram") {
        response.status(400).json({
          ok: false,
          error: {
            code: "not_supported",
            message: `Account media is only available for Instagram Publishing connections (provider is "${connection.provider}").`,
          },
        });
        return;
      }
      const limit = instagramMediaLimit(request.query.limit);
      if (limit === undefined) {
        response.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message: "limit must be one integer between 1 and 25",
          },
        });
        return;
      }
      const provider = options.registry.get(connection.provider);
      if (!provider?.getAccountMedia) {
        response.status(400).json({
          ok: false,
          error: {
            code: "not_supported",
            message: "Account media is not available for this Instagram connection.",
          },
        });
        return;
      }
      try {
        const media = await provider.getAccountMedia({ connectionId: id, limit });
        response.json({ ok: true, media });
      } catch (error) {
        console.error(
          "Instagram account media lookup failed",
          error instanceof Error ? error.message : error,
        );
        response.status(502).json({
          ok: false,
          error: {
            code: "provider_media_unavailable",
            message: "Instagram media is temporarily unavailable.",
          },
        });
      }
    } catch (error) {
      next(error);
    }
  });

  // A fresh item lookup lets downstream sites proxy the current provider CDN
  // asset without ever putting the transient URL in a browser-visible query.
  router.get(
    "/v1/connections/:id/media/:mediaId",
    async (request, response, next) => {
      response.set({
        "Cache-Control": "no-store, max-age=0",
        Pragma: "no-cache",
        Expires: "0",
      });
      try {
        const apiKeyId = requireApiKeyFingerprint(request, response);
        if (!apiKeyId) return;
        const id = String(request.params.id ?? "");
        const mediaId = String(request.params.mediaId ?? "");
        if (!/^\d{1,64}$/.test(mediaId)) {
          response.status(400).json({
            ok: false,
            error: {
              code: "invalid_request",
              message: "mediaId must be a numeric Instagram media id",
            },
          });
          return;
        }
        const connection = (await options.store.list(apiKeyId)).find(
          (candidate) => candidate.id === id,
        );
        if (!connection) {
          response.status(404).json({
            ok: false,
            error: { code: "not_found", message: "Connection not found" },
          });
          return;
        }
        if (connection.provider !== "instagram") {
          response.status(400).json({
            ok: false,
            error: {
              code: "not_supported",
              message: `Account media is only available for Instagram Publishing connections (provider is "${connection.provider}").`,
            },
          });
          return;
        }
        const provider = options.registry.get(connection.provider);
        if (!provider?.getAccountMedia) {
          response.status(400).json({
            ok: false,
            error: {
              code: "not_supported",
              message: "Account media is not available for this Instagram connection.",
            },
          });
          return;
        }
        let media;
        try {
          media = await provider.getAccountMedia({
            connectionId: id,
            mediaId,
          });
        } catch (error) {
          console.error(
            "Instagram media item lookup failed",
            error instanceof Error ? error.message : error,
          );
          response.status(502).json({
            ok: false,
            error: {
              code: "provider_media_unavailable",
              message: "Instagram media is temporarily unavailable.",
            },
          });
          return;
        }
        const item = media[0];
        if (!item) {
          response.status(404).json({
            ok: false,
            error: { code: "not_found", message: "Instagram media not found" },
          });
          return;
        }
        response.json({ ok: true, media: item });
      } catch (error) {
        next(error);
      }
    },
  );

  // Read-only, one-request proof for the Pinterest Pin id returned by the
  // immediate publish response. The owning API key selects the connection;
  // provider credentials remain server-side and are never returned.
  router.post(
    "/v1/connections/:id/pinterest/pins/:pinId/verify",
    async (request, response, next) => {
      response.set({
        "Cache-Control": "no-store, max-age=0",
        Pragma: "no-cache",
        Expires: "0",
      });
      try {
        const apiKeyId = requireApiKeyFingerprint(request, response);
        if (!apiKeyId) return;
        const id = String(request.params.id ?? "");
        const connection = (await options.store.list(apiKeyId)).find(
          (candidate) => candidate.id === id,
        );
        if (!connection) {
          response.status(404).json({
            ok: false,
            error: { code: "not_found", message: "Connection not found" },
          });
          return;
        }
        if (connection.provider !== "pinterest") {
          response.status(400).json({
            ok: false,
            error: {
              code: "not_supported",
              message: "Pin verification requires a Pinterest connection.",
            },
          });
          return;
        }
        const provider = options.registry.get("pinterest");
        if (!provider?.verifyPinterestPin) {
          response.status(400).json({
            ok: false,
            error: {
              code: "not_supported",
              message: "Pinterest Pin verification is not configured.",
            },
          });
          return;
        }
        const parsed = parsePinterestPinVerificationRequest(
          String(request.params.pinId ?? ""),
          request.body,
        );
        if (!parsed.ok) {
          response.status(400).json({
            ok: false,
            error: { code: "invalid_request", message: parsed.message },
          });
          return;
        }
        const receipt = await provider.verifyPinterestPin({
          connectionId: id,
          ...parsed.value,
        });
        response.status(receipt.ok ? 200 : 409).json(receipt);
      } catch (error) {
        next(error);
      }
    },
  );

  // List the Facebook Pages (and linked Instagram accounts) inside a Meta
  // connection so a UI can offer a per-page selector. Returns only safe
  // metadata (id, name, IG username) — never Page access tokens.
  router.get("/v1/connections/:id/pages", async (request, response, next) => {
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;
      const id = String(request.params.id ?? "");
      const connection = (await options.store.list(apiKeyId)).find(
        (candidate) => candidate.id === id,
      );
      if (!connection) {
        response.status(404).json({
          ok: false,
          error: { code: "not_found", message: "Connection not found" },
        });
        return;
      }
      if (connection.provider !== "meta") {
        response.status(400).json({
          ok: false,
          error: {
            code: "not_supported",
            message: `Pages are only available for Meta connections (provider is "${connection.provider}").`,
          },
        });
        return;
      }
      const credentials = parseMetaConnectionCredentials(
        await options.store.getCredentials(id),
      );
      const defaultPageId = credentials?.defaultPageId ?? null;
      const pages = (credentials?.pages ?? []).map((page) => ({
        id: page.id,
        name: page.name,
        hasInstagram: Boolean(page.instagramBusinessAccount?.id),
        ...(page.instagramBusinessAccount?.username
          ? { instagramUsername: page.instagramBusinessAccount.username }
          : {}),
        isDefault: defaultPageId !== null && page.id === defaultPageId,
      }));
      response.json({ ok: true, pages, defaultPageId });
    } catch (error) {
      next(error);
    }
  });

  router.post("/v1/connections", async (request, response, next) => {
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;
      const body = (request.body ?? {}) as Record<string, unknown>;
      const provider = typeof body.provider === "string" ? body.provider : "";
      const handle = typeof body.handle === "string" ? body.handle : "";
      const credentials =
        body.credentials && typeof body.credentials === "object"
          ? (body.credentials as Record<string, unknown>)
          : undefined;

      if (!provider || !handle || !credentials) {
        response.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message: "provider, handle, and credentials are required",
          },
        });
        return;
      }
      const descriptor = options.registry.list().find((d) => d.id === provider);
      if (!descriptor) {
        response.status(400).json({
          ok: false,
          error: {
            code: "unknown_provider",
            message: `Unknown provider: ${provider}`,
          },
        });
        return;
      }
      if (descriptor.kind !== "native") {
        response.status(400).json({
          ok: false,
          error: {
            code: "provider_not_connectable",
            message: `Provider "${provider}" does not accept direct connections`,
          },
        });
        return;
      }
      if (
        provider === "instagram" ||
        provider === "instagram_comments" ||
        provider === "instagram_messages" ||
        provider === "facebook_comments" ||
        provider === "facebook_messages" ||
        provider === "tiktok_comments" ||
        provider === "meta"
      ) {
        response.status(400).json({
          ok: false,
          error: {
            code: "provider_oauth_required",
            message: `Provider "${provider}" connections must be created through OAuth; direct credential creation is not accepted.`,
          },
        });
        return;
      }

      // Connect-time credential validation. Providers that implement
      // validateConnectionCredentials (e.g. Bluesky's app-password check) get
      // a chance to reject bad credentials here, so we never persist a
      // connection that looks "active" but can't actually publish.
      const providerImpl = options.registry.get(provider);
      if (providerImpl?.validateConnectionCredentials) {
        const verdict =
          await providerImpl.validateConnectionCredentials(credentials);
        if (!verdict.ok) {
          response.status(400).json({
            ok: false,
            error: { code: verdict.code, message: verdict.message },
          });
          return;
        }
      }

      const created = await options.store.create({
        apiKeyId,
        provider,
        handle,
        credentials,
        ...parseBrandFromBody(body),
      });
      options.analytics?.record({
        eventType: "connection_created",
        ...(request.apiKeyRecordId
          ? { apiKeyId: request.apiKeyRecordId }
          : {}),
        ...(request.apiKeyRecordId ? { apiKeyFingerprint: apiKeyId } : {}),
        properties: { provider, method: "native" },
      });
      response.status(201).json({ ok: true, connection: created });
    } catch (error) {
      next(error);
    }
  });

  router.patch("/v1/connections/:id", async (request, response, next) => {
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;
      if (!options.store.updateBrand) {
        response.status(501).json({
          ok: false,
          error: {
            code: "not_implemented",
            message: "Connection updates are not supported by this store.",
          },
        });
        return;
      }
      const id = String(request.params.id ?? "");
      const body = (request.body ?? {}) as Record<string, unknown>;
      const updated = await options.store.updateBrand(
        id,
        apiKeyId,
        parseBrandPatchFromBody(body),
      );
      if (!updated) {
        response.status(404).json({
          ok: false,
          error: { code: "not_found", message: "Connection not found" },
        });
        return;
      }
      response.json({ ok: true, connection: updated });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/v1/connections/:id", async (request, response, next) => {
    try {
      const apiKeyId = requireApiKeyFingerprint(request, response);
      if (!apiKeyId) return;
      const id = String(request.params.id ?? "");
      const connection = (await options.store.list(apiKeyId)).find(
        (candidate) => candidate.id === id,
      );
      if(options.store.facebookEarlyErase&&(!connection||FACEBOOK_ERASURE_PROVIDERS.has(connection.provider))){
        try{
          const erased=await options.store.facebookEarlyErase.erase({kind:'disconnect',connectionId:id,keyFingerprint:apiKeyId});
          if(erased.handled){
            if(erased.state==='completed'){response.json({ok:true,policyStatus:erased.policyStatus});return;}
            response.status(503).json({ok:false,policyStatus:erased.policyStatus,error:{code:'facebook_erasure_pending',message:'Local disconnect is pending confirmation. No provider action was requested.'}});return;
          }
          if(connection){response.status(503).json({ok:false,error:{code:'facebook_erasure_pending',message:'The guarded disconnect could not be confirmed.'}});return;}
        }catch{response.status(503).json({ok:false,error:{code:'facebook_erasure_pending',message:'The guarded disconnect could not be confirmed. No further purge was attempted.'}});return;}
      }
      if (!connection) {
        response.status(404).json({
          ok: false,
          error: { code: "not_found", message: "Connection not found" },
        });
        return;
      }
      if (
        options.engagementStore &&
        !options.engagementStore.deleteByConnectionIds
      ) {
        response.status(503).json({
          ok: false,
          error: {
            code: "engagement_purge_unavailable",
            message:
              "The connection cannot be disconnected until its linked engagement data can be purged.",
          },
        });
        return;
      }
      if (
        connection.provider === "instagram_comments" &&
        !options.moderationActionStore
      ) {
        response.status(503).json({
          ok: false,
          error: {
            code: "moderation_purge_unavailable",
            message:
              "The connection cannot be disconnected until its moderation-action receipts can be purged.",
          },
        });
        return;
      }
      if (
        connection.provider === "instagram_comments" &&
        !options.store.runIfCurrentInstagramCommentDeletionScope
      ) {
        response.status(503).json({
          ok: false,
          error: {
            code: "connection_scope_guard_unavailable",
            message:
              "The connection cannot be disconnected until its deletion scope can be revalidated.",
          },
        });
        return;
      }
      if (
        connection.provider === "instagram_messages" &&
        !options.instagramMessagesOperationStore
      ) {
        response.status(503).json({
          ok: false,
          error: {
            code: "messages_gate_unavailable",
            message:
              "The connection cannot be disconnected until its Messages safety gate is available.",
          },
        });
        return;
      }
      const moderationActionStore =
        connection.provider === "instagram_comments"
          ? options.moderationActionStore
          : undefined;
      let deletionReservation:
        | InstagramCommentConnectionDeletionReservation
        | undefined;
      let connectionDeleted = false;
      let destructivePurgeStarted = false;
      let deletionReservationHandled = false;

      try {
        if (moderationActionStore) {
          let scopedDeletion;
          try {
            scopedDeletion =
              await options.store.runIfCurrentInstagramCommentDeletionScope!(
                { id, expectedApiKeyId: apiKeyId },
                async (currentCredentials) => {
                  const gate =
                    await moderationActionStore.claimConnectionDeletion({
                      connectionIds: [id],
                      blockOutcomeUnknown: true,
                      ownerId:
                        deriveInstagramCommentConnectionDeletionOwnerId([
                          "manual_disconnect_block_outcome_unknown",
                          connection.provider,
                          id,
                        ]),
                      expectedApiKeyFingerprint: apiKeyId,
                    });
                  if (gate.kind === "blocked") {
                    return {
                      kind: "blocked" as const,
                      blockingStatus: gate.blockingStatus,
                    };
                  }
                  const ownedReservation = gate.reservation;
                  deletionReservation = ownedReservation;
                  // A recovered lease may already have erased part of the local
                  // data. Every claimed gate is therefore non-releasable.
                  destructivePurgeStarted = true;
                  try {
                    let providerUnsubscribed: boolean | undefined;
                    let providerWarning: string | undefined;
                    const instagramCredentials =
                      parseInstagramConnectionCredentials(currentCredentials);
                    if (
                      reservesInstagramCommentsOwnership(instagramCredentials)
                    ) {
                      providerUnsubscribed = false;
                      if (options.unsubscribeInstagramComments) {
                        const reservationRenewed =
                          await moderationActionStore.renewConnectionDeletion({
                            reservation: ownedReservation,
                            expectedApiKeyFingerprint: apiKeyId,
                          });
                        if (!reservationRenewed) {
                          throw new Error(
                            "Instagram Comments disconnect lost its deletion fence before provider unsubscribe",
                          );
                        }
                        try {
                          await options.unsubscribeInstagramComments({
                            connectionId: id,
                            credentials: currentCredentials,
                          });
                          providerUnsubscribed = true;
                        } catch {
                          providerWarning =
                            "The Social Fanout connection was deleted locally, but Instagram did not confirm webhook unsubscribe. Revoke Social Fanout in Instagram settings.";
                        }
                      } else {
                        providerWarning =
                          "The Social Fanout connection was deleted locally, but Instagram webhook unsubscribe was unavailable. Revoke Social Fanout in Instagram settings.";
                      }
                    }

                    // Attached events are deleted only inside the fenced finalizer:
                    // deleting them earlier would cascade the idempotency ledger
                    // while credentials were still live.
                    if (options.engagementStore?.deleteByConnectionIds) {
                      const unmatchedPlatformAccountIds =
                        providerAccountIdsFromCredentials(
                          currentCredentials,
                          connection.provider,
                        );
                      const reservationRenewed =
                        await moderationActionStore.renewConnectionDeletion({
                          reservation: ownedReservation,
                          expectedApiKeyFingerprint: apiKeyId,
                        });
                      if (!reservationRenewed) {
                        throw new Error(
                          "Instagram Comments disconnect lost its deletion fence before engagement purge",
                        );
                      }
                      await options.engagementStore.deleteByConnectionIds(
                        [],
                        unmatchedPlatformAccountIds,
                        [connection.provider],
                      );
                    }

                    const finalized =
                      await moderationActionStore.finalizeConnectionDeletion({
                        reservation: ownedReservation,
                        expectedApiKeyFingerprint: apiKeyId,
                        fallbackFinalize: async () => {
                          const deletedEngagementEvents =
                            (await options.engagementStore?.deleteByConnectionIds?.(
                              [id],
                              [],
                              [connection.provider],
                            )) ?? 0;
                          const deleted = await options.store.delete(id, apiKeyId);
                          return {
                            deletedConnections: deleted ? 1 : 0,
                            deletedEngagementEvents,
                          };
                        },
                      });
                    if (finalized.deletedConnections !== 1) {
                      throw new Error(
                        "Instagram Comments connection finalization was incomplete",
                      );
                    }
                    return {
                      kind: "deleted" as const,
                      providerUnsubscribed,
                      providerWarning,
                    };
                  } catch (error) {
                    // In memory, defer while the connection-scope lock is still
                    // held. Supabase additionally freezes updates with its gate
                    // trigger, but keeping parity closes subject-change races.
                    try {
                      await moderationActionStore.deferConnectionDeletion(
                        ownedReservation,
                      );
                      deletionReservationHandled = true;
                    } catch {
                      // A still-active gate fails closed and remains recoverable
                      // after its bounded durable lease.
                    }
                    throw error;
                  }
                },
              );
          } catch {
            const gateWasClaimed = Boolean(deletionReservation);
            response.status(503).json({
              ok: false,
              error: {
                code: gateWasClaimed
                  ? "connection_finalize_failed"
                  : "moderation_gate_unavailable",
                message: gateWasClaimed
                  ? "The disconnect could not be confirmed. Its moderation safety gate remains closed; retry shortly."
                  : "The connection was kept because its moderation safety gate is unavailable. Retry shortly.",
              },
            });
            return;
          }
          if (scopedDeletion.kind === "scope_mismatch") {
            response.status(409).json({
              ok: false,
              error: {
                code: "connection_ownership_changed",
                message:
                  "Connection ownership changed before disconnect effects began. No provider action was attempted; retry with the current connection owner.",
              },
            });
            return;
          }
          if (scopedDeletion.value.kind === "blocked") {
            response.status(409).json({
              ok: false,
              error: {
                code: "connection_moderation_locked",
                message: disconnectBlockedMessage(
                  scopedDeletion.value.blockingStatus,
                ),
              },
            });
            return;
          }
          connectionDeleted = true;
          response.json({
            ok: true,
            ...(scopedDeletion.value.providerUnsubscribed !== undefined
              ? {
                  providerUnsubscribed:
                    scopedDeletion.value.providerUnsubscribed,
                }
              : {}),
            ...(scopedDeletion.value.providerWarning
              ? { warning: scopedDeletion.value.providerWarning }
              : {}),
          });
          return;
        }

        if (
          connection.provider === "instagram_messages" &&
          options.instagramMessagesOperationStore
        ) {
          const operationStore = options.instagramMessagesOperationStore;
          const gate = await operationStore.claim({
            connectionId: id,
            operation: "deletion",
            ownerId: deriveInstagramMessagesFenceOwnerId([
              "manual_disconnect",
              connection.provider,
              id,
              apiKeyId,
            ]),
            // An ambiguous subscription is reconciled by the required provider
            // unsubscribe below; a live attempt still blocks this claim.
            allowSubscriptionOutcomeUnknown: true,
            expectedApiKeyFingerprint: apiKeyId,
          });
          if (gate.kind === "scope_mismatch") {
            response.status(409).json({
              ok: false,
              error: {
                code: "connection_ownership_changed",
                message:
                  "Connection ownership changed before disconnect effects began. Retry with the current owner.",
              },
            });
            return;
          }
          if (gate.kind === "blocked") {
            response.status(409).json({
              ok: false,
              error: {
                code: "connection_messages_locked",
                message:
                  gate.blockingReason === "subscription_in_progress"
                    ? "Instagram Messages activation is still in progress. Wait for it to finish, then retry disconnect."
                    : "Another Instagram Messages activation or deletion is in progress. Retry shortly.",
              },
            });
            return;
          }

          let providerCredentialInvalid = false;
          try {
            const credentials = await options.store.getCredentials(id);
            if (!credentials) {
              throw new Error(
                "Instagram Messages credentials disappeared after deletion claim",
              );
            }
            if (!gate.reservation.providerUnsubscribed) {
              if (
                !(await operationStore.renew({
                  reservation: gate.reservation,
                  expectedApiKeyFingerprint: apiKeyId,
                }))
              ) {
                throw new Error(
                  "Instagram Messages disconnect lost its fence before provider unsubscribe",
                );
              }
              if (!options.unsubscribeInstagramMessages) {
                throw new Error(
                  "Instagram Messages provider unsubscribe is unavailable",
                );
              }
              const providerOutcome = await options.unsubscribeInstagramMessages({
                connectionId: id,
                credentials,
              });
              providerCredentialInvalid =
                providerOutcome === "credential_invalid";
              if (
                !(await operationStore.markProviderUnsubscribed({
                  reservation: gate.reservation,
                  expectedApiKeyFingerprint: apiKeyId,
                }))
              ) {
                throw new Error(
                  "Instagram Messages disconnect could not persist provider unsubscribe confirmation",
                );
              }
            }
            if (
              !(await operationStore.renew({
                reservation: gate.reservation,
                expectedApiKeyFingerprint: apiKeyId,
              }))
            ) {
              throw new Error(
                "Instagram Messages disconnect lost its fence before local purge",
              );
            }
            const result = await operationStore.finalizeDeletion({
              reservation: gate.reservation,
              expectedApiKeyFingerprint: apiKeyId,
              fallbackFinalize: async () => {
                await options.instagramMessagesSendStore?.deleteByConnectionIds([
                  id,
                ]);
                const deletedEngagementEvents =
                  (await options.engagementStore?.deleteByConnectionIds?.(
                    [id],
                    [],
                    [connection.provider],
                  )) ?? 0;
                const deleted = await options.store.delete(id, apiKeyId);
                return {
                  deletedConnections: deleted ? 1 : 0,
                  deletedEngagementEvents,
                };
              },
            });
            if (result.deletedConnections !== 1) {
              throw new Error(
                "Instagram Messages connection finalization was incomplete",
              );
            }
            connectionDeleted = true;
            response.json({
              ok: true,
              providerUnsubscribed: !providerCredentialInvalid,
              ...(providerCredentialInvalid
                ? { providerCredentialInvalid: true }
                : {}),
            });
            return;
          } catch {
            try {
              await operationStore.defer(gate.reservation);
            } catch {
              // A retained active gate fails closed until bounded recovery.
            }
            response.status(503).json({
              ok: false,
              error: {
                code: "connection_finalize_failed",
                message:
                  "The Messages disconnect was not confirmed, so credentials were retained. Retry shortly or revoke Social Fanout in Instagram settings.",
              },
            });
            return;
          }
        }

        const credentials = (await options.store.getCredentials(id)) ?? {};
        const platformAccountIds = providerAccountIdsFromCredentials(
          credentials,
          connection.provider,
        );
        if (options.engagementStore?.deleteByConnectionIds) {
          try {
            await options.engagementStore.deleteByConnectionIds(
              [id],
              platformAccountIds,
              [connection.provider],
            );
          } catch {
            response.status(503).json({
              ok: false,
              error: {
                code: "engagement_purge_failed",
                message:
                  "The connection was kept because its linked engagement data could not be purged. Retry shortly.",
              },
            });
            return;
          }
        }
        const removed = await options.store.delete(id, apiKeyId);
        if (!removed) {
          response.status(404).json({
            ok: false,
            error: { code: "not_found", message: "Connection not found" },
          });
          return;
        }
        connectionDeleted = true;
        response.json({ ok: true });
      } finally {
        if (
          !connectionDeleted &&
          moderationActionStore &&
          deletionReservation &&
          !deletionReservationHandled
        ) {
          try {
            if (destructivePurgeStarted) {
              await moderationActionStore.deferConnectionDeletion(
                deletionReservation,
              );
            } else {
              await moderationActionStore.releaseConnectionDeletion(
                deletionReservation,
              );
            }
          } catch {
            // A retained gate is safer than allowing a write after a partial
            // purge. The caller already receives a non-success response.
          }
        }
      }
    } catch (error) {
      next(error);
    }
  });

  return router;
}

function instagramMediaLimit(value: unknown): number | undefined {
  if (value === undefined) return 12;
  if (typeof value !== "string" || !/^\d{1,2}$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 25
    ? parsed
    : undefined;
}

function disconnectBlockedMessage(
  status: InstagramCommentConnectionDeletionBlockingStatus,
): string {
  if (status === "claimed") {
    return "A comment moderation action is still in progress. Wait for it to finish, then retry disconnect.";
  }
  if (status === "outcome_unknown") {
    return "A comment moderation action has an unresolved provider outcome. Reconcile it before disconnecting so its receipt and credential are preserved, then retry.";
  }
  return "Another disconnect or signed deletion is already in progress for this connection. Retry shortly.";
}

function parsePinterestPinVerificationRequest(
  pinId: string,
  body: unknown,
):
  | {
      ok: true;
      value: {
        pinId: string;
        expectedBoardId: string;
        expectedOwnerUsername: string;
        expectedTitle: string;
        expectedDescription: string;
      };
    }
  | { ok: false; message: string } {
  if (!/^\d+$/.test(pinId)) {
    return { ok: false, message: "pinId must be a numeric Pinterest Pin id." };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, message: "A JSON verification body is required." };
  }
  const record = body as Record<string, unknown>;
  const value = (name: string): string | undefined => {
    const candidate = record[name];
    return typeof candidate === "string" && candidate.trim()
      ? candidate.trim()
      : undefined;
  };
  const expectedBoardId = value("expectedBoardId");
  const expectedOwnerUsername = value("expectedOwnerUsername");
  const expectedTitle = value("expectedTitle");
  const expectedDescription = value("expectedDescription");
  if (!expectedBoardId || !/^\d+$/.test(expectedBoardId)) {
    return {
      ok: false,
      message: "expectedBoardId must be a numeric Pinterest Board id.",
    };
  }
  if (!expectedOwnerUsername || !expectedTitle || !expectedDescription) {
    return {
      ok: false,
      message:
        "expectedOwnerUsername, expectedTitle, and expectedDescription are required.",
    };
  }
  return {
    ok: true,
    value: {
      pinId,
      expectedBoardId,
      expectedOwnerUsername,
      expectedTitle,
      expectedDescription,
    },
  };
}

function parseBrandFromBody(body: Record<string, unknown>): {
  brandLabel?: string;
  brandColor?: string;
  brandMetadata?: Record<string, unknown>;
} {
  const out: {
    brandLabel?: string;
    brandColor?: string;
    brandMetadata?: Record<string, unknown>;
  } = {};
  if (typeof body.brandLabel === "string" && body.brandLabel.trim() !== "") {
    out.brandLabel = body.brandLabel.trim();
  }
  if (typeof body.brandColor === "string" && body.brandColor.trim() !== "") {
    out.brandColor = body.brandColor.trim();
  }
  if (
    body.brandMetadata &&
    typeof body.brandMetadata === "object" &&
    !Array.isArray(body.brandMetadata)
  ) {
    out.brandMetadata = body.brandMetadata as Record<string, unknown>;
  }
  return out;
}

function parseBrandPatchFromBody(body: Record<string, unknown>): {
  brandLabel?: string | null;
  brandColor?: string | null;
  brandMetadata?: Record<string, unknown> | null;
} {
  const out: {
    brandLabel?: string | null;
    brandColor?: string | null;
    brandMetadata?: Record<string, unknown> | null;
  } = {};
  if ("brandLabel" in body) {
    out.brandLabel =
      body.brandLabel === null
        ? null
        : String(body.brandLabel ?? "").trim() || null;
  }
  if ("brandColor" in body) {
    out.brandColor =
      body.brandColor === null
        ? null
        : String(body.brandColor ?? "").trim() || null;
  }
  if ("brandMetadata" in body) {
    out.brandMetadata =
      body.brandMetadata === null
        ? null
        : body.brandMetadata && typeof body.brandMetadata === "object"
          ? (body.brandMetadata as Record<string, unknown>)
          : null;
  }
  return out;
}
