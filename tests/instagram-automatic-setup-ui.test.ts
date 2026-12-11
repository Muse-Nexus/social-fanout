import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const html = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");
const source = html.slice(
  html.indexOf("      function instagramConnectionSteps("),
  html.indexOf("      let connectedSet ="),
);
const helper = html.slice(
  html.indexOf("      // Facebook and Instagram sign-in isolate the popup from this tab"),
  html.indexOf("      function enableInstagramComments() {"),
);

const storedResultHandler = html.slice(
  html.indexOf("      function consumeStoredOAuthResult("),
  html.indexOf("      async function handleOAuthResult("),
);
const storageListener = html.slice(
  html.indexOf('      window.addEventListener("storage", (event) => {'),
  html.indexOf('      window.addEventListener("focus", consumeStoredOAuthResult)'),
);

const resultHandler = html.slice(
  html.indexOf("      async function handleOAuthResult("),
  html.indexOf("      window.addEventListener(\"message\""),
);

const publishing = { id: "pub", platform: "instagram", handle: "@muse", capabilities: { publish: true } };
const comments = { id: "comments", platform: "instagram_comments", handle: "@muse · Comments", capabilities: { comments: true } };
const messages = { id: "messages", platform: "instagram_messages", handle: "@muse · Messages", capabilities: { messages: true } };
const expiredMessages = { ...messages, capabilities: { messages: false, messagesReconnectRequired: true } };
const pages = { id: "fb", platform: "meta", handle: "Mark", pages: [{ name: "Muse Nexus" }], grant: { reconnectRequired: false } };
const fbComments = { id: "fbc", platform: "facebook_comments", handle: "Mark", capabilities: { comments: false, reconnectRequired: true } };

type Harness = {
  lanes: (platform: string) => Array<{ label: string; state: string; detail: string; provider: string }> | null;
  label: (platform: string) => string;
  connect: (platform: string) => Promise<void>;
  result: (result: Record<string, unknown>) => Promise<void>;
  complete: (chainId?: string, completedAt?: number) => void;
  storageEvent: (key: string, value: string, currentValue: string) => void;
  stored: (key: string) => string | null;
  setInventoryFailure: () => void;
  cancel: () => void;
  startSingle: () => void;
  holdClaim: () => void;
  releaseClaim: () => void;
  state: () => {
    starts: string[];
    chainStates: string[] | undefined;
    popupUrl: string;
    oauth: Array<{ id: string; useCase?: string }>;
    moves: string[];
    toasts: string[][];
    claims: string[];
    pending: boolean;
    pendingKey: string;
    reads: unknown[][];
    closed: number;
  };
  setConnections: (connections: unknown[]) => void;
};

function harness(initial: unknown[], available: unknown[] = [], configured = [
  "instagram", "instagram_comments", "instagram_messages", "meta", "facebook_comments", "facebook_messages",
]): Harness {
  return new Function("initial", "available", "configured", `
    let dashboardConnections = initial;
    let availableOwnedConnections = available;
    const configuredProviderIds = new Set(configured);
    let selectedKeyRevision = 1, inventoryFailure = false;
    const crypto = { randomUUID: () => "chain_" + "a".repeat(32) };
    let activeKey = "id:key2", pendingOAuthKey = "", pendingOAuthPopup = null, pendingConnectChain = null;
    let publishingKeySwitchPending = false, publishingKeyCreationPending = false, accountInventoryLoading = false;
    let publishingConnectionMovePending = false, lastOAuthResultId = "";
    const dashboardKeys = [{ id: "key2", name: "Mark's Key2" }];
    const starts = [], oauth = [], moves = [], toasts = [], claims = [], sections = [], reads = [];
    let claimWait, releaseClaim;
    let chainStates, closed = 0;
    const popup = { location: { href: "" }, close() { closed++; } };
    const listeners = new Map();
    const ACTIVATION_ATTEMPT_PREFIX = "activation_";
    const window = { addEventListener(name, listener) { listeners.set(name, listener); }, open() { return popup; }, location: { origin: "https://socialfanout.com" } };
    function confirm() { return true; }
    function toast(...args) { toasts.push(args); }
    function selectSection(section) { sections.push(section); }
    function esc(value) { return String(value); }
    function providerLabel(id) { return id; }
    function activeOwnedKeyId() { return activeKey.slice(3); }
    function keyAuthHeaders() { return { "X-Key": activeKey }; }
    function messageFrom(error, fallback) { return error?.message || fallback; }
    function dashboardReturnToPath() { return "/dashboard"; }
    function renderPlatformGrid() {}
    function lockPublishingKeyForOAuth(p) { pendingOAuthKey = activeKey; pendingOAuthPopup = p; }
    function unlockPublishingKeyAfterOAuth() { pendingOAuthKey = ""; pendingOAuthPopup = null; pendingConnectChain = null; }
    function clearInstagramMessagesReconnectOutcomes() {}
    function oauthResultId(r) { return [r.ok, r.provider, r.connectionId, r.metaAttemptId].join(":"); }
    async function claimOAuthConnection(id) { claims.push(id); if (claimWait) await claimWait; }
    async function readDashboardJson(...args) { reads.push(args); return { response: { ok: !inventoryFailure }, data: { accounts: dashboardConnections } }; }
    async function loadKeys() {}
    async function loadAccounts() { if (moves.length) dashboardConnections = dashboardConnections.concat(available.filter(a => moves.includes(a.id)).map(a => ({ ...a.connection }))); availableOwnedConnections = []; }
    function loadStats() {}
    async function openOAuthPopup(id, path, options) { oauth.push({ id, useCase: options.useCase }); }
    const localStorage = new Map();
    localStorage.getItem = function (k) { return this.has(k) ? this.get(k) : null; };
    localStorage.setItem = function (k, v) { this.set(k, v); };
    localStorage.removeItem = function (k) { this.delete(k); };
    const API = "";
    async function dashboardFetch(url, init) {
      if (url.includes("/move")) { moves.push(decodeURIComponent(url.split("/connections/")[1].split("/move")[0])); return { ok: true, json: async () => ({}) }; }
      if (url.includes("/v1/oauth/chain")) { chainStates = JSON.parse(init.body).states; const chainId = JSON.parse(init.body).chainId; return { ok: true, json: async () => ({ chainId, authorizationUrl: "https://socialfanout.com/v1/oauth/authorize?state=" + chainStates[0] }) }; }
      const provider = url.split("/v1/connections/")[1].split("/start")[0];
      starts.push(provider + " " + new URL(url, "https://x.invalid").searchParams.get("returnTo"));
      return { ok: true, json: async () => ({ state: "sfoauth_" + provider, ...(provider === "meta" ? { metaAttemptId: "m".repeat(32) } : {}) }) };
    }
    ${helper}
    ${source}
    ${resultHandler}
    ${storedResultHandler}
    ${storageListener}
    return {
      lanes: (platform) => capabilityLanes(platform, dashboardConnections),
      label: (platform) => { const lanes = capabilityLanes(platform, dashboardConnections); return capabilityActionLabel(lanes, lanes.filter(l => l.state !== "ok")); },
      connect: (platform) => connectCapabilities(platform),
      result: (r) => handleOAuthResult({ type: "social-publisher:oauth-result", chainId: pendingConnectChain?.id, ...r }),
      complete: (chainId = pendingConnectChain?.id, completedAt = Date.now()) => { localStorage.setItem("spa_oauth_chain", JSON.stringify({ type: "social-publisher:oauth-chain-complete", chainId, completedAt })); consumeConnectChainCompletion(); },
      storageEvent: (key, value, currentValue) => { localStorage.setItem(key, currentValue); listeners.get("storage")({ key, newValue: value }); },
      stored: (key) => localStorage.getItem(key),
      setInventoryFailure: () => { inventoryFailure = true; },
      cancel: () => { unlockPublishingKeyAfterOAuth(); },
      startSingle: () => { pendingOAuthKey = "id:single"; },
      holdClaim: () => { claimWait = new Promise(resolve => { releaseClaim = resolve; }); },
      releaseClaim: () => releaseClaim(),
      setConnections: (connections) => { dashboardConnections = connections; },
      state: () => ({ starts, chainStates, popupUrl: popup.location.href, oauth, moves, toasts, claims, pending: Boolean(pendingConnectChain), pendingKey: pendingOAuthKey, reads, closed }),
    };
  `)(initial, available, configured) as Harness;
}

describe("capability lanes on Facebook and Instagram cards", () => {
  it("describes only the selected key, whatever other keys hold for the account", () => {
    const h = harness([publishing, expiredMessages], [
      { id: "other-key", platform: "instagram_comments", handle: "@muse", sourceKeyName: "MUSA", moveAllowed: true },
    ]);
    expect(h.lanes("instagram")).toEqual([
      expect.objectContaining({ label: "Posting", state: "ok", detail: "@muse" }),
      expect.objectContaining({ label: "Comments", state: "missing", detail: "Not connected" }),
      expect.objectContaining({ label: "Messages", state: "attention", detail: "Sign in again" }),
    ]);
    expect(JSON.stringify(h.lanes("instagram"))).not.toContain("MUSA");
    expect(h.label("instagram")).toBe("Fix 2");
    expect(harness([pages, fbComments]).lanes("meta")).toEqual([
      expect.objectContaining({ label: "Posting", state: "ok", detail: "Muse Nexus" }),
      expect.objectContaining({ label: "Comments", state: "attention" }),
      expect.objectContaining({ label: "Messenger", state: "missing", detail: "Not connected" }),
    ]);
  });

  it("signs a missing inbox lane in on this key even when another key has the account", async () => {
    const h = harness([publishing, comments], [
      { id: "other-key", platform: "instagram_messages", handle: "@muse · Messages", sourceKeyName: "MUSA", moveAllowed: false },
    ]);
    expect(h.lanes("instagram")?.[2]).toEqual(expect.objectContaining({ label: "Messages", state: "missing" }));
    await h.connect("instagram");
    expect(h.state().moves).toEqual([]);
    expect(h.state().oauth).toEqual([{ id: "instagram_messages", useCase: "messages" }]);
  });

  it("does not count another Instagram account's grants as connected", async () => {
    const h = harness([
      { ...publishing, handle: "@alice" },
      { ...comments, handle: "@bob · Comments" },
      { ...messages, handle: "@alice · Messages" },
    ]);
    expect(h.lanes("instagram")?.map((lane) => lane.state)).toEqual(["ok", "missing", "ok"]);
    await h.connect("instagram");
    expect(h.state().oauth).toEqual([{ id: "instagram_comments", useCase: "comments" }]);
  });

  it("keeps a posting-only card on its familiar single status", () => {
    expect(harness([pages], [], ["meta"]).lanes("meta")).toBeNull();
  });

  it("uses one sign-in when a single lane is missing", async () => {
    const h = harness([publishing, comments]);
    expect(h.label("instagram")).toBe("Connect messages");
    await h.connect("instagram");
    expect(h.state().oauth).toEqual([{ id: "instagram_messages", useCase: "messages" }]);
    expect(h.state().chainStates).toBeUndefined();
  });

  it("runs every missing Facebook lane as one confirmed chain in the same window", async () => {
    const h = harness([pages, fbComments]);
    await h.connect("meta");
    expect(h.state().starts).toEqual([
      "facebook_comments /dashboard?oauthPopup=1&oauthChain=1&oauthChainId=chain_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "facebook_messages /dashboard?oauthPopup=1&oauthChain=1&oauthChainId=chain_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ]);
    expect(h.state().chainStates).toEqual(["sfoauth_facebook_comments", "sfoauth_facebook_messages"]);
    expect(h.state().popupUrl).toBe("https://socialfanout.com/v1/oauth/authorize?state=sfoauth_facebook_comments");
    expect(h.state().pending).toBe(true);
  });

  it("never moves lanes from another key; both sign in on this one", async () => {
    const h = harness([publishing], [
      { id: "c1", platform: "instagram_comments", handle: "@muse", sourceKeyName: "Key 1", moveAllowed: true, connection: { ...comments, capabilities: { comments: false } } },
      { id: "m1", platform: "instagram_messages", handle: "@muse", sourceKeyName: "Key 1", moveAllowed: true, connection: expiredMessages },
    ]);
    await h.connect("instagram");
    expect(h.state().moves).toEqual([]);
    expect(h.state().chainStates).toEqual(["sfoauth_instagram_comments", "sfoauth_instagram_messages"]);
  });

  it("matches each popup result to its step, claims it, and finishes after the last", async () => {
    const h = harness([pages, fbComments]);
    await h.connect("meta");
    await h.result({ ok: true, provider: "twitter", connectionId: "stray" });
    expect(h.state().claims).toEqual([]);
    await h.result({ ok: true, provider: "facebook_comments", connectionId: "fbc-new" });
    expect(h.state().pending).toBe(true);
    await h.result({ ok: false, provider: "facebook_messages", message: "Facebook Messenger for this Facebook login is already connected under another Social Fanout key or account." });
    expect(h.state().claims).toEqual(["fbc-new"]);
    expect(h.state().pending).toBe(false);
    expect(h.state().toasts.at(-1)?.[0]).toContain("already connected under another Social Fanout key");
  });

  it("reports incomplete access when a step result was missed", async () => {
    const h = harness([pages, fbComments]);
    await h.connect("meta");
    h.complete();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.state().pending).toBe(false);
    expect(h.state().toasts.at(-1)?.[0]).toContain("Setup is incomplete");
  });

  it("warns when Instagram returned different accounts across steps", async () => {
    const h = harness([publishing]);
    await h.connect("instagram");
    h.setConnections([publishing, { ...comments, handle: "@other · Comments" }, messages]);
    await h.result({ ok: true, provider: "instagram_comments", connectionId: "c" });
    await h.result({ ok: true, provider: "instagram_messages", connectionId: "m" });
    expect(h.state().toasts.at(-1)).toEqual(["Instagram returned different accounts. Review the connected accounts below.", "error"]);
  });
  it("ignores another tab's result and completion, including stale or future signals", async () => {
    const h = harness([publishing]);
    await h.connect("instagram");
    await h.result({ ok: true, provider: "instagram_comments", connectionId: "foreign", chainId: "other" });
    expect(h.state().claims).toEqual([]);
    h.complete("other");
    h.complete(undefined, Date.now() - 11 * 60 * 1000);
    h.complete(undefined, Date.now() + 60000);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.state().pending).toBe(true);
    expect(h.state().toasts).not.toContainEqual(["instagram connected"]);
  });

  it("never reports success with zero connections or a failed inventory", async () => {
    for (const fail of [false, true]) {
      const h = harness([]);
      await h.connect("instagram");
      if (fail) h.setInventoryFailure();
      h.complete();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(h.state().toasts.at(-1)?.[1]).toBe("error");
      expect(h.state().toasts).not.toContainEqual(["instagram connected"]);
    }
  });

  it("allows missed result notifications only when persisted capabilities prove completion", async () => {
    const h = harness([publishing]);
    await h.connect("instagram");
    h.setConnections([publishing, comments, messages]);
    h.complete();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.state().toasts.at(-1)).toEqual(["instagram connected"]);
    expect(h.state().pending).toBe(false);
  });

  it("does not finish a canceled setup", async () => {
    const h = harness([publishing]);
    await h.connect("instagram");
    h.cancel();
    h.complete("chain_" + "a".repeat(32));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.state().toasts).not.toContainEqual(["instagram connected"]);
  });

  it("ignores late chain results after cancellation and during a newer single setup", async () => {
    const h = harness([publishing]);
    await h.connect("instagram");
    h.cancel();
    h.startSingle();
    await h.result({ ok: true, provider: "instagram_comments", connectionId: "late", chainId: "chain_" + "a".repeat(32) });
    expect(h.state().claims).toEqual([]);
    expect(h.state().pendingKey).toBe("id:single");
    expect(h.state().toasts).not.toContainEqual(["instagram_comments connected"]);
  });

  it("consumes queued storage event values without deleting another tab's newer signals", async () => {
    const h = harness([publishing]);
    await h.connect("instagram");
    const chainId = "chain_" + "a".repeat(32);
    const otherResult = JSON.stringify({ type: "social-publisher:oauth-result", chainId: "other-chain", receivedAt: Date.now() });
    h.storageEvent("spa_oauth_result", JSON.stringify({
      type: "social-publisher:oauth-result", chainId, receivedAt: Date.now(),
      ok: true, provider: "instagram_comments", connectionId: "queued-comment-connection",
    }), otherResult);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.state().claims).toEqual(["queued-comment-connection"]);
    expect(h.stored("spa_oauth_result")).toBe(otherResult);
    h.setConnections([publishing, comments, messages]);
    const otherCompletion = JSON.stringify({ type: "social-publisher:oauth-chain-complete", chainId: "other-chain", completedAt: Date.now() });
    h.storageEvent("spa_oauth_chain", JSON.stringify({
      type: "social-publisher:oauth-chain-complete", chainId, completedAt: Date.now(),
    }), otherCompletion);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.state().toasts.at(-1)).toEqual(["instagram connected"]);
    expect(h.state().pending).toBe(false);
    expect(h.stored("spa_oauth_chain")).toBe(otherCompletion);
  });

  it("waits for in-flight claims then starts an uncached attempt-specific verification", async () => {
    const h = harness([publishing]);
    await h.connect("instagram");
    h.holdClaim();
    const result = h.result({ ok: true, provider: "instagram_comments", connectionId: "c" });
    h.setConnections([publishing, comments, messages]);
    h.complete();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.state().pending).toBe(true);
    expect(h.state().reads).toEqual([]);
    h.releaseClaim();
    await result;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.state().reads[0]?.[0]).toContain("oauthVerification=chain_");
    expect(h.state().reads[0]?.[2]).toBe("no-store");
    expect(h.state().toasts.at(-1)).toEqual(["instagram connected"]);
  });

});
