import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

const html = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");
function between(start: string, end: string): string {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`Missing dashboard source: ${start}`);
  return html.slice(from, to);
}

type Board = { id: string; name: string };
type TargetRead = {
  path: string;
  key: string;
  cache: string;
  respond: (targets: Board[]) => void;
  fail: () => void;
};

function harness() {
  const source = [
    between("function clearPostEngagement", 'document.addEventListener("visibilitychange"'),
    between("function resetSelectedKeyUiState", "function oneTimeKeyElements"),
    between("function activeOwnedKeyId", "function selectedDashboardKey"),
    between("function invalidateQuickPublishTargets", "function localDateTimeValue"),
    between("function updateQuickPublishButton", "const PLATFORM_COLORS"),
    between("function unlockPublishingKeyAfterOAuth", "function publishOAuthResult"),
    between("async function handleOAuthResult", 'window.addEventListener("message"'),
  ].join("\n");
  return new Function(`
    let quickPublishDestinations = [];
    let quickPublishBatchBusy = false;
    const API = "";
    let activeKey = "id:selected";
    ${between("let dashboardConnections = []", "const DASHBOARD_SESSION_COOKIE")}
    let pendingPinterestReconnect = null;
    let pendingLinkedInReview = null;
    let pendingMetaOAuth = null;
    let pendingConnectChain = null;
    let availableOwnedConnections = [];
    let publishingConnectionMovePending = false;
    let pendingOAuthSuccessSection = "accounts";
    let lastOAuthResultId = "";
    let selectedId = "row-a";
    const localStorage = { setItem() {} };
    const reads = [];
    const board = {
      value: "", disabled: false, _html: "",
      get innerHTML() { return this._html; },
      set innerHTML(value) { this._html = value; this.value = ""; },
    };
    const button = { disabled: false, textContent: "" };
    const elements = {
      "quick-publish-pinterest-board": board,
      "quick-publish-pinterest-board-wrap": { style: { display: "block" } },
      "quick-publish-submit": button,
    };
    const document = { getElementById(id) { return elements[id] || null; } };
    function selectedQuickPublishConnection() { return selectedId ? { id: selectedId, platform: "pinterest" } : undefined; }
    function quickPublishPlatform(connection) { return connection?.platform || ""; }
    function selectedQuickPublishPlatform(connection) { return quickPublishPlatform(connection); }
    function quickPublishScheduleValue() { return { ok: true }; }
    function updateQuickPublishTiming() { updateQuickPublishButton(); }
    function updatePublishConnectionOptions() { selectedId = ""; updateQuickPublishTarget(); }
    function renderPlatformGrid() {}
    function updateActivationWizard() {}
    function renderPublishingKeyControl() {}
    function keyAuthHeaders() { return { "x-api-key": activeKey }; }
    function esc(value) { return String(value); }
    function providerLabel(value) { return value; }
    function messageFrom(error, fallback) { return error?.message || fallback; }
    function toast() {}
    function selectSection() {}
    function loadAccounts() {}
    function loadStats() {}
    async function claimOAuthConnection() {}
    function dashboardFetch(path, init) {
      return new Promise((resolve, reject) => reads.push({
        path, key: init.headers["x-api-key"], cache: init.cache,
        respond(targets) { resolve({ ok: true, json: async () => ({ ok: true, targets }) }); },
        fail() { reject(new Error("Board lookup failed")); },
      }));
    }
    ${source}
    return {
      reads, board, button, invalidateQuickPublishTargets,
      load(id = selectedId) { return loadQuickPublishTargets({ id, platform: "pinterest" }); },
      nextUse() { updateQuickPublishTarget(); },
      select(id, boardId = "") { selectedId = id; board.value = boardId; },
      seed(id, targets, error) {
        publishingTargetsByConnection.set(id, targets);
        if (error) publishingTargetsErrors.set(id, error);
      },
      reconnect(id, ok = true, provider = "pinterest") {
        return handleOAuthResult({ type: "social-publisher:oauth-result", ok, provider, connectionId: id, oauthAttemptId: "a".repeat(32) });
      },
      switchKey(key) { activeKey = key; resetSelectedKeyUiState(); },
      useRawKey() {
        activeKey = "synthetic-prefix-token";
        dashboardKeys = [{ id: "selected", keyPrefix: "synthetic-prefix" }];
      },
      normalizeKey() { normalizeActiveOwnedKey(dashboardKeys); },
      state(id) { return {
        targets: publishingTargetsByConnection.get(id),
        error: publishingTargetsErrors.get(id),
        loading: publishingTargetsLoading.has(id),
        hasRequest: publishingTargetsRequests.has(id),
      }; },
    };
  `)() as {
    reads: TargetRead[];
    board: { value: string; innerHTML: string; disabled: boolean };
    button: { disabled: boolean; textContent: string };
    load: (id?: string) => Promise<void>;
    nextUse: () => void;
    select: (id: string, boardId?: string) => void;
    seed: (id: string, targets: Board[], error?: string) => void;
    reconnect: (id: string, ok?: boolean, provider?: string) => Promise<void>;
    switchKey: (key: string) => void;
    useRawKey: () => void;
    normalizeKey: () => void;
    invalidateQuickPublishTargets: (id: string) => void;
    state: (id: string) => { targets?: Board[]; error?: string; loading: boolean; hasRequest: boolean };
  };
}

const oldBoards = [{ id: "old-board", name: "Old Board" }];
const freshBoards = [
  { id: "fresh-one", name: "Fresh One" }, { id: "fresh-two", name: "Fresh Two" },
  { id: "fresh-three", name: "Fresh Three" }, { id: "fresh-four", name: "Fresh Four" },
];

describe("Pinterest target cache after same-row reconnect", () => {
  it("clears only the successful reconnect row, its error and selection, then fetches fresh Boards on next use", async () => {
    const h = harness();
    h.seed("row-a", oldBoards, "Prior lookup error");
    h.seed("row-b", [{ id: "other", name: "Other account Board" }]);
    h.select("row-a", "old-board");
    await h.reconnect("row-a");
    expect(h.state("row-a")).toEqual({ targets: undefined, error: undefined, loading: false, hasRequest: false });
    expect(h.state("row-b").targets).toHaveLength(1);
    expect(h.board.value).toBe("");
    expect(h.board.innerHTML).toBe("");
    expect(h.board.disabled).toBe(true);
    expect(h.button.disabled).toBe(true);
    expect(h.reads).toHaveLength(0);
    h.nextUse();
    expect(h.reads[0]).toMatchObject({ path: "/v1/connections/row-a/targets", key: "id:selected", cache: "no-store" });
    expect(h.board.innerHTML).toContain("Loading Boards");
    h.reads[0].respond(freshBoards);
    await vi.waitFor(() => expect(h.state("row-a").targets).toEqual(freshBoards));
    expect(h.board.innerHTML).toContain("Fresh Four");
    expect(h.board.innerHTML).not.toContain("Old Board");
    expect(h.board.value).toBe("");
    expect(h.button.disabled).toBe(true);
    await h.load();
    expect(h.reads).toHaveLength(1);
  });

  it("preserves a different selected row's Board and cached targets", async () => {
    const h = harness();
    h.seed("row-a", oldBoards);
    h.seed("row-b", freshBoards);
    h.select("row-b", "fresh-two");
    await h.reconnect("row-a");
    expect(h.state("row-a").targets).toBeUndefined();
    expect(h.state("row-b").targets).toEqual(freshBoards);
    expect(h.board.value).toBe("fresh-two");
    expect(h.reads).toHaveLength(0);
  });

  it.each([[false, "pinterest"], [true, "linkedin"]])("does not invalidate cached Boards for unrelated completion (ok=%s, provider=%s)", async (ok, provider) => {
    const h = harness();
    h.seed("row-a", oldBoards);
    h.select("row-a", "old-board");
    await h.reconnect("row-a", Boolean(ok), String(provider));
    expect(h.state("row-a").targets).toEqual(oldBoards);
    expect(h.board.value).toBe("old-board");
  });

  it.each([
    ["reconnect", "success", "before"], ["reconnect", "failure", "before"],
    ["reconnect", "success", "after"], ["reconnect", "failure", "after"],
    ["key switch", "success", "before"], ["key switch", "failure", "before"],
    ["key switch", "success", "after"], ["key switch", "failure", "after"],
  ])("ignores stale %s target %s arriving %s a newer request", async (boundary, outcome, order) => {
    const h = harness();
    const older = h.load("row-a");
    if (boundary === "reconnect") await h.reconnect("row-a");
    else h.switchKey("id:next");
    h.select("row-a");
    const current = h.load("row-a");
    const finishOlder = () => outcome === "success" ? h.reads[0].respond(oldBoards) : h.reads[0].fail();
    if (order === "before") {
      finishOlder();
      await older;
      expect(h.state("row-a")).toEqual({ targets: undefined, error: undefined, loading: true, hasRequest: true });
    }
    h.reads[1].respond(freshBoards);
    await current;
    if (order === "after") {
      const rendered = h.board.innerHTML;
      finishOlder();
      await older;
      expect(h.board.innerHTML).toBe(rendered);
    }
    expect(h.state("row-a")).toEqual({ targets: freshBoards, error: undefined, loading: false, hasRequest: false });
    expect(h.reads[1].key).toBe(boundary === "key switch" ? "id:next" : "id:selected");
    expect(h.board.innerHTML).toContain("Fresh Four");
    expect(h.board.value).toBe("");
  });

  it("drops an old key's response even if no replacement request is started", async () => {
    const h = harness();
    const old = h.load("row-a");
    h.switchKey("id:next");
    h.reads[0].respond(oldBoards);
    await old;
    expect(h.state("row-a")).toEqual({ targets: undefined, error: undefined, loading: false, hasRequest: false });
  });

  it.each(["success", "error"])("releases a raw-key request after normalization and starts a fresh selected-row lookup when the old request returns %s", async (outcome) => {
    const h = harness();
    h.useRawKey();
    const older = h.load("row-a");
    expect(h.reads[0].key).toBe("synthetic-prefix-token");
    h.normalizeKey();
    if (outcome === "success") h.reads[0].respond(oldBoards);
    else h.reads[0].fail();
    await older;
    expect(h.reads).toHaveLength(2);
    expect(h.reads[1].key).toBe("id:selected");
    expect(h.state("row-a")).toEqual({ targets: undefined, error: undefined, loading: true, hasRequest: true });
    expect(h.board.innerHTML).toContain("Loading Boards");
    h.reads[1].respond(freshBoards);
    await vi.waitFor(() => expect(h.state("row-a").targets).toEqual(freshBoards));
    expect(h.state("row-a")).toEqual({ targets: freshBoards, error: undefined, loading: false, hasRequest: false });
    expect(h.board.value).toBe("");
    expect(h.button.disabled).toBe(true);
  });

  it.each(["success", "error"])("does not clear a newer request after key normalization when the old request returns %s", async (outcome) => {
    const h = harness();
    h.useRawKey();
    const older = h.load("row-a");
    h.normalizeKey();
    h.invalidateQuickPublishTargets("row-a");
    const current = h.load("row-a");
    if (outcome === "success") h.reads[0].respond(oldBoards);
    else h.reads[0].fail();
    await older;
    expect(h.reads).toHaveLength(2);
    expect(h.state("row-a")).toEqual({ targets: undefined, error: undefined, loading: true, hasRequest: true });
    h.reads[1].respond(freshBoards);
    await current;
    expect(h.state("row-a")).toEqual({ targets: freshBoards, error: undefined, loading: false, hasRequest: false });
    expect(h.reads[1].key).toBe("id:selected");
  });

  it("cleans an obsolete raw-key request without fetching or rendering for an unselected row", async () => {
    const h = harness();
    h.useRawKey();
    const older = h.load("row-a");
    h.normalizeKey();
    h.select("row-b", "board-b");
    h.reads[0].respond(oldBoards);
    await older;
    expect(h.reads).toHaveLength(1);
    expect(h.state("row-a")).toEqual({ targets: undefined, error: undefined, loading: false, hasRequest: false });
    expect(h.board.value).toBe("board-b");
    const current = h.load("row-a");
    expect(h.reads[1].key).toBe("id:selected");
    h.reads[1].respond(freshBoards);
    await current;
    expect(h.state("row-a").targets).toEqual(freshBoards);
  });

  it("does not render a row's finished targets into a different selected connection", async () => {
    const h = harness();
    const old = h.load("row-a");
    h.select("row-b", "board-b");
    h.reads[0].respond(oldBoards);
    await old;
    expect(h.state("row-a").targets).toEqual(oldBoards);
    expect(h.board.value).toBe("board-b");
    expect(h.reads).toHaveLength(1);
  });
});
