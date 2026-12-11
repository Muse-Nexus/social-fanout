import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";
import { oauthBrowserCookieName } from "../src/lib/oauth-browser.js";
import type { OAuthProvider } from "../src/providers/types.js";
import { createTestAdapter } from "./helpers.js";

const OWNER = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const ORIGIN = "https://socialfanout.example";
const cookies = (response: { headers: Record<string, any> }) => (response.headers["set-cookie"] as string[] ?? []).map(value => value.split(";")[0]);

describe("authenticated OAuth browser handoff", () => {
  let keys: ReturnType<typeof createMemoryApiKeyStore>;
  let key: Awaited<ReturnType<typeof keys.create>>;
  let callback: ReturnType<typeof vi.fn<OAuthProvider["handleOAuthCallback"]>>;
  let app: ReturnType<typeof createApp>;
  const start = (provider = "twitter", suffix = "") => request(app).get(`/v1/connections/${provider}/start${suffix}`).set("x-api-key", key.key).expect(200);
  const preview = (state: string, session = "owner-session") => request(app).get("/v1/oauth/authorize").query({ state }).set("Cookie", `pf_sb_token=${session}`);
  const finish = (state: string, cookie: string[] = []) => request(app).get("/v1/connections/twitter/callback").query({ state, code: "fixture-code" }).set("Cookie", cookie);
  const confirm = async (state: string) => {
    const page = await preview(state).expect(200);
    const csrf = page.text.match(/name="csrf" value="([A-Za-z0-9_-]+)"/)![1];
    return request(app).post("/v1/oauth/authorize").query({ state }).set("origin", ORIGIN).set("Cookie", ["pf_sb_token=owner-session", ...cookies(page)]).type("form").send({ csrf });
  };

  beforeEach(async () => {
    keys = createMemoryApiKeyStore();
    key = await keys.create("Owner <primary> key", OWNER);
    callback = vi.fn<OAuthProvider["handleOAuthCallback"]>(async () => ({ ok: true as const, provider: "twitter", connection: { id: "fixture-connection" } }));
    const provider: OAuthProvider = {
      descriptor: { id: "twitter", name: "Twitter", kind: "native", configured: true, capabilities: { platforms: ["twitter"], supportsPublishText: true, supportsMedia: false, supportsSchedule: false } },
      listAccounts: async () => [], publishPost: async () => { throw new Error("Unexpected publish"); },
      startOAuth: async context => {
        const state = Buffer.from(JSON.stringify({ apiKeyFingerprint: context.apiKeyFingerprint, codeVerifier: "v".repeat(43) })).toString("base64url");
        return { state, authorizationUrl: `https://provider.example/oauth?client_id=fixture&state=${state}&code_challenge=fixture-challenge` };
      },
      handleOAuthCallback: callback,
    };
    const instagramProvider: OAuthProvider = {
      ...provider,
      descriptor: {
        ...provider.descriptor,
        id: "instagram",
        name: "Instagram",
        capabilities: {
          ...provider.descriptor.capabilities,
          platforms: ["instagram"],
        },
      },
    };
    app = createApp({ apiKeys: ["bootstrap-fixture"], apiKeyStore: keys, adapter: createTestAdapter(),
      providerRegistry: { list: () => [provider.descriptor, instagramProvider.descriptor], get: id => id === "twitter" ? provider : id === "instagram" ? instagramProvider : undefined, resolve: () => provider },
      dashboardUrl: `${ORIGIN}/dashboard`, oauthResolveUserId: async token => token === "owner-session" ? OWNER : token === "other-session" ? OTHER : undefined,
      metaOAuth: { appId: "fixture-meta", appSecret: "fixture-secret", redirectUri: `${ORIGIN}/v1/oauth/callback`, fetchImpl: vi.fn(async () => { throw new Error("No provider HTTP allowed"); }) },
    });
  });

  it("returns only an absolute first-party handoff, requiring the durable key owner", async () => {
    const unowned = await keys.create("Unowned key");
    for (const credential of ["bootstrap-fixture", unowned.key]) {
      const result = await request(app).get("/v1/connections/twitter/start").set("x-api-key", credential).expect(403);
      expect(result.body.error.code).toBe("oauth_owned_key_required");
    }
    const result = await start();
    expect(result.body.authorizationUrl).toBe(`${ORIGIN}/v1/oauth/authorize?state=${result.body.state}`);
    expect(JSON.stringify(result.body)).not.toMatch(/provider\.example|code_challenge|codeVerifier|vvvvvvvv/);
    await finish(result.body.state).expect(400);
    expect(callback).not.toHaveBeenCalled();
  });

  it("requires a verified owner session and preserves the sign-in return path", async () => {
    const { body } = await start();
    const missing = await request(app).get(body.authorizationUrl.replace(ORIGIN, "")).expect(401);
    expect(missing.text).toContain(`/login?next=${encodeURIComponent(`/v1/oauth/authorize?state=${body.state}`)}`);
    await preview(body.state, "expired-session").expect(401);
    await preview(body.state, "other-session").expect(403);
    const owned = await preview(body.state).expect(200);
    expect(owned.text).toContain("Owner &lt;primary&gt; key");
    expect(owned.text).not.toContain(key.key);
    expect(owned.text).not.toContain("code_challenge");
    expect(owned.headers["content-security-policy"]).toContain("form-action 'self'");
    // The browser must retain the same-origin context for the CSRF-gated form
    // POST without leaking this state-bearing URL to the external provider.
    expect(owned.headers["referrer-policy"]).toBe("same-origin");
    expect(owned.headers["x-frame-options"]).toBe("DENY");
  });

  it("rejects missing/foreign Origin and invalid CSRF before any binding", async () => {
    const { body } = await start();
    const page = await preview(body.state).expect(200);
    const csrf = page.text.match(/name="csrf" value="([A-Za-z0-9_-]+)"/)![1];
    for (const [origin, token] of [["", csrf], ["null", csrf], ["https://evil.example", csrf], [ORIGIN, "x".repeat(43)], [ORIGIN, "é".repeat(43)]]) {
      await request(app).post("/v1/oauth/authorize").query({ state: body.state }).set("origin", origin).set("Cookie", ["pf_sb_token=owner-session", ...cookies(page)]).type("form").send({ csrf: token }).expect(403);
    }
    await preview(body.state).expect(200);
    expect(callback).not.toHaveBeenCalled();
  });

  it("rechecks session ownership on confirmation without burning the valid owner's attempt", async () => {
    const { body } = await start(); const page = await preview(body.state).expect(200);
    const csrf = page.text.match(/name="csrf" value="([A-Za-z0-9_-]+)"/)![1];
    for (const session of ["other-session", "expired-session"]) {
      const result = await request(app).post("/v1/oauth/authorize").query({ state: body.state }).set("origin", ORIGIN).set("Cookie", [`pf_sb_token=${session}`, ...cookies(page)]).type("form").send({ csrf });
      expect([401, 403]).toContain(result.status);
    }
    await confirm(body.state).then(result => expect(result.status).toBe(200));
  });

  it("binds once to a host-only secure cookie and blocks a stolen URL in another browser", async () => {
    const { body } = await start(); const confirmed = await confirm(body.state);
    expect(confirmed.status).toBe(200);
    const native = new URL(confirmed.text.match(/id="oauth-provider-link" href="([^"]+)"/)![1].replaceAll("&amp;", "&"));
    expect(confirmed.text).toContain('http-equiv="refresh"');
    expect(native.origin).toBe("https://provider.example");
    expect(native.searchParams.get("state")).toBe(body.state);
    expect(native.searchParams.has("codeVerifier")).toBe(false);
    const bindingCookie = (confirmed.headers["set-cookie"] as unknown as string[]).find(value => value.startsWith(oauthBrowserCookieName(body.state) + "="))!;
    expect(bindingCookie).toContain("HttpOnly"); expect(bindingCookie).toContain("Secure"); expect(bindingCookie).toContain("SameSite=Lax"); expect(bindingCookie).toContain("Path=/"); expect(bindingCookie).not.toContain("Domain=");
    await preview(body.state).expect(403);
    await finish(body.state).expect(400);
    await finish(body.state, [`${oauthBrowserCookieName(body.state)}=${"x".repeat(43)}`]).expect(400);
    await finish(body.state, [bindingCookie.split(";")[0]]).expect(200);
    await finish(body.state, [bindingCookie.split(";")[0]]).expect(400);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0][0].pkceCodeVerifier).toBe("v".repeat(43));
  });

  it("lets an external Instagram owner use one exact-handle invitation without a SocialFanout login", async () => {
    const startedAt = Date.now();
    const { body } = await start("instagram", "?useCase=publishing&delegateTo=%40Guest.Account");
    expect(body).toMatchObject({
      delegated: true,
      type: "delegated_instagram_invite",
      expectedHandle: "@guest.account",
    });
    expect(Date.parse(body.expiresAt)).toBeGreaterThan(startedAt + 9 * 60 * 1000);
    expect(Date.parse(body.expiresAt)).toBeLessThanOrEqual(startedAt + 10 * 60 * 1000 + 1_000);
    expect(body.authorizationUrl).not.toContain("guest.account");
    expect(body.authorizationUrl).not.toContain(key.key);

    const page = await request(app).get("/v1/oauth/authorize").query({ state: body.state }).expect(200);
    expect(page.text).toContain("Connect @guest.account");
    expect(page.text).toContain("Only continue while signed in to @guest.account");
    expect(page.text).not.toContain("Owner &lt;primary&gt; key");
    const csrf = page.text.match(/name="csrf" value="([A-Za-z0-9_-]+)"/)![1];
    const confirmed = await request(app)
      .post("/v1/oauth/authorize")
      .query({ state: body.state })
      .set("origin", ORIGIN)
      .set("Cookie", cookies(page))
      .type("form")
      .send({ csrf })
      .expect(200);
    const bindingCookie = (confirmed.headers["set-cookie"] as unknown as string[])
      .find(value => value.startsWith(oauthBrowserCookieName(body.state) + "="))!;

    await finish(body.state).expect(400);
    const completed = await request(app)
      .get("/v1/connections/instagram/callback")
      .query({ state: body.state, code: "fixture-code" })
      .set("Cookie", bindingCookie.split(";")[0])
      .set("accept", "text/html")
      .expect(200);
    expect(completed.text).toContain("Instagram connected");
    expect(completed.text).toContain("This account is connected. You can close this window.");
    expect(completed.text).toContain("var standalone = true");
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0][0]).toMatchObject({
      apiKeyFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      expectedAccountHandle: "guest.account",
      useCase: "publishing",
    });
    await request(app)
      .get("/v1/connections/instagram/callback")
      .query({ state: body.state, code: "fixture-code" })
      .set("Cookie", bindingCookie.split(";")[0])
      .expect(400);
  });

  it("keeps delegated handoffs fail-closed after initiating key revocation", async () => {
    const { body } = await start("instagram", "?useCase=publishing&delegateTo=guest.account");
    await keys.revoke(key.id);
    await request(app).get("/v1/oauth/authorize").query({ state: body.state }).expect(401);
    expect(callback).not.toHaveBeenCalled();
  });

  it("leaves a bound transaction available after the wrong provider callback", async () => {
    const { body } = await start(); const confirmed = await confirm(body.state);
    await request(app).get("/v1/connections/threads/callback").query({ state: body.state, code: "fixture-code" }).set("Cookie", cookies(confirmed)).expect(400);
    await finish(body.state, cookies(confirmed)).expect(200);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("consumes authenticated denial once for both generic Twitter and dedicated Meta", async () => {
    for (const provider of ["twitter", "meta"]) {
      const { body } = await request(app).get(`/v1/connections/${provider}/start`).set("x-api-key", key.key).expect(200);
      const confirmed = await confirm(body.state);
      const denial = () => request(app).get(`/v1/connections/${provider}/callback`).query({ state: body.state, error: "access_denied" }).set("Cookie", cookies(confirmed));
      expect((await denial().expect(400)).body.error.code).toBe(provider === "meta" ? "meta_provider_oauth_error" : "provider_oauth_error");
      expect((await denial().expect(400)).body.error.code).toBe("invalid_oauth_state");
    }
    expect(callback).not.toHaveBeenCalled();
  });

  it("fails closed when the key is revoked before handoff or after browser binding", async () => {
    const first = await start(); await keys.revoke(key.id);
    await preview(first.body.state).expect(403);
    key = await keys.create("Replacement owner key", OWNER);
    const second = await start(); const confirmed = await confirm(second.body.state); await keys.revoke(key.id);
    await finish(second.body.state, cookies(confirmed)).expect(400);
    expect(callback).not.toHaveBeenCalled();
  });

  describe("multi-step setup in one window", () => {
    const register = (states: string[], session = "owner-session", origin = ORIGIN) =>
      request(app).post("/v1/oauth/chain").set("origin", origin).set("Cookie", `pf_sb_token=${session}`).send({ states });
    const chainCookie = (response: { headers: Record<string, any> }) =>
      cookies(response).find(value => value.startsWith("__Host-sfoauth_chain="))!;
    const next = (cookieList: string[], session = "owner-session") =>
      request(app).get("/v1/oauth/chain/next").set("Cookie", [`pf_sb_token=${session}`, ...cookieList]);


    it("isolates simultaneous setup cookies and returns only the matching completion ID", async () => {
      const ids = ["chain_" + "a".repeat(32), "chain_" + "b".repeat(32)];
      const setups = [];
      for (const id of ids) {
        const returnTo = `/dashboard?oauthPopup=1&oauthChain=1&oauthChainId=${id}`;
        const first = await start("twitter", `?returnTo=${encodeURIComponent(returnTo)}`);
        const second = await start("twitter", `?returnTo=${encodeURIComponent(returnTo)}`);
        const registered = await request(app).post("/v1/oauth/chain").set("origin", ORIGIN)
          .set("Cookie", "pf_sb_token=owner-session").send({ states: [first.body.state, second.body.state], chainId: id }).expect(200);
        expect(registered.body.chainId).toBe(id);
        const cookie = cookies(registered).find(value => value.startsWith(`__Host-sfoauth_chain_${id}=`))!;
        expect(cookie).toBeTruthy();
        setups.push({ id, first: first.body.state, second: second.body.state, cookie });
      }
      const both = setups.map(setup => setup.cookie);
      for (const setup of setups) {
        const page = await request(app).get("/v1/oauth/authorize").query({ state: setup.first })
          .set("Cookie", ["pf_sb_token=owner-session", ...both]).expect(200);
        expect(page.text).toContain("Connect 2 connections");
        const csrf = page.text.match(/name="csrf" value="([A-Za-z0-9_-]+)"/)![1];
        const confirmed = await request(app).post("/v1/oauth/authorize").query({ state: setup.first }).set("origin", ORIGIN)
          .set("Cookie", ["pf_sb_token=owner-session", ...both, ...cookies(page)]).type("form").send({ csrf }).expect(200);
        const cookie = cookies(confirmed).find(value => value.startsWith(`__Host-sfoauth_chain_${setup.id}=`))!;
        const step = await request(app).get("/v1/oauth/chain/next").query({ chainId: setup.id })
          .set("Cookie", ["pf_sb_token=owner-session", cookie, ...both.filter(c => !c.startsWith(`__Host-sfoauth_chain_${setup.id}=`))]).expect(200);
        expect(step.text).toContain(`state=${setup.second}`);
        const doneCookie = cookies(step).find(value => value.startsWith(`__Host-sfoauth_chain_${setup.id}=`))!;
        const done = await request(app).get("/v1/oauth/chain/next").query({ chainId: setup.id })
          .set("Cookie", ["pf_sb_token=owner-session", doneCookie]).expect(200);
        expect(done.text).toContain(`chainId: "${setup.id}"`);
        expect(done.text).not.toContain("Your connections are ready");
      }
    });

    it("rejects mismatched chain markers and invalid IDs without binding a transaction", async () => {
      const id = "chain_" + "a".repeat(32);
      const first = await start(); const second = await start();
      await request(app).post("/v1/oauth/chain").set("origin", ORIGIN).set("Cookie", "pf_sb_token=owner-session")
        .send({ states: [first.body.state, second.body.state], chainId: id }).expect(403);
      await request(app).post("/v1/oauth/chain").set("origin", ORIGIN).set("Cookie", "pf_sb_token=owner-session")
        .send({ states: [first.body.state, second.body.state], chainId: "invalid cookie;" }).expect(400);
      await request(app).get("/v1/oauth/chain/next").query({ chainId: "invalid cookie;" }).expect(400);
      expect(callback).not.toHaveBeenCalled();
    });

    it("registers only same-origin JSON chains of the signed-in owner's own transactions", async () => {
      const first = await start(); const second = await start();
      const states = [first.body.state, second.body.state];
      await register(states, "owner-session", "https://evil.example").expect(403);
      await request(app).post("/v1/oauth/chain").set("origin", ORIGIN).set("Cookie", "pf_sb_token=owner-session").type("form").send({ states }).expect(403);
      await register([first.body.state]).expect(400);
      await register([first.body.state, first.body.state]).expect(400);
      await register(states, "expired-session").expect(401);
      await register(states, "other-session").expect(403);
      const ok = await register(states).expect(200);
      expect(ok.body.authorizationUrl).toBe(`${ORIGIN}/v1/oauth/authorize?state=${first.body.state}`);
      expect(chainCookie(ok)).toBeTruthy();
    });

    it("confirms every step once, then binds each next step only when the popup reaches it", async () => {
      const first = await start(); const second = await start();
      const registered = await register([first.body.state, second.body.state]).expect(200);
      const pending = chainCookie(registered);

      const page = await request(app).get("/v1/oauth/authorize").query({ state: first.body.state })
        .set("Cookie", ["pf_sb_token=owner-session", pending]).expect(200);
      expect(page.text).toContain("Connect 2 connections");
      expect(page.text).toContain("in turn, in this window");
      const csrf = page.text.match(/name="csrf" value="([A-Za-z0-9_-]+)"/)![1];
      const confirmed = await request(app).post("/v1/oauth/authorize").query({ state: first.body.state }).set("origin", ORIGIN)
        .set("Cookie", ["pf_sb_token=owner-session", pending, ...cookies(page)]).type("form").send({ csrf }).expect(200);
      const advanced = chainCookie(confirmed);
      expect(advanced).not.toBe(pending);

      // The second step is not bound until the popup reaches it.
      await finish(second.body.state, cookies(confirmed)).expect(400);
      await finish(first.body.state, cookies(confirmed).filter(value => !value.startsWith("__Host-sfoauth_chain="))).expect(200);

      const step = await next([advanced]).expect(200);
      expect(step.text).toContain("provider.example/oauth");
      expect(step.text).toContain(`state=${second.body.state}`);
      const secondBinding = cookies(step).filter(value => value.startsWith("__Host-sfoauth_") && !value.startsWith("__Host-sfoauth_chain="));
      await finish(second.body.state, secondBinding).expect(200);
      expect(callback).toHaveBeenCalledTimes(2);

      const done = await next([chainCookie(step)]).expect(200);
      expect(done.text).toContain("Setup finished");
      expect(done.text).toContain("spa_oauth_chain");
      expect((done.headers["set-cookie"] as unknown as string[]).join(";")).toMatch(/__Host-sfoauth_chain=;/);
    });

    it("keeps the popup and chain markers when the owner denies a step's consent", async () => {
      const returnTo = "/dashboard?oauthPopup=1&oauthChain=1";
      const { body } = await start("twitter", `?returnTo=${encodeURIComponent(returnTo)}`);
      const confirmed = await confirm(body.state);
      const denied = await request(app).get("/v1/connections/twitter/callback")
        .query({ state: body.state, error: "access_denied", error_description: "The user denied access" })
        .set("Accept", "text/html").set("Cookie", cookies(confirmed)).expect(200);
      expect(denied.text).toContain('href="/v1/oauth/chain/next"');
      expect(denied.text).toContain('var markedPopup = true;');
      expect(callback).not.toHaveBeenCalled();
    });

    it("shows the ordinary single confirmation for any state that does not lead its chain", async () => {
      const first = await start(); const second = await start();
      const registered = await register([first.body.state, second.body.state]).expect(200);
      const page = await request(app).get("/v1/oauth/authorize").query({ state: second.body.state })
        .set("Cookie", ["pf_sb_token=owner-session", chainCookie(registered)]).expect(200);
      expect(page.text).not.toContain("Connect 2 connections");
      expect(page.text).toContain("Confirm key and continue");
    });

    it("refuses to advance an unconfirmed, cross-site, or signed-out chain", async () => {
      const first = await start(); const second = await start();
      const registered = await register([first.body.state, second.body.state]).expect(200);
      await next([chainCookie(registered)]).expect(400);
      await next([]).expect(400);
      const forged = `__Host-sfoauth_chain=${Buffer.from(JSON.stringify({ s: [second.body.state], c: 1 })).toString("base64url")}`;
      await request(app).get("/v1/oauth/chain/next").set("sec-fetch-site", "cross-site").set("Cookie", ["pf_sb_token=owner-session", forged]).expect(400);
      await next([forged], "expired-session").expect(401);
      // Even a well-formed confirmed cookie binds only the owner's own transaction.
      await next([forged], "other-session").expect(410);
      expect(callback).not.toHaveBeenCalled();
    });
  });
});
