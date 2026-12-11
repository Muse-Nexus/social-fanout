import {FACEBOOK_ERASURE_PROVIDERS} from '../lib/facebook-early-erasure.js';
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import express, { Router, type Request, type Response } from "express";
import { BRAND } from "../lib/brand.js";
import {
  providerAccountIdsFromCredentials,
  type ConnectionsStore,
} from "../lib/connections-store.js";
import type { EngagementStore } from "../lib/engagement-store.js";
import {
  deriveInstagramCommentConnectionDeletionOwnerId,
  type InstagramCommentConnectionDeletionReservation,
  type InstagramCommentModerationStore,
} from "../lib/instagram-comment-moderation-store.js";
import {
  deriveInstagramMessagesFenceOwnerId,
  type InstagramMessagesFenceReservation,
  type InstagramMessagesOperationStore,
} from "../lib/instagram-messages-operation-store.js";
import type { InstagramMessagesSendStore } from "../lib/instagram-messages-send-store.js";
import type { RuntimeStore } from "../lib/runtime-store.js";

/**
 * Meta Data Deletion Request handler plus a capability-scoped deauthorization
 * path that reuses the same verified local purge implementation.
 *
 * The data-deletion request carries an application/x-www-form-urlencoded
 * `signed_request`: `base64url(hmac_sha256(payload)) + "." +
 * base64url(payload)`. The payload JSON carries the signing app's app-scoped
 * `user_id`. We bind verification to provider namespaces, purge only those
 * connections, and answer data deletion with `{ url, confirmation_code }`.
 * Live dashboard verification of the deauthorization request/response contract
 * remains separate; this shared implementation does not establish one.
 */

export type MetaDataDeletionOptions = {
  /**
   * App secrets accepted for signed_request verification, bound to the only
   * provider rows whose app-scoped user ids they are allowed to delete.
   */
  appBindings: MetaDataDeletionAppBinding[];
  connectionsStore?: ConnectionsStore;
  runtimeStore?: RuntimeStore;
  engagementStore?: EngagementStore;
  moderationActionStore?: InstagramCommentModerationStore;
  instagramMessagesOperationStore?: InstagramMessagesOperationStore;
  instagramMessagesSendStore?: InstagramMessagesSendStore;
  unsubscribeInstagramMessages?: (input: {
    connectionId: string;
    credentials: Record<string, unknown>;
  }) => Promise<void>;
  /** Origin used to build the status URL, e.g. https://socialfanout.com */
  publicBaseUrl?: string;
  /** Dedicated callback namespace for one app/capability. Defaults to /v1/meta. */
  routePrefix?: string;
  /** Safe human label used on the scoped status receipt. */
  capabilityLabel?: string;
};

export type MetaDataDeletionAppBinding = {
  appId?:string;
  secret?: string;
  providers: readonly string[];
  /**
   * Whether provider-level account ids may be used to purge legacy runtime
   * records. Disable this when a sibling app can share the same platform
   * account id but owns an independent authorization namespace.
   */
  includePlatformAccountIds?: boolean;
};

type ParsedBoundSignedRequest = {
  appId?:string;
  payload: Record<string, unknown>;
  providers: string[];
  includePlatformAccountIds: boolean;
};

class MetaDataDeletionTemporarilyLockedError extends Error {
  constructor(readonly publicMessage: string) {
    super("Meta data deletion is temporarily locked");
    this.name = "MetaDataDeletionTemporarilyLockedError";
  }
}

async function requireInstagramCommentDeletionFence(
  store: InstagramCommentModerationStore,
  reservation: InstagramCommentConnectionDeletionReservation,
  expectedProviderUserId: string,
  capabilityLabel: string,
): Promise<void> {
  try {
    if (
      await store.renewConnectionDeletion({
        reservation,
        expectedProviderUserId,
      })
    ) {
      return;
    }
  } catch {
    // A storage error is indistinguishable from losing the durable fence.
  }
  throw new MetaDataDeletionTemporarilyLockedError(
    `${capabilityLabel} data deletion lost its safety fence. Retry shortly.`,
  );
}

async function requireInstagramMessagesDeletionFence(
  store: InstagramMessagesOperationStore,
  reservation: InstagramMessagesFenceReservation,
  expectedProviderUserId: string,
  capabilityLabel: string,
): Promise<void> {
  try {
    if (await store.renew({ reservation, expectedProviderUserId })) return;
  } catch {
    // A storage error is indistinguishable from losing the durable fence.
  }
  throw new MetaDataDeletionTemporarilyLockedError(
    `${capabilityLabel} data deletion lost its safety fence. Retry shortly.`,
  );
}

function base64UrlDecode(value: string): Buffer {
  return Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

export function parseSignedRequest(
  signedRequest: string,
  bindings: MetaDataDeletionAppBinding[],
): ParsedBoundSignedRequest | undefined {
  const parts = signedRequest.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
  const [encodedSignature, encodedPayload] = parts;
  const signature = base64UrlDecode(encodedSignature);

  // Preserve compatibility for explicitly configured bindings that repeat an
  // exact secret: coalesce only those values for signature verification, then
  // retain the union of their provider namespaces. Independently configured
  // apps remain isolated, and the signed app-scoped user_id still limits rows.
  const bindingsBySecret = new Map<
    string,
    { providers: Set<string>; includePlatformAccountIds: boolean; appIds:Set<string> }
  >();
  for (const binding of bindings) {
    if (!binding.secret) continue;
    const grouped = bindingsBySecret.get(binding.secret) ?? {
      providers: new Set<string>(),
      appIds:new Set<string>(),
      includePlatformAccountIds: false,
    };
    grouped.appIds.add(binding.appId??'');
    for (const provider of binding.providers) grouped.providers.add(provider);
    grouped.includePlatformAccountIds ||=
      binding.includePlatformAccountIds !== false;
    bindingsBySecret.set(binding.secret, grouped);
  }

  const matches: Array<{
    secret: string;
    appIds:Set<string>;
    providers: Set<string>;
    includePlatformAccountIds: boolean;
  }> = [];
  for (const [secret, grouped] of bindingsBySecret) {
    const expected = createHmac("sha256", secret)
      .update(encodedPayload)
      .digest();
    if (
      signature.length === expected.length &&
      timingSafeEqual(signature, expected)
    ) {
      matches.push({ secret, ...grouped });
    }
  }
  // Different matching secrets are ambiguous. Exact repeated bindings were
  // already coalesced above, so one signed request still maps to one app secret.
  const matched = matches[0];
  if (matches.length !== 1 || !matched || matched.providers.size === 0) {
    return undefined;
  }
  try {
    return {
      payload: JSON.parse(
        base64UrlDecode(encodedPayload).toString("utf-8"),
      ) as Record<string, unknown>,
      ...((matched.appIds.size===1&&/^[0-9]{1,40}$/.test([...matched.appIds][0]))?{appId:[...matched.appIds][0]}:{}),
      providers: [...matched.providers],
      includePlatformAccountIds: matched.includePlatformAccountIds,
    };
  } catch {
    return undefined;
  }
}

export function createMetaDataDeletionRouter(
  options: MetaDataDeletionOptions,
): Router {
  const router = Router();
  const baseUrl = (options.publicBaseUrl ?? BRAND.url).replace(/\/$/, "");
  const routePrefix = normalizeRoutePrefix(options.routePrefix);
  const capabilityLabel = options.capabilityLabel ?? "Meta";

  async function handleCallback(request: Request, response: Response) {
    const signedRequest = request.body?.signed_request;
    if (typeof signedRequest !== "string" || signedRequest.length === 0) {
      response.status(400).json({
        error: {
          code: "missing_signed_request",
          message: "signed_request form parameter is required",
        },
      });
      return;
    }

    const verified = parseSignedRequest(signedRequest, options.appBindings);
    if (!verified) {
      response.status(400).json({
        error: {
          code: "invalid_signed_request",
          message: "signed_request signature verification failed",
        },
      });
      return;
    }

    const userId =
      typeof verified.payload.user_id === "string"
        ? verified.payload.user_id
        : "";
    if (!userId) {
      // Never issue a "deletion complete" contract when we can't identify the
      // user — that would falsely confirm a deletion that never happened.
      response.status(400).json({
        error: {
          code: "missing_user_id",
          message: "signed_request did not contain a user_id to delete",
        },
      });
      return;
    }
    const connectionsStore = options.connectionsStore;
    if (
      !connectionsStore?.listByProviderUser ||
      !connectionsStore.hardDeleteByIds
    ) {
      // Deletion isn't actually wired - fail loudly rather than confirm a no-op.
      console.error(
        "[meta-data-deletion] cannot delete: connections store lacks privacy deletion methods",
      );
      response.status(500).json({
        error: {
          code: "deletion_unavailable",
          message: "data deletion is temporarily unavailable",
        },
      });
      return;
    }
    const guardedProviders=verified.providers.filter(provider=>FACEBOOK_ERASURE_PROVIDERS.has(provider));
    if(connectionsStore.facebookEarlyErase&&guardedProviders.length){
      try{
        if(!verified.appId||guardedProviders.length!==verified.providers.length)throw Error('facebook_erasure_ambiguous_app_or_mixed_scope');
        const erased=await connectionsStore.facebookEarlyErase.erase({kind:'provider_deletion',appId:verified.appId,providers:guardedProviders,providerUserId:userId,includePlatformAccountIds:verified.includePlatformAccountIds,requestDigest:createHash('sha256').update(signedRequest).digest('hex')});
        if(!erased.handled||erased.state!=='completed'){response.status(503).json({... (erased.handled?{policyStatus:erased.policyStatus}:{}),error:{code:'facebook_erasure_pending',message:'The verified local deletion is pending confirmation; no completion receipt has been issued.'}});return;}
        verified.providers=verified.providers.filter(provider=>!FACEBOOK_ERASURE_PROVIDERS.has(provider));
        if(!verified.providers.length){response.json({url:`${baseUrl}${routePrefix}/data-deletion/status?code=${erased.operationId}`,confirmation_code:erased.operationId,policyStatus:erased.policyStatus});return;}
      }catch{response.status(503).json({error:{code:'facebook_erasure_pending',message:'The verified local deletion could not be confirmed; no further purge was attempted.'}});return;}
    }
    const needsModerationGate = verified.providers.includes(
      "instagram_comments",
    );
    const moderationActionStore = needsModerationGate
      ? options.moderationActionStore
      : undefined;
    const needsMessagesGate = verified.providers.includes(
      "instagram_messages",
    );
    const messagesOperationStore = needsMessagesGate
      ? options.instagramMessagesOperationStore
      : undefined;
    if (needsModerationGate && !moderationActionStore) {
      response.status(500).json({
        error: {
          code: "deletion_unavailable",
          message: "data deletion is temporarily unavailable",
        },
      });
      return;
    }
    if (needsMessagesGate && !messagesOperationStore) {
      response.status(500).json({
        error: {
          code: "deletion_unavailable",
          message: "data deletion is temporarily unavailable",
        },
      });
      return;
    }
    if (
      needsModerationGate &&
      !connectionsStore.runIfCurrentInstagramCommentDeletionScope
    ) {
      response.status(500).json({
        error: {
          code: "deletion_unavailable",
          message: "data deletion is temporarily unavailable",
        },
      });
      return;
    }

    let deletedConnections = 0;
    let deletedJobs = 0;
    let deletedEngagementEvents = 0;
    let deletedModerationActions = 0;
    let discardedOutcomeUnknownActions = 0;
    let targetedOutcomeUnknownActions = 0;
    let messagesProviderUnsubscribeFailures = 0;
    const deletionAttemptId = randomBytes(8).toString("hex");
    const logPartialFailure = (failureClass: string): void => {
      console.error(
        JSON.stringify({
          event: "meta_data_deletion_partial_failure",
          deletionAttemptId,
          capabilityLabel,
          deletedConnections,
          deletedJobs,
          deletedEngagementEvents,
          deletedModerationActions,
          discardedOutcomeUnknownActions,
          targetedOutcomeUnknownActions,
          messagesProviderUnsubscribeFailures,
          failureClass,
        }),
      );
    };
    try {
      // Delete dependants first and credentials last. If a storage operation
      // fails, the still-present connection lets a retry find the same ids and
      // finish the purge instead of issuing a false completion receipt.
      for (let pass = 0; pass < 5; pass += 1) {
        const matches = await connectionsStore.listByProviderUser(
          verified.providers,
          userId,
        );
        if (matches.length === 0) break;

        if (!options.runtimeStore?.deleteByAccountIds) {
          throw new Error("runtime store lacks privacy deletion support");
        }
        if (
          options.engagementStore &&
          !options.engagementStore.deleteByConnectionIds
        ) {
          throw new Error("engagement store lacks privacy deletion support");
        }
        // One connection per gate/finalization keeps a partial storage failure
        // retryable without wedging unrelated rows from the same signed user.
        for (const match of matches) {
          const connectionIds = [match.id];
          let platformAccountIds = verified.includePlatformAccountIds
            ? [...new Set(match.platformAccountIds)]
            : [];
          const scopedEffect =
            connectionsStore.runIfCurrentInstagramCommentDeletionScope;
          let gateReservation:
            | InstagramCommentConnectionDeletionReservation
            | undefined;
          let connectionDeleted = false;
          let destructivePurgeStarted = false;
          let gateReservationHandled = false;
          try {
            if (moderationActionStore) {
              const scopedDeletion = await scopedEffect!(
                { id: match.id, expectedProviderUserId: userId },
                async (currentCredentials) => {
                  const gate =
                    await moderationActionStore.claimConnectionDeletion({
                      connectionIds,
                      // A signed privacy request cannot be denied forever by a
                      // settled unknown receipt. Claimed writes still block.
                      blockOutcomeUnknown: false,
                      ownerId:
                        deriveInstagramCommentConnectionDeletionOwnerId([
                          "signed_privacy_allow_outcome_unknown",
                          routePrefix,
                          "instagram_comments",
                          match.id,
                        ]),
                      expectedProviderUserId: userId,
                    });
                  if (gate.kind === "blocked") {
                    throw new MetaDataDeletionTemporarilyLockedError(
                      gate.blockingStatus === "claimed"
                        ? `${capabilityLabel} data deletion is waiting for an in-flight moderation action. Retry shortly.`
                        : `${capabilityLabel} data deletion is already in progress. Retry shortly.`,
                    );
                  }
                  gateReservation = gate.reservation;
                  // A recovered lease may already have removed dependant data.
                  // Never release a claimed privacy gate back into a live row.
                  destructivePurgeStarted = true;
                  targetedOutcomeUnknownActions +=
                    gate.reservation.outcomeUnknownActionCount;

                  try {
                    platformAccountIds = verified.includePlatformAccountIds
                      ? providerAccountIdsFromCredentials(
                          currentCredentials,
                          "instagram_comments",
                        )
                      : [];
                    await requireInstagramCommentDeletionFence(
                      moderationActionStore,
                      gate.reservation,
                      userId,
                      capabilityLabel,
                    );
                    deletedJobs +=
                      await options.runtimeStore!.deleteByAccountIds!(
                        connectionIds,
                        platformAccountIds,
                      );
                    if (options.engagementStore?.deleteByConnectionIds) {
                      await requireInstagramCommentDeletionFence(
                        moderationActionStore,
                        gate.reservation,
                        userId,
                        capabilityLabel,
                      );
                      deletedEngagementEvents +=
                        await options.engagementStore.deleteByConnectionIds(
                          [],
                          platformAccountIds,
                          verified.providers,
                        );
                    }
                    const finalized =
                      await moderationActionStore.finalizeConnectionDeletion({
                        reservation: gate.reservation,
                        expectedProviderUserId: userId,
                        fallbackFinalize: async () => {
                          const attachedEvents =
                            (await options.engagementStore?.deleteByConnectionIds?.(
                              connectionIds,
                              [],
                              verified.providers,
                            )) ?? 0;
                          const removed =
                            await connectionsStore.hardDeleteByIds!(connectionIds);
                          return {
                            deletedConnections: removed,
                            deletedEngagementEvents: attachedEvents,
                          };
                        },
                      });
                    if (finalized.deletedConnections !== 1) {
                      throw new Error(
                        "privacy deletion removed an unexpected connection count",
                      );
                    }
                    deletedConnections += finalized.deletedConnections;
                    deletedEngagementEvents +=
                      finalized.deletedEngagementEvents;
                    deletedModerationActions +=
                      finalized.deletedModerationActions;
                    discardedOutcomeUnknownActions +=
                      gate.reservation.outcomeUnknownActionCount;
                  } catch (error) {
                    try {
                      await moderationActionStore.deferConnectionDeletion(
                        gate.reservation,
                      );
                      gateReservationHandled = true;
                    } catch {
                      // An active gate fails closed until its bounded lease can
                      // be recovered by another authorized privacy attempt.
                    }
                    throw error;
                  }
                },
              );
              if (scopedDeletion.kind === "scope_mismatch") {
                throw new Error("signed deletion subject changed");
              }
              connectionDeleted = true;
            } else if (messagesOperationStore) {
              const gate = await messagesOperationStore.claim({
                connectionId: match.id,
                operation: "deletion",
                ownerId: deriveInstagramMessagesFenceOwnerId([
                  "signed_privacy_allow_subscription_outcome_unknown",
                  routePrefix,
                  "instagram_messages",
                  match.id,
                ]),
                allowSubscriptionOutcomeUnknown: true,
                expectedProviderUserId: userId,
              });
              if (gate.kind === "scope_mismatch") {
                throw new Error("signed deletion subject changed");
              }
              if (gate.kind === "blocked") {
                throw new MetaDataDeletionTemporarilyLockedError(
                  gate.blockingReason === "subscription_in_progress"
                    ? `${capabilityLabel} data deletion is waiting for an in-flight subscription. Retry shortly.`
                    : `${capabilityLabel} data deletion is already in progress. Retry shortly.`,
                );
              }
              destructivePurgeStarted = true;
              try {
                await requireInstagramMessagesDeletionFence(
                  messagesOperationStore,
                  gate.reservation,
                  userId,
                  capabilityLabel,
                );
                if (
                  !gate.reservation.providerUnsubscribed &&
                  options.unsubscribeInstagramMessages
                ) {
                  const currentCredentials =
                    await connectionsStore.getCredentials(match.id);
                  if (!currentCredentials) {
                    throw new Error(
                      "Messages credentials disappeared after deletion claim",
                    );
                  }
                  try {
                    await options.unsubscribeInstagramMessages({
                      connectionId: match.id,
                      credentials: currentCredentials,
                    });
                    await messagesOperationStore.markProviderUnsubscribed({
                      reservation: gate.reservation,
                      expectedProviderUserId: userId,
                    });
                  } catch {
                    // Privacy deletion must still erase local credentials. The
                    // provider deauthorization path can independently revoke.
                    messagesProviderUnsubscribeFailures += 1;
                  }
                }
                await requireInstagramMessagesDeletionFence(
                  messagesOperationStore,
                  gate.reservation,
                  userId,
                  capabilityLabel,
                );
                deletedJobs += await options.runtimeStore.deleteByAccountIds(
                  connectionIds,
                  platformAccountIds,
                );
                await requireInstagramMessagesDeletionFence(
                  messagesOperationStore,
                  gate.reservation,
                  userId,
                  capabilityLabel,
                );
                const finalized = await messagesOperationStore.finalizeDeletion({
                  reservation: gate.reservation,
                  expectedProviderUserId: userId,
                  fallbackFinalize: async () => {
                    await options.instagramMessagesSendStore?.deleteByConnectionIds(
                      connectionIds,
                    );
                    const attachedEvents =
                      (await options.engagementStore?.deleteByConnectionIds?.(
                        connectionIds,
                        [],
                        verified.providers,
                      )) ?? 0;
                    const removed =
                      await connectionsStore.hardDeleteByIds!(connectionIds);
                    return {
                      deletedConnections: removed,
                      deletedEngagementEvents: attachedEvents,
                    };
                  },
                });
                if (finalized.deletedConnections !== 1) {
                  throw new Error(
                    "privacy deletion removed an unexpected connection count",
                  );
                }
                deletedConnections += finalized.deletedConnections;
                deletedEngagementEvents += finalized.deletedEngagementEvents;
                connectionDeleted = true;
              } catch (error) {
                try {
                  await messagesOperationStore.defer(gate.reservation);
                } catch {
                  // Retain the active fence until bounded recovery.
                }
                throw error;
              }
            } else {
              deletedJobs += await options.runtimeStore.deleteByAccountIds(
                connectionIds,
                platformAccountIds,
              );
              if (options.engagementStore?.deleteByConnectionIds) {
                deletedEngagementEvents +=
                  await options.engagementStore.deleteByConnectionIds(
                    connectionIds,
                    platformAccountIds,
                    verified.providers,
                  );
              }
              const removed =
                await connectionsStore.hardDeleteByIds(connectionIds);
              if (removed !== 1) {
                throw new Error(
                  "privacy deletion removed an unexpected connection count",
                );
              }
              deletedConnections += removed;
              connectionDeleted = true;
            }
          } finally {
            if (
              !connectionDeleted &&
              moderationActionStore &&
              gateReservation &&
              !gateReservationHandled
            ) {
              try {
                if (destructivePurgeStarted) {
                  await moderationActionStore.deferConnectionDeletion(
                    gateReservation,
                  );
                } else {
                  await moderationActionStore.releaseConnectionDeletion(
                    gateReservation,
                  );
                }
              } catch {
                // Retaining an active gate fails closed. A bounded lease lets
                // an authorized provider retry recover after a crashed worker.
              }
            }
          }
        }
      }

      const remaining = await connectionsStore.listByProviderUser(
        verified.providers,
        userId,
      );
      if (remaining.length > 0) {
        throw new Error("connections remained after privacy deletion retries");
      }
    } catch (error) {
      logPartialFailure(error instanceof Error ? error.name : "unknown");
      const temporarilyLocked =
        error instanceof MetaDataDeletionTemporarilyLockedError;
      if (temporarilyLocked) response.set("Retry-After", "5");
      response.status(temporarilyLocked ? 503 : 500).json({
        error: {
          code: temporarilyLocked
            ? "deletion_temporarily_locked"
            : "deletion_unavailable",
          message: temporarilyLocked
            ? error.publicMessage
            : "data deletion is temporarily unavailable",
        },
      });
      return;
    }

    const confirmationCode = randomBytes(8).toString("hex");
    console.log(
      JSON.stringify({
        event: "meta_data_deletion",
        deletedConnections,
        deletedJobs,
        deletedEngagementEvents,
        deletedModerationActions,
        discardedOutcomeUnknownActions,
        targetedOutcomeUnknownActions,
        messagesProviderUnsubscribeFailures,
        deletionAttemptId,
        confirmationCode,
      }),
    );

    response.json({
      url: `${baseUrl}${routePrefix}/data-deletion/status?code=${confirmationCode}`,
      confirmation_code: confirmationCode,
    });
  }

  const formParser = express.urlencoded({ extended: false });

  // This service accepts the same verified signed_request purge workflow on
  // both callback paths. Meta dashboard behavior for the dedicated
  // deauthorization callback still requires live app verification; do not
  // infer a provider-guaranteed response contract from this shared handler.
  router.post(`${routePrefix}/data-deletion`, formParser, (req, res, next) => {
    handleCallback(req, res).catch(next);
  });
  router.post(`${routePrefix}/deauthorize`, formParser, (req, res, next) => {
    handleCallback(req, res).catch(next);
  });

  // Legacy synchronous status copy is preserved. Guarded Facebook pages are
  // informational only: an arbitrary public code never verifies completion.
  router.get(`${routePrefix}/data-deletion/status`, (request, response) => {
    if(options.connectionsStore?.facebookEarlyErase&&options.appBindings.some(binding=>binding.providers.some(provider=>FACEBOOK_ERASURE_PROVIDERS.has(provider)))){
      response.set('Cache-Control','no-store').status(200).type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Deletion receipt information — ${BRAND.name}</title></head>
<body style="font-family:system-ui,sans-serif;max-width:560px;margin:80px auto;padding:0 16px">
<h1 style="font-size:20px">Deletion receipt information</h1>
<p>This public page does not verify the status of a particular request. A code in this URL is not proof of completion.</p>
<p>A guarded callback issues a completion receipt only after its authorized local erasure and required policy obligations have been confirmed. Unresolved work remains pending; no provider-side deletion is implied.</p>
<p>Questions? Contact <a href="mailto:${BRAND.supportEmail}">${BRAND.supportEmail}</a>.</p></body></html>`);return;
    }
    const code = String(request.query.code ?? "")
      .replace(/[^a-f0-9]/gi, "")
      .slice(0, 64);
    response.status(200).type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Data deletion status — ${BRAND.name}</title></head>
<body style="font-family:system-ui,sans-serif;max-width:560px;margin:80px auto;padding:0 16px">
<h1 style="font-size:20px">Data deletion complete</h1>
<p>Your ${capabilityLabel} data deletion request${code ? ` (confirmation code <code>${code}</code>)` : ""} has been processed.
The ${BRAND.name} connections, stored credentials, publishing history, authored content references, and engagement data associated with this app were removed. Other independently authorized social apps are not affected.</p>
<p>Questions? Contact <a href="mailto:${BRAND.supportEmail}">${BRAND.supportEmail}</a>.</p>
</body></html>`);
  });

  return router;
}

function normalizeRoutePrefix(value: string | undefined): string {
  const candidate = value?.trim() || "/v1/meta";
  if (!/^\/[a-z0-9/_-]+$/i.test(candidate)) {
    throw new Error(
      "Meta data-deletion routePrefix must be an absolute API path",
    );
  }
  return candidate.replace(/\/$/, "");
}
