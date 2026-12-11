import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAdminRouter, type AdminRouterOptions } from "../src/routes/admin.js";
import { loadAdminInsights } from "../src/lib/admin-insights.js";
import type { AdminInsights } from "../src/lib/admin-insights-types.js";

vi.mock("../src/lib/admin-insights.js", () => ({ loadAdminInsights: vi.fn() }));
const TOKEN = "owner-secret-" + "A".repeat(40);
const ORIGIN = "https://socialfanout.test";
const NOW = new Date("2026-11-05T12:00:00.000Z");
const fixture: AdminInsights = {
  generatedAt: NOW.toISOString(), days: 30,
  sources: Object.fromEntries(["registrations", "keys", "events", "feedback"].map((key) => [key, { status: "available", fetched: 0, total: 0, warning: null }])) as AdminInsights["sources"],
  summary: { totalRegistrations: 0, verifiedRegistrations: 0, unverifiedRegistrations: 0, registrationsInPeriod: 0, verifiedInPeriod: 0, unverifiedInPeriod: 0, keysCreatedInPeriod: 0, checkoutSessionsInPeriod: 0, activePaidPlanAccounts: 0, stripeTrialAccounts: 0, reverseTrialAccounts: 0, unclassifiedFeedbackInPeriod: 0, qaFeedbackInPeriod: 0, paymentVerification: "not_reconciled" },
  funnel: { registrations: 0, withKeys: 0, connected: 0, published: 0 },
  activity: { signupViews: 0, signupSubmitAttempts: 0, checkoutClicks: 0, landingViews: 0, landingCtaClicks: 0, connectionEvents: 0, publishSuccessEvents: 0, publishAcceptedEvents: 0, fanoutCompletedEvents: 0 },
  registrations: [], feedback: [], notes: [],
};
function app(overrides: Partial<AdminRouterOptions> = {}): express.Express {
  const server = express();
  server.use(createAdminRouter({ adminToken: TOKEN, publicOrigin: ORIGIN, supabaseUrl: "https://project.test", supabaseServiceRoleKey: "service-secret", now: () => NOW, ...overrides }));
  return server;
}
function cookies(response: request.Response): string[] {
  const value = response.headers["set-cookie"] as string[] | string | undefined;
  return value ? typeof value === "string" ? [value] : value : [];
}
async function login(server: express.Express): Promise<string> {
  const response = await request(server).post("/admin/login").set("Origin", ORIGIN).type("form").send({ token: TOKEN });
  expect(response.status).toBe(303);
  return cookies(response).find((cookie) => cookie.startsWith("__Host-socialfanout_owner="))!.split(";")[0]!;
}

beforeEach(() => {
  vi.mocked(loadAdminInsights).mockReset();
  vi.mocked(loadAdminInsights).mockResolvedValue(fixture);
});

describe("owner-only admin access", () => {
  it("exchanges the existing secret through POST for a signed short-lived secure cookie", async () => {
    const server = app();
    const response = await request(server).post("/admin/login").set("Origin", ORIGIN).type("form").send({ token: TOKEN });
    expect(response.status).toBe(303);
    expect(response.headers.location).toBe("/admin");
    const cookie = cookies(response).join(";");
    expect(cookie).toContain("__Host-socialfanout_owner=v1.");
    for (const flag of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/", "Max-Age=1800"]) expect(cookie).toContain(flag);
    expect(cookie).not.toContain(TOKEN);
    expect(response.text).not.toContain(TOKEN);
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it("authenticates JSON and HTML using only the signed owner session", async () => {
    const server = app();
    const cookie = await login(server);
    const json = await request(server).get("/admin/api/insights?days=7").set("Cookie", cookie);
    expect(json.status).toBe(200);
    expect(json.body.generatedAt).toBe(NOW.toISOString());
    expect(loadAdminInsights).toHaveBeenCalledWith(expect.objectContaining({ days: 7, supabaseServiceRoleKey: "service-secret" }));
    const html = await request(server).get("/admin").set("Cookie", cookie);
    expect(html.status).toBe(200);
    expect(html.type).toBe("text/html");
    const health = await request(server).get("/admin/health").set("Cookie", cookie);
    expect(health.body).toEqual({ ok: true });
    expect(loadAdminInsights).toHaveBeenCalledTimes(2);
  });

  it("removes legacy query credentials without granting access or reading data", async () => {
    const response = await request(app()).get(`/admin?token=${TOKEN}`);
    expect(response.status).toBe(303);
    expect(response.headers.location).toBe("/admin");
    expect(cookies(response).some((cookie) => cookie.startsWith("__Host-socialfanout_owner="))).toBe(false);
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it.each(["/admin", "/admin/api/insights", "/admin/health"])("protects %s before data fetch, ignoring old cookies, API keys and customer JWTs", async (path) => {
    const response = await request(app()).get(path).set("Cookie", `pf_admin=${TOKEN}`).set("x-api-key", TOKEN).set("Authorization", "Bearer customer-jwt");
    expect(response.status).toBe(401);
    expect(cookies(response).join(";")).toContain("pf_admin=;");
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it.each([undefined, "https://attacker.test", "null", "http://socialfanout.test", "https://socialfanout.test.attacker.test"])("rejects login origin %s before reading data", async (origin) => {
    let operation = request(app()).post("/admin/login").type("form");
    if (origin !== undefined) operation = operation.set("Origin", origin);
    const response = await operation.send({ token: TOKEN });
    expect(response.status).toBe(403);
    expect(cookies(response)).toEqual([]);
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it("rejects a cross-site browser login even if an Origin header is supplied", async () => {
    const response = await request(app()).post("/admin/login").set("Origin", ORIGIN).set("Sec-Fetch-Site", "cross-site").type("form").send({ token: TOKEN });
    expect(response.status).toBe(403);
  });

  it("does not echo an invalid submitted secret", async () => {
    const response = await request(app()).post("/admin/login").set("Origin", ORIGIN).type("form").send({ token: "submitted-sensitive-value" });
    expect(response.status).toBe(401);
    expect(response.text).not.toContain("submitted-sensitive-value");
    expect(cookies(response)).toEqual([]);
  });

  it("bounds sign-in attempts and supplies a retry delay", async () => {
    const server = app();
    for (let index = 0; index < 5; index += 1) {
      const response = await request(server).post("/admin/login").set("Origin", ORIGIN).type("form").send({ token: "wrong" });
      expect(response.status).toBe(401);
    }
    const blocked = await request(server).post("/admin/login").set("Origin", ORIGIN).type("form").send({ token: TOKEN });
    expect(blocked.status).toBe(429);
    expect(blocked.headers["retry-after"]).toBe("900");
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it.each([{ adminToken: "short" }, { adminToken: undefined }, { publicOrigin: undefined }, { publicOrigin: "https://socialfanout.test/other" }, { publicOrigin: "http://public.test" }])("fails closed for unsafe or missing owner configuration", async (options) => {
    const server = app(options);
    expect((await request(server).get("/admin")).status).toBe(503);
    expect((await request(server).post("/admin/login").set("Origin", ORIGIN).send({ token: TOKEN })).status).toBe(503);
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it("rejects tampered, duplicate, malformed and expired sessions without source access", async () => {
    let clock = NOW;
    const server = app({ now: () => clock });
    const cookie = await login(server);
    for (const invalid of [cookie + "x", cookie + "; " + cookie, "__Host-socialfanout_owner=%E0%A4%A", `__Host-socialfanout_owner=${TOKEN}`]) {
      expect((await request(server).get("/admin/api/insights").set("Cookie", invalid)).status).toBe(401);
    }
    clock = new Date(NOW.getTime() + 1800_000);
    expect((await request(server).get("/admin/api/insights").set("Cookie", cookie)).status).toBe(401);
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it("rotating the existing admin secret invalidates previously signed sessions", async () => {
    const cookie = await login(app());
    const response = await request(app({ adminToken: TOKEN + "rotated" })).get("/admin/api/insights").set("Cookie", cookie);
    expect(response.status).toBe(401);
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it("requires exact same-origin logout and clears the secure session", async () => {
    const server = app();
    const cookie = await login(server);
    const rejected = await request(server).post("/admin/logout").set("Cookie", cookie);
    expect(rejected.status).toBe(403);
    expect(cookies(rejected)).toEqual([]);
    const accepted = await request(server).post("/admin/logout").set("Cookie", cookie).set("Origin", ORIGIN);
    expect(accepted.status).toBe(303);
    expect(cookies(accepted).join(";")).toContain("__Host-socialfanout_owner=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0");
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it.each(["/admin", "/admin/health", "/admin/api/insights"])("marks %s private, non-indexable and unable to leak referrers or embed frames", async (path) => {
    const response = await request(app()).get(path);
    expect(response.headers["cache-control"]).toContain("private, no-store");
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
    expect(response.headers["x-robots-tag"]).toContain("noindex");
    expect(response.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(response.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(response.headers["content-security-policy"]).not.toContain("https:");
  });

  it("rejects unbounded period filters before source access", async () => {
    const server = app();
    const cookie = await login(server);
    for (const query of ["days=1", "days=30&days=90", "days=30;drop table users", "days[bad]=7"]) {
      const response = await request(server).get("/admin/api/insights?" + query).set("Cookie", cookie);
      expect(response.status).toBe(400);
    }
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it("returns a safe unavailable boundary instead of leaking backend errors", async () => {
    const server = app();
    const cookie = await login(server);
    vi.mocked(loadAdminInsights).mockRejectedValue(new Error("service-secret CUSTOMER CONTENT https://private.test/token"));
    const response = await request(server).get("/admin/api/insights").set("Cookie", cookie);
    expect(response.status).toBe(503);
    expect(response.text).not.toMatch(/service-secret|CUSTOMER CONTENT|private\.test/);
  });

  it("does not fetch when the owner session exists but the data connection is absent", async () => {
    const server = app({ supabaseServiceRoleKey: undefined });
    const cookie = await login(server);
    expect((await request(server).get("/admin/api/insights").set("Cookie", cookie)).status).toBe(503);
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });
});

const OWNER_ID = "12345678-1234-1234-1234-123456789012";
function browserJwt(payload: Record<string, unknown> = {}): string {
  return `${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ sub: OWNER_ID, role: "authenticated", ...payload })).toString("base64url")}.signature`;
}
function ownerVerification(body: unknown = { id: OWNER_ID, email_confirmed_at: "2026-01-01T00:00:00Z", is_anonymous: false }): typeof fetch {
  return vi.fn(async () => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
}

describe("explicitly configured owner account sign-in", () => {
  it("stays disabled with an empty allowlist and never calls the account service", async () => {
    const fetchImpl = ownerVerification();
    const response = await request(app({ fetchImpl })).post("/admin/login/session").set("Origin", ORIGIN).set("Cookie", `pf_sb_token=${browserJwt()}`);
    expect(response.status).toBe(404);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(cookies(response)).toEqual([]);
  });

  it("exchanges an existing browser session only after verifying its immutable owner ID", async () => {
    const fetchImpl = ownerVerification();
    const bearer = browserJwt();
    const server = app({ ownerUserIds: new Set([OWNER_ID]), fetchImpl });
    const response = await request(server).post("/admin/login/session").set("Origin", ORIGIN).set("Cookie", `pf_sb_token=${encodeURIComponent(bearer)}`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledWith("https://project.test/auth/v1/user", expect.objectContaining({ method: "GET", redirect: "error", cache: "no-store", headers: expect.objectContaining({ Authorization: `Bearer ${bearer}`, apikey: "service-secret" }) }));
    const cookie = cookies(response).find((value) => value.startsWith("__Host-socialfanout_owner="))!;
    expect(cookie).toContain("HttpOnly; Secure; SameSite=Strict");
    expect(cookie).not.toContain(TOKEN);
    expect(response.text).not.toContain(bearer);
    const insights = await request(server).get("/admin/api/insights").set("Cookie", `${cookie.split(";")[0]!}; pf_sb_token=${bearer}`);
    expect(insights.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("also verifies explicit bearer sessions without accepting customer metadata or email as owner authority", async () => {
    const fetchImpl = ownerVerification({ id: "ordinary-customer", email: "mark@example.test", email_confirmed_at: "2026-01-01T00:00:00Z", user_metadata: { admin: true, owner: true, role: "admin", id: OWNER_ID } });
    const response = await request(app({ ownerUserIds: new Set([OWNER_ID]), fetchImpl })).post("/admin/login/session").set("Origin", ORIGIN).set("Authorization", `Bearer ${browserJwt({ user_metadata: { admin: true } })}`);
    expect(response.status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(cookies(response)).toEqual([]);
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it.each([{ is_anonymous: true }, { deleted_at: "2026-11-01T00:00:00Z" }, { email_confirmed_at: null }, { id: "other-user" }])("denies unconfirmed, anonymous, deleted and non-owner accounts", async (override) => {
    const fetchImpl = ownerVerification({ id: OWNER_ID, email_confirmed_at: "2026-01-01T00:00:00Z", is_anonymous: false, ...override });
    const response = await request(app({ ownerUserIds: new Set([OWNER_ID]), fetchImpl })).post("/admin/login/session").set("Origin", ORIGIN).set("Authorization", `Bearer ${browserJwt()}`);
    expect(response.status).toBe(401);
    expect(cookies(response)).toEqual([]);
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it.each([undefined, "https://attacker.test", "null"])("requires same-origin proof before verifying the existing account", async (origin) => {
    const fetchImpl = ownerVerification();
    let operation = request(app({ ownerUserIds: new Set([OWNER_ID]), fetchImpl })).post("/admin/login/session").set("Cookie", `pf_sb_token=${browserJwt()}`);
    if (origin !== undefined) operation = operation.set("Origin", origin);
    const response = await operation;
    expect(response.status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([{ client_id: "oauth-client" }, { client_id: "" }, { client_id: 42 }])("denies third-party OAuth and MCP grants before the account service", async (claims) => {
    const fetchImpl = ownerVerification();
    const response = await request(app({ ownerUserIds: new Set([OWNER_ID]), fetchImpl })).post("/admin/login/session").set("Origin", ORIGIN).set("Authorization", `Bearer ${browserJwt(claims)}`);
    expect(response.status).toBe(401);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(cookies(response)).toEqual([]);
  });

  it("does not fall back to a valid cookie after an invalid explicit authorization header", async () => {
    const fetchImpl = ownerVerification();
    const response = await request(app({ ownerUserIds: new Set([OWNER_ID]), fetchImpl })).post("/admin/login/session").set("Origin", ORIGIN).set("Authorization", "Basic invalid").set("Cookie", `pf_sb_token=${browserJwt()}`);
    expect(response.status).toBe(401);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("bounds account verification responses and keeps service errors private", async () => {
    const fetchImpl = vi.fn(async () => new Response("private auth service-secret", { headers: { "content-length": "65537" } })) as unknown as typeof fetch;
    const response = await request(app({ ownerUserIds: new Set([OWNER_ID]), fetchImpl })).post("/admin/login/session").set("Origin", ORIGIN).set("Authorization", `Bearer ${browserJwt()}`);
    expect(response.status).toBe(503);
    expect(response.text).not.toContain("service-secret");
    expect(cookies(response)).toEqual([]);
  });

  it("rate limits account verification before additional network requests", async () => {
    const fetchImpl = ownerVerification({ id: "customer", email_confirmed_at: "2026-01-01T00:00:00Z" });
    const server = app({ ownerUserIds: new Set([OWNER_ID]), fetchImpl });
    for (let index = 0; index < 5; index += 1) {
      const response = await request(server).post("/admin/login/session").set("Origin", ORIGIN).set("Authorization", `Bearer ${browserJwt()}`);
      expect(response.status).toBe(401);
    }
    const blocked = await request(server).post("/admin/login/session").set("Origin", ORIGIN).set("Authorization", `Bearer ${browserJwt()}`);
    expect(blocked.status).toBe(429);
    expect(blocked.body).toEqual({ error: "owner_sign_in_rate_limited" });
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });
});

describe("account owner session binding and request boundaries", () => {
  async function accountCookie(server: express.Express, bearer = browserJwt()): Promise<string> {
    const response = await request(server).post("/admin/login/session").set("Origin", ORIGIN).set("Cookie", `pf_sb_token=${bearer}`);
    expect(response.status).toBe(200);
    const cookie = cookies(response).find((value) => value.startsWith("__Host-socialfanout_owner="))!.split(";")[0]!;
    expect(cookie).toContain("=v2.");
    expect(cookie).not.toContain(bearer);
    return cookie;
  }

  it("requires the matching current browser credential, never an owner cookie alone", async () => {
    const fetchImpl = ownerVerification();
    const server = app({ ownerUserIds: new Set([OWNER_ID]), fetchImpl });
    const cookie = await accountCookie(server);
    for (const credential of [undefined, browserJwt({ sub: "customer" }), browserJwt({ refreshed: true })]) {
      const header = cookie + (credential ? `; pf_sb_token=${credential}` : "");
      const response = await request(server).get("/admin/api/insights").set("Cookie", header);
      expect(response.status).toBe(401);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it("removing an owner grant immediately blocks existing account owner sessions", async () => {
    const fetchImpl = ownerVerification();
    const ownerUserIds = new Set([OWNER_ID]);
    const server = app({ ownerUserIds, fetchImpl });
    const cookie = await accountCookie(server);
    ownerUserIds.delete(OWNER_ID);
    const response = await request(server).get("/admin/api/insights").set("Cookie", `${cookie}; pf_sb_token=${browserJwt()}`);
    expect(response.status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it("revalidates the same account on every private request and fails closed after verifier denial", async () => {
    let valid = true;
    const fetchImpl = vi.fn(async () => valid ? new Response(JSON.stringify({ id: OWNER_ID, confirmed_at: "2026-01-01T00:00:00Z" })) : new Response("revoked", { status: 401 })) as unknown as typeof fetch;
    const server = app({ ownerUserIds: new Set([OWNER_ID]), fetchImpl });
    const cookie = await accountCookie(server);
    const header = `${cookie}; pf_sb_token=${browserJwt()}`;
    const first = await request(server).get("/admin/api/insights").set("Cookie", header);
    expect(first.status).toBe(200);
    expect(loadAdminInsights).toHaveBeenCalledTimes(1);
    valid = false;
    const second = await request(server).get("/admin/api/insights").set("Cookie", header);
    expect(second.status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(loadAdminInsights).toHaveBeenCalledTimes(1);
  });

  it("rejects verifier identity changes even when both identities are allowlisted", async () => {
    const secondOwner = "87654321-4321-4321-4321-210987654321";
    let identity = OWNER_ID;
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ id: identity, confirmed_at: "2026-01-01T00:00:00Z" }))) as unknown as typeof fetch;
    const server = app({ ownerUserIds: new Set([OWNER_ID, secondOwner]), fetchImpl });
    const cookie = await accountCookie(server);
    identity = secondOwner;
    const response = await request(server).get("/admin/api/insights").set("Cookie", `${cookie}; pf_sb_token=${browserJwt()}`);
    expect(response.status).toBe(401);
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it("does not substitute a valid browser cookie for an invalid explicit bearer on private reads", async () => {
    const fetchImpl = ownerVerification();
    const server = app({ ownerUserIds: new Set([OWNER_ID]), fetchImpl });
    const cookie = await accountCookie(server);
    const response = await request(server).get("/admin/api/insights").set("Cookie", `${cookie}; pf_sb_token=${browserJwt()}`).set("Authorization", "Bearer invalid");
    expect(response.status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it.each(["/ADMIN", "/AdMiN/HeAlTh", "/ADMIN/API/INSIGHTS"])("protects case-insensitive %s with all private headers", async (path) => {
    const response = await request(app()).get(path);
    expect(response.status).toBe(401);
    expect(response.headers["cache-control"]).toContain("private, no-store");
    expect(response.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
    if (path.toLowerCase().includes("/api/")) expect(response.body.error).toBe("owner_session_required");
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it("returns the safe JSON projection on an authenticated mixed-case API route", async () => {
    const server = app();
    const cookie = await login(server);
    const response = await request(server).get("/ADMIN/API/INSIGHTS").set("Cookie", cookie);
    expect(response.status).toBe(200);
    expect(response.type).toBe("application/json");
    expect(response.body.generatedAt).toBe(NOW.toISOString());
    expect(response.headers["cache-control"]).toContain("private, no-store");
  });

  it.each(["/admin/login", "/ADMIN/LOGIN"])("sanitizes malformed JSON on %s and preserves private headers", async (path) => {
    const response = await request(app()).post(path).set("Origin", ORIGIN).type("json").send('{"token":"submitted-sensitive-malformed"');
    expect(response.status).toBe(400);
    expect(response.text).not.toContain("submitted-sensitive-malformed");
    expect(response.text).not.toContain("SyntaxError");
    expect(response.headers["cache-control"]).toContain("private, no-store");
    expect(response.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(loadAdminInsights).not.toHaveBeenCalled();
  });

  it("bounds submitted JSON before accepting a secret without echoing it", async () => {
    const response = await request(app()).post("/admin/login").set("Origin", ORIGIN).type("json").send({ token: "oversize-secret-marker" + "X".repeat(9000) });
    expect(response.status).toBe(413);
    expect(response.text).not.toContain("oversize-secret-marker");
    expect(response.headers["cache-control"]).toContain("private, no-store");
    expect(cookies(response)).toEqual([]);
  });
});
