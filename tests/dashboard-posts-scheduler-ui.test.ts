import { readFileSync } from "node:fs";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";

const dashboardHtml = readFileSync(
  new URL("../src/dashboard/ui.html", import.meta.url),
  "utf8",
);

describe("dashboard Posts and scheduling UI", () => {
  it("loads a GREG handoff into Quick Publish for review without sending it", () => {
    const safeUrl = loadDashboardFunction<(value: string) => string>(
      "safeComposeHttpUrl",
    );
    const readHandoff = loadDashboardFunction<
      (params: URLSearchParams) => {
        text: string;
        source: string;
        sourceUrl: string;
        mediaUrl: string;
      } | null
    >("readComposeHandoff", { safeComposeHttpUrl: safeUrl });
    const handoff = readHandoff(
      new URLSearchParams({
        compose: "1",
        compose_source: "greg",
        compose_text: "A useful story\n\nhttps://press.gregzine.com/articles/useful",
        compose_url: "https://press.gregzine.com/articles/useful",
        compose_media: "https://images.example.com/useful.jpg",
      }),
    );
    expect(handoff).toMatchObject({
      source: "GREG",
      sourceUrl: "https://press.gregzine.com/articles/useful",
      mediaUrl: "https://images.example.com/useful.jpg",
    });

    const elements: Record<string, any> = {
      "quick-publish-text": { value: "" },
      "quick-publish-media-url": { value: "" },
      "quick-publish-timing": { value: "schedule" },
      "quick-publish-scheduled-at": { value: "2030-01-02T03:04" },
      "quick-publish-handoff-note": { hidden: true },
      "quick-publish-handoff-copy": { textContent: "" },
      "quick-publish-handoff-source": {
        href: "#",
        hidden: true,
        removeAttribute: vi.fn(),
      },
    };
    const applyHandoff = loadDashboardFunction<(value: typeof handoff) => boolean>(
      "applyComposeHandoff",
      {
        document: {
          getElementById(id: string) {
            return elements[id] ?? null;
          },
        },
      },
    );

    expect(applyHandoff(handoff)).toBe(true);
    expect(elements["quick-publish-text"].value).toContain("A useful story");
    expect(elements["quick-publish-media-url"].value).toBe(
      "https://images.example.com/useful.jpg",
    );
    expect(elements["quick-publish-timing"].value).toBe("now");
    expect(elements["quick-publish-scheduled-at"].value).toBe("");
    expect(elements["quick-publish-handoff-note"].hidden).toBe(false);
    expect(elements["quick-publish-handoff-copy"].textContent).toContain(
      "Nothing was sent automatically",
    );
    expect(dashboardHtml).toContain(
      "Draft loaded for review. Nothing has been published.",
    );
    expect(extractDashboardFunction("applyComposeHandoff")).not.toContain(
      "quickPublish(",
    );
  });

  it("rejects unsafe or empty composition handoffs", () => {
    const safeUrl = loadDashboardFunction<(value: string) => string>(
      "safeComposeHttpUrl",
    );
    const readHandoff = loadDashboardFunction<
      (params: URLSearchParams) => Record<string, string> | null
    >("readComposeHandoff", { safeComposeHttpUrl: safeUrl });

    expect(readHandoff(new URLSearchParams({ compose: "1" }))).toBeNull();
    expect(safeUrl("javascript:alert(1)")).toBe("");
    expect(safeUrl("https://press.gregzine.com/articles/safe")).toBe(
      "https://press.gregzine.com/articles/safe",
    );
  });

  it("converts a local Quick Publish time to the ISO scheduledAt sent to the API", () => {
    const timing = { value: "schedule" };
    const scheduledInput = { value: "2030-01-02T03:04" };
    const document = {
      getElementById(id: string) {
        if (id === "quick-publish-timing") return timing;
        if (id === "quick-publish-scheduled-at") return scheduledInput;
        return null;
      },
    };
    const scheduleValue = loadDashboardFunction<
      () => { ok: boolean; scheduledAt?: string }
    >("quickPublishScheduleValue", { document });

    expect(scheduleValue()).toEqual({
      ok: true,
      scheduledAt: new Date(scheduledInput.value).toISOString(),
    });
    expect(dashboardHtml).toContain("scheduledAt: schedule.scheduledAt");
  });

  it("forces Pinterest back to immediate publishing", () => {
    const scheduleOption = { value: "schedule", disabled: false };
    const timing = { value: "schedule", options: [scheduleOption] };
    const wrap = { style: { display: "block" } };
    const input = { min: "", value: "" };
    const note = { textContent: "" };
    const document = {
      getElementById(id: string) {
        return {
          "quick-publish-timing": timing,
          "quick-publish-scheduled-wrap": wrap,
          "quick-publish-scheduled-at": input,
          "quick-publish-schedule-note": note,
        }[id] ?? null;
      },
    };
    const updateButton = vi.fn();
    const updateTiming = loadDashboardFunction<() => void>(
      "updateQuickPublishTiming",
      {
        document,
        selectedQuickPublishConnection: () => ({ id: "pinterest-account" }),
        selectedQuickPublishPlatform: () => "pinterest",
        localDateTimeValue: () => "2030-01-02T03:04",
        updateQuickPublishButton: updateButton,
      },
    );

    updateTiming();

    expect(scheduleOption.disabled).toBe(true);
    expect(timing.value).toBe("now");
    expect(wrap.style.display).toBe("none");
    expect(note.textContent).toContain("immediate-only");
    expect(updateButton).toHaveBeenCalledOnce();
  });

  it("maps a LinkedIn Pages connection to the canonical publish platform", () => {
    const selectedPlatform = loadDashboardFunction<
      (connection: Record<string, string>) => string
    >("selectedQuickPublishPlatform", {
      quickPublishPlatform: (connection: Record<string, string>) =>
        connection.platform || connection.provider || "",
      connectionMatchesPublishingReviewMode: () => true,
    });

    expect(
      selectedPlatform({
        id: "linkedin-page-connection",
        provider: "linkedin-pages",
      }),
    ).toBe("linkedin");
    expect(
      selectedPlatform({
        id: "linkedin-member-connection",
        provider: "linkedin",
      }),
    ).toBe("linkedin");
  });

  it("distinguishes scheduled, provider-accepted, and published Quick Publish receipts", () => {
    const receipt = loadDashboardFunction<
      (
        platform: string,
        payload: Record<string, string>,
        scheduledAt: string | null,
      ) => { scheduled: boolean; message: string; toast: string }
    >("quickPublishReceipt", {
      providerLabel: (platform: string) =>
        platform === "twitter" ? "X / Twitter" : platform,
    });

    const scheduled = receipt(
      "twitter",
      { status: "scheduled", jobId: "job_1" },
      "2030-01-02T03:04:00.000Z",
    );
    expect(scheduled).toMatchObject({
      scheduled: true,
      toast: "X / Twitter scheduled",
    });
    expect(scheduled.message).toContain("Job: job_1");
    expect(scheduled.message).not.toContain("Publish id");

    const accepted = receipt(
      "twitter",
      {
        status: "queued",
        jobId: "job_accepted",
        providerPostId: "provider_receipt_1",
      },
      null,
    );
    expect(accepted).toMatchObject({
      scheduled: false,
      toast: "X / Twitter accepted",
    });
    expect(accepted.message).toContain("accepted the upload");
    expect(accepted.message).toContain("Provider receipt: provider_receipt_1");
    expect(accepted.message).not.toContain("published");

    const published = receipt(
      "twitter",
      {
        status: "published",
        jobId: "job_2",
        providerPostId: "post_2",
      },
      null,
    );
    expect(published).toMatchObject({
      scheduled: false,
      toast: "X / Twitter published",
    });
    expect(published.message).toContain("Publish id: post_2");
  });

  it("prepares unique Threads review proof without publishing", () => {
    const reviewText = loadDashboardFunction<(value: Date) => string>(
      "threadsReviewPostText",
    );
    expect(reviewText(new Date("2030-01-02T03:04:05.000Z"))).toBe(
      "Social Fanout Threads review proof · 2030-01-02 03:04:05 UTC",
    );

    const input = { value: "", focus: vi.fn() };
    const status = { textContent: "" };
    const updateQuickPublishButton = vi.fn();
    const prepare = loadDashboardFunction<(value: Date) => boolean>(
      "preparePublishingReviewText",
      {
        publishingReviewMode: "threads",
        document: {
          getElementById(id: string) {
            return {
              "quick-publish-text": input,
              "publishing-review-compose-status": status,
            }[id] ?? null;
          },
        },
        threadsReviewPostText: reviewText,
        updateQuickPublishButton,
      },
    );

    expect(prepare(new Date("2030-01-02T03:04:05.000Z"))).toBe(true);
    expect(input.value).toContain("2030-01-02 03:04:05 UTC");
    expect(status.textContent).toContain("explicit publish action");
    expect(updateQuickPublishButton).toHaveBeenCalledOnce();
    expect(input.focus).toHaveBeenCalledOnce();
    expect(extractDashboardFunction("preparePublishingReviewText")).not.toContain(
      "quickPublish(",
    );
  });

  it("renders receipt and native-profile handoffs for Threads review", () => {
    const profileUrl = loadDashboardFunction<
      (platform: string, connection: Record<string, unknown>) => string
    >("publishingReviewProfileUrl", {
      quickPublishPlatform: (connection: Record<string, string>) =>
        connection.platform || connection.provider || "",
      safeExternalUrl: (value: string) =>
        value.startsWith("https://") ? value : "",
    });
    expect(
      profileUrl("threads", {
        platform: "threads",
        profile: {
          profileUrl: "https://www.threads.net/@musenexus.studio",
        },
      }),
    ).toBe("https://www.threads.net/@musenexus.studio");
    expect(
      profileUrl("threads", {
        platform: "threads",
        profile: { profileUrl: "javascript:alert(1)" },
      }),
    ).toBe("");
    expect(
      profileUrl("threads", {
        platform: "instagram",
        profile: {
          profileUrl: "https://www.instagram.com/musenexus.studio/",
        },
      }),
    ).toBe("");

    const receiptActions = { hidden: true, innerHTML: "" };
    const clearPublishingReviewReceiptActions = vi.fn();
    const render = loadDashboardFunction<
      (
        platform: string,
        payload: Record<string, string>,
        connection: Record<string, unknown>,
      ) => boolean
    >("renderPublishingReviewReceiptActions", {
      document: {
        getElementById(id: string) {
          return id === "publishing-review-receipt-actions"
            ? receiptActions
            : null;
        },
      },
      publishingReviewMode: "threads",
      clearPublishingReviewReceiptActions,
      publishingReviewProfileUrl: () =>
        "https://www.threads.net/@musenexus.studio",
      providerLabel: () => "Threads",
      esc: (value: unknown) => String(value),
    });

    expect(
      render(
        "threads",
        {
          status: "published",
          jobId: "job_review_1",
          providerPostId: "thread_review_1",
        },
        {
          platform: "threads",
          profile: {
            profileUrl: "https://www.threads.net/@musenexus.studio",
          },
        },
      ),
    ).toBe(true);
    expect(receiptActions.hidden).toBe(false);
    expect(receiptActions.innerHTML).toContain("Terminal publishing proof ready");
    expect(receiptActions.innerHTML).toContain("job_review_1");
    expect(receiptActions.innerHTML).toContain("thread_review_1");
    expect(receiptActions.innerHTML).toContain("Open durable receipt");
    expect(receiptActions.innerHTML).toContain(
      "https://www.threads.net/@musenexus.studio",
    );
    expect(receiptActions.innerHTML).toContain(
      "does not invent a permalink from an opaque provider id",
    );
    expect(clearPublishingReviewReceiptActions).not.toHaveBeenCalled();
  });

  it("filters Posts by status and searchable review fields", () => {
    const matches = loadDashboardFunction<
      (
        post: Record<string, string>,
        search: string,
        status: string,
        postStatus: string,
        accountLabel: string,
      ) => boolean
    >("postMatchesReviewFilters");
    const post = {
      text: "Launch recap",
      platform: "linkedin",
      provider: "linkedin",
      providerPostId: "urn:li:share:123",
      jobId: "job_123",
    };

    expect(matches(post, "launch", "all", "published", "Muse LinkedIn")).toBe(
      true,
    );
    expect(matches(post, "muse", "all", "published", "Muse LinkedIn")).toBe(
      true,
    );
    expect(
      matches(post, "job_123", "scheduled", "published", "Muse LinkedIn"),
    ).toBe(false);
    expect(
      matches(post, "missing", "published", "published", "Muse LinkedIn"),
    ).toBe(false);
  });

  it("maps only deterministic provider receipts to native links", () => {
    const nativePostUrl = loadDashboardFunction<
      (post: Record<string, string>) => string
    >("nativePostUrl");

    expect(
      nativePostUrl({ platform: "twitter", providerPostId: "123456" }),
    ).toBe("https://x.com/i/web/status/123456");
    expect(
      nativePostUrl({
        platform: "linkedin",
        providerPostId: "urn:li:share:123456",
      }),
    ).toBe(
      "https://www.linkedin.com/feed/update/urn:li:share:123456/",
    );
    expect(
      nativePostUrl({ platform: "youtube", providerPostId: "video_123" }),
    ).toBe("https://www.youtube.com/watch?v=video_123");
    expect(
      nativePostUrl({ platform: "reddit", providerPostId: "t3_ab12cd" }),
    ).toBe("https://www.reddit.com/comments/ab12cd/");
    expect(
      nativePostUrl({
        platform: "facebook",
        status: "published",
        providerPostId: "123_456",
      }),
    ).toBe("https://www.facebook.com/123/posts/456");
    expect(
      nativePostUrl({
        platform: "bluesky",
        providerPostId: "at://did:plc:abc/app.bsky.feed.post/3kxyz",
      }),
    ).toBe("https://bsky.app/profile/did%3Aplc%3Aabc/post/3kxyz");
    expect(
      nativePostUrl({
        platform: "threads",
        providerPostId: "provider-id-only",
      }),
    ).toBe("");
    expect(
      nativePostUrl({
        platform: "instagram",
        providerPostId: "http://unsafe.example/post",
      }),
    ).toBe("");
    expect(
      nativePostUrl({
        platform: "instagram",
        providerPostId: "https://provider.example/post",
      }),
    ).toBe("https://provider.example/post");
  });

  it("shows real text and photo posts instead of blank or misclassified media tiles", () => {
    const esc = (value: unknown) => String(value).replaceAll("<", "&lt;").replaceAll('"', "&quot;");
    const render = loadDashboardFunction<(post: Record<string, unknown>) => string>("renderPostPreview", { esc, PLATFORM_SVGS: {} });
    expect(render({ platform: "tiktok", mediaUrls: ["https://media.example/photo.jpg?x=1"] })).toContain("<img");
    expect(render({ platform: "tiktok", mediaUrls: ["https://media.example/photo.jpg?x=1"] })).not.toContain("<video");
    const text = render({ text: "My real post <not markup>", mediaUrls: [] });
    expect(text).toContain("My real post &lt;not markup>");
    expect(text).not.toContain("<not markup>");
    expect(render({})).toContain("No media saved with this receipt");
    expect(render({ mediaUrls: ["javascript:alert(1)"] })).not.toContain("src=");
  });

  it("keeps a visible video prompt until playback starts, without autoplay", () => {
    const render = loadDashboardFunction<(post: Record<string, unknown>) => string>("renderPostPreview", { esc: String, PLATFORM_SVGS: {} });
    const html = render({ platform: "instagram", mediaUrls: ["https://media.example/real.mp4"] });
    expect(html).toContain("<video controls playsinline");
    expect(html).toContain("Press play to see your video");
    // A dark first frame must not replace the prompt with a black-looking card.
    expect(html).toContain('onplaying="revealPostVideoFrame(this)"');
    expect(html).not.toContain("onloadeddata");
    expect(html).not.toContain("autoplay");
    expect(render({ mediaUrls: ["https://media.example/real.mp4?thumbnail=cover.jpg"] })).toContain("<video");
    expect(render({ platform: "tiktok", mediaUrls: ["https://media.example/real.jpg?source=clip.mp4"] })).toContain("<img");
    const hint = { hidden: false };
    const reveal = loadDashboardFunction<(video: unknown) => void>("revealPostVideoFrame");
    reveal({ closest: () => ({ querySelector: () => hint }) });
    expect(hint.hidden).toBe(true);
    expect(() => reveal({ closest: () => null })).not.toThrow();
  });

  it("shows a loading label under images and fails empty images visibly", () => {
    const render = loadDashboardFunction<(post: Record<string, unknown>) => string>("renderPostPreview", { esc: String, PLATFORM_SVGS: {} });
    const html = render({ platform: "facebook", mediaUrls: ["https://media.example/photo.png"] });
    expect(html.indexOf("Loading preview…")).toBeLessThan(html.indexOf("<img"));
    expect(html).toContain('onload="settlePostPreviewImage(this)"');
    const previewCss = dashboardHtml.slice(dashboardHtml.indexOf(".post-review-preview img,"), dashboardHtml.indexOf(".post-review-loading {"));
    expect(previewCss).toContain("background: transparent;");
    expect(previewCss).not.toContain("#000");

    const label = { remove: vi.fn() };
    const preview = { innerHTML: "", querySelector: () => label };
    const handlePostPreviewError = vi.fn();
    const settle = loadDashboardFunction<(image: unknown) => void>("settlePostPreviewImage", { handlePostPreviewError });
    const image = (naturalWidth: number) => ({ naturalWidth, closest: () => preview });
    settle(image(640));
    expect(label.remove).toHaveBeenCalledOnce();
    expect(handlePostPreviewError).not.toHaveBeenCalled();
    const empty = image(0);
    settle(empty);
    expect(handlePostPreviewError).toHaveBeenCalledWith(empty);
  });

  it("falls back from an on-screen image whose host never answers", () => {
    vi.useFakeTimers();
    try {
      let onIntersect: (entries: unknown[], observer: unknown) => void = () => {};
      const observer = { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
      class FakeObserver {
        constructor(callback: typeof onIntersect) { onIntersect = callback; return observer; }
      }
      const handlePostPreviewError = vi.fn();
      const watch = loadDashboardFunction<(root: unknown) => void>("watchPostPreviewImages", {
        handlePostPreviewError,
        POST_PREVIEW_TIMEOUT_MS: 10000,
        postPreviewObserver: null,
        IntersectionObserver: FakeObserver,
      });
      const hanging = { complete: false };
      const loaded = { complete: false };
      const offscreen = { complete: false };
      const done = { complete: true };
      watch({ querySelectorAll: () => [hanging, loaded, offscreen, done] });
      expect(observer.observe).toHaveBeenCalledTimes(3);

      onIntersect([{ isIntersecting: true, target: hanging }, { isIntersecting: true, target: loaded }, { isIntersecting: false, target: offscreen }], observer);
      vi.advanceTimersByTime(9999);
      loaded.complete = true;
      expect(handlePostPreviewError).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(handlePostPreviewError).toHaveBeenCalledOnce();
      expect(handlePostPreviewError.mock.calls[0][0]).toBe(hanging);
      expect(observer.unobserve.mock.calls.map(([target]) => target)).toEqual([hanging, loaded]);
      expect(observer.unobserve.mock.calls.some(([target]) => target === offscreen)).toBe(false);
      expect(dashboardHtml).toContain('].join("");\n        watchPostPreviewImages(el);');
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders explicit media failure and long-caption review controls", () => {
    expect(dashboardHtml).toContain('onerror="handlePostPreviewError(this)"');
    expect(dashboardHtml).toContain("Preview unavailable");
    expect(dashboardHtml).toContain("Show full caption");
    expect(dashboardHtml).toContain(
      '<option value="action_required">Action required</option>',
    );
    expect(dashboardHtml).toContain(".post-status.action_required");
    expect(dashboardHtml).toContain("@media (max-width: 760px)");
  });

  it("ships the grouped agenda, Flight Deck, templates, forecast, and reduced-motion polish", () => {
    expect(dashboardHtml).toContain("Post Flight Deck");
    expect(dashboardHtml).toContain("Next seven days");
    expect(dashboardHtml).toContain("Needs attention");
    expect(dashboardHtml).toContain("Published & retained");
    expect(dashboardHtml).toContain("Copy REST");
    expect(dashboardHtml).toContain("Copy MCP");
    expect(dashboardHtml).toContain("Reusable template");
    expect(dashboardHtml).toContain("Capacity forecast:");
    expect(dashboardHtml).toContain("Destination health");
    expect(dashboardHtml).toContain("@media (prefers-reduced-motion: reduce)");
    expect(dashboardHtml).toContain("grid-template-columns: repeat(3");
  });

  it("uses a non-blocking two-click schedule cancellation instead of a native browser dialog", () => {
    const firstButton = {
      dataset: { cancelJob: "job_1" } as Record<string, string>,
      textContent: "Cancel",
      disabled: false,
      classList: { add: vi.fn(), remove: vi.fn() },
    };
    const deckButton = {
      dataset: { cancelJob: "job_1" } as Record<string, string>,
      textContent: "Cancel schedule",
      disabled: false,
      classList: { add: vi.fn(), remove: vi.fn() },
    };
    const timers = new Map();
    const toast = vi.fn();
    const buttons = [firstButton, deckButton];
    const scheduledCancelButtons = () => buttons;
    const resetScheduledCancelButtons = vi.fn();
    const armCancellation = loadDashboardFunction<
      (jobId: string, trigger: typeof firstButton) => boolean
    >("armScheduledCancellation", {
      scheduledCancelButtons,
      scheduledCancelResetTimers: timers,
      clearTimeout: vi.fn(),
      setTimeout: vi.fn(() => 1),
      resetScheduledCancelButtons,
      SCHEDULED_CANCEL_CONFIRM_MS: 8_000,
      toast,
    });

    expect(armCancellation("job_1", firstButton)).toBe(false);
    expect(firstButton.textContent).toBe("Confirm cancel");
    expect(deckButton.textContent).toBe("Confirm cancel");
    expect(firstButton.dataset.cancelDefaultLabel).toBe("Cancel");
    expect(deckButton.dataset.cancelDefaultLabel).toBe("Cancel schedule");
    expect(toast).toHaveBeenCalledWith(
      "Click Confirm cancel to stop this scheduled post",
    );
    expect(armCancellation("job_1", firstButton)).toBe(true);

    const cancelSource = extractDashboardFunction("cancelScheduledJob");
    expect(cancelSource).not.toContain("window.confirm");
    expect(cancelSource).toContain("AbortController");
    expect(cancelSource).toContain("SCHEDULED_CANCEL_REQUEST_TIMEOUT_MS");
    expect(dashboardHtml).toContain('data-cancel-job="${esc(post.jobId');
  });

  it("compiles the full dashboard script after Flight Deck wiring", () => {
    const start = dashboardHtml.indexOf("<script>");
    const end = dashboardHtml.indexOf("</script>", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(() =>
      new Function(dashboardHtml.slice(start + "<script>".length, end)),
    ).not.toThrow();
  });

  it("builds local-day schedule keys and honest terminal receipt summaries", () => {
    const localDayKey = loadDashboardFunction<(value: string | Date) => string>(
      "localDayKey",
    );
    const sample = new Date(2030, 0, 2, 3, 4, 0);
    expect(localDayKey(sample)).toBe("2030-01-02");

    const statusSummary = loadDashboardFunction<
      (post: Record<string, unknown>) => {
        title: string;
        detail: string;
      }
    >("postStatusSummary");
    expect(statusSummary({ status: "queued" }).title).toContain("not yet confirmed");
    expect(statusSummary({ status: "published" }).title).toContain("Published");
    expect(
      statusSummary({
        status: "failed",
        canReplay: true,
        errorAction: "Transient failure — retry shortly.",
      }),
    ).toMatchObject({
      title: "Failed · review before retrying",
      detail: "Transient failure — retry shortly.",
    });
  });

  it("copies reproducible automation without embedding a real API key", () => {
    const payload = loadDashboardFunction<
      (
        post: Record<string, unknown>,
        scheduledAt: string | null,
      ) => Record<string, unknown>
    >("postAutomationPayload");
    const post = {
      platform: "linkedin",
      accountId: "connection_123",
      text: "Ship from the agenda.",
      mediaUrls: [],
    };
    expect(payload(post, "2030-01-02T03:04:00.000Z")).toMatchObject({
      ...post,
      scheduledAt: "2030-01-02T03:04:00.000Z",
    });

    const restSnippet = loadDashboardFunction<
      (post: Record<string, unknown>) => string
    >("postRestSnippet", { postAutomationPayload: payload, postHasRecognizedFacebookVideo: loadDashboardFunction("postHasRecognizedFacebookVideo", {dashboardConnections: []}) });
    expect(restSnippet(post)).toContain("$SOCIALFANOUT_API_KEY");
    expect(restSnippet(post)).toContain("connection_123");
    expect(restSnippet(post)).not.toContain("spk_");
  });
});

function validationPost(overrides: Record<string, unknown> = {}) {
  return {
    jobId: "job_private_validation",
    provider: "dry-run",
    providerPostId: "dryrun_job_private_validation",
    platform: "youtube",
    accountId: "connection_fixture",
    text: "Private fixture",
    mediaUrls: [],
    status: "queued",
    createdAt: "2030-01-02T03:04:00.000Z",
    updatedAt: "2030-01-02T03:04:00.000Z",
    ...overrides,
  };
}

function postReviewHarness(posts: Array<Record<string, unknown>>) {
  const elements: Record<string, any> = {
    "posts-list": { innerHTML: "" },
    "posts-count": { textContent: "" },
    "posts-search": { value: "" },
    "posts-status-filter": { value: "all" },
    "posts-upcoming": { innerHTML: "" },
    "post-flight-deck": { innerHTML: "" },
  };
  const dependencies: Record<string, any> = {
    document: { getElementById: (id: string) => elements[id] ?? null },
    postReviewState: {
      posts,
      selectedDay: "",
      metricsByJobId: new Map(),
      unavailableByJobId: new Map(),
    },
    dashboardConnections: [],
    celebratedPostIds: new Set(),
    replayReviewRequiredJobIds: new Set(),
    replayConfirmedReceipts: new Map(),
    REPLAY_REVIEW_REQUIRED_MESSAGE: "Retry outcome unconfirmed. Review the native destination and original receipt.",
    PLATFORM_SVGS: {},
    esc: (value: unknown) => String(value),
    providerLabel: (value: string) => value,
    connectionLabel: () => "Fixture account",
    renderPostPreview: () => "",
    watchPostPreviewImages: () => {},
  };
  for (const name of [
    "localDayKey", "postMatchesReviewFilters", "nativePostUrl", "postAccountName", "nativePostUrlResolvable", "postMetric",
    "renderPostMetrics", "renderPostCaption", "postStatusSummary",
    "postFlightTimeline", "postHasRecognizedFacebookVideo", "postAutomationPayload", "postRestSnippet",
    "postMcpSnippet", "renderPostReviewCard", "renderPostReviewGroup",
    "renderUpcomingRail", "renderPostReviewFeed", "renderPostFlightDeck",
  ]) {
    dependencies[name] = loadDashboardFunction(name, dependencies);
  }
  return { elements, functions: dependencies };
}

function receiptDraftHarness(connections: Array<{ id: string; platform: string }>) {
  let selectedId = connections[0]?.id || "";
  const elements: Record<string, any> = {
    "quick-publish-connection": {
      get value() { return selectedId; },
      set value(id: string) {
        selectedId = connections.some((connection) => connection.id === id) ? id : "";
      },
    },
    "quick-publish-submit": { disabled: false, textContent: "Publish" },
    "quick-publish-text": { value: "Previous draft", focus: vi.fn() },
    "quick-publish-media-url": { value: "" },
    "quick-publish-subject": { value: "" },
    "quick-publish-timing": { value: "now", options: [{ value: "now" }, { value: "schedule" }] },
    "quick-publish-scheduled-at": { value: "", min: "" },
  };
  const dependencies: Record<string, any> = {
    document: { getElementById: (id: string) => elements[id] ?? null },
    dashboardConnections: connections,
    postReviewState: { posts: [validationPost()] },
    publishingReviewMode: "",
    providerLabel: (value: string) => value,
    closePostFlightDeck: vi.fn(),
    selectSection: vi.fn(),
    quickPublish: vi.fn(),
    toast: vi.fn(),
  };
  for (const name of [
    "quickPublishPlatform", "connectionMatchesPublishingReviewMode",
    "selectedQuickPublishPlatform", "selectedQuickPublishConnection",
    "localDateTimeValue", "quickPublishScheduleValue", "updateQuickPublishButton",
    "updateQuickPublishTiming", "updateQuickPublishTarget", "applyTemplate", "usePostAsDraft",
  ]) {
    dependencies[name] = loadDashboardFunction(name, dependencies);
  }
  return { elements, functions: dependencies };
}

describe("private validation receipt boundary", () => {
  it("keeps selected-key history searchable with a visible original receipt", () => {
    expect(dashboardHtml).toContain('id="posts-history-scope" aria-label="Publishing key history" onchange="loadPosts()"');
    expect(dashboardHtml).toContain('<option value="all">All my publishing keys</option>');
    expect(dashboardHtml).toContain('value="selected">Selected publishing key</option>');
    const original = validationPost({ jobId: "job_original", provider: "meta", platform: "facebook", text: "Original approved launch", status: "failed", providerPostId: null, originalPageId: "page_original", canManualReplay: true });
    const { elements, functions } = postReviewHarness([validationPost({ jobId: "job_newer" }), original]);
    elements["posts-search"].value = "Original approved launch";
    functions.renderPostReviewFeed();
    expect(elements["posts-list"].innerHTML).toContain("job_original");
    expect(elements["posts-list"].innerHTML).toContain("Open receipt");
    expect(elements["posts-list"].innerHTML).not.toContain("job_newer");
    functions.renderPostFlightDeck(original);
    expect(elements["post-flight-deck"].innerHTML).toContain("Original Facebook Page page_original");
    expect(elements["post-flight-deck"].innerHTML).toContain("Retry after repair");
  });

  it("offers separate manual repair review while preserving automatic retry and validation controls", () => {
    const { elements, functions } = postReviewHarness([]);
    const post = validationPost({ provider: "meta", platform: "facebook", status: "failed", canReplay: false, canManualReplay: true, originalPageId: "page_original", providerPostId: null });
    functions.renderPostFlightDeck(post);
    expect(elements["post-flight-deck"].innerHTML).toContain("Retry after repair");
    expect(elements["post-flight-deck"].innerHTML).toContain("Original Facebook Page page_original");
    expect(elements["post-flight-deck"].innerHTML).not.toContain("Retry safely");
    functions.renderPostFlightDeck({ ...post, canReplay: true });
    expect(elements["post-flight-deck"].innerHTML).toContain("Retry safely");
    expect(elements["post-flight-deck"].innerHTML).not.toContain("Retry after repair");
    functions.renderPostFlightDeck({ ...post, canManualReplay: false, originalPageId: null });
    expect(elements["post-flight-deck"].innerHTML).not.toContain("Retry after repair");
    expect(elements["post-flight-deck"].innerHTML).toContain("Original Facebook Page unavailable");
    functions.renderPostFlightDeck({ ...post, provider: "dry-run" });
    expect(elements["post-flight-deck"].innerHTML).not.toMatch(/Retry after repair|Retry safely/);
    functions.renderPostFlightDeck({ ...post, providerPostId: "page_original_post_existing" });
    expect(elements["post-flight-deck"].innerHTML).not.toContain("Retry after repair");
    functions.replayReviewRequiredJobIds.add(post.jobId);
    for (const canReplay of [true, false]) {
      functions.renderPostFlightDeck({ ...post, canReplay });
      expect(elements["post-flight-deck"].innerHTML).not.toMatch(/Retry after repair|Retry safely/);
      expect(elements["post-flight-deck"].innerHTML).toContain("Retry needs review");
      expect(elements["post-flight-deck"].innerHTML).toContain("Retry outcome unconfirmed");
    }
    functions.replayReviewRequiredJobIds.clear();
    functions.replayConfirmedReceipts.set(post.jobId, { status: "published", providerPostId: "page_original_post_confirmed", updatedAt: "2030-01-02T03:05:00.000Z" });
    functions.renderPostFlightDeck({ ...post, canReplay: true });
    expect(elements["post-flight-deck"].innerHTML).not.toMatch(/Retry after repair|Retry safely/);
    expect(elements["post-flight-deck"].innerHTML).toContain("Published");
    expect(elements["post-flight-deck"].innerHTML).toContain("page_original_post_confirmed");
  });

  it.each(["published", "failed", "action_required"])("keeps newer %s history visible after a queued replay receipt", (status) => {
    const { elements, functions } = postReviewHarness([]);
    const post = validationPost({ provider: "meta", platform: "facebook", status, canReplay: true, canManualReplay: true, providerPostId: "page_original_newer_receipt", updatedAt: "2030-01-02T03:06:00.000Z" });
    functions.replayConfirmedReceipts.set(post.jobId, { status: "queued", providerPostId: "page_original_queued_receipt", updatedAt: "2030-01-02T03:05:00.000Z" });
    functions.renderPostFlightDeck(post);
    const deck = elements["post-flight-deck"].innerHTML;
    expect(deck).toContain(functions.postStatusSummary(post).title);
    expect(deck).toContain("page_original_newer_receipt");
    expect(deck).not.toContain("page_original_queued_receipt");
    expect(deck).not.toMatch(/Retry after repair|Retry safely/);
  });

  it.each([undefined, "invalid"])("keeps history presentation and send latch when cached time is %s", (updatedAt) => {
    const { elements, functions } = postReviewHarness([]);
    const post = validationPost({ provider: "meta", status: "published", providerPostId: "newer_receipt" });
    functions.replayConfirmedReceipts.set(post.jobId, { status: "queued", providerPostId: "older_receipt", updatedAt });
    functions.renderPostFlightDeck(post);
    expect(elements["post-flight-deck"].innerHTML).toContain("Published");
    expect(elements["post-flight-deck"].innerHTML).not.toContain("older_receipt");
    expect(elements["post-flight-deck"].innerHTML).not.toMatch(/Retry after repair|Retry safely/);
  });

  it("retains the authoritative provider marker through the Posts and job APIs", async () => {
    const publishPost = vi.fn();
    const apiKeyStore = createMemoryApiKeyStore();
    const owner = await apiKeyStore.create("Private validation fixture", undefined, {
      billing: { plan: "builder", status: "active", source: "stripe" },
    });
    const app = createApp({
      apiKeys: [],
      apiKeyStore,
      adapter: { listAccounts: async () => [], publishPost },
    });
    const result = await request(app)
      .post("/v1/publish")
      .set("x-api-key", owner.key)
      .send({
        accountId: "fixture-account", platform: "instagram", text: "Private fixture",
        mediaUrls: [], scheduledAt: null, dryRun: true,
      })
      .expect(202);
    const feed = await request(app)
      .get("/dashboard/api/posts")
      .set("x-api-key", owner.key)
      .expect(200);
    const job = await request(app)
      .get(`/v1/jobs/${result.body.jobId}`)
      .set("x-api-key", owner.key)
      .expect(200);

    expect(feed.body.posts[0]).toMatchObject({
      jobId: result.body.jobId, provider: "dry-run", status: "queued", canReplay: false,
    });
    expect(job.body.job).toMatchObject({ provider: "dry-run", status: "queued" });
    expect(publishPost).not.toHaveBeenCalled();
  });

  it("separates validations from upcoming and published groups using only the provider marker", () => {
    const posts = [
      validationPost(),
      validationPost({ jobId: "job_real_queued", provider: "youtube", providerPostId: "real_queued", text: "dry-run Private validation", status: "queued" }),
      validationPost({ jobId: "job_real_scheduled", provider: "youtube", providerPostId: null, status: "scheduled" }),
      validationPost({ jobId: "job_real_published", provider: "youtube", providerPostId: "real_published", status: "published" }),
    ];
    const { elements, functions } = postReviewHarness(posts);
    functions.renderPostReviewFeed();
    const groups = elements["posts-list"].innerHTML.split("<section");
    const next = groups.find((group: string) => group.includes('posts-group-title">Next '));
    const validations = groups.find((group: string) => group.includes('posts-group-title">Private validations '));
    const recent = groups.find((group: string) => group.includes('posts-group-title">Published & retained '));

    expect(next).toContain("job_real_queued");
    expect(next).toContain("job_real_scheduled");
    expect(next).not.toContain("job_private_validation");
    expect(recent).toContain("job_real_published");
    expect(validations).toContain("job_private_validation");
    expect(validations).toContain("Private validation · Not sent");
    expect(validations).not.toContain("job_real_");

    elements["posts-status-filter"].value = "queued";
    functions.renderPostReviewFeed();
    expect(elements["posts-list"].innerHTML).toContain("job_real_queued");
    expect(elements["posts-list"].innerHTML).not.toContain("job_private_validation");
    elements["posts-status-filter"].value = "private_validation";
    functions.renderPostReviewFeed();
    expect(elements["posts-list"].innerHTML).toContain("job_private_validation");
    expect(elements["posts-list"].innerHTML).not.toContain("job_real_");
  });

  it("never counts a marked validation on the schedule rail", () => {
    const scheduledAt = new Date(Date.now() + 86_400_000).toISOString();
    const { elements, functions } = postReviewHarness([
      validationPost({ status: "scheduled", scheduledAt }),
      validationPost({ jobId: "job_real", provider: "youtube", status: "scheduled", scheduledAt }),
    ]);
    functions.renderUpcomingRail();
    expect(elements["posts-upcoming"].innerHTML).toContain("<strong>1</strong>");
    expect(elements["posts-upcoming"].innerHTML).not.toContain("<strong>2</strong>");
  });

  it("renders a complete not-sent receipt without provider acceptance or engagement expectations", () => {
    const post = validationPost({
      canReplay: true,
      status: "scheduled",
      scheduledAt: "2030-01-03T03:04:00Z",
      providerPostId: "https://www.youtube.com/watch?v=live_looking_fixture",
      retryCount: 2,
    });
    const { elements, functions } = postReviewHarness([post]);
    functions.renderPostFlightDeck(post);
    const deck = elements["post-flight-deck"].innerHTML;
    expect(deck).toContain("Private validation · Not sent");
    expect(deck).toContain("will not publish automatically");
    expect(deck).toContain("Validation timeline");
    expect(deck).toContain("Private validation complete");
    expect(deck).toContain("Engagement: Not applicable");
    expect(deck).toContain("Copied requests preserve dryRun: true");
    expect(deck).not.toMatch(/Accepted; final|Provider accepted|Terminal delivery is being reconciled|Retry safely|View native post|Cancel schedule|2 replays/);
    expect(deck).not.toContain("Provider dryrun_");
    const card = functions.renderPostReviewCard(post);
    expect(card).toContain('data-post-status="private_validation"');
    expect(card).not.toMatch(/data-cancel-job|post-native-link|Scheduled /);
  });

  it("does not show native links or native metrics for marked validation receipts", () => {
    const { functions } = postReviewHarness([]);
    for (const providerPostId of ["dryrun_job_fixture", "https://example.com/post", "123456"]) {
      expect(functions.nativePostUrl(validationPost({ providerPostId }))).toBe("");
    }
    const metrics = functions.renderPostMetrics(
      validationPost({ status: "published" }),
      { source: "fixture", metrics: { likes: 99 } },
      { code: "provider_metrics_not_supported", message: "Fixture" },
    );
    expect(metrics).toContain("nothing was sent");
    expect(metrics).not.toMatch(/99|Likes|live snapshot|Awaiting|temporarily unavailable/);
  });

  it("preserves dryRun true in both copied formats without changing real publish payloads", () => {
    const { functions } = postReviewHarness([]);
    const post = validationPost();
    const expected = { platform: post.platform, accountId: post.accountId, text: post.text, mediaUrls: [], dryRun: true };
    const rest = functions.postRestSnippet(post);
    const mcp = functions.postMcpSnippet(post);
    expect(JSON.parse(rest.split("<<'JSON'\n")[1].split("\nJSON")[0])).toEqual(expected);
    expect(JSON.parse(mcp.split("\n").slice(1).join("\n"))).toEqual(expected);
    expect(rest).toContain("$SOCIALFANOUT_API_KEY");
    const real = functions.postAutomationPayload({ ...post, provider: "youtube" }, null);
    expect(real).not.toHaveProperty("dryRun");
    expect(post).not.toHaveProperty("dryRun");
  });

  it.each([false, true])("keeps cloning a validation as a review-only draft (schedule: %s)", (schedule) => {
    const { elements, functions } = receiptDraftHarness([
      { id: "another_youtube", platform: "youtube" },
      { id: "connection_fixture", platform: "youtube" },
    ]);
    functions.usePostAsDraft("job_private_validation", schedule);
    expect(elements["quick-publish-connection"].value).toBe("connection_fixture");
    expect(functions.selectedQuickPublishConnection()?.id).toBe("connection_fixture");
    expect(elements["quick-publish-timing"].value).toBe(schedule ? "schedule" : "now");
    expect(elements["quick-publish-text"].value).toBe("Private fixture");
    expect(elements["quick-publish-submit"].disabled).toBe(false);
    expect(functions.toast).toHaveBeenCalledWith(expect.stringContaining("Nothing sent; review before explicitly publishing"), "success");
    expect(functions.quickPublish).not.toHaveBeenCalled();
  });

  it.each([
    { platform: "youtube", schedule: false },
    { platform: "youtube", schedule: true },
    { platform: "linkedin", schedule: false },
    { platform: "linkedin", schedule: true },
  ])("clears a missing receipt destination instead of using prior $platform account (schedule: $schedule)", ({ platform, schedule }) => {
    const { elements, functions } = receiptDraftHarness([{ id: "another_account", platform }]);
    functions.usePostAsDraft("job_private_validation", schedule);
    expect(elements["quick-publish-connection"].value).toBe("");
    expect(functions.selectedQuickPublishConnection()).toBeUndefined();
    expect(elements["quick-publish-submit"].disabled).toBe(true);
    expect(elements["quick-publish-text"].value).toBe("Private fixture");
    expect(functions.toast).toHaveBeenCalledWith(
      "Validation copied to a draft. Nothing sent; reconnect its destination before publishing or scheduling.", "error",
    );
    expect(functions.quickPublish).not.toHaveBeenCalled();
  });

  it("also requires the original destination when cloning a real publishing receipt", () => {
    const { elements, functions } = receiptDraftHarness([{ id: "another_account", platform: "youtube" }]);
    functions.postReviewState.posts[0].provider = "youtube";
    functions.usePostAsDraft("job_private_validation", false);
    expect(elements["quick-publish-connection"].value).toBe("");
    expect(elements["quick-publish-submit"].disabled).toBe(true);
    expect(functions.toast).toHaveBeenCalledWith("Draft loaded — reconnect its destination before publishing", "error");
    expect(functions.quickPublish).not.toHaveBeenCalled();
  });

  it("preserves the same-platform fallback for generic saved templates", () => {
    const { elements, functions } = receiptDraftHarness([
      { id: "prior_linkedin", platform: "linkedin" },
      { id: "another_youtube", platform: "youtube" },
    ]);
    const matched = functions.applyTemplate({ connectionId: "missing_original", platform: "youtube", text: "Saved template" });
    expect(matched).toBe(true);
    expect(elements["quick-publish-connection"].value).toBe("another_youtube");
    expect(elements["quick-publish-submit"].disabled).toBe(false);
    expect(functions.quickPublish).not.toHaveBeenCalled();
  });

  it("preserves unmatched generic template behavior without changing the selected account", () => {
    const { elements, functions } = receiptDraftHarness([{ id: "prior_linkedin", platform: "linkedin" }]);
    const matched = functions.applyTemplate({ connectionId: "missing_original", platform: "youtube", text: "Saved template" });
    expect(matched).toBe(false);
    expect(elements["quick-publish-connection"].value).toBe("prior_linkedin");
    expect(functions.quickPublish).not.toHaveBeenCalled();
  });
});

describe("post account and native link labels", () => {
  it("names the Facebook Page the post targeted, not the connection's default Page", () => {
    const postAccountName = loadDashboardFunction<(post: Record<string, unknown>, connection?: Record<string, unknown>) => string>(
      "postAccountName",
      { connectionLabel: (connection: { profile?: { title?: string }; id: string }) => (connection.profile?.title || "Connection") + " · " + connection.id },
    );
    const connection = { id: "conn", profile: { title: "Sample Signal" }, pages: [{ id: "1", name: "Sample Signal" }, { id: "2", name: "Muse Nexus" }] };
    expect(postAccountName({ platform: "facebook", originalPageId: "2" }, connection)).toBe("Muse Nexus");
    expect(postAccountName({ platform: "facebook", originalPageId: "9" }, connection)).toBe("Sample Signal");
    expect(postAccountName({ platform: "instagram", originalPageId: "2" }, connection)).toBe("Sample Signal");
    expect(postAccountName({ platform: "facebook" })).toBe("");
  });
  it("offers a looked-up native link only for published Instagram and Threads media ids", () => {
    const resolvable = loadDashboardFunction<(post: Record<string, unknown>) => boolean>("nativePostUrlResolvable");
    expect(resolvable({ platform: "instagram", status: "published", providerPostId: "17900000000000001" })).toBe(true);
    expect(resolvable({ platform: "threads", status: "published", providerPostId: "17900000000000003" })).toBe(true);
    expect(resolvable({ platform: "instagram", status: "action_required", providerPostId: "1" })).toBe(false);
    expect(resolvable({ platform: "instagram", status: "published", providerPostId: "" })).toBe(false);
    expect(resolvable({ platform: "facebook", status: "published", providerPostId: "1" })).toBe(false);
    expect(resolvable({ provider: "dry-run", platform: "instagram", status: "published", providerPostId: "1" })).toBe(false);
  });
});

function loadDashboardFunction<T>(
  name: string,
  dependencies: Record<string, unknown> = {},
): T {
  const shared = ["isPrivateValidationPost", "postHistoryDate", "postHistoryOrder", "postTestStorageKey", "postTestLabels", "isMarkedTestPost", "postStatusSummary", "xTextValidation", "updateXTextMeter", "stopPostPreviewWait", "clearPostPreviewWaits", "startPostPreviewWait", "settlePostPreviewImage"];
  const source = shared.filter(helper => helper !== name && !(helper in dependencies)).map(extractDashboardFunction).join("\n") + "\n" + extractDashboardFunction(name);
  const defaults = [!("dashboardIdentityCurrent" in dependencies) ? "const dashboardIdentityCurrent = () => true;" : "", !("dashboardIdentityHeld" in dependencies) ? "const dashboardIdentityHeld = false;" : "", !("postPreviewLoadTimers" in dependencies) ? "const postPreviewLoadTimers = new Map();" : "", !("postPreviewObserver" in dependencies) ? "let postPreviewObserver = null;" : "", !("POST_PREVIEW_TIMEOUT_MS" in dependencies) ? "const POST_PREVIEW_TIMEOUT_MS = 10000;" : ""].join("\n");
  const dependencyNames = Object.keys(dependencies);
  const factory = new Function(
    ...dependencyNames,
    `${defaults}\n${source}\nreturn ${name};`,
  );
  return factory(...dependencyNames.map((key) => dependencies[key])) as T;
}

function extractDashboardFunction(name: string): string {
  const start = dashboardHtml.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`Dashboard function not found: ${name}`);
  const bodyStart = dashboardHtml.indexOf("{", start);
  let depth = 0;
  let quote = "";
  let escaped = false;
  let lineComment = false;
  let blockComment = false;

  for (let index = bodyStart; index < dashboardHtml.length; index += 1) {
    const char = dashboardHtml[index] ?? "";
    const next = dashboardHtml[index + 1];
    if (lineComment) {
      if (char === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === quote) {
        quote = "";
      }
      continue;
    }
    if (char === "/" && (next === "/" || next === "*")) {
      lineComment = next === "/";
      blockComment = next === "*";
      index += 1;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "{") depth += 1;
    if (char === "}") {
      depth -= 1;
      if (depth === 0) return dashboardHtml.slice(start, index + 1);
    }
  }
  throw new Error(`Dashboard function is incomplete: ${name}`);
}
describe('Facebook video copied commands are not recovery',()=>{
 it.each(['queued','action_required'])('recognized %s video shows new-command warning and stable caller key without inventing original identity',status=>{
  const {functions,elements}=postReviewHarness([]);const post={jobId:'fixture-video',platform:'facebook',provider:'meta',accountId:'owned',text:'Synthetic',mediaUrls:['https://fixture.invalid/clip.mp4'],status,providerPostId:status==='queued'?'12345':null};
  functions.renderPostFlightDeck(post);expect(elements['post-flight-deck'].innerHTML).toContain('NEW command—not recovery or a status check');expect(elements['post-flight-deck'].innerHTML).toContain('Check the native Page first');
  const rest=functions.postRestSnippet(post);expect(rest).toContain('Idempotency-Key: ${SOCIALFANOUT_REQUEST_KEY:?');expect(rest).toContain('original command key is not recovered');expect(rest).not.toContain('randomUUID');expect(rest).toContain('}" \\\n  --data-binary');
  const mcp=functions.postMcpSnippet(post);expect(mcp).toContain('Published MCP client 0.1.6');expect(mcp).toContain('Do not repeat after an uncertain response');const payload=JSON.parse(mcp.split('fanout_publish_post\n')[1]);expect(payload).not.toHaveProperty('requestKey');expect(payload).not.toHaveProperty('idempotencyKey');
 });
 it('resolves legacy Meta connection while preserving text/photo/other-provider/private validation examples',()=>{
  const {functions}=postReviewHarness([]);functions.dashboardConnections.push({id:'owned',provider:'meta'});const base={jobId:'fixture',platform:'facebook',accountId:'owned',provider:'pending',text:'Synthetic',mediaUrls:['https://fixture.invalid/clip.mp4']};expect(functions.postRestSnippet(base)).toContain('SOCIALFANOUT_REQUEST_KEY');
  for(const changed of [{mediaUrls:[]},{mediaUrls:['https://fixture.invalid/photo.jpg']},{platform:'bluesky'},{provider:'dry-run'},{accountId:'other',provider:'bluesky'}]){const post={...base,...changed};expect(functions.postRestSnippet(post)).not.toContain('SOCIALFANOUT_REQUEST_KEY');expect(functions.postMcpSnippet(post).startsWith('fanout_publish_post\n')).toBe(true);}
 });
});
