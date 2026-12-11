import type {OrdinaryOwnedV2Feature} from '../lib/ordinary-owned-v2-feature.js';
import { validateTwitterText, type TwitterTextValidation } from "../lib/twitter-text-validation.js";
import {ownedV2Request,ownedV2Public} from '../lib/ordinary-owned-v2-command.js';
import {ordinaryOwnedActor,ordinaryOwnedPublicAttempt} from './ordinary-owned-media.js';
import {ordinaryOwnedRequest,type OrdinaryOwnedFeature} from '../lib/ordinary-owned-feature.js';
import {isOrdinaryOwnedJob} from '../lib/ordinary-owned-store.js';
import { createFacebookVideoCommandBinding, stripFacebookVideoCommandMetadata, type FacebookVideoCommandBinding, type FacebookVideoCommandResult } from '../lib/facebook-video-command-admission.js';
import { isFacebookVideoRequest, FacebookVideoOutcomeUnknown, FACEBOOK_VIDEO_UNKNOWN, FACEBOOK_VIDEO_REPLAY_HOLD } from '../lib/facebook-video-outcome.js';
import {rejectGuardedNoSend,guardedPublishDispatch,type GuardedPublishOutcome} from "../lib/guarded-publish-dispatch.js";
import type {PublishQuota,QuotaScope,QuotaReceipt,QuotaActor,QuotaCommandResult,QuotaCommandTarget} from "../lib/publish-quota.js";
import { validateFacebookFirstCommentRequest, type FirstCommentRuntimeFeature } from "../lib/facebook-first-comment-runtime.js";
import { OwnedMediaPublishError, publishFrozenOwnedMedia, type MediaPublishingFeature } from "../lib/media-publishing-feature.js";
import { writeOperationalLog } from '../lib/operational-log.js';
import { createStrictPublishRouter } from "./strict-publish.js";
import { createHash, randomUUID } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { publishWithRetry } from "../lib/publish-retry.js";
import { PublishOutcomeUnknown } from "../lib/publish-outcome-unknown.js";
import {
  createIdempotencyStore,
  type IdempotencyStore,
} from "../lib/idempotency.js";
import type {
  PublishRequest,
  PublishResult,
  SocialPlatform,
  SocialPublisherAdapter,
} from "../adapters/types.js";
import type {
  ConnectionsStore,
  PublicConnection,
} from "../lib/connections-store.js";
import type {
  ApiKeyStore,
  ApiKeyUsageReservationResult,
} from "../lib/api-key-store.js";
import type { RuntimeStore } from "../lib/runtime-store.js";
import type { ProviderRegistry } from "../providers/types.js";
import {
  fetchTikTokCreatorInfo,
  fetchTikTokPublishStatus,
} from "../providers/tiktok.js";
import { classifyPublishError } from "../lib/error-classifier.js";
import { planLimitUpgradeFields } from "../lib/upgrade-links.js";
import {
  X_LINK_PACK_CREDITS,
  X_LINK_PACK_CURRENCY,
  X_LINK_PACK_PRICE_CENTS,
  type XUsageCheckResult,
  type XUsageReservationResult,
  type XUsageStore,
} from "../lib/x-usage-store.js";

const supportedPlatforms = new Set<SocialPlatform>([
  "instagram",
  "facebook",
  "tiktok",
  "youtube",
  "linkedin",
  "twitter",
  "threads",
  "pinterest",
  "reddit",
  "discord",
  "bluesky",
  "email",
  "sms",
]);

const connectionRequiredPlatforms = new Set<SocialPlatform>([
  "bluesky",
  "reddit",
]);

// Multi-target fan-out limits/aliases.
const MAX_FANOUT_TARGETS = 20;
const PLATFORM_ALIASES: Record<string, SocialPlatform> = {
  x: "twitter",
  "x.com": "twitter",
};

export type PublishRouterOptions = {
  ordinaryOwnedMedia?: OrdinaryOwnedFeature;
  ordinaryOwnedMediaV2?: OrdinaryOwnedV2Feature;
  publishQuota?: PublishQuota;
  firstCommentRuntime?: FirstCommentRuntimeFeature;
  mediaPublishing?: MediaPublishingFeature;
  strictPublishAcceptance?: import("../lib/strict-publish-acceptance.js").StrictPublishAcceptance;
  strictPublishLinkedInWorkspaces?: import("../lib/strict-linkedin-release.js").StrictLinkedInWorkspaceRelease;
  strictPublishEnabled?: boolean;
  adapter: SocialPublisherAdapter;
  runtimeStore: RuntimeStore;
  apiKeyStore?: ApiKeyStore;
  connectionsStore?: ConnectionsStore;
  providerRegistry?: ProviderRegistry;
  /** Optional override (tests inject a deterministic clock). */
  idempotencyStore?: IdempotencyStore;
  emitWebhook?: import("../lib/outbound-webhooks.js").WebhookEmitter;
  // Internal activation analytics (distinct from the customer-facing webhook).
  // Lets us measure first-publish / activation; "first" is computed in queries
  // from the per-success publish_succeeded stream, keyed by apiKeyId.
  analytics?: import("../lib/analytics.js").Analytics;
  /** Provider-cost guardrail for X text allowance and linked-post credits. */
  xUsageStore?: XUsageStore;
};

export function createPublishRouter(options: PublishRouterOptions): Router {
  const router = Router();
  router.post('/v1/publish',async(req,res,next)=>{
    const key=req.headers['idempotency-key'],namespace=typeof key==='string'&&key.startsWith('owned-v2:');
    const bodyOwned=isRecord(req.body)&&(req.body.protocol==='ordinary-owned-v2'||(options.ordinaryOwnedMediaV2?.enabled&&Object.hasOwn(req.body,'mediaAssetIds')));
    if(!namespace&&!bodyOwned)return next();res.set('Cache-Control','no-store');
    if(!namespace){res.status(400).json({error:{code:'owned_media_client_upgrade_required'}});return;}
    const f=options.ordinaryOwnedMediaV2,who=ordinaryOwnedActor(req);if(!f?.enabled||!who||options.publishQuota?.enabled){res.status(503).json({error:{code:'owned_media_unavailable'}});return;}
    try{const parsed=ownedV2Request(req.body),prior=await f.lookup(who,key,parsed);
      if(prior.status==='conflict'){res.status(409).json({error:{code:'owned_command_conflict'}});return;}
      if(prior.status==='existing'){res.status(202).json(ownedV2Public(prior.command));return;}
      for(const t of parsed.targets){const entitlement=await checkPublishEntitlement(req,{provider:t.provider,platform:t.platform,accountId:t.connectionId,connectionId:t.connectionId,text:parsed.text} as PublishRequest,options.apiKeyStore);if(!entitlement.ok){res.status(entitlement.status).json({error:{code:entitlement.code,message:entitlement.message}});return;}}
      res.status(202).json(await f.publish(who,key,parsed,createPublishUseReceipt(key)));
    }catch(error){const code=error instanceof Error?error.message:'';if(['owned_comment_instruction','owned_comment_unavailable','owned_v2_shape','owned_v2_target','owned_v2_duplicate_destination','owned_v2_media_unsupported','owned_v2_geometry','owned_v2_caption_required','owned_v2_schedule','owned_v2_schedule_unsupported','owned_v2_asset','owned_v2_identity'].includes(code)){res.status(422).json({retryAllowed:false,error:{code,message:'This selection was rejected before admission. Check the file, caption and destinations. Existing command results are unchanged.'}});return;}if(code==='owned_v2_conflict'){res.status(409).json({error:{code:'owned_command_conflict'}});return;}res.status(503).json({retryAllowed:false,error:{code:'owned_command_unavailable',message:'Keep the original request identity. Check status; do not create a replacement command.'}});}
  });
  // Reserve the new protocol namespace BEFORE strict, comment, fanout and legacy routing.
  router.post('/v1/publish',async(request,response,next)=>{
    const supplied=request.headers['idempotency-key'];
    const namespace=typeof supplied==='string'&&supplied.startsWith('owned-v1:');
    const hasOwned=isRecord(request.body)&&Object.hasOwn(request.body,'mediaAssetIds');
    if(!namespace&&!(options.ordinaryOwnedMedia?.enabled&&hasOwned))return next();
    response.set('Cache-Control','no-store');
    if(!namespace){response.status(400).json({ok:false,error:{code:'owned_media_client_upgrade_required',message:'This upload requires a supported client and its original request identity.'}});return;}
    const feature=options.ordinaryOwnedMedia,who=ordinaryOwnedActor(request);
    if(options.publishQuota?.enabled||!feature?.enabled||!who){response.status(503).json({ok:false,error:{code:'ordinary_owned_unavailable'}});return;}
    try{
      const prior=await feature.lookup(who,supplied,request.body);
      if(prior.status==='conflict'){response.status(409).json({ok:false,error:{code:'ordinary_owned_command_conflict'}});return;}
      if(prior.status==='existing'){response.status(202).json(ordinaryOwnedPublicAttempt(prior.attempt));return;}
      let publishRequest:PublishRequest;
      try{publishRequest=ordinaryOwnedRequest(request.body);}catch{response.status(422).json({ok:false,error:{code:'ordinary_owned_shape_unsupported',message:'Use one uploaded image or video, one Facebook Page, and publish now. Scheduling, comments and fanout are not supported.'}});return;}
      const entitlement=await checkPublishEntitlement(request,publishRequest,options.apiKeyStore);
      if(!entitlement.ok){response.status(entitlement.status).json({ok:false,error:{code:entitlement.code,message:entitlement.message}});return;}
      const result=await feature.publish(who,supplied,request.body,createPublishUseReceipt(supplied));
      if(result.freshAcceptance){
        await recordPublishEntitlementSuccess(request,publishRequest,options.apiKeyStore,result.attempt.jobId);
        try{options.emitWebhook?.(who.keyId,result.attempt.status==='published'?'publish.succeeded':'publish.accepted',{jobId:result.attempt.jobId,platform:'facebook',accountId:publishRequest.accountId,provider:'meta',status:result.attempt.status==='published'?'published':'queued'});}catch{writeOperationalLog('error','ordinary_owned_webhook_pending');}
      }
      response.status(202).json(ordinaryOwnedPublicAttempt(result.attempt));
    }catch{response.status(503).json({ok:false,status:'action_required',outcome:'unknown',retryAllowed:false,error:{code:'ordinary_owned_unknown',message:'Keep the original request. No automatic retry was made.'}});}
  });
  router.use(createStrictPublishRouter(options));
  const idempotencyStore: IdempotencyStore =
    options.idempotencyStore ?? createIdempotencyStore();

  router.post(
    "/v1/publish/tiktok/creator-info",
    async (request, response, next) => {
      try {
        const body = request.body;
        if (!isRecord(body)) {
          response.status(400).json({
            ok: false,
            error: {
              code: "invalid_request",
              message: "Request body must be a JSON object.",
            },
          });
          return;
        }
        const connectionId =
          typeof body.connectionId === "string" ? body.connectionId : "";
        if (!connectionId) {
          response.status(400).json({
            ok: false,
            error: {
              code: "invalid_request",
              message: "connectionId is required.",
            },
          });
          return;
        }
        const resolved = await resolveOwnedTikTokAccessToken(
          request,
          options,
          connectionId,
        );
        if (!resolved.ok) {
          response.status(resolved.status).json({
            ok: false,
            error: { code: resolved.code, message: resolved.message },
          });
          return;
        }
        const creatorInfo = await fetchTikTokCreatorInfo({
          accessToken: resolved.accessToken,
        });
        response.json({ ok: true, provider: "tiktok", creatorInfo });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post("/v1/publish/tiktok/status", async (request, response, next) => {
    try {
      const body = request.body;
      if (!isRecord(body)) {
        response.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message: "Request body must be a JSON object.",
          },
        });
        return;
      }
      const connectionId =
        typeof body.connectionId === "string" ? body.connectionId : "";
      const publishId =
        typeof body.publishId === "string" ? body.publishId : "";
      if (!connectionId || !publishId) {
        response.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message: "connectionId and publishId are required.",
          },
        });
        return;
      }
      const resolved = await resolveOwnedTikTokAccessToken(
        request,
        options,
        connectionId,
      );
      if (!resolved.ok) {
        response.status(resolved.status).json({
          ok: false,
          error: { code: resolved.code, message: resolved.message },
        });
        return;
      }
      const status = await fetchTikTokPublishStatus({
        accessToken: resolved.accessToken,
        publishId,
      });
      response.json({ ok: true, provider: "tiktok", ...status });
    } catch (error) {
      next(error);
    }
  });

  router.get('/v1/publish/first-comment-request-status',async(request,response)=>{
    response.set('Cache-Control','no-store');const feature=options.firstCommentRuntime,key=request.headers['idempotency-key'];
    if(!feature?.enabled||!request.apiKeyOwnerUserId||!request.apiKeyRecordId||!request.apiKeyFingerprint||typeof key!=='string'||key.length>200||!/^[\x21-\x7e]+$/.test(key)){response.status(404).json({ok:false});return;}
    try{const outcome=await feature.statusByRequest({ownerId:request.apiKeyOwnerUserId,keyId:request.apiKeyRecordId,keyFingerprint:request.apiKeyFingerprint},key);if(!outcome){response.status(404).json({ok:false});return;}response.json(outcome);}catch{response.status(503).json({ok:false,error:{code:'first_comment_status_unavailable'}});}
  });
  // Express GET handlers otherwise also accept HEAD, case variants and trailing slashes.
  for (const path of ['/v1/publish/command-capability','/v1/publish/command-status']) {
    router.all(path,(request,response,next)=>{
      response.set('Cache-Control','no-store');
      if(request.method!=='GET'||request.path!==path){response.status(404).json({ok:false});return;}
      next();
    });
  }
  router.get('/v1/publish/command-capability',(_request,response)=>{
    response.json(options.publishQuota?.enabled?{available:true,protocolVersion:1,mode:options.publishQuota.allowDispatch===false?'hold':'guarded'}:{available:false});
  });
  router.get('/v1/publish/command-status',async(request,response)=>{
    const quota=options.publishQuota,actor=guardedActor(request),key=request.headers['idempotency-key'];
    if(!quota?.enabled||!actor){response.status(404).json({ok:false,error:{code:'command_status_unavailable'}});return;}
    if(typeof key!=='string'||!/^[\x21-\x7e]{1,200}$/.test(key)){response.status(400).json({ok:false,error:{code:'command_request_key_required'}});return;}
    try{
      const result=await quota.commandStatus(actor,key);
      if(!result){response.status(404).json({ok:false,error:{code:'command_not_found'}});return;}
      const targets=safeCommandStatusTargets(result);
      response.json({ok:true,protocolVersion:1,requestKey:key,targets});
    }catch{response.status(503).json({ok:false,error:{code:'command_status_unavailable'}});}
  });

  router.get("/v1/publish/replay-capability", (_request,response)=>{response.set("Cache-Control","no-store");response.json(options.publishQuota?.enabled?{available:true,protocolVersion:1}:{available:false});});
  router.get("/v1/publish/replay/:jobId/status",async(request,response)=>{
    response.set("Cache-Control","no-store");
    if(!options.publishQuota?.enabled){response.status(404).json({ok:false,error:{code:"replay_status_unavailable"}});return;}
    try {const key=request.headers["idempotency-key"],id=String(request.params.jobId??"");if(typeof key!=="string"||! /^[\x21-\x7e]{1,200}$/.test(key)){response.status(400).json({ok:false,error:{code:"replay_request_key_required"}});return;}
      const job=await options.runtimeStore.getJobForApiKey?.(id,request.apiKeyRecordId??"");const scope=job&&guardedScope(request,id,job.platform,"replay",key);if(!scope){response.status(404).json({ok:false,error:{code:"job_not_found"}});return;}
      const receipt=await options.publishQuota.status(scope);if(!receipt){response.status(404).json({ok:false,error:{code:"replay_status_unavailable"}});return;}response.json({ok:true,jobId:id,quota:receipt});
    }catch{response.status(503).json({ok:false,error:{code:"replay_status_unavailable"}});}
  });

  router.get("/v1/publish/first-comment-status/:jobId", async (request, response) => {
    response.set("Cache-Control","no-store");
    const feature=options.firstCommentRuntime;
    if(!feature?.enabled||!request.apiKeyOwnerUserId||!request.apiKeyRecordId||!request.apiKeyFingerprint){response.status(404).json({ok:false,error:{code:"job_not_found"}});return;}
    const jobId=String(request.params.jobId??"");
    if(!/^[A-Za-z0-9_-]{1,160}$/.test(jobId)){response.status(404).json({ok:false,error:{code:"job_not_found"}});return;}
    try {const result=await feature.status({ownerId:request.apiKeyOwnerUserId,keyId:request.apiKeyRecordId,keyFingerprint:request.apiKeyFingerprint},jobId);if(!result){response.status(404).json({ok:false,error:{code:"job_not_found"}});return;}response.json(result);}
    catch {response.status(503).json({ok:false,error:{code:"first_comment_status_unavailable"}});}
  });

  router.get("/v1/publish/first-comment-capability", async (request, response) => {
    response.set("Cache-Control", "no-store");
    const feature=options.firstCommentRuntime;
    if (!feature?.enabled || !request.apiKeyOwnerUserId || !request.apiKeyRecordId || !request.apiKeyFingerprint) { response.json({available:false}); return; }
    try { response.json(await feature.capabilities({ownerId:request.apiKeyOwnerUserId,keyId:request.apiKeyRecordId,keyFingerprint:request.apiKeyFingerprint})); }
    catch { response.status(503).json({available:false}); }
  });

  router.post("/v1/publish", async (request, response, next) => {
    // Check retained protected identities before every legacy cache/dispatch family.
    // A changed-body retry cannot escape merely by removing the video target.
    if(!options.publishQuota?.enabled && request.headers["idempotency-key"]!==undefined && !(typeof request.headers["idempotency-key"] === "string" && request.headers["idempotency-key"].startsWith("strict-v1:"))){
      const key=request.headers["idempotency-key"];
      if(typeof key==='string' && /^[\x21-\x7e]{1,200}$/.test(key) && request.apiKeyRecordId && request.apiKeyFingerprint){
        let binding:FacebookVideoCommandBinding;
        try{binding=createFacebookVideoCommandBinding(request.apiKeyRecordId,request.apiKeyFingerprint,key,request.body);}catch{response.status(400).json({ok:false,error:{code:'invalid_video_command_binding'}});return;}
        if(!options.runtimeStore.lookupFacebookVideoCommand){response.status(503).json({ok:false,error:{code:'video_command_lookup_unavailable'}});return;}
        let prior:FacebookVideoCommandResult;try{prior=await options.runtimeStore.lookupFacebookVideoCommand(binding);}catch{prior={status:'unknown'};}
        if(prior.status!=='absent'){replyFacebookVideoCommand(response,prior);return;}
        response.locals.facebookVideoCommandBinding=binding;
      }
      if(potentialFacebookVideoCommand(request.body)&&(!request.apiKeyRecordId||!request.apiKeyFingerprint||typeof key!=='string'||! /^[\x21-\x7e]{1,200}$/.test(key))){response.status(400).json({ok:false,error:{code:'video_command_owned_key_required',message:'A bounded Idempotency-Key and an authenticated stored publishing key are required for protected video commands.'}});return;}
    }

    // Explicit automatic comments cannot fall through legacy parsing, fanout or caching.
    const commentRequested = isRecord(request.body) && (Object.hasOwn(request.body,"firstComment") || (Array.isArray(request.body.targets) && request.body.targets.some((target:unknown)=>isRecord(target)&&Object.hasOwn(target,"firstComment"))));
    if (commentRequested) {
      if (!options.firstCommentRuntime?.enabled) { response.status(503).json({ok:false,error:{code:"first_comment_unavailable",message:"Automatic first comments are not available."}});return; }
      if (!request.apiKeyOwnerUserId || !request.apiKeyRecordId || !request.apiKeyFingerprint) { response.status(403).json({ok:false,error:{code:"first_comment_owned_key_required",message:"An owned stored API key is required."}});return; }
      const key=request.headers["idempotency-key"];
      if(typeof key!=="string"||key.length>200||! /^[\x21-\x7e]+$/.test(key)||key.startsWith("strict-v1:")){response.status(400).json({ok:false,error:{code:"first_comment_request_key_required",message:"Retain a stable Idempotency-Key for this exact publish command."}});return;}
      let parsed;
      try { parsed=validateFacebookFirstCommentRequest(request.body); }
      catch { response.status(400).json({ok:false,error:{code:"first_comment_shape_unsupported",message:"Use one Facebook Page, exact comment and Comments connection, and text or one supported image. Fanout, replay, strict, uploads and video are not supported with this option."}});return; }
      try {
        const result=await options.firstCommentRuntime.execute({actor:{ownerId:request.apiKeyOwnerUserId,keyId:request.apiKeyRecordId,keyFingerprint:request.apiKeyFingerprint},requestKey:key,request:parsed});
        const status=result.status==="published"?200:result.status==="conflict"?409:result.status==="blocked"?503:202;
        response.status(status).json(result);
      } catch { response.status(503).json({ok:false,status:"unknown",parentOutcome:"unknown",firstComment:{status:"pending"},accounting:"pending",error:{code:"first_comment_request_unknown",message:"The original request could not be confirmed. Retain its key and check its status; no automatic retry was made."}}); }
      return;
    }

    // A strict request key must never fall through to legacy single/fanout dispatch,
    // including while strict publishing is disabled during rollout or rollback.
    if (typeof request.headers["idempotency-key"] === "string" && request.headers["idempotency-key"].startsWith("strict-v1:")) {
      response.status(409).json({ ok: false, error: { code: "strict_endpoint_required", message: "Use the strict endpoint and original request key. Legacy dispatch is forbidden for strict keys." } });
      return;
    }
    if(options.publishQuota?.enabled && !(isRecord(request.body)&&request.body.dryRun===true)){
      const actor=guardedActor(request),key=request.headers["idempotency-key"];
      if(!actor){response.status(403).json({ok:false,error:{code:"publish_quota_identity_required"}});return;}
      if(typeof key!=="string"||! /^[\x21-\x7e]{1,200}$/.test(key)){response.status(400).json({ok:false,error:{code:"publish_request_key_required",message:"Retain one Idempotency-Key for this exact publish command."}});return;}
      if(!isRecord(request.body)){response.status(400).json({ok:false,error:{code:"invalid_request"}});return;}
      try {const existing=await options.publishQuota.commandLookup(actor,key,request.body);if(existing){replyGuardedCommand(response,existing);return;}}
      catch{response.status(503).json({ok:false,error:{code:"publish_command_lookup_pending",message:"Keep this request key. Command lookup could not be confirmed; no new post was sent."}});return;}
    }
    if(options.publishQuota?.enabled&&options.publishQuota.allowDispatch===false){response.status(503).json({ok:false,error:{code:"publish_guard_held",message:"New publishing is paused; existing command receipts remain available."}});return;}
    // Validate before legacy Meta expansion can discard an explicit selector.
    const selectorError = isRecord(request.body)
      ? invalidExplicitPublishSelector(request.body)
      : undefined;
    if (selectorError) {
      response.status(400).json({ ok: false, error: { code: "invalid_request", message: selectorError } });
      return;
    }
    // Owned media requires a DURABLE request fence before any job is created.
    // Legacy response caching is not an in-flight/unknown-outcome boundary.
    const ownsMediaRequest=isRecord(request.body)&&Object.hasOwn(request.body,"mediaAssetIds");
    if(ownsMediaRequest){
      // Retained command recovery above stays authoritative. Validate fresh X
      // content before consuming the legacy owned-upload request fence.
      const body = request.body as Record<string, unknown>;
      const platforms = Array.isArray(body.targets)
        ? body.targets.map((target) => normalizePlatform(typeof target === "string" ? target : isRecord(target) ? target.platform : undefined))
        : [normalizePlatform(body.platform)];
      if (platforms.includes("twitter") && typeof body.text === "string") {
        const validation = validateTwitterText(body.text);
        if (!validation.valid) {
          response.status(422).json({ ok: false, error: { code: validation.code, message: validation.message } });
          return;
        }
      }
      if(!request.apiKeyRecordId||!options.mediaPublishing){response.status(503).json({ok:false,error:{code:"uploads_unavailable"}});return;}
      const key=request.headers["idempotency-key"];
      if((!options.publishQuota?.enabled||request.body.dryRun!==true)&&(typeof key!=="string"||!key.trim()||key.length>200||!/^[\x21-\x7e]+$/.test(key))){response.status(400).json({ok:false,error:{code:"media_idempotency_key_required",message:"Owned media requires a stable Idempotency-Key; retain it for this exact request."}});return;}
      if(!options.publishQuota?.enabled)try{if(!await options.mediaPublishing.admitRequest(request.apiKeyRecordId,key,request.body)){response.status(409).json({ok:false,error:{code:"media_request_already_attempted",message:"This media request key was already used. Check Posts and the native account. No new post was sent; do not change the key to retry an unknown outcome."}});return;}}
      catch{response.status(503).json({ok:false,error:{code:"media_request_admission_unknown",message:"Request admission could not be confirmed. Keep the same key and check Posts; nothing is retried automatically."}});return;}
    }
    // Opt-in idempotency: when the client sends an `Idempotency-Key` header, a
    // replay returns the first response verbatim instead of publishing again.
    // It collapses retries that arrive AFTER the first response completed (e.g.
    // a client that timed out and re-sent); it does NOT serialize two genuinely
    // concurrent in-flight requests (nothing is cached until the first completes).
    // Inert without the header. Wraps response.json so it covers the single and
    // fan-out paths below.
    const idemHeader = request.headers["idempotency-key"];
    // Namespace by the caller's identity so two different API keys can never
    // collide on the same key value (which would leak one caller's response to
    // another). If we can't identify the caller, skip idempotency entirely —
    // never collapse distinct callers into a shared bucket.
    const idemOwner = request.apiKeyRecordId ?? request.apiKeyFingerprint;
    const idempotencyKey =
      typeof idemHeader === "string" && idemHeader.trim() && idemOwner
        ? `${idemOwner}:${idemHeader.trim()}`
        : undefined;
    const publishUseReceipt = createPublishUseReceipt(idempotencyKey);
    if (idempotencyKey && !ownsMediaRequest && !options.publishQuota?.enabled && !potentialFacebookVideoCommand(request.body)) {
      const cached = await idempotencyStore.get(idempotencyKey);
      if (cached) {
        const requestedValidation = isRecord(request.body) && request.body.dryRun === true;
        if (isValidationResponse(cached.body) !== requestedValidation) {
          response.status(409).json({
            ok: false,
            error: {
              code: "idempotency_mode_conflict",
              message: "This key already belongs to a different validation or live request. No post was sent by this request. Use separate keys for validation and an explicitly approved live post; retain the original live key for recovery.",
            },
          });
          return;
        }
        response.status(cached.status).json(cached.body);
        return;
      }
      const sendJson = response.json.bind(response);
      response.json = ((body: unknown) => {
        // Cache ONLY fully-successful 2xx responses. Never cache:
        //  - non-2xx (validation 400, quota 402, auth 401, 404, 429, 5xx) —
        //    state-dependent/transient; a retry must re-evaluate (e.g. after a
        //    plan upgrade or quota reset).
        //  - fan-out responses where any target failed (the endpoint returns 200
        //    with ok:false + summary.failed>0) — caching would suppress retries
        //    of the failed targets.
        if (
          response.statusCode >= 200 &&
          response.statusCode < 300 &&
          isFullSuccessBody(body)
        ) {
          // Fire-and-forget: the response is already being sent, and caching is
          // best-effort — a DB hiccup must never break a successful publish.
          void idempotencyStore
            .set(idempotencyKey, {
              status: response.statusCode,
              body: publishResponseForIdempotency(body),
            })
            .catch(() => {});
        }
        return sendJson(body);
      }) as typeof response.json;
    }

    // Multi-target fan-out (one call -> many platforms) is detected by a
    // `targets` array. The single-target path below is left unchanged.
    if (isRecord(request.body) && Array.isArray(request.body.targets)) {
      try {
        await handleFanoutPublish(
          request,
          response,
          request.body,
          options,
          publishUseReceipt,
        );
      } catch (error) {
        next(error);
      }
      return;
    }

    // The legacy Page-linked Meta connection publishes under the
    // pseudo-platform "meta": one Meta OAuth connection backs both a Facebook
    // Page and its linked Instagram account. Expand it into a fan-out to the
    // two real platforms (reusing the same connection id) so a single call
    // posts to both. The Meta provider routes each leg by platform; Instagram
    // still requires mediaUrls and reports its own per-target error if missing.
    if (isRecord(request.body) && request.body.platform === "meta") {
      const body = request.body;
      const accountId =
        typeof body.accountId === "string" ? body.accountId : undefined;
      const connectionId =
        typeof body.connectionId === "string" ? body.connectionId : undefined;
      // Forward an explicit Page selection to both legs so a multi-page Meta
      // connection posts to the chosen Facebook Page (and its linked Instagram
      // account) instead of always falling back to defaultPageId.
      const pageId =
        typeof body.pageId === "string" && body.pageId.trim() !== ""
          ? body.pageId
          : undefined;
      const metaFanoutBody: Record<string, unknown> = {
        text: body.text,
        mediaUrls: body.mediaUrls ?? body.media ?? [],
        ...(body.mediaAssetIds !== undefined ? { mediaAssetIds: body.mediaAssetIds } : {}),
        scheduledAt: body.scheduledAt ?? null,
        ...(body.dryRun === true ? { dryRun: true } : {}),
        targets: (["facebook", "instagram"] as const).map((platform) => ({
          platform,
          ...(accountId ? { accountId } : {}),
          ...(connectionId ? { connectionId } : {}),
          ...(pageId ? { pageId } : {}),
        })),
      };
      try {
        await handleFanoutPublish(
          request,
          response,
          metaFanoutBody,
          options,
          publishUseReceipt,
        );
      } catch (error) {
        next(error);
      }
      return;
    }

    const parsed = parsePublishRequest(request.body);

    if (!parsed.ok) {
      response.status(400).json({
        ok: false,
        error: {
          code: "invalid_request",
          message: parsed.message,
        },
      });
      return;
    }

    const resolvedConnection = await resolvePublishConnection(
      request,
      parsed.value,
      options.connectionsStore,
    );

    if (resolvedConnection.kind === "unauthorized") {
      response.status(401).json({
        ok: false,
        error: {
          code: "unauthorized",
          message: "A valid API key is required.",
        },
      });
      return;
    }

    if (resolvedConnection.kind === "missing") {
      response.status(404).json({
        ok: false,
        error: {
          code: "connection_not_found",
          message: `No active connection found for accountId "${parsed.value.accountId}".`,
        },
      });
      return;
    }

    const publishRequest: PublishRequest = {
      ...(resolvedConnection.kind === "found"
        ? {
            ...parsed.value,
            accountId: resolvedConnection.connection.id,
            connectionId: resolvedConnection.connection.id,
            provider: resolvedConnection.connection.provider,
          }
        : parsed.value),
      ...(request.mcpInternalGrant
        ? { connectorRetryPolicy: "single-attempt" as const }
        : {}),
    };

    if (isUnsupportedPinterestSchedule(publishRequest)) {
      response.status(400).json({
        ok: false,
        error: {
          code: "pinterest_schedule_not_supported",
          message:
            "Pinterest publishes must be sent immediately. Social Fanout does not retain Pinterest Board identifiers for future scheduling.",
        },
      });
      return;
    }

    const preflight = await checkPublishEntitlement(
      request,
      publishRequest,
      options.apiKeyStore,
    );
    if (!preflight.ok) {
      response.status(preflight.status).json({
        ok: false,
        error: {
          code: preflight.code,
          message: preflight.message,
        },
        ...planLimitUpgradeFields(preflight),
        ...(preflight.usage ? { usage: preflight.usage } : {}),
        ...(preflight.entitlements
          ? { entitlements: preflight.entitlements }
          : {}),
        ...(preflight.usage
          ? { nextResetAt: nextResetAtFromUsage(preflight.usage) }
          : {}),
      });
      return;
    }
    const xPreflight = await checkXPublishEntitlement(
      request,
      publishRequest,
      options.xUsageStore,
    );
    if (xPreflight && !xPreflight.ok) {
      response.status(xPreflight.status).json(xUsageErrorBody(xPreflight));
      return;
    }

    if (publishRequest.mediaAssetIds?.length) {
      if (!options.mediaPublishing || !request.apiKeyRecordId) { response.status(503).json({ok:false,error:{code:"uploads_unavailable",message:"Owned uploads are not enabled."}}); return; }
      if(options.mediaPublishing.atomicReceipts && !options.publishQuota?.enabled){response.status(503).json({ok:false,error:{code:"owned_media_guarded_quota_required",message:"Owned uploads are held until durable publishing accounting is available."}});return;}
      try { await options.mediaPublishing.validate(request.apiKeyRecordId,publishRequest); }
      catch { response.status(422).json({ok:false,error:{code:"owned_media_invalid",message:"Selected media is unavailable or incompatible with this destination."}});return; }
    }
    let job:{id:string};let mappedStatus:string|undefined;
    if(options.publishQuota?.enabled&&!publishRequest.dryRun){
      if(publishRequest.platform==='pinterest'){response.status(503).json({ok:false,error:{code:"guarded_pinterest_unavailable"}});return;}
      let intake:QuotaCommandResult;
      try{intake=await options.publishQuota.commandAdmit(guardedActor(request)!,String(request.headers["idempotency-key"]),request.body,[{index:0,request:publishRequest}]);}catch{response.status(503).json({ok:false,error:{code:"publish_command_admission_pending",message:"Retain this request key. Admission is uncertain; no post was retried."}});return;}
      if(intake.status!=='admitted'){replyGuardedCommand(response,intake);return;}
      if(intake.targets.length!==1||intake.targets[0].index!==0||canonicalCommand(intake.targets[0].request)!==canonicalCommand(publishRequest))throw Error('quota_command_binding_invalid');
      job={id:intake.targets[0].jobId};mappedStatus=intake.targets[0].status;
    }else if(isFacebookVideoRequest(publishRequest)&&!publishRequest.dryRun&&request.headers['idempotency-key']!==undefined){
      const binding=response.locals.facebookVideoCommandBinding as FacebookVideoCommandBinding|undefined;
      if(!binding||!options.runtimeStore.admitFacebookVideoCommand){replyFacebookVideoCommand(response,{status:'unknown'});return;}
      let admission:FacebookVideoCommandResult;try{admission=await options.runtimeStore.admitFacebookVideoCommand(binding,[publishRequest],publishUseReceipt);}catch{admission={status:'unknown'};}
      if(admission.status!=='admitted'){replyFacebookVideoCommand(response,admission);return;}
      if(admission.jobs.length!==1)throw Error('invalid_video_command_admission');job={id:admission.jobs[0].id};
    }else job=await options.runtimeStore.createPendingPublish(publishRequest,{apiKeyId:request.apiKeyRecordId??null,publishUseReceipt});

    if (publishRequest.mediaAssetIds?.length && !publishRequest.dryRun) {
      try { await options.mediaPublishing!.pin(request.apiKeyRecordId!,job.id,publishRequest); }
      catch { if(options.publishQuota?.enabled){const scope=guardedScope(request,job.id,publishRequest.platform,'initial',null)!;const outcome=await rejectGuardedNoSend(options.publishQuota,scope,publishRequest,'owned_media_changed');response.status(outcome.code==='owned_media_changed'?409:503).json(guardedHeldBody(job.id,outcome));return;}await options.runtimeStore.markPublishFailed(job.id,new Error("Owned media could not be pinned."));response.status(409).json({ok:false,jobId:job.id,error:{code:"owned_media_changed",message:"Media changed before sending. Nothing was sent."}});return; }
    }

    // If scheduledAt is in the future, persist as "scheduled" and return
    // 202 without dispatching to the provider. The scheduled-publish tick
    // worker (see src/lib/scheduled-publish.ts) will pick it up when due.
    const scheduledAtMs = parseFutureSchedule(publishRequest.scheduledAt);
    if (scheduledAtMs && !publishRequest.dryRun) {
      if (mappedStatus!=="scheduled" && options.runtimeStore.markPublishScheduled) {
        try {
          await options.runtimeStore.markPublishScheduled(job.id);
        } catch (error) {
          writeOperationalLog('error', 'failed_to_mark_publish_job_scheduled');
        }
      }
      options.emitWebhook?.(request.apiKeyRecordId, "publish.scheduled", {
        jobId: job.id,
        platform: publishRequest.platform,
        accountId: publishRequest.accountId,
        scheduledAt: publishRequest.scheduledAt,
        provider: publishRequest.provider ?? "scheduled",
      });
      response.status(202).json({
        ok: true,
        jobId: job.id,
        status: "scheduled",
        scheduledAt: publishRequest.scheduledAt,
        provider: publishRequest.provider ?? "scheduled",
        ...(preflight.usage ? { usage: preflight.usage } : {}),
        ...(preflight.entitlements
          ? { entitlements: preflight.entitlements }
          : {}),
        ...(xPreflight ? { xUsage: xPreflight.snapshot } : {}),
      });
      return;
    }

    if (publishRequest.dryRun) {
      // Dry-run is a no-op against the provider and against usage. It returns
      // what a real publish would consume so callers can preflight from the
      // API the same way the dashboard preflights from the UI.
      const wouldReserve = wouldReserveForDryRun(
        publishRequest.platform,
        preflight,
      );
      const result = {
        ok: true,
        provider: "dry-run",
        providerPostId: `dryrun_${job.id}`,
        status: "queued",
      } as const;
      try {
        await options.runtimeStore.markPublishSucceeded(
          job.id,
          result,
          publishRequest.platform,
        );
      } catch (error) {
        writeOperationalLog('error', 'failed_to_persist_dry_run_publish_job');
      }
      response.status(202).json({
        ...result,
        jobId: job.id,
        dryRun: true,
        ...(preflight.usage ? { usage: preflight.usage } : {}),
        ...(preflight.entitlements
          ? { entitlements: preflight.entitlements }
          : {}),
        wouldReserve,
        ...(xPreflight
          ? {
              xUsage: xPreflight.snapshot,
              xWouldUse:
                xPreflight.kind === "link" ? "link_credit" : "text_allowance",
            }
          : {}),
        ...(preflight.usage
          ? { nextResetAt: nextResetAtFromUsage(preflight.usage) }
          : {}),
      });
      return;
    }

    if(options.publishQuota?.enabled){
      const guarded=await guardedRoutePublish(options,request,job.id,publishRequest,"initial",null);
      response.status(202).json(guarded.accepted?{...guarded.result,jobId:job.id,...(guarded.quota?{quota:guarded.quota}:{})}:guardedHeldBody(job.id,guarded));return;
    }

    let xReservation: XUsageReservationResult | { ok: true };
    try {
      xReservation = await reserveXPublishEntitlement(
        request,
        job.id,
        publishRequest,
        options.xUsageStore,
      );
    } catch (error) {
      await options.runtimeStore
        .markPublishFailed(
          job.id,
          error instanceof Error
            ? error
            : new Error("X usage allowance is temporarily unavailable"),
        )
        .catch(() => undefined);
      next(error);
      return;
    }
    if (!xReservation.ok) {
      await options.runtimeStore.markPublishFailed(
        job.id,
        new Error(xReservation.message),
      );
      response.status(xReservation.status).json(xUsageErrorBody(xReservation));
      return;
    }
    let providerAccepted = false;
    let acceptedVideoReceipt: PublishResult | undefined;
    try {
      const provider =
        publishRequest.provider && options.providerRegistry
          ? options.providerRegistry.get(publishRequest.provider)
          : undefined;
      const result = await publishOwnedOrExternal(options,request.apiKeyRecordId,job.id,publishRequest,
        value => provider ? provider.publishPost(value) : options.adapter.publishPost(value));
      providerAccepted = true;
      if (isFacebookVideoRequest(publishRequest)) {
        acceptedVideoReceipt = result;
        await options.runtimeStore.markPublishSucceeded(job.id, result, publishRequest.platform);
      }
      await commitXReservation(options.xUsageStore, xReservation);

      // Only after the provider has accepted the publish do we consume the
      // plan slot. Provider failures (TikTok 400, Reddit rule reject, 5xx)
      // must not burn a customer's monthly platform slot.
      await recordPublishEntitlementSuccess(
        request,
        publishRequest,
        options.apiKeyStore,
        job.id,
      );

      try {
        if (!acceptedVideoReceipt) await options.runtimeStore.markPublishSucceeded(
          job.id,
          result,
          publishRequest.platform,
        );
      } catch (error) {
        writeOperationalLog('error', 'failed_to_persist_successful_publish_job');
      }

      options.emitWebhook?.(
        request.apiKeyRecordId,
        result.status === "published"
          ? "publish.succeeded"
          : "publish.accepted",
        {
          jobId: job.id,
          platform: publishRequest.platform,
          accountId: publishRequest.accountId,
          provider: result.provider,
          ...providerReceiptForWebhook(
            publishRequest.platform,
            result.providerPostId,
          ),
          status: result.status,
        },
      );

      options.analytics?.record({
        eventType:
          result.status === "published"
            ? "publish_succeeded"
            : "publish_accepted",
        ...(request.apiKeyRecordId
          ? { apiKeyId: request.apiKeyRecordId }
          : {}),
        ...(request.apiKeyRecordId && request.apiKeyFingerprint
          ? { apiKeyFingerprint: request.apiKeyFingerprint }
          : {}),
        properties: {
          platform: publishRequest.platform,
          provider: result.provider,
          mode: "single",
          plan: request.apiKeyBilling?.plan,
        },
      });

      response.status(202).json({
        ...result,
        jobId: job.id,
      });
    } catch (error) {
      if (error instanceof FacebookVideoOutcomeUnknown || acceptedVideoReceipt) {
        await options.runtimeStore.markPublishOutcomeUnknown?.(job.id).catch(()=>undefined);
        response.status(202).json({ok:false,jobId:job.id,status:"action_required",error:{code:"publish_outcome_pending",message:FACEBOOK_VIDEO_UNKNOWN}});return;
      }
      if (error instanceof PublishOutcomeUnknown || (error instanceof OwnedMediaPublishError && error.outcomeUnknown)) {
        await options.runtimeStore.markPublishOutcomeUnknown?.(job.id).catch(()=>undefined);
        response.status(202).json({ok:false,jobId:job.id,status:"action_required",error:{code:"publish_outcome_pending",message:error.message}});return;
      }
      if (!providerAccepted) {
        await releaseXReservation(options.xUsageStore, xReservation);
      }
      await options.runtimeStore.markPublishFailed(
        job.id,
        publishErrorForPersistence(publishRequest.platform, error),
      );
      const failMessage =
        error instanceof Error ? error.message : String(error);
      const classified = classifyPublishError(failMessage);
      options.emitWebhook?.(request.apiKeyRecordId, "publish.failed", {
        jobId: job.id,
        platform: publishRequest.platform,
        accountId: publishRequest.accountId,
        provider: publishRequest.provider ?? null,
        error: failMessage,
        severity: classified.severity,
        retryable: classified.retryable,
      });
      next(error);
    }
  });

  // Replay a previously-failed publish job: re-run its stored original request
  // through the same provider pipeline, bump retryCount, and return a classified
  // result so the caller (or an external monitor) can decide whether to auto-retry.
  router.post("/v1/publish/replay/:jobId", async (request, response, next) => {
    if (isRecord(request.body) && Object.hasOwn(request.body,"firstComment")) { response.status(400).json({ok:false,error:{code:"first_comment_replay_forbidden",message:"Automatic first comments cannot be added by replay."}});return; }
    if (typeof request.headers["idempotency-key"] === "string" && request.headers["idempotency-key"].startsWith("strict-v1:")) {
      response.status(409).json({ ok: false, error: { code: "strict_replay_forbidden", message: "Strict request keys cannot authorize legacy replay." } });
      return;
    }
    try {
      const store = options.runtimeStore;
      if (!store.getJob || !store.recordRetry) {
        response.status(501).json({
          ok: false,
          error: {
            code: "not_implemented",
            message: "Replay is not supported by this runtime store.",
          },
        });
        return;
      }

      const ownerId = request.apiKeyRecordId ?? null;
      const jobId = String(request.params.jobId ?? "");
      const job = await store.getJob(jobId);

      // Ownership: jobs are stamped with the originating api key record id.
      if (!job || (job.apiKeyId ?? null) !== ownerId) {
        response.status(404).json({
          ok: false,
          error: { code: "job_not_found", message: "Publish job not found." },
        });
        return;
      }
      if(isOrdinaryOwnedJob(job)){response.status(409).json({ok:false,error:{code:'owned_media_replay_forbidden'}});return;}
      if (job.originalRequest && Object.hasOwn(job.originalRequest,"firstComment")) { response.status(409).json({ok:false,error:{code:"first_comment_replay_forbidden",message:"Keep the original request key. A comment outcome cannot authorize publishing the post again."}});return; }
      if (job.originalRequest?.mediaAssetIds?.length) { response.status(409).json({ok:false,error:{code:"owned_media_replay_forbidden",message:"Owned-media attempts cannot be replayed. Review the original job and native account first."}});return; }
      if (job.strictPublish) {
        response.status(409).json({ ok: false, error: { code: "strict_replay_forbidden", message: "Strict jobs cannot be replayed. Look up the original request key." } });
        return;
      }
      let replayCommandKey:string|null=null;
      if(options.publishQuota?.enabled){
        const supplied=request.headers["idempotency-key"];
        if(typeof supplied!=="string"||! /^[\x21-\x7e]{1,200}$/.test(supplied)){response.status(400).json({ok:false,error:{code:"replay_request_key_required",message:"Retain one Idempotency-Key for this replay command."}});return;}
        replayCommandKey=supplied;
        const scope=guardedScope(request,job.id,job.platform,"replay",supplied);
        if(!scope){response.status(503).json({ok:false,error:{code:"publish_quota_identity_required"}});return;}
        const existing=await options.publishQuota.status(scope);
        if(existing){response.status(202).json({ok:true,jobId:job.id,quota:existing});return;}
      }
      if(options.publishQuota?.enabled&&options.publishQuota.allowDispatch===false){response.status(503).json({ok:false,error:{code:"publish_guard_held"}});return;}
      if (job.status !== "failed") {
        response.status(409).json({
          ok: false,
          error: {
            code: "not_failed",
            message: `Only failed jobs can be replayed (job is "${job.status}").`,
          },
        });
        return;
      }
      const original = job.originalRequest ? stripFacebookVideoCommandMetadata(job.originalRequest) : undefined;
      if (!original || !original.accountId || !original.platform) {
        response.status(409).json({
          ok: false,
          error: {
            code: "no_original_request",
            message: "This job has no stored request to replay.",
          },
        });
        return;
      }

      if (isFacebookVideoRequest({...original,provider:original.provider ?? job.provider})) {
        response.status(409).json({ok:false,error:{code:"facebook_video_replay_held",message:FACEBOOK_VIDEO_REPLAY_HOLD}});return;
      }

      if (original.platform === "pinterest") {
        response.status(409).json({
          ok: false,
          error: {
            code: "pinterest_replay_not_supported",
            message:
              "Pinterest publishes cannot be replayed because Social Fanout does not retain the selected Board identifier. Choose the Board again and submit a new publish request.",
          },
        });
        return;
      }

      const publishRequest: PublishRequest = { ...original, dryRun: false };

      const resolved = await resolvePublishConnection(
        request,
        publishRequest,
        options.connectionsStore,
      );
      if (resolved.kind === "unauthorized") {
        response.status(401).json({
          ok: false,
          error: { code: "unauthorized", message: "A valid API key is required." },
        });
        return;
      }
      if (resolved.kind === "missing") {
        response.status(404).json({
          ok: false,
          error: {
            code: "connection_not_found",
            message: `No active connection found for accountId "${publishRequest.accountId}".`,
          },
        });
        return;
      }
      if (resolved.kind === "found") {
        publishRequest.accountId = resolved.connection.id;
        publishRequest.connectionId = resolved.connection.id;
        publishRequest.provider = resolved.connection.provider;
      }

      // Legacy rows may identify Meta only after resolving the owned connection.
      if (isFacebookVideoRequest(publishRequest)) {
        response.status(409).json({ok:false,error:{code:"facebook_video_replay_held",message:FACEBOOK_VIDEO_REPLAY_HOLD}});return;
      }

      const preflight = await checkPublishEntitlement(
        request,
        publishRequest,
        options.apiKeyStore,
      );
      if (!preflight.ok) {
        response.status(preflight.status).json({
          ok: false,
          error: { code: preflight.code, message: preflight.message },
          ...planLimitUpgradeFields(preflight),
          ...(preflight.usage ? { usage: preflight.usage } : {}),
        });
        return;
      }
      const xPreflight = await checkXPublishEntitlement(
        request,
        publishRequest,
        options.xUsageStore,
      );
      if (xPreflight && !xPreflight.ok) {
        response.status(xPreflight.status).json(xUsageErrorBody(xPreflight));
        return;
      }

      if(options.publishQuota?.enabled){
        const guarded=await guardedRoutePublish(options,request,job.id,publishRequest,"replay",replayCommandKey,original);
        response.status(202).json(guarded.accepted?{...guarded.result,jobId:job.id,replay:true,...(guarded.quota?{quota:guarded.quota}:{})}:guardedHeldBody(job.id,guarded));return;
      }

      const xReservation = await reserveXPublishEntitlement(
        request,
        job.id,
        publishRequest,
        options.xUsageStore,
      );
      if (!xReservation.ok) {
        response.status(xReservation.status).json(xUsageErrorBody(xReservation));
        return;
      }
      let providerAccepted = false;
      try {
        const provider =
          publishRequest.provider && options.providerRegistry
            ? options.providerRegistry.get(publishRequest.provider)
            : undefined;
        const providerRequest = publishRequestForProvider(publishRequest);
        const result = await publishWithRetry(
          () =>
            provider
              ? provider.publishPost(providerRequest)
              : options.adapter.publishPost(providerRequest),
          publishRetryOptions(publishRequest),
        );
        providerAccepted = true;
        await commitXReservation(options.xUsageStore, xReservation);

        await recordPublishEntitlementSuccess(
          request,
          publishRequest,
          options.apiKeyStore,
          job.id,
        );
        try {
          await store.markPublishSucceeded(
            job.id,
            result,
            publishRequest.platform,
          );
        } catch (persistError) {
          writeOperationalLog('error', 'failed_to_persist_replayed_publish_job');
        }
        const retried = await store.recordRetry(job.id);

        options.emitWebhook?.(
          request.apiKeyRecordId,
          result.status === "published"
            ? "publish.succeeded"
            : "publish.accepted",
          {
            jobId: job.id,
            platform: publishRequest.platform,
            accountId: publishRequest.accountId,
            provider: result.provider,
            ...providerReceiptForWebhook(
              publishRequest.platform,
              result.providerPostId,
            ),
            status: result.status,
            replay: true,
            retryCount: retried.retryCount ?? null,
          },
        );
        options.analytics?.record({
          eventType:
            result.status === "published"
              ? "publish_succeeded"
              : "publish_accepted",
          ...(request.apiKeyRecordId
            ? { apiKeyId: request.apiKeyRecordId }
            : {}),
          ...(request.apiKeyRecordId && request.apiKeyFingerprint
            ? { apiKeyFingerprint: request.apiKeyFingerprint }
            : {}),
          properties: {
            platform: publishRequest.platform,
            provider: result.provider,
            mode: "replay",
            plan: request.apiKeyBilling?.plan,
          },
        });

        response.status(202).json({
          ...result,
          jobId: job.id,
          replay: true,
          retryCount: retried.retryCount ?? null,
        });
      } catch (error) {
        if (error instanceof PublishOutcomeUnknown) {
          await store.markPublishOutcomeUnknown?.(job.id, "failed").catch(() => undefined);
          response.status(202).json({ ok: false, jobId: job.id, status: "action_required", error: { code: "publish_outcome_pending", message: error.message } });
          return;
        }
        if (!providerAccepted) {
          await releaseXReservation(options.xUsageStore, xReservation);
        }
        const message =
          error instanceof Error ? error.message : "Unexpected publish error";
        try {
          await store.markPublishFailed(
            job.id,
            error instanceof Error ? error : new Error(message),
          );
        } catch (persistError) {
          writeOperationalLog('error', 'failed_to_persist_replay_failure');
        }
        const retried = await store.recordRetry(job.id).catch(() => undefined);
        const classified = classifyPublishError(message);
        options.emitWebhook?.(request.apiKeyRecordId, "publish.failed", {
          jobId: job.id,
          platform: publishRequest.platform,
          accountId: publishRequest.accountId,
          provider: publishRequest.provider ?? null,
          error: message,
          severity: classified.severity,
          retryable: classified.retryable,
          replay: true,
        });
        response.status(502).json({
          ok: false,
          error: { code: "publish_failed", message },
          jobId: job.id,
          severity: classified.severity,
          retryable: classified.retryable,
          action: classified.action,
          retryCount: retried?.retryCount ?? null,
        });
      }
    } catch (error) {
      next(error);
    }
  });

  return router;
}

// ---- Multi-target fan-out ----------------------------------------------------

type FanoutTargetSpec = {
  platform: SocialPlatform;
  accountId?: string;
  connectionId?: string;
  pageId?: string;
  privacyLevel?: string;
  publishMode?: "direct" | "draft";
  subject?: string;
  link?: string;
};

type FanoutShared = {
  text: string;
  mediaUrls: string[];
  mediaAssetIds?: string[];
  scheduledAt: string | null;
  dryRun: boolean;
  /** Shared destination link; a target's own link wins. */
  link?: string;
};

type FanoutTargetResult = {
  quota?: QuotaReceipt;
  platform: SocialPlatform;
  accountId: string | null;
  ok: boolean;
  jobId?: string;
  status?: string;
  provider?: string;
  providerPostId?: string | null;
  error?: string;
  code?: string;
  upgrade_url?: string;
};

async function handleFanoutPublish(
  request: Request,
  response: Response,
  body: Record<string, unknown>,
  options: PublishRouterOptions,
  publishUseReceipt: string,
): Promise<void> {
  const parsed = parseFanoutRequest(body);
  if (!parsed.ok) {
    response.status(400).json({
      ok: false,
      error: { code: "invalid_request", message: parsed.message },
    });
    return;
  }

  const shared: FanoutShared = {
    text: parsed.text,
    mediaUrls: parsed.mediaUrls,
    ...(parsed.mediaAssetIds ? { mediaAssetIds: parsed.mediaAssetIds } : {}),
    scheduledAt: parsed.scheduledAt,
    dryRun: parsed.dryRun,
    ...(parsed.link ? { link: parsed.link } : {}),
  };

  if(!options.publishQuota?.enabled&&!shared.dryRun&&request.headers['idempotency-key']!==undefined&&potentialFacebookVideoCommand(body)){
    const prepared:FanoutPrepared[]=[];
    for(const target of parsed.targets){const ready=await prepareFanoutTarget(request,shared,target,options,publishUseReceipt);if(!('prepared' in ready)){response.status(400).json({ok:false,error:{code:'video_command_target_invalid',message:'No targets were sent because complete video-command validation failed.'}});return;}prepared.push(ready);}
    if(prepared.some(target=>isFacebookVideoRequest(target.publishRequest))){
      if(prepared.some(target=>target.publishRequest.platform==='pinterest'||target.publishRequest.mediaAssetIds?.length)){response.status(400).json({ok:false,error:{code:'video_command_target_unsupported'}});return;}
      const binding=response.locals.facebookVideoCommandBinding as FacebookVideoCommandBinding|undefined;
      if(!binding||!options.runtimeStore.admitFacebookVideoCommand){replyFacebookVideoCommand(response,{status:'unknown'});return;}
      let admission:FacebookVideoCommandResult;try{admission=await options.runtimeStore.admitFacebookVideoCommand(binding,prepared.map(p=>p.publishRequest),publishUseReceipt);}catch{admission={status:'unknown'};}
      if(admission.status!=='admitted'){replyFacebookVideoCommand(response,admission);return;}
      if(admission.jobs.length!==prepared.length)throw Error('invalid_video_command_admission');
      const results:FanoutTargetResult[]=[];
      for(let index=0;index<prepared.length;index++)results.push(await executeFanoutTarget(request,shared,parsed.targets[index],options,publishUseReceipt,prepared[index],undefined,admission.jobs[index].id));
      const succeeded=results.filter(r=>r.ok).length,pending=results.filter(r=>r.code==='publish_outcome_pending').length;
      options.analytics?.record({eventType:succeeded===results.length?'fanout_completed':'fanout_partially_completed',...(request.apiKeyRecordId?{apiKeyId:request.apiKeyRecordId}:{}),...(request.apiKeyRecordId&&request.apiKeyFingerprint?{apiKeyFingerprint:request.apiKeyFingerprint}:{}),properties:{requested:results.length,succeeded,failed:results.length-succeeded-pending,...(pending?{pending}:{}),dryRun:false,platforms:results.map(r=>r.platform),plan:request.apiKeyBilling?.plan}});
      response.status(200).json({ok:succeeded===results.length,results,summary:{requested:results.length,succeeded,failed:results.length-succeeded-pending,...(pending?{pending}:{})}});return;
    }
  }

  if(options.publishQuota?.enabled&&!shared.dryRun){
    const prepared:FanoutPrepared[]=[];
    for(const target of parsed.targets){const ready=await prepareFanoutTarget(request,shared,target,options,publishUseReceipt);if(!('prepared' in ready)){response.status(400).json({ok:false,results:[{...ready,error:"Target validation could not be completed."}],error:{code:"publish_command_target_invalid",message:"No targets were sent because command preparation failed."}});return;}if(ready.publishRequest.platform==='pinterest'){response.status(503).json({ok:false,error:{code:"guarded_pinterest_unavailable"}});return;}prepared.push(ready);}
    let intake:QuotaCommandResult;
    try{intake=await options.publishQuota.commandAdmit(guardedActor(request)!,String(request.headers["idempotency-key"]),request.body,prepared.map((p,index)=>({index,request:p.publishRequest})));}catch{response.status(503).json({ok:false,error:{code:"publish_command_admission_pending",message:"Retain this request key. Admission is uncertain; no target was retried."}});return;}
    if(intake.status!=='admitted'){replyGuardedCommand(response,intake);return;}
    if(intake.targets.length!==prepared.length||intake.targets.some((t,index)=>t.index!==index||canonicalCommand(t.request)!==canonicalCommand(prepared[index].publishRequest)))throw Error('quota_command_binding_invalid');
    const results:FanoutTargetResult[]=[];
    for(let index=0;index<prepared.length;index++)results.push(await executeFanoutTarget(request,shared,parsed.targets[index],options,publishUseReceipt,prepared[index],intake.targets[index]));
    const succeeded=results.filter(r=>r.ok).length;
    const pending=results.filter(r=>r.code==='publish_outcome_pending').length;
    response.status(200).json({ok:succeeded===results.length,results,summary:{requested:results.length,succeeded,failed:results.length-succeeded-pending,...(pending?{pending}:{})}});return;
  }

  // Sequential so per-target plan accounting (slots / platform-type limits) is
  // consistent within the batch, and we don't fan a burst at every provider.
  const results: FanoutTargetResult[] = [];
  for (const target of parsed.targets) {
    results.push(
      await executeFanoutTarget(
        request,
        shared,
        target,
        options,
        publishUseReceipt,
      ),
    );
  }

  const succeeded = results.filter((result) => result.ok).length;
  const pending = results.filter((result) => result.code === "publish_outcome_pending").length;
  options.analytics?.record({
    eventType: parsed.dryRun
      ? "fanout_validation_completed"
      : succeeded === results.length
        ? "fanout_completed"
        : "fanout_partially_completed",
    ...(request.apiKeyRecordId
      ? { apiKeyId: request.apiKeyRecordId }
      : {}),
    ...(request.apiKeyRecordId && request.apiKeyFingerprint
      ? { apiKeyFingerprint: request.apiKeyFingerprint }
      : {}),
    properties: {
      requested: results.length,
      succeeded,
      failed: results.length - succeeded - pending,
      ...(pending ? { pending } : {}),
      dryRun: parsed.dryRun,
      platforms: results.map((result) => result.platform),
      plan: request.apiKeyBilling?.plan,
    },
  });
  response.status(200).json({
    ok: succeeded === results.length,
    results,
    summary: {
      requested: results.length,
      succeeded,
      failed: results.length - succeeded - pending,
      ...(pending ? { pending } : {}),
    },
  });
}

type FanoutParse =
  | ({ ok: true } & FanoutShared & { targets: FanoutTargetSpec[] })
  | { ok: false; message: string };

function parseFanoutRequest(body: Record<string, unknown>): FanoutParse {
  if (typeof body.text !== "string" || body.text.trim() === "") {
    return { ok: false, message: "text is required." };
  }
  const media = body.mediaUrls ?? body.media ?? [];
  if (!validOwnedMediaIds(body.mediaAssetIds, media)) return { ok: false, message: "mediaAssetIds must be unique UUIDs and cannot be mixed with media URLs." };
  if (!Array.isArray(media) || media.some((url) => typeof url !== "string")) {
    return {
      ok: false,
      message: "mediaUrls (or media) must be an array of strings.",
    };
  }
  if (
    body.scheduledAt !== null &&
    body.scheduledAt !== undefined &&
    typeof body.scheduledAt !== "string"
  ) {
    return {
      ok: false,
      message: "scheduledAt must be a string, null, or omitted.",
    };
  }
  // Reject an unparseable scheduledAt instead of silently publishing NOW.
  // parseFutureSchedule() returns undefined for a bad date, which falls through
  // to the immediate-publish path — so a typo'd timestamp posted instantly. An
  // empty string means "no schedule" (publish now) and is allowed.
  if (
    typeof body.scheduledAt === "string" &&
    body.scheduledAt.trim() !== "" &&
    Number.isNaN(Date.parse(body.scheduledAt))
  ) {
    return {
      ok: false,
      message:
        "scheduledAt must be a valid ISO-8601 date-time string (e.g. 2026-07-01T15:00:00Z).",
    };
  }
  const linkError = invalidPublishLink(body);
  if (linkError) return { ok: false, message: linkError };
  const rawTargets = body.targets;
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
    return { ok: false, message: "targets must contain at least one platform." };
  }
  if (rawTargets.length > MAX_FANOUT_TARGETS) {
    return {
      ok: false,
      message: `targets is limited to ${MAX_FANOUT_TARGETS} per call.`,
    };
  }
  const targets: FanoutTargetSpec[] = [];
  for (const raw of rawTargets) {
    if (typeof raw === "string") {
      const platform = normalizePlatform(raw);
      if (!platform) {
        return {
          ok: false,
          message: `Unsupported platform in targets: "${raw}".`,
        };
      }
      targets.push({ platform });
      continue;
    }
    if (!isRecord(raw)) {
      return {
        ok: false,
        message: "Each target must be a platform string or an object.",
      };
    }
    const platform = normalizePlatform(raw.platform);
    if (!platform) {
      return {
        ok: false,
        message: 'Each target object needs a supported "platform".',
      };
    }
    const selectorError = invalidExplicitPublishSelector(raw);
    if (selectorError) return { ok: false, message: `Target ${selectorError}` };
    targets.push({
      platform,
      ...(typeof raw.accountId === "string" && raw.accountId.trim()
        ? { accountId: raw.accountId }
        : {}),
      ...(typeof raw.connectionId === "string" && raw.connectionId.trim()
        ? { connectionId: raw.connectionId }
        : {}),
      ...(typeof raw.pageId === "string" && raw.pageId.trim()
        ? { pageId: raw.pageId }
        : {}),
      ...(typeof raw.privacyLevel === "string" && raw.privacyLevel.trim()
        ? { privacyLevel: raw.privacyLevel }
        : {}),
      ...(raw.publishMode === "draft" || raw.publishMode === "direct"
        ? { publishMode: raw.publishMode }
        : {}),
      ...(typeof raw.subject === "string" && raw.subject.trim()
        ? { subject: raw.subject }
        : {}),
      ...(typeof raw.link === "string" ? { link: raw.link.trim() } : {}),
    });
  }
  return {
    ok: true,
    text: body.text,
    mediaUrls: media as string[],
    ...(body.mediaAssetIds !== undefined ? { mediaAssetIds: body.mediaAssetIds as string[] } : {}),
    scheduledAt: (body.scheduledAt as string | null | undefined) ?? null,
    dryRun: body.dryRun === true,
    ...(typeof body.link === "string" ? { link: body.link.trim() } : {}),
    targets,
  };
}

async function prepareFanoutTarget(
  request: Request,
  shared: FanoutShared,
  target: FanoutTargetSpec,
  options: PublishRouterOptions,
  publishUseReceipt: string,
): Promise<FanoutPrepared|FanoutTargetResult> {
  const result: FanoutTargetResult = {
    platform: target.platform,
    accountId: target.accountId ?? null,
    ok: false,
  };
  try {
    // 1. Resolve an accountId — explicit, or the key's single connection for
    //    this platform (bare-string targets).
    let accountId = target.accountId;
    let connectionId = target.connectionId;
    if (!accountId && !connectionId) {
      const byPlatform = await resolveConnectionForPlatform(
        request,
        target.platform,
        options.connectionsStore,
      );
      if (byPlatform.kind === "unauthorized") {
        return {
          ...result,
          code: "unauthorized",
          error: "A valid API key is required.",
        };
      }
      if (byPlatform.kind === "ambiguous") {
        return {
          ...result,
          code: "ambiguous_connection",
          error: `Multiple ${target.platform} connections; pass accountId for this target.`,
        };
      }
      if (byPlatform.kind === "found") {
        accountId = byPlatform.connection.id;
        connectionId = byPlatform.connection.id;
      }
    }
    if (!accountId) {
      return {
        ...result,
        code: "connection_not_found",
        error: `No connection for "${target.platform}"; pass accountId for this target.`,
      };
    }

    const publishRequest: PublishRequest = {
      accountId,
      platform: target.platform,
      text: shared.text,
      mediaUrls: shared.mediaUrls,
      ...(shared.mediaAssetIds ? { mediaAssetIds: shared.mediaAssetIds } : {}),
      scheduledAt: shared.scheduledAt,
      ...(connectionId ? { connectionId } : {}),
      ...(target.pageId ? { pageId: target.pageId } : {}),
      ...(target.privacyLevel ? { privacyLevel: target.privacyLevel } : {}),
      ...(target.publishMode ? { publishMode: target.publishMode } : {}),
      ...(target.subject ? { subject: target.subject } : {}),
      ...((target.link ?? shared.link) ? { link: target.link ?? shared.link } : {}),
      ...(shared.dryRun ? { dryRun: true } : {}),
    };

    // 2. Resolve the connection the same way the single path does (sets
    //    provider, enforces ownership for connection-required platforms).
    const resolved = await resolvePublishConnection(
      request,
      publishRequest,
      options.connectionsStore,
    );
    if (resolved.kind === "unauthorized") {
      return {
        ...result,
        accountId,
        code: "unauthorized",
        error: "A valid API key is required.",
      };
    }
    if (resolved.kind === "missing") {
      return {
        ...result,
        accountId,
        code: "connection_not_found",
        error: `No active connection found for accountId "${accountId}".`,
      };
    }
    if (resolved.kind === "found") {
      publishRequest.accountId = resolved.connection.id;
      publishRequest.connectionId = resolved.connection.id;
      publishRequest.provider = resolved.connection.provider;
    }
    result.accountId = publishRequest.accountId;

    if (isUnsupportedPinterestSchedule(publishRequest)) {
      return {
        ...result,
        code: "pinterest_schedule_not_supported",
        error:
          "Pinterest publishes must be sent immediately. Social Fanout does not retain Pinterest Board identifiers for future scheduling.",
      };
    }

    // 3. Entitlement preflight (per target — fan-out spends one slot each).
    const preflight = await checkPublishEntitlement(
      request,
      publishRequest,
      options.apiKeyStore,
    );
    if (!preflight.ok) {
      return {
        ...result,
        code: preflight.code,
        error: preflight.message,
        ...planLimitUpgradeFields(preflight),
      };
    }
    const xPreflight = await checkXPublishEntitlement(
      request,
      publishRequest,
      options.xUsageStore,
    );
    if (xPreflight && !xPreflight.ok) {
      return {
        ...result,
        code: xPreflight.code,
        error: xPreflight.message,
      };
    }

    if (publishRequest.mediaAssetIds?.length) {
      if (!options.mediaPublishing || !request.apiKeyRecordId) throw new OwnedMediaPublishError(false);
      if(options.mediaPublishing.atomicReceipts && !options.publishQuota?.enabled)throw new OwnedMediaPublishError(false);
      await options.mediaPublishing.validate(request.apiKeyRecordId,publishRequest);
    }
    return {prepared:true,publishRequest};
  }catch(error){return {...result,code:"publish_failed",error:error instanceof Error?error.message:"Unable to prepare publish target"};}
}

type FanoutPrepared={prepared:true;publishRequest:PublishRequest};
async function executeFanoutTarget(request:Request,shared:FanoutShared,target:FanoutTargetSpec,options:PublishRouterOptions,publishUseReceipt:string,prepared?:FanoutPrepared,mapped?:QuotaCommandTarget,videoJobId?:string):Promise<FanoutTargetResult>{
 const result:FanoutTargetResult={platform:target.platform,accountId:target.accountId??null,ok:false};
 let acceptedVideo = false;
 try {
  const ready=prepared??await prepareFanoutTarget(request,shared,target,options,publishUseReceipt);
  if(!('prepared' in ready))return ready;
  const publishRequest=ready.publishRequest;result.accountId=publishRequest.accountId;
  if(videoJobId){
    result.jobId=videoJobId;
    const entitlement=await checkPublishEntitlement(request,publishRequest,options.apiKeyStore);
    const xEntitlement=entitlement.ok?await checkXPublishEntitlement(request,publishRequest,options.xUsageStore):undefined;
    const denied=!entitlement.ok?entitlement:xEntitlement&&!xEntitlement.ok?xEntitlement:null;
    if(denied){
      await options.runtimeStore.markPublishFailed(videoJobId,new Error('No provider request was sent because current publishing limits prevent this destination.'));
      return {...result,status:'failed',code:denied.code,error:'Not sent: current publishing limits prevent this destination.'};
    }
  }
    const job = videoJobId?{id:videoJobId}:mapped?{id:mapped.jobId}:await options.runtimeStore.createPendingPublish(publishRequest, {
      apiKeyId: request.apiKeyRecordId ?? null,
      publishUseReceipt,
    });
    result.jobId = job.id;
    if (publishRequest.mediaAssetIds?.length && !publishRequest.dryRun) {
      try{await options.mediaPublishing!.pin(request.apiKeyRecordId!,job.id,publishRequest);}catch(error){
        if(options.publishQuota?.enabled&&mapped){const scope=guardedScope(request,job.id,publishRequest.platform,'initial',null)!;const outcome=await rejectGuardedNoSend(options.publishQuota,scope,publishRequest,'owned_media_changed');return {...result,status:'action_required',code:outcome.code,error:'Media could not be pinned; retain this command identity.'};}
        throw error;
      }
    }

    // 4a. Scheduled for the future.
    const scheduledAtMs = parseFutureSchedule(publishRequest.scheduledAt);
    if (scheduledAtMs && !publishRequest.dryRun) {
      if (mapped?.status!=="scheduled" && options.runtimeStore.markPublishScheduled) {
        await options.runtimeStore
          .markPublishScheduled(job.id)
          .catch((error) =>
            writeOperationalLog('error', 'failed_to_mark_publish_job_scheduled'),
          );
      }
      options.emitWebhook?.(request.apiKeyRecordId, "publish.scheduled", {
        jobId: job.id,
        platform: publishRequest.platform,
        accountId: publishRequest.accountId,
        scheduledAt: publishRequest.scheduledAt,
        provider: publishRequest.provider ?? "scheduled",
      });
      return {
        ...result,
        ok: true,
        status: "scheduled",
        provider: publishRequest.provider ?? "scheduled",
      };
    }

    // 4b. Dry-run (no provider, no slot).
    if (publishRequest.dryRun) {
      const dryResult = {
        ok: true,
        provider: "dry-run",
        providerPostId: `dryrun_${job.id}`,
        status: "queued",
      } as const;
      await options.runtimeStore
        .markPublishSucceeded(job.id, dryResult, publishRequest.platform)
        .catch((error) =>
          writeOperationalLog('error', 'failed_to_persist_dry_run_publish_job'),
        );
      return {
        ...result,
        ok: true,
        status: dryResult.status,
        provider: dryResult.provider,
        providerPostId: dryResult.providerPostId,
      };
    }

    if(options.publishQuota?.enabled){
      const guarded=await guardedRoutePublish(options,request,job.id,publishRequest,"initial",null);
      return guarded.accepted?{...result,ok:true,status:guarded.result.status,provider:guarded.result.provider,providerPostId:guarded.result.providerPostId,...(guarded.quota?{quota:guarded.quota}:{})}:{...result,ok:false,status:"action_required",code:guarded.code,error:"Publishing is held. Check this operation; no automatic retry was made.",...(guarded.quota?{quota:guarded.quota}:{})};
    }

    // 4c. Real publish.
    const xReservation = await reserveXPublishEntitlement(
      request,
      job.id,
      publishRequest,
      options.xUsageStore,
    );
    if (!xReservation.ok) {
      await options.runtimeStore
        .markPublishFailed(job.id, new Error(xReservation.message))
        .catch(() => undefined);
      return {
        ...result,
        code: xReservation.code,
        error: xReservation.message,
      };
    }
    const provider =
      publishRequest.provider && options.providerRegistry
        ? options.providerRegistry.get(publishRequest.provider)
        : undefined;
    let published;
    try {
      published = await publishOwnedOrExternal(options,request.apiKeyRecordId,job.id,publishRequest,
        value => provider ? provider.publishPost(value) : options.adapter.publishPost(value));
    } catch (error) {
      if (!(error instanceof OwnedMediaPublishError && error.outcomeUnknown)) await releaseXReservation(options.xUsageStore, xReservation);
      throw error;
    }
    if (isFacebookVideoRequest(publishRequest)) {
      acceptedVideo = true;
      await options.runtimeStore.markPublishSucceeded(job.id,published,publishRequest.platform);
    }
    await commitXReservation(options.xUsageStore, xReservation);

    await recordPublishEntitlementSuccess(
      request,
      publishRequest,
      options.apiKeyStore,
      job.id,
    );
    if (!acceptedVideo) await options.runtimeStore
      .markPublishSucceeded(job.id, published, publishRequest.platform)
      .catch((error) =>
        writeOperationalLog('error', 'failed_to_persist_successful_publish_job'),
      );
    options.emitWebhook?.(
      request.apiKeyRecordId,
      published.status === "published"
        ? "publish.succeeded"
        : "publish.accepted",
      {
        jobId: job.id,
        platform: publishRequest.platform,
        accountId: publishRequest.accountId,
        provider: published.provider,
        ...providerReceiptForWebhook(
          publishRequest.platform,
          published.providerPostId,
        ),
        status: published.status,
      },
    );
    options.analytics?.record({
      eventType:
        published.status === "published"
          ? "publish_succeeded"
          : "publish_accepted",
      ...(request.apiKeyRecordId
        ? { apiKeyId: request.apiKeyRecordId }
        : {}),
      ...(request.apiKeyRecordId && request.apiKeyFingerprint
        ? { apiKeyFingerprint: request.apiKeyFingerprint }
        : {}),
      properties: {
        platform: publishRequest.platform,
        provider: published.provider,
        mode: "fanout",
        plan: request.apiKeyBilling?.plan,
      },
    });
    return {
      ...result,
      ok: true,
      status: published.status,
      provider: published.provider,
      providerPostId: published.providerPostId ?? null,
    };
  } catch (error) {
    if (error instanceof FacebookVideoOutcomeUnknown || acceptedVideo) {
      if(result.jobId) await options.runtimeStore.markPublishOutcomeUnknown?.(result.jobId).catch(()=>undefined);
      return {...result,ok:false,status:"action_required",code:"publish_outcome_pending",error:FACEBOOK_VIDEO_UNKNOWN};
    }
    if (error instanceof PublishOutcomeUnknown || (error instanceof OwnedMediaPublishError && error.outcomeUnknown)) {
      if(result.jobId) await options.runtimeStore.markPublishOutcomeUnknown?.(result.jobId).catch(()=>undefined);
      return {...result,status:"action_required",code:"publish_outcome_pending",error:error.message};
    }
    const message = error instanceof Error ? error.message : String(error);
    if (result.jobId) {
      await options.runtimeStore
        .markPublishFailed(
          result.jobId,
          publishErrorForPersistence(target.platform, error),
        )
        .catch(() => undefined);
      options.emitWebhook?.(request.apiKeyRecordId, "publish.failed", {
        jobId: result.jobId,
        platform: target.platform,
        accountId: result.accountId,
        provider: null,
        error: message,
      });
    }
    return { ...result, ok: false, code: "publish_failed", error: message };
  }
}

function publishRetryOptions(
  request: PublishRequest,
): { maxAttempts: number } | undefined {
  return isFacebookVideoRequest(request) || request.connectorRetryPolicy === "single-attempt"
    ? { maxAttempts: 1 }
    : undefined;
}

function publishRequestForProvider(request: PublishRequest): PublishRequest {
  const { connectorRetryPolicy: _policy, mediaAssetIds: _ids, ...providerRequest } = stripFacebookVideoCommandMetadata(request);
  return providerRequest;
}

function normalizePlatform(value: unknown): SocialPlatform | undefined {
  if (typeof value !== "string") return undefined;
  const key = value.trim().toLowerCase();
  const aliased = PLATFORM_ALIASES[key] ?? (key as SocialPlatform);
  return supportedPlatforms.has(aliased) ? aliased : undefined;
}

async function resolveConnectionForPlatform(
  request: Request,
  platform: SocialPlatform,
  connectionsStore: ConnectionsStore | undefined,
): Promise<
  | { kind: "found"; connection: PublicConnection }
  | { kind: "none" }
  | { kind: "ambiguous" }
  | { kind: "unauthorized" }
  | { kind: "not_configured" }
> {
  if (!connectionsStore) return { kind: "not_configured" };
  const apiKeyId = apiKeyIdFromRequest(request);
  if (!apiKeyId) return { kind: "unauthorized" };
  const connections = await connectionsStore.list(apiKeyId);
  const matches = connections.filter(
    (candidate) => candidate.provider === platform,
  );
  if (matches.length === 0) return { kind: "none" };
  if (matches.length > 1) return { kind: "ambiguous" };
  return { kind: "found", connection: matches[0] };
}

type PublishPreflightResult = ApiKeyUsageReservationResult | {
  ok: false;
  status: 422;
  code: NonNullable<TwitterTextValidation["code"]>;
  message: string;
  usage?: never;
  entitlements?: never;
};

export async function checkPublishEntitlement(
  request: Request,
  publishRequest: PublishRequest,
  apiKeyStore: ApiKeyStore | undefined,
): Promise<PublishPreflightResult> {
  // New requests pass here before job/command admission or usage reservation.
  // Routes recover existing receipts first; validation never replaces them.
  if (publishRequest.platform === "twitter") {
    const validation = validateTwitterText(publishRequest.text);
    if (!validation.valid) {
      return { ok: false, status: 422, code: validation.code!, message: validation.message! };
    }
  }
  if (!apiKeyStore || !request.apiKeyRecordId) {
    return { ok: true };
  }
  return apiKeyStore.checkPublishAttempt(
    request.apiKeyRecordId,
    publishRequest.platform,
  );
}

async function recordPublishEntitlementSuccess(
  request: Request,
  publishRequest: PublishRequest,
  apiKeyStore: ApiKeyStore | undefined,
  jobId?:string,
): Promise<void> {
  if (!apiKeyStore || !request.apiKeyRecordId) return;
  try {
    if(jobId&&apiKeyStore.recordPublishJobSuccess)await apiKeyStore.recordPublishJobSuccess(request.apiKeyRecordId,publishRequest.platform,jobId);
    else await apiKeyStore.recordPublishSuccess(request.apiKeyRecordId,publishRequest.platform);
  } catch (error) {
    // Usage accounting is best-effort relative to the provider call that has
    // already succeeded. Log and continue rather than fail the customer's
    // publish response after the upstream post is live.
    writeOperationalLog('error', 'failed_to_record_publish_success_for_usage');
  }
}

async function checkXPublishEntitlement(
  request: Request,
  publishRequest: PublishRequest,
  xUsageStore: XUsageStore | undefined,
): Promise<XUsageCheckResult | undefined> {
  if (
    publishRequest.platform !== "twitter" ||
    !xUsageStore ||
    !request.apiKeyRecordId
  ) {
    return undefined;
  }
  return xUsageStore.check(request.apiKeyRecordId, publishRequest.text);
}

async function reserveXPublishEntitlement(
  request: Request,
  reservationId: string,
  publishRequest: PublishRequest,
  xUsageStore: XUsageStore | undefined,
): Promise<XUsageReservationResult | { ok: true }> {
  if (
    publishRequest.platform !== "twitter" ||
    !xUsageStore ||
    !request.apiKeyRecordId
  ) {
    return { ok: true };
  }
  return xUsageStore.reserve({
    apiKeyId: request.apiKeyRecordId,
    reservationId,
    text: publishRequest.text,
  });
}

async function commitXReservation(
  xUsageStore: XUsageStore | undefined,
  reservation: XUsageReservationResult | { ok: true },
): Promise<void> {
  if (!xUsageStore || !("reservationId" in reservation)) return;
  try {
    await xUsageStore.commit(reservation.reservationId!);
  } catch (error) {
    // The allowance was atomically reserved before the provider call, so a
    // finalize outage cannot create overspend. Leave it reserved for repair.
    writeOperationalLog('error', 'failed_to_finalize_x_usage_reservation');
  }
}

async function releaseXReservation(
  xUsageStore: XUsageStore | undefined,
  reservation: XUsageReservationResult | { ok: true },
): Promise<void> {
  if (!xUsageStore || !("reservationId" in reservation)) return;
  try {
    await xUsageStore.release(reservation.reservationId!);
  } catch (error) {
    // Fail closed: an unreleased reservation may temporarily under-count
    // available credits, but can never create provider-cost overspend.
    writeOperationalLog('error', 'failed_to_release_x_usage_reservation');
  }
}

function xUsageErrorBody(
  result: Extract<XUsageCheckResult, { ok: false }>,
): Record<string, unknown> {
  return {
    ok: false,
    error: { code: result.code, message: result.message },
    xUsage: result.snapshot,
    purchase: {
      path: "/v1/billing/x-link-pack/checkout",
      credits: X_LINK_PACK_CREDITS,
      amount: X_LINK_PACK_PRICE_CENTS,
      currency: X_LINK_PACK_CURRENCY,
    },
  };
}

function wouldReserveForDryRun(
  platform: string,
  preflight: { usage?: { platformTypes?: string[] } } | { ok: true },
): string[] {
  const usage =
    "usage" in preflight && preflight.usage ? preflight.usage : undefined;
  const platforms = Array.isArray(usage?.platformTypes)
    ? usage!.platformTypes
    : [];
  return platforms.includes(platform) ? [] : [platform];
}

function nextResetAtFromUsage(usage: {
  periodStart?: string;
}): string | undefined {
  if (!usage.periodStart) return undefined;
  const parsed = new Date(usage.periodStart);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return new Date(
    Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth() + 1, 1),
  ).toISOString();
}

type ResolveConnectionResult =
  | { kind: "unauthorized" }
  | { kind: "not_configured" }
  | { kind: "missing" }
  | { kind: "found"; connection: PublicConnection };

export async function resolvePublishConnection(
  request: Request,
  publishRequest: PublishRequest,
  connectionsStore: ConnectionsStore | undefined,
): Promise<ResolveConnectionResult> {
  if (!connectionsStore) return { kind: "not_configured" };

  const apiKeyId = apiKeyIdFromRequest(request);
  if (!apiKeyId) return { kind: "unauthorized" };
  const lookupId = publishRequest.connectionId ?? publishRequest.accountId;
  const connections = await connectionsStore.list(apiKeyId);
  const connection = connections.find((candidate) => candidate.id === lookupId);

  if (!connection) {
    return connectionRequiredPlatforms.has(publishRequest.platform) ||
      publishRequest.connectionId
      ? { kind: "missing" }
      : { kind: "not_configured" };
  }

  if (
    connection.provider !== publishRequest.platform &&
    connectionRequiredPlatforms.has(publishRequest.platform)
  ) {
    return { kind: "missing" };
  }

  return { kind: "found", connection };
}

function apiKeyIdFromRequest(request: Request): string | undefined {
  return request.apiKeyFingerprint;
}

type ResolveTikTokAccessTokenResult =
  | { ok: true; accessToken: string }
  | { ok: false; status: number; code: string; message: string };

async function resolveOwnedTikTokAccessToken(
  request: Request,
  options: PublishRouterOptions,
  connectionId: string,
): Promise<ResolveTikTokAccessTokenResult> {
  if (!options.connectionsStore) {
    return {
      ok: false,
      status: 404,
      code: "connection_not_found",
      message: "Connection store is not configured.",
    };
  }
  const apiKeyId = apiKeyIdFromRequest(request);
  if (!apiKeyId) {
    return {
      ok: false,
      status: 401,
      code: "unauthorized",
      message: "A valid API key is required.",
    };
  }
  const connections = await options.connectionsStore.list(apiKeyId);
  const connection = connections.find(
    (candidate) =>
      candidate.id === connectionId && candidate.provider === "tiktok",
  );
  if (!connection) {
    return {
      ok: false,
      status: 404,
      code: "connection_not_found",
      message: "TikTok connection not found for this API key.",
    };
  }
  const credentials =
    await options.connectionsStore.getCredentials(connectionId);
  const accessToken =
    typeof credentials?.accessToken === "string" ? credentials.accessToken : "";
  if (!accessToken) {
    return {
      ok: false,
      status: 400,
      code: "missing_credentials",
      message:
        "TikTok connection is missing an access token; reconnect TikTok.",
    };
  }
  return { ok: true, accessToken };
}

type ParseResult =
  | { ok: true; value: PublishRequest }
  | { ok: false; message: string };

export function parsePublishRequest(body: unknown): ParseResult {
  if (!isRecord(body)) {
    return { ok: false, message: "Request body must be a JSON object." };
  }
  const selectorError = invalidExplicitPublishSelector(body);
  if (selectorError) return { ok: false, message: selectorError };

  if (typeof body.accountId !== "string" || body.accountId.trim() === "") {
    return { ok: false, message: "accountId is required." };
  }

  if (
    typeof body.platform !== "string" ||
    !supportedPlatforms.has(body.platform as SocialPlatform)
  ) {
    return { ok: false, message: "platform is unsupported or missing." };
  }

  const emptyTikTokText = body.platform === "tiktok" && body.text === "" && !Object.hasOwn(body, "targets") &&
    (body.publishMode === "draft" || body.tiktokMediaType === "photo");
  if (!validOwnedMediaIds(body.mediaAssetIds, body.mediaUrls)) return { ok: false, message: "mediaAssetIds must be unique UUIDs and cannot be mixed with media URLs." };

  if (typeof body.text !== "string" || (body.text.trim() === "" && !emptyTikTokText)) {
    return { ok: false, message: "text is required." };
  }

  if (
    !Array.isArray(body.mediaUrls) ||
    body.mediaUrls.some((url) => typeof url !== "string")
  ) {
    return { ok: false, message: "mediaUrls must be an array of strings." };
  }

  if (
    body.scheduledAt !== null &&
    body.scheduledAt !== undefined &&
    typeof body.scheduledAt !== "string"
  ) {
    return {
      ok: false,
      message: "scheduledAt must be a string, null, or omitted.",
    };
  }
  // Reject an unparseable scheduledAt instead of silently publishing NOW.
  // parseFutureSchedule() returns undefined for a bad date, which falls through
  // to the immediate-publish path — so a typo'd timestamp posted instantly. An
  // empty string means "no schedule" (publish now) and is allowed.
  if (
    typeof body.scheduledAt === "string" &&
    body.scheduledAt.trim() !== "" &&
    Number.isNaN(Date.parse(body.scheduledAt))
  ) {
    return {
      ok: false,
      message:
        "scheduledAt must be a valid ISO-8601 date-time string (e.g. 2026-07-01T15:00:00Z).",
    };
  }

  return {
    ok: true,
    value: {
      accountId: body.accountId,
      platform: body.platform as SocialPlatform,
      text: body.text,
      mediaUrls: body.mediaUrls,
      ...(body.mediaAssetIds !== undefined ? { mediaAssetIds: body.mediaAssetIds as string[] } : {}),
      ...(typeof body.connectionId === "string" &&
      body.connectionId.trim() !== ""
        ? { connectionId: body.connectionId }
        : {}),
      ...(typeof body.pageId === "string" && body.pageId.trim() !== ""
        ? { pageId: body.pageId }
        : {}),
      ...(typeof body.privacyLevel === "string" &&
      body.privacyLevel.trim() !== ""
        ? { privacyLevel: body.privacyLevel }
        : {}),
      ...(body.publishMode === "draft" || body.publishMode === "direct"
        ? { publishMode: body.publishMode }
        : {}),
      ...(body.tiktokMediaType === "photo" ? { tiktokMediaType: "photo" as const } : {}),
      ...(typeof body.allowComment === "boolean"
        ? { allowComment: body.allowComment }
        : {}),
      ...(typeof body.allowDuet === "boolean"
        ? { allowDuet: body.allowDuet }
        : {}),
      ...(typeof body.allowStitch === "boolean"
        ? { allowStitch: body.allowStitch }
        : {}),
      ...(typeof body.brandContentToggle === "boolean"
        ? { brandContentToggle: body.brandContentToggle }
        : {}),
      ...(typeof body.brandOrganicToggle === "boolean"
        ? { brandOrganicToggle: body.brandOrganicToggle }
        : {}),
      ...(typeof body.isAiGenerated === "boolean"
        ? { isAiGenerated: body.isAiGenerated }
        : {}),
      ...(body.dryRun === true ? { dryRun: true } : {}),
      ...(typeof body.subject === "string" && body.subject.trim() !== ""
        ? { subject: body.subject }
        : {}),
      ...(typeof body.link === "string" ? { link: body.link.trim() } : {}),
      ...(body.retryPolicy === "single-attempt" ? { connectorRetryPolicy: "single-attempt" as const } : {}),
      scheduledAt: body.scheduledAt ?? null,
    },
  };
}

function invalidExplicitPublishSelector(body: Record<string, unknown>): string | undefined {
  if (Object.hasOwn(body, "tiktokMediaType") && (
    body.tiktokMediaType !== "photo" || body.platform !== "tiktok" ||
    Object.hasOwn(body, "targets") || Object.hasOwn(body, "mediaAssetIds")
  )) {
    return "tiktokMediaType can only be photo for one TikTok destination using public media URLs.";
  }
  if (Object.hasOwn(body, "retryPolicy")) {
    if (body.retryPolicy !== "single-attempt") return "retryPolicy must be single-attempt when provided.";
    if (Object.hasOwn(body, "targets") || body.platform === "meta") return "retryPolicy requires a single explicit destination, not a fan-out or meta alias.";
  }

  if (Object.hasOwn(body, "pageId") && (typeof body.pageId !== "string" || body.pageId.trim() === "")) {
    return "pageId must be a non-empty string when provided.";
  }
  if (Object.hasOwn(body, "publishMode") && body.publishMode !== "draft" && body.publishMode !== "direct") {
    return "publishMode must be direct or draft when provided.";
  }
  return invalidPublishLink(body);
}

/** Pinterest's Create Pin contract caps `link` at 2048 characters. */
const MAX_PUBLISH_LINK_LENGTH = 2048;

function invalidPublishLink(body: Record<string, unknown>): string | undefined {
  if (!Object.hasOwn(body, "link")) return undefined;
  const message = `link must be an absolute http(s) URL of at most ${MAX_PUBLISH_LINK_LENGTH} characters when provided.`;
  if (typeof body.link !== "string") return message;
  const link = body.link.trim();
  if (link === "" || link.length > MAX_PUBLISH_LINK_LENGTH) return message;
  try {
    const { protocol } = new URL(link);
    return protocol === "https:" || protocol === "http:" ? undefined : message;
  } catch {
    return message;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * One HTTP publish request gets one pseudonymous use receipt, shared by all of
 * its fan-out targets. A client-provided idempotency key produces the same
 * receipt on retries; otherwise a fresh server nonce distinguishes the call.
 */
function createPublishUseReceipt(idempotencyKey?: string): string {
  const source = idempotencyKey ?? `nonce:${randomUUID()}`;
  return `sfu_${createHash("sha256")
    .update(`sf-publish-use-v1:${source}`)
    .digest("hex")}`;
}

/**
 * True when a 2xx publish response body represents a FULL success worth caching
 * for idempotency. Rejects bodies that advertise failure: `ok: false`, or a
 * fan-out `summary.failed > 0` (the fan-out endpoint returns HTTP 200 even when
 * some targets fail). An opaque/empty body is treated as cacheable success.
 */
function isFullSuccessBody(body: unknown): boolean {
  if (!isRecord(body)) return true;
  if (body.ok === false) return false;
  const summary = body.summary;
  if (
    isRecord(summary) &&
    typeof summary.failed === "number" &&
    summary.failed > 0
  ) {
    return false;
  }
  return true;
}

/**
 * Returns the future-scheduled epoch ms if `scheduledAt` is a parseable
 * ISO timestamp at least 30 seconds in the future, else undefined.
 * The 30-second buffer avoids accidentally deferring near-immediate posts.
 */
function parseFutureSchedule(
  scheduledAt: string | null | undefined,
): number | undefined {
  if (!scheduledAt) return undefined;
  const ms = Date.parse(scheduledAt);
  if (Number.isNaN(ms)) return undefined;
  if (ms - Date.now() < 30_000) return undefined;
  return ms;
}

function isUnsupportedPinterestSchedule(request: PublishRequest): boolean {
  return (
    request.platform === "pinterest" &&
    !request.dryRun &&
    parseFutureSchedule(request.scheduledAt) !== undefined
  );
}

function providerReceiptForWebhook(
  platform: SocialPlatform,
  providerPostId: string,
): { providerPostId?: string } {
  return platform === "pinterest" ? {} : { providerPostId };
}

function publishErrorForPersistence(
  platform: SocialPlatform,
  error: unknown,
): Error {
  if (platform === "pinterest") {
    return new Error(
      "Pinterest publish failed; provider response details were not retained.",
    );
  }
  return error instanceof Error ? error : new Error("Unexpected publish error");
}

function publishResponseForIdempotency(body: unknown): unknown {
  if (!isRecord(body)) return body;

  const withoutPinterestReceipt = (value: unknown): unknown => {
    if (!isRecord(value)) return value;
    if (value.provider !== "pinterest" && value.platform !== "pinterest") {
      return { ...value };
    }
    const { providerPostId: _providerPostId, ...persistable } = value;
    return persistable;
  };

  const sanitized = withoutPinterestReceipt(body) as Record<string, unknown>;
  if (!Array.isArray(body.results)) return sanitized;
  return {
    ...sanitized,
    results: body.results.map(withoutPinterestReceipt),
  };
}

// Old fanout receipts have no top-level dryRun flag. Recognize their native
// dry-run result markers without changing the historical response envelope.
function isValidationResponse(body: unknown): boolean {
  if (!isRecord(body)) return false;
  if (body.dryRun === true || body.provider === "dry-run") return true;
  return Array.isArray(body.results) && body.results.length > 0 &&
    body.results.every((result) => isRecord(result) && result.provider === "dry-run");
}

function validOwnedMediaIds(value:unknown,urls:unknown):boolean {
 if(value===undefined)return true;
 return Array.isArray(value)&&value.length>0&&value.length<=9&&value.every(id=>typeof id==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))&&new Set(value.map(id=>id.toLowerCase())).size===value.length&&Array.isArray(urls)&&urls.length===0;
}
async function publishOwnedOrExternal(options:PublishRouterOptions,owner:string|undefined,job:string,request:PublishRequest,send:(value:PublishRequest)=>Promise<PublishResult>):Promise<PublishResult>{
 if(request.mediaAssetIds?.length){if(!owner||!options.mediaPublishing)throw new OwnedMediaPublishError(false);const frozen= request.provider ? options.providerRegistry?.get(request.provider) : undefined;if(!frozen?.publishStrictPost)throw new OwnedMediaPublishError(false);return options.mediaPublishing.publish(owner,job,request,(value,credentials)=>publishFrozenOwnedMedia(frozen,publishRequestForProvider(value),credentials));}
 return publishWithRetry(()=>send(publishRequestForProvider(request)),publishRetryOptions(request));
}

function guardedScope(request:Request,jobId:string,platform:string,kind:QuotaScope['kind'],commandKey:string|null):QuotaScope|undefined{
 if(!request.apiKeyRecordId||!request.apiKeyFingerprint)return undefined;
 return {keyId:request.apiKeyRecordId,keyFingerprint:request.apiKeyFingerprint,ownerId:request.apiKeyOwnerUserId??null,jobId,kind,commandKey,platform};
}
function guardedHeldBody(jobId:string,outcome:Extract<GuardedPublishOutcome,{accepted:false}>):Record<string,unknown>{return {ok:false,jobId,status:"action_required",error:{code:outcome.code,message:"Publishing is held. Keep the original operation identity; no automatic retry was made."},...(outcome.quota?{quota:outcome.quota}:{})};}
async function guardedRoutePublish(options:PublishRouterOptions,request:Request,jobId:string,publishRequest:PublishRequest,kind:'initial'|'replay',commandKey:string|null,immutableRequest:PublishRequest=publishRequest):Promise<GuardedPublishOutcome>{
 if(publishRequest.platform==='pinterest')return {accepted:false,code:"guarded_pinterest_unavailable",unknown:false};
 if(kind==='replay'&&(['accountId','connectionId','provider','pageId'] as const).some(field=>publishRequest[field]!==immutableRequest[field]))return {accepted:false,code:"replay_target_changed",unknown:false};
 const scope=guardedScope(request,jobId,publishRequest.platform,kind,commandKey);
 if(!scope)return {accepted:false,code:"publish_quota_identity_required",unknown:false};
 const provider=publishRequest.provider?options.providerRegistry?.get(publishRequest.provider):undefined;
 const outcome=await guardedPublishDispatch({quota:options.publishQuota!,scope,immutableRequest,request:publishRequest,xUsageStore:options.xUsageStore,beforeSend:()=>!!options.publishQuota?.enabled,send:()=>publishOwnedOrExternal(options,request.apiKeyRecordId,jobId,{...publishRequest,connectorRetryPolicy:"single-attempt"},value=>provider?provider.publishPost(value):options.adapter.publishPost(value))});
 if(!outcome.accepted){if(outcome.unknown && !(options.mediaPublishing?.atomicReceipts && publishRequest.mediaAssetIds?.length))await options.runtimeStore.markPublishOutcomeUnknown?.(jobId,kind==='replay'?'failed':undefined).catch(()=>undefined);return outcome;}
 // SF01 has already atomically settled the owned-media operation and job.
 if(!(options.mediaPublishing?.atomicReceipts && publishRequest.mediaAssetIds?.length))await options.runtimeStore.markPublishSucceeded(jobId,outcome.result,publishRequest.platform).catch(()=>writeOperationalLog('error','guarded_publish_projection_pending'));
 if(kind==='replay')await options.runtimeStore.recordRetry?.(jobId).catch(()=>writeOperationalLog('error','guarded_replay_projection_pending'));
 try {options.emitWebhook?.(request.apiKeyRecordId,outcome.result.status==='published'?'publish.succeeded':'publish.accepted',{jobId,platform:publishRequest.platform,accountId:publishRequest.accountId,provider:outcome.result.provider,...providerReceiptForWebhook(publishRequest.platform,outcome.result.providerPostId),status:outcome.result.status,...(kind==='replay'?{replay:true}:{})});}catch{writeOperationalLog('error','guarded_publish_webhook_pending');}
 try {options.analytics?.record({eventType:outcome.result.status==='published'?'publish_succeeded':'publish_accepted',apiKeyId:scope.keyId,apiKeyFingerprint:scope.keyFingerprint,properties:{platform:publishRequest.platform,provider:outcome.result.provider,mode:kind==='replay'?'replay':'single',plan:request.apiKeyBilling?.plan}});}catch{writeOperationalLog('error','guarded_publish_analytics_pending');}
 return outcome;
}

function guardedActor(request:Request):QuotaActor|undefined{return request.apiKeyRecordId&&request.apiKeyFingerprint?{keyId:request.apiKeyRecordId,keyFingerprint:request.apiKeyFingerprint,ownerId:request.apiKeyOwnerUserId??null}:undefined;}
function canonicalCommand(value:unknown):string{if(Array.isArray(value))return '['+value.map(canonicalCommand).join(',')+']';if(value&&typeof value==='object')return '{'+Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>JSON.stringify(k)+':'+canonicalCommand(v)).join(',')+'}';return JSON.stringify(value);}
function replyGuardedCommand(response:Response,result:QuotaCommandResult):void{
 if(!('targets' in result)){response.status(result.status==='conflict'?409:503).json({ok:false,error:{code:result.code}});return;}
 const targets=result.targets.map(t=>({index:t.index,jobId:t.jobId,status:t.status,quota:t.quota}));
 response.status(202).json({ok:true,commandStatus:'existing',targets,...(targets.length===1?{jobId:targets[0].jobId,status:targets[0].status,quota:targets[0].quota}:{}),automaticRetryAllowed:false});
}

function safeCommandStatusTargets(value:unknown){
 if(!isRecord(value)||!Array.isArray(value.targets)||value.targets.length<1||value.targets.length>100)throw Error('invalid_command_status');
 return value.targets.map((t:unknown,index:number)=>{
  if(!isRecord(t)||t.index!==index||typeof t.jobId!=='string'||!/^[A-Za-z0-9_-]{1,200}$/.test(t.jobId)||typeof t.platform!=='string'||!/^[a-z][a-z0-9_-]{0,79}$/.test(t.platform)||!['queued','scheduled','published','failed','action_required','canceled'].includes(String(t.status)))throw Error('invalid_command_target');
  let quota=null;
  if(t.quota!==null){const q=t.quota;if(!isRecord(q)||q.protocolVersion!==1||q.jobId!==t.jobId||typeof q.operationId!=='string'||!/^[A-Za-z0-9_-]{1,200}$/.test(q.operationId)||!['initial','replay','strict','scheduled','first_comment'].includes(String(q.kind))||!['reserved','dispatched','accepted','accounted','released','unknown'].includes(String(q.state))||!['pending','confirmed'].includes(String(q.accounting))||q.retryAllowed!==false||typeof q.periodStart!=='string'||q.periodStart.length>40||!Number.isFinite(Date.parse(q.periodStart)))throw Error('invalid_command_receipt');
   quota={protocolVersion:1,operationId:q.operationId,jobId:q.jobId,kind:q.kind,state:q.state,accounting:q.accounting,periodStart:q.periodStart,retryAllowed:false};
  }
  return {index:t.index,jobId:t.jobId,platform:t.platform,status:t.status,quota};
 });
}


function potentialFacebookVideoCommand(body:unknown):boolean{
 if(!isRecord(body)||Object.hasOwn(body,'mediaAssetIds'))return false;
 const media=body.mediaUrls??body.media;if(!Array.isArray(media)||typeof media[0]!=='string'||!isFacebookVideoRequest({platform:'facebook',provider:'meta',mediaUrls:media}))return false;
 return normalizePlatform(body.platform)==='facebook'||body.platform==='meta'||Array.isArray(body.targets)&&body.targets.some(t=>normalizePlatform(typeof t==='string'?t:isRecord(t)?t.platform:undefined)==='facebook');
}
function replyFacebookVideoCommand(response:Response,result:FacebookVideoCommandResult):void{
 response.set('Cache-Control','no-store');
 if(result.status==='conflict'){response.status(409).json({ok:false,error:{code:'video_command_conflict',message:'This request key is already bound to different content or destinations. Nothing was resent.'}});return;}
 if(!('jobs' in result)){response.status(503).json({ok:false,error:{code:'video_command_admission_pending',message:'Admission could not be confirmed. Retain this request key; no replacement command was sent.'}});return;}
 const results=result.jobs.map((j,index)=>{
  const status=j.status==='queued'&&!j.providerPostId?'pending':j.status;
  const outcome=status==='published'&&j.providerPostId?'published':status==='queued'&&j.providerPostId?'accepted':status==='scheduled'?'scheduled':status==='canceled'?'canceled':status==='failed'?'failed':'pending';
  const messages={published:'Published receipt recovered; nothing was resent.',accepted:'Acceptance receipt recovered; final publication is pending. Nothing was resent.',scheduled:'Scheduled command recovered; nothing was resent.',canceled:'Canceled command recovered; nothing was resent.',failed:'The retained destination failed. Nothing was resent.',pending:'Outcome remains unconfirmed. Nothing was resent; do not submit a replacement.'};
  return {index,jobId:j.id,platform:j.platform,status,provider:j.provider,providerPostId:j.providerPostId,ok:outcome==='published'||outcome==='accepted',code:'video_command_'+outcome,error:messages[outcome]};
 });
 const succeeded=results.filter(r=>r.ok).length,failed=results.filter(r=>r.status==='failed').length,scheduled=results.filter(r=>r.status==='scheduled').length,canceled=results.filter(r=>r.status==='canceled').length,pending=results.length-succeeded-failed-scheduled-canceled;
 response.status(202).json({ok:results.every(r=>r.ok),commandStatus:'existing',automaticRetryAllowed:false,results,summary:{requested:results.length,succeeded,failed,pending,scheduled,canceled},...(results.length===1?{jobId:results[0].jobId,status:results[0].status,provider:results[0].provider,providerPostId:results[0].providerPostId}:{}),message:'The retained command was recovered. No target was sent again.'});
}
