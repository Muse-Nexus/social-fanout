import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const html = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");

function between(start: string, end: string): string {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`Missing dashboard function: ${start}`);
  return html.slice(from, to);
}

type Key = { id: string; name: string; keyPrefix?: string };
type HarnessOptions = {
  keys?: Key[];
  limit?: number | null;
  ready?: boolean;
  activeKey?: string;
  switching?: boolean;
  creating?: boolean;
  oauth?: boolean;
  confirmations?: boolean[];
  onConfirm?: (index: number) => void;
};
type PendingRequest = {
  url: string;
  method: string;
  body?: string;
  headers: Record<string, string>;
  respond: (status: number, body: unknown) => void;
  fail: () => void;
};
type Harness = {
  elements: Map<string, { textContent: string; disabled: boolean }>;
  revokeButtons: Array<{ disabled: boolean }>;
  requests: PendingRequest[];
  confirmations: string[];
  toasts: string[];
  events: string[];
  storage: Map<string, string>;
  renderKeyCapacity: () => void;
  createAndActivateOwnedKey: (name: string, surface: string) => Promise<unknown>;
  revokeKey: (id: string) => Promise<void>;
  changeSession: () => void;
  changeRevision: () => void;
  changeCredential: () => void;
  state: () => { activeKey: string; autoKeyAttempted: boolean; locked: boolean };
};

const selected: Key = { id: "selected", name: "Selected integration" };
const other: Key = { id: "other", name: "Other integration" };
const createButtonIds = ["publishing-new-key-toggle", "publishing-key-create", "key-settings-create"];
const capacityIds = ["publishing-key-capacity", "key-settings-capacity"];

function harness(options: HarnessOptions = {}): Harness {
  const source = [
    between("function keyCreationLimitReached", "function renderPublishingKeyControl"),
    between("function keyAuthHeaders", "function normalizeActiveOwnedKey"),
    between("async function createAndActivateOwnedKey", "// Unify the signup funnel"),
    between("async function revokeKey", "function connectionLabel"),
  ].join("\n");
  // Only extracted UI functions execute. Every browser, network, storage, and
  // refresh dependency below is a keyless fixture; no live fetch is available.
  return new Function("options", "defaultKeys", `
    const dashboardIdentityHeld = false;
    const dashboardIdentityCurrent = () => !dashboardIdentityHeld;
    const API = "";
    let dashboardKeys = options.keys ?? defaultKeys;
    let dashboardKeyLimit = options.limit === undefined ? 5 : options.limit;
    let dashboardKeyInventoryReady = options.ready ?? true;
    let activeKey = options.activeKey ?? "id:selected";
    let publishingKeySwitchPending = Boolean(options.switching);
    let publishingKeyCreationPending = options.creating ? Promise.resolve(false) : null;
    let pendingOAuthKey = options.oauth ? "id:selected" : "";
    let selectedKeyRevision = 0;
    let autoKeyAttempted = false;
    const dashboardConnections = [];
    const window = {};
    const storage = new Map([["spa_sb_token", "synthetic-owner-session"], ["spa_key", activeKey]]);
    const localStorage = {
      getItem(key) { return storage.get(key) ?? null; },
      setItem(key, value) { storage.set(key, value); },
      removeItem(key) { storage.delete(key); },
    };
    const elements = new Map();
    const revokeButtons = [{ disabled: false }, { disabled: false }];
    const document = {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, { textContent: "", disabled: false });
        return elements.get(id);
      },
      querySelectorAll(selector) {
        if (selector !== ".key-revoke-button") throw new Error("Unexpected selector");
        return revokeButtons;
      },
    };
    const requests = [];
    const confirmations = [];
    const toasts = [];
    const events = [];
    function confirm(message) {
      const index = confirmations.length;
      confirmations.push(message);
      options.onConfirm?.(index);
      return options.confirmations?.[index] ?? false;
    }
    function dashboardFetch(url, init) {
      return new Promise((resolve, reject) => requests.push({
        url, ...init,
        respond(status, body) {
          resolve({ status, ok: status >= 200 && status < 300, json: async () => body });
        },
        fail() { reject(new Error("Synthetic network failure")); },
      }));
    }
    function toast(message) { toasts.push(message); }
    function messageFrom(value, fallback) { return value?.message || value?.error || fallback; }
    function renderPublishingKeyControl() { renderKeyCapacity(); }
    function renderPlatformGrid() {}
    function resetSelectedKeyUiState() { events.push("reset"); selectedKeyRevision += 1; }
    function showOneTimeKey() { events.push("reveal"); }
    async function loadKeys() { events.push("keys"); }
    async function loadStats() { events.push("stats"); }
    async function loadProviders() { events.push("providers"); }
    async function loadAccounts() { events.push("accounts"); }
    async function loadPosts() { events.push("posts"); }
    async function autoSelectKeyIfNeeded(options) {
      if (!options.force) throw new Error("Expected explicit reselection");
      events.push("reselect");
    }
    ${source}
    return {
      elements, revokeButtons, requests, confirmations, toasts, events, storage,
      renderKeyCapacity, createAndActivateOwnedKey, revokeKey,
      changeSession() { storage.set("spa_sb_token", "different-synthetic-session"); },
      changeRevision() { selectedKeyRevision += 1; },
      changeCredential() { activeKey = "id:changed"; storage.set("spa_key", activeKey); },
      state() { return { activeKey, autoKeyAttempted, locked: publishingKeySwitchPending }; },
    };
  `)(options, [selected, other]) as Harness;
}

function expectCreationDisabled(h: Harness, disabled: boolean): void {
  for (const id of createButtonIds) expect(h.elements.get(id)?.disabled).toBe(disabled);
}

function expectSelectionPreserved(h: Harness, expectedKey = "id:selected"): void {
  expect(h.state()).toEqual({ activeKey: expectedKey, autoKeyAttempted: false, locked: false });
  expect(h.storage.get("spa_key")).toBe(expectedKey);
  expect(h.events).not.toContain("reset");
  expect(h.events).not.toContain("reselect");
  expect(h.toasts).not.toContain("Key revoked");
}

const protectedResponse = { error: "revoke_requires_confirmation", message: "Billing remains active." };
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const identityChanges = ["changeSession", "changeRevision", "changeCredential"] as const;
const expectedKeyAfter = (change: typeof identityChanges[number]) => change === "changeCredential" ? "id:changed" : "id:selected";

describe("dashboard key capacity", () => {
  it("uses the owner-provided cap on both surfaces and blocks creation when full", () => {
    const h = harness({ limit: 2 });
    h.renderKeyCapacity();
    for (const id of capacityIds) {
      expect(h.elements.get(id)?.textContent).toContain("2 of 2 key slots used.");
      expect(h.elements.get(id)?.textContent).toContain("review a key's access");
    }
    expectCreationDisabled(h, true);
    expect(h.revokeButtons.every((button) => !button.disabled)).toBe(true);
  });

  it("allows creation below the cap", () => {
    const h = harness();
    h.renderKeyCapacity();
    expect(h.elements.get(capacityIds[0])?.textContent).toContain("2 of 5 key slots used.");
    expectCreationDisabled(h, false);
  });

  it("uses count-only fallback when the server provides no cap", () => {
    const keys = Array.from({ length: 6 }, (_, index) => ({ id: String(index), name: "Fixture" }));
    const h = harness({ keys, limit: null });
    h.renderKeyCapacity();
    for (const id of capacityIds) expect(h.elements.get(id)?.textContent).toBe("6 active keys. New keys start without connections.");
    expectCreationDisabled(h, false);
  });

  it("shows unavailable capacity and disables creation while inventory loads", () => {
    const h = harness({ ready: false });
    h.renderKeyCapacity();
    for (const id of capacityIds) expect(h.elements.get(id)?.textContent).toContain("until your keys finish loading");
    expectCreationDisabled(h, true);
  });

  it.each([{ switching: true }, { creating: true }, { oauth: true }])(
    "disables creation and revocation during a mutation lock: %j", (lock) => {
      const h = harness(lock);
      h.renderKeyCapacity();
      expectCreationDisabled(h, true);
      expect(h.revokeButtons.every((button) => button.disabled)).toBe(true);
    },
  );
});

describe("dashboard key creation guards", () => {
  it.each([{ limit: 2 }, { ready: false }])("refuses POST for full/loading inventory: %j", async (options) => {
    const h = harness(options);
    expect(await h.createAndActivateOwnedKey("Smoke fixture", "setup")).toBe(false);
    expect(h.requests).toEqual([]);
    expect(h.toasts).toHaveLength(1);
    expectSelectionPreserved(h);
  });

  it("refreshes inventory on a server-side capacity race without changing the selection", async () => {
    const h = harness();
    const creating = h.createAndActivateOwnedKey("Smoke fixture", "setup");
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]).toMatchObject({ url: "/dashboard/api/api-keys", method: "POST" });
    h.requests[0].respond(429, { error: "key_limit_exceeded", message: "All slots are in use." });
    expect(await creating).toBe(false);
    expect(h.events).toEqual(["keys"]);
    expectSelectionPreserved(h);
    expectCreationDisabled(h, false);
  });
});

describe("dashboard key revocation", () => {
  it("rejects unknown targets before prompting or making a request", async () => {
    const h = harness();
    await h.revokeKey("not-owned");
    expect(h.confirmations).toEqual([]);
    expect(h.requests).toEqual([]);
    expectSelectionPreserved(h);
  });

  it("does nothing when the initial exact-target warning is canceled", async () => {
    const h = harness({ confirmations: [false] });
    await h.revokeKey(selected.id);
    expect(h.confirmations[0]).toContain("Selected integration (selected)");
    expect(h.confirmations[0]).toContain("does not cancel billing or scheduled posts");
    expect(h.requests).toEqual([]);
    expectSelectionPreserved(h);
  });

  it.each(identityChanges)("aborts before the first DELETE after %s during initial confirmation", async (change) => {
    let h: Harness;
    h = harness({ confirmations: [true], onConfirm(index) { if (index === 0) h[change](); } });
    await h.revokeKey(selected.id);
    expect(h.confirmations).toHaveLength(1);
    expect(h.requests).toEqual([]);
    expectSelectionPreserved(h, expectedKeyAfter(change));
  });

  it("does not override a protected-key response when confirmation is canceled", async () => {
    const h = harness({ confirmations: [true, false] });
    const revoking = h.revokeKey(selected.id);
    h.requests[0].respond(409, protectedResponse);
    await revoking;
    expect(h.confirmations).toHaveLength(2);
    expect(h.confirmations[1]).toContain("Billing and scheduled posts will continue.");
    expect(h.confirmations[1]).not.toContain(protectedResponse.message);
    expect(h.requests).toHaveLength(1);
    expectSelectionPreserved(h);
  });

  it.each([
    [{ isActiveBilling: true }, "active billing-linked or internal plan"],
    [{ isOnlyKey: true }, "only active API key"],
    [{}, "This key is protected."],
  ])("uses protected flags for the warning instead of the raw API message: %j", async (flags, expected) => {
    const h = harness({ confirmations: [true, false] });
    const revoking = h.revokeKey(selected.id);
    h.requests[0].respond(409, { ...protectedResponse, ...(flags as object), message: "Untrusted technical payload" });
    await revoking;
    expect(h.confirmations[1]).toContain(expected as string);
    expect(h.confirmations[1]).not.toContain("Untrusted technical payload");
    expect(h.requests).toHaveLength(1);
    expectSelectionPreserved(h);
  });

  it("retries only the exact encoded protected target after the second confirmation", async () => {
    const target = { id: "key/with ?&=suffix", name: "Dedicated fixture" };
    const h = harness({ keys: [selected, target], confirmations: [true, true] });
    const revoking = h.revokeKey(target.id);
    h.requests[0].respond(409, protectedResponse);
    await settle();
    const path = "/dashboard/api/api-keys/" + encodeURIComponent(target.id);
    expect(h.requests.map(({ url, method }) => ({ url, method }))).toEqual([
      { url: path, method: "DELETE" }, { url: path + "?confirm=true", method: "DELETE" },
    ]);
    expect(h.confirmations[1]).toContain("Dedicated fixture (" + target.id + ")");
    h.requests[1].respond(200, { deleted: true });
    await revoking;
    expect(h.state()).toEqual({ activeKey: "id:selected", autoKeyAttempted: true, locked: false });
    expect(h.storage.get("spa_key")).toBe("id:selected");
    expect(h.events.filter((event) => event === "reset")).toHaveLength(1);
    expect(h.events).not.toContain("reselect");
  });

  it("does not add confirmation overrides for an unrelated 409", async () => {
    const h = harness({ confirmations: [true, true] });
    const revoking = h.revokeKey(selected.id);
    h.requests[0].respond(409, { error: "different_conflict" });
    await revoking;
    expect(h.confirmations).toHaveLength(1);
    expect(h.requests).toHaveLength(1);
    expectSelectionPreserved(h);
  });

  it.each([
    [500, { deleted: true }], [200, { deleted: false }], [200, {}],
  ])("does not clear selection for unsuccessful deletion: %j %j", async (status, body) => {
    const h = harness({ confirmations: [true] });
    const revoking = h.revokeKey(selected.id);
    h.requests[0].respond(status as number, body);
    await revoking;
    expectSelectionPreserved(h);
  });

  it("does not clear selection after a request failure", async () => {
    const h = harness({ confirmations: [true] });
    const revoking = h.revokeKey(selected.id);
    h.requests[0].fail();
    await revoking;
    expectSelectionPreserved(h);
  });

  it.each(identityChanges)("aborts protected retry after %s while awaiting the first result", async (change) => {
    const h = harness({ confirmations: [true, true] });
    const revoking = h.revokeKey(selected.id);
    h[change]();
    h.requests[0].respond(409, protectedResponse);
    await revoking;
    expect(h.confirmations).toHaveLength(1);
    expect(h.requests).toHaveLength(1);
    expectSelectionPreserved(h, expectedKeyAfter(change));
  });

  it.each(identityChanges)("rechecks %s after protected confirmation before retrying", async (change) => {
    let h: Harness;
    h = harness({ confirmations: [true, true], onConfirm(index) { if (index === 1) h[change](); } });
    const revoking = h.revokeKey(selected.id);
    h.requests[0].respond(409, protectedResponse);
    await revoking;
    expect(h.confirmations).toHaveLength(2);
    expect(h.requests).toHaveLength(1);
    expectSelectionPreserved(h, expectedKeyAfter(change));
  });

  it.each(identityChanges)("does not apply a confirmed deletion result after %s", async (change) => {
    const h = harness({ confirmations: [true, true] });
    const revoking = h.revokeKey(selected.id);
    h.requests[0].respond(409, protectedResponse);
    await settle();
    expect(h.requests).toHaveLength(2);
    h[change]();
    h.requests[1].respond(200, { deleted: true });
    await revoking;
    expectSelectionPreserved(h, expectedKeyAfter(change));
  });

  it("resets only the selected key after confirmed success and prevents automatic replacement", async () => {
    const h = harness({ confirmations: [true] });
    const revoking = h.revokeKey(selected.id);
    h.requests[0].respond(200, { deleted: true });
    await revoking;
    expect(h.state()).toEqual({ activeKey: "", autoKeyAttempted: true, locked: false });
    expect(h.storage.has("spa_key")).toBe(false);
    expect(h.events.filter((event) => event === "reset")).toHaveLength(1);
    expect(h.events).toContain("reselect");
    expect(h.events).toEqual(["reset", "keys", "reselect", "keys", "stats", "providers", "accounts", "posts"]);
    expect(h.requests.every((request) => request.method === "DELETE")).toBe(true);
    expect(h.toasts).toContain("Key revoked");
  });

  it.each([{ switching: true }, { creating: true }, { oauth: true }])("does not request revocation during an existing lock: %j", async (lock) => {
    const h = harness({ ...lock, confirmations: [true] });
    await h.revokeKey(selected.id);
    expect(h.confirmations).toEqual([]);
    expect(h.requests).toEqual([]);
  });

  it("blocks a duplicate revocation while the first request is pending", async () => {
    const h = harness({ confirmations: [true, true] });
    const first = h.revokeKey(selected.id);
    await h.revokeKey(other.id);
    expect(h.requests).toHaveLength(1);
    expect(h.confirmations).toHaveLength(1);
    expect(h.state().locked).toBe(true);
    h.requests[0].respond(500, { error: "fixture_failure" });
    await first;
    expectSelectionPreserved(h);
  });
});
