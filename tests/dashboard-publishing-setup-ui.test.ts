import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dashboardHtml = readFileSync(
  new URL("../src/dashboard/ui.html", import.meta.url),
  "utf8",
);

function sourceBetween(start: string, end: string): string {
  const startIndex = dashboardHtml.indexOf(start);
  const endIndex = dashboardHtml.indexOf(end, startIndex + start.length);
  expect(startIndex).toBeGreaterThanOrEqual(0);
  expect(endIndex).toBeGreaterThan(startIndex);
  return dashboardHtml.slice(startIndex, endIndex);
}

type ActivationHarnessOptions = {
  keys: Array<{ id: string; name?: string; selectionReady: boolean }>;
  summaryKeyId: string | null;
  listedKeys?: Array<{ id: string; name?: string; selectionReady: boolean }>;
  signedIn?: boolean;
};

function createActivationHarness(options: ActivationHarnessOptions) {
  const useExistingKeySource = sourceBetween(
    "async function useExistingKey",
    "function focusLegacyKeyActivation",
  );
  const focusLegacyKeyActivationSource = sourceBetween(
    "function focusLegacyKeyActivation",
    "// Select one of your keys",
  );
  const build = new Function(
    "options",
    `
      let pendingOAuthKey = false;
      let publishingKeyCreationPending = null;
      let publishingKeySwitchPending = false;
      let pendingLegacyActivationId = "";
      let activeKey = "id:current";
      let dashboardKeys = options.keys;
      const input = { value: "", focused: false, focus() { this.focused = true; } };
      const storage = new Map();
      if (options.signedIn !== false) storage.set("spa_sb_token", "session-token");
      const setCalls = [];
      const removeCalls = [];
      const localStorage = {
        getItem(key) { return storage.get(key) || null; },
        setItem(key, value) { setCalls.push([key, value]); storage.set(key, value); },
        removeItem(key) { removeCalls.push(key); storage.delete(key); },
      };
      const document = {
        getElementById(id) { return id === "existing-key" ? input : null; },
      };
      const toasts = [];
      const fetchCalls = [];
      const loadCalls = [];
      const API = "";
      function toast(message, type) { toasts.push([message, type]); }
      function messageFrom(_error, fallback) { return fallback; }
      function selectSection(section) { loadCalls.push("section:" + section); }
      function resetSelectedKeyUiState() { loadCalls.push("reset"); }
      function renderPublishingKeyControl() { loadCalls.push("render"); }
      async function loadStats() { loadCalls.push("stats"); }
      async function loadKeys() { loadCalls.push("keys"); }
      async function loadProviders() { loadCalls.push("providers"); }
      async function loadAccounts() { loadCalls.push("accounts"); }
      async function loadPosts() { loadCalls.push("posts"); }
      async function dashboardFetch(url) {
        fetchCalls.push(url);
        if (url.endsWith("/summary")) {
          return {
            ok: true,
            status: 200,
            async json() { return { billing: { keyId: options.summaryKeyId } }; },
          };
        }
        return {
          ok: true,
          status: 200,
          async json() { return { keys: options.listedKeys || options.keys }; },
        };
      }
      ${useExistingKeySource}
      ${focusLegacyKeyActivationSource}
      return {
        useExistingKey,
        focusLegacyKeyActivation,
        cancelLegacyKeyActivation,
        input,
        toasts,
        setCalls,
        removeCalls,
        fetchCalls,
        loadCalls,
        state() { return { activeKey, pendingLegacyActivationId, dashboardKeys }; },
      };
    `,
  );
  return build(options) as {
    useExistingKey: () => Promise<void>;
    focusLegacyKeyActivation: (id: string) => void;
    cancelLegacyKeyActivation: () => void;
    input: { value: string; focused: boolean };
    toasts: Array<[string, string | undefined]>;
    setCalls: Array<[string, string]>;
    removeCalls: string[];
    fetchCalls: string[];
    loadCalls: string[];
    state: () => {
      activeKey: string;
      pendingLegacyActivationId: string;
    };
  };
}

describe("dashboard publishing setup", () => {
  it("resumes the section behind Help without refreshing away a reply draft", () => {
    const sections = ["overview", "accounts", "keys", "posts", "inbox", "help"];
    function node(section: string) {
      const classes = new Set(section === "overview" ? ["active"] : []);
      const attributes = new Map<string, string>();
      return {
        dataset: { section },
        classList: {
          add: (name: string) => classes.add(name),
          remove: (name: string) => classes.delete(name),
          contains: (name: string) => classes.has(name),
        },
        setAttribute: (name: string, value: string) => attributes.set(name, value),
        removeAttribute: (name: string) => attributes.delete(name),
        attributes,
      };
    }
    const nav = sections.map(node);
    const panels = sections.map(node);
    const document = {
      querySelector(selector: string) {
        if (selector === ".nav-item.active") return nav.find((item) => item.classList.contains("active"));
        return nav.find((item) => selector === '.nav-item[data-section="' + item.dataset.section + '"]');
      },
      getElementById: (id: string) => panels.find((item) => id === "section-" + item.dataset.section),
      querySelectorAll: (selector: string) => selector === ".nav-item" ? nav : panels,
    };
    const reply = { value: "" };
    const loads: string[] = [];
    const load = (name: string) => () => { loads.push(name); reply.value = ""; };
    const lanes: string[] = [];
    const selectSection = new Function(
      "document", "focusInboxLane", "loadKeys", "loadOAuthGrants", "loadAccounts", "loadPosts",
      "loadFacebookComments", "loadFacebookMessages", "loadInstagramComments", "loadTikTokComments", "loadInstagramMessages",
      sourceBetween("let activeInboxLane", "function focusInboxLane") +
        sourceBetween("function selectSection(section)", "async function checkHealth()") + "; return selectSection;",
    )(document, (lane: string) => lanes.push(lane),
      ...["keys", "grants", "accounts", "posts", "facebook-comments", "facebook-messages", "instagram-comments", "tiktok-comments", "instagram-messages"].map(load)) as (section: string) => void;

    selectSection("help");
    expect(loads).toEqual([]);
    expect(nav.find((item) => item.dataset.section === "help")?.attributes.get("aria-current")).toBe("page");
    selectSection("inbox"); // First visit still loads every existing lane.
    expect(loads).toHaveLength(5);
    reply.value = "Unsent customer reply";
    selectSection("help");
    selectSection("help");
    selectSection("messages");
    expect(loads).toHaveLength(5);
    expect(reply.value).toBe("Unsent customer reply");
    expect(lanes.at(-1)).toBe("messages");
    expect(panels.find((item) => item.dataset.section === "inbox")?.classList.contains("active")).toBe(true);

    selectSection("help");
    selectSection("posts"); // A different section keeps its normal loader.
    expect(loads.at(-1)).toBe("posts");
  });

  it("combines selected-key context and destination connection states", () => {
    expect(dashboardHtml).toContain("Publishing setup");
    expect(dashboardHtml).toContain('id="publishing-key-select"');
    expect(dashboardHtml).toContain('id="publishing-new-key-toggle"');
    expect(dashboardHtml).toContain('id="publishing-key-form"');
    expect(dashboardHtml).toContain("Create and select");
    expect(dashboardHtml).toContain("Every card shows whether this key is connected");
    expect(dashboardHtml).toContain('state.textContent = "Selected"');
    expect(dashboardHtml).toContain('?scope=selected');
    expect(dashboardHtml).toContain("Pasted key · selected");
    expect(dashboardHtml).toContain("syncPublishingKeyOptions");
    expect(dashboardHtml).toContain("Needs activation");
    expect(dashboardHtml).toContain('id="publishing-key-activation-help"');
    expect(dashboardHtml).toContain("disabled: key.selectionReady === false");
    expect(dashboardHtml).toContain("function focusLegacyKeyActivation");
    expect(dashboardHtml).toContain(
      "if (key.selectionReady === false)",
    );
    expect(dashboardHtml).toContain("pendingLegacyActivationId");
    expect(dashboardHtml).toContain("focusLegacyKeyActivation(\\'");
    expect(dashboardHtml).toContain('id="legacy-activation-target"');
    expect(dashboardHtml).toContain("function cancelLegacyKeyActivation");
    expect(dashboardHtml).toContain(
      "(key) => key.id === storedId && key.selectionReady !== false",
    );
    expect(dashboardHtml.includes("sb && !activeKey && !autoKeyAttempted &&")).toBe(true);
    expect(dashboardHtml.includes("dashboardKeyInventoryReady && !publishingKeyCreationPending")).toBe(true);
    const gridSource = sourceBetween(
      "function renderPlatformGrid",
      "async function connectPlatform",
    );
    expect(gridSource).toContain('"Choose key"');
    expect(gridSource).toContain('"Connected"');
    expect(gridSource).toContain('"Connect"');
    expect(gridSource).toContain("publishingKeyCreationPending");
  });

  it("binds legacy activation to the exact selected key", async () => {
    const harness = createActivationHarness({
      keys: [
        { id: "legacy-a", name: "Legacy A", selectionReady: false },
        { id: "legacy-b", name: "Legacy B", selectionReady: false },
      ],
      summaryKeyId: "legacy-b",
    });

    harness.focusLegacyKeyActivation("legacy-a");
    harness.input.value = "spk_secret_for_b";
    await harness.useExistingKey();

    expect(harness.state()).toMatchObject({
      activeKey: "id:current",
      pendingLegacyActivationId: "legacy-a",
    });
    expect(harness.input.value).toBe("");
    expect(harness.fetchCalls).toEqual(["/dashboard/api/summary"]);
    expect(harness.setCalls).toEqual([]);
    expect(harness.toasts.at(-1)?.[0]).toContain("different key");
  });

  it("does not claim activation when the fingerprint backfill did not persist", async () => {
    const harness = createActivationHarness({
      keys: [{ id: "legacy-a", name: "Legacy A", selectionReady: false }],
      summaryKeyId: "legacy-a",
      listedKeys: [
        { id: "legacy-a", name: "Legacy A", selectionReady: false },
      ],
    });

    harness.focusLegacyKeyActivation("legacy-a");
    harness.input.value = "spk_secret_for_a";
    await harness.useExistingKey();

    expect(harness.state()).toMatchObject({
      activeKey: "id:current",
      pendingLegacyActivationId: "legacy-a",
    });
    expect(harness.input.value).toBe("");
    expect(harness.setCalls).toEqual([]);
    expect(harness.toasts.at(-1)?.[0]).toContain("could not be saved");
  });

  it("persists only the keyed reference after the exact legacy row becomes ready", async () => {
    const harness = createActivationHarness({
      keys: [{ id: "legacy-a", name: "Legacy A", selectionReady: false }],
      summaryKeyId: "legacy-a",
      listedKeys: [
        { id: "legacy-a", name: "Legacy A", selectionReady: true },
      ],
    });

    harness.focusLegacyKeyActivation("legacy-a");
    harness.input.value = "spk_secret_for_a";
    await harness.useExistingKey();

    expect(harness.state()).toMatchObject({
      activeKey: "id:legacy-a",
      pendingLegacyActivationId: "",
    });
    expect(harness.input.value).toBe("");
    expect(harness.setCalls).toEqual([["spa_key", "id:legacy-a"]]);
    expect(harness.setCalls.flat().join(" ")).not.toContain("spk_secret_for_a");
    expect(harness.loadCalls).toEqual(
      expect.arrayContaining(["reset", "stats", "keys", "providers", "accounts", "posts"]),
    );
  });

  it("keeps a valid unowned key in memory for the current tab only", async () => {
    const harness = createActivationHarness({
      keys: [],
      summaryKeyId: null,
      signedIn: false,
    });

    harness.input.value = "spk_session_only";
    await harness.useExistingKey();

    expect(harness.state().activeKey).toBe("spk_session_only");
    expect(harness.setCalls).toEqual([]);
    expect(harness.removeCalls).toContain("spa_key");
    expect(harness.input.value).toBe("");
  });

  it("falls back to tab-only use for a signed-in valid key outside the owner list", async () => {
    const harness = createActivationHarness({
      keys: [{ id: "owned", name: "Owned", selectionReady: true }],
      summaryKeyId: "other-id",
      listedKeys: [{ id: "owned", name: "Owned", selectionReady: true }],
    });

    harness.input.value = "spk_valid_external";
    await harness.useExistingKey();

    expect(harness.state()).toMatchObject({
      activeKey: "spk_valid_external",
      pendingLegacyActivationId: "",
    });
    expect(harness.setCalls).toEqual([]);
    expect(harness.removeCalls).toContain("spa_key");
    expect(harness.input.value).toBe("");
    expect(harness.toasts.at(-1)?.[0]).toContain("this tab");
  });

  it("lets the owner cancel a targeted activation without mutating a key", () => {
    const harness = createActivationHarness({
      keys: [{ id: "legacy-a", name: "Legacy A", selectionReady: false }],
      summaryKeyId: "legacy-a",
    });

    harness.focusLegacyKeyActivation("legacy-a");
    harness.input.value = "not-submitted";
    harness.cancelLegacyKeyActivation();

    expect(harness.state()).toMatchObject({
      activeKey: "id:current",
      pendingLegacyActivationId: "",
    });
    expect(harness.input.value).toBe("");
    expect(harness.fetchCalls).toEqual([]);
    expect(harness.setCalls).toEqual([]);
    expect(harness.toasts.at(-1)?.[0]).toContain("canceled");
  });

  it("never requests connection counts for legacy keys", async () => {
    const countSource = sourceBetween(
      "async function loadPublishingKeyConnectionCounts",
      "function resetSelectedKeyUiState",
    );
    const run = new Function(`
      let dashboardKeys = [
        { id: "legacy", selectionReady: false },
        { id: "ready", selectionReady: true },
      ];
      let publishingKeyConnectionCounts = new Map();
      let publishingKeyCountsRequest = 0;
      const localStorage = { getItem() { return "session-token"; } };
      const fetchCalls = [];
      function renderPublishingKeyControl() {}
      async function readDashboardJson(url, headers) {
        fetchCalls.push([url, headers["x-api-key"]]);
        return { response: { ok: true }, data: { connections: [] } };
      }
      const API = "";
      ${countSource}
      return loadPublishingKeyConnectionCounts().then(() => ({
        fetchCalls,
        counts: Array.from(publishingKeyConnectionCounts.entries()),
      }));
    `);

    const result = (await run()) as {
      fetchCalls: Array<[string, string]>;
      counts: Array<[string, number | undefined]>;
    };
    expect(result.fetchCalls).toEqual([
      ["/dashboard/api/connections?scope=selected", "id:ready"],
    ]);
    expect(result.counts).toEqual([
      ["legacy", undefined],
      ["ready", 0],
    ]);
  });

  it("persists owner key references while revealing new plaintext only once", () => {
    const createSource = sourceBetween(
      "async function createAndActivateOwnedKey",
      "async function ensureFirstKey",
    );
    expect(createSource).toContain('activeKey = "id:" + data.id');
    expect(createSource).toContain('localStorage.setItem("spa_key", activeKey)');
    expect(createSource).toContain("showOneTimeKey(data.key, surface, data.revealReady === true)");
    expect(createSource).not.toContain(
      'localStorage.setItem("spa_key", data.key)',
    );
    expect(createSource).not.toContain("activeKey = data.key");

    const dismissSource = sourceBetween(
      "function dismissOneTimeKey",
      "function togglePublishingKeyForm",
    );
    expect(dismissSource).toContain('elements.value.value = ""');
    expect(dashboardHtml).toContain('aria-controls="publishing-key-form"');
    expect(dashboardHtml).toContain('aria-expanded="false"');
    expect(dashboardHtml).toContain('id="publishingKeyValue"\n                type="text"\n                readonly');
    expect(dashboardHtml).toContain("value.select()");

    const firstKeySource = sourceBetween(
      "async function ensureFirstKey",
      "async function loadKeys",
    );
    expect(firstKeySource).toContain('selectSection("accounts")');
    expect(firstKeySource).toContain('getElementById("publishing-key-copy")');
  });

  it("pins OAuth completion to the key that started it and offers explicit cancel", () => {
    expect(dashboardHtml).toContain('id="publishing-oauth-cancel"');
    const lockSource = sourceBetween(
      "function lockPublishingKeyForOAuth",
      "function oauthResultId",
    );
    expect(lockSource).toContain("pendingOAuthKey = activeKey");
    expect(lockSource).toContain("pendingOAuthPopup = popup || null");
    expect(lockSource).toContain("function cancelPendingOAuth");
    expect(lockSource).toContain("pendingOAuthPopup.close()");
    expect(dashboardHtml).toContain(
      "Finish or cancel the open connection before creating a key",
    );
    expect(dashboardHtml).toContain(
      "Wait for the current key or connection change to finish",
    );

    const resultSource = sourceBetween(
      "async function handleOAuthResult",
      'window.addEventListener("message"',
    );
    expect(resultSource).toContain(
      "const connectionKey = pendingOAuthKey || activeKey",
    );
    expect(resultSource).toContain(
      "await claimOAuthConnection(result.connectionId, connectionKey)",
    );
    // A pre-navigation closed blank window is cancelable; a provider-isolated
    // handle must never be polled or interpreted as completion after navigation.
    const startSource = sourceBetween("async function openOAuthPopup", "function oauthPopupReturnTo");
    expect((dashboardHtml.match(/\bpopup\.closed\b/g) || []).length).toBe(1);
    expect(startSource.indexOf("popup.closed")).toBeGreaterThanOrEqual(0);
    expect(startSource.indexOf("popup.closed")).toBeLessThan(startSource.indexOf("popup.location.href = data.authorizationUrl"));
    expect(startSource).not.toContain("setInterval");
    expect(resultSource).not.toContain(".closed");
    expect(lockSource).not.toContain(".closed");
    expect(dashboardHtml).toContain("publishingKeyCreationPending");
    expect(dashboardHtml).toContain("publishingKeySwitchPending");
  });
});
