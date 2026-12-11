import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import { createApiKeyAuth } from "../src/middleware/auth.js";
import { createPostsRouter } from "../src/dashboard/routes/posts.js";

async function fixture() {
  const keys = createMemoryApiKeyStore();
  const first = await keys.create("First owned key", "owner");
  const selected = await keys.create("Selected owned key", "owner");
  const foreign = await keys.create("Foreign key", "another-owner");
  const store = createMemoryRuntimeStore();
  const original = await store.createPendingPublish({ accountId: "original-connection", platform: "facebook", pageId: "page_original", text: "Original approved launch", mediaUrls: [], scheduledAt: null }, { apiKeyId: selected.id });
  await store.markPublishFailed(original.id, new Error("Meta Facebook publish failed (400)"));
  await store.createPendingPublish({ accountId: "original-connection", platform: "facebook", text: "Newer selected-key post" }, { apiKeyId: selected.id });
  for (let index = 0; index < 206; index += 1) {
    await store.createPendingPublish({ accountId: "other-connection", platform: "facebook", text: `Other owned-key post ${index}` }, { apiKeyId: first.id });
  }
  await store.createPendingPublish({ accountId: "foreign-connection", platform: "facebook", text: "Foreign post" }, { apiKeyId: foreign.id });
  const resolveUserId = async (token: string) => token === "owner-session" ? "owner" : undefined;
  const app = express();
  app.use(createApiKeyAuth({ staticApiKeys: ["static-fixture-key"], apiKeyStore: keys, resolveUserId }));
  app.use("/dashboard/api/posts", createPostsRouter(store, { apiKeyStore: keys, resolveUserId }));
  const listPosts = vi.spyOn(store, "listPosts");
  return { app, store, listPosts, first, selected, foreign, original };
}

describe("selected publishing-key history", () => {
  it("finds an exact retained receipt beyond the combined latest 50 using only the authenticated selected key", async () => {
    const h = await fixture();
    const all = await request(h.app).get("/dashboard/api/posts").set("x-api-key", "id:" + h.selected.id).set("authorization", "Bearer owner-session").expect(200);
    expect(all.body.posts).toHaveLength(50);
    expect(all.body.posts.some((post: { jobId: string }) => post.jobId === h.original.id)).toBe(false);
    expect(all.body.posts.every((post: { apiKeyId: string }) => post.apiKeyId !== h.foreign.id)).toBe(true);
    const selected = await request(h.app).get("/dashboard/api/posts").query({ scope: "selected", apiKeyId: h.foreign.id, keyId: h.first.id }).set("x-api-key", "id:" + h.selected.id).set("authorization", "Bearer owner-session").expect(200);
    expect(h.listPosts).toHaveBeenLastCalledWith(50, [h.selected.id]);
    expect(selected.body.posts).toHaveLength(2);
    expect(selected.body.posts[1]).toMatchObject({ jobId: h.original.id, text: "Original approved launch", originalPageId: "page_original", canManualReplay: true });
    expect(selected.body.posts.every((post: { apiKeyId: string }) => post.apiKeyId === h.selected.id)).toBe(true);
  });

  it("keeps default/all history combined and narrows a newly selected owned key", async () => {
    const h = await fixture();
    const read = (scope?: string) => request(h.app).get("/dashboard/api/posts").query(scope ? { scope } : {}).set("x-api-key", "id:" + h.first.id).set("authorization", "Bearer owner-session");
    const defaultResult = await read().expect(200);
    const all = await read("all").expect(200);
    expect(all.body).toEqual(defaultResult.body);
    expect(h.listPosts).toHaveBeenLastCalledWith(50, expect.arrayContaining([h.first.id, h.selected.id]));
    const selected = await read("selected").expect(200);
    expect(h.listPosts).toHaveBeenLastCalledWith(50, [h.first.id]);
    expect(selected.body.posts.every((post: { apiKeyId: string }) => post.apiKeyId === h.first.id)).toBe(true);
  });

  it("rejects foreign key selection through normal authentication before reading history", async () => {
    const h = await fixture();
    await request(h.app).get("/dashboard/api/posts?scope=selected").set("x-api-key", "id:" + h.foreign.id).set("authorization", "Bearer owner-session").expect(401);
    expect(h.listPosts).not.toHaveBeenCalled();
  });

  it("preserves static default history but fails closed for selected scope", async () => {
    const h = await fixture();
    await request(h.app).get("/dashboard/api/posts?limit=200").set("x-api-key", "static-fixture-key").expect(200);
    expect(h.listPosts).toHaveBeenLastCalledWith(200, undefined);
    h.listPosts.mockClear();
    const selected = await request(h.app).get("/dashboard/api/posts?scope=selected").set("x-api-key", "static-fixture-key").expect(403);
    expect(selected.body.error.code).toBe("durable_api_key_required");
    expect(h.listPosts).not.toHaveBeenCalled();
    await request(h.app).get("/dashboard/api/posts?scope=selected").expect(401);
  });

  it.each(["arbitrary-key", "selected&scope=all"])("rejects invalid or ambiguous scope %s before reading history", async (scope) => {
    const h = await fixture();
    const response = await request(h.app).get("/dashboard/api/posts?scope=" + scope).set("x-api-key", h.selected.key).expect(400);
    expect(response.body.error.code).toBe("invalid_history_scope");
    expect(h.listPosts).not.toHaveBeenCalled();
  });
});
