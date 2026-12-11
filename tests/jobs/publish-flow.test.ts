import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import type { PublishRequest, SocialPublisherAdapter } from "../../src/adapters/types.js";

function createRecordingAdapter(options?: {
  failPublish?: boolean;
  failureMessage?: string;
}) {
  const publishedRequests: PublishRequest[] = [];

  const adapter: SocialPublisherAdapter = {
    async listAccounts() {
      return [
        {
          id: "acct_test",
          platform: "instagram",
          displayName: "Test Instagram",
          status: "connected"
        }
      ];
    },

    async publishPost(requestBody) {
      publishedRequests.push(requestBody);

      if (options?.failPublish) {
        throw new Error(options.failureMessage ?? "Provider queue failed");
      }

      return {
        ok: true,
        provider: "mock",
        providerPostId: `queued_${requestBody.platform}_${requestBody.accountId}`,
        status: "queued"
      };
    }
  };

  return { adapter, publishedRequests };
}

describe("publish flow", () => {
  it("passes a valid publish request to the provider and returns the queued job id", async () => {
    const { adapter, publishedRequests } = createRecordingAdapter();
    const app = createApp({ apiKeys: ["test-key"], adapter });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "Launch post copy",
        mediaUrls: ["https://example.com/launch.jpg"],
        scheduledAt: "2026-05-04T18:00:00.000Z"
      })
      .expect(202);

    expect(response.body).toMatchObject({
      ok: true,
      provider: "mock",
      providerPostId: "queued_instagram_acct_test",
      status: "queued"
    });
    expect(response.body.jobId).toEqual(expect.stringMatching(/^job_/));
    expect(publishedRequests).toEqual([
      {
        accountId: "acct_test",
        platform: "instagram",
        text: "Launch post copy",
        mediaUrls: ["https://example.com/launch.jpg"],
        scheduledAt: "2026-05-04T18:00:00.000Z"
      }
    ]);
  });

  it("normalizes omitted scheduledAt to null before handing off to the provider", async () => {
    const { adapter, publishedRequests } = createRecordingAdapter();
    const app = createApp({ apiKeys: ["test-key"], adapter });

    await request(app)
      .post("/v1/publish")
      .set("authorization", "Bearer test-key")
      .send({
        accountId: "acct_test",
        platform: "linkedin",
        text: "Ship the smallest useful version.",
        mediaUrls: []
      })
      .expect(202);

    expect(publishedRequests[0]).toEqual({
      accountId: "acct_test",
      platform: "linkedin",
      text: "Ship the smallest useful version.",
      mediaUrls: [],
      scheduledAt: null
    });
  });

  it("returns a stable error envelope when provider queueing fails", async () => {
    const { adapter } = createRecordingAdapter({ failPublish: true });
    const app = createApp({ apiKeys: ["test-key"], adapter });

    const response = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "This should fail at provider queue time.",
        mediaUrls: []
      })
      .expect(500);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "internal_error",
        message: "Provider queue failed"
      }
    });
  });

  it("creates dashboard job and post history entries after publish", async () => {
    const { adapter } = createRecordingAdapter();
    const app = createApp({ apiKeys: ["test-key"], adapter });

    const publishResponse = await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "Runtime history post",
        mediaUrls: ["https://example.com/history.jpg"],
        scheduledAt: null
      })
      .expect(202);

    const jobsResponse = await request(app).get("/dashboard/api/jobs").set("x-api-key", "test-key").expect(200);
    expect(jobsResponse.body.jobs).toHaveLength(1);
    expect(jobsResponse.body.jobs[0]).toMatchObject({
      id: publishResponse.body.jobId,
      accountId: "acct_test",
      platform: "instagram",
      text: "Runtime history post",
      status: "queued",
      provider: "mock",
      providerPostId: "queued_instagram_acct_test",
      errorMessage: null
    });

    const postsResponse = await request(app).get("/dashboard/api/posts").set("x-api-key", "test-key").expect(200);
    expect(postsResponse.body.posts).toHaveLength(1);
    expect(postsResponse.body.posts[0]).toMatchObject({
      jobId: publishResponse.body.jobId,
      accountId: "acct_test",
      platform: "instagram",
      text: "Runtime history post",
      status: "queued",
      providerPostId: "queued_instagram_acct_test"
    });
  });

  it("records failed publish jobs for dashboard troubleshooting", async () => {
    const { adapter } = createRecordingAdapter({ failPublish: true });
    const app = createApp({ apiKeys: ["test-key"], adapter });

    await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "Failed runtime history post",
        mediaUrls: []
      })
      .expect(500);

    const jobsResponse = await request(app).get("/dashboard/api/jobs").set("x-api-key", "test-key").expect(200);
    expect(jobsResponse.body.jobs).toHaveLength(1);
    expect(jobsResponse.body.jobs[0]).toMatchObject({
      accountId: "acct_test",
      platform: "instagram",
      text: "Failed runtime history post",
      status: "failed",
      providerPostId: null,
      errorMessage: "Provider queue failed"
    });

    const postsResponse = await request(app)
      .get("/dashboard/api/posts")
      .set("x-api-key", "test-key")
      .expect(200);
    expect(postsResponse.body.posts[0]).toMatchObject({
      errorSeverity: "human",
      retryable: false,
      canReplay: false,
      replayAvailable: true,
      retryCount: 0,
      lastRetriedAt: null,
    });
  });

  it("marks only recoverable retained failures as safe dashboard replays", async () => {
    const { adapter } = createRecordingAdapter({
      failPublish: true,
      failureMessage: "Provider network timed out",
    });
    const app = createApp({ apiKeys: ["test-key"], adapter });

    await request(app)
      .post("/v1/publish")
      .set("x-api-key", "test-key")
      .send({
        accountId: "acct_test",
        platform: "instagram",
        text: "Recoverable runtime history post",
        mediaUrls: [],
      })
      .expect(500);

    const postsResponse = await request(app)
      .get("/dashboard/api/posts")
      .set("x-api-key", "test-key")
      .expect(200);
    expect(postsResponse.body.posts[0]).toMatchObject({
      errorSeverity: "recoverable",
      errorAction: "Transient failure — retry shortly.",
      retryable: true,
      canReplay: true,
      replayAvailable: true,
    });
  });
});
