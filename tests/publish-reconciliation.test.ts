import { describe, expect, it, vi } from "vitest";
import {
  runPublishReconciliationTick,
  type PublishReconciliationWorkerOptions,
} from "../src/lib/publish-reconciliation.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import { createProviderRegistry } from "../src/providers/registry.js";
import type {
  Provider,
  ProviderPublishStatus,
} from "../src/providers/types.js";

function providerWithStatus(
  getPublishStatus: () => Promise<ProviderPublishStatus>,
): Provider {
  return {
    descriptor: {
      id: "tiktok",
      name: "TikTok",
      kind: "native",
      configured: true,
      capabilities: {
        platforms: ["tiktok"],
        supportsPublishText: false,
        supportsMedia: true,
        supportsSchedule: true,
      },
    },
    async listAccounts() {
      return [];
    },
    async publishPost() {
      return {
        ok: true,
        provider: "tiktok",
        providerPostId: "publish-1",
        status: "queued",
      };
    },
    getPublishStatus,
  };
}

async function queuedTikTokJob() {
  const runtimeStore = createMemoryRuntimeStore();
  const job = await runtimeStore.createPendingPublish(
    {
      accountId: "conn-1",
      connectionId: "conn-1",
      platform: "tiktok",
      text: "Async post",
      mediaUrls: ["https://example.com/video.mp4"],
    },
    { apiKeyId: "key-1" },
  );
  await runtimeStore.markPublishSucceeded(job.id, {
    ok: true,
    provider: "tiktok",
    providerPostId: "publish-1",
    status: "queued",
  });
  return { runtimeStore, job: (await runtimeStore.getJob?.(job.id))! };
}

function workerOptions(
  runtimeStore: Awaited<ReturnType<typeof queuedTikTokJob>>["runtimeStore"],
  status: () => Promise<ProviderPublishStatus>,
  overrides: Partial<PublishReconciliationWorkerOptions> = {},
): PublishReconciliationWorkerOptions {
  return {
    runtimeStore,
    providerRegistry: createProviderRegistry({
      providers: [providerWithStatus(status)],
    }),
    ...overrides,
  };
}

describe("publish reconciliation", () => {
  it("turns a provider-complete queued receipt into one durable success", async () => {
    const { runtimeStore, job } = await queuedTikTokJob();
    const emitted: string[] = [];
    const options = workerOptions(
      runtimeStore,
      async () => ({
        status: "published",
        providerStatus: "PUBLISH_COMPLETE",
      }),
      {
        emitWebhook: (_apiKeyId, event) => emitted.push(event),
      },
    );

    const [first, second] = await Promise.all([
      runPublishReconciliationTick(options),
      runPublishReconciliationTick(options),
    ]);

    expect(first.published + second.published).toBe(1);
    expect(await runtimeStore.getJob?.(job.id)).toMatchObject({
      status: "published",
      providerPostId: "publish-1",
      errorMessage: null,
    });
    expect(emitted).toEqual(["publish.succeeded"]);
  });

  it("persists definitive provider failure without discarding the receipt", async () => {
    const { runtimeStore, job } = await queuedTikTokJob();
    const result = await runPublishReconciliationTick(
      workerOptions(runtimeStore, async () => ({
        status: "failed",
        providerStatus: "FAILED",
        message: "Provider rejected the uploaded media.",
      })),
    );

    expect(result.failed).toBe(1);
    expect(await runtimeStore.getJob?.(job.id)).toMatchObject({
      status: "failed",
      providerPostId: "publish-1",
      errorMessage: "Provider rejected the uploaded media.",
    });
  });

  it("turns inbox delivery into an explicit action-required outcome", async () => {
    const { runtimeStore, job } = await queuedTikTokJob();
    const emitted: string[] = [];
    const result = await runPublishReconciliationTick(
      workerOptions(
        runtimeStore,
        async () => ({
          status: "action_required",
          providerStatus: "SEND_TO_USER_INBOX",
          message: "Open TikTok Inbox/Activity to finish the draft.",
        }),
        {
          emitWebhook: (_apiKeyId, event) => emitted.push(event),
        },
      ),
    );

    expect(result.actionRequired).toBe(1);
    expect(await runtimeStore.getJob?.(job.id)).toMatchObject({
      status: "action_required",
      errorMessage: "Open TikTok Inbox/Activity to finish the draft.",
    });
    expect(emitted).toEqual(["publish.action_required"]);
  });

  it("keeps a fresh processing receipt queued", async () => {
    const { runtimeStore, job } = await queuedTikTokJob();
    const result = await runPublishReconciliationTick(
      workerOptions(runtimeStore, async () => ({
        status: "processing",
        providerStatus: "PROCESSING_UPLOAD",
      })),
    );

    expect(result.pending).toBe(1);
    expect(await runtimeStore.getJob?.(job.id)).toMatchObject({
      status: "queued",
    });
  });

  it("escalates a stale non-terminal receipt without retrying the publish", async () => {
    const { runtimeStore, job } = await queuedTikTokJob();
    const getPublishStatus = vi.fn(async () => ({
      status: "processing" as const,
      providerStatus: "PROCESSING_DOWNLOAD",
    }));
    const result = await runPublishReconciliationTick(
      workerOptions(runtimeStore, getPublishStatus, {
        maxPendingMs: 60 * 60 * 1_000,
        now: () =>
          new Date(Date.parse(job.updatedAt) + 2 * 60 * 60 * 1_000),
      }),
    );

    expect(result.actionRequired).toBe(1);
    expect(getPublishStatus).toHaveBeenCalledTimes(1);
    expect(await runtimeStore.getJob?.(job.id)).toMatchObject({
      status: "action_required",
      providerPostId: "publish-1",
      errorMessage: expect.stringContaining("PROCESSING_DOWNLOAD"),
    });
  });

  it("leaves transient status-check errors queued for a later tick", async () => {
    const { runtimeStore, job } = await queuedTikTokJob();
    const result = await runPublishReconciliationTick(
      workerOptions(runtimeStore, async () => {
        throw new Error("network timeout");
      }),
    );

    expect(result.errors).toBe(1);
    expect(result.actionRequired).toBe(0);
    expect(await runtimeStore.getJob?.(job.id)).toMatchObject({
      status: "queued",
    });
  });

  it("routes missing credentials to action required", async () => {
    const { runtimeStore, job } = await queuedTikTokJob();
    const result = await runPublishReconciliationTick(
      workerOptions(runtimeStore, async () => {
        throw new Error("TikTok access token missing");
      }),
    );

    expect(result.actionRequired).toBe(1);
    expect(await runtimeStore.getJob?.(job.id)).toMatchObject({
      status: "action_required",
      errorMessage: expect.stringContaining("Reconnect"),
    });
  });
});
