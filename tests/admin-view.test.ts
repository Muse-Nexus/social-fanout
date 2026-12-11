import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { AdminInsights } from "../src/lib/admin-insights-types.js";
import { renderAdminDashboard, renderAdminLogin, renderAdminUnavailable } from "../src/routes/admin-view.js";

function fixture(): AdminInsights {
  const source = { status: "available" as const, fetched: 17, total: 17, warning: null };
  return {
    generatedAt: "2026-11-05T12:00:00.000Z", days: 30,
    sources: { registrations: { ...source }, keys: { ...source }, events: { ...source }, feedback: { ...source } },
    summary: {
      totalRegistrations: 17, verifiedRegistrations: 15, unverifiedRegistrations: 2,
      registrationsInPeriod: 3, verifiedInPeriod: 2, unverifiedInPeriod: 1,
      keysCreatedInPeriod: 4, checkoutSessionsInPeriod: 9, activePaidPlanAccounts: 6,
      stripeTrialAccounts: 2, reverseTrialAccounts: 1, unclassifiedFeedbackInPeriod: 1,
      qaFeedbackInPeriod: 1, paymentVerification: "not_reconciled",
    },
    funnel: { registrations: 3, withKeys: 2, connected: 1, published: 1 },
    activity: { signupViews: 21, signupSubmitAttempts: 8, checkoutClicks: 5, landingViews: 84, landingCtaClicks: 13, connectionEvents: 7, publishSuccessEvents: 3, publishAcceptedEvents: 10, fanoutCompletedEvents: 2 },
    registrations: [{ id: "account-1", email: "person@example.test", createdAt: "2026-11-04T12:00:00.000Z", verified: true, lastSignInAt: null, keyCount: 2, billingStates: ["active_paid_plan"] }],
    feedback: [
      { id: "feedback-1", ownerUserId: "account-1", category: "idea", message: "An unclassified suggestion", contactEmail: null, page: "setup", createdAt: "2026-11-04T14:00:00.000Z", classification: "unclassified" },
      { id: "qa-1", ownerUserId: "qa-account", category: "bug", message: "Explicit internal QA fixture", contactEmail: "qa@example.test", page: "dashboard", createdAt: "2026-11-04T15:00:00.000Z", classification: "qa" },
    ], notes: ["Cohort joins use account identity."],
  };
}

describe("owner insights rendering", () => {
  it("distinguishes auth completion, all-time totals, checkout and billing states", () => {
    const html = renderAdminDashboard(fixture());
    expect(html).toContain("Social Fanout");
    expect(html).not.toContain("PostFizz");
    expect(html).toMatch(/New registrations<\/h2><strong[^>]*>3<\/strong>/);
    expect(html).toMatch(/Verified registrations<\/h2><strong[^>]*>2<\/strong>/);
    expect(html).toContain("Current auth accounts: 17 (15 verified, 2 unverified)");
    expect(html).toMatch(/Active paid-plan access<\/h2><strong[^>]*>6<\/strong>/);
    expect(html).toContain('>9</span><span class="mini-label">Checkout fulfilled');
    expect(html).toContain("Checkout fulfillment is not proof of payment");
    expect(html).toContain("Stripe trials");
    expect(html).toContain("Free reverse trials");
    expect(html).toContain("Views and attempts are not completed registrations");
    expect(html).toContain("not a sequential conversion rate");
  });

  it("shows whole-product usage independently of a quiet registration cohort and labels raw events honestly", () => {
    const model = fixture();
    model.funnel = { registrations: 0, withKeys: 0, connected: 0, published: 0 };
    const html = renderAdminDashboard(model);
    expect(html).toContain('id="activity-title">Whole-product activity');
    expect(html).toContain('>3</span><span class="mini-label">Publish success events');
    expect(html).toContain('>10</span><span class="mini-label">Publish accepted events');
    expect(html).toContain("including owner and test activity");
    expect(html).toContain("not unique people or conversion rates");
    expect(html).toContain("Fan-out completion does not prove delivery to every target");
    expect(html).toContain("The publish stage requires a recorded success event");
    for (const key of Object.keys(model.activity) as (keyof typeof model.activity)[]) model.activity[key] = null;
    const unavailable = renderAdminDashboard(model);
    expect(unavailable).toContain('>Unknown</span><span class="mini-label">Publish success events');
  });

  it("escapes hostile identity, feedback, source warnings, notes and login messages as text", () => {
    const model = fixture();
    const attack = '<img src=x onerror="alert(1)"></script><script>alert(2)</script>&\'';
    model.registrations[0] = { ...model.registrations[0], id: attack, email: attack, billingStates: [attack] };
    model.feedback[0] = { ...model.feedback[0], ownerUserId: attack, category: attack, message: attack, contactEmail: attack, page: attack };
    model.sources.events.warning = attack;
    model.notes = [attack];
    for (const html of [renderAdminDashboard(model), renderAdminLogin(attack), renderAdminUnavailable(attack)]) {
      expect(html).not.toContain(attack);
      expect(html).not.toContain("<img src=x");
      expect(html).not.toContain("<script>alert");
      expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
      expect(html).toContain("&amp;&#39;");
    }
    expect(renderAdminDashboard(model)).toContain('data-registration-id="&lt;img');
  });

  it("places explicit QA messages in their own panel and does not assert customer provenance", () => {
    const html = renderAdminDashboard(fixture());
    const ordinary = html.slice(html.indexOf('id="feedback-title"'), html.indexOf('id="qa-title"'));
    const qa = html.slice(html.indexOf('id="qa-title"'), html.indexOf('id="coverage-title"'));
    expect(ordinary).toContain("An unclassified suggestion");
    expect(ordinary).not.toContain("Explicit internal QA fixture");
    expect(qa).toContain("Explicit internal QA fixture");
    expect(qa).not.toContain("An unclassified suggestion");
    expect(html).toContain("not been identified as customer or internal feedback");
    expect(html).toContain("Optional contact</dt><dd>Not provided");
    expect(html).toContain("Optional contact</dt><dd>qa@example.test");
  });

  it("shows unavailable and partial sources without inventing zeros or empty-state certainty", () => {
    const model = fixture();
    model.sources.registrations = { status: "unavailable", fetched: 0, total: null, warning: "Auth source timed out" };
    model.sources.feedback = { status: "partial", fetched: 10, total: null, warning: "Row limit reached" };
    model.summary.registrationsInPeriod = null;
    model.summary.verifiedInPeriod = null;
    model.summary.unclassifiedFeedbackInPeriod = null;
    model.registrations = [];
    model.feedback = [];
    const html = renderAdminDashboard(model);
    expect(html).toMatch(/New registrations<\/h2><strong[^>]*>Unknown<\/strong>/);
    expect(html).toContain("Auth source timed out");
    expect(html).toContain("Row limit reached");
    expect(html).toContain("Registration details are unavailable or incomplete");
    expect(html).toContain("No matching submissions in the available rows. Coverage is incomplete.");
    expect(html).not.toContain("No current auth accounts were found.");
    expect(html).not.toContain("No unclassified submissions in this period.");
    model.sources.feedback = { status: "available", fetched: 0, total: 0, warning: null };
    expect(renderAdminDashboard(model)).toContain("No unclassified submissions in this period.");
  });

  it("provides accessible range controls, keyboard-scrollable tables and same-origin assets", () => {
    const html = renderAdminDashboard(fixture());
    expect(html).toContain('href="#insights"');
    expect(html).toContain('<label for="days">Reporting period</label>');
    expect(html).toContain('<option value="30" selected>Last 30 days</option>');
    for (const days of [7, 90]) expect(html).toContain(`<option value="${days}">Last ${days} days</option>`);
    expect(html).toContain('tabindex="0" role="region" aria-label="Registration details');
    expect(html).toContain('scope="col">Verification');
    expect(html).toContain('id="registrations-title">Registered accounts');
    expect(html).toContain("Current auth accounts across all registration dates, newest first");
    expect(html).toContain('@media(max-width:700px)');
    expect(html).toContain('<script src="/admin-insights.js" defer></script>');
    expect(html).not.toMatch(/(?:src|href)="https?:\/\//);
    expect(html).not.toContain('<script>');
    expect(renderAdminLogin()).toContain('method="post" action="/admin/login"');
    expect(renderAdminLogin()).toContain('name="token" type="password" autocomplete="current-password"');
    expect(renderAdminLogin()).not.toContain('name="email"');
  });

  it("offers the existing account flow only when server-side owner account access is configured", () => {
    const disabled = renderAdminLogin();
    expect(disabled).toContain('href="/login.html?next=%2Fadmin"');
    expect(disabled).toContain("Owner account access needs to be configured");
    expect(disabled).toMatch(/id="owner-account-continue"[^>]* disabled>/);
    expect(disabled).not.toContain('<script src="/admin-insights.js"');
    const enabled = renderAdminLogin(undefined, { accountSignInEnabled: true });
    expect(enabled).not.toMatch(/id="owner-account-continue"[^>]* disabled>/);
    expect(enabled).toContain('<script src="/admin-insights.js" defer>');
    expect(enabled).toContain("<summary");
  });
});

class Element {
  dataset: Record<string, string> = {};
  textContent = "";
  hidden = true;
  disabled = false;
  className = "";
  href = "";
  tabIndex = 0;
  children: Element[] = [];
  listeners = new Map<string, () => void | Promise<void>>();
  focused = false;
  addEventListener(name: string, fn: () => void | Promise<void>): void { this.listeners.set(name, fn); }
  querySelectorAll(): Element[] { return this.children.filter((child) => child.dataset.registrationId); }
  replaceChildren(...elements: Element[]): void { this.children = elements; }
  removeAttribute(name: string): void { if (name === "data-snapshot-at") delete this.dataset.snapshotAt; }
  append(...elements: Element[]): void { this.children.push(...elements); }
  focus(): void { this.focused = true; }
}

const script = readFileSync("public/admin-insights.js", "utf8");
function browser() {
  const workspace = new Element();
  workspace.dataset = { snapshotAt: "2026-11-05T12:00:00.000Z", days: "30" };
  const initial = new Element(); initial.dataset.registrationId = "existing";
  workspace.children = [initial];
  const status = new Element();
  const refresh = new Element();
  let nextTimer = 0;
  const timers = new Map<number, { fn: () => Promise<void>; delay: number }>();
  type BrowserEvent = { persisted?: boolean; key?: string | null };
  const events = new Map<string, (event?: BrowserEvent) => void | Promise<void>>();
  const fetchImpl = vi.fn();
  const identitySets: Set<unknown>[] = [];
  class IdentitySet<T> extends Set<T> {
    constructor(values?: Iterable<T>) { super(values); identitySets.push(this); }
  }
  const document = {
    hidden: false, title: "Owner insights · Social Fanout",
    querySelector: () => workspace,
    getElementById: (id: string) => id === "registration-watch" ? status : id === "refresh-insights" ? refresh : null,
    createElement: () => new Element(),
    addEventListener: (name: string, fn: (event?: BrowserEvent) => void | Promise<void>) => events.set(name, fn),
  };
  const window = {
    setTimeout: (fn: () => Promise<void>, delay: number) => { const id = ++nextTimer; timers.set(id, { fn, delay }); return id; },
    clearTimeout: (id: number) => timers.delete(id),
    addEventListener: (name: string, fn: (event?: BrowserEvent) => void | Promise<void>) => events.set(name, fn),
    location: { reload: vi.fn() },
  };
  runInNewContext(script, { document, window, fetch: fetchImpl, Date, Set: IdentitySet, Array });
  const response = (rows: { id: string; createdAt: string }[], source = "available") => ({ ok: true, status: 200, json: async () => ({ sources: { registrations: { status: source } }, registrations: rows }) });
  const tick = async () => {
    const [id, timer] = [...timers][0] ?? [];
    if (!timer) throw new Error("No pending registration check");
    timers.delete(id);
    expect(timer.delay).toBe(60_000);
    await timer.fn();
  };
  return { workspace, status, refresh, timers, events, fetchImpl, document, window, response, tick, identitySets };
}

describe("in-page registration alerts", () => {
  it("counts distinct new auth IDs since the opening snapshot, ignores old rows, and refreshes on request", async () => {
    const b = browser();
    expect(b.fetchImpl).not.toHaveBeenCalled();
    expect(b.status.textContent).toContain("Watching for new registrations");
    const rows = [
      { id: "existing", createdAt: "2026-11-05T12:01:00.000Z" },
      { id: "old-unseen", createdAt: "2026-11-04T12:01:00.000Z" },
      { id: "new", createdAt: "2026-11-05T12:01:00.000Z" },
    ];
    b.fetchImpl.mockResolvedValue(b.response(rows));
    await b.tick();
    await b.tick();
    expect(b.status.textContent).toBe("1 new registration found since this tab opened. Refresh to view.");
    expect(b.fetchImpl.mock.calls[0]).toEqual(["/admin/api/insights?days=30", { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } }]);
    expect(b.workspace.children).toHaveLength(1);
    b.refresh.listeners.get("click")!();
    expect(b.window.location.reload).toHaveBeenCalledOnce();
  });

  it("suspends checks in hidden tabs and verifies immediately before resuming a one-minute cadence", async () => {
    const b = browser();
    b.document.hidden = true;
    b.events.get("visibilitychange")!();
    expect(b.timers.size).toBe(0);
    expect(b.fetchImpl).not.toHaveBeenCalled();
    b.document.hidden = false;
    b.fetchImpl.mockResolvedValue(b.response([]));
    await b.events.get("visibilitychange")!();
    expect(b.fetchImpl).toHaveBeenCalledOnce();
    await b.tick();
    expect(b.fetchImpl).toHaveBeenCalledTimes(2);
    b.events.get("pagehide")!();
    expect(b.timers.size).toBe(0);
    b.events.get("pageshow")!({ persisted: true });
    expect(b.window.location.reload).toHaveBeenCalledOnce();
  });

  it.each(["spa_sb_token", null])("wipes private data when another tab changes the existing browser account context (%s)", async (key) => {
    const b = browser();
    const event = { key, get newValue(): string { throw new Error("Must not inspect token values"); }, get oldValue(): string { throw new Error("Must not inspect token values"); } };
    expect(() => b.events.get("storage")!(event)).not.toThrow();
    expect(b.workspace.querySelectorAll()).toEqual([]);
    expect(b.workspace.children[0].textContent).toBe("Owner session expired");
    expect(b.identitySets.every((set) => set.size === 0)).toBe(true);
    expect(b.timers.size).toBe(0);
    await b.events.get("visibilitychange")!();
    expect(b.fetchImpl).not.toHaveBeenCalled();
    expect(b.timers.size).toBe(0);
  });

  it("ignores unrelated cross-tab storage changes", () => {
    const b = browser();
    b.events.get("storage")!({ key: "unrelated-preference" });
    expect(b.workspace.querySelectorAll()).toHaveLength(1);
    expect(b.timers.size).toBe(1);
  });

  it("preserves detected registrations after failed or partial fetches", async () => {
    const b = browser();
    b.fetchImpl.mockResolvedValueOnce(b.response([{ id: "new", createdAt: "2026-11-05T12:01:00Z" }]));
    await b.tick();
    b.fetchImpl.mockRejectedValueOnce(new Error("network failure"));
    await b.tick();
    expect(b.status.textContent).toContain("1 new registration found since this tab opened");
    expect(b.status.textContent).toContain("Registration check unavailable");
    b.fetchImpl.mockResolvedValueOnce(b.response([], "partial"));
    await b.tick();
    expect(b.status.textContent).toContain("1 new registration found since this tab opened");
    expect(b.timers.size).toBe(1);
  });

  it("clears private DOM and stops polling when the owner session expires", async () => {
    const b = browser();
    b.fetchImpl.mockResolvedValueOnce({ ok: false, status: 401 });
    await b.tick();
    expect(b.workspace.querySelectorAll()).toEqual([]);
    expect(b.workspace.children.map((node) => node.textContent)).toEqual(["Owner session expired", "Sign in again to view private account data.", "Sign in"]);
    expect(b.workspace.dataset.snapshotAt).toBeUndefined();
    expect(b.workspace.children[0].focused).toBe(true);
    expect(b.document.title).toContain("Session expired");
    expect(b.timers.size).toBe(0);
    b.events.get("visibilitychange")!();
    expect(b.timers.size).toBe(0);
  });

  it("wipes identities and submitted content before history caching or a restored-page reload can fail", async () => {
    const b = browser();
    b.workspace.children[0].textContent = "private.person@example.test";
    const feedback = new Element(); feedback.textContent = "Private submitted feedback";
    b.workspace.children.push(feedback);
    b.fetchImpl.mockResolvedValueOnce(b.response([{ id: "new-private-id", createdAt: "2026-11-05T12:01:00Z" }]));
    await b.tick();
    expect(b.identitySets.some((set) => set.size > 0)).toBe(true);
    b.events.get("pagehide")!();
    expect(b.workspace.children).toEqual([]);
    expect(b.workspace.querySelectorAll()).toEqual([]);
    expect(b.workspace.dataset.snapshotAt).toBeUndefined();
    expect(b.identitySets.every((set) => set.size === 0)).toBe(true);
    expect(b.timers.size).toBe(0);
    // Simulate a restored snapshot: content must be cleared before navigation,
    // including when the reload fails and no replacement document arrives.
    b.workspace.children.push(feedback);
    b.window.location.reload.mockImplementationOnce(() => {
      expect(b.workspace.children).toEqual([]);
      expect(b.identitySets.every((set) => set.size === 0)).toBe(true);
      throw new Error("Reload failed offline");
    });
    expect(() => b.events.get("pageshow")!({ persisted: true })).toThrow("Reload failed offline");
    expect(b.workspace.children).toEqual([]);
  });

  it("does not repopulate private IDs when an in-flight registration response completes after pagehide", async () => {
    const b = browser();
    let resolveResponse!: (response: ReturnType<typeof b.response>) => void;
    b.fetchImpl.mockReturnValueOnce(new Promise((resolve) => { resolveResponse = resolve; }));
    const pending = b.tick();
    b.events.get("pagehide")!();
    resolveResponse(b.response([{ id: "new-private-id", createdAt: "2026-11-05T12:01:00Z" }]));
    await pending;
    expect(b.workspace.children).toEqual([]);
    expect(b.identitySets.every((set) => set.size === 0)).toBe(true);
    expect(b.timers.size).toBe(0);
  });

  it("does not persist identities or use external notification and HTML injection APIs", () => {
    expect(script).not.toMatch(/localStorage|sessionStorage|indexedDB|Notification|sendBeacon|innerHTML|insertAdjacentHTML|https?:\/\//);
  });
});

describe("existing account owner sign-in enhancement", () => {
  function loginBrowser(statusCode: number, configured = true) {
    const button = new Element(); button.disabled = !configured;
    const status = new Element();
    const fetchImpl = vi.fn(async () => ({ ok: statusCode === 200, status: statusCode }));
    const assign = vi.fn();
    runInNewContext(script, {
      document: { getElementById: (id: string) => id === "owner-account-continue" ? button : id === "owner-account-status" ? status : null, querySelector: () => null },
      window: { location: { assign } }, fetch: fetchImpl,
    });
    return { button, status, fetchImpl, assign };
  }

  it("exchanges the existing same-origin cookie without reading or storing a browser token", async () => {
    const b = loginBrowser(200);
    const pending = b.button.listeners.get("click")!();
    expect(b.button.disabled).toBe(true);
    await pending;
    expect(b.fetchImpl.mock.calls).toEqual([["/admin/login/session", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } }]]);
    expect(b.assign).toHaveBeenCalledWith("/admin");
    expect(script).not.toMatch(/document\.cookie|localStorage\.getItem|sessionStorage\.getItem|event\.(newValue|oldValue)|pf_sb_token|Authorization|Bearer/);
  });

  it.each([401, 403, 503])("keeps unauthorized or unavailable sessions out of the owner dashboard (%i)", async (code) => {
    const b = loginBrowser(code);
    await b.button.listeners.get("click")!();
    expect(b.assign).not.toHaveBeenCalled();
    expect(b.status.textContent.length).toBeGreaterThan(20);
    expect(b.button.disabled).toBe(false);
  });

  it("cannot start a disabled account sign-in flow", () => {
    const b = loginBrowser(200, false);
    expect(b.button.listeners.has("click")).toBe(false);
    expect(b.fetchImpl).not.toHaveBeenCalled();
  });
});
