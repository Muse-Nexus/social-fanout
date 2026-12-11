import express from "express";
import { runInNewContext } from "node:vm";
import request from "supertest";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import { createSupabaseRuntimeStore } from "../src/lib/supabase-runtime-store.js";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";
import { createApiKeyAuth } from "../src/middleware/auth.js";
import { createPostsRouter } from "../src/dashboard/routes/posts.js";

const exclude = { excludePrivateValidations: true };
async function fixture() {
  const keys = createMemoryApiKeyStore();
  const first = await keys.create("First", "owner");
  const second = await keys.create("Second", "owner");
  const foreign = await keys.create("Foreign", "other-owner");
  const store = createMemoryRuntimeStore();
  const real = await store.createPendingPublish({ accountId: "youtube", platform: "youtube", text: "Real post" }, { apiKeyId: first.id });
  await store.markPublishSucceeded(real.id, { ok: true, provider: "youtube", providerPostId: "real-receipt", status: "published" });
  const pending = await store.createPendingPublish({ accountId: "page", platform: "facebook", text: "Pending" }, { apiKeyId: second.id });
  for (let i = 0; i < 60; i++) {
    const job = await store.createPendingPublish({ accountId: "page", platform: "facebook", text: "Private validation", dryRun: true }, { apiKeyId: i % 2 ? first.id : second.id });
    if (i % 3) await store.markPublishSucceeded(job.id, { ok: true, provider: "dry-run", providerPostId: "dry-run-fixture", status: "queued" });
  }
  await store.createPendingPublish({ accountId: "foreign", platform: "facebook", text: "Foreign" }, { apiKeyId: foreign.id });
  const resolveUserId = async (token: string) => token === "session" ? "owner" : undefined;
  const app = express();
  app.use(createApiKeyAuth({ staticApiKeys: [], apiKeyStore: keys, resolveUserId }));
  app.use("/posts", createPostsRouter(store, { apiKeyStore: keys, resolveUserId }));
  return { app, store, first, second, foreign, real, pending };
}

describe("private validation history visibility", () => {
  it("filters before the latest-50 window in all/selected scopes, and leaves unfiltered/audit reads intact", async () => {
    const h = await fixture();
    const read = (query: Record<string, string>) => request(h.app).get("/posts").query(query).set("x-api-key", "id:" + h.first.id).set("authorization", "Bearer session");
    expect((await read({}).expect(200)).body.posts).toHaveLength(50);
    const all = await read({ excludePrivateValidations: "true" }).expect(200);
    expect(all.body.posts.map((p: any) => p.jobId)).toEqual([h.pending.id, h.real.id]);
    const selected = await read({ excludePrivateValidations: "true", scope: "selected", apiKeyId: h.foreign.id }).expect(200);
    expect(selected.body.posts.map((p: any) => p.jobId)).toEqual([h.real.id]);
    expect((await read({ excludePrivateValidations: "false" }).expect(200)).body.posts).toHaveLength(50);
    expect((await read({ excludePrivateValidations: "true", limit: "1" }).expect(200)).body.posts.map((p: any) => p.jobId)).toEqual([h.pending.id]);
    expect(await h.store.listJobs(200, [h.first.id, h.second.id])).toHaveLength(62);
    expect(await h.store.listPosts(200, [h.first.id, h.second.id])).toHaveLength(62);
    expect(await h.store.listPosts(50, [], exclude)).toEqual([]);
    await request(h.app).get("/posts?excludePrivateValidations=true").expect(401);
    await request(h.app).get("/posts?excludePrivateValidations=true&scope=selected").set("x-api-key", "id:" + h.foreign.id).set("authorization", "Bearer session").expect(401);
    await read({ excludePrivateValidations: "arbitrary" }).expect(400);
    await request(h.app).get("/posts?excludePrivateValidations=true&excludePrivateValidations=false").set("x-api-key", "id:" + h.first.id).set("authorization", "Bearer session").expect(400);
  });

  it("does not advertise any replay for failed original dry-run requests", async () => {
    const h = await fixture();
    const failed = await h.store.createPendingPublish({ accountId: "fixture", platform: "bluesky", text: "Private", dryRun: true }, { apiKeyId: h.first.id });
    await h.store.markPublishFailed(failed.id, new Error("503 Service unavailable"));
    const response = await request(h.app).get("/posts?limit=200").set("x-api-key", "id:" + h.first.id).set("authorization", "Bearer session").expect(200);
    const post = response.body.posts.find((value: any) => value.jobId === failed.id);
    expect(post).toMatchObject({ privateValidation: true, canReplay: false, canManualReplay: false });
  });

  it("puts NULL-safe visibility and tenant predicates in the durable query before limiting", async () => {
    const rows = [
      { id: "real", provider: "youtube", original_request: null },
      { id: "unknown", provider: null, original_request: null },
      { id: "pending", provider: "pending", original_request: {} },
      { id: "false", provider: "meta", original_request: { dryRun: false } },
      { id: "malformed", provider: "pending", original_request: { dryRun: "true" } },
      ...Array.from({ length: 60 }, (_, i) => ({ id: "validation" + i, provider: i % 2 ? "dry-run" : "pending", original_request: i % 2 ? null : { dryRun: true } })),
    ].map((row, i) => ({ ...row, account_id: "fixture", platform: "facebook", api_key_id: i % 2 ? "second" : "first", status: "queued", media_urls: null }));
    const fetchImpl = vi.fn<typeof fetch>(async input => {
      const q = new URL(String(input)).searchParams;
      let found = [...rows].reverse();
      if (q.has("and")) {
        expect(q.get("and")).toBe("(or(provider.is.null,provider.neq.dry-run),or(original_request->dryRun.is.null,original_request->dryRun.neq.true))");
        found = found.filter(row => row.provider !== "dry-run" && (row.original_request as any)?.dryRun !== true);
      }
      if (q.get("api_key_id") === 'in.("first")') found = found.filter(row => row.api_key_id === "first");
      return Response.json(found.slice(0, Number(q.get("limit"))));
    });
    const store = createSupabaseRuntimeStore({ url: "https://fixture.supabase.co", serviceRoleKey: "synthetic", fetchImpl });
    expect((await store.listPosts(50, ["first", "second"], exclude)).map(p => p.jobId)).toEqual(["malformed", "false", "pending", "unknown", "real"]);
    expect((await store.listPosts(50, ["first"], exclude)).map(p => p.jobId)).toEqual(["malformed", "pending", "real"]);
    expect(await store.listPosts(50)).toHaveLength(50);
    expect(new URL(String(fetchImpl.mock.calls.at(-1)![0])).searchParams.has("and")).toBe(false);
    fetchImpl.mockClear();
    expect(await store.listPosts(50, [], exclude)).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("reloads both visibility windows and ignores an earlier response after toggling", async () => {
    const html = readFileSync("src/dashboard/ui.html", "utf8");
    const source = html.slice(html.indexOf("      async function loadPosts()"), html.indexOf("      function refreshVisiblePostMetrics()"));
    const elements: Record<string, any> = {
      "posts-list": { innerHTML: "" }, "posts-count": { textContent: "" },
      "posts-history-scope": { value: "all" }, "posts-history-selected": {},
      "posts-include-validations": { checked: false },
    };
    const pending: Array<(value: any) => void> = [];
    const paths: string[] = [];
    const state: any = {
      postInventoryRequest: 0, selectedKeyRevision: 0, activeKey: "owned", clearPostPreviewWaits: vi.fn(),
      activeOwnedKeyId: () => "owned", document: { getElementById: (id: string) => elements[id] },
      keyAuthHeaders: () => ({}), renderUpcomingRail: vi.fn(), renderPostReviewFeed: vi.fn(),
      renderDestinationHealth: vi.fn(), renderPlanForecast: vi.fn(), refreshVisiblePostMetrics: vi.fn(),
      dashboardConnections: [], currentBilling: {}, postReviewState: { selectedDay: "" },
      readDashboardJson: (path: string) => {
        if (path.startsWith("/v1/")) return Promise.resolve({ response: { ok: true }, data: {} });
        paths.push(path); return new Promise(resolve => pending.push(resolve));
      },
    };
    runInNewContext(source, state);
    const earlier = state.loadPosts();
    elements["posts-include-validations"].checked = true;
    elements["posts-history-scope"].value = "selected";
    const latest = state.loadPosts();
    pending[1]({ response: { ok: true }, data: { posts: [{ jobId: "included" }] } });
    await latest;
    pending[0]({ response: { ok: true }, data: { posts: [{ jobId: "stale" }] } });
    await earlier;
    expect(state.postReviewState.posts[0].jobId).toBe("included");
    expect(paths).toEqual(["/dashboard/api/posts?limit=200&excludePrivateValidations=true", "/dashboard/api/posts?limit=200&excludePrivateValidations=false&scope=selected"]);
    elements["posts-include-validations"].checked = false;
    const hiddenAgain = state.loadPosts();
    pending[2]({ response: { ok: true }, data: { posts: [] } });
    await hiddenAgain;
    expect(paths[2]).toBe("/dashboard/api/posts?limit=200&excludePrivateValidations=true&scope=selected");
    expect(state.postReviewState.posts).toEqual([]);
    expect(elements["posts-count"].textContent).toBe("0 posts");
  });

  it("defaults the UI to hidden validations, reloads on toggle, and retains stale-load fences", () => {
    const html = readFileSync("src/dashboard/ui.html", "utf8");
    expect(html).toContain('<input id="posts-include-validations" type="checkbox" style="width: auto; flex: 0 0 auto" onchange="loadPosts()" />');
    expect(html).toContain("Include private validations");
    expect(html).toContain('(includeValidations ? "false" : "true")');
    expect(html).toContain('(historyScope === "selected" ? "&scope=selected" : "")');
    expect(html).toContain("requestId !== postInventoryRequest");
  });
});
