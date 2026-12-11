import {isOrdinaryOwnedJob} from './ordinary-owned-store.js';
import type {MediaReceiptReconciler} from './media-receipt-reconciliation.js';
import { writeOperationalLog } from './operational-log.js';
import type { Analytics } from "./analytics.js";
import { classifyPublishError } from "./error-classifier.js";
import type { WebhookEmitter } from "./outbound-webhooks.js";
import type {
  PublishJob,
  PublishReconciliationOutcome,
  RuntimeStore,
} from "./runtime-store.js";
import type {
  ProviderPublishStatus,
  ProviderRegistry,
} from "../providers/types.js";

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_MAX_PENDING_MS = 24 * 60 * 60 * 1_000;

export type PublishReconciliationWorkerOptions = {
  mediaReceipts?: MediaReceiptReconciler;
  mediaCleanup?: {runOnce():Promise<void>};
  runtimeStore: RuntimeStore;
  providerRegistry: ProviderRegistry;
  emitWebhook?: WebhookEmitter;
  analytics?: Analytics;
  /** Poll interval in ms. Default 60_000 (1 minute). */
  intervalMs?: number;
  /** Max provider-accepted jobs inspected per tick. Default 25. */
  batchSize?: number;
  /**
   * How long a provider may report a non-terminal state before the job becomes
   * action_required. Default 24 hours.
   */
  maxPendingMs?: number;
  now?: () => Date;
};

export type PublishReconciliationTickResult = {
  examined: number;
  published: number;
  failed: number;
  actionRequired: number;
  pending: number;
  errors: number;
};

export async function runPublishReconciliationTick(
  options: PublishReconciliationWorkerOptions,
): Promise<PublishReconciliationTickResult> {
  const result: PublishReconciliationTickResult = {
    examined: 0,
    published: 0,
    failed: 0,
    actionRequired: 0,
    pending: 0,
    errors: 0,
  };
  // Independent durable media due scan also runs for Meta, which has no ordinary status resolver.
  if(options.mediaReceipts){try{const media=await options.mediaReceipts.tick(options.batchSize??25);result.examined+=media.examined;result.published+=media.published;result.pending+=media.pending;result.errors+=media.errors;}catch{result.errors++;}}
  if(options.mediaCleanup){try{await options.mediaCleanup.runOnce();}catch{result.errors++;}}
  if (
    !options.runtimeStore.listPendingProviderReceipts ||
    !options.runtimeStore.reconcilePublishOutcome
  ) {
    return result;
  }

  const providerIds = options.providerRegistry
    .list()
    .filter((descriptor) => {
      const provider = options.providerRegistry.get(descriptor.id);
      return typeof provider?.getPublishStatus === "function";
    })
    .map((descriptor) => descriptor.id);
  if (providerIds.length === 0) return result;

  const jobs = await options.runtimeStore.listPendingProviderReceipts(
    providerIds,
    options.batchSize ?? 25,
  );
  result.examined += jobs.length;
  const now = options.now?.() ?? new Date();
  const maxPendingMs = options.maxPendingMs ?? DEFAULT_MAX_PENDING_MS;

  for (const job of jobs) {
    // Never resolve an owned-media receipt with a mutable current connection, even while OFF.
    if(isOrdinaryOwnedJob(job)||job.originalRequest?.mediaAssetIds?.length){result.pending+=1;continue;}
    const provider = options.providerRegistry.get(job.provider);
    if (!provider?.getPublishStatus || !job.providerPostId) continue;
    const connectionId =
      job.originalRequest?.connectionId?.trim() || job.accountId;
    const stale = pendingAgeMs(job, now) >= maxPendingMs;

    try {
      const providerStatus = await provider.getPublishStatus({
        connectionId,
        providerPostId: job.providerPostId,
      });
      if (providerStatus.status === "processing" && !stale) {
        result.pending += 1;
        continue;
      }

      const outcome =
        providerStatus.status === "processing"
          ? staleProcessingOutcome(providerStatus, maxPendingMs)
          : providerStatus;
      const finalized = await finalizeOutcome(
        options,
        job,
        outcome,
      );
      if (!finalized) continue;
      incrementTerminalCount(result, finalized.status);
    } catch (error) {
      result.errors += 1;
      const message =
        error instanceof Error
          ? error.message
          : "Unexpected provider status error";
      const classified = classifyPublishError(message);
      if (classified.retryable && !stale) {
        writeOperationalLog('warn', 'publish_reconciliation_status_check_failed');
        continue;
      }
      const finalized = await finalizeOutcome(options, job, {
        status: "action_required",
        providerStatus: "STATUS_CHECK_FAILED",
        message:
          classified.severity === "human"
            ? classified.action
            : "The provider has not confirmed a terminal outcome. Check the native account before retrying.",
      });
      if (!finalized) continue;
      incrementTerminalCount(result, finalized.status);
    }
  }

  return result;
}

export function startPublishReconciliationWorker(
  options: PublishReconciliationWorkerOptions,
): () => void {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const result = await runPublishReconciliationTick(options);
      if (
        result.published > 0 ||
        result.failed > 0 ||
        result.actionRequired > 0 ||
        result.errors > 0
      ) {
        console.log(
          `[publish-reconciliation] examined=${result.examined} published=${result.published} failed=${result.failed} action_required=${result.actionRequired} pending=${result.pending} errors=${result.errors}`,
        );
      }
    } catch (error) {
      writeOperationalLog('error', 'publish_reconciliation_tick_error');
    } finally {
      running = false;
    }
  };

  const handle = setInterval(tick, intervalMs);
  void tick();
  return () => clearInterval(handle);
}

async function finalizeOutcome(
  options: PublishReconciliationWorkerOptions,
  job: PublishJob,
  status: Exclude<ProviderPublishStatus, { status: "processing" }>,
): Promise<PublishJob | undefined> {
  const outcome: PublishReconciliationOutcome = {
    status: status.status,
    ...(status.status === "published"
      ? {}
      : { errorMessage: status.message }),
  };
  const finalized = await options.runtimeStore.reconcilePublishOutcome?.(
    job.id,
    job.providerPostId!,
    outcome,
  );
  if (!finalized) return undefined;

  const event =
    finalized.status === "published"
      ? "publish.succeeded"
      : finalized.status === "failed"
        ? "publish.failed"
        : "publish.action_required";
  options.emitWebhook?.(finalized.apiKeyId ?? undefined, event, {
    jobId: finalized.id,
    platform: finalized.platform,
    accountId: finalized.accountId,
    provider: finalized.provider,
    providerPostId: finalized.providerPostId,
    status: finalized.status,
    providerStatus: status.providerStatus,
    ...(finalized.errorMessage ? { error: finalized.errorMessage } : {}),
    reconciled: true,
  });
  options.analytics?.record({
    eventType:
      finalized.status === "published"
        ? "publish_succeeded"
        : finalized.status === "failed"
          ? "publish_failed"
          : "publish_action_required",
    apiKeyId: finalized.apiKeyId ?? undefined,
    properties: {
      platform: finalized.platform,
      provider: finalized.provider,
      providerStatus: status.providerStatus,
      reconciled: true,
    },
  });
  return finalized;
}

function staleProcessingOutcome(
  status: Extract<ProviderPublishStatus, { status: "processing" }>,
  maxPendingMs: number,
): Exclude<ProviderPublishStatus, { status: "processing" }> {
  const hours = Math.max(1, Math.round(maxPendingMs / (60 * 60 * 1_000)));
  return {
    status: "action_required",
    providerStatus: status.providerStatus,
    message:
      `The provider still reports ${status.providerStatus} after ${hours} ` +
      "hours. Check the native account before retrying.",
  };
}

function pendingAgeMs(job: PublishJob, now: Date): number {
  const timestamp = Date.parse(job.updatedAt || job.createdAt);
  return Number.isFinite(timestamp)
    ? Math.max(0, now.getTime() - timestamp)
    : 0;
}

function incrementTerminalCount(
  result: PublishReconciliationTickResult,
  status: PublishJob["status"],
): void {
  if (status === "published") result.published += 1;
  if (status === "failed") result.failed += 1;
  if (status === "action_required") result.actionRequired += 1;
}
