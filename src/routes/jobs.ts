import type {PublishQuota} from "../lib/publish-quota.js";
import type {FirstCommentRuntimeFeature} from '../lib/facebook-first-comment-runtime.js';
import { strictReceipt } from "./strict-publish.js";
import { Router, type Request, type Response } from "express";
import type { PublishJob, RuntimeStore } from "../lib/runtime-store.js";

export type PublishJobsRouterOptions = {
  publishQuota?: PublishQuota;
  firstCommentRuntime?: FirstCommentRuntimeFeature;
  runtimeStore: RuntimeStore;
};

export function createPublishJobsRouter(
  options: PublishJobsRouterOptions,
): Router {
  const router = Router();

  router.get("/v1/jobs/:jobId", async (request, response, next) => {
    try {
      const apiKeyId = requireDurableApiKey(request, response);
      if (!apiKeyId) return;
      if (!options.runtimeStore.getJobForApiKey) {
        notImplemented(response);
        return;
      }

      const job = await options.runtimeStore.getJobForApiKey(
        String(request.params.jobId ?? ""),
        apiKeyId,
      );
      if (!job) {
        notFound(response);
        return;
      }

      response.set("Cache-Control", "no-store");
      response.json({ ok: true, job: publicJob(job) });
    } catch (error) {
      next(error);
    }
  });

  router.delete("/v1/jobs/:jobId", async (request, response, next) => {
    try {
      const apiKeyId = requireDurableApiKey(request, response);
      if (!apiKeyId) return;
      const store = options.runtimeStore;
      if (!store.getJobForApiKey || (!options.publishQuota?.enabled && !store.cancelScheduledPublish)) {
        notImplemented(response);
        return;
      }

      const jobId = String(request.params.jobId ?? "");
      const existing = await store.getJobForApiKey(jobId, apiKeyId);
      if (!existing) {
        notFound(response);
        return;
      }
      if (existing.originalRequest && Object.hasOwn(existing.originalRequest,"firstComment")) {
        const feature=options.firstCommentRuntime;
        if(!feature?.enabled||!request.apiKeyOwnerUserId||!request.apiKeyFingerprint){response.status(409).json({ok:false,error:{code:"first_comment_cancel_requires_durable_lane",message:"This command requires its durable cancellation lane; nothing was changed."}});return;}
        const outcome=await feature.cancel({ownerId:request.apiKeyOwnerUserId,keyId:apiKeyId,keyFingerprint:request.apiKeyFingerprint},jobId);
        response.status(outcome==='canceled'?200:outcome==='unavailable'?404:409).json({ok:outcome==='canceled',jobId,status:outcome,error:outcome==='pending'?{code:"first_comment_cancellation_pending",message:"Dispatch may already have begun. Cancellation is not confirmed; do not repost."}:undefined});return;
      }
      if(options.publishQuota?.enabled){
        response.set("Cache-Control","no-store");
        if(!request.apiKeyFingerprint){response.status(403).json({ok:false,error:{code:"publish_quota_identity_required"}});return;}
        try {
          const outcome=await options.publishQuota.cancelJob({keyId:apiKeyId,keyFingerprint:request.apiKeyFingerprint,ownerId:request.apiKeyOwnerUserId??null,jobId,kind:existing.originalRequest?.scheduledAt?"scheduled":"initial",commandKey:null,platform:existing.platform});
          response.status(outcome.status==='canceled'?200:outcome.status==='pending'?409:404).json({ok:outcome.status==='canceled',jobId,status:outcome.status,...(outcome.status==='pending'?{error:{code:"publish_cancellation_pending",message:"Dispatch may already have begun. Cancellation is not confirmed; do not repost."}}:{})});
        }catch{response.status(503).json({ok:false,jobId,error:{code:"publish_cancellation_unknown",message:"Cancellation could not be confirmed. No new publish was attempted."}});}
        return;
      }
      if (existing.status !== "scheduled") {
        response.status(409).json({
          ok: false,
          error: {
            code: "job_not_cancelable",
            message:
              `Only an unclaimed scheduled job can be canceled ` +
              `(job is "${existing.status}").`,
          },
          job: publicJob(existing),
        });
        return;
      }

      const canceled = await store.cancelScheduledPublish!(jobId, apiKeyId);
      if (!canceled) {
        const current = await store.getJobForApiKey(jobId, apiKeyId);
        response.status(409).json({
          ok: false,
          error: {
            code: "job_already_claimed",
            message:
              "The scheduler claimed this job before cancellation completed.",
          },
          ...(current ? { job: publicJob(current) } : {}),
        });
        return;
      }

      response.set("Cache-Control", "no-store");
      response.json({ ok: true, job: publicJob(canceled) });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

function requireDurableApiKey(
  request: Request,
  response: Response,
): string | undefined {
  if (request.apiKeyRecordId) return request.apiKeyRecordId;
  response.status(403).json({
    ok: false,
    error: {
      code: "durable_api_key_required",
      message:
        "Job status and cancellation require a stored Social Fanout API key so ownership can be verified.",
    },
  });
  return undefined;
}

function notFound(response: Response): void {
  response.status(404).json({
    ok: false,
    error: { code: "job_not_found", message: "Publish job not found." },
  });
}

function notImplemented(response: Response): void {
  response.status(501).json({
    ok: false,
    error: {
      code: "not_implemented",
      message: "Job status and cancellation are not supported by this runtime store.",
    },
  });
}

function publicJob(job: PublishJob) {
  return {
    id: job.id,
    ...(job.strictPublish ? { strictReceipt: strictReceipt({jobId: job.id, bodyHash: "", job}) } : {}),
    accountId: job.accountId,
    platform: job.platform,
    scheduledAt: job.scheduledAt,
    status: job.status,
    provider: job.provider,
    providerPostId: job.providerPostId,
    errorMessage: job.errorMessage,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}
