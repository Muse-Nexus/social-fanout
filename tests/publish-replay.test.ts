import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createMemoryApiKeyStore, fingerprintApiKey } from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import type {
  PublishRequest,
  SocialPublisherAdapter,
} from "../src/adapters/types.js";

// Adapter whose publishPost always succeeds — the replay re-runs through it.
function successAdapter(): SocialPublisherAdapter {
  return {
    async listAccounts() {
      return [];
    },
    async publishPost(req) {
      return {
        ok: true,
        provider: "mock",
        providerPostId: "post_" + req.accountId,
        status: "published",
      };
    },
  };
}

function setup() {
  const store = createMemoryRuntimeStore();
  const app = createApp({
    apiKeys: ["test-key"],
    adapter: successAdapter(),
    runtimeStore: store,
  });
  return { store, app };
}

// A plan that can publish, for tests whose subject is not plan limits.
const BUILDER = { plan: "builder", status: "active", source: "stripe" } as const;

const REQ: PublishRequest = {
  accountId: "acct_1",
  platform: "twitter",
  text: "hello",
  mediaUrls: [],
  scheduledAt: null,
};

describe("POST /v1/publish/replay/:jobId", () => {
  it("can return provider publication while its durable success write failed, requiring receipt reconciliation", async () => {
    const keys = createMemoryApiKeyStore();
    const owner = await keys.create("Persistence fixture", undefined, { billing: BUILDER });
    const store = createMemoryRuntimeStore();
    const job = await store.createPendingPublish({ ...REQ, platform: "facebook", pageId: "page_original" }, { apiKeyId: owner.id });
    await store.markPublishFailed(job.id, new Error("Meta Facebook publish failed (400)"));
    vi.spyOn(store, "markPublishSucceeded").mockRejectedValue(new Error("Synthetic receipt persistence failure"));
    const adapter = successAdapter();
    const dispatch = vi.spyOn(adapter, "publishPost");
    const app = createApp({ apiKeys: [], apiKeyStore: keys, runtimeStore: store, adapter });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await request(app).post(`/v1/publish/replay/${job.id}`).set("x-api-key", owner.key).expect(202);
      expect(response.body).toMatchObject({ status: "published", providerPostId: "post_acct_1", jobId: job.id });
      const receipt = await request(app).get(`/v1/jobs/${job.id}`).set("x-api-key", owner.key).expect(200);
      expect(receipt.body.job).toMatchObject({ id: job.id, status: "failed", providerPostId: null });
      expect(dispatch).toHaveBeenCalledOnce();
    } finally {
      errorLog.mockRestore();
    }
  });

  it("returns the plan link when a Free key outside its trial replays a job", async () => {
    const keys = createMemoryApiKeyStore();
    const owner = await keys.create("Free fixture");
    const store = createMemoryRuntimeStore();
    const job = await store.createPendingPublish({ ...REQ, platform: "facebook", pageId: "page_original" }, { apiKeyId: owner.id });
    await store.markPublishFailed(job.id, new Error("Synthetic provider failure"));
    const adapter = successAdapter();
    const dispatch = vi.spyOn(adapter, "publishPost");
    const app = createApp({ apiKeys: [], apiKeyStore: keys, runtimeStore: store, adapter });

    const response = await request(app).post(`/v1/publish/replay/${job.id}`).set("x-api-key", owner.key).expect(402);

    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: "plan_limit_exceeded",
        message: "Publishing needs a plan. Choose Builder or Pro to start publishing.",
      },
      upgrade_url: "https://socialfanout.com/signup?plan=builder&ref=g1-402",
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("replays a repaired owned Facebook job with its original Page and text, regardless of the current default", async () => {
    const keys = createMemoryApiKeyStore();
    const owner = await keys.create("Owner fixture", undefined, { billing: BUILDER });
    const other = await keys.create("Other fixture");
    const connections = createMemoryConnectionsStore();
    const connection = await connections.create({
      apiKeyId: fingerprintApiKey(owner.key), provider: "meta", handle: "Fixture Pages",
      credentials: { defaultPageId: "page_another", pages: [{ id: "page_original" }, { id: "page_another" }] },
    });
    const store = createMemoryRuntimeStore();
    const original: PublishRequest = {
      ...REQ, accountId: connection.id, connectionId: connection.id,
      platform: "facebook", provider: "meta", pageId: "page_original",
      text: "Approved text\nhttps://example.com/offer",
    };
    const job = await store.createPendingPublish(original, { apiKeyId: owner.id });
    await store.markPublishFailed(job.id, new Error("Meta Facebook publish failed (400)"));
    const adapter = successAdapter();
    const dispatch = vi.spyOn(adapter, "publishPost");
    const app = createApp({ apiKeys: [], apiKeyStore: keys, runtimeStore: store, connectionsStore: connections, adapter });

    await request(app).post(`/v1/publish/replay/${job.id}`).set("x-api-key", other.key).expect(404);
    expect(dispatch).not.toHaveBeenCalled();
    const response = await request(app).post(`/v1/publish/replay/${job.id}`).set("x-api-key", owner.key).expect(202);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ ...original, dryRun: false });
    expect(response.body).toMatchObject({ jobId: job.id, replay: true, status: "published", retryCount: 1 });
    expect((await store.getJob!(job.id))?.originalRequest).toEqual(original);
    await request(app).post(`/v1/publish/replay/${job.id}`).set("x-api-key", owner.key).expect(409);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("returns 404 for an unknown job", async () => {
    const { app } = setup();
    const res = await request(app)
      .post("/v1/publish/replay/does-not-exist")
      .set("x-api-key", "test-key")
      .expect(404);
    expect(res.body.error.code).toBe("job_not_found");
  });

  it("returns 409 when the job is not failed", async () => {
    const { store, app } = setup();
    const job = await store.createPendingPublish(REQ, { apiKeyId: null });
    const res = await request(app)
      .post(`/v1/publish/replay/${job.id}`)
      .set("x-api-key", "test-key")
      .expect(409);
    expect(res.body.error.code).toBe("not_failed");
  });

  it("replays a failed job and increments retryCount", async () => {
    const { store, app } = setup();
    const job = await store.createPendingPublish(REQ, { apiKeyId: null });
    await store.markPublishFailed(
      job.id,
      new Error("Twitter tweet post failed: 401 (Unauthorized)"),
    );

    const res = await request(app)
      .post(`/v1/publish/replay/${job.id}`)
      .set("x-api-key", "test-key")
      .expect(202);

    expect(res.body.jobId).toBe(job.id);
    expect(res.body.replay).toBe(true);
    expect(res.body.retryCount).toBe(1);

    const after = await store.getJob!(job.id);
    expect(after?.retryCount).toBe(1);
    expect(after?.status).toBe("published");
    expect(after?.lastRetriedAt).toBeTruthy();
  });

  it("requires a new explicit Board selection instead of replaying Pinterest", async () => {
    const { store, app } = setup();
    const job = await store.createPendingPublish(
      {
        accountId: "conn-pinterest",
        connectionId: "conn-pinterest",
        platform: "pinterest",
        pageId: "123456789",
        text: "Pinterest retry",
        mediaUrls: ["https://example.com/pin.jpg"],
        scheduledAt: null,
      },
      { apiKeyId: null },
    );
    await store.markPublishFailed(job.id, new Error("provider failure"));

    const response = await request(app)
      .post(`/v1/publish/replay/${job.id}`)
      .set("x-api-key", "test-key")
      .expect(409);

    expect(response.body.error.code).toBe("pinterest_replay_not_supported");
  });

  it("does not replay a job owned by a different key", async () => {
    const { store, app } = setup();
    const job = await store.createPendingPublish(REQ, { apiKeyId: "someone_else" });
    await store.markPublishFailed(job.id, new Error("boom"));
    await request(app)
      .post(`/v1/publish/replay/${job.id}`)
      .set("x-api-key", "test-key")
      .expect(404);
  });
});
