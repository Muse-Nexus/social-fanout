import { randomBytes, timingSafeEqual } from "node:crypto";
import { Router, urlencoded, type Request, type Response } from "express";
import type { ProviderRegistry } from "../providers/types.js";
import type { ApiKeyStore } from "../lib/api-key-store.js";
import { isOpaqueOAuthState, type OAuthTransaction, type OAuthTransactionStore } from "../lib/oauth-transaction-store.js";
import { oauthBrowserCookieName, oauthCookieOptions, oauthCookieValue, oauthCsrfCookieName, oauthHandoffUrl, oauthSecretHash } from "../lib/oauth-browser.js";
import { isOAuthChainId, oauthReturnMarkers, sendOAuthChainComplete } from "../lib/oauth-popup.js";

/**
 * A multi-step setup (for example Facebook Pages, Comments and Messenger) is a
 * list of ordinary owner transactions kept in one host-only cookie. The owner
 * confirms the whole list once; each later step is bound to this browser only
 * when the popup reaches it. No transaction field or schema changes.
 */
const CHAIN_COOKIE = "__Host-sfoauth_chain";
const MAX_CHAIN_STEPS = 4;
type OAuthChain = { states: string[]; confirmed: boolean; id?: string };
const chainCookieName = (id?: string) => id ? `${CHAIN_COOKIE}_${id}` : CHAIN_COOKIE;

function readChain(request: Request, id?: string): OAuthChain | undefined {
  const raw = oauthCookieValue(request, chainCookieName(id));
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { s?: unknown; c?: unknown };
    if (!Array.isArray(parsed.s) || parsed.s.length > MAX_CHAIN_STEPS || !parsed.s.every(isOpaqueOAuthState)) return undefined;
    return { states: parsed.s, confirmed: parsed.c === 1, id };
  } catch {
    return undefined;
  }
}

function writeChain(response: Response, chain: OAuthChain): void {
  const value = Buffer.from(JSON.stringify({ s: chain.states, c: chain.confirmed ? 1 : 0 })).toString("base64url");
  response.cookie(chainCookieName(chain.id), value, oauthCookieOptions);
}

function clearChain(response: Response, id?: string): void {
  response.clearCookie(chainCookieName(id), { httpOnly: true, secure: true, sameSite: "lax", path: "/" });
}

/** Only ordinary owner starts can join a chain; delegated and Musa flows cannot. */
function chainable(transaction: OAuthTransaction | undefined, key: { id: string; keyFingerprint?: string }): boolean {
  return Boolean(
    transaction &&
      !transaction.handoffMode &&
      !transaction.musaTenantId &&
      transaction.apiKeyRecordId === key.id &&
      transaction.apiKeyFingerprint === key.keyFingerprint,
  );
}

export function createOAuthHandoffRouter(options: {
  transactions: OAuthTransactionStore;
  apiKeyStore: ApiKeyStore;
  publicOrigin: string;
  providerRegistry?: ProviderRegistry;
  resolveUserId: (token: string) => Promise<string | undefined>;
}): Router {
  const router = Router();
  const escape = (value: string) => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const page = (title: string, content: string, head = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">${head}<title>${escape(title)} · SocialFanout</title><style>*{box-sizing:border-box}body{font:400 15px/1.7 system-ui,-apple-system,sans-serif;background:#000000;color:#DFDEDC;min-height:100vh;margin:0;padding:24px;color-scheme:dark}main{max-width:520px;margin:12vh auto}h1{font-size:26px;font-weight:400;line-height:1.3;margin:0 0 16px;letter-spacing:-.02em}p{color:#A6A7A2;font-size:14px;overflow-wrap:anywhere}button,a{font:inherit}button{background:#00ACAC;color:#000000;border:1px solid #00ACAC;border-radius:100px;padding:12px 22px;min-height:44px;cursor:pointer}a{color:#DFDEDC;text-underline-offset:5px}button:hover{background:#DFDEDC;border-color:#DFDEDC}:where(a,button):focus-visible{outline:3px solid #00ACAC;outline-offset:4px}button:focus-visible{outline-color:#DFDEDC}.detail{overflow-wrap:anywhere}.inked-handoff-wordmark{display:flex;align-items:center;gap:9px;font-size:20px;font-weight:400;letter-spacing:.01em;margin-bottom:36px;color:#DFDEDC}.inked-handoff-wordmark svg{flex:none}[hidden]{display:none!important}@media(max-width:480px){main{margin:8vh auto}h1{font-size:23px}}@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}</style></head><body><main><div class="inked-handoff-wordmark" role="img" aria-label="Social Fanout"><svg viewBox="0 0 234 48" width="195" height="40" aria-hidden="true" focusable="false"><g fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13 24h7c5 0 6-13 12-13h3M20 24h15M20 24c5 0 6 13 12 13h3"/><rect x="4" y="19" width="10" height="10" rx="2"/></g><g fill="currentColor"><circle cx="40" cy="11" r="3"/><circle cx="40" cy="24" r="3"/><circle cx="40" cy="37" r="3"/></g><g fill="currentColor"><path transform="translate(59.0000 33) scale(0.01318359375 -0.01318359375)" d="M950 299Q950 146 834.5 63.0Q719 -20 511 -20Q309 -20 199.5 46.5Q90 113 57 254L216 285Q239 198 311.0 157.5Q383 117 511 117Q648 117 711.5 159.0Q775 201 775 285Q775 349 731.0 389.0Q687 429 589 455L460 489Q305 529 239.5 567.5Q174 606 137.0 661.0Q100 716 100 796Q100 944 205.5 1021.5Q311 1099 513 1099Q692 1099 797.5 1036.0Q903 973 931 834L769 814Q754 886 688.5 924.5Q623 963 513 963Q391 963 333.0 926.0Q275 889 275 814Q275 768 299.0 738.0Q323 708 370.0 687.0Q417 666 568 629Q711 593 774.0 562.5Q837 532 873.5 495.0Q910 458 930.0 409.5Q950 361 950 299Z"/><path transform="translate(72.3813 33) scale(0.01318359375 -0.01318359375)" d="M1053 542Q1053 258 928.0 119.0Q803 -20 565 -20Q328 -20 207.0 124.5Q86 269 86 542Q86 1102 571 1102Q819 1102 936.0 965.5Q1053 829 1053 542ZM864 542Q864 766 797.5 867.5Q731 969 574 969Q416 969 345.5 865.5Q275 762 275 542Q275 328 344.5 220.5Q414 113 563 113Q725 113 794.5 217.0Q864 321 864 542Z"/><path transform="translate(87.2788 33) scale(0.01318359375 -0.01318359375)" d="M275 546Q275 330 343.0 226.0Q411 122 548 122Q644 122 708.5 174.0Q773 226 788 334L970 322Q949 166 837.0 73.0Q725 -20 553 -20Q326 -20 206.5 123.5Q87 267 87 542Q87 815 207.0 958.5Q327 1102 551 1102Q717 1102 826.5 1016.0Q936 930 964 779L779 765Q765 855 708.0 908.0Q651 961 546 961Q403 961 339.0 866.0Q275 771 275 546Z"/><path transform="translate(100.6602 33) scale(0.01318359375 -0.01318359375)" d="M137 1312V1484H317V1312ZM137 0V1082H317V0Z"/><path transform="translate(106.5400 33) scale(0.01318359375 -0.01318359375)" d="M414 -20Q251 -20 169.0 66.0Q87 152 87 302Q87 470 197.5 560.0Q308 650 554 656L797 660V719Q797 851 741.0 908.0Q685 965 565 965Q444 965 389.0 924.0Q334 883 323 793L135 810Q181 1102 569 1102Q773 1102 876.0 1008.5Q979 915 979 738V272Q979 192 1000.0 151.5Q1021 111 1080 111Q1106 111 1139 118V6Q1071 -10 1000 -10Q900 -10 854.5 42.5Q809 95 803 207H797Q728 83 636.5 31.5Q545 -20 414 -20ZM455 115Q554 115 631.0 160.0Q708 205 752.5 283.5Q797 362 797 445V534L600 530Q473 528 407.5 504.0Q342 480 307.0 430.0Q272 380 272 299Q272 211 319.5 163.0Q367 115 455 115Z"/><path transform="translate(121.4375 33) scale(0.01318359375 -0.01318359375)" d="M138 0V1484H318V0Z"/><path transform="translate(127.3174 33) scale(0.01318359375 -0.01318359375)" d=""/><path transform="translate(134.7002 33) scale(0.01318359375 -0.01318359375)" d="M361 951V0H181V951H29V1082H181V1204Q181 1352 246.0 1417.0Q311 1482 445 1482Q520 1482 572 1470V1333Q527 1341 492 1341Q423 1341 392.0 1306.0Q361 1271 361 1179V1082H572V951Z"/><path transform="translate(142.0830 33) scale(0.01318359375 -0.01318359375)" d="M414 -20Q251 -20 169.0 66.0Q87 152 87 302Q87 470 197.5 560.0Q308 650 554 656L797 660V719Q797 851 741.0 908.0Q685 965 565 965Q444 965 389.0 924.0Q334 883 323 793L135 810Q181 1102 569 1102Q773 1102 876.0 1008.5Q979 915 979 738V272Q979 192 1000.0 151.5Q1021 111 1080 111Q1106 111 1139 118V6Q1071 -10 1000 -10Q900 -10 854.5 42.5Q809 95 803 207H797Q728 83 636.5 31.5Q545 -20 414 -20ZM455 115Q554 115 631.0 160.0Q708 205 752.5 283.5Q797 362 797 445V534L600 530Q473 528 407.5 504.0Q342 480 307.0 430.0Q272 380 272 299Q272 211 319.5 163.0Q367 115 455 115Z"/><path transform="translate(156.9805 33) scale(0.01318359375 -0.01318359375)" d="M825 0V686Q825 793 804.0 852.0Q783 911 737.0 937.0Q691 963 602 963Q472 963 397.0 874.0Q322 785 322 627V0H142V851Q142 1040 136 1082H306Q307 1077 308.0 1055.0Q309 1033 310.5 1004.5Q312 976 314 897H317Q379 1009 460.5 1055.5Q542 1102 663 1102Q841 1102 923.5 1013.5Q1006 925 1006 721V0Z"/><path transform="translate(171.8779 33) scale(0.01318359375 -0.01318359375)" d="M1053 542Q1053 258 928.0 119.0Q803 -20 565 -20Q328 -20 207.0 124.5Q86 269 86 542Q86 1102 571 1102Q819 1102 936.0 965.5Q1053 829 1053 542ZM864 542Q864 766 797.5 867.5Q731 969 574 969Q416 969 345.5 865.5Q275 762 275 542Q275 328 344.5 220.5Q414 113 563 113Q725 113 794.5 217.0Q864 321 864 542Z"/><path transform="translate(186.7754 33) scale(0.01318359375 -0.01318359375)" d="M314 1082V396Q314 289 335.0 230.0Q356 171 402.0 145.0Q448 119 537 119Q667 119 742.0 208.0Q817 297 817 455V1082H997V231Q997 42 1003 0H833Q832 5 831.0 27.0Q830 49 828.5 77.5Q827 106 825 185H822Q760 73 678.5 26.5Q597 -20 476 -20Q298 -20 215.5 68.5Q133 157 133 361V1082Z"/><path transform="translate(201.6729 33) scale(0.01318359375 -0.01318359375)" d="M554 8Q465 -16 372 -16Q156 -16 156 229V951H31V1082H163L216 1324H336V1082H536V951H336V268Q336 190 361.5 158.5Q387 127 450 127Q486 127 554 141Z"/></g></svg></div>${content}</main></body></html>`;
  const error = (response: Response, status: number, code: string, message: string) => response.status(status).json({ error: { code, message } });
  const owner = async (request: Request) => {
    const token = oauthCookieValue(request, "pf_sb_token");
    return token ? options.resolveUserId(token) : undefined;
  };
  const providerNames: Record<string, string> = { meta: "Facebook Pages", twitter: "X / Twitter", "linkedin-pages": "LinkedIn Pages", instagram_comments: "Instagram Comments", instagram_messages: "Instagram Messages", facebook_comments: "Facebook Comments", facebook_messages: "Facebook Messenger", tiktok_comments: "TikTok Comments" };
  const providerName = (id: string) => providerNames[id] ?? options.providerRegistry?.get(id)?.descriptor.name ?? "your social account";
  router.use(["/v1/oauth/authorize", "/v1/oauth/chain"], (_request, response, next) => {
    // The confirmation POST requires an exact same-origin Origin header. A
    // no-referrer policy serializes that header as `null` for a browser form
    // submission, so keep same-origin navigation context while still omitting
    // the handoff URL from the later cross-origin provider request.
    response.set({ "Cache-Control": "no-store, private", "Referrer-Policy": "same-origin", "X-Frame-Options": "DENY", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" });
    next();
  });

  router.get("/v1/oauth/authorize", async (request, response) => {
    const state = request.query.state;
    if (!isOpaqueOAuthState(state)) { error(response, 400, "invalid_oauth_state", "This connection link is invalid. Start connecting again."); return; }
    try {
      const delegated = await options.transactions.getForDelegate(state);
      let transaction = delegated;
      let key: Awaited<ReturnType<ApiKeyStore["getOwnedRecord"]>>;
      let userId: string | undefined;
      if (!transaction) {
        userId = await owner(request);
        if (!userId) {
          const next = `/v1/oauth/authorize?state=${state}`;
          response.status(401).type("html").send(page("Sign in to connect", `<h1>Sign in to connect your account</h1><p>Use the SocialFanout account that owns the API key for this connection. You’ll confirm the destination before continuing.</p><p><a href="/login?next=${encodeURIComponent(next)}">Sign in to continue</a></p>`));
          return;
        }
        transaction = await options.transactions.getForOwner(state, userId);
        key = transaction ? await options.apiKeyStore.getOwnedRecord(userId, transaction.apiKeyRecordId) : undefined;
        if (!transaction || !key || key.keyFingerprint !== transaction.apiKeyFingerprint) { error(response, 403, "oauth_owner_mismatch", "This connection link is unavailable for your signed-in account. Start again using a key you own."); return; }
      }
      const csrf = randomBytes(32).toString("base64url");
      response.cookie(oauthCsrfCookieName(state), csrf, oauthCookieOptions);
      if (delegated && transaction.expectedAccountHandle) {
        const expected = `@${transaction.expectedAccountHandle}`;
        response.type("html").send(page("Connect your Instagram account", `<h1>Connect ${escape(expected)}</h1><p>This one-time invitation lets you authorize the named Instagram account for the organization that sent this link.</p><p><strong>Only continue while signed in to ${escape(expected)}.</strong> A different Instagram account will be rejected and nothing will be connected.</p><form method="post" action="/v1/oauth/authorize?state=${state}"><input type="hidden" name="csrf" value="${csrf}"><button type="submit">Continue to Instagram</button></form><p>Not your account? Close this tab and contact the sender.</p>`));
        return;
      }
      if (!key) { error(response, 403, "oauth_owner_mismatch", "This connection link is unavailable for your signed-in account. Start again using a key you own."); return; }
      const provider = providerName(transaction.provider);
      // A dashboard-started multi-step setup is confirmed once, listing every
      // destination. Any step that is no longer valid falls back to one step.
      const chain = readChain(request, oauthReturnMarkers(transaction.returnTo).chainId);
      let chainProviders: string[] | undefined;
      if (chain && !chain.confirmed && chain.states.length > 1 && chain.states[0] === state && userId) {
        const rest = await Promise.all(chain.states.slice(1).map(next => options.transactions.getForOwner(next, userId!)));
        if (rest.every(next => chainable(next, key!))) {
          chainProviders = [provider, ...rest.map(next => providerName(next!.provider))];
        }
      }
      if (chainProviders) {
        const list = chainProviders.map(name => `<li>${escape(name)}</li>`).join("");
        response.type("html").send(page("Confirm your connections", `<h1>Connect ${chainProviders.length} connections</h1><ul>${list}</ul><p>These will be available to the following API key in your SocialFanout account:</p><p class="detail"><strong>${escape(key.name)}</strong><br>Key prefix: ${escape(key.keyPrefix)}</p><p>You'll approve each one with the network in turn, in this window.</p><form method="post" action="/v1/oauth/authorize?state=${state}"><input type="hidden" name="csrf" value="${csrf}"><button type="submit">Confirm key and continue</button></form><p><a href="/dashboard">Cancel and return to dashboard</a></p>`));
        return;
      }
      response.type("html").send(page("Confirm your connection", `<h1>Connect ${escape(provider)}</h1><p>This social account will be available to the following API key in your SocialFanout account:</p><p class="detail"><strong>${escape(key.name)}</strong><br>Key prefix: ${escape(key.keyPrefix)}</p><p>Continue only if this is the key you intend to use for this account.</p><form method="post" action="/v1/oauth/authorize?state=${state}"><input type="hidden" name="csrf" value="${csrf}"><button type="submit">Confirm key and continue</button></form><p><a href="/dashboard">Cancel and return to dashboard</a></p>`));
    } catch { error(response, 503, "oauth_state_store_unavailable", "Connection could not be verified. Start connecting again."); }
  });

  router.post("/v1/oauth/authorize", urlencoded({ extended: false, limit: "2kb" }), async (request, response) => {
    const state = request.query.state;
    if (!isOpaqueOAuthState(state)) { error(response, 400, "invalid_oauth_state", "This connection link is invalid. Start connecting again."); return; }
    const csrf = oauthCookieValue(request, oauthCsrfCookieName(state));
    const submitted = request.body?.csrf;
    if (request.header("origin") !== options.publicOrigin || !csrf || !/^[A-Za-z0-9_-]{43}$/.test(csrf) || typeof submitted !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(submitted) || !timingSafeEqual(Buffer.from(csrf), Buffer.from(submitted))) {
      error(response, 403, "oauth_confirmation_required", "Confirm this connection in the signed-in browser that opened the link."); return;
    }
    try {
      const secret = randomBytes(32).toString("base64url");
      const browserHash = oauthSecretHash(secret);
      let transaction = await options.transactions.bindDelegate(state, browserHash);
      if (!transaction) {
        const userId = await owner(request);
        if (!userId) { error(response, 401, "oauth_sign_in_required", "Sign in to the SocialFanout account that owns this API key, or ask the sender for a fresh delegated link."); return; }
        transaction = await options.transactions.bind(state, userId, browserHash);
        if (!transaction) { error(response, 403, "oauth_owner_mismatch", "This connection link is unavailable for your signed-in account. Start connecting again."); return; }
        const chain = readChain(request, oauthReturnMarkers(transaction.returnTo).chainId);
        if (chain && !chain.confirmed && chain.states[0] === state) {
          // Confirmation covered every listed step; the rest bind as reached.
          writeChain(response, { states: chain.states.slice(1), confirmed: true, id: chain.id });
        }
      }
      response.clearCookie(oauthCsrfCookieName(state), { ...oauthCookieOptions, maxAge: undefined });
      response.cookie(oauthBrowserCookieName(state), secret, oauthCookieOptions);
      const destination = new URL(transaction.authorizationUrl);
      if (destination.protocol !== "https:") throw new Error("Invalid provider authorization URL");
      destination.searchParams.set("state", state);
      const destinationHtml = escape(destination.toString());
      // Navigate from a document, not an external form redirect: providers may
      // redirect through multiple login origins, which form-action would block.
      response.type("html").send(page("Continue to your provider", `<h1>Your destination is confirmed</h1><p>Opening your social provider to request permission.</p><p><a id="oauth-provider-link" href="${destinationHtml}">Continue to your provider</a></p>`, `<meta http-equiv="refresh" content="0;url=${destinationHtml}">`));
    } catch { error(response, 503, "oauth_state_store_unavailable", "Connection could not be verified. Start connecting again."); }
  });
  // The dashboard registers two to four just-started owner transactions as one
  // setup. JSON plus an exact Origin keeps this out of reach of cross-site forms.
  router.post("/v1/oauth/chain", async (request, response) => {
    if (request.header("origin") !== options.publicOrigin || !request.is("application/json")) {
      error(response, 403, "oauth_chain_forbidden", "Start connecting from your dashboard.");
      return;
    }
    const states: unknown = request.body?.states;
    const chainId: unknown = request.body?.chainId;
    if (
      (chainId !== undefined && !isOAuthChainId(chainId)) ||
      !Array.isArray(states) || states.length < 2 || states.length > MAX_CHAIN_STEPS ||
      !states.every(isOpaqueOAuthState) || new Set(states).size !== states.length
    ) {
      error(response, 400, "invalid_oauth_chain", "Choose two to four connections to set up together.");
      return;
    }
    try {
      const userId = await owner(request);
      if (!userId) { error(response, 401, "oauth_sign_in_required", "Sign in to connect your accounts."); return; }
      const transactions = await Promise.all(states.map(state => options.transactions.getForOwner(state, userId)));
      const first = transactions[0];
      const key = first ? await options.apiKeyStore.getOwnedRecord(userId, first.apiKeyRecordId) : undefined;
      if (!key || !transactions.every(transaction => chainable(transaction, key) &&
        oauthReturnMarkers(transaction?.returnTo).chainId === chainId)) {
        error(response, 403, "oauth_owner_mismatch", "These connections are unavailable for your signed-in account. Start again using a key you own.");
        return;
      }
      writeChain(response, { states, confirmed: false, id: chainId as string | undefined });
      response.json({
        ok: true,
        chainId,
        authorizationUrl: oauthHandoffUrl(options.publicOrigin, states[0]!),
        providers: transactions.map(transaction => transaction!.provider),
      });
    } catch {
      error(response, 503, "oauth_state_store_unavailable", "Connection could not be started. Try again shortly.");
    }
  });

  // Each finished step returns here. Only a chain the owner already confirmed
  // advances, and only to that owner's own next transaction.
  router.get("/v1/oauth/chain/next", async (request, response) => {
    const id = request.query.chainId;
    if (id !== undefined && !isOAuthChainId(id)) { error(response, 400, "invalid_oauth_chain", "This setup link is invalid."); return; }
    const chain = readChain(request, id);
    if (request.header("sec-fetch-site") === "cross-site" || !chain?.confirmed) {
      response.status(400).type("html").send(page("Nothing to continue", `<h1>Nothing to continue</h1><p>This setup has finished or expired. Close this window and start again from your dashboard.</p>`));
      return;
    }
    try {
      const userId = await owner(request);
      if (!userId) {
        response.status(401).type("html").send(page("Sign in to continue", `<h1>Sign in to continue</h1><p>Your SocialFanout session ended. Close this window and start again from your dashboard.</p>`));
        return;
      }
      const [next, ...rest] = chain.states;
      if (!next) {
        clearChain(response, chain.id);
        sendOAuthChainComplete(response, chain.id);
        return;
      }
      const secret = randomBytes(32).toString("base64url");
      const transaction = await options.transactions.bind(next, userId, oauthSecretHash(secret));
      writeChain(response, { states: rest, confirmed: true, id: chain.id });
      if (!transaction) {
        response.status(410).type("html").send(page("This step expired", `<h1>This step expired</h1><p>Setup steps last ten minutes. Start this one again from your dashboard.</p><p><a href="/v1/oauth/chain/next${chain.id ? "?chainId=" + encodeURIComponent(chain.id) : ""}">Continue with the next connection</a></p>`));
        return;
      }
      response.cookie(oauthBrowserCookieName(next), secret, oauthCookieOptions);
      const destination = new URL(transaction.authorizationUrl);
      if (destination.protocol !== "https:") throw new Error("Invalid provider authorization URL");
      destination.searchParams.set("state", next);
      const destinationHtml = escape(destination.toString());
      const name = escape(providerName(transaction.provider));
      response.type("html").send(page("Continue to your provider", `<h1>Next: ${name}</h1><p>Opening ${name} to request permission.</p><p><a id="oauth-provider-link" href="${destinationHtml}">Continue to ${name}</a></p>`, `<meta http-equiv="refresh" content="0;url=${destinationHtml}">`));
    } catch {
      response.status(503).type("html").send(page("Try again shortly", `<h1>Connection could not continue</h1><p>Close this window and start again from your dashboard.</p>`));
    }
  });

  return router;
}
