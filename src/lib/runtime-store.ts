import {isOrdinaryOwnedJob} from './ordinary-owned-store.js';
import { createFacebookVideoCommandAdmission, type FacebookVideoCommandBinding, type FacebookVideoCommandResult } from './facebook-video-command-admission.js';
import { randomUUID } from "node:crypto";
import type {
  PublishRequest,
  PublishResult,
  SocialPlatform,
} from "../adapters/types.js";

const MAX_MEMORY_JOBS = 10_000;

/**
 * Sentinel provider label for a job that has been created but not yet
 * dispatched to a real provider. It is overwritten with the actual provider id
 * (meta, bluesky, …) on success. Replaces the legacy "blotato" placeholder so
 * pending/failed jobs no longer mislabel the integration that handled them.
 */
export const PENDING_PROVIDER = "pending";

/**
 * Pinterest forbids retaining API-returned information. The selected Board id
 * is needed only for the live provider call, so omit it from durable job/replay
 * state. Other providers keep their full request for replay.
 */
export function publishRequestForPersistence(
  request: PublishRequest,
): PublishRequest {
  if (request.platform !== "pinterest") return { ...request };
  const { pageId: _boardId, ...persistable } = request;
  return persistable;
}

export type StrictConnectionSnapshot = {
  ownerFingerprint: string;
  updatedAt: string;
  credentials: Record<string, unknown>;
};
export type StrictPublishBinding = {
  jobId: string;
  bodyHash: string;
  job?: PublishJob;
};

export type StrictPublishClaim = StrictPublishBinding & { claimed: boolean };

export type PublishJobStatus =
  | PublishResult["status"]
  | "failed"
  | "scheduled"
  | "action_required"
  | "canceled";

export type PublishReconciliationOutcome = {
  status: "published" | "failed" | "action_required";
  errorMessage?: string | null;
};

export type PublishJob = {
  id: string;
  /** Strict jobs are never eligible for scheduler or replay dispatch. */
  strictPublish?: boolean;
  strictUsageState?: "manual_review" | "recorded";
  accountId: string;
  platform: PublishRequest["platform"];
  text: string;
  mediaUrls: string[];
  scheduledAt: string | null;
  status: PublishJobStatus;
  provider: PublishResult["provider"];
  providerPostId: string | null;
  errorMessage: string | null;
  apiKeyId: string | null;
  /**
   * Pseudonymous receipt for one customer publish request. Every target in a
   * fan-out shares it, so target two cannot be mistaken for repeat use.
   */
  publishUseReceipt?: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * The originating PublishRequest, kept so a failed job can be replayed.
   * Pinterest Board ids are excluded, so Pinterest jobs are not replayable.
   */
  originalRequest?: PublishRequest;
  /** How many times this job has been replayed. */
  retryCount?: number;
  /** ISO timestamp of the most recent replay, or null. */
  lastRetriedAt?: string | null;
};

export type PublishHistoryPost = {
  /** Explicit private-validation provenance; never inferred from caption or outcome. */
  privateValidation?: boolean;
  /** Enriched only by the authenticated immutable owned-command history join. */
  firstComment?: {state:'pending'|'confirmed'|'unknown'|'blocked'};
  id: string;
  jobId: string;
  accountId: string;
  platform: PublishRequest["platform"];
  text: string;
  mediaUrls: string[];
  scheduledAt: string | null;
  status: PublishJobStatus;
  provider: PublishResult["provider"];
  providerPostId: string | null;
  errorMessage: string | null;
  /** True when the original request is retained and the provider permits replay. */
  replayAvailable: boolean;
  /** Original Facebook Page selector only; never inferred from connection defaults. */
  originalPageId?: string | null;
  originalConnectionId?: string | null;
  retryCount: number;
  lastRetriedAt: string | null;
  apiKeyId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreatePendingPublishOptions = {
  /** API key id (not fingerprint) that originated the request. Persisted so
   * the scheduled-publish worker can fan webhooks to the right subscriptions
   * later. */
  apiKeyId?: string | null;
  /** One-way receipt shared by every target created from one HTTP request. */
  publishUseReceipt?: string | null;
};

export type RuntimeStore = {
  lookupFacebookVideoCommand?(binding:FacebookVideoCommandBinding):Promise<FacebookVideoCommandResult>;
  admitFacebookVideoCommand?(binding:FacebookVideoCommandBinding,requests:PublishRequest[],publishUseReceipt:string):Promise<FacebookVideoCommandResult>;
  /** Only durable implementations expose this. No memory fallback in production. */
  strictPublishDurable?: boolean;
  claimStrictPublish?(owner: string, keyHash: string, bodyHash: string, request: PublishRequest, connection: StrictConnectionSnapshot): Promise<StrictPublishClaim>;
  getStrictPublish?(owner: string, keyHash: string): Promise<StrictPublishBinding | undefined>;
  markStrictUsageRecorded?(jobId: string): Promise<PublishJob>;
  finishStrictPublish?(jobId: string, result?: PublishResult): Promise<PublishJob>;

  createPendingPublish(
    request: PublishRequest,
    options?: CreatePendingPublishOptions,
  ): Promise<PublishJob>;
  markPublishSucceeded(
    jobId: string,
    result: PublishResult,
    platform?: SocialPlatform,
  ): Promise<PublishJob>;
  markPublishFailed(jobId: string, error: Error): Promise<PublishJob>;
  /** Unknown owned-media outcome: keep pins and never claim definitive failure. */
  markPublishOutcomeUnknown?(jobId: string, previousStatus?: "queued" | "failed"): Promise<void>;
  /** Fetch a single job by id (for replay). Optional — stores may omit. */
  getJob?(jobId: string): Promise<PublishJob | undefined>;
  /**
   * Fetch one job only when it belongs to the supplied durable API-key record.
   * Public job-status routes use this instead of an unscoped read.
   */
  getJobForApiKey?(
    jobId: string,
    apiKeyId: string,
  ): Promise<PublishJob | undefined>;
  /** Increment retryCount and stamp lastRetriedAt for a replayed job. Optional. */
  recordRetry?(jobId: string): Promise<PublishJob>;
  /** Mark a freshly-created job as scheduled for a future scheduledAt. */
  markPublishScheduled?(jobId: string): Promise<PublishJob>;
  /** Return scheduled jobs whose scheduledAt is <= now (ordered oldest-first). */
  listDueScheduled?(limit?: number, now?: Date, options?: { excludeOwnedMedia?: boolean; excludeFirstComment?: boolean }): Promise<PublishJob[]>;
  /**
   * Atomically claim one due scheduled job by changing scheduled -> queued.
   * Returns undefined when another worker already claimed it or it is no
   * longer due.
   */
  claimScheduledPublish?(
    jobId: string,
    now?: Date,
  ): Promise<PublishJob | undefined>;
  /**
   * Atomically retain and cancel a still-scheduled job. The key id and current
   * status are both dispatch fences, so a caller cannot cancel another
   * customer's job or a job a worker already claimed.
   */
  cancelScheduledPublish?(
    jobId: string,
    apiKeyId: string,
    reason?: string,
  ): Promise<PublishJob | undefined>;
  /**
   * Provider-accepted jobs that still need a terminal outcome. The provider
   * filter prevents unrelated queued rows from starving providers that expose
   * an asynchronous status API.
   */
  listPendingProviderReceipts?(
    providerIds: readonly string[],
    limit?: number,
  ): Promise<PublishJob[]>;
  /**
   * Atomically finalize a queued provider receipt. Durable stores fence on the
   * expected provider receipt so competing workers cannot double-finalize or
   * emit duplicate terminal notifications.
   */
  reconcilePublishOutcome?(
    jobId: string,
    expectedProviderPostId: string,
    outcome: PublishReconciliationOutcome,
  ): Promise<PublishJob | undefined>;
  /**
   * Recent publish jobs, newest first. `apiKeyIds`, when provided, scopes the
   * read to jobs whose publish_jobs.api_key_id is one of those durable key
   * record ids; a defined but empty array returns no jobs and must never fall
   * back to an unscoped read. Omitted = unscoped, which only operator/internal
   * callers (health checks, static operator keys, tests) may use.
   */
  listJobs(
    limit?: number,
    apiKeyIds?: readonly string[],
  ): Promise<PublishJob[]>;
  /**
   * Recent posts for the post-history view. `apiKeyIds`, when provided, scopes
   * to those key record ids so the dashboard shows the signed-in user's own
   * posts (publish_jobs.api_key_id holds the key's short record id). A defined
   * but empty array returns no posts. Omitted = unscoped (used by tests /
   * internal callers).
   */
  listPosts(
    limit?: number,
    apiKeyIds?: readonly string[],
    options?: { excludePrivateValidations?: boolean },
  ): Promise<PublishHistoryPost[]>;
  /**
   * Hard-delete jobs whose account id or original request connection id
   * matches a connection. This also removes every stored copy of authored
   * text, media URLs, original requests, and provider post ids; durable stores
   * must cascade the matching published-post mirror rows.
   * Optional for backwards compatibility - privacy deletion fails closed when
   * a configured store does not implement it.
   */
  deleteByAccountIds?(
    accountIds: readonly string[],
    legacyPlatformAccountIds?: readonly string[],
  ): Promise<number>;
};

export function createMemoryRuntimeStore(): RuntimeStore {
  const jobs: PublishJob[] = [];
  // Test/reference implementation: tombstones deliberately have no expiry.
  const strictBindings = new Map<string, { jobId: string; bodyHash: string }>();

  const videoCommands=createFacebookVideoCommandAdmission({
    read:async(ids,keyId)=>jobs.filter(job=>ids.includes(job.id)&&job.apiKeyId===keyId).map(cloneJob),
    insert:async(rows)=>{if(rows.some(row=>jobs.some(job=>job.id===row.id)))throw Error('video_command_conflict');jobs.unshift(...rows.map(cloneJob));return rows.map(cloneJob);}
  });
  return {
    ...videoCommands,
    strictPublishDurable: false,
    async getStrictPublish(owner, keyHash) {
      const binding = strictBindings.get(JSON.stringify([owner, keyHash]));
      if (!binding) return undefined;
      const job = jobs.find((j) => j.id === binding.jobId);
      return { ...binding, ...(job ? { job: cloneJob(job) } : {}) };
    },
    async claimStrictPublish(owner, keyHash, bodyHash, request) {
      // No await between lookup, insert and job creation: one atomic operation.
      const key = JSON.stringify([owner, keyHash]);
      const existing = strictBindings.get(key);
      if (existing) {
        const job = jobs.find((j) => j.id === existing.jobId);
        return { ...existing, claimed: false, ...(job ? { job: cloneJob(job) } : {}) };
      }
      const now = new Date().toISOString();
      const job: PublishJob = {
        id: `job_${randomUUID()}`, strictPublish: true, strictUsageState: "manual_review", accountId: request.accountId,
        platform: request.platform, text: request.text, mediaUrls: [...(request.mediaUrls ?? [])],
        scheduledAt: null, status: "action_required", provider: request.provider ?? PENDING_PROVIDER,
        providerPostId: null, errorMessage: "strict_outcome_unknown", apiKeyId: owner,
        createdAt: now, updatedAt: now,
      };
      jobs.unshift(job);
      const binding = { jobId: job.id, bodyHash };
      strictBindings.set(key, binding);
      return { ...binding, claimed: true, job: cloneJob(job) };
    },
    async markStrictUsageRecorded(jobId) {
      const job = findJob(jobs, jobId);
      if (!job.strictPublish) throw new Error("Not a strict job");
      job.strictUsageState = "recorded";
      return cloneJob(job);
    },
    async finishStrictPublish(jobId, result) {
      const job = findJob(jobs, jobId);
      if (!job.strictPublish || job.errorMessage !== "strict_outcome_unknown") throw new Error("Strict job cannot be finalized");
      job.status = result?.status ?? "action_required";
      job.providerPostId = result?.providerPostId ?? null;
      job.errorMessage = result ? null : "strict_manual_review";
      job.updatedAt = new Date().toISOString();
      return cloneJob(job);
    },
    async createPendingPublish(
      request: PublishRequest,
      options?: CreatePendingPublishOptions,
    ): Promise<PublishJob> {
      const now = new Date().toISOString();
      const job: PublishJob = {
        id: `job_${randomUUID()}`,
        accountId: request.accountId,
        platform: request.platform,
        text: request.text,
        mediaUrls: request.mediaUrls ?? [],
        scheduledAt: request.scheduledAt ?? null,
        status: "queued",
        provider: request.provider ?? PENDING_PROVIDER,
        providerPostId: null,
        errorMessage: null,
        apiKeyId: options?.apiKeyId ?? null,
        publishUseReceipt: options?.publishUseReceipt ?? null,
        createdAt: now,
        updatedAt: now,
        originalRequest: publishRequestForPersistence(request),
        retryCount: 0,
        lastRetriedAt: null,
      };

      jobs.unshift(job);
      if (jobs.length > MAX_MEMORY_JOBS) {
        jobs.length = MAX_MEMORY_JOBS;
      }
      return cloneJob(job);
    },

    async markPublishSucceeded(
      jobId: string,
      result: PublishResult,
      platform?: SocialPlatform,
    ): Promise<PublishJob> {
      const job = findJob(jobs, jobId);
      job.status = result.status;
      job.provider = result.provider;
      job.providerPostId =
        (platform ?? job.platform) === "pinterest"
          ? null
          : result.providerPostId;
      job.errorMessage = null;
      job.updatedAt = new Date().toISOString();
      return cloneJob(job);
    },

    async markPublishFailed(jobId: string, error: Error): Promise<PublishJob> {
      const job = findJob(jobs, jobId);
      job.status = "failed";
      job.errorMessage = error.message;
      job.updatedAt = new Date().toISOString();
      return cloneJob(job);
    },

    async markPublishOutcomeUnknown(jobId: string, previousStatus: "queued" | "failed" = "queued"): Promise<void> {
      const job=findJob(jobs,jobId);
      if(job.status!==previousStatus || job.providerPostId) return;
      job.status="action_required";job.errorMessage="Publishing outcome pending. Review the native account before retrying.";job.updatedAt=new Date().toISOString();
    },

    async getJob(jobId: string): Promise<PublishJob | undefined> {
      const job = jobs.find((candidate) => candidate.id === jobId);
      return job ? cloneJob(job) : undefined;
    },

    async getJobForApiKey(
      jobId: string,
      apiKeyId: string,
    ): Promise<PublishJob | undefined> {
      const job = jobs.find(
        (candidate) =>
          candidate.id === jobId && candidate.apiKeyId === apiKeyId,
      );
      return job ? cloneJob(job) : undefined;
    },

    async recordRetry(jobId: string): Promise<PublishJob> {
      const job = findJob(jobs, jobId);
      job.retryCount = (job.retryCount ?? 0) + 1;
      job.lastRetriedAt = new Date().toISOString();
      job.updatedAt = job.lastRetriedAt;
      return cloneJob(job);
    },

    async markPublishScheduled(jobId: string): Promise<PublishJob> {
      const job = findJob(jobs, jobId);
      if (job.strictPublish) throw new Error("Strict jobs cannot be scheduled");
      if (isOrdinaryOwnedJob(job)) throw new Error("Owned jobs cannot be scheduled");
      job.status = "scheduled";
      job.updatedAt = new Date().toISOString();
      return cloneJob(job);
    },

    async claimScheduledPublish(
      jobId: string,
      now = new Date(),
    ): Promise<PublishJob | undefined> {
      const job = jobs.find((candidate) => candidate.id === jobId);
      const scheduledAtMs = job?.scheduledAt
        ? Date.parse(job.scheduledAt)
        : Number.NaN;
      if (
        !job ||
        job.strictPublish || isOrdinaryOwnedJob(job) ||
        job.status !== "scheduled" ||
        !Number.isFinite(scheduledAtMs) ||
        scheduledAtMs > now.getTime()
      ) {
        return undefined;
      }
      job.status = "queued";
      job.updatedAt = new Date().toISOString();
      return cloneJob(job);
    },

    async cancelScheduledPublish(
      jobId: string,
      apiKeyId: string,
      reason = "Canceled before dispatch.",
    ): Promise<PublishJob | undefined> {
      const job = jobs.find(
        (candidate) =>
          candidate.id === jobId &&
          candidate.apiKeyId === apiKeyId &&
          candidate.status === "scheduled",
      );
      if (!job) return undefined;
      job.status = "canceled";
      job.errorMessage = reason;
      job.updatedAt = new Date().toISOString();
      return cloneJob(job);
    },

    async listDueScheduled(limit = 25, now = new Date(), options?: { excludeOwnedMedia?: boolean; excludeFirstComment?: boolean }): Promise<PublishJob[]> {
      const cutoff = now.getTime();
      return jobs
        .filter(
          (job) =>
            job.status === "scheduled" &&
            (!isOrdinaryOwnedJob(job) && (!options?.excludeOwnedMedia || !job.originalRequest?.mediaAssetIds?.length)) &&
            (!options?.excludeFirstComment || !job.originalRequest || !Object.hasOwn(job.originalRequest,"firstComment")) &&
            job.scheduledAt !== null &&
            Date.parse(job.scheduledAt) <= cutoff,
        )
        .slice(0, limit)
        .map(cloneJob);
    },

    async listPendingProviderReceipts(
      providerIds,
      limit = 25,
    ): Promise<PublishJob[]> {
      const providers = new Set(providerIds);
      return jobs
        .filter(
          (job) =>
            !isOrdinaryOwnedJob(job) && job.status === "queued" &&
            job.providerPostId !== null &&
            providers.has(job.provider),
        )
        .slice(0, limit)
        .map(cloneJob);
    },

    async reconcilePublishOutcome(
      jobId,
      expectedProviderPostId,
      outcome,
    ): Promise<PublishJob | undefined> {
      const job = jobs.find((candidate) => candidate.id === jobId);
      if (
        !job || isOrdinaryOwnedJob(job) ||
        job.status !== "queued" ||
        job.providerPostId !== expectedProviderPostId
      ) {
        return undefined;
      }
      job.status = outcome.status;
      job.errorMessage =
        outcome.status === "published"
          ? null
          : (outcome.errorMessage ?? "Provider action is required.");
      job.updatedAt = new Date().toISOString();
      return cloneJob(job);
    },

    async listJobs(
      limit = 50,
      apiKeyIds?: readonly string[],
    ): Promise<PublishJob[]> {
      const scoped = apiKeyIds
        ? jobs.filter(
            (job) => job.apiKeyId != null && apiKeyIds.includes(job.apiKeyId),
          )
        : jobs;
      return scoped.slice(0, limit).map(cloneJob);
    },

    async listPosts(
      limit = 50,
      apiKeyIds?: readonly string[],
      options: { excludePrivateValidations?: boolean } = {},
    ): Promise<PublishHistoryPost[]> {
      const scoped = apiKeyIds
        ? jobs.filter(
            (job) => job.apiKeyId != null && apiKeyIds.includes(job.apiKeyId),
          )
        : jobs;
      const visible = options.excludePrivateValidations
        ? scoped.filter((job) => job.provider !== "dry-run" && job.originalRequest?.dryRun !== true)
        : scoped;
      return visible.slice(0, limit).map(toHistoryPost);
    },

    async deleteByAccountIds(
      accountIds,
      legacyPlatformAccountIds = [],
    ): Promise<number> {
      const ids = new Set(accountIds);
      const platformIds = new Set(legacyPlatformAccountIds);
      let deleted = 0;
      for (let index = jobs.length - 1; index >= 0; index -= 1) {
        const job = jobs[index];
        const connectionId = job.originalRequest?.connectionId;
        const isLegacyMetaTarget =
          !connectionId &&
          (job.platform === "facebook" || job.platform === "instagram") &&
          platformIds.has(job.accountId);
        if (
          !ids.has(job.accountId) &&
          (!connectionId || !ids.has(connectionId)) &&
          !isLegacyMetaTarget
        ) {
          continue;
        }
        jobs.splice(index, 1);
        deleted += 1;
      }
      return deleted;
    },
  };
}

export function toHistoryPost(job: PublishJob): PublishHistoryPost {
  return {
    id: job.providerPostId ?? job.id,
    jobId: job.id,
    accountId: job.accountId,
    platform: job.platform,
    text: job.text,
    mediaUrls: [...job.mediaUrls],
    scheduledAt: job.scheduledAt,
    status: job.status,
    provider: job.provider,
    providerPostId: job.providerPostId,
    privateValidation: job.provider === "dry-run" || job.originalRequest?.dryRun === true,
    errorMessage: job.errorMessage,
    replayAvailable:
      !job.strictPublish && !isOrdinaryOwnedJob(job) && !job.originalRequest?.mediaAssetIds?.length && job.platform !== "pinterest" && job.originalRequest !== undefined,
    originalConnectionId: job.originalRequest?.connectionId ?? null,
    originalPageId:
      job.platform === "facebook" ? job.originalRequest?.pageId ?? null : null,
    retryCount: job.retryCount ?? 0,
    lastRetriedAt: job.lastRetriedAt ?? null,
    apiKeyId: job.apiKeyId,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

function findJob(jobs: PublishJob[], jobId: string): PublishJob {
  const job = jobs.find((candidate) => candidate.id === jobId);
  if (!job) {
    throw new Error(`Publish job not found: ${jobId}`);
  }
  return job;
}

function cloneJob(job: PublishJob): PublishJob {
  return { ...job, mediaUrls: [...job.mediaUrls] };
}
