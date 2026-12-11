import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { PublishRequest } from "../src/adapters/types.js";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";

const video = "https://media.example/video.mp4";
const single = { accountId: "fixture_account", platform: "tiktok", text: "Caption", mediaUrls: [video], publishMode: "draft" };

function harness() {
  const runtimeStore = createMemoryRuntimeStore();
  const publishPost = vi.fn(async (_input: PublishRequest) => ({
    ok: true as const, provider: "offline-fixture", providerPostId: "fixture_receipt", status: "queued" as const,
  }));
  const app = createApp({ apiKeys: ["fixture-key"], runtimeStore, adapter: { async listAccounts() { return []; }, publishPost } });
  async function post(body: object) {
    return request(app).post("/v1/publish").set("x-api-key", "fixture-key").send(body);
  }
  async function rejected(body: object, field: string) {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ ok: false, error: { code: "invalid_request", message: expect.stringContaining(field) } });
    expect(publishPost).not.toHaveBeenCalled();
    expect(await runtimeStore.listJobs()).toHaveLength(0);
    expect(await runtimeStore.listPosts()).toHaveLength(0);
  }
  return { post, rejected, publishPost };
}

describe("single-target TikTok draft caption boundary", () => {
  it("passes an explicit empty caption unchanged to the draft adapter with the video", async () => {
    const h = harness();
    expect((await h.post({ ...single, text: "" })).status).toBe(202);
    expect(h.publishPost).toHaveBeenCalledTimes(1);
    expect(h.publishPost.mock.calls[0][0]).toMatchObject({ platform: "tiktok", text: "", publishMode: "draft", mediaUrls: [video] });
  });

  it.each([undefined, null, false, 123, {}, [], " \t\n"])("rejects a missing/non-string or whitespace-only draft caption %j", async (text) => {
    await harness().rejected({ ...single, text }, "text");
  });

  it.each([
    { platform: "tiktok", publishMode: "direct" },
    { platform: "tiktok", publishMode: undefined },
    { platform: "instagram", publishMode: "draft" },
    { platform: "facebook", publishMode: "direct" },
    { platform: "meta", publishMode: "draft" },
  ])("keeps a nonempty caption required outside the exact TikTok draft shape %j", async (options) => {
    await harness().rejected({ ...single, ...options, text: "" }, "text");
  });

  it("keeps shared fanout text required even for one TikTok draft target", async () => {
    await harness().rejected({ text: "", mediaUrls: [video], targets: [{ platform: "tiktok", accountId: "fixture_account", publishMode: "draft" }] }, "text");
  });

  it("does not treat a malformed targets shape as an empty-caption single draft", async () => {
    await harness().rejected({ ...single, text: "", targets: {} }, "text");
  });
});

const invalidPageIds = ["", " \t\n", null, false, 123, [], {}];
const invalidModes = ["", " \t", "drfat", "Draft", "draft ", null, false, 123, [], {}];

describe("explicit publishing selectors never fall back silently", () => {
  it.each(invalidPageIds)("rejects invalid single pageId %j before dispatch", async (pageId) => {
    await harness().rejected({ ...single, platform: "facebook", pageId }, "pageId");
  });

  it.each(invalidPageIds)("rejects invalid Meta shortcut pageId %j before expansion", async (pageId) => {
    await harness().rejected({ ...single, platform: "meta", pageId }, "pageId");
  });

  it.each(invalidPageIds)("rejects invalid fanout target pageId %j before any target is dispatched", async (pageId) => {
    await harness().rejected({ text: "Caption", mediaUrls: [video], targets: [
      { platform: "facebook", accountId: "fixture_first" },
      { platform: "instagram", accountId: "fixture_second", pageId },
    ] }, "pageId");
  });

  it.each(invalidModes)("rejects invalid single publishMode %j before direct dispatch can happen", async (publishMode) => {
    await harness().rejected({ ...single, publishMode }, "publishMode");
  });

  it.each(invalidModes)("rejects invalid fanout target publishMode %j before any dispatch", async (publishMode) => {
    await harness().rejected({ text: "Caption", mediaUrls: [video], targets: [
      { platform: "facebook", accountId: "fixture_first" },
      { platform: "tiktok", accountId: "fixture_second", publishMode },
    ] }, "publishMode");
  });

  it("rejects a typo'd publishing mode before Meta expansion or top-level fanout", async () => {
    await harness().rejected({ ...single, platform: "meta", publishMode: "drfat" }, "publishMode");
    await harness().rejected({ text: "Caption", mediaUrls: [video], publishMode: "drfat", targets: [{ platform: "tiktok", accountId: "fixture_account" }] }, "publishMode");
  });

  it("preserves valid Page selections for single, Meta, and fanout requests", async () => {
    const h = harness();
    expect((await h.post({ ...single, platform: "facebook", pageId: "page_second", publishMode: "direct" })).status).toBe(202);
    expect((await h.post({ ...single, platform: "meta", pageId: "page_second", publishMode: "direct" })).status).toBe(200);
    expect((await h.post({ text: "Caption", mediaUrls: [video], targets: [{ platform: "facebook", accountId: "fixture_account", pageId: "page_second", publishMode: "direct" }] })).status).toBe(200);
    expect(h.publishPost).toHaveBeenCalledTimes(4);
    for (const [input] of h.publishPost.mock.calls) expect(input.pageId).toBe("page_second");
    expect(h.publishPost.mock.calls.at(-1)?.[0].publishMode).toBe("direct");
  });

  it("preserves omitted optional selectors and explicit valid fanout draft mode", async () => {
    const h = harness();
    const { publishMode: _mode, ...withoutMode } = single;
    expect((await h.post(withoutMode)).status).toBe(202);
    expect(h.publishPost.mock.calls[0][0].publishMode).toBeUndefined();
    expect(h.publishPost.mock.calls[0][0].pageId).toBeUndefined();
    expect((await h.post({ text: "Caption", mediaUrls: [video], targets: [{ platform: "tiktok", accountId: "fixture_account", publishMode: "draft" }] })).status).toBe(200);
    expect(h.publishPost.mock.calls[1][0].publishMode).toBe("draft");
  });
});

const pinLink = "https://shop.example/cats?utm_source=pinterest";
const invalidLinks = ["", " \t", "shop.example/cats", "/cats", "ftp://shop.example/cats", "javascript:alert(1)", `https://shop.example/${"a".repeat(2048)}`, null, false, 123, [], {}];

describe("destination link", () => {
  it.each(invalidLinks)("rejects an invalid single link %j before dispatch", async (link) => {
    await harness().rejected({ ...single, platform: "facebook", publishMode: "direct", link }, "link");
  });

  it.each(invalidLinks)("rejects an invalid fanout link %j, shared or per target, before any target is dispatched", async (link) => {
    const targets = [
      { platform: "facebook", accountId: "fixture_first" },
      { platform: "instagram", accountId: "fixture_second" },
    ];
    await harness().rejected({ text: "Caption", mediaUrls: [video], link, targets }, "link");
    await harness().rejected({ text: "Caption", mediaUrls: [video], targets: [targets[0], { ...targets[1], link }] }, "link");
  });

  it("passes a trimmed link through single and fanout requests, with a target's own link winning", async () => {
    const h = harness();
    expect((await h.post({ ...single, platform: "facebook", publishMode: "direct", link: ` ${pinLink} ` })).status).toBe(202);
    expect(h.publishPost.mock.calls[0][0].link).toBe(pinLink);

    expect((await h.post({ text: "Caption", mediaUrls: [video], link: pinLink, targets: [
      { platform: "facebook", accountId: "fixture_first" },
      { platform: "instagram", accountId: "fixture_second", link: "http://other.example/" },
    ] })).status).toBe(200);
    const fanoutLinks = h.publishPost.mock.calls.slice(1).map(([input]) => [input.platform, input.link]);
    expect(fanoutLinks).toEqual(expect.arrayContaining([["facebook", pinLink], ["instagram", "http://other.example/"]]));
  });

  it("leaves link unset when the request omits it", async () => {
    const h = harness();
    expect((await h.post({ ...single, platform: "facebook", publishMode: "direct" })).status).toBe(202);
    expect(Object.hasOwn(h.publishPost.mock.calls[0][0], "link")).toBe(false);
  });
});
