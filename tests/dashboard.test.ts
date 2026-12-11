import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import { createLinkedInProvider } from "../src/providers/linkedin.js";
import { createProviderRegistry } from "../src/providers/registry.js";
import { createTestAdapter } from "./helpers.js";

function fingerprintApiKey(apiKey: string): string {
  return createHmac("sha256", "social-publisher-api-key-fingerprint")
    .update(apiKey)
    .digest("hex");
}

function dashboardSessionCookie(expiresInSeconds = 3600): string {
  const now = Math.floor(Date.now() / 1000);
  const token = [
    Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString(
      "base64url",
    ),
    Buffer.from(
      JSON.stringify({
        exp: now + expiresInSeconds,
        email: "user@example.com",
      }),
    ).toString("base64url"),
    "signature",
  ].join(".");
  return `pf_sb_token=${encodeURIComponent(token)}`;
}

describe("dashboard routes", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("blocks the dashboard shell without a signed-in browser session", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app).get("/dashboard").expect(401);

    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.text).toContain(
      "Sign in to open the Social Fanout dashboard",
    );
    expect(response.text).toContain("/login?next=");
    expect(response.text).not.toContain("TikTok Direct Post is approved");
    expect(response.text).not.toContain("Quick publish");

    await request(app).get("/dashboard/api-keys").expect(401);
  });

  it("clears stale dashboard session cookies", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .get("/dashboard")
      .set("Cookie", dashboardSessionCookie(-60))
      .expect(401);

    const setCookie = response.headers["set-cookie"];
    const setCookieText = Array.isArray(setCookie)
      ? setCookie.join("\n")
      : String(setCookie ?? "");
    expect(setCookieText).toContain(
      "pf_sb_token=; Path=/; Max-Age=0; SameSite=Lax",
    );

    const staleStateStart = response.text.indexOf(
      "function clearStaleSessionState()",
    );
    const fullStateStart = response.text.indexOf(
      "function clearAllState()",
      staleStateStart,
    );
    expect(staleStateStart).toBeGreaterThanOrEqual(0);
    expect(fullStateStart).toBeGreaterThan(staleStateStart);
    const staleStateSource = response.text.slice(
      staleStateStart,
      fullStateStart,
    );
    expect(staleStateSource).toContain(
      'localStorage.removeItem("spa_sb_token")',
    );
    expect(staleStateSource).toContain(
      'localStorage.removeItem("spa_sb_exp")',
    );
    expect(staleStateSource).toContain(
      'localStorage.removeItem("spa_sb_email")',
    );
    expect(staleStateSource).not.toContain('key.startsWith("sb-")');
    expect(staleStateSource).toContain(
      'selectedKey && !selectedKey.startsWith("id:")',
    );
    expect(staleStateSource).toContain(
      'localStorage.removeItem("spa_key")',
    );
    expect(staleStateSource).toContain(
      'localStorage.removeItem("pf_pending_key")',
    );
    expect(response.text).toContain(
      'location.replace("/login?next=" + encodeURIComponent(returnTo))',
    );
  });

  it("serves the canonical dashboard at /dashboard for a signed-in browser", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .get("/dashboard")
      .set("Cookie", dashboardSessionCookie())
      .expect(200);

    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.headers.link).toBe('</dashboard>; rel="canonical"');
    expect(response.text).toContain("<title>Social Fanout");
    expect(response.text).toContain('<script src="/attribution.js?v=20260908"></script>');
    expect(response.text).toContain('id="tiktok-review-card" hidden');
    expect(response.text).toContain("tiktokReviewMode");
    expect(response.text).toContain("/dashboard?tiktokReview=1");
    expect(response.text).toContain("pendingSignupKey");
    expect(response.text).toContain('localStorage.getItem("pf_pending_key")');
    expect(response.text).toContain("TikTok publishing");
    expect(response.text).toContain(
      "Review before publishing.",
    );
    expect(response.text).toContain("publishReviewVideo");
    expect(response.text).toContain("Send draft");
    expect(response.text).toContain("Publish video");
    expect(response.text).toContain("Inbox/Activity notification");
    expect(response.text).toContain("Check TikTok status");
    expect(response.text).toContain("Refresh info");
    expect(response.text).toContain(
      "TikTok connection needs a fresh OAuth token",
    );
    expect(response.text).toContain("Disconnect and reconnect TikTok");
    expect(response.text).toContain("Use existing key");
    expect(response.text).toContain("useExistingKey");
    expect(response.text).toContain("/v1/posts/metrics?limit=200");
    expect(response.text).toContain("function renderPostMetrics");
    expect(response.text).toContain("Awaiting provider support");
    expect(response.text).toContain("Plan and billing");
    expect(response.text).toContain("openBillingPortal");
    expect(response.text).toContain("openSignupPlan");
    expect(response.text).toContain("platformUsageLabel");
    expect(response.text).toContain('id="stat-platforms"');
    expect(response.text).toContain("confirmPlatformSlot");
    expect(response.text).toContain(
      "connecting accounts alone does not reserve them",
    );
    expect(response.text).toContain(
      "Each destination counts separately when its provider",
    );
    expect(response.text).toContain(
      "accepts a publish request. Availability and plan limits still apply.",
    );
    expect(response.text).toContain(
      '<option value="facebook">Facebook Page</option>',
    );
    expect(response.text).toContain("Legacy linked Instagram");
    expect(response.text).toContain(
      'const selected = target ? target.value : "facebook"',
    );
    expect(response.text).toContain(
      "function metaConnectionHasLinkedInstagram(connection)",
    );
    expect(response.text).toContain(
      "option.disabled = legacyInstagramChoice && !hasLinkedInstagram",
    );
    expect(response.text).toContain(
      "!metaConnectionHasLinkedInstagram(connection) &&",
    );
    expect(response.text).toContain(
      "function connectionMatchesPublishingReviewMode(connection)",
    );
    expect(response.text).toContain(
      'if (!connectionMatchesPublishingReviewMode(connection)) return ""',
    );
    expect(response.text).toContain(
      "if (!connectionMatchesPublishingReviewMode(connection)) return false",
    );
    expect(response.text).toContain("Failed to revoke key");
    expect(response.text).toContain(
      "A signed-in user with no keys receives exactly one default Free key",
    );
    expect(response.text).not.toContain("Dashboard session");
    expect(response.text).toContain("publish-allow-comment");
    expect(response.text).toContain("Commercial content");
    expect(response.text).toContain("Music Usage Confirmation");
    expect(response.text).toContain("Deleting Social Fanout keys or history");
    expect(response.text).toContain(
      "does not clear TikTok's queue",
    );
    expect(response.text).toContain("creatorInfo");
    expect(response.text).toContain("publishMode");
    expect(response.text).toContain("allowComment");
    expect(response.text).not.toContain('value="https://socialfanout.com/tiktok-review-demo.mp4"');
    expect(response.text).toContain("Connect Discord");
    expect(response.text).toContain("submitDiscord");
    expect(response.text).toContain("discord-webhook");
    expect(response.text).toContain("Developer Portal Webhooks");
    expect(response.text).toContain("Quick publish");
    expect(response.text).toContain("linkedinTokenLifecycleHtml");
    expect(response.text).toContain("Automatic renewal ready");
    expect(response.text).toContain("Periodic reconnect");
    expect(response.text).toContain("reconnectLinkedIn");
    expect(response.text).toMatch(
      /async function reconnectLinkedIn\(connectionId, platform\)[\s\S]*?const popup = window\.open\([\s\S]*?const reconnectKey = pendingOAuthKey[\s\S]*?await claimOAuthConnection\(connectionId, reconnectKey\)[\s\S]*?keyAlreadyLocked: true/,
    );
    expect(response.text).toContain(
      '<label for="existing-key">API key</label',
    );
    expect(response.text).toMatch(
      /id="existing-key"\s+type="password"/,
    );
    expect(response.text).toContain(
      'aria-describedby="existing-key-help"',
    );
    expect(response.text).toContain('id="existing-key-help"');
    expect(response.text).toContain("quickPublish");
    expect(response.text).toContain("limit >= PLATFORMS.length");
    expect(response.text).toContain('id="publishing-review-card" hidden');
    expect(response.text).toContain("publishingReviewMode");
    expect(response.text).toContain("/dashboard?review=");
    expect(response.text).toContain(
      'requestedPublishingReviewMode === "instagram-comments"',
    );
    expect(response.text).toContain('id="instagram-comments-review-card"');
    expect(response.text).toContain(
      "Instagram Comments review walkthrough",
    );
    expect(response.text).toContain(
      "instagram_business_manage_comments",
    );
    expect(response.text).toContain(
      "Record one uninterrupted English walkthrough",
    );
    expect(response.text).toContain(
      "show the complete Instagram credential login and fresh grant",
    );
    expect(response.text).toContain(
      "card.hidden = !instagramCommentsReviewMode",
    );
    expect(response.text).toContain(
      'return "/dashboard?review=instagram-comments"',
    );
    expect(response.text).toContain(
      "valid === false ? false : autoSelectKeyIfNeeded()",
    );
    expect(response.text).toContain('selectSection("comments")');
    expect(response.text).toContain("instagram_business_content_publish");
    expect(response.text).toContain("instagram_business_basic");
    expect(response.text).toContain(
      "No Facebook Login or Facebook Page is used",
    );
    expect(response.text).toContain("threads_content_publish");
    expect(response.text).toContain("One uninterrupted English recording");
    expect(response.text).toContain(
      "Show the complete Meta/Threads login and consent screens",
    );
    expect(response.text).toContain("Open durable receipt");
    expect(response.text).toContain("Prepare unique review text");
    expect(response.text).toContain('id="quick-publish-meta-target"');
    expect(response.text).toContain('id="quick-publish-pinterest-board"');
    expect(response.text).toContain('onchange="updateQuickPublishTarget()"');
    expect(response.text).toContain("Choose a Pinterest Board");
    expect(response.text).toContain(
      'id="quick-publish-pinterest-board"',
    );
    expect(response.text).toContain("loadQuickPublishTargets");
    expect(response.text).toContain("/targets");
    expect(response.text).toContain("selectedQuickPublishPlatform");
    expect(response.text).toContain("No linked Instagram account");
    expect(response.text).toContain("Reddit");
    expect(response.text).toContain("reddit");
    expect(response.text).toContain('data-section="inbox"');
    expect(response.text).toContain('id="section-inbox"');
    expect(response.text).toContain('id="inbox-comments-panel"');
    expect(response.text).toContain('id="inbox-messages-panel"');
    expect(response.text).toContain("Each lane remains authorized through");
    expect(response.text).toContain('id="instagram-comments-access"');
    expect(response.text).toContain('id="instagram-comments-list"');
    expect(response.text.includes("Connect Instagram")).toBe(true);
    expect(response.text).toContain("Instagram comments enabled");
    expect(response.text).toContain("Instagram comments activation is pending");
    expect(response.text).toContain("Instagram comments must be reconnected");
    expect(response.text).toContain("account.capabilities?.pendingComments");
    expect(response.text).toContain("account.capabilities?.reconnectRequired");
    expect(response.text).toContain("loadInstagramComments");
    expect(response.text).toContain(
      'if (section === "inbox") {',
    );
    expect(response.text).toContain("focusInboxLane(requestedInboxLane");
    expect(response.text).toContain('"replying"');
    expect(response.text).toContain("Reply outcome pending — do not retry");
    expect(response.text).toContain("preserveOnError: true");
    expect(response.text).toContain("lockInstagramCommentAction");
    expect(response.text).toContain(
      "Reply outcome could not be refreshed. Do not retry",
    );
    expect(response.text).toContain(
      "/v1/inbox?provider=instagram_comments&limit=50",
    );
    expect(response.text).toContain("replyToInstagramComment");
    expect(response.text).toContain("dismissInstagramComment");
    expect(response.text).toContain("setInstagramCommentVisibility");
    expect(response.text).toContain("deleteInstagramCommentReply");
    expect(response.text).toContain("newModerationIdempotencyKey");
    expect(response.text).toContain('"idempotency-key"');
    expect(response.text).toContain("/visibility");
    expect(response.text).toContain("Hide on Instagram");
    expect(response.text).toContain("Unhide on Instagram");
    expect(response.text).toContain("Delete app reply on Instagram");
    expect(response.text).toContain("Reply published on Instagram");
    expect(response.text).toContain("direct messages are not included");
    expect(response.text.includes("No separate activation is needed.")).toBe(true);
    expect(response.text).toContain("Source:");
    expect(response.text).toContain("Dismiss locally");
    expect(response.text).toContain(
      "This does not delete or hide it on Instagram.",
    );
    expect(response.text).toContain('useCase: "comments"');
    expect(response.text).toContain(
      'startParams.set("useCase", options.useCase)',
    );

    const commentsScriptStart = response.text.indexOf(
      "async function loadInstagramComments(options = {})",
    );
    const commentsScriptEnd = response.text.indexOf(
      "function absoluteUrl",
      commentsScriptStart,
    );
    expect(commentsScriptStart).toBeGreaterThan(-1);
    expect(commentsScriptEnd).toBeGreaterThan(commentsScriptStart);
    const commentsScript = response.text.slice(
      commentsScriptStart,
      commentsScriptEnd,
    );
    expect(commentsScript).toContain("headers: keyAuthHeaders()");
    expect(commentsScript).toContain("headers: keyAuthHeaders({");
    expect(commentsScript).toContain('"content-type": "application/json"');
    expect(commentsScript).toContain(
      '"/dashboard/api/connections?scope=selected"',
    );
    expect(commentsScript).toContain("account.capabilities?.comments === true");
  });

  it("ships defensive connection state and standalone Instagram publish guards", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .get("/dashboard")
      .set("Cookie", dashboardSessionCookie())
      .expect(200);
    const sourceBetween = (start: string, end: string): string => {
      const from = response.text.indexOf(start);
      const to = response.text.indexOf(end, from);
      expect(from).toBeGreaterThanOrEqual(0);
      expect(to).toBeGreaterThan(from);
      return response.text.slice(from, to);
    };

    const keyResolutionSource = sourceBetween(
      "let autoSelectAttempted",
      'document.querySelectorAll(".nav-item")',
    );
    expect(keyResolutionSource).toContain("activeKeyResolution");
    expect(keyResolutionSource).toContain("async function ensureActiveKey()");
    expect(keyResolutionSource).toContain(
      "return autoSelectKeyIfNeeded({ force: true })",
    );
    expect(response.text).toContain(
      '<button type="button" class="nav-item active"',
    );
    expect(response.text).not.toContain('<div class="nav-item');
    expect(response.text).toContain(
      '<button type="button" class="platform-connect-btn',
    );
    expect(response.text).not.toMatch(
      /class="platform-card[^>]*onclick="connectPlatform/,
    );

    const fullSignOutSource = sourceBetween(
      "function clearBrowserAuthState",
      "// Passive expiry recovery",
    );
    expect(fullSignOutSource).toContain(
      'localStorage.removeItem("pf_pending_key")',
    );
    expect(fullSignOutSource).toContain(
      'localStorage.removeItem("pf_pending_user_id")',
    );

    const keyBootstrapSource = sourceBetween(
      "async function bootstrapDashboardKey",
      "let autoSelectAttempted",
    );
    expect(keyBootstrapSource).toContain("response.ok");
    expect(keyBootstrapSource).toContain(
      'localStorage.getItem("pf_pending_key") === activeKey',
    );
    expect(keyBootstrapSource).toContain(
      'localStorage.removeItem("pf_pending_key")',
    );

    const useExistingKeySource = sourceBetween(
      "async function useExistingKey",
      "// Select one of your keys",
    );
    expect(useExistingKeySource).toContain("loadProviders()");

    const useKeyByIdSource = sourceBetween(
      "async function useKeyById",
      "async function revokeKey",
    );
    expect(useKeyByIdSource).toContain("loadProviders()");

    const claimSource = sourceBetween(
      "async function claimOAuthConnection",
      "let lastOAuthResultId",
    );
    expect(claimSource).toContain(
      "Connection completed without a connection id",
    );
    expect(claimSource).toContain(
      "Select an API key before finishing this connection",
    );

    const oauthResultSource = sourceBetween(
      "async function handleOAuthResult",
      'window.addEventListener("message"',
    );
    const claimFailureSource = oauthResultSource.slice(
      oauthResultSource.indexOf("} catch (e) {"),
      oauthResultSource.indexOf("toast(providerLabel"),
    );
    expect(claimFailureSource).toContain(
      'toast(messageFrom(e, "Connection needs another refresh"), "error")',
    );
    expect(claimFailureSource).toContain("return;");

    const accountsSource = sourceBetween(
      "async function loadAccounts",
      "function platformIcon",
    );
    expect(accountsSource).toContain("if (!response.ok)");
    expect(accountsSource).toContain("response.status === 401");
    expect(accountsSource).toContain(
      "This publishing key could not load connections",
    );
    expect(accountsSource).toContain(
      '"/dashboard/api/connections?scope=selected"',
    );
    expect(accountsSource).toContain(
      "renderPlatformGrid([], { loading: true })",
    );
    expect(accountsSource).toContain('toast(message, "error")');

    const platformGridSource = sourceBetween(
      "function renderPlatformGrid",
      "async function connectPlatform",
    );
    expect(platformGridSource).toContain('"Checking connection…"');
    expect(platformGridSource).toContain('aria-busy="true"');
    expect(platformGridSource).toContain("disabled");

    const quickPublishSource = sourceBetween(
      "async function quickPublish",
      "function publishErrorMessage",
    );
    expect(quickPublishSource).toContain("await ensureActiveKey()");
    expect(quickPublishSource).toContain(
      'connectionPlatform === "instagram" && !mediaUrl',
    );
    expect(quickPublishSource).toContain(
      "Add an image or video URL before publishing to Instagram",
    );

    const connectSource = sourceBetween(
      "async function connectPlatform",
      "async function disconnectPlatform",
    );
    expect(connectSource).toContain("await ensureActiveKey()");

    const disconnectSource = sourceBetween(
      "async function disconnectPlatform",
      "setTikTokReviewVisibility",
    );
    expect(disconnectSource).toContain("const data = await response.json()");
    expect(disconnectSource).toContain("if (!response.ok || !data.ok)");
    expect(disconnectSource).toContain(
      'toast(messageFrom(error, platform + " disconnect failed"), "error")',
    );
    expect(disconnectSource.indexOf("await loadAccounts()")).toBeGreaterThan(
      disconnectSource.indexOf("if (!response.ok || !data.ok)"),
    );
    expect(
      disconnectSource.indexOf('toast(platform + " disconnected")'),
    ).toBeGreaterThan(disconnectSource.indexOf("await loadAccounts()"));

    const passiveSessionSource = sourceBetween(
      "function clearStaleDashboardSessionState",
      "function beginDashboardSessionRecovery",
    );
    expect(passiveSessionSource).toContain(
      'localStorage.removeItem("spa_sb_token")',
    );
    expect(passiveSessionSource).toContain(
      'selectedKey && !selectedKey.startsWith("id:")',
    );
    expect(passiveSessionSource).toContain(
      'localStorage.removeItem("spa_key")',
    );
    expect(passiveSessionSource).toContain(
      'localStorage.removeItem("pf_pending_key")',
    );
    expect(passiveSessionSource).not.toContain('key.startsWith("sb-")');

    const guardedFetchSource = sourceBetween(
      "async function dashboardFetch",
      "(function resetDashboardForDemo",
    );
    expect(guardedFetchSource).toContain("response.status !== 401");
    expect(guardedFetchSource).toContain("await probeDashboardSession()");
    expect(guardedFetchSource).toContain("noteDashboardSessionExpired(rejectedToken)");
    expect(guardedFetchSource).not.toContain("beginDashboardSessionRecovery()");
    expect(response.text).toContain("Cached views may be out of date. Nothing will be resent.");
    expect(response.text).toContain(
      'API + "/dashboard/api/api-keys"',
    );
    expect(response.text).not.toContain('API + "/v1/session"');
    expect(response.text).toContain("validateDashboardSession()\n        .then");
  });

  it("validates dashboard session cookies against Supabase when configured", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      publicConfig: { supabaseUrl: "https://project.supabase.co" },
      supabaseServiceRoleKey: "service-role-key",
    });

    await request(app)
      .get("/dashboard")
      .set("Cookie", dashboardSessionCookie())
      .expect(200);

    expect(fetchMock).toHaveBeenCalledWith(
      "https://project.supabase.co/auth/v1/user",
      expect.objectContaining({
        headers: expect.objectContaining({
          apikey: "service-role-key",
          Authorization: expect.stringContaining("Bearer "),
        }),
      }),
    );
  });

  it("rejects dashboard session cookies Supabase does not validate", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      publicConfig: { supabaseUrl: "https://project.supabase.co" },
      supabaseServiceRoleKey: "service-role-key",
    });

    const response = await request(app)
      .get("/dashboard")
      .set("Cookie", dashboardSessionCookie())
      .expect(401);

    expect(response.text).toContain(
      "Sign in to open the Social Fanout dashboard",
    );
  });

  // The review recording is an asset of the hosted site and is not part of the
  // public source tree; the route is only checked where the file exists.
  it.skipIf(!existsSync(join(process.cwd(), "public", "tiktok-review-demo.mp4")))("serves the TikTok review demo video publicly", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .get("/tiktok-review-demo.mp4")
      .expect(200);

    expect(response.headers["content-type"]).toContain("video/mp4");
    expect(Number(response.headers["content-length"] ?? 0)).toBeGreaterThan(0);
  });

  it("serves paid signup that selects the provisioned key for the dashboard", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app).get("/signup").expect(200);

    expect(response.text).toContain(
      'localStorage.setItem("pf_pending_key", created.key)',
    );
    expect(response.text).toContain('<script src="/attribution.js"></script>');
    expect(response.text).toContain("window.SFAttribution.get()");
    expect(response.text).toContain('localStorage.setItem("spa_key", apiKey || selectedSecretFor(confirmedKeyPrefix) || "id:" + apiKeyId)');
    expect(response.text).toContain('localStorage.setItem("pf_pending_api_key_id", created.id)');
    // Plans no longer meter platform types, so the UTC-month reservation note
    // is gone; the X allowance is the remaining per-month limit stated here.
    expect(response.text).not.toContain(
      "the first publish to a destination type reserves it for the",
    );
    expect(response.text).not.toContain("Facebook and Instagram count separately");
    expect(response.text).toContain(
      "Both plans include the dashboard, the REST API and MCP for AI",
    );
    expect(response.text).toContain(
      "X includes 100 text-only posts per API key per UTC month",
    );
    expect(response.text).toContain(
      '{ id: "meta", name: "Facebook Pages", emoji: "📘" }',
    );
    expect(response.text).toContain(
      '{ id: "instagram", name: "Instagram Publishing", emoji: "📸" }',
    );
    expect(response.text).not.toContain(
      '{ id: "meta", name: "Facebook / Instagram"',
    );
  });

  it("serves dashboard demo reset and quiet OAuth popup handling", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .get("/dashboard")
      .set("Cookie", dashboardSessionCookie())
      .expect(200);

    expect(response.text).toContain("resetDashboardForDemo");
    expect(response.text).toContain("spa_oauth_result");
    expect(response.text).toContain(
      'platform === "instagram" ? "Instagram" : providerLabel(platform)',
    );
    const popupStart = response.text.slice(response.text.indexOf("async function openOAuthPopup"), response.text.indexOf("function oauthPopupReturnTo"));
    expect((response.text.match(/\bpopup\.closed\b/g) || []).length).toBe(1);
    expect(popupStart.indexOf("popup.closed")).toBeGreaterThanOrEqual(0);
    expect(popupStart.indexOf("popup.closed")).toBeLessThan(popupStart.indexOf("popup.location.href = data.authorizationUrl"));
    expect(popupStart).not.toContain("setInterval");
    expect(response.text).not.toContain("13.osm");
  });

  it("serves the SPA for signed-in dashboard deep links", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .get("/dashboard/api-keys")
      .set("Cookie", dashboardSessionCookie())
      .expect(200);

    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.text).toContain("<title>Social Fanout");
    expect(response.text).toContain(
      "Sign in or enter an API key to manage keys",
    );
  });

  it("redirects deprecated /dashboard/ui to the canonical dashboard", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app).get("/dashboard/ui").expect(301);

    expect(response.headers.location).toBe("/dashboard");
    expect(response.headers.deprecation).toBe("true");
    expect(response.headers.link).toBe('</dashboard>; rel="canonical"');
  });

  it("requires API key auth", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .get("/dashboard/api/summary")
      .expect(401);

    expect(response.body).toEqual({
      ok: false,
      error: {
        code: "unauthorized",
        message: "A valid API key is required.",
      },
    });
  });

  it("returns the dashboard summary", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .get("/dashboard/api/summary")
      .set("x-api-key", "test-key")
      .expect(200);

    expect(response.body).toEqual({
      status: "ok",
      version: "1.0.0",
      billing: {
        keyId: null,
        billing: {
          plan: "scale",
          status: "active",
          source: "legacy",
          updatedAt: expect.any(String),
        },
        usage: null,
        entitlements: {
          plan: "scale",
          monthlyPublishLimit: null,
          platformTypeLimit: null,
          engagement: true,
        },
      },
      sections: [
        "api-keys",
        "connections",
        "channels",
        "posts",
        "jobs",
        "billing-events",
        "webhooks",
        "logs",
      ],
    });
  });

  it("returns persisted dashboard connections scoped to the authenticated API key", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "meta",
      handle: "Test Meta",
      credentials: {
        accessToken: "secret-access-token",
        refreshToken: "secret-refresh-token",
        userEmail: "private@example.com",
        userId: "meta_user_123",
        userName: "Mark Tester",
        pages: [
          {
            id: "page_123",
            name: "Muse Page",
            access_token: "secret-page-token",
            instagramBusinessAccount: {
              id: "ig_123",
              username: "samplegram",
            },
          },
        ],
      },
    });
    await connectionsStore.create({
      apiKeyId: fingerprintApiKey("other-key"),
      provider: "pinterest",
      handle: "Other Pinterest",
      credentials: { accessToken: "secret" },
    });
    const app = createApp({
      apiKeys: ["test-key", "other-key"],
      adapter: createTestAdapter(),
      connectionsStore,
    });

    const response = await request(app)
      .get("/dashboard/api/connections")
      .set("x-api-key", "test-key")
      .expect(200);

    expect(response.body).toEqual({
      ok: true,
      accounts: [
        {
          id: connection.id,
          platform: "meta",
          handle: "Test Meta",
          displayName: "Muse Page",
          profile: {
            title: "Muse Page",
            subtitle: "Meta user Mark Tester",
            username: "samplegram",
            accountId: "page_123",
            details: [
              {
                label: "Facebook Page",
                value: "Muse Page (page_123)",
                url: "https://facebook.com/page_123",
              },
              {
                label: "Instagram",
                value: "@samplegram",
                url: "https://instagram.com/samplegram",
              },
              {
                label: "Authorized user",
                value: "Mark Tester",
              },
            ],
          },
          status: "active",
          createdAt: connection.createdAt,
          updatedAt: connection.updatedAt,
          defaultPageId: null,
          pages: [
            {
              id: "page_123",
              name: "Muse Page",
              isDefault: false,
              hasInstagram: true,
              instagramUsername: "samplegram",
            },
          ],
          grant: {
            status: "active",
            reconnectRequired: false,
            guidance: "Connected.",
          },
        },
      ],
      connections: [connection],
    });
    const bodyText = JSON.stringify(response.body);
    expect(bodyText).not.toContain("secret-access-token");
    expect(bodyText).not.toContain("secret-refresh-token");
    expect(bodyText).not.toContain("secret-page-token");
    expect(bodyText).not.toContain("private@example.com");
  });

  it("keeps LinkedIn expiry and reconnect guidance actionable when member publishing is available", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-29T12:00:00.000Z"));
    const connectionsStore = createMemoryConnectionsStore();
    const member = await connectionsStore.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "linkedin",
      handle: "Mark Member",
      credentials: {
        accountType: "member",
        accessToken: "secret-member-access",
        expiresAt: Date.now() + 5 * 24 * 60 * 60 * 1000,
        memberId: "member_123",
        user: { sub: "member_123", name: "Mark Member" },
      },
    });
    const page = await connectionsStore.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "linkedin-pages",
      handle: "Muse Nexus Page",
      credentials: {
        accountType: "organization",
        accessToken: "secret-page-access",
        expiresAt: Date.now() - 60 * 60 * 1000,
        refreshToken: "secret-page-refresh",
        refreshTokenExpiresAt: Date.now() + 300 * 24 * 60 * 60 * 1000,
        organizationId: "page_123",
        organization: { id: "page_123", name: "Muse Nexus" },
      },
    });
    const expiredRefresh = await connectionsStore.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "linkedin",
      handle: "Member With Expired Refresh",
      credentials: {
        accountType: "member",
        accessToken: "secret-expiring-access",
        expiresAt: Date.now() + 20 * 24 * 60 * 60 * 1000,
        refreshToken: "secret-expired-refresh",
        refreshTokenExpiresAt: Date.now() - 60 * 1000,
        memberId: "member_456",
        user: { sub: "member_456", name: "Member With Expired Refresh" },
      },
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
      providerRegistry: createProviderRegistry({ providers: [createLinkedInProvider({
        clientId: "fixture-member-client",
        clientSecret: "fixture-member-secret",
        redirectUri: "https://example.test/callback",
      })] }),
    });

    const providers = await request(app).get("/v1/providers")
      .set("x-api-key", "test-key").expect(200);
    expect(providers.body.providers.find((provider: { id: string }) => provider.id === "linkedin").readiness)
      .toMatchObject({ status: "production", sellableToday: true });

    const response = await request(app)
      .get("/dashboard/api/connections")
      .set("x-api-key", "test-key")
      .expect(200);
    const byId = Object.fromEntries(
      response.body.accounts.map((account: { id: string }) => [
        account.id,
        account,
      ]),
    );

    expect(byId[member.id].tokenLifecycle).toEqual({
      connectionType: "member",
      accessState: "expiring_soon",
      accessTokenExpiresAt: "2026-09-03T12:00:00.000Z",
      refreshState: "unavailable",
      canAutoRefresh: false,
      reconnectRequired: false,
      reconnectRecommended: true,
      guidance: "Reconnect LinkedIn before access expires.",
    });
    expect(byId[page.id].tokenLifecycle).toEqual({
      connectionType: "organization",
      accessState: "expired",
      accessTokenExpiresAt: "2026-08-29T11:00:00.000Z",
      refreshState: "available",
      refreshTokenExpiresAt: "2027-06-25T12:00:00.000Z",
      canAutoRefresh: true,
      reconnectRequired: false,
      reconnectRecommended: false,
      guidance: "Access will renew automatically on the next publish.",
    });
    expect(byId[expiredRefresh.id].tokenLifecycle).toMatchObject({
      accessState: "fresh",
      refreshState: "expired",
      canAutoRefresh: false,
      reconnectRequired: false,
      reconnectRecommended: true,
      guidance:
        "LinkedIn refresh access expired; reconnect before access expires.",
    });
    const bodyText = JSON.stringify(response.body);
    expect(bodyText).not.toContain("secret-member-access");
    expect(bodyText).not.toContain("secret-page-access");
    expect(bodyText).not.toContain("secret-page-refresh");
    expect(bodyText).not.toContain("secret-expiring-access");
    expect(bodyText).not.toContain("secret-expired-refresh");
  });

  it("can claim a cross-key LinkedIn row before reconnecting it", async () => {
    const userId = "linkedin-dashboard-owner";
    const sessionToken = "eyJ-linkedin-dashboard-session";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) =>
        String(input).includes("/auth/v1/user")
          ? Response.json({ id: userId })
          : new Response("{}", { status: 404 }),
      ),
    );
    const apiKeyStore = createMemoryApiKeyStore();
    const selectedKey = await apiKeyStore.create("selected", userId);
    const originalKey = await apiKeyStore.create("original", userId);
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: fingerprintApiKey(originalKey.key),
      provider: "linkedin",
      handle: "LinkedIn Human",
      credentials: {
        accessToken: "linkedin-access",
        memberId: "linkedin-member",
      },
    });
    const app = createApp({
      apiKeys: [],
      adapter: createTestAdapter(),
      apiKeyStore,
      connectionsStore,
      publicConfig: { supabaseUrl: "https://stub.supabase.co" },
      supabaseServiceRoleKey: "service-role",
    });

    await request(app)
      .post(`/dashboard/api/connections/${connection.id}/claim`)
      .set("authorization", `Bearer ${sessionToken}`)
      .set("x-api-key", `id:${selectedKey.id}`)
      .expect(200);

    expect(
      (await connectionsStore.list(fingerprintApiKey(selectedKey.key))).map(
        (row) => row.id,
      ),
    ).toContain(connection.id);
    expect(
      await connectionsStore.list(fingerprintApiKey(originalKey.key)),
    ).toEqual([]);
  });

  it("uses one credential-bearing bulk read for dashboard connection profiles", async () => {
    const baseStore = createMemoryConnectionsStore();
    await baseStore.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "twitter",
      handle: "MuseNexus",
      credentials: {
        accessToken: "server-only-token",
        user: {
          id: "1000000000000000002",
          name: "Muse Nexus",
          username: "MuseNexus",
        },
      },
    });
    let credentialReads = 0;
    const connectionsStore = {
      ...baseStore,
      getCredentials: async (id: string) => {
        credentialReads += 1;
        return baseStore.getCredentials(id);
      },
    };
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
    });

    const response = await request(app)
      .get("/dashboard/api/connections")
      .set("x-api-key", "test-key")
      .expect(200);

    expect(response.body.accounts).toEqual([
      expect.objectContaining({
        platform: "twitter",
        handle: "MuseNexus",
        displayName: "@MuseNexus",
      }),
    ]);
    expect(credentialReads).toBe(0);
    expect(JSON.stringify(response.body)).not.toContain("server-only-token");
  });

  it("renders a standalone Instagram profile without Facebook Page metadata", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "instagram",
      handle: "samplebeadshop",
      credentials: {
        accessToken: "secret-instagram-token",
        userId: "ig_app_user_456",
        appScopedUserId: "ig_app_user_456",
        instagramUserId: "ig_user_456",
        username: "samplebeadshop",
        scopes: [
          "instagram_business_basic",
          "instagram_business_content_publish",
        ],
        useCase: "publishing",
        expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      },
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
    });

    const response = await request(app)
      .get("/dashboard/api/connections")
      .set("x-api-key", "test-key")
      .expect(200);

    expect(response.body.accounts).toEqual([
      {
        id: connection.id,
        platform: "instagram",
        handle: "samplebeadshop",
        displayName: "@samplebeadshop",
        capabilities: {
          comments: false,
          publish: true,
          pendingComments: false,
          reconnectRequired: false,
          publishReconnectRequired: false,
        },
        profile: {
          title: "@samplebeadshop",
          username: "samplebeadshop",
          accountId: "ig_user_456",
          profileUrl: "https://www.instagram.com/samplebeadshop/",
          details: [
            {
              label: "Instagram",
              value: "@samplebeadshop",
              url: "https://www.instagram.com/samplebeadshop/",
            },
            { label: "Profile ID", value: "ig_user_456" },
            { label: "Access", value: "Publishing" },
          ],
        },
        status: "active",
        createdAt: connection.createdAt,
        updatedAt: connection.updatedAt,
        grant: {
          status: "active",
          expiresAt: expect.any(String),
          reconnectRequired: false,
          guidance: "Connected.",
        },
      },
    ]);
    expect(JSON.stringify(response.body)).not.toContain(
      "secret-instagram-token",
    );
    expect(response.body.accounts[0]).not.toHaveProperty("pages");
    expect(response.body.accounts[0]).not.toHaveProperty("defaultPageId");
  });

  it("surfaces EVERY granted Page (with its Instagram) on a multi-Page Meta connection", async () => {
    const connectionsStore = createMemoryConnectionsStore();
    await connectionsStore.create({
      apiKeyId: fingerprintApiKey("test-key"),
      provider: "meta",
      handle: "Multi Meta",
      credentials: {
        accessToken: "secret",
        userName: "Mark Tester",
        userId: "meta_user_123",
        defaultPageId: "page_1",
        pages: [
          {
            id: "page_1",
            name: "Sample Signal",
            access_token: "tok1",
            instagramBusinessAccount: {
              id: "ig_1",
              username: "samplesignal",
            },
          },
          { id: "page_2", name: "Muse Nexus", access_token: "tok2" },
          {
            id: "page_3",
            name: "Dark Mark",
            access_token: "tok3",
            instagram_business_account: { id: "ig_3", username: "sampledark" },
          },
        ],
      },
    });
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      connectionsStore,
    });

    const response = await request(app)
      .get("/dashboard/api/connections")
      .set("x-api-key", "test-key")
      .expect(200);

    const details = response.body.accounts[0].profile.details as Array<{
      label: string;
      value: string;
    }>;
    expect(details).toEqual([
      { label: "Pages", value: "3 connected" },
      {
        label: "Facebook Page",
        value: "Sample Signal (page_1)",
        url: "https://facebook.com/page_1",
      },
      {
        label: "Instagram",
        value: "@samplesignal",
        url: "https://instagram.com/samplesignal",
      },
      {
        label: "Facebook Page",
        value: "Muse Nexus (page_2)",
        url: "https://facebook.com/page_2",
      },
      {
        label: "Facebook Page",
        value: "Dark Mark (page_3)",
        url: "https://facebook.com/page_3",
      },
      {
        label: "Instagram",
        value: "@sampledark",
        url: "https://instagram.com/sampledark",
      },
      { label: "Authorized user", value: "Mark Tester" },
    ]);
    // The per-Page publish selector data still lists all three too.
    expect(response.body.accounts[0].pages).toEqual([
      expect.objectContaining({ id: "page_1", hasInstagram: true }),
      expect.objectContaining({ id: "page_2", hasInstagram: false }),
      expect.objectContaining({ id: "page_3", hasInstagram: true }),
    ]);
  });

  it("refuses to claim a legacy ownerless OAuth connection for any key", async () => {
    // Rows filed under an empty api_key_id (pre-May-21 OAuth) are not up for
    // grabs: whichever key learned the id would take over the account.
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: "",
      provider: "meta",
      handle: "Recovered Meta",
      credentials: { accessToken: "secret" },
    });
    const apiKeyStore = createMemoryApiKeyStore();
    const customer = await apiKeyStore.create("Free signup", "user_free");
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      apiKeyStore,
      connectionsStore,
    });

    for (const key of ["test-key", customer.key]) {
      const claimResponse = await request(app)
        .post(`/dashboard/api/connections/${connection.id}/claim`)
        .set("x-api-key", key)
        .expect(404);
      expect(claimResponse.body).toEqual({
        error: {
          code: "connection_not_found",
          message: "Connection not found",
        },
      });
      expect(JSON.stringify(claimResponse.body)).not.toContain("secret");

      const listResponse = await request(app)
        .get("/dashboard/api/connections")
        .set("x-api-key", key)
        .expect(200);
      expect(listResponse.body.connections).toEqual([]);
    }
    expect(await connectionsStore.list("")).toEqual([
      expect.objectContaining({ id: connection.id, apiKeyId: "" }),
    ]);
  });

  it("does not rehome an Instagram Messages grant away from its event-history key", async () => {
    const userId = "messages-dashboard-owner";
    const sessionToken = "eyJ-messages-dashboard-session";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) =>
        String(input).includes("/auth/v1/user")
          ? Response.json({ id: userId })
          : new Response("{}", { status: 404 }),
      ),
    );
    const apiKeyStore = createMemoryApiKeyStore();
    const selectedKey = await apiKeyStore.create("selected", userId);
    const originalKey = await apiKeyStore.create("messages", userId);
    const connectionsStore = createMemoryConnectionsStore();
    const connection = await connectionsStore.create({
      apiKeyId: fingerprintApiKey(originalKey.key),
      provider: "instagram_messages",
      handle: "@musenexus.studio · Messages",
      credentials: {
        userId: "messages-app-user",
        appScopedUserId: "messages-app-user",
        instagramUserId: "ig-professional",
        messagesAccessToken: "messages-only-token",
        messagesExpiresAt: Date.now() + 60_000,
        messagesScopes: [
          "instagram_business_basic",
          "instagram_business_manage_messages",
        ],
        messagesGrantedViaOAuth: true,
        messagesGrantState: "active",
        useCase: "messages",
      },
    });
    const app = createApp({
      apiKeys: [],
      adapter: createTestAdapter(),
      apiKeyStore,
      connectionsStore,
      publicConfig: { supabaseUrl: "https://stub.supabase.co" },
      supabaseServiceRoleKey: "service-role",
    });

    const response = await request(app)
      .post(`/dashboard/api/connections/${connection.id}/claim`)
      .set("authorization", `Bearer ${sessionToken}`)
      .set("x-api-key", `id:${selectedKey.id}`)
      .expect(409);

    expect(response.body.error.code).toBe("messages_connection_key_locked");
    expect(
      (await connectionsStore.list(fingerprintApiKey(originalKey.key))).map(
        (row) => row.id,
      ),
    ).toContain(connection.id);
    expect(
      await connectionsStore.list(fingerprintApiKey(selectedKey.key)),
    ).toEqual([]);
  });

  it("returns dashboard channels from connected accounts", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const response = await request(app)
      .get("/dashboard/api/channels")
      .set("x-api-key", "test-key")
      .expect(200);

    expect(response.body).toEqual({
      ok: true,
      channels: [
        {
          id: "acct_test",
          platform: "instagram",
          displayName: "Test Instagram",
          status: "connected",
        },
      ],
    });
  });

  it("returns empty dashboard job, billing event, and webhook summaries", async () => {
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
    });

    const jobsResponse = await request(app)
      .get("/dashboard/api/jobs")
      .set("x-api-key", "test-key")
      .expect(200);
    expect(jobsResponse.body).toEqual({
      ok: true,
      jobs: [],
      message:
        "Publish jobs will appear here once you publish via /v1/publish.",
    });

    const billingEventsResponse = await request(app)
      .get("/dashboard/api/billing-events")
      .set("x-api-key", "test-key")
      .expect(200);
    expect(billingEventsResponse.body).toEqual({
      ok: true,
      events: [],
      message:
        "Stripe billing webhook events will appear here after Stripe sends them.",
    });

    const webhooksResponse = await request(app)
      .get("/dashboard/api/webhooks")
      .set("x-api-key", "test-key")
      .expect(200);
    expect(webhooksResponse.body).toEqual({
      ok: true,
      webhooks: [],
      supportedEvents: ["post.queued", "post.published", "post.failed"],
      message:
        "Webhook delivery registration is planned for the next integration slice.",
    });
  });

  it("creates API keys that authenticate API requests until revoked", async () => {
    const app = createApp({
      apiKeys: ["admin-key"],
      adapter: createTestAdapter(),
    });

    const createResponse = await request(app)
      .post("/dashboard/api/api-keys")
      .set("x-api-key", "admin-key")
      .send({ name: "Customer Portal" })
      .expect(201);
    const created = createResponse.body as {
      id: string;
      name: string;
      key: string;
      keyPrefix: string;
      createdAt: string;
      billing: {
        plan: string;
        status: string;
        source: string;
        updatedAt: string;
      };
    };

    expect(created.name).toBe("Customer Portal");
    expect(created.key).toMatch(/^spk_/);
    expect(created.key.startsWith(created.keyPrefix)).toBe(true);

    await request(app)
      .get("/v1/accounts")
      .set("x-api-key", created.key)
      .expect(200);

    const listResponse = await request(app)
      .get("/dashboard/api/api-keys")
      .set("x-api-key", "admin-key")
      .expect(200);
    expect(listResponse.body.keys).toEqual([
      {
        id: created.id,
        name: "Customer Portal",
        key: `${created.keyPrefix}************************`,
        keyPrefix: created.keyPrefix,
        selectionReady: true,
        createdAt: created.createdAt,
        billing: {
          plan: "free",
          status: "active",
          source: "dashboard",
          updatedAt: created.billing.updatedAt,
          // A user's first dashboard key gets the 7-day reverse trial.
          trialExpiresAt: expect.any(String),
        },
        usage: expect.objectContaining({
          publishAttempts: 0,
          platformTypes: [],
        }),
        entitlements: {
          plan: "free",
          monthlyPublishLimit: 300,
          platformTypeLimit: null,
          engagement: true,
        },
      },
    ]);

    await request(app)
      .delete(`/dashboard/api/api-keys/${created.id}`)
      .set("x-api-key", "admin-key")
      .expect(200);
    await request(app)
      .get("/v1/accounts")
      .set("x-api-key", created.key)
      .expect(401);
  });

  it("rejects bare API-key auth for key management when Supabase auth is enabled", async () => {
    // Multi-tenant mode: a valid API key with NO Supabase session must not be
    // able to enumerate keys. The /auth/v1/user lookup returns 401, so there is
    // no resolved user — listing must 401 rather than leak every tenant's keys.
    const fetchMock = vi.fn(async () => new Response("no", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const apiKeyStore = createMemoryApiKeyStore();
    await apiKeyStore.create("tenant a", "user_a");
    await apiKeyStore.create("tenant b", "user_b");
    const app = createApp({
      apiKeys: ["admin-key"],
      adapter: createTestAdapter(),
      apiKeyStore,
      publicConfig: { supabaseUrl: "https://project.supabase.co" },
      supabaseServiceRoleKey: "service-role-key",
    });

    await request(app)
      .get("/dashboard/api/api-keys")
      .set("x-api-key", "admin-key")
      .expect(401);
  });

  it("allows signed-in Supabase users to create their first API key without an existing API key", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "user_123" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const app = createApp({
      apiKeys: ["admin-key"],
      adapter: createTestAdapter(),
      publicConfig: { supabaseUrl: "https://project.supabase.co" },
      supabaseServiceRoleKey: "service-role-key",
    });

    const response = await request(app)
      .post("/dashboard/api/api-keys")
      .set("authorization", "Bearer eyJ.supabase-session-token")
      .send({ name: "Default" })
      .expect(201);

    expect(fetchMock).toHaveBeenCalledWith(
      "https://project.supabase.co/auth/v1/user",
      expect.objectContaining({
        headers: expect.objectContaining({
          apikey: "service-role-key",
          Authorization: "Bearer eyJ.supabase-session-token",
        }),
      }),
    );
    expect(response.body).toEqual(
      expect.objectContaining({
        name: "Default",
        key: expect.stringMatching(/^spk_/),
        userId: "user_123",
      }),
    );
  });

  it("emails the key and records analytics when a signed-in user creates a key", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ id: "user_42", email: "owner@example.com" }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const sent: Array<{ to: string | string[]; subject: string }> = [];
    const events: Array<{
      eventType: string;
      apiKeyId?: string;
      apiKeyFingerprint?: string;
      properties?: Record<string, unknown>;
    }> = [];
    const apiKeyStore = createMemoryApiKeyStore();
    const createKey = vi.spyOn(apiKeyStore, "create");
    const app = createApp({
      apiKeys: ["admin-key"],
      adapter: createTestAdapter(),
      apiKeyStore,
      publicConfig: { supabaseUrl: "https://project.supabase.co" },
      supabaseServiceRoleKey: "service-role-key",
      mailer: {
        isConfigured: () => true,
        send: async (msg) => {
          sent.push({ to: msg.to, subject: msg.subject });
          return { id: "email_1" };
        },
      },
      analytics: {
        isConfigured: () => true,
        record: (event) => events.push(event),
      },
    });

    const response = await request(app)
      .post("/dashboard/api/api-keys")
      .set("authorization", "Bearer eyJ.session")
      .send({
        name: "Default",
        attribution: {
          utm_source: "openai",
          oppref: "gAAAAAb123",
          ignored: "drop-me",
        },
      })
      .expect(201);

    expect(response.body.key).toMatch(/^spk_/);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("owner@example.com");
    expect(sent[0].subject).toMatch(/API key/i);
    expect(events).toContainEqual(
      expect.objectContaining({
        eventType: "key_created",
        apiKeyId: response.body.id,
        apiKeyFingerprint: fingerprintApiKey(response.body.key),
        properties: expect.objectContaining({
          attribution: {
            utm_source: "openai",
            oppref: "gAAAAAb123",
          },
        }),
      }),
    );
    expect(createKey).toHaveBeenCalledWith(
      "Default",
      "user_42",
      expect.objectContaining({
        attribution: {
          utm_source: "openai",
          oppref: "gAAAAAb123",
        },
      }),
    );
  });

  it("inherits billing when a signed-in user creates a key from their own selected paid key", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "user_123" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const apiKeyStore = createMemoryApiKeyStore();
    // Owned by the signed-in user. An ownerless paid key never passes on its
    // billing (see tests/dashboard-tenant-isolation.test.ts).
    const paid = await apiKeyStore.create(
      "Stripe builder paid@example.com",
      "user_123",
      {
        billing: {
          plan: "builder",
          status: "active",
          source: "stripe",
          stripeCustomerId: "cus_paid",
          stripeSubscriptionId: "sub_paid",
          updatedAt: "2026-05-26T00:00:00.000Z",
        },
      },
    );
    const app = createApp({
      apiKeys: ["admin-key"],
      adapter: createTestAdapter(),
      apiKeyStore,
      publicConfig: { supabaseUrl: "https://project.supabase.co" },
      supabaseServiceRoleKey: "service-role-key",
    });

    const response = await request(app)
      .post("/dashboard/api/api-keys")
      .set("authorization", "Bearer eyJ.supabase-session-token")
      .set("x-api-key", paid.key)
      .send({ name: "Builder Customer Key" })
      .expect(201);

    expect(response.body).toEqual(
      expect.objectContaining({
        name: "Builder Customer Key",
        key: expect.stringMatching(/^spk_/),
        userId: "user_123",
        billing: expect.objectContaining({
          plan: "builder",
          status: "active",
          source: "stripe",
        }),
        entitlements: {
          plan: "builder",
          monthlyPublishLimit: 3000,
          platformTypeLimit: 13,
          engagement: false,
        },
      }),
    );

    await expect(apiKeyStore.lookup(response.body.key)).resolves.toMatchObject({
      billing: {
        plan: "builder",
        status: "active",
        source: "stripe",
        stripeCustomerId: "cus_paid",
        stripeSubscriptionId: "sub_paid",
      },
    });
  });
});
