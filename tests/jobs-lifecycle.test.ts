import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { SocialPublisherAdapter } from "../src/adapters/types.js";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";

const adapter: SocialPublisherAdapter = {
  async listAccounts() {
    return [];
  },
  async publishPost() {
    throw new Error("The lifecycle tests do not cross the provider boundary.");
  },
};

async function setup() {
  const apiKeyStore = createMemoryApiKeyStore();
  const runtimeStore = createMemoryRuntimeStore();
  const owner = await apiKeyStore.create("owner");
  const other = await apiKeyStore.create("other");
  const app = createApp({
    apiKeys: ["legacy-static-key"],
    apiKeyStore,
    runtimeStore,
    adapter,
  });
  const job = await runtimeStore.createPendingPublish(
    {
      accountId: "conn_x",
      connectionId: "conn_x",
      platform: "twitter",
      provider: "twitter",
      text: "Future scheduled post",
      mediaUrls: [],
      scheduledAt: "2030-01-02T03:04:00.000Z",
    },
    { apiKeyId: owner.id },
  );
  await runtimeStore.markPublishScheduled!(job.id);
  return { apiKeyStore, runtimeStore, owner, other, app, job };
}

describe("publish job lifecycle API", () => {
  it("returns a durable key-scoped job receipt", async () => {
    const { app, owner, job } = await setup();

    const response = await request(app)
      .get(`/v1/jobs/${job.id}`)
      .set("x-api-key", owner.key)
      .expect(200);

    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toEqual({
      ok: true,
      job: expect.objectContaining({
        id: job.id,
        accountId: "conn_x",
        platform: "twitter",
        status: "scheduled",
        provider: "twitter",
        providerPostId: null,
        scheduledAt: "2030-01-02T03:04:00.000Z",
      }),
    });
    expect(response.body.job).not.toHaveProperty("apiKeyId");
    expect(response.body.job).not.toHaveProperty("originalRequest");
  });

  it("does not reveal a job to another stored key", async () => {
    const { app, other, job } = await setup();
    const response = await request(app)
      .get(`/v1/jobs/${job.id}`)
      .set("x-api-key", other.key)
      .expect(404);

    expect(response.body.error.code).toBe("job_not_found");
  });

  it("fails closed for legacy static keys without a durable owner id", async () => {
    const { app, job } = await setup();
    const response = await request(app)
      .get(`/v1/jobs/${job.id}`)
      .set("x-api-key", "legacy-static-key")
      .expect(403);

    expect(response.body.error.code).toBe("durable_api_key_required");
  });

  it("atomically cancels a scheduled job and keeps the audit receipt", async () => {
    const { app, runtimeStore, owner, job } = await setup();
    const response = await request(app)
      .delete(`/v1/jobs/${job.id}`)
      .set("x-api-key", owner.key)
      .expect(200);

    expect(response.body.job).toMatchObject({
      id: job.id,
      status: "canceled",
      errorMessage: "Canceled before dispatch.",
      providerPostId: null,
    });
    expect(await runtimeStore.listDueScheduled!(10, new Date("2031-01-01"))).toEqual(
      [],
    );
    expect(await runtimeStore.claimScheduledPublish!(job.id, new Date("2031-01-01"))).toBeUndefined();

    const retained = await runtimeStore.getJobForApiKey!(job.id, owner.id);
    expect(retained).toMatchObject({
      status: "canceled",
      errorMessage: "Canceled before dispatch.",
    });
  });

  it("refuses to cancel a job after the worker has claimed it", async () => {
    const { app, runtimeStore, owner, job } = await setup();
    await runtimeStore.claimScheduledPublish!(
      job.id,
      new Date("2031-01-01T00:00:00.000Z"),
    );

    const response = await request(app)
      .delete(`/v1/jobs/${job.id}`)
      .set("x-api-key", owner.key)
      .expect(409);

    expect(response.body.error.code).toBe("job_not_cancelable");
    expect(response.body.job.status).toBe("queued");
  });
});
