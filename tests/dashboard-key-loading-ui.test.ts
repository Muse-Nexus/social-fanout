import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const html = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");

function sourceBetween(start: string, end: string): string {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`Missing dashboard source: ${start}`);
  return html.slice(from, to);
}

type PendingRead = {
  path: string;
  key: string;
  session: string;
  cache?: string;
  settled: boolean;
  respond: (data: unknown, status?: number) => void;
  fail: () => void;
};

function createHarness() {
  const source = [
    sourceBetween("function clearPostEngagement", 'document.addEventListener("visibilitychange"'),
    sourceBetween("function readDashboardJson", "(function resetDashboardForDemo"),
    sourceBetween("function keyAuthHeaders", "function oneTimeKeyElements"),
    sourceBetween("async function loadStats", "const ACTIVATION_TEXT_PLATFORMS"),
    sourceBetween("async function loadKeys", "function keyMeta"),
    sourceBetween("async function useKeyById", "async function revokeKey"),
    sourceBetween("async function loadAccounts", "function platformIcon"),
    sourceBetween("async function loadPosts", "function renderPostReviewFeed"),
    sourceBetween("async function loadProviders", "function readinessNudgeHtml"),
    sourceBetween("function renderPostMetrics", "async function loadFacebookEngagementAccess"),
  ].join("\n");
  const run = new Function(`
    let quickPublishDestinations = [];
    function renderQuickPublishDestinations() {}
    async function loadAvailableOwnedConnections() {}
    const dashboardIdentityHeld = false;
    const dashboardIdentityCurrent = () => !dashboardIdentityHeld;
    const API = "";
    let activeKey = "id:a";
    ${sourceBetween("let dashboardConnections = []", "const DASHBOARD_SESSION_COOKIE")}
    let configuredProviderIds = new Set();
    let providerReadinessById = {};
    let readinessNudges = {};
    let pendingReadinessSnapshot = {};
    let autoKeyAttempted = false;
    let ensureFirstKeyCalls = 0;
    const keys = [
      { id: "a", name: "Key A", selectionReady: true },
      { id: "b", name: "Key B", selectionReady: true },
      { id: "legacy", name: "Legacy", selectionReady: false },
    ];
    dashboardKeys = keys;
    const storage = new Map([["spa_sb_token", "session-one"], ["spa_key", activeKey]]);
    const localStorage = {
      getItem(key) { return storage.get(key) || null; },
      setItem(key, value) { storage.set(key, value); },
      removeItem(key) { storage.delete(key); },
    };
    const elements = new Map();
    const metricSlots = [];
    const document = {
      createElement() { return {}; },
      querySelectorAll(selector) { return selector === "[data-post-metrics]" ? metricSlots : []; },
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, {
          innerHTML: "", textContent: "", focused: false,
          options: [], style: {}, attributes: {},
          setAttribute(key, value) { this.attributes[key] = String(value); },
          getAttribute(key) { return this.attributes[key] ?? null; },
          replaceChildren(...options) { this.options = options; this.innerHTML = ""; this.textContent = ""; },
          focus() { this.focused = true; document.activeElement = this; },
        });
        return elements.get(id);
      },
    };
    document.activeElement = document.getElementById("publishing-key-select");
    const toasts = [];
    const reads = [];
    const rendered = { feed: [], feedRenders: 0, billing: null, forecast: null, health: null };
    function dashboardFetch(path, init) {
      return new Promise((resolve, reject) => {
        const read = {
          path, key: init.headers["x-api-key"] || "", session: init.headers.Authorization || "",
          cache: init.cache, settled: false,
          respond(data, status = 200) {
            read.settled = true;
            resolve({ ok: status >= 200 && status < 300, status, json: async () => data });
          },
          fail() { read.settled = true; reject(new Error("Network unavailable")); },
        };
        reads.push(read);
      });
    }
    function toast(message, type) { toasts.push([message, type]); }
    function messageFrom(error, fallback) { return error?.message || fallback; }
    function esc(value) { return String(value); }
    function keyMeta() { return "metadata"; }
    function renderPlatformGrid() {}
    function updatePublishConnectionOptions(connections) { dashboardConnections = connections; }
    function updateActivationWizard() {}
    function planLabel(value) { return value; }
    function usageLabel() { return "usage"; }
    function platformUsageShortLabel() { return "platforms"; }
    function renderBillingSummary(value) { rendered.billing = value; }
    function renderDestinationHealth(connections, posts) { rendered.health = { connections, posts }; }
    function renderPlanForecast(posts, billing) { rendered.forecast = { posts, billing }; }
    function clearPostPreviewWaits() {}
    function renderPostReviewFeed() {
      rendered.feed = postReviewState.posts.map(post => post.jobId);
      rendered.feedRenders += 1;
    }
    function renderUpcomingRail() {}
    function renderPostFlightDeck() {}
    function providerLabel(value) { return value; }
    function platformIcon() { return ""; }
    function profileAvatar() { return ""; }
    function profileDetails() { return ""; }
    function linkedinTokenLifecycleHtml() { return ""; }
    function connectionGrantNoticeHtml() { return ""; }
    function linkedinReconnectButton() { return ""; }
    function pinterestReconnectButton() { return ""; }
    function readReadinessSnapshot() { return {}; }
    function computeReadinessNudges() { return {}; }
    function snapshotFromReadiness(value) { return value; }
    function writeReadinessSnapshot() {}
    async function autoSelectKeyIfNeeded() { return false; }
    async function ensureFirstKey() { ensureFirstKeyCalls += 1; return false; }
    ${source}
    return {
      reads, keys, toasts, rendered, elements, storage, metricSlots,
      useKeyById, loadPosts, loadStats, loadKeys, loadAccounts, loadProviders, readDashboardJson,
      retrySetup() { return retrySetup(); },
      setHistoryScope(value) { document.getElementById("posts-history-scope").value = value; },
      setPostSearch(value) { document.getElementById("posts-search").value = value; },
      setOAuth(value) { pendingOAuthKey = value; },
      setSession(value) { localStorage.setItem("spa_sb_token", value); },
      select(value) { activeKey = value; resetSelectedKeyUiState(); },
      state() { return {
        activeKey, pending: publishingKeySwitchPending, revision: selectedKeyRevision,
        dashboardKeys, dashboardConnections, currentBilling, configuredProviderIds,
        postReviewState, activationPublishedCount, activationKeyCount,
        dashboardKeyLimit, dashboardKeyInventoryReady, ensureFirstKeyCalls,
      }; },
    };
  `);
  return run() as {
    reads: PendingRead[];
    keys: Array<{ id: string; name: string; selectionReady: boolean }>;
    toasts: Array<[string, string?]>;
    rendered: { feed: string[]; feedRenders: number; billing: unknown; forecast: unknown; health: unknown };
    metricSlots: Array<{ dataset: { postMetrics: string }; innerHTML: string }>;
    elements: Map<string, { innerHTML: string; textContent: string | number; focused: boolean; value?: string; disabled?: boolean; checked?: boolean; hidden?: boolean; focus?: () => void; attributes?: Record<string, string> }>;
    storage: Map<string, string>;
    useKeyById: (id: string) => Promise<boolean>;
    loadPosts: () => Promise<void>;
    loadStats: () => Promise<void>;
    loadKeys: () => Promise<void>;
    retrySetup: () => Promise<void>;
    loadAccounts: () => Promise<void>;
    loadProviders: () => Promise<void>;
    readDashboardJson: (path: string) => Promise<unknown>;
    setHistoryScope: (value: string) => void;
    setPostSearch: (value: string) => void;
    setOAuth: (key: string) => void;
    setSession: (value: string) => void;
    select: (key: string) => void;
    state: () => {
      activeKey: string; pending: boolean; revision: number;
      dashboardKeys: Array<{ id: string; name: string }>;
      dashboardConnections: Array<{ id: string }>;
      currentBilling: { billing?: { plan: string; trialExpiresAt?: string } } | null;
      configuredProviderIds: Set<string>;
      postReviewState: { posts: Array<{ jobId: string }>; metricsByJobId: Map<string, unknown> };
      activationPublishedCount: number;
      activationKeyCount: number;
      dashboardKeyLimit: number | null;
      dashboardKeyInventoryReady: boolean;
      ensureFirstKeyCalls: number;
    };
  };
}

// Drain microtasks without real timers: every network response stays explicitly
// controlled, so these tests measure dependencies rather than wall-clock noise.
async function flush() {
  for (let index = 0; index < 30; index += 1) await Promise.resolve();
}

function pending(harness: ReturnType<typeof createHarness>, path: string, key?: string): PendingRead {
  const read = harness.reads.find((row) => !row.settled && row.path === path && (key === undefined || row.key === key));
  if (!read) throw new Error(`Missing pending read: ${path}, ${key}`);
  return read;
}

function respondCore(reads: PendingRead[], harness: ReturnType<typeof createHarness>, marker: string) {
  for (const read of reads.filter((row) => !row.settled)) {
    if (read.path.includes("/metrics")) continue;
    if (read.path.endsWith("/api-keys")) read.respond({ keys: harness.keys.map((key) => ({ ...key, name: marker + key.id })), keyLimit: 5 });
    else if (read.path.endsWith("/summary")) read.respond({ billing: { billing: { plan: marker } } });
    else if (read.path.includes("/connections")) read.respond({ connections: [{ id: marker, platform: "twitter" }] });
    else if (read.path.startsWith("/dashboard/api/posts?")) read.respond({ posts: [{ jobId: marker, status: "published" }] });
    else if (read.path.endsWith("/providers")) read.respond({ providers: [{ id: marker, configured: true }] });
  }
}

describe("dashboard selected-key loading", () => {
  it("keeps the history scope and search across key changes while rejecting old-key results", async () => {
    const h = createHarness();
    h.setHistoryScope("selected");
    h.setPostSearch("Original approved launch");
    const old = h.loadPosts();
    const oldRead = pending(h, "/dashboard/api/posts?limit=200&excludePrivateValidations=true&scope=selected", "id:a");
    h.select("id:b");
    const current = h.loadPosts();
    pending(h, "/dashboard/api/posts?limit=200&excludePrivateValidations=true&scope=selected", "id:b").respond({ posts: [{ jobId: "job_original_b", text: "Original approved launch" }] });
    await current;
    oldRead.respond({ posts: [{ jobId: "job_stale_a" }] });
    await old;
    expect(h.rendered.feed).toEqual(["job_original_b"]);
    expect(h.elements.get("posts-history-scope")?.value).toBe("selected");
    expect(h.elements.get("posts-search")?.value).toBe("Original approved launch");
    expect(h.elements.get("posts-history-selected")?.disabled).toBe(false);
  });

  it("replaces the combined latest 200 with selected-key receipts and rejects a late combined response", async () => {
    const h = createHarness();
    const all = h.loadPosts();
    const allRead = pending(h, "/dashboard/api/posts?limit=200&excludePrivateValidations=true", "id:a");
    h.setHistoryScope("selected");
    const selected = h.loadPosts();
    pending(h, "/dashboard/api/posts?limit=200&excludePrivateValidations=true&scope=selected", "id:a").respond({ posts: [
      { jobId: "job_newer" }, { jobId: "job_original", text: "Original approved launch", originalPageId: "page_original" },
    ] });
    await selected;
    allRead.respond({ posts: Array.from({ length: 50 }, (_, index) => ({ jobId: `job_other_${index}` })) });
    await all;
    expect(h.rendered.feed).toEqual(["job_newer", "job_original"]);
    expect(h.state().postReviewState.posts).toContainEqual(expect.objectContaining({ jobId: "job_original", originalPageId: "page_original" }));
  });

  it("disables selected scope for static keys and preserves the default history request", async () => {
    const h = createHarness();
    h.select("static-fixture-key");
    h.setHistoryScope("selected");
    const loading = h.loadPosts();
    expect(h.elements.get("posts-history-selected")?.disabled).toBe(true);
    expect(h.elements.get("posts-history-scope")?.value).toBe("all");
    expect(h.reads.some((read) => read.path.includes("scope=selected"))).toBe(false);
    pending(h, "/dashboard/api/posts?limit=200&excludePrivateValidations=true", "static-fixture-key").respond({ posts: [{ jobId: "job_static" }] });
    await loading;
    expect(h.rendered.feed).toEqual(["job_static"]);
  });

  it("shares the exact in-flight reads, reuses validation, and unlocks before metrics", async () => {
    const harness = createHarness();
    const switching = harness.useKeyById("b");
    expect(harness.state()).toMatchObject({ activeKey: "id:a", pending: true });
    expect(harness.reads).toHaveLength(1);
    const billing = { keyId: "b", billing: { plan: "builder", status: "active", source: "stripe" }, entitlements: { monthlyPublishAttempts: 3000 } };
    pending(harness, "/dashboard/api/summary", "id:b").respond({ billing });
    await flush();
    expect(harness.state()).toMatchObject({ activeKey: "id:b", pending: true });
    expect(harness.storage.get("spa_key")).toBe("id:b");
    expect(harness.reads).toHaveLength(6);

    pending(harness, "/dashboard/api/api-keys").respond({ keys: harness.keys, keyLimit: 5 });
    await flush();
    expect(harness.reads).toHaveLength(7); // two selectable keys; legacy has no count read
    for (const path of ["/dashboard/api/summary", "/dashboard/api/api-keys", "/dashboard/api/posts?limit=200&excludePrivateValidations=true"]) {
      expect(harness.reads.filter((row) => row.path === path)).toHaveLength(1);
    }
    expect(harness.reads.filter((row) => row.path.includes("/connections") && row.key === "id:b")).toHaveLength(1);
    respondCore(harness.reads, harness, "fresh-b");
    await expect(switching).resolves.toBe(true);
    expect(harness.state().pending).toBe(false);
    expect(harness.state().currentBilling).toEqual(billing);
    expect(harness.state().activationPublishedCount).toBe(1);
    expect(harness.rendered.feed).toEqual(["fresh-b"]);
    expect(harness.elements.get("publishing-key-select")?.focused).toBe(true);
    expect(pending(harness, "/v1/posts/metrics?limit=200").cache).toBe("no-store");

    const metric = { jobId: "fresh-b", metrics: { likes: 7 } };
    const slot = { dataset: { postMetrics: "fresh-b" }, innerHTML: "Awaiting" };
    harness.metricSlots.push(slot);
    pending(harness, "/v1/posts/metrics?limit=200").respond({ metrics: [metric] });
    await flush();
    expect(harness.state().postReviewState.metricsByJobId.get("fresh-b")).toEqual(metric);
    expect(slot.innerHTML).toContain("<strong>7</strong>");
    expect(harness.rendered.feedRenders).toBe(1);

    const refresh = harness.loadPosts();
    expect(harness.reads.filter((row) => row.path === "/dashboard/api/posts?limit=200&excludePrivateValidations=true")).toHaveLength(2);
    respondCore(harness.reads, harness, "refreshed-b");
    await refresh;
    pending(harness, "/v1/posts/metrics?limit=200").fail();
    await flush();
    expect(harness.rendered.feed).toEqual(["refreshed-b"]);
  });

  it("shares selected-key included-validation reads between stats and Posts", async () => {
    const h = createHarness();
    h.setHistoryScope("selected");
    // Initialize the checkbox through the same DOM used by the actual functions.
    h.elements.set("posts-include-validations", { checked: true, innerHTML: "", textContent: "", focused: false });
    const stats = h.loadStats();
    const posts = h.loadPosts();
    const path = "/dashboard/api/posts?limit=200&excludePrivateValidations=false&scope=selected";
    expect(h.reads.filter(row => row.path === path)).toHaveLength(1);
    expect(h.reads.filter(row => row.path.startsWith("/dashboard/api/posts"))).toHaveLength(1);
    respondCore(h.reads, h, "included-selected");
    await Promise.all([stats, posts]);
    expect(h.rendered.feed).toEqual(["included-selected"]);
  });

  it.each([409, 401, 503, "network"])("preserves the previous selection when validation fails: %s", async (failure) => {
    const harness = createHarness();
    const switching = harness.useKeyById("b");
    const validation = pending(harness, "/dashboard/api/summary");
    if (failure === "network") validation.fail();
    else validation.respond({ message: "Selection unavailable" }, failure as number);
    await expect(switching).resolves.toBe(false);
    expect(harness.state()).toMatchObject({ activeKey: "id:a", pending: false, revision: 0 });
    expect(harness.storage.get("spa_key")).toBe("id:a");
    expect(harness.reads).toHaveLength(1);
    expect(harness.toasts.at(-1)?.[1]).toBe("error");
    expect(harness.elements.get("publishing-key-select")?.focused).toBe(true);
  });

  it("retains the OAuth lock, legacy activation gate, and same-key no-op", async () => {
    const harness = createHarness();
    harness.setOAuth("id:a");
    await expect(harness.useKeyById("b")).resolves.toBe(false);
    harness.setOAuth("");
    await expect(harness.useKeyById("legacy")).resolves.toBe(false);
    await expect(harness.useKeyById("a")).resolves.toBe(true);
    expect(harness.reads).toEqual([]);
    expect(harness.state().activeKey).toBe("id:a");
  });

  it.each(["success", "failure"])("isolates late %s responses across A -> B -> A, including metrics", async (outcome) => {
    const harness = createHarness();
    const oldLoads = Promise.all([
      harness.loadKeys(), harness.loadStats(), harness.loadProviders(), harness.loadAccounts(), harness.loadPosts(),
    ]);
    const oldReads = [...harness.reads];
    for (const [id, marker] of [["b", "fresh-b"], ["a", "fresh-a"]]) {
      const validationIndex = harness.reads.length;
      const switching = harness.useKeyById(id);
      harness.reads[validationIndex].respond({ billing: { billing: { plan: marker } } });
      await flush();
      respondCore(harness.reads.filter((read) => !oldReads.includes(read)), harness, marker);
      await switching;
      await flush();
    }
    const freshMetric = { jobId: "fresh-a", metrics: { likes: 4 } };
    const newMetrics = harness.reads.filter((read) => !oldReads.includes(read) && read.path.includes("/metrics"));
    for (const read of newMetrics) read.respond({ metrics: [freshMetric] });
    await flush();
    const before = {
      state: harness.state(),
      keysHtml: harness.elements.get("keys-list")?.innerHTML,
      accountsHtml: harness.elements.get("accounts-list")?.innerHTML,
      rendered: { ...harness.rendered },
      toasts: [...harness.toasts],
    };
    if (outcome === "success") {
      respondCore(oldReads, harness, "stale-a");
      oldReads.find((read) => read.path.includes("/metrics"))!.respond({ metrics: [{ jobId: "stale-a" }] });
    } else {
      for (const read of oldReads) read.fail();
    }
    await oldLoads;
    await flush();
    expect(harness.state()).toEqual(before.state);
    expect(harness.state().currentBilling?.billing?.plan).toBe("fresh-a");
    expect(harness.state().dashboardConnections[0].id).toBe("fresh-a");
    expect([...harness.state().configuredProviderIds]).toEqual(["fresh-a"]);
    expect(harness.state().postReviewState.metricsByJobId.get("fresh-a")).toEqual(freshMetric);
    expect(harness.elements.get("keys-list")?.innerHTML).toBe(before.keysHtml);
    expect(harness.elements.get("accounts-list")?.innerHTML).toBe(before.accountsHtml);
    expect(harness.rendered).toEqual(before.rendered);
    expect(harness.toasts).toEqual(before.toasts);
  });

  it("does not share reads across sessions or selections and evicts failures", async () => {
    const harness = createHarness();
    const first = harness.readDashboardJson("/dashboard/api/posts?limit=200&excludePrivateValidations=true");
    const shared = harness.readDashboardJson("/dashboard/api/posts?limit=200&excludePrivateValidations=true");
    expect(first).toBe(shared);
    harness.setSession("session-two");
    const second = harness.readDashboardJson("/dashboard/api/posts?limit=200&excludePrivateValidations=true");
    expect(second).not.toBe(first);
    harness.select("id:b");
    const third = harness.readDashboardJson("/dashboard/api/posts?limit=200&excludePrivateValidations=true");
    expect(third).not.toBe(second);
    expect(harness.reads).toHaveLength(3);
    for (const read of harness.reads) read.respond({ posts: [] });
    await Promise.all([first, second, third]);
    const failed = harness.readDashboardJson("/dashboard/api/posts?limit=200&excludePrivateValidations=true");
    pending(harness, "/dashboard/api/posts?limit=200&excludePrivateValidations=true").fail();
    await expect(failed).rejects.toThrow("Network unavailable");
    const retry = harness.readDashboardJson("/dashboard/api/posts?limit=200&excludePrivateValidations=true");
    expect(harness.reads).toHaveLength(5);
    pending(harness, "/dashboard/api/posts?limit=200&excludePrivateValidations=true").respond({ posts: [] });
    await retry;
  });
});

async function loadKeyInventory(
  harness: ReturnType<typeof createHarness>,
  data: unknown,
) {
  const loading = harness.loadKeys();
  pending(harness, "/dashboard/api/api-keys").respond(data);
  await loading;
}

describe("publishing setup inventory recovery", () => {
  const path = "/dashboard/api/api-keys";
  const retryId = "publishing-key-retry";

  it("offers an accessible inline retry and keeps creation disabled until a fresh read succeeds", async () => {
    const h = createHarness();
    h.select("");
    const initial = h.loadKeys();
    pending(h, path).respond({}, 503);
    await initial;
    const button = h.elements.get(retryId);
    expect(button?.hidden).toBe(false);
    expect(html).toMatch(/<button[^>]+id="publishing-key-retry"[^>]+aria-describedby="publishing-key-capacity"[^>]+onclick="retrySetup\(\)"[^>]+hidden[^>]*>\s*Retry setup/);
    expect(html).toContain("#publishing-key-retry[hidden]");
    expect(h.elements.get("publishing-key-capacity")?.textContent).toContain("couldn’t load");
    expect(h.elements.get("publishing-key-summary")?.textContent).not.toContain("Create your first key");
    expect(h.elements.get("publishing-new-key-toggle")?.disabled).toBe(true);
    button?.focus?.();
    const retry = h.retrySetup();
    void h.retrySetup();
    expect(button?.attributes?.["aria-disabled"]).toBe("true");
    expect(h.reads).toHaveLength(2);
    expect(pending(h, path).cache).toBe("no-store");
    expect(h.state().ensureFirstKeyCalls).toBe(0);
    pending(h, path).fail();
    await retry;
    expect(button?.hidden).toBe(false);
    expect(button?.attributes?.["aria-disabled"]).toBe("false");
    expect(h.state().ensureFirstKeyCalls).toBe(0);

    const recovery = h.retrySetup();
    pending(h, path).respond({ keys: h.keys, keyLimit: 5 });
    await recovery;
    expect(button?.hidden).toBe(true);
    expect(h.elements.get("publishing-key-summary")?.focused).toBe(true);
    expect(h.elements.get("publishing-new-key-toggle")?.disabled).toBe(false);
    expect(h.state().ensureFirstKeyCalls).toBe(0);
  });

  it("requires valid capacity and preserves the one-attempt guard across later failures", async () => {
    const h = createHarness();
    h.select("");
    await loadKeyInventory(h, { keys: [] });
    expect(h.elements.get(retryId)?.hidden).toBe(false);
    expect(h.state().ensureFirstKeyCalls).toBe(0);
    for (const result of [{ keys: null, keyLimit: 5 }, { keys: [], keyLimit: 5 }]) {
      const retry = h.retrySetup();
      expect(h.state().ensureFirstKeyCalls).toBe(0);
      pending(h, path).respond(result);
      await retry;
    }
    expect(h.state().ensureFirstKeyCalls).toBe(1);
    await loadKeyInventory(h, {});
    const retry = h.retrySetup();
    pending(h, path).respond({ keys: [], keyLimit: 5 });
    await retry;
    expect(h.state().ensureFirstKeyCalls).toBe(1);
  });

  it("ignores a late empty retry after a newer inventory already found a key", async () => {
    const h = createHarness();
    h.select("");
    await loadKeyInventory(h, {});
    expect(h.elements.get(retryId)?.hidden).toBe(false);
    const retry = h.retrySetup();
    const stale = pending(h, path);
    const fresh = h.loadKeys();
    h.reads.at(-1)!.respond({ keys: h.keys, keyLimit: 5 });
    await fresh;
    stale.respond({ keys: [], keyLimit: 5 });
    await retry;
    expect(h.state().dashboardKeys).toEqual(h.keys);
    expect(h.state().ensureFirstKeyCalls).toBe(0);
    expect(h.elements.get(retryId)?.hidden).toBe(true);
  });
});

describe("dashboard key-capacity metadata ingestion", () => {
  it.each([5, null])("accepts authoritative keyLimit %s", async (keyLimit) => {
    const harness = createHarness();
    await loadKeyInventory(harness, { keys: harness.keys, keyLimit });

    expect(harness.state()).toMatchObject({
      activeKey: "id:a",
      dashboardKeys: harness.keys,
      dashboardKeyLimit: keyLimit,
      dashboardKeyInventoryReady: true,
      ensureFirstKeyCalls: 0,
    });
    expect(harness.elements.get("keys-list")?.innerHTML).toContain("Key A");
  });

  it.each([undefined, 0, -1, 1.5, "5", false, {}])(
    "keeps keys visible but clears creation readiness for invalid keyLimit %s",
    async (keyLimit) => {
      const harness = createHarness();
      await loadKeyInventory(harness, { keys: harness.keys, keyLimit: 5 });
      await loadKeyInventory(harness, {
        keys: harness.keys,
        ...(keyLimit === undefined ? {} : { keyLimit }),
      });

      expect(harness.state()).toMatchObject({
        activeKey: "id:a",
        dashboardKeys: harness.keys,
        dashboardKeyLimit: null,
        dashboardKeyInventoryReady: false,
        ensureFirstKeyCalls: 0,
      });
      expect(harness.elements.get("keys-list")?.innerHTML).toContain("Key A");
      expect(harness.elements.get("keys-list")?.innerHTML).toContain("Key B");
    },
  );

  it.each([undefined, null, {}, "unavailable"])(
    "clears a previously ready inventory when keys are malformed: %s",
    async (keys) => {
      const harness = createHarness();
      await loadKeyInventory(harness, { keys: harness.keys, keyLimit: 5 });
      await loadKeyInventory(harness, {
        keyLimit: 5,
        ...(keys === undefined ? {} : { keys }),
      });

      expect(harness.state()).toMatchObject({
        dashboardKeys: [],
        dashboardKeyLimit: null,
        dashboardKeyInventoryReady: false,
        ensureFirstKeyCalls: 0,
      });
      expect(harness.elements.get("keys-list")?.innerHTML).toContain("Failed to load");
    },
  );

  it("does not auto-create from an empty inventory until capacity is known", async () => {
    const harness = createHarness();
    harness.select("");
    await loadKeyInventory(harness, { keys: [] });

    expect(harness.state()).toMatchObject({
      dashboardKeys: [],
      dashboardKeyInventoryReady: false,
      ensureFirstKeyCalls: 0,
    });
    expect(harness.elements.get("keys-list")?.innerHTML).toContain("No keys yet");

    await loadKeyInventory(harness, { keys: [], keyLimit: 5 });
    expect(harness.state()).toMatchObject({
      dashboardKeyInventoryReady: true,
      ensureFirstKeyCalls: 1,
    });
  });
});

it("clears displayed LinkedIn member data through the actual selected-key reset", () => {
  const h = createHarness();
  h.select("id:a");
  const panel = h.elements.get("post-engagement-result")!;
  panel.textContent = "Private member comment";
  panel.innerHTML = "Private member comment";
  h.select("id:b");
  expect(panel.textContent).toBe("");
  expect(panel.innerHTML).toBe("");
});
