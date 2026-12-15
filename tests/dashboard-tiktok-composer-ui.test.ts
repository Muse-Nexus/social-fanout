import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const html = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");
function between(start: string, end: string): string {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`Missing dashboard source: ${start}`);
  return html.slice(from, to);
}

// Execute the shipped UI functions with deferred, in-memory HTTP responses.
// No browser login, live API key, provider request, or native Publish action.
function harness(reviewMode = false) {
  const source = [
    between("function setTikTokReviewVisibility", "function setPublishingReviewVisibility"),
    between("function syncTikTokComposerConnections", "function quickPublishPlatform"),
    between("function clearTikTokCreatorInfo", "function showQuickPublishResult"),
    between("function openTikTokComposer", "function publishErrorMessage"),
    between("function scheduleTikTokStatusCheck", "const PLATFORMS = ["),
  ].join("\n");
  return new Function(`
    const API = "";
    let activeKey = "id:key-a", selectedKeyRevision = 1;
    let lastTikTokCreatorInfo = null, lastTikTokCreatorInfoContext = null;
    let tikTokCreatorInfoRequest = 0, lastTikTokPublish = null;
    let tikTokPublishPending = false, tiktokComposerOpen = false, tikTokStatusRequest = 0;
    const tiktokReviewMode = ${reviewMode};
    let dashboardConnections = [
      { id: "a", platform: "tiktok", displayName: "Creator A" },
      { id: "b", platform: "tiktok", displayName: "Creator B" },
      { id: "other", platform: "bluesky" },
    ];
    let quickId = "a";
    const reads = [], toasts = [], elements = new Map(), attempts = new Set();
    const document = { getElementById(id) {
      if (!elements.has(id)) elements.set(id, {
        value: "", checked: false, disabled: false, hidden: true, textContent: "", className: "", style: {}, dataset: {}, parentElement: {}, options: [],
        get innerHTML() { return this._html || ""; },
        set innerHTML(value) { this._html = value; this.value = ""; },
        replaceChildren(...children) { this.children = children; },
        scrollIntoView() {}, focus() {},
      });
      return elements.get(id);
    }, createElement() { return { style: {} }; }};
    const timers = [];
    const window = { setTimeout(fn) { timers.push(fn); }, SFPublishAttempts: {
      async send({ body, send }) {
        const identity = JSON.stringify(body);
        if (attempts.has(identity)) return { message: "Earlier attempt retained. Nothing was resent." };
        attempts.add(identity);
        try { const response = await send("photo-attempt"); return { payload: await response.json() }; }
        catch { return { message: "Attempt unconfirmed. Nothing was resent." }; }
      }
    }};
    function esc(value) { return String(value); }
    function privacyLabel(value) { return value; }
    function providerLabel(value) { return value; }
    function connectionLabel(connection) { return connection.displayName || connection.id; }
    function toast(value) { toasts.push(value); }
    function selectSection() {}
    function updateTikTokPreview() {}
    function absoluteUrl(value) { return /^https:\\/\\//.test(value) ? value : ""; }
    function keyAuthHeaders() { return { "x-api-key": activeKey }; }
    function messageFrom(value, fallback) { return value?.message || fallback; }
    function isTikTokTokenRefreshError() { return false; }
    function tiktokReconnectMessage(value) { return value; }
    function publishErrorMessage(value) { return messageFrom(value, "Publish failed"); }
    function tiktokStatusMessage(value) { return value.status; }
    function loadStats() {}
    function loadPosts() {}
    function confirmPlatformSlot() { return true; }
    function selectedQuickPublishConnection() { return dashboardConnections.find(c => c.id === quickId); }
    function quickPublishPlatform(c) { return c?.platform || c?.provider; }
    function selectedQuickPublishPlatform(c) { return quickPublishPlatform(c); }
    function dashboardFetch(path, init) {
      return new Promise((resolve, reject) => reads.push({ path, init,
        respond(data, ok = true) { resolve({ ok, json: async () => data }); },
        fail() { reject(new Error("Fixture network failure")); },
      }));
    }
    ${source}
    const element = id => document.getElementById(id);
    element("quick-publish-text").value = "A real caption\\nwith a second line";
    element("quick-publish-media-url").value = "https://example.test/owned-video.mp4";
    return {
      timers, updateTikTokCommercialControls, syncTikTokComposerConnections,
      element, reads, toasts, quickPublish, loadTikTokCreatorInfo, publishReviewVideo, checkTikTokStatus,
      changeFormat(value) { element("publish-media-type").value = value; updateTikTokMediaMode(); },
      updateTikTokPhotoPreview,
      select(id) { element("publish-connection").value = id; clearTikTokCreatorInfo(); },
      changeKey() { activeKey = "id:key-b"; selectedKeyRevision += 1; dashboardConnections = []; syncTikTokComposerConnections(); },
      useQuick(id) { quickId = id; },
      openForeign() { openTikTokComposer({ id: "foreign", platform: "tiktok" }); },
      state() { return { info: lastTikTokCreatorInfo, context: lastTikTokCreatorInfoContext, receipt: lastTikTokPublish, pending: tikTokPublishPending }; },
    };
  `)();
}

const info = (name = "Creator A") => ({
  ok: true, creatorInfo: { creator_nickname: name, privacy_level_options: ["SELF_ONLY", "PUBLIC_TO_EVERYONE"], max_video_post_duration_sec: 60, stitch_disabled: true },
});
async function ready(h: ReturnType<typeof harness>) {
  await h.quickPublish();
  h.reads[0].respond(info());
  await new Promise(resolve => setImmediate(resolve));
  Object.assign(h.element("publish-preview"), { duration: 5, readyState: 1, currentSrc: h.element("publish-video-url").value });
  h.element("publish-privacy").value = "SELF_ONLY";
}

describe("TikTok dashboard composer without live network", () => {
  it("moves the draft and account into the composer and fetches only creator info on entry", async () => {
    const h = harness();
    h.element("publish-commercial").checked = true;
    h.element("publish-ai").checked = true;
    await h.quickPublish();
    expect(h.reads.map((r: {path: string}) => r.path)).toEqual(["/v1/publish/tiktok/creator-info"]);
    expect(h.element("tiktok-review-card").hidden).toBe(false);
    expect(h.element("publish-connection").value).toBe("a");
    expect(h.element("publish-text").value).toBe("A real caption\nwith a second line");
    expect(h.element("publish-video-url").value).toBe("https://example.test/owned-video.mp4");
    expect(h.element("publish-privacy").value).toBe("");
    expect(h.element("publish-privacy").disabled).toBe(true);
    expect(h.element("publish-commercial").checked).toBe(false);
    expect(h.element("publish-ai").checked).toBe(false);
  });

  it("never substitutes an owned account for a missing or foreign handoff", async () => {
    const h = harness();
    h.useQuick("missing");
    await h.quickPublish();
    h.openForeign();
    await h.loadTikTokCreatorInfo();
    await h.publishReviewVideo("draft");
    expect(h.element("publish-connection").value).toBe("");
    expect(h.reads).toHaveLength(0);
  });

  it.each(["account", "key"])("ignores creator-info from the previous %s", async (change) => {
    const h = harness();
    await h.quickPublish();
    if (change === "account") h.select("b"); else h.changeKey();
    h.reads[0].respond(info("Old creator"));
    await new Promise(resolve => setImmediate(resolve));
    expect(h.state().info).toBeNull();
    expect(h.state().context).toBeNull();
    expect(h.element("publish-privacy").disabled).toBe(true);
    expect(h.element("creator-info-result").textContent).not.toContain("Old creator");
  });

  it("keeps a newer refresh disabled when an older same-account response finishes", async () => {
    const h = harness();
    await h.quickPublish();

    const current = h.loadTikTokCreatorInfo();
    h.reads[0].respond(info("Old"));
    await new Promise(resolve => setImmediate(resolve));
    expect(h.element("creator-info-submit").disabled).toBe(true);
    h.reads[1].fail();
    await current;
    expect(h.element("creator-info-submit").disabled).toBe(false);
    expect(h.state().info).toBeNull();
  });

  it.each(["empty", "overlong", "privacy", "foreign"])("rejects %s direct input before dispatch", async (kind) => {
    const h = harness(); await ready(h);
    if (kind === "empty") h.element("publish-text").value = " ";
    if (kind === "overlong") h.element("publish-text").value = "😀".repeat(1101);
    if (kind === "privacy") h.element("publish-privacy").value = "NOT_RETURNED";
    if (kind === "foreign") h.element("publish-connection").value = "other";
    await h.publishReviewVideo("direct");
    expect(h.reads).toHaveLength(1); // Only the preceding creator-info lookup.
  });

  it("sends explicit controls exactly once and keeps stale publish results out of a new key", async () => {
    const h = harness(); await ready(h);
    h.element("publish-allow-comment").checked = true;
    const pending = h.publishReviewVideo("direct");
    await h.publishReviewVideo("direct");
    expect(h.reads).toHaveLength(2);
    const request = h.reads[1];
    expect(request.path).toBe("/v1/publish");
    expect(JSON.parse(request.init.body)).toMatchObject({ connectionId: "a", text: "A real caption\nwith a second line", privacyLevel: "SELF_ONLY", allowComment: true, publishMode: "direct" });
    h.changeKey();
    request.respond({ ok: true, jobId: "old-job", providerPostId: "old-post" });
    await pending;
    expect(h.state().receipt).toBeNull();
    expect(h.element("publish-result").textContent).not.toContain("old-post");
  });

  it("keeps an old status result out of a newly selected account and never sends the key in its body", async () => {
    const h = harness(); await ready(h);
    const publish = h.publishReviewVideo("direct");
    h.reads.at(-1).respond({ ok: true, jobId: "job", providerPostId: "post" });
    await publish;
    const status = h.checkTikTokStatus();
    expect(JSON.parse(h.reads.at(-1).init.body)).toEqual({ connectionId: "a", publishId: "post" });
    h.select("b");
    h.reads.at(-1).respond({ ok: true, status: "PUBLISH_COMPLETE", publishId: "post" });
    await status;
    expect(h.element("publish-result").textContent).not.toContain("PUBLISH_COMPLETE");
    await h.checkTikTokStatus();
    expect(h.reads).toHaveLength(3);
  });

  it.each([{ duration: 61 }, { duration: NaN }, { readyState: 0 }, { currentSrc: "https://example.test/old.mp4" }])("blocks an unverified or overlong video %j", async (metadata) => {
    const h = harness(); await ready(h);
    Object.assign(h.element("publish-preview"), metadata);
    await h.publishReviewVideo("direct");
    expect(h.reads).toHaveLength(1);
  });

  it("keeps commercial labels, reciprocal privacy restrictions and consent in sync", async () => {
    const h = harness(); await ready(h);
    const branded = h.element("publish-brand-content");
    const privacy = h.element("publish-privacy");
    const privateOption = { value: "SELF_ONLY", disabled: false };
    privacy.options = [privateOption];
    h.element("publish-commercial").checked = true;
    h.updateTikTokCommercialControls();
    expect(branded.disabled).toBe(true);
    expect(h.element("publish-submit").disabled).toBe(true);
    h.element("publish-brand-organic").checked = true;
    h.updateTikTokCommercialControls();
    expect(h.element("publish-brand-label").textContent).toContain("Promotional content");
    privacy.value = "";
    h.updateTikTokCommercialControls();
    branded.checked = true;
    h.updateTikTokCommercialControls();
    expect(privateOption.disabled).toBe(false);
    expect(branded.checked).toBe(false);
    expect(h.element("publish-brand-label").textContent).toContain("Paid partnerships are unavailable");
    expect(h.element("publish-branded-notice").hidden).toBe(true);
    expect(h.element("publish-submit").disabled).toBe(true);
  });

  it("preserves the receipt across inventory refresh and polls processing until TikTok confirms completion", async () => {
    const h = harness(); await ready(h);
    const sending = h.publishReviewVideo("direct");
    h.reads[1].respond({ ok: true, jobId: "job", providerPostId: "abc" });
    await sending;
    h.syncTikTokComposerConnections();
    expect(h.reads).toHaveLength(2);
    for (const status of ["PROCESSING_UPLOAD", "PUBLISH_COMPLETE"]) {
      h.timers.shift()();
      h.reads.at(-1).respond({ ok: true, status, publishId: "abc" });
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(h.timers).toHaveLength(0);
    expect(h.element("publish-result").textContent).toContain("PUBLISH_COMPLETE");
  });

  it("carries ordered public URLs from the dashboard handoff, shows the cover, and requires explicit privacy", async () => {
    const h = harness();
    const photos = ["https://example.test/image.webp?fit=contain", "https://example.test/image.jpg"];
    h.element("quick-publish-media-url").value = photos.join("\n");
    await h.quickPublish();
    expect(h.reads).toHaveLength(1);
    expect(h.element("publish-media-type").value).toBe("photos");
    expect(h.element("publish-video-row").hidden).toBe(true);
    expect(h.element("publish-photo-row").hidden).toBe(false);
    expect(h.element("publish-allow-duet-row").hidden).toBe(true);
    expect(h.element("publish-allow-stitch-row").hidden).toBe(true);
    expect(h.element("publish-photo-preview").children.map((item: { src: string }) => item.src)).toEqual(photos);
    expect(h.element("publish-photo-preview").children[0].alt).toContain("cover");
    await h.publishReviewVideo("direct");
    expect(h.reads).toHaveLength(1);

    h.reads[0].respond(info());
    await new Promise(resolve => setImmediate(resolve));
    await h.publishReviewVideo("direct");
    expect(h.reads).toHaveLength(1);
    expect(h.element("publish-privacy").innerHTML).toContain("SELF_ONLY");
    expect(h.element("publish-privacy").innerHTML).not.toContain("PUBLIC_TO_EVERYONE");
    h.element("publish-privacy").value = "PUBLIC_TO_EVERYONE";
    await h.publishReviewVideo("direct");
    expect(h.reads).toHaveLength(1);
    h.element("publish-privacy").value = "SELF_ONLY";
    h.element("publish-photo-title").value = "Photo title";
    h.element("publish-text").value = "x".repeat(3000);
    h.element("publish-commercial").checked = true;
    h.element("publish-brand-organic").checked = true;
    h.element("publish-ai").checked = true;
    h.element("publish-allow-comment").checked = true;
    h.element("publish-allow-duet").checked = true;
    const sending = h.publishReviewVideo("direct");
    expect(h.reads[1].init.headers["Idempotency-Key"]).toBe("photo-attempt");
    const body = JSON.parse(h.reads[1].init.body);
    expect(body).toMatchObject({
      accountId: "a", connectionId: "a", platform: "tiktok", tiktokMediaType: "photo",
      mediaUrls: photos, subject: "Photo title", text: "x".repeat(3000),
      privacyLevel: "SELF_ONLY", allowComment: true, brandOrganicToggle: true,
      isAiGenerated: true, retryPolicy: "single-attempt",
    });
    expect(body).not.toHaveProperty("allowDuet");
    expect(body).not.toHaveProperty("allowStitch");
    h.reads[1].fail();
    await sending;
    await h.publishReviewVideo("direct");
    expect(h.reads).toHaveLength(2);
    expect(h.element("publish-result").textContent).toContain("Nothing was resent");
  });

  it("sends all 35 photos in order as a draft, rejecting 36 and mixed media first", async () => {
    const h = harness();
    await h.quickPublish();
    h.changeFormat("photos");
    const images = Array.from({ length: 35 }, (_, index) => `https://cdn.example.test/photo-${index}.webp`);
    for (const extra of ["https://cdn.example.test/extra.jpg", "https://cdn.example.test/video.mp4", "https://cdn.example.test/image.png"]) {
      h.element("publish-photo-urls").value = [...images.slice(0, extra.includes("extra") ? 35 : 10), extra].join("\n");
      await h.publishReviewVideo("draft");
      expect(h.reads).toHaveLength(1);
    }
    h.element("publish-photo-urls").value = images.join("\n");
    h.element("publish-photo-title").value = "Draft title";
    const sending = h.publishReviewVideo("draft");
    expect(JSON.parse(h.reads[1].init.body)).toMatchObject({ mediaUrls: images, publishMode: "draft", subject: "Draft title" });
    h.reads[1].respond({ ok: true, providerPostId: "synthetic-inbox" });
    await sending;
    expect(h.element("publish-result").textContent).toContain("Inbox/Activity");
  });

  it("does not expose photo mode on the video review surface", async () => {
    const h = harness(true);
    await h.quickPublish();
    h.changeFormat("photos");
    expect(h.element("publish-media-type-row").hidden).toBe(true);
    expect(h.element("publish-photo-row").hidden).toBe(true);
    expect(h.element("publish-video-row").hidden).toBe(false);
    const sending = h.publishReviewVideo("draft");
    expect(JSON.parse(h.reads[1].init.body)).not.toHaveProperty("tiktokMediaType");
    h.reads[1].respond({ ok: true, providerPostId: "synthetic-video" });
    await sending;
  });
});
