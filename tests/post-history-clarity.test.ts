import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { createMemoryRuntimeStore } from "../src/lib/runtime-store.js";
import { createSupabaseRuntimeStore } from "../src/lib/supabase-runtime-store.js";

const html = readFileSync("src/dashboard/ui.html", "utf8");
// Match declaration boundaries rather than parsing braces in HTML template literals.
function source(name: string) {
  const start = html.indexOf(`      function ${name}(`);
  if (start < 0) throw new Error(`Missing ${name}`);
  const end = html.indexOf("\n      }", start);
  if (end < 0) throw new Error(`Incomplete ${name}`);
  return html.slice(start, end + 8);
}
function harness(extra: Record<string, unknown> = {}) {
  const storage = new Map<string, string>([["spa_sb_token", "owner-a"]]);
  const elements: Record<string, any> = {
    "posts-list": { innerHTML: "" }, "posts-count": {}, "posts-history-note": {},
    "posts-status-filter": { value: "all" }, "posts-search": { value: "" },
    "posts-include-tests": { checked: false },
  };
  const context: any = {
    Map, Date, JSON, Number, String, Boolean, Intl, dashboardIdentityHeld: false, dashboardIdentityCurrent: () => true,
    esc: (value: unknown) => String(value ?? "").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    document: { getElementById: (id: string) => elements[id] || null },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
    jwtPayload: (token: string) => token ? { sub: token } : null,
    postReviewState: { posts: [], selectedDay: "", metricsByJobId: new Map(), unavailableByJobId: new Map() },
    activePostFlightJobId: "", dashboardConnections: [], celebratedPostIds: new Set(),
    window: { confirm: vi.fn(() => true) }, toast: vi.fn(),
    renderUpcomingRail: vi.fn(), renderPostFlightDeck: vi.fn(),
    postAccountName: () => "Synthetic account", connectionLabel: () => "Synthetic",
    postMatchesReviewFilters: (_p: unknown, _q: unknown, status: string, actual: string) => status === "all" || status === actual,
    PLATFORM_SVGS: {}, providerLabel: (value: string) => value,
    nativePostUrl: () => "", nativePostUrlResolvable: () => false,
    renderPostPreview: () => "", renderPostCaption: (text: string) => text,
    renderPostMetrics: () => "", renderOwnedFirstCommentStatus: () => "",
    postPreviewObserver: null, postPreviewLoadTimers: new Map(), POST_PREVIEW_TIMEOUT_MS: 10_000,
    setTimeout: vi.fn(() => 1), clearTimeout: vi.fn(),
    ...extra,
  };
  runInNewContext([
    "isPrivateValidationPost", "postHistoryDate", "postHistoryOrder", "postTestStorageKey", "postTestLabels", "isMarkedTestPost", "setPostTestLabel",
    "postStatusSummary", "postFlightTimeline", "localDayKey", "renderPostReviewCard", "renderPostReviewGroup", "renderPostReviewFeed",
    "stopPostPreviewWait", "clearPostPreviewWaits", "startPostPreviewWait", "settlePostPreviewImage", "handlePostPreviewError", "watchPostPreviewImages",
  ].map(source).join("\n"), context);
  context.watchPostPreviewImages = vi.fn(); // These feed fixtures have no image nodes; lifecycle is tested separately.
  return { context, storage, elements };
}
const row = (jobId: string, values: Record<string, unknown> = {}) => ({ jobId, platform: "bluesky", provider: "bluesky", accountId: "synthetic", status: "published", providerPostId: `native-${jobId}`, text: "Synthetic fixture", mediaUrls: [], createdAt: "2026-11-01T03:04:05Z", updatedAt: "2026-11-02T06:07:08Z", ...values });

describe("Posts truthful chronology and outcome presentation", () => {
  it("sorts copies newest request first and makes missing dates explicit", () => {
    const { context: c } = harness();
    const values = [row("old"), row("missing", { createdAt: null }), row("new", { createdAt: "2026-11-03T00:00:00Z" })];
    expect(c.postHistoryOrder(values).map((p: any) => p.jobId)).toEqual(["new", "old", "missing"]);
    expect(values.map(p => p.jobId)).toEqual(["old", "missing", "new"]);
    expect(c.postHistoryDate(null)).toBe("Date not recorded");
    expect(c.postHistoryDate("bad")).toBe("Date not recorded");
    expect(c.postHistoryDate(values[0].createdAt)).toContain("2026");
  });
  it("displays request and status dates without inventing a native timestamp or receipt", () => {
    const { context: c } = harness();
    const card = c.renderPostReviewCard(row("job-only", { providerPostId: null }));
    expect(card).toContain("Requested"); expect(card).toContain("Status updated");
    expect(card).toContain("Published status · receipt missing");
    expect(card).not.toContain("Receipt job-only"); expect(card).toContain("job-only");
    const timeline = c.postFlightTimeline(row("ok"));
    expect(timeline).toContain("latest status update, not an exact native publication timestamp");
    expect(c.renderPostReviewCard(row("schedule", { status: "scheduled", scheduledAt: "2026-12-01T10:00:00Z" }))).toContain("Scheduled for");
  });
  it("does not classify tests from captions, failure wording, platform or account names", () => {
    const { context: c } = harness();
    expect(c.isPrivateValidationPost(row("test-account", { text: "test dry run validation", errorMessage: "test failure", provider: "pending" }))).toBe(false);
    expect(c.isPrivateValidationPost({ privateValidation: "true" })).toBe(false);
    expect(c.isPrivateValidationPost({ privateValidation: true })).toBe(true);
    expect(c.isPrivateValidationPost({ provider: "dry-run" })).toBe(true);
  });
  it.each([
    ["pending", { privateValidation: true, provider: "pending", providerPostId: null, status: "queued" }, "Validation result unconfirmed"],
    ["failed", { privateValidation: true, provider: "dry-run", providerPostId: "old-receipt", status: "failed" }, "Private validation failed"],
  ])("does not paint %s private validation as complete", (_name, values, title) => {
    const { context: c } = harness(); const post = row("fixture", values);
    const timeline = c.postFlightTimeline(post);
    expect(timeline).toContain(title); expect(timeline).not.toContain('step current complete');
    expect(c.postStatusSummary(post).detail).not.toContain("validation is complete");
    expect(c.postStatusSummary(post).detail).toContain("will not publish automatically");
  });
  it("handles Pinterest policy-cleared dry-run IDs without claiming a real publish", () => {
    const { context: c } = harness(); const post = row("pin", { platform: "pinterest", provider: "dry-run", providerPostId: null, status: "queued" });
    expect(c.postStatusSummary(post).title).toBe("Private validation · Not sent");
    expect(c.postFlightTimeline(post)).toContain("Private validation complete");
    expect(c.postFlightTimeline(post)).toContain('step current complete');
    const real = row("real-pin", { platform: "pinterest", provider: "pinterest", providerPostId: null });
    expect(c.postStatusSummary(real).title).toContain("receipt not retained");
    expect(c.postStatusSummary(real).detail).toContain("does not retain Pinterest Pin IDs");
    expect(c.postFlightTimeline(real)).not.toContain("Provider accepted");
  });
  it("keeps uncertain outcomes distinct from failures and does not encourage resending", () => {
    const { context: c } = harness();
    for (const errorMessage of ["native_outcome_unknown", "strict_manual_review", "The provider has not confirmed a terminal outcome. Check the native account before retrying.", "The provider still reports PROCESSING after 24 hours."]) {
      const unknown = row("unknown", { status: "action_required", errorMessage, providerPostId: null, errorAction: "Review configuration before retrying." });
      expect(c.postStatusSummary(unknown).title).toBe("Outcome unconfirmed");
      expect(c.postFlightTimeline(unknown)).toContain("Do not resend");
      expect(c.postFlightTimeline(unknown)).not.toContain("Provider accepted");
    }
    expect(c.postStatusSummary(row("action", { status: "action_required", errorMessage: "Reconnect the account", errorAction: "Reconnect your provider account" })).title).toBe("Action needed");
    const queued = c.postStatusSummary(row("q", { status: "queued", providerPostId: null }));
    expect(queued.detail).not.toContain("provider accepted");
    expect(c.postFlightTimeline(row("held", { status: "failed", replayHeldReason: "Check the native Page before another post" }))).toContain("Outcome unconfirmed");
  });
  it("keeps actual failures in a counted disclosure and orders each section by request date", () => {
    const { context: c, elements } = harness();
    c.postReviewState.posts = [row("older"), row("failure", { status: "failed", errorMessage: "Rejected" }), row("newer", { createdAt: "2026-11-03T10:00:00Z" })];
    c.renderPostReviewFeed();
    expect(elements["posts-list"].innerHTML).toContain("Needs attention · 1");
    expect(elements["posts-list"].innerHTML).toContain("Rejected");
    expect(elements["posts-list"].innerHTML.indexOf("native-newer")).toBeLessThan(elements["posts-list"].innerHTML.indexOf("native-older"));
    expect(elements["posts-list"].innerHTML).toContain('<details class="posts-attention" >');
    elements["posts-status-filter"].value = "failed"; c.renderPostReviewFeed();
    expect(elements["posts-list"].innerHTML).toContain('<details class="posts-attention" open>');
  });
});

describe("reversible browser-only test labels", () => {
  it("requires confirmation, preserves native history and can restore the record", () => {
    const { context: c, storage, elements } = harness();
    const post = row("real-receipt"); c.postReviewState.posts = [post];
    const before = JSON.stringify(post); c.setPostTestLabel(post.jobId, true);
    expect(c.window.confirm).toHaveBeenCalledWith(expect.stringContaining("may be a real provider post"));
    expect(JSON.stringify(post)).toBe(before); expect(storage.get("pf_post_tests_v1:owner-a")).toContain("owner_marked_test");
    expect(elements["posts-history-note"].textContent).toContain("1 marked test is hidden");
    expect(elements["posts-list"].innerHTML).not.toContain("native-real-receipt");
    elements["posts-include-tests"].checked = true; c.renderPostReviewFeed();
    expect(elements["posts-list"].innerHTML).toContain("may have been sent");
    expect(elements["posts-list"].innerHTML).toContain("Restore from test history");
    c.setPostTestLabel(post.jobId, false); expect(c.isMarkedTestPost(post)).toBe(false);
    expect(c.window.confirm).toHaveBeenCalledTimes(1); expect(JSON.stringify(post)).toBe(before);
  });
  it("isolates owner identity and rejects missing owners, unknown rows and private validations", () => {
    const { context: c, storage } = harness(); const post = row("known"); c.postReviewState.posts = [post];
    c.setPostTestLabel("known", true); storage.set("spa_sb_token", "owner-b"); expect(c.isMarkedTestPost(post)).toBe(false);
    c.setPostTestLabel("foreign", true); expect(storage.has("pf_post_tests_v1:owner-b")).toBe(false);
    c.postReviewState.posts = [row("private", { privateValidation: true })]; c.setPostTestLabel("private", true); expect(storage.has("pf_post_tests_v1:owner-b")).toBe(false);
    storage.delete("spa_sb_token"); c.postReviewState.posts = [post]; c.setPostTestLabel("known", true); expect(c.postTestStorageKey()).toBe("");
    expect([...storage.keys()].some(key => key.includes("token:"))).toBe(false);
  });
  it("keeps scheduled rail counts consistent with test visibility, restoration and owner identity", () => {
    const { context: c, storage, elements } = harness();
    elements["posts-upcoming"] = { innerHTML: "" };
    runInNewContext(source("renderUpcomingRail"), c);
    const soon = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    c.postReviewState.posts = [row("scheduled-test", { status: "scheduled", scheduledAt: soon })];
    c.renderUpcomingRail(); expect(elements["posts-upcoming"].innerHTML).toContain("<strong>1</strong>");
    c.setPostTestLabel("scheduled-test", true); expect(elements["posts-upcoming"].innerHTML).not.toContain("<strong>1</strong>");
    elements["posts-include-tests"].checked = true; c.renderUpcomingRail(); expect(elements["posts-upcoming"].innerHTML).toContain("<strong>1</strong>");
    elements["posts-include-tests"].checked = false; storage.set("spa_sb_token", "owner-b"); c.renderUpcomingRail(); expect(elements["posts-upcoming"].innerHTML).toContain("<strong>1</strong>");
    storage.set("spa_sb_token", "owner-a"); c.setPostTestLabel("scheduled-test", false); expect(elements["posts-upcoming"].innerHTML).toContain("<strong>1</strong>");
  });
  it("cancellation or storage failure hides nothing and malformed labels are ignored", () => {
    const { context: c, storage } = harness(); const post = row("fixture"); c.postReviewState.posts = [post];
    c.window.confirm.mockReturnValueOnce(false); c.setPostTestLabel("fixture", true); expect(c.isMarkedTestPost(post)).toBe(false);
    c.localStorage.setItem = () => { throw new Error("blocked storage"); }; c.setPostTestLabel("fixture", true);
    expect(c.toast).toHaveBeenCalledWith("The test label could not be saved. Nothing was hidden.", "error");
    expect(c.isMarkedTestPost(post)).toBe(false);
    for (const value of ["bad-json", "[]", "null", '{"fixture":true}', '{"fixture":{"kind":"test","markedAt":"now"}}']) {
      storage.set("pf_post_tests_v1:owner-a", value); expect(c.isMarkedTestPost(post)).toBe(false);
    }
    expect(source("setPostTestLabel")).not.toMatch(/fetch\(|readDashboardJson\(|DELETE|\.status\s*=/);
  });
});

describe("bounded preview waits", () => {
  it("only starts visible timers, handles hanging media, and cancels all timers on rerender", () => {
    let callback: any; let timeout: any;
    const observer = { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
    const { context: c } = harness({ IntersectionObserver: function (cb: any) { callback = cb; return observer; }, setTimeout: vi.fn(cb => { timeout = cb; return 12; }) });
    runInNewContext(source("watchPostPreviewImages"), c);
    const preview = { innerHTML: "" }; const image = { isConnected: true, complete: false, naturalWidth: 0, removeAttribute: vi.fn(), closest: (q: string) => q === ".post-review-preview" ? preview : null };
    c.watchPostPreviewImages({ querySelectorAll: () => [image] });
    expect(c.setTimeout).not.toHaveBeenCalled(); expect(observer.observe).toHaveBeenCalledWith(image);
    callback([{ target: image, isIntersecting: false }], observer); expect(c.setTimeout).not.toHaveBeenCalled();
    callback([{ target: image, isIntersecting: true }], observer); expect(c.setTimeout).toHaveBeenCalledWith(expect.any(Function), 10_000);
    timeout(); expect(preview.innerHTML).toContain("Preview unavailable"); expect(image.removeAttribute).toHaveBeenCalledWith("src"); expect(c.postPreviewLoadTimers.size).toBe(0);
    c.startPostPreviewWait(image); c.clearPostPreviewWaits(); expect(c.clearTimeout).toHaveBeenCalledWith(12); expect(observer.disconnect).toHaveBeenCalled(); expect(c.postPreviewLoadTimers.size).toBe(0);
  });
  it("settles cached/loaded images and clears stale waits even when the new feed is empty", () => {
    const { context: c } = harness(); const remove = vi.fn(); const image = { complete: true, naturalWidth: 80, closest: () => ({ querySelector: () => ({ remove }) }) };
    c.startPostPreviewWait(image); expect(remove).toHaveBeenCalled(); expect(c.setTimeout).not.toHaveBeenCalled();
    c.postPreviewLoadTimers.set({}, 44); c.postReviewState.posts = []; c.renderPostReviewFeed(); expect(c.clearTimeout).toHaveBeenCalledWith(44);
  });
});

describe("explicit stored history provenance", () => {
  it("projects privateValidation in memory, including pending and failed original dry runs", async () => {
    const store = createMemoryRuntimeStore();
    const normal = await store.createPendingPublish({ accountId: "test-account", platform: "bluesky", text: "Test" });
    const pending = await store.createPendingPublish({ accountId: "fixture", platform: "bluesky", text: "Private", dryRun: true });
    const failed = await store.createPendingPublish({ accountId: "fixture", platform: "bluesky", text: "Private", dryRun: true });
    await store.markPublishFailed(failed.id, new Error("Temporary failure"));
    const history = await store.listPosts(200);
    expect(history.find(p => p.jobId === normal.id)?.privateValidation).toBe(false);
    expect(history.find(p => p.jobId === pending.id)?.privateValidation).toBe(true);
    expect(history.find(p => p.jobId === failed.id)?.privateValidation).toBe(true);
  });
  it("keeps a real stored Pinterest dry-run completion truthful after its Pin ID is cleared", async () => {
    const store = createMemoryRuntimeStore();
    const job = await store.createPendingPublish({ accountId: "fixture-board", platform: "pinterest", text: "Private", mediaUrls: ["https://fixture.invalid/image.jpg"], dryRun: true });
    await store.markPublishSucceeded(job.id, { ok: true, provider: "dry-run", providerPostId: "dry-run-fixture-id", status: "queued" });
    const post = (await store.listPosts(200)).find(p => p.jobId === job.id)!;
    expect(post.providerPostId).toBeNull(); expect(post.privateValidation).toBe(true);
    const { context: c } = harness();
    expect(c.postStatusSummary(post).title).toBe("Private validation · Not sent");
    expect(c.postStatusSummary(post).detail).toContain("validation is complete");
    expect(c.postFlightTimeline(post)).toContain("Private validation complete");
    expect(c.postFlightTimeline(post)).not.toContain("Provider accepted");
  });
  it("projects the same strict boolean provenance from durable rows without exposing requests", async () => {
    const rows = [
      { id: "normal", provider: "pending", original_request: { dryRun: "true" } },
      { id: "private", provider: "pending", original_request: { dryRun: true } },
      { id: "completed", provider: "dry-run", original_request: null },
    ].map(p => ({ ...p, account_id: "fixture", platform: "bluesky", status: "queued", media_urls: [] }));
    const store = createSupabaseRuntimeStore({ url: "https://fixture.supabase.co", serviceRoleKey: "synthetic", fetchImpl: vi.fn(async () => Response.json(rows)) });
    const history = await store.listPosts(200, ["synthetic-key"]);
    expect(history.map(p => p.privateValidation)).toEqual([false, true, true]);
    expect(history.every(p => !("original_request" in p))).toBe(true);
  });
});
