import { afterEach, describe, expect, it, vi } from "vitest";
import { loadAdminInsights } from "../src/lib/admin-insights.js";

const NOW = new Date("2026-11-05T12:00:00.000Z");
const CREATED = "2026-11-01T10:00:00.000Z";
const RECENT = "2026-11-02T10:00:00.000Z";
const OLD = "2026-09-01T10:00:00.000Z";
const SECRET = "service-role-secret-never-in-model";
type Row = Record<string, unknown>;
type Fixture = { users?: Row[]; keys?: Row[]; events?: Row[]; feedback?: Row[] };
const user = (id: string, extra: Row = {}): Row => ({ id, email: `${id}@example.test`, created_at: CREATED, email_confirmed_at: CREATED, is_anonymous: false, ...extra });
const key = (id: string, userId: string, extra: Row = {}): Row => ({ id, user_id: userId, created_at: CREATED, revoked_at: null, key_fingerprint: `fp-${id}`, plan: "free", status: "active", source: "dashboard", ...extra });
const event = (id: string, type: string, extra: Row = {}): Row => ({ id, occurred_at: RECENT, event_type: type, api_key_id: null, api_key_fingerprint: null, ...extra });
const feedback = (id: string, extra: Row = {}): Row => ({ id, owner_user_id: "a", created_at: RECENT, category: "idea", page: "setup", message: "Please improve this step.", contact_email: null, ...extra });
const json = (body: unknown, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { headers: { "content-type": "application/json", ...headers } });
const options = (fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) => ({ supabaseUrl: "https://project.supabase.co", supabaseServiceRoleKey: SECRET, fetchImpl, now: () => NOW, ...extra });
function fixtureFetch(fixtures: Fixture, custom?: (url: URL, init: RequestInit | undefined) => Response | Promise<Response> | undefined): typeof fetch {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const override = custom?.(url, init);
    if (override) return override;
    if (url.pathname === "/auth/v1/admin/users") return json({ users: fixtures.users ?? [] });
    if (url.pathname === "/rest/v1/api_keys") return json(fixtures.keys ?? []);
    if (url.pathname === "/rest/v1/analytics_events") return json(fixtures.events ?? []);
    if (url.pathname === "/rest/v1/product_feedback") return json(fixtures.feedback ?? []);
    throw new Error("Unexpected mocked endpoint");
  }) as typeof fetch;
}

afterEach(() => { vi.useRealTimers(); });

describe("owner insights data coverage", () => {
  it("separates Auth registrations, billing access, checkout telemetry, and observed cohort stages", async () => {
    const fetchImpl = fixtureFetch({
      users: [user("a", { user_metadata: { admin: true, secret: "metadata-secret" } }), user("b", { email_confirmed_at: null }), user("c"), user("old", { created_at: OLD }), user("deleted", { deleted_at: RECENT }), user("anonymous", { is_anonymous: true })],
      keys: [
        key("ka", "a", { plan: "pro", source: "internal", key_hash: "hash-secret", key_ciphertext: "cipher-secret" }),
        key("ka-revoked", "a", { revoked_at: RECENT, plan: "pro", source: "stripe" }),
        key("kb", "b", { trialExpiresAt: "2026-11-10T10:00:00.000Z" }),
        key("kc", "c", { plan: "pro", status: "trialing", source: "stripe" }),
        key("ko", "old", { created_at: OLD, plan: "pro", source: "stripe" }),
      ],
      events: [
        event("checkout1", "signup", { sessionId: "cs_same", source: "stripe_checkout" }),
        event("checkout2", "signup", { sessionId: "cs_same", source: "stripe_checkout_webhook" }),
        event("connect-a", "connection_created", { api_key_fingerprint: "fp-ka" }),
        event("connect-a-duplicate", "connection_created", { apiKeyRecordId: "ka" }),
        event("publish-a", "publish_succeeded", { apiKeyRecordId: "ka" }),
        event("accepted-b", "publish_accepted", { api_key_id: "kb" }),
        event("old-connect", "connection_created", { api_key_id: "ko" }),
        event("before-registration", "publish_succeeded", { api_key_id: "kb", occurred_at: "2026-10-31T10:00:00.000Z" }),
        event("email-only", "publish_succeeded", { user_email: "b@example.test" }),
        event("landing1", "lp_view"), event("landing2", "lp_view"), event("landing-click", "lp_cta_click"), event("fanout1", "fanout_completed"),
        event("view1", "signup_view"), event("attempt1", "start_account_submit"), event("attempt2", "start_account_submit"), event("click1", "signup_checkout_click"),
      ],
      feedback: [feedback("qa-row", { message: "Internal QA fixture." }), feedback("not-qa", { message: "The word test alone must not classify me as QA." })],
    });
    const model = await loadAdminInsights(options(fetchImpl, { qaFeedbackIds: new Set(["qa-row"]) }));
    expect(model.summary).toMatchObject({ totalRegistrations: 4, verifiedRegistrations: 3, unverifiedRegistrations: 1, registrationsInPeriod: 3, keysCreatedInPeriod: 4, checkoutSessionsInPeriod: 1, activePaidPlanAccounts: 2, stripeTrialAccounts: 1, reverseTrialAccounts: 1, unclassifiedFeedbackInPeriod: 1, qaFeedbackInPeriod: 1, paymentVerification: "not_reconciled" });
    expect(model.funnel).toEqual({ registrations: 3, withKeys: 3, connected: 1, published: 1 });
    expect(model.activity).toEqual({ landingViews: 2, landingCtaClicks: 1, signupViews: 1, signupSubmitAttempts: 2, checkoutClicks: 1, connectionEvents: 3, publishSuccessEvents: 3, publishAcceptedEvents: 1, fanoutCompletedEvents: 1 });
    expect(model.notes).toContain("Update opt-ins are separate in the shared audience; not included here.");
    expect(model.notes.some((note) => note.includes("includes operator and test events"))).toBe(true);
    expect(model.registrations.find((row) => row.id === "a")).toMatchObject({ keyCount: 2, billingStates: ["active_paid_plan"] });
    expect(model.feedback.map((row) => row.classification)).toEqual(["qa", "unclassified"]);
    const output = JSON.stringify(model);
    for (const forbidden of [SECRET, "metadata-secret", "hash-secret", "cipher-secret", "stripeCustomerId", "key_fingerprint"]) expect(output).not.toContain(forbidden);
    for (const source of Object.values(model.sources)) expect(source.status).toBe("available");
  });

  it("shows old current accounts in the all-time table without adding them to period registration or cohort counts", async () => {
    const model = await loadAdminInsights(options(fixtureFetch({
      users: [user("old", { created_at: OLD }), user("recent"), user("deleted-old", { created_at: OLD, deleted_at: RECENT }), user("anonymous-old", { created_at: OLD, is_anonymous: true })],
      keys: [key("old-key", "old", { created_at: OLD, plan: "pro", source: "internal" }), key("new-key", "recent")],
      events: [event("old-connection", "connection_created", { api_key_id: "old-key" }), event("old-publish", "publish_succeeded", { api_key_id: "old-key" })],
    })));
    expect(model.registrations.map((row) => row.id)).toEqual(["recent", "old"]);
    expect(model.registrations.find((row) => row.id === "old")).toMatchObject({ createdAt: OLD, keyCount: 1, billingStates: ["active_paid_plan"] });
    expect(model.summary).toMatchObject({ totalRegistrations: 2, registrationsInPeriod: 1, keysCreatedInPeriod: 1, activePaidPlanAccounts: 1, paymentVerification: "not_reconciled" });
    expect(model.funnel).toEqual({ registrations: 1, withKeys: 1, connected: 0, published: 0 });
    expect(model.activity).toMatchObject({ connectionEvents: 1, publishSuccessEvents: 1 });
    expect(model.sources.registrations.status).toBe("available");
  });

  it("preserves independent source availability and never shows failures as zero", async () => {
    const fetchImpl = fixtureFetch({ users: [user("a")], feedback: [feedback("f")] }, (url) => url.pathname.endsWith("analytics_events") ? new Response(`secret raw provider payload ${SECRET}`, { status: 403 }) : undefined);
    const model = await loadAdminInsights(options(fetchImpl));
    expect(model.sources.events.status).toBe("unavailable");
    expect(model.sources.events.warning).toContain("HTTP 403");
    expect(model.summary.checkoutSessionsInPeriod).toBeNull();
    expect(Object.values(model.activity).every((count) => count === null)).toBe(true);
    expect(model.funnel.connected).toBeNull();
    expect(model.funnel.withKeys).toBe(0);
    expect(model.summary.totalRegistrations).toBe(1);
    expect(model.summary.unclassifiedFeedbackInPeriod).toBe(1);
    expect(JSON.stringify(model)).not.toContain(SECRET);
    expect(JSON.stringify(model)).not.toContain("secret raw provider payload");
  });

  it("keeps partial rows when a later page fails and marks derived totals unknown", async () => {
    const firstPage = Array.from({ length: 200 }, (_, i) => key(`key-${i}`, "a"));
    const fetchImpl = fixtureFetch({ users: [user("a")] }, (url) => {
      if (!url.pathname.endsWith("api_keys")) return undefined;
      return url.searchParams.get("offset") === "0" ? json(firstPage, { "content-range": "0-199/201" }) : new Response("private database error", { status: 500 });
    });
    const model = await loadAdminInsights(options(fetchImpl));
    expect(model.sources.keys).toMatchObject({ status: "partial", fetched: 200, total: 201 });
    expect(model.summary.keysCreatedInPeriod).toBeNull();
    expect(model.summary.activePaidPlanAccounts).toBeNull();
    expect(model.registrations[0].keyCount).toBeNull();
    expect(model.funnel.withKeys).toBeNull();
    expect(model.funnel.connected).toBeNull();
    expect(model.sources.registrations.status).toBe("available");
  });

  it("bounds Auth pagination, retains only projected data, and reports truncation", async () => {
    let authCalls = 0;
    const fetchImpl = fixtureFetch({}, (url) => {
      if (!url.pathname.endsWith("/admin/users")) return undefined;
      const page = Number(url.searchParams.get("page"));
      authCalls++;
      expect(url.searchParams.get("per_page")).toBe("200");
      return json({ users: Array.from({ length: 200 }, (_, i) => user(`user-${page}-${i}`)) }, { "x-total-count": "3000", link: '<https://project.supabase.co/auth/v1/admin/users?page=11>; rel="next"' });
    });
    const model = await loadAdminInsights(options(fetchImpl));
    expect(authCalls).toBe(10);
    expect(model.sources.registrations).toMatchObject({ status: "partial", fetched: 2000, total: 3000 });
    expect(model.summary.totalRegistrations).toBeNull();
    expect(model.funnel.registrations).toBeNull();
    expect(model.registrations).toHaveLength(100);
    expect(model.notes.some((note) => note.includes("latest 100 all-time registration"))).toBe(true);
  });

  it("uses actual REST page lengths for the next offset", async () => {
    const offsets: string[] = [];
    const fetchImpl = fixtureFetch({ users: [user("a")] }, (url) => {
      if (!url.pathname.endsWith("api_keys")) return undefined;
      const offset = url.searchParams.get("offset")!;
      offsets.push(offset);
      return offset === "0" ? json([key("k1", "a"), key("k2", "a")], { "content-range": "0-1/3" }) : json([key("k3", "a")], { "content-range": "2-2/3" });
    });
    const model = await loadAdminInsights(options(fetchImpl));
    expect(offsets).toEqual(["0", "2"]);
    expect(model.sources.keys.status).toBe("available");
    expect(model.summary.keysCreatedInPeriod).toBe(3);
    expect(model.registrations[0].keyCount).toBe(3);
  });

  it("marks repeated IDs across pages as partial instead of undercounting complete totals", async () => {
    const fetchImpl = fixtureFetch({ users: [user("a")] }, (url) => {
      if (!url.pathname.endsWith("api_keys")) return undefined;
      return url.searchParams.get("offset") === "0" ? json([key("k1", "a")], { "content-range": "0-0/2" }) : json([key("k1", "a")], { "content-range": "1-1/2" });
    });
    const model = await loadAdminInsights(options(fetchImpl));
    expect(model.sources.keys).toMatchObject({ status: "partial", fetched: 1, total: 2 });
    expect(model.summary.keysCreatedInPeriod).toBeNull();
    expect(model.registrations[0].keyCount).toBeNull();
  });

  it("marks changing totals and contradictory Auth pagination as partial", async () => {
    const fetchImpl = fixtureFetch({}, (url) => {
      if (url.pathname.endsWith("api_keys")) return url.searchParams.get("offset") === "0" ? json([key("k1", "a")], { "content-range": "0-0/2" }) : json([key("k2", "a"), key("k3", "a")], { "content-range": "1-2/3" });
      if (url.pathname.endsWith("/admin/users")) return json({ users: [user("a")] }, { "x-total-count": "2", link: '<https://project.supabase.co/auth/v1/admin/users?page=1>; rel="last"' });
      return undefined;
    });
    const model = await loadAdminInsights(options(fetchImpl));
    expect(model.sources.keys.status).toBe("partial");
    expect(model.sources.keys.warning).toContain("changed during pagination");
    expect(model.sources.registrations.status).toBe("partial");
    expect(model.summary.totalRegistrations).toBeNull();
    expect(model.summary.keysCreatedInPeriod).toBeNull();
  });

  it("follows Auth next links and excludes deleted and anonymous accounts", async () => {
    const calls: number[] = [];
    const fetchImpl = fixtureFetch({}, (url) => {
      if (!url.pathname.endsWith("/admin/users")) return undefined;
      const page = Number(url.searchParams.get("page"));
      calls.push(page);
      return page === 1 ? json({ users: [user("a"), user("deleted", { deleted_at: CREATED })] }, { "x-total-count": "3", link: '<https://project.supabase.co/auth/v1/admin/users?page=2&per_page=200>; rel="next", <https://project.supabase.co/auth/v1/admin/users?page=2>; rel="last"' }) : json({ users: [user("anonymous", { is_anonymous: true })] }, { "x-total-count": "3", link: '<https://project.supabase.co/auth/v1/admin/users?page=2>; rel="last"' });
    });
    const model = await loadAdminInsights(options(fetchImpl));
    expect(calls).toEqual([1, 2]);
    expect(model.summary.totalRegistrations).toBe(1);
    expect(model.sources.registrations).toMatchObject({ status: "available", fetched: 3, total: 3 });
  });

  it("does not turn a display limit into incomplete source coverage", async () => {
    const model = await loadAdminInsights(options(fixtureFetch({ users: Array.from({ length: 101 }, (_, i) => user(`u-${i}`)), feedback: Array.from({ length: 101 }, (_, i) => feedback(`f-${i}`)) })));
    expect(model.sources.registrations.status).toBe("available");
    expect(model.sources.feedback.status).toBe("available");
    expect(model.summary.registrationsInPeriod).toBe(101);
    expect(model.summary.unclassifiedFeedbackInPeriod).toBe(101);
    expect(model.registrations).toHaveLength(100);
    expect(model.feedback).toHaveLength(100);
  });

  it("projects REST leaves explicitly and bounds the requested period", async () => {
    const fetchImpl = fixtureFetch({});
    const model = await loadAdminInsights(options(fetchImpl, { days: 7 }));
    expect(model.days).toBe(7);
    for (const [input, init] of vi.mocked(fetchImpl).mock.calls) {
      const url = new URL(String(input));
      expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${SECRET}`);
      expect(init).toMatchObject({ method: "GET", cache: "no-store", redirect: "error" });
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      if (!url.pathname.startsWith("/rest/v1/")) continue;
      const select = url.searchParams.get("select")!;
      expect(select).not.toContain("*");
      expect(select).not.toMatch(/key_hash|key_ciphertext|credentials|user_email|stripeCustomerId/);
      expect(select.split(",")).not.toContain("properties");
      expect(select.split(",")).not.toContain("billing");
      expect(url.searchParams.get("limit")).toBe("200");
      if (url.pathname.endsWith("analytics_events")) {
        expect(url.searchParams.get("occurred_at")).toBe("gte.2026-10-29T12:00:00.000Z");
        for (const eventType of ["lp_view", "lp_cta_click", "connection_created", "publish_succeeded", "publish_accepted", "fanout_completed"]) expect(url.searchParams.get("event_type")).toContain(eventType);
      }
    }
  });

  it("rejects ambiguous identities and does not count queued publishes or unidentifiable checkouts", async () => {
    const model = await loadAdminInsights(options(fixtureFetch({ users: [user("a"), user("b")], keys: [key("ka", "a"), key("kb", "b")], events: [event("conflict", "connection_created", { api_key_id: "ka", api_key_fingerprint: "fp-kb" }), event("queued", "publish_accepted", { api_key_id: "ka" }), event("missing-session", "signup", { source: "stripe_checkout" })] })));
    expect(model.funnel).toEqual({ registrations: 2, withKeys: 2, connected: 0, published: 0 });
    expect(model.summary.checkoutSessionsInPeriod).toBeNull();
    expect(model.notes.some((note) => note.includes("conflicting account identifiers"))).toBe(true);
    expect(model.notes.some((note) => note.includes("no session ID"))).toBe(true);
  });

  it("treats malformed source rows as partial rather than silently omitting them from totals", async () => {
    const model = await loadAdminInsights(options(fixtureFetch({ users: [user("a"), { id: "bad", created_at: "not-a-date" }], feedback: [feedback("normal", { message: "test", contact_email: "qa@example.test" })] })));
    expect(model.sources.registrations.status).toBe("partial");
    expect(model.summary.totalRegistrations).toBeNull();
    expect(model.registrations.map((row) => row.id)).toEqual(["a"]);
    expect(model.feedback[0].classification).toBe("unclassified");
    expect(model.summary.qaFeedbackInPeriod).toBe(0);
  });

  it("times out a source even if fetch does not cooperate with AbortSignal", async () => {
    vi.useFakeTimers();
    const fetchImpl = fixtureFetch({ feedback: [feedback("f")] }, (url) => url.pathname.endsWith("/admin/users") ? new Promise<Response>(() => {}) : undefined);
    const pending = loadAdminInsights(options(fetchImpl));
    await vi.advanceTimersByTimeAsync(8_001);
    const model = await pending;
    expect(model.sources.registrations.status).toBe("unavailable");
    expect(model.sources.registrations.warning).toContain("timed out");
    expect(model.summary.totalRegistrations).toBeNull();
    expect(model.summary.unclassifiedFeedbackInPeriod).toBe(1);
  });

  it("bounds the total time spent paging a source", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fetchImpl = fixtureFetch({}, (url) => {
      if (!url.pathname.endsWith("/admin/users")) return undefined;
      const page = ++calls;
      return new Promise<Response>((resolve) => setTimeout(() => resolve(json({ users: Array.from({ length: 200 }, (_, i) => user(`u-${page}-${i}`)) }, { "x-total-count": "2000" })), 7_000));
    });
    const pending = loadAdminInsights(options(fetchImpl));
    await vi.advanceTimersByTimeAsync(20_001);
    const model = await pending;
    expect(calls).toBe(3);
    expect(model.sources.registrations).toMatchObject({ status: "partial", fetched: 400 });
    expect(model.sources.registrations.warning).toContain("timed out");
    expect(model.summary.totalRegistrations).toBeNull();
  });

  it.each(["declared", "streamed", "invalid-json", "invalid-shape"])("bounds %s source responses without exposing their content", async (kind) => {
    const fetchImpl = fixtureFetch({}, (url) => {
      if (!url.pathname.endsWith("product_feedback")) return undefined;
      if (kind === "declared") return new Response("sensitive-body", { headers: { "content-length": "2097153" } });
      if (kind === "streamed") return new Response("sensitive-body".repeat(170_000));
      if (kind === "invalid-json") return new Response(`sensitive-body-${SECRET}`);
      return json({ message: `sensitive-body-${SECRET}` });
    });
    const model = await loadAdminInsights(options(fetchImpl));
    expect(model.sources.feedback.status).toBe("unavailable");
    expect(model.summary.unclassifiedFeedbackInPeriod).toBeNull();
    expect(JSON.stringify(model)).not.toContain("sensitive-body");
    expect(JSON.stringify(model)).not.toContain(SECRET);
  });
});

describe("nullable feedback context", () => {
  it("keeps valid feedback with no submitted page, including explicitly marked QA", async () => {
    const missingPage = feedback("missing-page");
    delete missingPage.page;
    const model = await loadAdminInsights(options(fixtureFetch({ feedback: [feedback("qa-null-page", { page: null }), missingPage] }), { qaFeedbackIds: new Set(["qa-null-page"]) }));
    expect(model.sources.feedback.status).toBe("available");
    expect(model.summary).toMatchObject({ qaFeedbackInPeriod: 1, unclassifiedFeedbackInPeriod: 1 });
    expect(model.feedback).toEqual(expect.arrayContaining([expect.objectContaining({ id: "qa-null-page", page: null, classification: "qa" }), expect.objectContaining({ id: "missing-page", page: null, classification: "unclassified" })]));
  });
});
