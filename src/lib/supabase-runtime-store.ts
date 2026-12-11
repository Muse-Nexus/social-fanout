import {isOrdinaryOwnedJob} from './ordinary-owned-store.js';
import { createFacebookVideoCommandAdmission } from './facebook-video-command-admission.js';
import { randomUUID } from "node:crypto";
import type { PublishRequest, PublishResult, SocialPlatform } from "../adapters/types.js";
import {
  PENDING_PROVIDER,
  publishRequestForPersistence,
  type CreatePendingPublishOptions,
  type PublishHistoryPost,
  type PublishJob,
  type PublishJobStatus,
  type PublishReconciliationOutcome,
  type RuntimeStore,
} from "./runtime-store.js";

export type SupabaseRuntimeStoreOptions = {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
};

type SupabasePublishJobRow = {
  id: string;
  strict_publish?: boolean;
  strict_usage_state?: "manual_review" | "recorded" | null;
  account_id: string;
  platform: SocialPlatform;
  text: string;
  media_urls: string[] | null;
  scheduled_at: string | null;
  status: PublishJobStatus;
  provider: PublishResult["provider"];
  provider_post_id: string | null;
  error_message: string | null;
  api_key_id: string | null;
  publish_use_receipt: string | null;
  created_at: string;
  updated_at: string;
  original_request: PublishRequest | null;
  retry_count: number;
  last_retried_at: string | null;
};

// Only the columns shared with published_posts may cross the history boundary.
type SupabasePublishedPostInsertRow = Pick<
  SupabasePublishJobRow,
  | "account_id" | "platform" | "text" | "media_urls" | "scheduled_at"
  | "status" | "provider" | "provider_post_id" | "error_message"
  | "created_at" | "updated_at"
> & { job_id: string };

export function createSupabaseRuntimeStore(options: SupabaseRuntimeStoreOptions): RuntimeStore {
  const client = createSupabaseRestClient(options);

  const videoCommands=createFacebookVideoCommandAdmission({
    read:async(ids,keyId)=>{const rows=await client.request<SupabasePublishJobRow[]>("publish_jobs",{method:"GET",query:`id=in.(${ids.map(encodeURIComponent).join(',')})&api_key_id=eq.${encodeURIComponent(keyId)}&select=*&limit=20`,bounded:true});if(!Array.isArray(rows))throw Error('video_command_read_invalid');return rows.map(fromJobRow);},
    insert:async(jobs)=>{const rows=await client.request<SupabasePublishJobRow[]>("publish_jobs",{method:"POST",query:"select=*",body:jobs.map(toJobRow),prefer:"return=representation",bounded:true});if(!Array.isArray(rows))throw Error('video_command_insert_invalid');return rows.map(fromJobRow);}
  });
  return {
    ...videoCommands,
    strictPublishDurable: true,
    async getStrictPublish(owner, keyHash) {
      const rows = await client.request<Array<{ job_id: string; body_hash: string }>>("strict_publish_keys", {
        method: "GET", query: `owner_id=eq.${encodeURIComponent(owner)}&key_hash=eq.${keyHash}&select=job_id,body_hash&limit=1`,
      });
      if (!rows[0]) return undefined;
      const jobs = await client.request<SupabasePublishJobRow[]>("publish_jobs", {
        method: "GET", query: `id=eq.${encodeURIComponent(rows[0].job_id)}&api_key_id=eq.${encodeURIComponent(owner)}&select=*&limit=1`,
      });
      return { jobId: rows[0].job_id, bodyHash: rows[0].body_hash, ...(jobs[0] ? { job: fromJobRow(jobs[0]) } : {}) };
    },
    async claimStrictPublish(owner, keyHash, bodyHash, request, connection) {
      const value = await client.request<{ claimed: boolean; job_id: string; body_hash: string; job: SupabasePublishJobRow | null }>("rpc/claim_strict_publish", {
        method: "POST", body: { p_owner: owner, p_key_hash: keyHash, p_body_hash: bodyHash,
          p_job_id: `job_${randomUUID()}`, p_request: request,
          p_connection_owner: connection.ownerFingerprint, p_connection_updated_at: connection.updatedAt,
          p_connection_credentials: connection.credentials },
      });
      if (typeof value.claimed !== "boolean" || !value.job_id || !value.body_hash || (value.claimed && !value.job)) throw new Error("Invalid strict claim receipt");
      return { claimed: value.claimed, jobId: value.job_id, bodyHash: value.body_hash, ...(value.job ? { job: fromJobRow(value.job) } : {}) };
    },
    async markStrictUsageRecorded(jobId) {
      const rows = await client.request<SupabasePublishJobRow[]>("publish_jobs", {
        method: "PATCH", query: `id=eq.${encodeURIComponent(jobId)}&strict_publish=eq.true&select=*`,
        body: { strict_usage_state: "recorded" }, prefer: "return=representation",
      });
      return fromJobRow(ensureSingleJob(rows, jobId));
    },
    async finishStrictPublish(jobId, result) {
      const rows = await client.request<SupabasePublishJobRow[]>("publish_jobs", {
        method: "PATCH", query: `id=eq.${encodeURIComponent(jobId)}&strict_publish=eq.true&error_message=eq.strict_outcome_unknown&select=*`,
        body: { status: result?.status ?? "action_required", provider_post_id: result?.providerPostId ?? null,
          error_message: result ? null : "strict_manual_review", updated_at: new Date().toISOString() },
        prefer: "return=representation",
      });
      // Native publish_jobs is the status/history authority; no best-effort mirror write.
      return fromJobRow(ensureSingleJob(rows, jobId));
    },
    async createPendingPublish(
      request: PublishRequest,
      createOptions?: CreatePendingPublishOptions,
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
        apiKeyId: createOptions?.apiKeyId ?? null,
        publishUseReceipt: createOptions?.publishUseReceipt ?? null,
        createdAt: now,
        updatedAt: now,
        originalRequest: publishRequestForPersistence(request),
        retryCount: 0,
        lastRetriedAt: null
      };

      const rows = await client.request<SupabasePublishJobRow[]>("publish_jobs", {
        method: "POST",
        query: "select=*",
        body: [toJobRow(job)],
        prefer: "return=representation"
      });

      return fromJobRow(rows[0]);
    },

    async markPublishSucceeded(
      jobId: string,
      result: PublishResult,
      platform?: SocialPlatform,
    ): Promise<PublishJob> {
      const now = new Date().toISOString();
      const rows = await client.request<SupabasePublishJobRow[]>("publish_jobs", {
        method: "PATCH",
        query: `id=eq.${encodeURIComponent(jobId)}&select=*`,
        body: {
          status: result.status,
          provider: result.provider,
          provider_post_id:
            platform === "pinterest" || result.provider === "pinterest"
              ? null
              : result.providerPostId,
          error_message: null,
          updated_at: now
        },
        prefer: "return=representation"
      });
      const job = ensureSingleJob(rows, jobId);

      await client.request("published_posts", {
        method: "POST",
        query: "on_conflict=job_id&select=*",
        body: [toPublishedPostInsertRow(job)],
        prefer: "resolution=merge-duplicates,return=representation"
      });

      return fromJobRow(job);
    },

    async markPublishFailed(jobId: string, error: Error): Promise<PublishJob> {
      const rows = await client.request<SupabasePublishJobRow[]>("publish_jobs", {
        method: "PATCH",
        query: `id=eq.${encodeURIComponent(jobId)}&select=*`,
        body: {
          status: "failed",
          error_message: error.message,
          updated_at: new Date().toISOString()
        },
        prefer: "return=representation"
      });

      return fromJobRow(ensureSingleJob(rows, jobId));
    },

    async markPublishOutcomeUnknown(jobId: string, previousStatus: "queued" | "failed" = "queued"): Promise<void> {
      await client.request("publish_jobs",{method:"PATCH",query:`id=eq.${encodeURIComponent(jobId)}&status=eq.${previousStatus}&provider_post_id=is.null`,body:{status:"action_required",error_message:"Publishing outcome pending. Review the native account before retrying.",updated_at:new Date().toISOString()}});
    },

    async getJob(jobId: string): Promise<PublishJob | undefined> {
      const rows = await client.request<SupabasePublishJobRow[]>("publish_jobs", {
        method: "GET",
        query: `id=eq.${encodeURIComponent(jobId)}&select=*&limit=1`
      });
      return rows[0] ? fromJobRow(rows[0]) : undefined;
    },

    async getJobForApiKey(
      jobId: string,
      apiKeyId: string,
    ): Promise<PublishJob | undefined> {
      const rows = await client.request<SupabasePublishJobRow[]>("publish_jobs", {
        method: "GET",
        query:
          `id=eq.${encodeURIComponent(jobId)}` +
          `&api_key_id=eq.${encodeURIComponent(apiKeyId)}` +
          "&select=*&limit=1"
      });
      return rows[0] ? fromJobRow(rows[0]) : undefined;
    },

    async recordRetry(jobId: string): Promise<PublishJob> {
      const existing = await client.request<SupabasePublishJobRow[]>("publish_jobs", {
        method: "GET",
        query: `id=eq.${encodeURIComponent(jobId)}&select=*&limit=1`
      });
      const current = ensureSingleJob(existing, jobId);
      const now = new Date().toISOString();
      const rows = await client.request<SupabasePublishJobRow[]>("publish_jobs", {
        method: "PATCH",
        query: `id=eq.${encodeURIComponent(jobId)}&select=*`,
        body: {
          retry_count: (current.retry_count ?? 0) + 1,
          last_retried_at: now,
          updated_at: now
        },
        prefer: "return=representation"
      });
      return fromJobRow(ensureSingleJob(rows, jobId));
    },

    async markPublishScheduled(jobId: string): Promise<PublishJob> {
      if(isOrdinaryOwnedJob({id:jobId}))throw Error("Owned jobs cannot be scheduled");
      const rows = await client.request<SupabasePublishJobRow[]>("publish_jobs", {
        method: "PATCH",
        query: `id=eq.${encodeURIComponent(jobId)}&select=*`,
        body: { status: "scheduled", updated_at: new Date().toISOString() },
        prefer: "return=representation"
      });
      return fromJobRow(ensureSingleJob(rows, jobId));
    },

    async claimScheduledPublish(
      jobId: string,
      now = new Date(),
    ): Promise<PublishJob | undefined> {
      if(isOrdinaryOwnedJob({id:jobId}))return undefined;
      // The status + due-time predicates make this PATCH the dispatch fence.
      // Competing workers may both list the same row, but only one can change
      // scheduled -> queued and receive a representation to dispatch.
      const rows = await client.request<SupabasePublishJobRow[]>("publish_jobs", {
        method: "PATCH",
        query:
          `id=eq.${encodeURIComponent(jobId)}` +
          `&status=eq.scheduled` +
          `&scheduled_at=lte.${encodeURIComponent(now.toISOString())}` +
          "&select=*",
        body: { status: "queued", updated_at: new Date().toISOString() },
        prefer: "return=representation"
      });
      return rows[0] ? fromJobRow(rows[0]) : undefined;
    },

    async cancelScheduledPublish(
      jobId: string,
      apiKeyId: string,
      reason = "Canceled before dispatch.",
    ): Promise<PublishJob | undefined> {
      const rows = await client.request<SupabasePublishJobRow[]>("publish_jobs", {
        method: "PATCH",
        query:
          `id=eq.${encodeURIComponent(jobId)}` +
          `&api_key_id=eq.${encodeURIComponent(apiKeyId)}` +
          "&status=eq.scheduled&select=*",
        body: {
          status: "canceled",
          error_message: reason,
          updated_at: new Date().toISOString()
        },
        prefer: "return=representation"
      });
      return rows[0] ? fromJobRow(rows[0]) : undefined;
    },

    async listDueScheduled(limit = 25, now = new Date(), options?: { excludeOwnedMedia?: boolean; excludeFirstComment?: boolean }): Promise<PublishJob[]> {
      const cutoff = now.toISOString();
      // Filter before LIMIT so held uploads cannot starve ordinary URL jobs.
      const mediaFilter = options?.excludeOwnedMedia
        ? "&or=(original_request->mediaAssetIds.is.null,original_request->mediaAssetIds.eq.[])" : "";
      const commentFilter = options?.excludeFirstComment ? "&original_request->firstComment=is.null" : "";
      const rows = await client.request<SupabasePublishJobRow[]>("publish_jobs", {
        method: "GET",
        query: `select=*&id=not.like.oow1_*&id=not.like.oow2_*&status=eq.scheduled&scheduled_at=lte.${encodeURIComponent(cutoff)}${mediaFilter}${commentFilter}&order=scheduled_at.asc&limit=${safeLimit(limit)}`
      });
      return rows.map(fromJobRow);
    },

    async listPendingProviderReceipts(
      providerIds,
      limit = 25,
    ): Promise<PublishJob[]> {
      if (providerIds.length === 0) return [];
      const providers = providerIds
        .map((provider) => encodeURIComponent(provider))
        .join(",");
      const rows = await client.request<SupabasePublishJobRow[]>(
        "publish_jobs",
        {
          method: "GET",
          query:
            "select=*" +
            "&id=not.like.oow1_*&id=not.like.oow2_*" +
            "&status=eq.queued" +
            "&provider_post_id=not.is.null" +
            `&provider=in.(${providers})` +
            `&order=updated_at.asc&limit=${safeLimit(limit)}`,
        },
      );
      return rows.map(fromJobRow);
    },

    async reconcilePublishOutcome(
      jobId: string,
      expectedProviderPostId: string,
      outcome: PublishReconciliationOutcome,
    ): Promise<PublishJob | undefined> {
      if(isOrdinaryOwnedJob({id:jobId}))return undefined;
      const rows = await client.request<SupabasePublishJobRow[]>(
        "publish_jobs",
        {
          method: "PATCH",
          query:
            `id=eq.${encodeURIComponent(jobId)}` +
            "&id=not.like.oow1_*&id=not.like.oow2_*" +
            "&status=eq.queued" +
            `&provider_post_id=eq.${encodeURIComponent(expectedProviderPostId)}` +
            "&select=*",
          body: {
            status: outcome.status,
            error_message:
              outcome.status === "published"
                ? null
                : (outcome.errorMessage ?? "Provider action is required."),
            updated_at: new Date().toISOString(),
          },
          prefer: "return=representation",
        },
      );
      const job = rows[0];
      if (!job) return undefined;

      await client.request("published_posts", {
        method: "POST",
        query: "on_conflict=job_id&select=*",
        body: [toPublishedPostInsertRow(job)],
        prefer: "resolution=merge-duplicates,return=representation",
      });

      return fromJobRow(job);
    },

    async listJobs(
      limit = 50,
      apiKeyIds?: readonly string[],
    ): Promise<PublishJob[]> {
      // A defined owner list is a tenant scope. An empty one means the caller
      // owns nothing we can match, so answer with no rows instead of widening
      // to every customer's jobs.
      if (apiKeyIds && apiKeyIds.length === 0) return [];
      const scope = apiKeyIds
        ? `&api_key_id=${postgrestInFilter(apiKeyIds)}`
        : "";
      const rows = await client.request<SupabasePublishJobRow[]>("publish_jobs", {
        method: "GET",
        query: `select=*&order=created_at.desc${scope}&limit=${safeLimit(limit)}`
      });

      return rows.map(fromJobRow);
    },

    async listPosts(
      limit = 50,
      apiKeyIds?: readonly string[],
      options: { excludePrivateValidations?: boolean } = {},
    ): Promise<PublishHistoryPost[]> {
      // Read the live publish_jobs log (source of truth) rather than the
      // published_posts mirror, which only captures jobs that flow through
      // markPublishSucceeded and so can lag behind real activity. Scope to the
      // caller's key record ids so the dashboard shows the signed-in user's
      // own posts.
      if (apiKeyIds && apiKeyIds.length === 0) return [];
      const scope = apiKeyIds
        ? `&api_key_id=${postgrestInFilter(apiKeyIds)}`
        : "";
      // SQL inequality alone drops NULLs. Retain unknown providers and absent
      // original requests while excluding only explicitly identified validations.
      const visibility = options.excludePrivateValidations
        ? "&and=(or(provider.is.null,provider.neq.dry-run),or(original_request->dryRun.is.null,original_request->dryRun.neq.true))"
        : "";
      const rows = await client.request<SupabasePublishJobRow[]>(
        "publish_jobs",
        {
          method: "GET",
          query: `select=*&order=created_at.desc${scope}${visibility}&limit=${safeLimit(limit)}`,
        },
      );

      return rows.map(jobRowToHistoryPost);
    },

    async deleteByAccountIds(
      accountIds,
      legacyPlatformAccountIds = [],
    ): Promise<number> {
      if (accountIds.length === 0) return 0;
      const ids = accountIds.map((id) => encodeURIComponent(id)).join(",");
      const legacyIds = legacyPlatformAccountIds
        .map((id) => encodeURIComponent(id))
        .join(",");
      const legacyFilter = legacyIds
        ? `,and(account_id.in.(${legacyIds}),platform.in.(facebook,instagram),original_request->>connectionId.is.null)`
        : "";
      const rows = await client.request<Array<{ id: string }>>("publish_jobs", {
        method: "DELETE",
        query:
          `or=(account_id.in.(${ids}),` +
          `original_request->>connectionId.in.(${ids})${legacyFilter})&select=id`,
        prefer: "return=representation",
      });
      // published_posts.job_id has ON DELETE CASCADE, so removing the source
      // jobs also removes the post-history mirror and all duplicate content.
      return rows.length;
    },
  };
}

function createSupabaseRestClient(options: SupabaseRuntimeStoreOptions) {
  const baseUrl = options.url.replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  async function request<T>(table: string, requestOptions: { method: "GET" | "POST" | "PATCH" | "DELETE"; query?: string; body?: unknown; prefer?: string; bounded?:boolean }): Promise<T> {
    const query = requestOptions.query ? `?${requestOptions.query}` : "";
    const response = await fetchImpl(`${baseUrl}/rest/v1/${table}${query}`, {
      method: requestOptions.method,
      ...(requestOptions.bounded?{redirect:"error" as const,signal:AbortSignal.timeout(10000)}:{}),
      headers: {
        apikey: options.serviceRoleKey,
        Authorization: `Bearer ${options.serviceRoleKey}`,
        "Content-Type": "application/json",
        ...(requestOptions.prefer ? { Prefer: requestOptions.prefer } : {})
      },
      body: requestOptions.body === undefined ? undefined : JSON.stringify(requestOptions.body)
    });

    if (!response.ok) {
      if(requestOptions.bounded){await response.body?.cancel().catch(()=>undefined);throw Error("video_command_storage_unavailable");}
      const errorText = await response.text().catch(() => "");
      const detail = errorText ? `: ${errorText}` : "";
      throw new Error(`Supabase ${requestOptions.method} ${table} failed: ${response.status}${detail}`);
    }

    if (requestOptions.bounded && response.status !== (requestOptions.method === "GET" ? 200 : 201)) {
      await response.body?.cancel().catch(()=>undefined);
      throw Error("video_command_storage_status_invalid");
    }
    if (response.status === 204) {
      return [] as T;
    }

    if(requestOptions.bounded){
      if(!response.body)throw Error("video_command_empty_response");const reader=response.body.getReader(),chunks:Uint8Array[]=[];let bytes=0;
      try{while(true){const next=await reader.read();if(next.done)break;bytes+=next.value.byteLength;if(bytes>4194304){await reader.cancel();throw Error("video_command_response_too_large");}chunks.push(next.value);}return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks))) as T;}finally{reader.releaseLock();}
    }
    return (await response.json()) as T;
  }

  return { request };
}

function toJobRow(job: PublishJob): SupabasePublishJobRow {
  return {
    id: job.id,
    account_id: job.accountId,
    platform: job.platform,
    text: job.text,
    media_urls: job.mediaUrls,
    scheduled_at: job.scheduledAt,
    status: job.status,
    provider: job.provider,
    provider_post_id: job.providerPostId,
    error_message: job.errorMessage,
    api_key_id: job.apiKeyId,
    publish_use_receipt: job.publishUseReceipt ?? null,
    created_at: job.createdAt,
    updated_at: job.updatedAt,
    original_request: job.originalRequest ?? null,
    retry_count: job.retryCount ?? 0,
    last_retried_at: job.lastRetriedAt ?? null
  };
}

function toPublishedPostInsertRow(job: SupabasePublishJobRow): SupabasePublishedPostInsertRow {
  return {
    job_id: job.id,
    account_id: job.account_id,
    platform: job.platform,
    text: job.text,
    media_urls: job.media_urls,
    scheduled_at: job.scheduled_at,
    status: job.status,
    provider: job.provider,
    provider_post_id: job.provider_post_id,
    error_message: job.error_message,
    created_at: job.created_at,
    updated_at: job.updated_at,
  };
}

function fromJobRow(row: SupabasePublishJobRow): PublishJob {
  return {
    id: row.id,
    ...(row.strict_publish ? { strictPublish: true, strictUsageState: row.strict_usage_state ?? "manual_review" } : {}),
    accountId: row.account_id,
    platform: row.platform,
    text: row.text,
    mediaUrls: row.media_urls ?? [],
    scheduledAt: row.scheduled_at,
    status: row.status,
    provider: row.provider,
    providerPostId: row.provider_post_id,
    errorMessage: row.error_message,
    apiKeyId: row.api_key_id ?? null,
    publishUseReceipt: row.publish_use_receipt ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    originalRequest: row.original_request ?? undefined,
    retryCount: row.retry_count ?? 0,
    lastRetriedAt: row.last_retried_at ?? null
  };
}

// Map a live publish_jobs row to the post-history shape. The job IS the post,
// so id and jobId are both the job id.
function jobRowToHistoryPost(row: SupabasePublishJobRow): PublishHistoryPost {
  return {
    id: row.id,
    jobId: row.id,
    accountId: row.account_id,
    platform: row.platform,
    text: row.text,
    mediaUrls: row.media_urls ?? [],
    scheduledAt: row.scheduled_at,
    status: row.status,
    provider: row.provider,
    providerPostId: row.provider_post_id,
    privateValidation: row.provider === "dry-run" || row.original_request?.dryRun === true,
    errorMessage: row.error_message,
    replayAvailable:
      !row.strict_publish && row.platform !== "pinterest" && Boolean(row.original_request),
    originalConnectionId: row.original_request?.connectionId ?? null,
    originalPageId:
      row.platform === "facebook" ? row.original_request?.pageId ?? null : null,
    retryCount: row.retry_count ?? 0,
    lastRetriedAt: row.last_retried_at ?? null,
    apiKeyId: row.api_key_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function ensureSingleJob(rows: SupabasePublishJobRow[], jobId: string): SupabasePublishJobRow {
  const [job] = rows;
  if (!job) {
    throw new Error(`Publish job not found: ${jobId}`);
  }
  return job;
}

/**
 * PostgREST `in.(...)` filter for an owner list. Each value is double-quoted
 * (with `"` and `\` escaped) so a comma, dot, or parenthesis inside an id can
 * never split or close the list, then URL-encoded so `&`, `#`, or `%` cannot
 * add query parameters. Callers must handle the empty list themselves.
 */
function postgrestInFilter(values: readonly string[]): string {
  const quoted = values.map((value) =>
    encodeURIComponent(`"${value.replace(/["\\]/g, (char) => `\\${char}`)}"`),
  );
  return `in.(${quoted.join(",")})`;
}

function safeLimit(limit: number): number {
  return Math.min(Math.max(Math.trunc(limit) || 50, 1), 200);
}
