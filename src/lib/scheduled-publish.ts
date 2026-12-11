import {isOrdinaryOwnedJob} from './ordinary-owned-store.js';
import { stripFacebookVideoCommandMetadata } from './facebook-video-command-admission.js';
import { FacebookVideoOutcomeUnknown, isFacebookVideoRequest } from './facebook-video-outcome.js';
import { PublishOutcomeUnknown } from "./publish-outcome-unknown.js";
import type {ConnectionsStore} from "./connections-store.js";
import {guardedPublishDispatch} from "./guarded-publish-dispatch.js";
import type {PublishQuota,QuotaScope} from "./publish-quota.js";
const guardedQueueTurn=new WeakMap<PublishQuota,boolean>();
import type { FirstCommentRuntimeFeature } from "./facebook-first-comment-runtime.js";
import {OwnedMediaPublishError, publishFrozenOwnedMedia, type MediaPublishingFeature} from "./media-publishing-feature.js";
import { writeOperationalLog } from './operational-log.js';
// Scheduled-publish tick worker.
//
// Finds publish_jobs with status='scheduled' and scheduled_at <= now,
// atomically claims each one by flipping it to 'queued', dispatches to the
// provider (or fallback adapter), then marks succeeded/failed via the runtime
// store.
//
// Wire-up: call startScheduledPublishWorker(...) once from src/index.ts.
// Safe no-op if the runtime store doesn't implement the scheduled methods.

import type {
  PublishRequest,
  PublishResult,
  SocialPlatform,
  SocialPublisherAdapter,
} from "../adapters/types.js";
import type { WebhookEmitter } from "./outbound-webhooks.js";
import type { ProviderRegistry } from "../providers/types.js";
import { publishWithRetry } from "./publish-retry.js";
import {
  PENDING_PROVIDER,
  type PublishJob,
  type RuntimeStore,
} from "./runtime-store.js";
import type { ApiKeyStore } from "./api-key-store.js";
import type {
  XUsageReservationResult,
  XUsageStore,
} from "./x-usage-store.js";

export type ScheduledPublishWorkerOptions = {
  connectionsStore?: ConnectionsStore;
  publishQuota?: PublishQuota;
  firstCommentRuntime?: FirstCommentRuntimeFeature;
  mediaPublishing?: MediaPublishingFeature;
  runtimeStore: RuntimeStore;
  adapter: SocialPublisherAdapter;
  providerRegistry?: ProviderRegistry;
  /** Optional webhook emitter so scheduled dispatches fan publish.succeeded /
   *  publish.failed to outbound subscribers, just like /v1/publish does. */
  emitWebhook?: WebhookEmitter;
  /**
   * Usage store. Scheduled posts are preflighted against the plan quota at
   * schedule time (POST /v1/publish), but the slot is only consumed once the
   * post actually dispatches — mirroring the immediate path, which records usage
   * only after the provider accepts. Without this the worker dispatched for free
   * and scheduled posts silently bypassed metered billing.
   */
  apiKeyStore?: ApiKeyStore;
  /** X provider-cost allowance and prepaid linked-post credits. */
  xUsageStore?: XUsageStore;
  /** Poll interval in ms. Default 60_000 (1 minute). */
  intervalMs?: number;
  /** Max jobs dispatched per tick. Default 25. */
  batchSize?: number;
};

export async function runScheduledPublishTick(
  options: ScheduledPublishWorkerOptions,
): Promise<{ dispatched: number; failed: number }> {
  const { runtimeStore, adapter, providerRegistry, emitWebhook } = options;
  if(options.publishQuota?.enabled)try{await options.publishQuota.reconcileAccounting();}catch{writeOperationalLog("error","publish_quota_reconciliation_pending");}
  if(options.publishQuota?.enabled&&options.xUsageStore)try{await options.publishQuota.reconcileX(options.xUsageStore);}catch{writeOperationalLog("error","publish_quota_x_reconciliation_pending");}
  // Three bounded durable drains run even when the legacy due-job list is empty.
  // Accounting never sends; parent recovery admits only never-dispatched saved
  // commands; comment recovery claims only saved intents with confirmed origins.
  if(options.firstCommentRuntime?.enabled){
    try { if(options.publishQuota?.allowDispatch!==false)await options.firstCommentRuntime.reconcileParents(); }
    catch { writeOperationalLog('error','scheduled_first_comment_intake_held'); }
    try { await options.firstCommentRuntime.reconcileAccounting(); }
    catch { writeOperationalLog('error','scheduled_first_comment_accounting_pending'); }
    // Separate queue: only previously authorized intents with eligible confirmed parents.
    try { if(options.publishQuota?.allowDispatch!==false)await options.firstCommentRuntime.reconcileComments(); }
    catch { writeOperationalLog('error','scheduled_first_comment_recovery_held'); }
  }

  if(options.publishQuota?.enabled&&options.publishQuota.allowDispatch===false)return {dispatched:0,failed:0};

  if(!options.publishQuota?.enabled&&(!runtimeStore.listDueScheduled||!runtimeStore.claimScheduledPublish))return {dispatched:0,failed:0};
  const now=new Date(),budget=Number.isFinite(options.batchSize)?Math.max(1,Math.min(100,Math.trunc(options.batchSize!))):25;
  const due=runtimeStore.listDueScheduled?await runtimeStore.listDueScheduled(budget,now,{excludeOwnedMedia:!options.mediaPublishing,excludeFirstComment:!options.firstCommentRuntime?.enabled}):[];
  let intakeIds:string[]=[];
  if(options.publishQuota?.enabled&&options.publishQuota.allowDispatch!==false)try{intakeIds=await options.publishQuota.intakeDue();}catch{writeOperationalLog('error','guarded_intake_discovery_pending');}
  const work:Array<{kind:'scheduled';job:PublishJob}|{kind:'intake';jobId:string}>=[];
  if(options.publishQuota?.enabled){let turn=guardedQueueTurn.get(options.publishQuota)??false;guardedQueueTurn.set(options.publishQuota,!turn);let d=0,i=0;const seen=new Set<string>();while(work.length<budget&&(d<due.length||i<intakeIds.length)){const takeIntake=(turn&&i<intakeIds.length)||d>=due.length;turn=!turn;const item=takeIntake?{kind:'intake' as const,jobId:intakeIds[i++]}:{kind:'scheduled' as const,job:due[d++]};const id=item.kind==='intake'?item.jobId:item.job.id;if(seen.has(id))continue;seen.add(id);work.push(item);}}
  else work.push(...due.map(job=>({kind:'scheduled' as const,job})));
  let dispatched=0,failed=0;
  for(const item of work){
    if(item.kind==='intake'){
      if(!options.publishQuota?.enabled||options.publishQuota.allowDispatch===false)continue;
      try{const bound=await options.publishQuota.intake(item.jobId);if(bound&&await runGuardedWorkerDispatch(options,item.jobId,bound))dispatched+=1;}catch{writeOperationalLog('error','guarded_intake_admission_pending');}
      continue;
    }
    const job=item.job;
    if (job.strictPublish || isOrdinaryOwnedJob(job)) continue;
    if(job.originalRequest && Object.hasOwn(job.originalRequest,"firstComment")) {
      // The durable lane owns claim, admission, accounting and settlement. Never legacy retry.
      const feature=options.firstCommentRuntime;
      if(!feature?.enabled) continue;
      try { const result=await feature.runScheduled(job.id); if(result.parentOutcome==="confirmed") dispatched+=1; }
      catch { writeOperationalLog('error','scheduled_first_comment_outcome_unknown'); }
      continue;
    }

    if(options.publishQuota?.enabled){
      if(options.publishQuota.allowDispatch===false)continue;
      try{const bound=await options.publishQuota.scheduled(job.id);if(bound&&await runGuardedWorkerDispatch(options,job.id,bound))dispatched+=1;}catch{writeOperationalLog('error','guarded_scheduled_admission_pending');}
      continue;
    }

    // Rollback/OFF is a hold, not a failed post. Recheck after asynchronous
    // selection in case the feature disappeared before this claim.
    if (job.originalRequest?.mediaAssetIds?.length && (!options.mediaPublishing || options.mediaPublishing.atomicReceipts)) continue; // SF01 scheduled pin-readiness is not enrolled; keep held before legacy claim/writes.
    let claimed: PublishJob | undefined;
    try {
      claimed = await runtimeStore.claimScheduledPublish?.(job.id, now);
    } catch (claimError) {
      failed += 1;
      writeOperationalLog('error', 'scheduled_publish_failed_to_claim_due_job_leaving_it_scheduled');
      continue;
    }
    if (!claimed || claimed.strictPublish) continue;

    const request = jobToPublishRequest(claimed);
    let xReservation:
      | XUsageReservationResult
      | { ok: true }
      | undefined;
    if (
      request.platform === "twitter" &&
      options.xUsageStore &&
      claimed.apiKeyId
    ) {
      try {
        xReservation = await options.xUsageStore.reserve({
          apiKeyId: claimed.apiKeyId,
          reservationId: claimed.id,
          text: request.text,
        });
      } catch (error) {
        failed += 1;
        const storageError =
          error instanceof Error
            ? error
            : new Error("X usage allowance is temporarily unavailable");
        await runtimeStore
          .markPublishFailed(claimed.id, storageError)
          .catch((markError) =>
            writeOperationalLog('error', 'failed_to_mark_x_usage_storage_failure_for_scheduled_job'),
          );
        if (emitWebhook && claimed.apiKeyId) {
          emitWebhook(claimed.apiKeyId, "publish.failed", {
            jobId: claimed.id,
            platform: claimed.platform,
            accountId: claimed.accountId,
            provider: claimed.provider ?? null,
            code: "x_usage_unavailable",
            error: storageError.message,
            scheduled: true,
          });
        }
        continue;
      }
      if (!xReservation.ok) {
        failed += 1;
        const allowanceError = new Error(xReservation.message);
        await runtimeStore
          .markPublishFailed(claimed.id, allowanceError)
          .catch((markError) =>
            writeOperationalLog('error', 'failed_to_mark_x_allowance_failure_for_scheduled_job'),
          );
        if (emitWebhook && claimed.apiKeyId) {
          emitWebhook(claimed.apiKeyId, "publish.failed", {
            jobId: claimed.id,
            platform: claimed.platform,
            accountId: claimed.accountId,
            provider: claimed.provider ?? null,
            code: xReservation.code,
            error: allowanceError.message,
            scheduled: true,
          });
        }
        continue;
      }
    }
    const provider = request.provider
      ? providerRegistry?.get(request.provider)
      : undefined;
    let result: PublishResult;
    try {
      const send=(value:PublishRequest)=>{
        const {connectorRetryPolicy:_policy,mediaAssetIds:_ids,...providerRequest}=value;
        return provider ? provider.publishPost(providerRequest) : adapter.publishPost(providerRequest);
      };
      if(request.mediaAssetIds?.length){
        if(!options.mediaPublishing || !claimed.apiKeyId || !provider?.publishStrictPost)throw new OwnedMediaPublishError(false);
        result=await options.mediaPublishing.publish(claimed.apiKeyId,claimed.id,request,(value,credentials)=>{const {connectorRetryPolicy:_policy,mediaAssetIds:_ids,...native}=value;return publishFrozenOwnedMedia(provider,native,credentials);});
      }else{
        result=await publishWithRetry(()=>send(request),isFacebookVideoRequest(request)||request.connectorRetryPolicy==="single-attempt"?{maxAttempts:1}:undefined);
      }
    } catch (error) {
      if(error instanceof PublishOutcomeUnknown || error instanceof FacebookVideoOutcomeUnknown || (error instanceof OwnedMediaPublishError && error.outcomeUnknown)){
        await runtimeStore.markPublishOutcomeUnknown?.(claimed.id).catch(()=>undefined);
        writeOperationalLog('error','scheduled_owned_media_outcome_pending');
        continue; // Preserve the cost reservation and pins; never auto-retry.
      }
      if (
        options.xUsageStore &&
        xReservation &&
        "reservationId" in xReservation
      ) {
        await options.xUsageStore
          .release(xReservation.reservationId!)
          .catch((releaseError) =>
            writeOperationalLog('error', 'scheduled_publish_failed_to_release_x_usage_reservation'),
          );
      }
      failed += 1;
      const failureError =
        error instanceof Error
          ? error
          : new Error("Unexpected scheduled-publish error");
      try {
        await runtimeStore.markPublishFailed(claimed.id, failureError);
      } catch (markError) {
        writeOperationalLog('error', 'failed_to_mark_scheduled_publish_job_as_failed');
      }
      if (emitWebhook && claimed.apiKeyId) {
        try {
          emitWebhook(claimed.apiKeyId, "publish.failed", {
            jobId: claimed.id,
            platform: claimed.platform,
            accountId: claimed.accountId,
            provider: claimed.provider ?? null,
            error: failureError.message,
            scheduled: true,
          });
        } catch (webhookError) {
          writeOperationalLog('error', 'scheduled_publish_failed_to_enqueue_failure_webhook');
        }
      }
      continue;
    }

    dispatched += 1;
    if (
      options.xUsageStore &&
      xReservation &&
      "reservationId" in xReservation
    ) {
      await options.xUsageStore
        .commit(xReservation.reservationId!)
        .catch((commitError) =>
          writeOperationalLog('error', 'scheduled_publish_failed_to_finalize_x_usage_reservation'),
        );
    }
    try {
      await runtimeStore.markPublishSucceeded(
        claimed.id,
        result,
        claimed.platform,
      );
    } catch (persistenceError) {
      // The provider already accepted this post. Keep the queued claim locked
      // and surface reconciliation instead of marking it failed or allowing a
      // later worker to publish it again.
      writeOperationalLog('error', 'scheduled_publish_receipt_persistence_failed');
    }

    // Consume the plan slot now that the provider accepted the post — same
    // rule as the immediate path (usage is charged on success, not on
    // accept/schedule, so a canceled or failed scheduled post is never
    // billed). Best-effort: usage accounting must not undo a live post.
    if (options.apiKeyStore && claimed.apiKeyId) {
      try {
        if(options.apiKeyStore.recordPublishJobSuccess)await options.apiKeyStore.recordPublishJobSuccess(claimed.apiKeyId,request.platform,claimed.id);
        else await options.apiKeyStore.recordPublishSuccess(claimed.apiKeyId,request.platform);
      } catch (usageError) {
        writeOperationalLog('error', 'scheduled_publish_failed_to_record_usage_for_dispatched_job');
      }
    }

    // Fan to outbound webhooks under the originating API key. No-op when
    // the job has no apiKeyId (e.g. legacy rows created before the column
    // existed) or when no emitter was wired.
    if (emitWebhook && claimed.apiKeyId) {
      try {
        emitWebhook(
          claimed.apiKeyId,
          result.status === "published"
            ? "publish.succeeded"
            : "publish.accepted",
          {
            jobId: claimed.id,
            platform: claimed.platform,
            accountId: claimed.accountId,
            provider: result.provider,
            ...(claimed.platform === "pinterest"
              ? {}
              : { providerPostId: result.providerPostId }),
            status: result.status,
            scheduled: true,
          },
        );
      } catch (webhookError) {
        writeOperationalLog('error', 'scheduled_publish_failed_to_enqueue_success_webhook');
      }
    }
  }

  return { dispatched, failed };
}

export function startScheduledPublishWorker(
  options: ScheduledPublishWorkerOptions,
): () => void {
  const intervalMs = options.intervalMs ?? 60_000;
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const result = await runScheduledPublishTick(options);
      if (result.dispatched > 0 || result.failed > 0) {
        console.log(
          `[scheduled-publish] dispatched=${result.dispatched} failed=${result.failed}`,
        );
      }
    } catch (error) {
      writeOperationalLog('error', 'scheduled_publish_tick_error');
    } finally {
      running = false;
    }
  };

  const handle = setInterval(tick, intervalMs);
  // Run an immediate tick so cold-start doesn't wait a full interval.
  void tick();

  return () => clearInterval(handle);
}

function jobToPublishRequest(job: PublishJob): PublishRequest {
  const original = job.originalRequest ? stripFacebookVideoCommandMetadata(job.originalRequest) : undefined;
  const {
    provider: originalProvider,
    ...originalWithoutProvider
  } = original ?? {};
  const provider =
    job.provider &&
    job.provider !== PENDING_PROVIDER &&
    job.provider !== "blotato"
      ? job.provider
      : originalProvider &&
          originalProvider !== PENDING_PROVIDER &&
          originalProvider !== "blotato"
        ? originalProvider
        : undefined;

  return {
    // Preserve provider-specific options captured at schedule time: Page /
    // subreddit targets, YouTube privacy, TikTok mode and disclosure flags,
    // titles, and media alt text. The durable store strips the Pinterest Board
    // id and the publish route rejects new Pinterest schedules, so this never
    // weakens the Pinterest retention boundary.
    ...originalWithoutProvider,
    accountId: job.accountId,
    platform: job.platform as SocialPlatform,
    text: job.text,
    mediaUrls: [...(original?.mediaUrls ?? job.mediaUrls)],
    scheduledAt: null,
    dryRun: false,
    // Only pin a real provider. Skip the pending sentinel and any legacy
    // "blotato" placeholder rows created before that label was removed — those
    // should re-resolve their provider from the connection at dispatch time.
    ...(provider ? { provider } : {}),
  };
}

/** Both durable queues dispatch only an authoritative immutable request; no replacement job. */
async function runGuardedWorkerDispatch(options:ScheduledPublishWorkerOptions,jobId:string,bound:{scope:QuotaScope;request:unknown}):Promise<boolean>{
 const quota=options.publishQuota;
 if(!quota?.enabled||quota.allowDispatch===false||bound.scope.jobId!==jobId||bound.scope.platform==='pinterest')return false;
 const immutable=bound.request as PublishRequest;
 if(!immutable||typeof immutable!=='object'||immutable.platform!==bound.scope.platform||Object.hasOwn(immutable,'firstComment'))return false;
 // No authoritative per-job pin-readiness seam exists yet. Hold every guarded
 // worker-owned-media job before general quota admission, even if media is enabled.
 if(immutable.mediaAssetIds?.length)return false;
 const sendRequest:PublishRequest={...structuredClone(immutable),scheduledAt:null,dryRun:false};
 if(sendRequest.provider===PENDING_PROVIDER||sendRequest.provider==='blotato')delete sendRequest.provider;
 const provider=sendRequest.provider?options.providerRegistry?.get(sendRequest.provider):undefined;
 // A pinned named provider may not silently turn into a generic adapter.
 if(sendRequest.provider&&!provider)return false;
 const connectionCurrent=async()=>{
  if(!sendRequest.provider&&!sendRequest.connectionId)return true;
  if(!sendRequest.provider||!options.connectionsStore)return false;
  const id=sendRequest.connectionId??sendRequest.accountId;
  const rows=await options.connectionsStore.list(bound.scope.keyFingerprint);
  return rows.some(row=>row.id===id&&row.id===sendRequest.accountId&&row.apiKeyId===bound.scope.keyFingerprint&&row.provider===sendRequest.provider&&row.status==='active');
 };
 if(!await connectionCurrent())return false;

 const outcome=await guardedPublishDispatch({quota,scope:bound.scope,immutableRequest:immutable,request:sendRequest,xUsageStore:options.xUsageStore,beforeSend:()=>!!options.publishQuota?.enabled&&options.publishQuota.allowDispatch!==false,send:async()=>{
  if(!await connectionCurrent())throw Error('guarded_connection_changed');
  const {connectorRetryPolicy:_policy,mediaAssetIds:_ids,...native}=sendRequest;
  return provider?provider.publishPost(native):options.adapter.publishPost(native);
 }});
 if(!outcome.accepted){if(outcome.unknown)await options.runtimeStore.markPublishOutcomeUnknown?.(jobId).catch(()=>undefined);return false;}
 await options.runtimeStore.markPublishSucceeded(jobId,outcome.result,sendRequest.platform).catch(()=>writeOperationalLog('error','guarded_worker_projection_pending'));
 try{options.emitWebhook?.(bound.scope.keyId,outcome.result.status==='published'?'publish.succeeded':'publish.accepted',{jobId,platform:sendRequest.platform,accountId:sendRequest.accountId,provider:outcome.result.provider,providerPostId:outcome.result.providerPostId,status:outcome.result.status,scheduled:bound.scope.kind==='scheduled'});}catch{writeOperationalLog('error','guarded_worker_webhook_pending');}
 return true;
}
