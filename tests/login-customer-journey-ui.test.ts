import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const html = readFileSync(new URL("../public/login.html", import.meta.url), "utf8");
const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)![1];
const fixtureImport = 'await import("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm")';
const jwt = "eyJhbGciOiJub25lIn0." + Buffer.from(JSON.stringify({ sub: "fixture-owner", exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url") + ".fixture";
const session = { access_token: jwt, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { email: "fixture@example.test" } };

async function browser(search: string, signedIn = false) {
  const calls: Array<{ method: string; input: unknown }> = [];
  const events = new Map<string, (event: { preventDefault(): void }) => Promise<void>>();
  const elements = new Map<string, { textContent: string; innerHTML: string; value: string; href: string; required: boolean; disabled: boolean; style: { display: string }; setAttribute: () => void; addEventListener: (event: string, callback: (event: { preventDefault(): void }) => Promise<void>) => void }>();
  function get(id: string) {
    if (!elements.has(id)) elements.set(id, {
      textContent: "", innerHTML: "", value: "", href: "", required: true, disabled: false, style: { display: "" },
      setAttribute() {}, addEventListener(event, callback) { events.set(id + ":" + event, callback); },
    });
    return elements.get(id)!;
  }
  const saved = new Map<string, string>();
  const storage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value), removeItem: (key: string) => saved.delete(key) };
  const location = { origin: "https://socialfanout.test", protocol: "https:", pathname: "/login.html", search, href: "" };
  const document = { cookie: "", getElementById: get, querySelector: () => get("divider") };
  const auth = {
    async getSession() { return { data: { session: signedIn ? session : null } }; },
    async signUp(input: unknown) { calls.push({ method: "signUp", input }); return { data: { session: null }, error: null }; },
    async signInWithPassword(input: unknown) { calls.push({ method: "signInWithPassword", input }); return { data: { session }, error: null }; },
    async signInWithOtp(input: unknown) { calls.push({ method: "signInWithOtp", input }); return { error: null }; },
    async resetPasswordForEmail(email: string, input: unknown) { calls.push({ method: "resetPasswordForEmail", input: { email, ...input as object } }); return { error: null }; },
    async updateUser(input: unknown) { calls.push({ method: "updateUser", input }); return { error: null }; },
    async signInWithOAuth(input: unknown) { calls.push({ method: "signInWithOAuth", input }); return { error: null }; },
  };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  // Execute the complete shipped module, replacing only the remote SDK import
  // with an explicit in-memory provider. No account, email, or grant is created.
  expect(script).toContain(fixtureImport);
  await new AsyncFunction("window", "document", "localStorage", "sessionStorage", "history", "atob", "sdk", script.replace(fixtureImport, "await Promise.resolve(sdk)"))(
    { location, __ENV__: { SUPABASE_URL: "https://auth.fixture.test", SUPABASE_ANON_KEY: "fixture-anon" } },
    document, storage, storage, { replaceState() {} },
    (text: string) => Buffer.from(text, "base64").toString(), { createClient: () => ({ auth }) },
  );
  return { auth, get, saved, document, location, calls, async trigger(id: string, event = "click") {
    const handler = events.get(id + ":" + event);
    expect(handler).toBeDefined();
    await handler!({ preventDefault() {} });
  } };
}

const next = "/signup.html?plan=pro&resumeCheckout=1";
const annualNext = "/signup.html?plan=pro&cadence=year&resumeCheckout=1";
const handoff = "/v1/oauth/authorize?state=sfoauth_" + "a".repeat(43);
const ownerNext = "/admin";
const selectedNetwork = "/dashboard/setup?provider=instagram";

describe("authentication continuity through the shipped login module", () => {
  it.each([next, annualNext, handoff, ownerNext, selectedNetwork])("preserves %s through email confirmation without redirecting before verification", async (destination) => {
    const page = await browser("?mode=signup&next=" + encodeURIComponent(destination));
    page.get("email").value = "fixture@example.test";
    page.get("password").value = "local-fixture-password";
    await page.trigger("login-form", "submit");
    expect(page.calls).toEqual([{ method: "signUp", input: {
      email: "fixture@example.test", password: "local-fixture-password",
      options: { emailRedirectTo: "https://socialfanout.test/login.html?next=" + encodeURIComponent(destination) },
    } }]);
    expect(page.location.href).toBe("");
    expect(page.saved.has("spa_sb_token")).toBe(false);
    expect(page.get("msg-success").textContent).toContain(destination.startsWith("/signup") ? "review Pro" : "confirmation link returns you to your setup");
    const verified = await browser("?next=" + encodeURIComponent(destination), true);
    expect(verified.location.href).toBe(destination);
    expect(verified.saved.get("spa_sb_token")).toBe(jwt);
    expect(verified.document.cookie).toContain("pf_sb_token=");
    expect(verified.calls).toEqual([]);
  });

  it("sends a verified Free signup directly to its dashboard", async () => {
    const page = await browser("?mode=signup", true);
    expect(page.location.href).toBe("/dashboard");
    expect(page.calls).toEqual([]);
  });

  it.each([next, annualNext, handoff, ownerNext, selectedNetwork])("preserves %s through password reset and the recovery return", async (destination) => {
    const page = await browser("?next=" + encodeURIComponent(destination));
    page.get("email").value = "fixture@example.test";
    await page.trigger("btn-reset");
    const redirect = "https://socialfanout.test/login.html?mode=recovery&next=" + encodeURIComponent(destination);
    expect(page.calls).toEqual([{ method: "resetPasswordForEmail", input: { email: "fixture@example.test", redirectTo: redirect } }]);
    const recovered = await browser(new URL(redirect).search, true);
    expect(recovered.location.href).toBe("");
    recovered.get("password").value = "local-new-password";
    await recovered.trigger("login-form", "submit");
    expect(recovered.calls).toEqual([{ method: "updateUser", input: { password: "local-new-password" } }]);
    expect(recovered.location.href).toBe(destination);
  });

  it.each(["https://external.test/", "//external.test", "/dashboard/api/api-keys", "/v1/oauth/authorize?state=invalid", "/admin/api/insights", "/admin?token=fixture", "/admin/logout"])("rejects unsupported auth return %s", async (destination) => {
    const page = await browser("?next=" + encodeURIComponent(destination), true);
    expect(page.location.href).toBe("/dashboard");
  });
});


it('preserves annual intent through Google OAuth and verified callback without creating checkout', async () => {
  const page = await browser('?mode=signup&next=' + encodeURIComponent(annualNext));
  await page.trigger('btn-google');
  expect(page.calls).toEqual([{ method: 'signInWithOAuth', input: { provider: 'google', options: { redirectTo: 'https://socialfanout.test/login.html?next=' + encodeURIComponent(annualNext), queryParams: { prompt: 'select_account' } } } }]);
  const returned = await browser('?next=' + encodeURIComponent(annualNext), true);
  expect(returned.location.href).toBe(annualNext); expect(returned.calls).toEqual([]);
});

it('returns an existing Google sign-in to the owner gate without granting owner access', async () => {
  const page = await browser('?next=' + encodeURIComponent(ownerNext));
  await page.trigger('btn-google');
  expect(page.calls).toEqual([{ method: 'signInWithOAuth', input: { provider: 'google', options: { redirectTo: 'https://socialfanout.test/login.html?next=' + encodeURIComponent(ownerNext), queryParams: { prompt: 'select_account' } } } }]);
  const returned = await browser('?next=' + encodeURIComponent(ownerNext), true);
  expect(returned.location.href).toBe(ownerNext);
  expect(returned.calls).toEqual([]);
  expect(returned.document.cookie).not.toContain('__Host-socialfanout_owner');
});

it("keeps the paid review distinct from trial and shows destination context", async () => {
  const paid = await browser("?next=" + encodeURIComponent(annualNext));
  expect(paid.get("card-tagline").textContent).toContain("review Pro yearly");
  expect(paid.get("footer-link").textContent).toBe("Create account");
  const signup = await browser(new URL(paid.get("footer-link").href, paid.location.origin).search);
  expect(signup.get("card-tagline").textContent).toContain("review Pro yearly");
  expect(signup.get("card-tagline").textContent).not.toContain("trial");
  const guest = await browser("?mode=signup&next=" + encodeURIComponent(selectedNetwork));
  expect(guest.get("card-tagline").textContent).toContain("Instagram");
  expect(guest.get("card-tagline").textContent).toContain("7-day trial");
});

it("blocks repeated and competing auth requests and unlocks on network failure", async () => {
  const page = await browser("");
  page.get("email").value = "fixture@example.test";
  const first = page.trigger("btn-magic");
  expect(page.get("btn-google").disabled).toBe(true);
  await Promise.all([first, page.trigger("btn-magic"), page.trigger("btn-reset"), page.trigger("login-form", "submit")]);
  expect(page.calls.map(c => c.method)).toEqual(["signInWithOtp"]);
  page.auth.signInWithOtp = async () => { throw new Error("internal fixture"); };
  await page.trigger("btn-magic");
  expect(page.get("msg-error").textContent).toContain("try again");
  for (const button of ["btn-login", "btn-magic", "btn-google", "btn-reset"]) {
    expect(page.get(button).disabled).toBe(false);
  }
  await page.trigger("btn-reset");
  expect(page.calls.at(-1)?.method).toBe("resetPasswordForEmail");
});
