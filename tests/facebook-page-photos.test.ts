import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createMemoryApiKeyStore, fingerprintApiKey } from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { PublishOutcomeUnknown } from "../src/lib/publish-outcome-unknown.js";
import { publishWithRetry } from "../src/lib/publish-retry.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import { runScheduledPublishTick } from "../src/lib/scheduled-publish.js";
import { createMetaPublishAdapter } from "../src/providers/meta-live.js";
import { createMetaProvider } from "../src/providers/meta.js";
import { createProviderRegistry } from "../src/providers/registry.js";
import { createTestAdapter } from "./helpers.js";

const page = { id: "123", name: "Synthetic Page", accessToken: "synthetic-page-token" };
const draft = {
  pageId: page.id,
  pageAccessToken: page.accessToken,
  text: "Synthetic Page photo post",
  imageUrls: ["https://cdn.example.test/a.jpg", "https://cdn.example.test/b.jpg", "https://cdn.example.test/c.jpg"],
};

const photoReceipt = (input: RequestInit | undefined): Response => {
  const mediaUrl = new URL((input?.body as URLSearchParams).get("url")!);
  const ids = { "/a.jpg": "101", "/b.jpg": "102", "/c.jpg": "103" };
  return Response.json({ id: ids[mediaUrl.pathname as keyof typeof ids] });
};

function photoTransport(finalReceipt: () => Response = () => Response.json({ id: "123_456" })) {
  return vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith("/photos")) return photoReceipt(init);
    return finalReceipt();
  });
}

async function setup(fetchImpl: typeof fetch) {
  const runtimeStore = createMemoryRuntimeStore();
  const apiKeyStore = createMemoryApiKeyStore();
  const key = await apiKeyStore.create("Photo fixture", undefined, { billing: { plan: "pro", status: "active", source: "stripe" } });
  const connectionsStore = createMemoryConnectionsStore();
  const credentials = {
    userAccessToken: "synthetic-user",
    defaultPageId: "999",
    pages: [{ id: "999", name: "Default", accessToken: "other-token" }, page],
  };
  const connection = await connectionsStore.create({ apiKeyId: fingerprintApiKey(key.key), provider: "meta", handle: "Fixture", credentials });
  const provider = createMetaProvider({
    appId: "test",
    appSecret: "test",
    redirectUri: "https://example.test/callback",
    resolveCredentials: async () => credentials,
    publishAdapter: createMetaPublishAdapter({ fetchImpl, graphApiVersion: "v22.0" }),
  });
  const providerRegistry = createProviderRegistry({ providers: [provider] });
  const options = { apiKeyStore, connectionsStore, runtimeStore, providerRegistry, adapter: createTestAdapter() };
  return {
    options,
    key,
    provider,
    credentials,
    app: createApp({ apiKeys: [], ...options }),
    body: { platform: "facebook" as const, provider: "meta", accountId: connection.id, connectionId: connection.id, pageId: page.id, text: draft.text, mediaUrls: draft.imageUrls },
  };
}

describe("ordinary Facebook Page photo sets", () => {
  it("uploads unpublished children and posts ordered attachments on the explicitly selected Page", async () => {
    const transport = photoTransport();
    const { app, key, body, options } = await setup(transport);
    const result = await request(app).post("/v1/publish").set("x-api-key", key.key).send(body).expect(202);
    expect(result.body).toMatchObject({ ok: true, status: "published", providerPostId: "123_456" });
    expect(await options.runtimeStore.getJob!(result.body.jobId)).toMatchObject({ status: "published", providerPostId: "123_456" });
    expect(transport.mock.calls).toHaveLength(4);
    for (const [index, mediaUrl] of draft.imageUrls.entries()) {
      const [url, init] = transport.mock.calls[index];
      expect(url).toBe("https://graph.facebook.com/v22.0/123/photos");
      expect(init).toMatchObject({ redirect: "error", method: "POST", signal: expect.any(AbortSignal) });
      expect(Object.fromEntries(init?.body as URLSearchParams)).toEqual({
        url: mediaUrl,
        published: "false",
        access_token: page.accessToken,
      });
    }
    const [url, init] = transport.mock.calls[3];
    expect(url).toBe("https://graph.facebook.com/v22.0/123/feed");
    expect(init).toMatchObject({ redirect: "error", method: "POST", signal: expect.any(AbortSignal) });
    expect(Object.fromEntries(init?.body as URLSearchParams)).toEqual({
      access_token: page.accessToken,
      message: draft.text,
      "attached_media[0]": '{"media_fbid":"101"}',
      "attached_media[1]": '{"media_fbid":"102"}',
      "attached_media[2]": '{"media_fbid":"103"}',
    });
  });

  it.each(["timeout", "malformed", "wrong Page", "server error"])("holds an ambiguous %s feed response without repeating the post", async (failure) => {
    const transport = photoTransport(() => {
      if (failure === "timeout") throw new Error("network timeout with a credential");
      if (failure === "wrong Page") return Response.json({ id: "999_456" });
      if (failure === "server error") return Response.json({ error: { message: "private response" } }, { status: 503 });
      return Response.json({ id: "456" });
    });
    const { app, key, body, options } = await setup(transport);
    const published = await request(app).post("/v1/publish").set("x-api-key", key.key).send(body).expect(202);
    expect(published.body).toMatchObject({ ok: false, status: "action_required", error: { code: "publish_outcome_pending" } });
    expect(published.body.error.message).not.toMatch(/credential|private response/);
    expect(await options.runtimeStore.getJob!(published.body.jobId)).toMatchObject({ status: "action_required", providerPostId: null });
    await request(app).post(`/v1/publish/replay/${published.body.jobId}`).set("x-api-key", key.key).expect(409);
    expect(transport.mock.calls.filter(([url]) => String(url).endsWith("/feed"))).toHaveLength(1);
  });

  it("does not attempt a feed post unless every upload returns an unpublished photo ID", async () => {
    const transport = vi.fn<typeof fetch>(async (_url, init) =>
      (init?.body as URLSearchParams).get("url") === draft.imageUrls[1]
        ? Response.json({ id: "102", post_id: "123_789" })
        : photoReceipt(init));
    const adapter = createMetaPublishAdapter({ fetchImpl: transport });
    await expect(adapter.publishFacebookPagePost(draft)).rejects.toThrow("unpublished photo ID");
    expect(transport.mock.calls.every(([url]) => String(url).endsWith("/photos"))).toBe(true);
  });

  it("stops retryable transport errors at the final write boundary", async () => {
    const transport = photoTransport(() => { throw Error("network timeout"); });
    const adapter = createMetaPublishAdapter({ fetchImpl: transport });
    const retrySleep = vi.fn(async () => undefined);
    await expect(publishWithRetry(() => adapter.publishFacebookPagePost(draft), { sleep: retrySleep }))
      .rejects.toBeInstanceOf(PublishOutcomeUnknown);
    expect(retrySleep).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it("holds an unknown scheduled result and does not dispatch it again", async () => {
    const transport = photoTransport(() => { throw Error("fetch failed"); });
    const { body, options, key } = await setup(transport);
    const scheduled = await options.runtimeStore.createPendingPublish(
      { ...body, scheduledAt: new Date(Date.now() - 60_000).toISOString() },
      { apiKeyId: key.id },
    );
    await options.runtimeStore.markPublishScheduled!(scheduled.id);
    await runScheduledPublishTick(options);
    expect(await options.runtimeStore.getJob!(scheduled.id)).toMatchObject({ status: "action_required", providerPostId: null });
    await runScheduledPublishTick(options);
    expect(transport.mock.calls.filter(([url]) => String(url).endsWith("/feed"))).toHaveLength(1);
  });

  it("does not offer another replay if a previously failed job loses its final receipt", async () => {
    const transport = photoTransport(() => { throw Error("fetch failed"); });
    const { app, body, options, key } = await setup(transport);
    const job = await options.runtimeStore.createPendingPublish(body, { apiKeyId: key.id });
    await options.runtimeStore.markPublishFailed(job.id, new Error("Previous photo upload failed"));
    const replayUrl = `/v1/publish/replay/${job.id}`;
    const replay = await request(app).post(replayUrl).set("x-api-key", key.key).expect(202);
    expect(replay.body).toMatchObject({ status: "action_required", error: { code: "publish_outcome_pending" } });
    expect(await options.runtimeStore.getJob!(job.id)).toMatchObject({ status: "action_required" });
    await request(app).post(replayUrl).set("x-api-key", key.key).expect(409);
    expect(transport.mock.calls.filter(([url]) => String(url).endsWith("/feed"))).toHaveLength(1);
  });

  it.each(["https://cdn.example.test/video.mp4", "https://127.0.0.1/private.jpg"])("rejects unsupported photo-set URL %s before Graph HTTP", async (badMedia) => {
    const transport = photoTransport();
    const { body, provider } = await setup(transport);
    await expect(provider.publishPost({ ...body, mediaUrls: [draft.imageUrls[0], badMedia] })).rejects.toThrow("public image URLs");
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([21, 500])("rejects %i public photos before resolution or Graph HTTP", async (count) => {
    const resolveCredentials = vi.fn(async () => undefined);
    const fetchImpl = photoTransport();
    const provider = createMetaProvider({ resolveCredentials, fetchImpl });
    const mediaUrls = Array.from({ length: count }, (_, index) => `https://cdn.example.test/${index}.jpg`);
    await expect(provider.publishPost({
      platform: "facebook", accountId: "connection", connectionId: "connection", text: draft.text, mediaUrls,
    })).rejects.toThrow("accept 2 to 20 image URLs");
    expect(resolveCredentials).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("leaves reviewed Facebook and Page-linked Instagram limited to one media URL", async () => {
    const transport = photoTransport();
    const { body, provider, credentials } = await setup(transport);
    expect(provider.descriptor.capabilities.publishing?.find((entry) => entry.platform === "facebook")?.formats)
      .toContainEqual({ id: "images", media: { min: 1, max: 20 } });
    expect(provider.descriptor.capabilities.strictPublish?.maxMedia).toBe(1);
    await expect(provider.publishStrictPost!(body, credentials)).rejects.toThrow("Reviewed Facebook Page publishing accepts at most one");
    await expect(provider.publishPost({ ...body, platform: "instagram" })).rejects.toThrow("at most 1 media URL");
    expect(transport).not.toHaveBeenCalled();
  });

  it("uses the ordinary Facebook photo capability in the dashboard without losing order", async () => {
    const { provider } = await setup(photoTransport());
    const html = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");
    const field = { value: draft.imageUrls.join("\n") };
    const context = {
      URL,
      document: { getElementById: () => field },
      providerLabel: () => "Facebook",
      quickPublishMediaContracts: new Map([["meta", provider.descriptor.capabilities.publishing]]),
      quickPublishMediaUrls: undefined as
        | ((targets: Array<{ platform: string; provider: string }>, hasOwnedMedia: boolean) => string[])
        | undefined,
    };
    for (const name of ["quickPublishMultiMediaLimit", "quickPublishMediaUrls"]) {
      const start = html.indexOf(`      function ${name}(`);
      runInNewContext(html.slice(start, html.indexOf("      function ", start + 10)), context);
    }
    const target = { platform: "facebook", provider: "meta" };
    expect(context.quickPublishMediaUrls!([target], false)).toEqual(draft.imageUrls);
    expect(() => context.quickPublishMediaUrls!([target], true)).toThrow("Choose uploaded media or a media URL");
    field.value += "\nhttps://cdn.example.test/clip.mp4";
    expect(() => context.quickPublishMediaUrls!([target], false)).toThrow("accepts up to 1 URL");
  });
});
