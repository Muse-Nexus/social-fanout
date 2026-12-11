import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { resolveProviderReadiness } from "../src/providers/readiness.js";
import { createLinkedInProvider } from "../src/providers/linkedin.js";

const html = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");

function between(start: string, end: string): string {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`Missing dashboard function: ${start}`);
  return html.slice(from, to);
}

describe("LinkedIn availability presentation", () => {
  it("keeps the Pages restriction concrete without a blanket member Limited badge", () => {
    const member = createLinkedInProvider({ clientId: "fixture", clientSecret: "fixture", redirectUri: "https://example.test/cb" });
    const readiness = {
      linkedin: resolveProviderReadiness(member.descriptor),
      "linkedin-pages": {
        status: "limited",
        label: "Administered Pages",
        note: "Standard Tier approval is pending for broader Page access.",
        blocker: {
          owner: "provider",
          label: "LinkedIn Pages",
          nextStep: "LinkedIn must grant Standard Tier for broader Page access.",
        },
      },
    };
    const badge = new Function("providerReadinessById", `${between("function readinessBadgeHtml", "function renderPlatformGrid")} return readinessBadgeHtml;`)(readiness);
    expect(badge("linkedin")).toBe("");
    expect(badge("linkedin-pages")).toContain("LinkedIn Pages");
    expect(badge("linkedin-pages")).toContain('data-blocker-owner="provider"');
    expect(badge("linkedin-pages")).toContain("LinkedIn must grant Standard Tier");
    expect(readiness.linkedin).toMatchObject({ status: "production", sellableToday: true });
  });

  it("does not ask healthy member connections to renew solely because availability changed", () => {
    const nudge = new Function("readinessNudges", "connectedSet", `${between("function readinessNudgeHtml", "function readinessBadgeHtml")} return readinessNudgeHtml;`)(
      { linkedin: { to: "production" } }, new Set(["linkedin"]),
    );
    expect(nudge("linkedin")).toContain("Member publishing is available");
    expect(nudge("linkedin")).toContain("Reconnect when your connection needs renewal");
    expect(nudge("linkedin")).not.toContain("reconnectFromNudge");
    expect(nudge("linkedin")).not.toContain("enable full posting");
  });
});

type Connection = {
  id: string;
  platform: string;
  displayName?: string;
  tokenLifecycle?: {
    reconnectRequired?: boolean;
    reconnectRecommended?: boolean;
    canAutoRefresh?: boolean;
    accessState?: string;
  };
};

type HarnessOptions = {
  connections: Connection[];
  activeKey?: string;
  loading?: boolean;
  oauth?: string;
  switching?: boolean;
  creating?: boolean;
  popupBlocked?: boolean;
  claimFails?: boolean;
};

function harness(options: HarnessOptions) {
  const source = [
    between("function clearPostEngagement", 'document.addEventListener("visibilitychange"'),
    between("function linkedinReconnectState", "function linkedinTokenLifecycleHtml"),
    between("function renderDestinationHealth", "function renderPlanForecast"),
    between("function renderPlatformGrid", "async function connectPlatform"),
    between("async function reconnectLinkedIn", "function safeExternalUrl"),
    between("async function loadAccounts", "function platformIcon"),
    between("function resetSelectedKeyUiState", "function oneTimeKeyElements"),
    between("function updatePublishConnectionOptions", "function quickPublishPlatform"),
    between("const PLATFORMS = [", "let connectedSet"),
  ].join("\n");
  return new Function("options", `
    let quickPublishDestinations = [];
    function renderQuickPublishDestinations() {}
    async function loadAvailableOwnedConnections() {}
    let activeKey = options.activeKey ?? "id:selected";
    let accountInventoryLoading = Boolean(options.loading);
    let pendingOAuthKey = options.oauth || "";
    let pendingPinterestReconnect = null;
    let pendingLinkedInReview = null;
    let pendingMetaOAuth = null;
    let pendingConnectChain = null;
    let availableOwnedConnections = [];
    let publishingConnectionMovePending = false;
    let publishingKeySwitchPending = Boolean(options.switching);
    let publishingKeyCreationPending = options.creating ? Promise.resolve() : null;
    let dashboardConnections = options.connections;
    let accountInventoryRequest = 0;
    let selectedKeyRevision = 0;
    let postEngagementRequest = 0;
    let publishingKeyCountsRequest = 0;
    let activationValidated = false;
    let activationValidationSignature = "";
    let activationPublished = false;
    const pendingDashboardReads = new Map();
    const publishingTargetsByConnection = new Map();
    const publishingTargetsLoading = new Set();
    const publishingTargetsErrors = new Map();
    const publishingTargetsRequests = new Map();
    const publishingKeyConnectionCounts = new Map();
    const postReviewState = { posts: [] };
    const tiktokReviewMode = false;
    let tiktokComposerOpen = false;
    let connectedSet = new Set();
    const configuredProviderIds = new Set(["linkedin", "linkedin-pages"]);
    const providerReadinessById = {};
    function animateSetupCards() {}
    function focusRequestedSetupProvider() {}
    const PLATFORM_SVGS = {};
    const elements = new Map();
    const document = { getElementById(id) {
      if (!elements.has(id)) elements.set(id, { innerHTML: "", textContent: "", replaceChildren() { this.innerHTML = ""; this.textContent = ""; } });
      return elements.get(id);
    } };
    const events = [];
    const reads = [];
    const toasts = [];
    const popup = { close() { events.push(["close"]); } };
    const window = { open(_url, name) { events.push(["popup", name]); return options.popupBlocked ? null : popup; } };
    function esc(value) { return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;"); }
    function quickPublishPlatform(connection) { return connection.platform || connection.provider; }
    function providerLabel(platform) { return PLATFORMS.find(row => row.id === platform)?.name || platform; }
    function readinessBadgeHtml() { return ""; }
    function readinessNudgeHtml() { return ""; }
    function updateQuickPublishOptions() {}
    function updateActivationWizard() {}
    function renderPostReviewFeed() {}
    function renderPublishingKeyControl() {}
    function activeOwnedKeyId() { return activeKey.slice(3); }
    function platformIcon() { return ""; }
    function profileAvatar() { return ""; }
    function profileDetails() { return ""; }
    function linkedinTokenLifecycleHtml() { return ""; }
    function linkedinReconnectButton() { return ""; }
    function linkedinReviewButton() { return ""; }
    function readDashboardJson() {
      return new Promise((resolve, reject) => reads.push({
        respond(connections, status = 200) {
          resolve({ response: { ok: status === 200, status }, data: { accounts: connections } });
        },
        fail() { reject(new Error("Inventory unavailable")); },
      }));
    }
    function toast(message) { toasts.push(message); }
    function messageFrom(error, fallback) { return error?.message || fallback; }
    function lockPublishingKeyForOAuth() { pendingOAuthKey = activeKey; events.push(["lock", pendingOAuthKey]); }
    function unlockPublishingKeyAfterOAuth() { pendingOAuthKey = ""; events.push(["unlock"]); }
    async function claimOAuthConnection(id, key) {
      events.push(["claim", id, key]);
      if (options.claimFails) throw new Error("Claim rejected");
    }
    function dashboardReturnToPath() { return "/dashboard"; }
    async function openOAuthPopup(platform, returnTo, options) {
      events.push(["oauth", platform, returnTo, options.keyAlreadyLocked, pendingOAuthKey]);
      if (options.replaceConnectionId) events.push(["replace", options.replaceConnectionId]);
    }
    function connectPlatform(platform) { events.push(["connect", platform]); }
    ${source}
    return {
      elements, events, toasts, reads, reconnectLinkedIn, reconnectPinterest, reconnectMeta,
      pinterestReconnectButton, metaReconnectButton, connectPlatform, loadAccounts,
      selectKey(value) { activeKey = value; resetSelectedKeyUiState(); },
      state() { return { loading: accountInventoryLoading, connectionIds: dashboardConnections.map(row => row.id) }; },
      render(renderOptions = {}) { renderPlatformGrid(dashboardConnections, renderOptions); },
      health(posts = []) { renderDestinationHealth(dashboardConnections, posts); },
    };
  `)(options) as {
    elements: Map<string, { innerHTML: string; textContent: string }>;
    events: unknown[][];
    toasts: string[];
    reads: Array<{ respond: (connections: Connection[], status?: number) => void; fail: () => void }>;
    loadAccounts: () => Promise<void>;
    selectKey: (key: string) => void;
    state: () => { loading: boolean; connectionIds: string[] };
    reconnectLinkedIn: (id: string, platform: string) => Promise<void>;
    reconnectPinterest: (id: string) => Promise<void>;
    pinterestReconnectButton: (connection: Connection) => string;
    reconnectMeta: (id: string) => Promise<void>;
    metaReconnectButton: (connection: Connection) => string;
    connectPlatform: (platform: string) => void;
    render: (options?: { loading?: boolean; blocked?: boolean }) => void;
    health: (posts?: Array<{ accountId: string; platform: string; status: string }>) => void;
  };
}

function card(h: ReturnType<typeof harness>, name = "LinkedIn") {
  const markup = h.elements.get("platform-grid")?.innerHTML || "";
  const match = markup.split('<div class="platform-card ').find((part) => part.includes(`<div class="platform-name">${name}</div>`));
  if (!match) throw new Error(`Missing platform card: ${name}`);
  return '<div class="platform-card ' + match;
}

async function click(h: ReturnType<typeof harness>, markup: string) {
  const encoded = markup.match(/onclick="([^"]+)"/)?.[1];
  if (!encoded) throw new Error("No enabled card action");
  const action = encoded.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  await new Function("reconnectLinkedIn", "reconnectPinterest", "reconnectMeta", "connectPlatform", `return ${action};`)(h.reconnectLinkedIn, h.reconnectPinterest, h.reconnectMeta, h.connectPlatform);
}

const required: Connection = {
  id: "expired-member", platform: "linkedin", displayName: "Expired member",
  tokenLifecycle: { reconnectRequired: true, reconnectRecommended: false, canAutoRefresh: false, accessState: "expired" },
};
const recommended: Connection = {
  id: "expiring-member", platform: "linkedin", displayName: "Expiring member",
  tokenLifecycle: { reconnectRequired: false, reconnectRecommended: true, canAutoRefresh: false, accessState: "expiring_soon" },
};
const healthy: Connection = {
  id: "healthy-member", platform: "linkedin", displayName: "Healthy member",
  tokenLifecycle: { reconnectRequired: false, reconnectRecommended: false, canAutoRefresh: false, accessState: "fresh" },
};

describe("dashboard connection-health truth", () => {
  it.each(["linkedin", "linkedin-pages"])("reconnects the exact required %s row without the new-connection path", async (platform) => {
    const h = harness({ connections: [{ ...required, platform }] });
    h.render();
    h.health();
    const markup = card(h, platform === "linkedin" ? "LinkedIn" : "LinkedIn Pages");
    expect(markup).toContain("Reconnect required · Expired member");
    expect(markup).not.toContain("✓ Connected");
    expect(markup).not.toContain('class="platform-status ok"');
    expect(markup).not.toContain("disabled");
    expect(markup).not.toContain("connectPlatform(");
    expect(h.elements.get("destination-health-summary")?.innerHTML).toContain("1 connection requires reconnect");
    expect(h.elements.get("destination-health-icons")?.innerHTML).toContain("reconnect required");
    await click(h, markup);
    expect(h.events).toEqual([
      ["popup", "oauth_" + platform], ["lock", "id:selected"],
      ["claim", required.id, "id:selected"], ["oauth", platform, "/dashboard", true, "id:selected"],
    ]);
  });

  it("shows reconnect-soon warnings without claiming the connection is already blocked", async () => {
    const h = harness({ connections: [recommended] });
    h.render();
    h.health([{ accountId: recommended.id, platform: "linkedin", status: "scheduled" }]);
    expect(card(h)).toContain("Reconnect soon · Expiring member");
    expect(card(h)).not.toContain("✓ Connected");
    expect(h.elements.get("destination-health-summary")?.innerHTML).toContain("should reconnect soon");
    expect(h.elements.get("destination-health-summary")?.innerHTML).not.toContain("upcoming post needs attention");
    expect(h.elements.get("destination-health-icons")?.innerHTML).toContain("LinkedIn reconnect soon");
    await click(h, card(h));
    expect(h.events).toContainEqual(["claim", recommended.id, "id:selected"]);
  });

  it.each([
    healthy,
    { ...healthy, tokenLifecycle: undefined },
    { ...healthy, tokenLifecycle: { reconnectRequired: false, reconnectRecommended: false, canAutoRefresh: true, accessState: "expired" } },
  ])("keeps healthy and automatic-renewal-ready rows connected: $tokenLifecycle", (connection) => {
    const h = harness({ connections: [connection] });
    h.render();
    h.health();
    expect(card(h)).toContain("✓ Connected · Healthy member");
    expect(card(h)).toContain("disabled>Connected</button>");
    expect(card(h)).not.toContain("reconnectLinkedIn(");
    expect(h.elements.get("destination-health-icons")?.innerHTML).toContain("LinkedIn connected");
    expect(h.elements.get("destination-health-summary")?.innerHTML).toContain("1 active connection");
  });

  it("still honors recommended metadata when automatic renewal is currently available", () => {
    const h = harness({ connections: [{ ...recommended, tokenLifecycle: { ...recommended.tokenLifecycle, canAutoRefresh: true } }] });
    h.render();
    expect(card(h)).toContain("Reconnect soon");
  });

  it.each([false, true])("retains the worst platform warning across mixed rows (reversed=%s)", async (reverse) => {
    const connections = [healthy, recommended, required];
    if (reverse) connections.reverse();
    const h = harness({ connections: [...connections, { id: "healthy-page", platform: "linkedin-pages" }, { id: "x", platform: "twitter" }] });
    h.render();
    h.health();
    expect(card(h)).toContain("Reconnect required · Expired member · 2 of 3 need attention");
    expect(card(h, "LinkedIn Pages")).toContain("✓ Connected");
    expect(card(h, "X / Twitter")).toContain("✓ Connected");
    expect(h.elements.get("destination-health-icons")?.innerHTML).toContain("LinkedIn reconnect required");
    expect(h.elements.get("destination-health-icons")?.innerHTML).toContain("LinkedIn Pages connected");
    expect(h.elements.get("destination-health-summary")?.innerHTML).toContain("1 connection requires reconnect. 1 connection should reconnect soon.");
    await click(h, card(h));
    expect(h.events).toContainEqual(["claim", required.id, "id:selected"]);
  });

  it("flags a schedule mapped to a reconnect-required row, not just a missing id", () => {
    const h = harness({ connections: [required, healthy] });
    h.health([
      { accountId: required.id, platform: "linkedin", status: "scheduled" },
      { accountId: healthy.id, platform: "linkedin", status: "scheduled" },
      { accountId: "missing", platform: "twitter", status: "scheduled" },
    ]);
    expect(h.elements.get("destination-health-summary")?.innerHTML).toContain("2 upcoming posts need attention");
    expect(h.elements.get("destination-health-icons")?.innerHTML).toContain("X / Twitter needs a connection before dispatch");
  });

  it.each([
    { activeKey: "" }, { loading: true }, { oauth: "id:selected" }, { switching: true }, { creating: true },
  ])("blocks reconnects during key, loading, OAuth, or creation guards: %j", async (guard) => {
    const h = harness({ connections: [required], ...guard });
    h.render();
    expect(card(h)).toContain("disabled");
    expect(card(h)).not.toContain("onclick=");
    await h.reconnectLinkedIn(required.id, "linkedin");
    expect(h.events).toEqual([]);
  });

  it("also disables explicitly loading/blocked cards", () => {
    const h = harness({ connections: [required] });
    h.render({ loading: true });
    expect(card(h)).toContain("Checking connection…");
    expect(card(h)).toContain("disabled");
    h.render({ blocked: true });
    expect(card(h)).toContain("Choose a key above");
    expect(card(h)).not.toContain("onclick=");
  });

  it("rejects stale connection ids or a different platform before opening OAuth", async () => {
    const h = harness({ connections: [required] });
    await h.reconnectLinkedIn("different-key-connection", "linkedin");
    await h.reconnectLinkedIn(required.id, "linkedin-pages");
    expect(h.events).toEqual([]);
    expect(h.toasts).toHaveLength(2);
  });

  it("keeps new-connect behavior and safely encodes existing row ids in reconnect actions", async () => {
    const h = harness({ connections: [{ ...required, id: 'quoted" & row' }] });
    h.render();
    await click(h, card(h));
    expect(h.events).toContainEqual(["claim", 'quoted" & row', "id:selected"]);
    const empty = harness({ connections: [] });
    empty.render();
    expect(card(empty)).toContain("Not connected");
    await click(empty, card(empty));
    expect(empty.events).toEqual([["connect", "linkedin"]]);
  });

  it("stops OAuth when the exact ownership claim fails", async () => {
    const h = harness({ connections: [required], claimFails: true });
    await h.reconnectLinkedIn(required.id, "linkedin");
    expect(h.events).toContainEqual(["unlock"]);
    expect(h.events).toContainEqual(["close"]);
    expect(h.events.some(([event]) => event === "oauth")).toBe(false);
  });

  it.each([
    ["success", "before"], ["failure", "before"], ["success", "after"], ["failure", "after"],
  ])("keeps inventory loading and reconnect membership scoped when stale %s arrives %s the current read", async (outcome, order) => {
    const h = harness({ connections: [required] });
    const older = h.loadAccounts();
    expect(h.state()).toEqual({ loading: true, connectionIds: [] });
    expect(card(h)).toContain("Checking connection…");
    await h.reconnectLinkedIn(required.id, "linkedin");
    expect(h.events).toEqual([]);
    h.selectKey("id:next");
    expect(h.state()).toEqual({ loading: true, connectionIds: [] });
    const current = h.loadAccounts();
    const fresh = { ...required, id: "next-key-row" };
    const finishOlder = () => outcome === "success" ? h.reads[0].respond([required]) : h.reads[0].fail();
    if (order === "before") {
      finishOlder();
      await older;
      expect(h.state()).toEqual({ loading: true, connectionIds: [] });
      expect(card(h)).toContain("Checking connection…");
    }
    h.reads[1].respond([fresh]);
    await current;
    expect(h.state()).toEqual({ loading: false, connectionIds: [fresh.id] });
    expect(card(h)).toContain("Reconnect required");
    if (order === "after") {
      finishOlder();
      await older;
      expect(h.state()).toEqual({ loading: false, connectionIds: [fresh.id] });
    }
    await h.reconnectLinkedIn(required.id, "linkedin");
    expect(h.events).toEqual([]);
    await click(h, card(h));
    expect(h.events).toContainEqual(["claim", fresh.id, "id:next"]);
  });

  it("releases inventory loading after failure or no selected key without retaining reconnectable rows", async () => {
    const h = harness({ connections: [required] });
    const failed = h.loadAccounts();
    h.reads[0].fail();
    await failed;
    expect(h.state()).toEqual({ loading: false, connectionIds: [] });
    await h.reconnectLinkedIn(required.id, "linkedin");
    expect(h.events).toEqual([]);
    h.selectKey("");
    await h.loadAccounts();
    expect(h.state()).toEqual({ loading: false, connectionIds: [] });
    expect(card(h)).toContain("Choose a key above");
    expect(h.reads).toHaveLength(1);
  });
});

describe("Pinterest selected-row reconnect controls", () => {
  const pinterest: Connection = {
    id: "pinterest-existing", platform: "pinterest", displayName: "Pinterest account existing",
  };

  it("offers a reconnect action while the existing Pinterest row remains connected", async () => {
    const h = harness({ connections: [pinterest] });
    h.render();
    h.health();
    expect(card(h, "Pinterest")).toContain("✓ Connected · Pinterest account existing");
    expect(card(h, "Pinterest")).toContain('class="platform-status ok"');
    expect(card(h, "Pinterest")).not.toContain("Reconnect required");
    expect(card(h, "Pinterest")).not.toContain("Reconnect soon");
    expect(card(h, "Pinterest")).not.toContain("disabled");
    expect(h.elements.get("destination-health-icons")?.innerHTML).toContain("Pinterest connected");
    await click(h, card(h, "Pinterest"));
    expect(h.events).toEqual([
      ["popup", "oauth_pinterest"], ["lock", "id:selected"],
      ["oauth", "pinterest", "/dashboard", true, "id:selected"],
      ["replace", pinterest.id],
    ]);
  });

  it("renders an exact reconnect control on every Pinterest account row and safely encodes its id", async () => {
    const second = { ...pinterest, id: 'second " & / Pinterest row' };
    const h = harness({ connections: [] });
    const loading = h.loadAccounts();
    h.reads[0].respond([pinterest, second, healthy]);
    await loading;
    const accounts = h.elements.get("accounts-list")?.innerHTML || "";
    expect(accounts.match(/reconnectPinterest\(/g)).toHaveLength(2);
    expect(h.pinterestReconnectButton(healthy)).toBe("");
    await click(h, h.pinterestReconnectButton(second));
    expect(h.events).toContainEqual(["replace", second.id]);
    expect(h.events.some(([event]) => event === "claim")).toBe(false);
  });

  it.each([
    { activeKey: "" }, { loading: true }, { oauth: "id:selected" }, { switching: true }, { creating: true },
  ])("blocks card and account reconnect while the selected key is unavailable: %j", async (guard) => {
    const h = harness({ connections: [pinterest], ...guard });
    h.render();
    expect(card(h, "Pinterest")).toContain("disabled");
    expect(card(h, "Pinterest")).not.toContain("onclick=");
    expect(h.pinterestReconnectButton(pinterest)).toContain("disabled");
    expect(h.pinterestReconnectButton(pinterest)).not.toContain("onclick=");
    await h.reconnectPinterest(pinterest.id);
    expect(h.events).toEqual([]);
  });

  it("rejects an absent or non-Pinterest row before opening the popup", async () => {
    const h = harness({ connections: [pinterest, healthy] });
    await h.reconnectPinterest("another-key-row");
    await h.reconnectPinterest(healthy.id);
    expect(h.events).toEqual([]);
    expect(h.toasts).toHaveLength(2);
  });

  it("does not lock the key or start OAuth when the popup is blocked", async () => {
    const h = harness({ connections: [pinterest], popupBlocked: true });
    await h.reconnectPinterest(pinterest.id);
    expect(h.events).toEqual([["popup", "oauth_pinterest"]]);
    expect(h.toasts).toEqual(["Allow popups to connect this channel"]);
  });

  it.each(["before", "after"])("rejects a stale selected-key row when its inventory arrives %s the latest read", async (order) => {
    const h = harness({ connections: [pinterest] });
    const older = h.loadAccounts();
    await h.reconnectPinterest(pinterest.id);
    expect(h.events).toEqual([]);
    h.selectKey("id:next");
    const current = h.loadAccounts();
    const fresh = { ...pinterest, id: "next-key-pinterest" };
    if (order === "before") {
      h.reads[0].respond([pinterest]);
      await older;
      expect(h.state()).toEqual({ loading: true, connectionIds: [] });
    }
    h.reads[1].respond([fresh]);
    await current;
    if (order === "after") {
      h.reads[0].respond([pinterest]);
      await older;
    }
    expect(h.state()).toEqual({ loading: false, connectionIds: [fresh.id] });
    await h.reconnectPinterest(pinterest.id);
    expect(h.events).toEqual([]);
    await click(h, card(h, "Pinterest"));
    expect(h.events).toContainEqual(["replace", fresh.id]);
    expect(h.events).toContainEqual(["oauth", "pinterest", "/dashboard", true, "id:next"]);
  });

  it("retains the new-connection path when Pinterest has no connection", async () => {
    const h = harness({ connections: [] });
    h.render();
    expect(card(h, "Pinterest")).toContain("Not connected");
    await click(h, card(h, "Pinterest"));
    expect(h.events).toEqual([["connect", "pinterest"]]);
  });
});

describe("Facebook publishing reconnect controls", () => {
  const meta: Connection = { id: "facebook-existing", platform: "meta", displayName: "Existing Pages" };

  it("shows a saved Facebook connection as connected and keeps Manage Pages live without requiring disconnect", async () => {
    const h = harness({ connections: [meta] });
    h.render();
    const markup = card(h, "Facebook Pages");
    expect(markup).toContain("✓ Connected · Existing Pages");
    expect(markup).toContain('class="platform-status ok"');
    expect(markup).toContain(">Manage Pages</button>");
    expect(markup).not.toContain("Connection saved");
    expect(markup).not.toContain("disabled");
    await click(h, markup);
    expect(h.events).toEqual([
      ["popup", "oauth_meta"], ["lock", "id:selected"],
      ["oauth", "meta", "/dashboard", true, "id:selected"],
      ["replace", "facebook-existing"],
    ]);
  });

  it("renders selected-key Meta account actions and safely encodes row IDs", async () => {
    const second = { ...meta, id: 'second " & / Meta row' };
    const h = harness({ connections: [] });
    const loading = h.loadAccounts();
    h.reads[0].respond([meta, second, healthy]);
    await loading;
    expect(h.elements.get("accounts-list")?.innerHTML.match(/reconnectMeta\(/g)).toHaveLength(2);
    expect(h.metaReconnectButton(healthy)).toBe("");
    await click(h, h.metaReconnectButton(second));
    expect(h.events).toContainEqual(["oauth", "meta", "/dashboard", true, "id:selected"]);
    expect(h.events).toContainEqual(["replace", second.id]);
    expect(h.events.some(([event]) => event === "claim")).toBe(false);
  });

  it.each([
    { activeKey: "" }, { loading: true }, { oauth: "id:selected" }, { switching: true }, { creating: true },
  ])("blocks reconnect while selected-key ownership is unsettled: %j", async (guard) => {
    const h = harness({ connections: [meta], ...guard });
    h.render();
    expect(card(h, "Facebook Pages")).toContain("disabled");
    expect(h.metaReconnectButton(meta)).toContain("disabled");
    await h.reconnectMeta(meta.id);
    expect(h.events).toEqual([]);
  });

  it("rejects stale-key and other-provider rows before opening OAuth", async () => {
    const h = harness({ connections: [meta, healthy] });
    await h.reconnectMeta("another-key-row");
    await h.reconnectMeta(healthy.id);
    h.selectKey("id:next");
    await h.reconnectMeta(meta.id);
    expect(h.events).toEqual([]);
  });

  it("preserves the normal Connect path when no Facebook connection exists", async () => {
    const h = harness({ connections: [] });
    h.render();
    await click(h, card(h, "Facebook Pages"));
    expect(h.events).toEqual([["connect", "meta"]]);
  });
});

type OAuthResult = { type: string; ok: boolean; provider: string; connectionId?: string; oauthAttemptId?: string; metaAttemptId?: string; message?: string };

function pinterestOAuthHarness(connectionId = "pinterest-existing", deferClaims = false, platform = "pinterest") {
  const source = [
    between("function pinterestReconnectButton", "function safeExternalUrl"),
    between("async function openOAuthPopup", "function enableInstagramComments"),
    between("function unlockPublishingKeyAfterOAuth", "function oauthResultId"),
    between("function oauthResultId", "function publishOAuthResult"),
    between("function consumeStoredOAuthResult", 'window.addEventListener("message"'),
  ].join("\n");
  return new Function("connectionId", "deferClaims", "platform", `
    const API = "";
    let activeKey = "id:selected";
    const accountInventoryLoading = false;
    const publishingKeySwitchPending = false;
    const publishingKeyCreationPending = null;
    const dashboardConnections = [{ id: connectionId, platform }];
    let pendingOAuthKey = "";
    let pendingOAuthPopup = null;
    let pendingOAuthSuccessSection = "accounts";
    let pendingPinterestReconnect = null;
    let pendingLinkedInReview = null;
    let pendingMetaOAuth = null;
    let pendingConnectChain = null;
    let availableOwnedConnections = [];
    let publishingConnectionMovePending = false;
    let lastOAuthResultId = "";
    const events = [];
    const requests = [];
    const claims = [];
    const storage = new Map();
    const localStorage = { getItem(key) { return storage.get(key); }, removeItem(key) { storage.delete(key); } };
    function createPopup() { return { location: { href: "" }, close() { events.push(["close"]); } }; }
    let popup = createPopup();
    const window = { open() { events.push(["popup"]); popup = createPopup(); return popup; } };
    function renderPublishingKeyControl() {}
    function renderPlatformGrid() {}
    function keyAuthHeaders() { return { "x-api-key": activeKey }; }
    function dashboardReturnToPath() { return platform === "meta" ? "/dashboard" : "/dashboard?review=pinterest"; }
    function dashboardFetch(url, init) {
      events.push(["start", url, init.headers["x-api-key"]]);
      return new Promise((resolve) => requests.push({
        respond(ok = true, oauthAttemptId = "a".repeat(32)) { resolve({ ok, json: async () => ok
          ? { authorizationUrl: "https://www.pinterest.com/oauth/", ...(platform === "meta" ? { metaAttemptId: oauthAttemptId } : { oauthAttemptId }) }
          : { error: { message: "Selected key does not own this connection" } } }); },
      }));
    }
    function toast(message) { events.push(["toast", message]); }
    function messageFrom(error, fallback) { return error?.message || fallback; }
    function providerLabel(platform) { return platform; }
    function selectSection(section) { events.push(["section", section]); }
    function loadAccounts() { events.push(["accounts"]); }
    function loadStats() { events.push(["stats"]); }
    function invalidateQuickPublishTargets(id) { events.push(["invalidateTargets", id]); }
    async function claimOAuthConnection(id, key) {
      events.push(["claim", id, key]);
      if (deferClaims) await new Promise((resolve, reject) => claims.push({
        finish(ok = true) { if (ok) resolve(); else reject(new Error("Claim rejected")); },
      }));
    }
    ${source}
    return {
      events, requests, claims, reconnectPinterest, reconnectMeta, handleOAuthResult, cancelPendingOAuth,
      get popup() { return popup; },
      startGeneric(platform = "linkedin") { return openOAuthPopup(platform, "/dashboard"); },
      consumeStored(result) { storage.set("spa_oauth_result", JSON.stringify({ ...result, receivedAt: Date.now() })); consumeStoredOAuthResult(); },
      selectKey(value) { activeKey = value; },
      state() { return { pendingOAuthKey, pendingOAuthPopup }; },
      attempt() { return pendingMetaOAuth?.id || pendingPinterestReconnect?.oauthAttemptId; },
    };
  `)(connectionId, deferClaims, platform) as {
    events: string[][];
    requests: Array<{ respond: (ok?: boolean, oauthAttemptId?: unknown) => void }>;
    claims: Array<{ finish: (ok?: boolean) => void }>;
    popup: { location: { href: string } };
    reconnectPinterest: (id: string) => Promise<void>;
    reconnectMeta: (id: string) => Promise<void>;
    startGeneric: (platform?: string) => Promise<void>;
    handleOAuthResult: (result: OAuthResult, source?: string) => Promise<void>;
    consumeStored: (result: OAuthResult) => void;
    cancelPendingOAuth: () => void;
    selectKey: (key: string) => void;
    state: () => { pendingOAuthKey: string; pendingOAuthPopup: unknown };
    attempt: () => string | undefined;
  };
}

describe("Facebook reconnect OAuth transport", () => {
  it.each(["message", "storage"])("ignores canceled %s callbacks after a key switch with no newer flow", async (delivery) => {
    const h = pinterestOAuthHarness("facebook-existing", false, "meta");
    const start = h.reconnectMeta("facebook-existing");
    h.requests[0].respond();
    await start;
    h.cancelPendingOAuth();
    h.selectKey("id:another-key");
    const eventCount = h.events.length;
    for (const metaAttemptId of ["a".repeat(32), undefined]) {
      const result = { type: "social-publisher:oauth-result", ok: true, provider: "meta", connectionId: "facebook-existing", metaAttemptId };
      if (delivery === "message") await h.handleOAuthResult(result);
      else { h.consumeStored(result); await Promise.resolve(); }
    }
    expect(h.events).toHaveLength(eventCount);
    expect(h.events.some(([type]) => type === "claim")).toBe(false);
  });

  it("refreshes a standalone Meta redirect without moving the server-owned connection to the active key", async () => {
    const h = pinterestOAuthHarness("facebook-existing", false, "meta");
    h.selectKey("id:another-key");
    await h.handleOAuthResult({ type: "social-publisher:oauth-result", ok: true, provider: "meta", connectionId: "facebook-existing", metaAttemptId: "a".repeat(32) }, "redirect");
    expect(h.events.some(([type]) => type === "claim")).toBe(false);
    expect(h.events).toContainEqual(["accounts"]);
    expect(between("function handleOAuthReturnInWindow", "function esc")).toContain('handleOAuthResult(result, "redirect")');
  });

  it.each([true, false])("ignores a canceled start response (ok=%s) after a new Facebook flow starts", async (ok) => {
    const h = pinterestOAuthHarness("facebook-existing", false, "meta");
    const older = h.reconnectMeta("facebook-existing");
    h.cancelPendingOAuth();
    const current = h.reconnectMeta("facebook-existing");
    h.requests[1].respond(true, "b".repeat(32));
    await current;
    const eventCount = h.events.length;
    h.requests[0].respond(ok, "a".repeat(32));
    await older;
    expect(h.state().pendingOAuthKey).toBe("id:selected");
    expect(h.attempt()).toBe("b".repeat(32));
    expect(h.events).toHaveLength(eventCount);
  });

  it.each(["message", "storage"])("rejects stale and uncorrelated %s callbacks before any key claim", async (delivery) => {
    const h = pinterestOAuthHarness("facebook-existing", false, "meta");
    const start = h.reconnectMeta("facebook-existing");
    const deliver = async (result: OAuthResult) => {
      if (delivery === "message") await h.handleOAuthResult(result);
      else { h.consumeStored(result); await Promise.resolve(); }
    };
    const old = { type: "social-publisher:oauth-result", ok: true, provider: "meta", connectionId: "facebook-existing", metaAttemptId: "a".repeat(32) };
    await deliver(old);
    h.requests[0].respond(true, "b".repeat(32));
    await start;
    const eventCount = h.events.length;
    for (const result of [old, { ...old, ok: false }, { ...old, metaAttemptId: undefined }, { ...old, provider: "linkedin", metaAttemptId: "b".repeat(32) }]) await deliver(result);
    expect(h.events).toHaveLength(eventCount);
    expect(h.state().pendingOAuthKey).toBe("id:selected");
    await deliver({ ...old, metaAttemptId: "b".repeat(32) });
    expect(h.events).toContainEqual(["claim", "facebook-existing", "id:selected"]);
    expect(h.state().pendingOAuthKey).toBe("");
  });

  it("ignores old Facebook results while another provider owns the current flow", async () => {
    const h = pinterestOAuthHarness();
    const start = h.startGeneric("linkedin");
    const eventCount = h.events.length;
    await h.handleOAuthResult({ type: "social-publisher:oauth-result", ok: false, provider: "meta", metaAttemptId: "a".repeat(32), message: "Old grant failed" });
    expect(h.events).toHaveLength(eventCount);
    expect(h.state().pendingOAuthKey).toBe("id:selected");
    h.requests[0].respond();
    await start;
  });

  it("starts publishing-only OAuth once under the locked key without deleting or rehoming a connection", async () => {
    const h = pinterestOAuthHarness("facebook-existing", false, "meta");
    const start = h.reconnectMeta("facebook-existing");
    await h.reconnectMeta("facebook-existing");
    expect(h.requests).toHaveLength(1);
    const event = h.events.find(([type]) => type === "start")!;
    const url = new URL(event[1], "https://socialfanout.com");
    expect(url.pathname).toBe("/v1/connections/meta/start");
    expect(Object.fromEntries(url.searchParams)).toEqual({ returnTo: "/dashboard?oauthPopup=1", useCase: "publishing", replaceConnectionId: "facebook-existing" });
    expect(event[2]).toBe("id:selected");
    expect(h.state().pendingOAuthKey).toBe("id:selected");
    expect(h.claims).toHaveLength(0);
    h.requests[0].respond(false);
    await start;
    expect(h.state().pendingOAuthKey).toBe("");
    expect(h.events).toContainEqual(["close"]);
    expect(h.events).toContainEqual(["toast", "Selected key does not own this connection"]);
  });

  it("does not start or lock when the browser blocks the popup", async () => {
    const h = harness({ connections: [{ id: "facebook-existing", platform: "meta" }], popupBlocked: true });
    await h.reconnectMeta("facebook-existing");
    expect(h.events).toEqual([["popup", "oauth_meta"]]);
    expect(h.toasts).toEqual(["Allow popups to connect this channel"]);
  });
});

describe("Pinterest reconnect OAuth transport", () => {
  it("opens before awaiting, sends the exact replacement id and selected key, and pins completion to that key", async () => {
    const id = 'pinterest " & / = row';
    const h = pinterestOAuthHarness(id);
    const start = h.reconnectPinterest(id);
    expect(h.events[0]).toEqual(["popup"]);
    expect(h.events[1][0]).toBe("start");
    const url = new URL(h.events[1][1], "https://socialfanout.com");
    expect(url.pathname).toBe("/v1/connections/pinterest/start");
    expect(url.searchParams.get("replaceConnectionId")).toBe(id);
    expect(url.searchParams.get("returnTo")).toBe("/dashboard?review=pinterest&oauthPopup=1");
    expect(h.events[1][2]).toBe("id:selected");
    expect(h.state().pendingOAuthKey).toBe("id:selected");
    await h.reconnectPinterest(id);
    expect(h.requests).toHaveLength(1);
    h.selectKey("id:next");
    h.requests[0].respond();
    await start;
    expect(h.popup.location.href).toBe("https://www.pinterest.com/oauth/");
    await h.handleOAuthResult({ type: "social-publisher:oauth-result", ok: true, provider: "pinterest", connectionId: id, oauthAttemptId: "a".repeat(32) });
    expect(h.events).toContainEqual(["claim", id, "id:selected"]);
    expect(h.state().pendingOAuthKey).toBe("");
  });

  it("closes the popup and unlocks the key when the server rejects replacement ownership", async () => {
    const h = pinterestOAuthHarness();
    const start = h.reconnectPinterest("pinterest-existing");
    h.requests[0].respond(false);
    await start;
    expect(h.events).toContainEqual(["close"]);
    expect(h.events).toContainEqual(["toast", "Selected key does not own this connection"]);
    expect(h.popup.location.href).toBe("");
    expect(h.state()).toEqual({ pendingOAuthKey: "", pendingOAuthPopup: null });
    expect(h.events.some(([event]) => event === "claim")).toBe(false);
  });

  it("accepts a second same-row success while suppressing duplicate deliveries within each attempt", async () => {
    const h = pinterestOAuthHarness();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = { type: "social-publisher:oauth-result", ok: true, provider: "pinterest", connectionId: "pinterest-existing", oauthAttemptId: (attempt ? "b" : "a").repeat(32) };
      const start = h.reconnectPinterest(result.connectionId);
      h.requests[attempt].respond(true, result.oauthAttemptId);
      await start;
      expect(h.state().pendingOAuthKey).toBe("id:selected");
      await h.handleOAuthResult(result);
      await h.handleOAuthResult(result);
      expect(h.state()).toEqual({ pendingOAuthKey: "", pendingOAuthPopup: null });
      expect(h.events.filter(([event]) => event === "claim")).toHaveLength(attempt + 1);
      expect(h.events.filter(([event]) => event === "accounts")).toHaveLength(attempt + 1);
    }
  });

  it.each([undefined, null, "", "not-an-attempt", "A".repeat(32), "a".repeat(31)])("refuses a missing or malformed start attempt id: %j", async (attemptId) => {
    const h = pinterestOAuthHarness();
    const start = h.reconnectPinterest("pinterest-existing");
    // null also models the absent JSON property because both must fail closed.
    h.requests[0].respond(true, attemptId === undefined ? null : attemptId);
    await start;
    expect(h.state().pendingOAuthKey).toBe("");
    expect(h.attempt()).toBeUndefined();
    expect(h.popup.location.href).toBe("");
    expect(h.events).toContainEqual(["close"]);
  });

  it.each(["message", "storage"])("ignores delayed prior and uncorrelated %s results before and after a newer start binds its attempt", async (delivery) => {
    const h = pinterestOAuthHarness();
    const old = { type: "social-publisher:oauth-result", ok: true, provider: "pinterest", connectionId: "pinterest-existing", oauthAttemptId: "a".repeat(32) };
    const olderStart = h.reconnectPinterest(old.connectionId);
    h.requests[0].respond(true, old.oauthAttemptId);
    await olderStart;
    h.cancelPendingOAuth();
    expect(h.attempt()).toBeUndefined();
    const newStart = h.reconnectPinterest(old.connectionId);
    expect(h.attempt()).toBe("");
    const deliver = async (result: OAuthResult) => {
      if (delivery === "message") await h.handleOAuthResult(result);
      else { h.consumeStored(result); await Promise.resolve(); }
    };
    for (const stage of ["waiting", "bound"]) {
      if (stage === "bound") {
        h.requests[1].respond(true, "b".repeat(32));
        await newStart;
      }
      await deliver(old);
      await deliver({ ...old, ok: false, message: "Prior error" });
      await deliver({ ...old, oauthAttemptId: undefined });
      await deliver({ ...old, oauthAttemptId: "b".repeat(32), provider: "linkedin" });
      await deliver({ ...old, oauthAttemptId: "b".repeat(32), connectionId: "another-row" });
      expect(h.state().pendingOAuthKey).toBe("id:selected");
      expect(h.events.some(([event]) => event === "claim")).toBe(false);
      expect(h.events).not.toContainEqual(["toast", "Prior error"]);
    }
    await h.handleOAuthResult({ ...old, oauthAttemptId: "b".repeat(32) });
    expect(h.state().pendingOAuthKey).toBe("");
    expect(h.attempt()).toBeUndefined();
    expect(h.events.filter(([event]) => event === "claim")).toHaveLength(1);
  });

  it.each([true, false])("does not let an older start response (ok=%s) alter a newer reconnect", async (ok) => {
    const h = pinterestOAuthHarness();
    const older = h.reconnectPinterest("pinterest-existing");
    h.cancelPendingOAuth();
    const current = h.reconnectPinterest("pinterest-existing");
    h.requests[1].respond(true, "b".repeat(32));
    await current;
    const eventCount = h.events.length;
    h.requests[0].respond(ok, "a".repeat(32));
    await older;
    expect(h.attempt()).toBe("b".repeat(32));
    expect(h.state().pendingOAuthKey).toBe("id:selected");
    expect(h.events).toHaveLength(eventCount);
  });

  it.each([
    ["pinterest", true], ["pinterest", false], ["linkedin", true], ["linkedin", false],
  ])("does not let a prior %s ownership claim (ok=%s) unlock a newer Pinterest attempt", async (provider, ok) => {
    const h = pinterestOAuthHarness("pinterest-existing", true);
    if (provider === "pinterest") {
      const older = h.reconnectPinterest("pinterest-existing");
      h.requests[0].respond(true, "a".repeat(32));
      await older;
    }
    const priorResult = h.handleOAuthResult({
      type: "social-publisher:oauth-result", ok: true, provider: String(provider),
      connectionId: "pinterest-existing", ...(provider === "pinterest" ? { oauthAttemptId: "a".repeat(32) } : {}),
    });
    expect(h.claims).toHaveLength(1);
    h.cancelPendingOAuth();
    const current = h.reconnectPinterest("pinterest-existing");
    h.requests.at(-1)!.respond(true, "b".repeat(32));
    await current;
    const eventCount = h.events.length;
    h.claims[0].finish(Boolean(ok));
    await priorResult;
    expect(h.state().pendingOAuthKey).toBe("id:selected");
    expect(h.attempt()).toBe("b".repeat(32));
    expect(h.events).toHaveLength(eventCount);
  });

  it("accepts the active attempt's correlated error and leaves uncorrelated errors for explicit cancel", async () => {
    const h = pinterestOAuthHarness();
    const start = h.reconnectPinterest("pinterest-existing");
    h.requests[0].respond();
    await start;
    const error = { type: "social-publisher:oauth-result", ok: false, provider: "pinterest", message: "Access denied" };
    await h.handleOAuthResult(error);
    expect(h.state().pendingOAuthKey).toBe("id:selected");
    await h.handleOAuthResult({ ...error, oauthAttemptId: "a".repeat(32) });
    expect(h.state().pendingOAuthKey).toBe("");
    expect(h.attempt()).toBeUndefined();
    expect(h.events).toContainEqual(["toast", "Access denied"]);
  });

  it.each(["message", "storage"])("ignores old correlated Pinterest %s results during a newer ordinary OAuth flow", async (delivery) => {
    const h = pinterestOAuthHarness();
    const prior = h.reconnectPinterest("pinterest-existing");
    h.requests[0].respond();
    await prior;
    h.cancelPendingOAuth();
    const current = h.startGeneric();
    const currentPopup = h.state().pendingOAuthPopup;
    const old = { type: "social-publisher:oauth-result", ok: true, provider: "pinterest", connectionId: "pinterest-existing", oauthAttemptId: "a".repeat(32) };
    for (const stage of ["waiting", "started"]) {
      if (stage === "started") {
        h.requests[1].respond();
        await current;
      }
      for (const result of [old, { ...old, ok: false, message: "Prior reconnect failed" }]) {
        if (delivery === "message") await h.handleOAuthResult(result);
        else { h.consumeStored(result); await Promise.resolve(); }
      }
      expect(h.state()).toEqual({ pendingOAuthKey: "id:selected", pendingOAuthPopup: currentPopup });
      expect(h.attempt()).toBeUndefined();
      expect(h.events.some(([event]) => event === "claim")).toBe(false);
      expect(h.events).not.toContainEqual(["toast", "Prior reconnect failed"]);
    }
    await h.handleOAuthResult({ type: "social-publisher:oauth-result", ok: true, provider: "linkedin", connectionId: "linkedin-current" });
    expect(h.state().pendingOAuthKey).toBe("");
    expect(h.events).toContainEqual(["claim", "linkedin-current", "id:selected"]);
  });

  it.each([
    ["fallback", true], ["fallback", false], ["ordinary", true], ["ordinary", false],
  ])("does not let a delayed %s claim (ok=%s) unlock a newer ordinary popup", async (flow, ok) => {
    const h = pinterestOAuthHarness("pinterest-existing", true);
    if (flow === "ordinary") {
      const older = h.startGeneric("linkedin");
      h.requests[0].respond();
      await older;
    }
    const prior = h.handleOAuthResult({
      type: "social-publisher:oauth-result", ok: true,
      provider: flow === "fallback" ? "pinterest" : "linkedin", connectionId: "prior-row",
      ...(flow === "fallback" ? { oauthAttemptId: "a".repeat(32) } : {}),
    });
    expect(h.claims).toHaveLength(1);
    h.cancelPendingOAuth();
    const current = h.startGeneric("twitter");
    h.requests.at(-1)!.respond();
    await current;
    const currentState = h.state();
    const eventCount = h.events.length;
    h.claims[0].finish(Boolean(ok));
    await prior;
    expect(h.state()).toEqual(currentState);
    expect(h.state().pendingOAuthKey).toBe("id:selected");
    expect(h.events).toHaveLength(eventCount);
  });

  it("still accepts a correlated standalone reconnect fallback with no pending popup", async () => {
    const h = pinterestOAuthHarness();
    await h.handleOAuthResult({
      type: "social-publisher:oauth-result", ok: true, provider: "pinterest",
      connectionId: "pinterest-existing", oauthAttemptId: "a".repeat(32),
    });
    expect(h.events).toContainEqual(["claim", "pinterest-existing", "id:selected"]);
    expect(h.events).toContainEqual(["accounts"]);
    expect(h.state()).toEqual({ pendingOAuthKey: "", pendingOAuthPopup: null });
  });

  it("carries the correlated fallback query into the result and removes it from the dashboard URL", () => {
    expect(between("function handleOAuthReturnInWindow", "function esc")).toContain('oauthAttemptId: params.get("oauthAttemptId") || undefined');
    expect(between("function cleanOAuthParams", "async function claimOAuthConnection")).toContain('"oauthAttemptId"');
    expect(between("function lockPublishingKeyForOAuth", "function cancelPendingOAuth")).not.toContain('lastOAuthResultId = ""');
  });
});
