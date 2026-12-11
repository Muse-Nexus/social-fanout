import type {OrdinaryTextCommentFeature} from '../../lib/ordinary-text-comment.js';
import type {OrdinaryOwnedV2Feature} from '../../lib/ordinary-owned-v2-feature.js';
import {ordinaryOwnedActor} from '../../routes/ordinary-owned-media.js';
import { isFacebookVideoRequest, FACEBOOK_VIDEO_REPLAY_HOLD, FACEBOOK_VIDEO_UNKNOWN } from '../../lib/facebook-video-outcome.js';
import type { ConnectionsStore } from "../../lib/connections-store.js";
import { Router } from "express";
import type { ApiKeyStore } from "../../lib/api-key-store.js";
import { classifyPublishError } from "../../lib/error-classifier.js";
import type { RuntimeStore } from "../../lib/runtime-store.js";

export function createPostsRouter(
  runtimeStore: RuntimeStore,
  deps: {
    ordinaryOwnedMediaV2?: OrdinaryOwnedV2Feature;
    ordinaryTextComments?: OrdinaryTextCommentFeature;
    apiKeyStore?: ApiKeyStore;
    connectionsStore?: ConnectionsStore;
    resolveUserId?: (bearerToken: string) => Promise<string | undefined>;
  } = {},
): Router {
  const router = Router();
  const { apiKeyStore, resolveUserId } = deps;

  router.get("/", async (req, res, next) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 50, 200);
      if (req.query.scope !== undefined && req.query.scope !== "all" && req.query.scope !== "selected") {
        res.status(400).json({ ok: false, error: { code: "invalid_history_scope", message: "Choose all or selected publishing-key history." } });
        return;
      }
      const visibility = req.query.excludePrivateValidations;
      if (visibility !== undefined && visibility !== "true" && visibility !== "false") {
        res.status(400).json({ ok: false, error: { code: "invalid_history_visibility", message: "Choose true or false for excludePrivateValidations." } });
        return;
      }
      const selectedScope = req.query.scope === "selected";
      if (selectedScope && !req.apiKeyRecordId) {
        res.status(403).json({ ok: false, error: { code: "durable_api_key_required", message: "Select a stored publishing key to view its history." } });
        return;
      }

      // Scope to every key record id the signed-in user owns (the active key
      // plus any others), so the history shows their own posts — not a global
      // feed — and survives key switches. publish_jobs.api_key_id holds the
      // key's short record id, which the auth middleware exposes as
      // req.apiKeyRecordId.
      const apiKeyIds = new Set<string>();
      if (req.apiKeyRecordId) apiKeyIds.add(req.apiKeyRecordId);
      if (!selectedScope && apiKeyStore && resolveUserId) {
        const authHeader = req.header("authorization") ?? "";
        const bearer = authHeader.startsWith("Bearer ")
          ? authHeader.slice("Bearer ".length)
          : "";
        const userId = bearer ? await resolveUserId(bearer) : undefined;
        if (userId) {
          for (const key of await apiKeyStore.list(userId)) {
            apiKeyIds.add(key.id);
          }
        }
      }

      // Scope when we can identify the caller's keys; otherwise (static API key
      // / single-tenant, no record id or session) fall back to unscoped, which
      // matches the prior behavior.
      const posts = await runtimeStore.listPosts(
        limit,
        apiKeyIds.size > 0 ? [...apiKeyIds] : undefined,
        ...(visibility === "true" ? [{ excludePrivateValidations: true }] : []),
      );

      const mediaByJob=new Map<string,unknown>();
      const commentByJob=new Map<string,{state:string}>();
      const mediaActor=ordinaryOwnedActor(req);
      if(deps.ordinaryOwnedMediaV2?.enabled&&mediaActor){const ids=posts.filter(p=>p.apiKeyId===mediaActor.keyId&&p.jobId.startsWith('oow2_')).map(p=>p.jobId);for(let i=0;i<ids.length;i+=100){const items=await deps.ordinaryOwnedMediaV2.history(mediaActor,ids.slice(i,i+100));for(const item of items){if(item&&typeof item==='object'&&typeof item.jobId==='string'&&ids.includes(item.jobId)){mediaByJob.set(item.jobId,item.ownedMedia);const state=item.firstComment?.state;if(typeof state==='string'&&['pending','confirmed','unknown','blocked'].includes(state))commentByJob.set(item.jobId,{state});}}}}

      if(deps.ordinaryTextComments&&mediaActor){const ids=posts.filter(p=>p.apiKeyId===mediaActor.keyId&&/^job_[a-f0-9-]{36}$/.test(p.jobId)).map(p=>p.jobId);for(let i=0;i<ids.length;i+=100){for(const item of await deps.ordinaryTextComments.history(mediaActor,ids.slice(i,i+100))){const state=item?.firstComment?.state;if(ids.includes(item?.jobId)&&typeof state==='string'&&['pending','confirmed','unknown','blocked'].includes(state))commentByJob.set(item.jobId,{state});}}}

      // Exact selected-key ownership only; never query credentials or guess a provider from a native Page ID.
      const needsLegacyProvider = posts.some(post => post.apiKeyId === req.apiKeyRecordId && (!post.provider || post.provider === "pending" || post.provider === "blotato") && isFacebookVideoRequest({...post, provider: "meta"}));
      const ownedConnections = needsLegacyProvider && deps.connectionsStore && req.apiKeyFingerprint && req.apiKeyRecordId
        ? await deps.connectionsStore.list(req.apiKeyFingerprint) : [];
      const decoratedPosts = posts.map((post) => {
        // Only the owner-scoped immutable-command join can supply comment proof.
        const {firstComment:_untrustedComment,...historyPost}=post;
        const ownedProvider = post.apiKeyId === req.apiKeyRecordId
          ? ownedConnections.find(connection => connection.id === (post.originalConnectionId || post.accountId))?.provider
          : undefined;
        const heldVideo = isFacebookVideoRequest(post) || isFacebookVideoRequest({...post, provider: ownedProvider});
        const classification = post.errorMessage
          ? classifyPublishError(post.errorMessage)
          : undefined;
        return {
          ...historyPost,
          ...(commentByJob.has(post.jobId)?{firstComment:commentByJob.get(post.jobId)}:{}),
          ...(mediaByJob.has(post.jobId)?{ownedMedia:mediaByJob.get(post.jobId)}:{}),
          ...(post.status === "failed" && heldVideo ? {replayHeldReason:FACEBOOK_VIDEO_REPLAY_HOLD} : {}),
          errorSeverity: classification?.severity ?? null,
          errorAction: post.status === "action_required" && heldVideo ? FACEBOOK_VIDEO_UNKNOWN : classification?.action ?? null,
          retryable: classification?.retryable ?? false,
          canReplay:
            post.status === "failed" && !heldVideo && !post.privateValidation &&
            post.replayAvailable &&
            classification?.retryable === true,
          // Manual repair/review is separate from automatic retry eligibility.
          // History can include other owned keys; replay uses the selected key.
          canManualReplay:
            post.status === "failed" && !heldVideo && !post.privateValidation &&
            post.provider !== "dry-run" &&
            !post.providerPostId?.trim() &&
            post.replayAvailable &&
            (post.platform !== "facebook" || Boolean(post.originalPageId?.trim())) &&
            Boolean(req.apiKeyRecordId) &&
            post.apiKeyId === req.apiKeyRecordId,
        };
      });

      res.json({
        ok: true,
        posts: decoratedPosts,
        message:
          decoratedPosts.length > 0
            ? undefined
            : "Post history will appear here once you publish via /v1/publish",
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
