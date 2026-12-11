import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const html = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");
const browserXText = runInNewContext(readFileSync(new URL("../public/x-text-validation.js", import.meta.url), "utf8") + "; SFXText;", {}, { timeout: 1000 });
function between(start: string, end: string): string {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error("Missing activation source");
  return html.slice(from, to);
}

// Execute the shipped handlers. Every response is an in-memory fixture; these
// tests neither connect a social account nor dispatch to any provider.
const source = [
  between("function xTextValidation(", "function updateXTextMeter("),
  between("function activationFanoutOutcomeSeverity(", "function quickPublishReceipt("),
  between("function currentActivationSignature()", "function activationPrimaryAction()"),
  between("function activationPublishGuard(", "// trialBannerState("),
].join("\n");

type Delivery = "partial" | "lost" | "malformed" | "success" | "accepted";
type CapturedRequest = { body: { dryRun: boolean; text: string; targets: Array<{ connectionId: string }> }; headers: Record<string, string> };
function sharedBrowser() {
  const storage = new Map<string, string>();
  const held = new Set<string>();
  return {
    storage,
    locks: {
      async request(name: string, _options: object, callback: (lock: object | null) => Promise<unknown>) {
        if (held.has(name)) return callback(null);
        held.add(name);
        try { return await callback({ name }); } finally { held.delete(name); }
      },
    },
  };
}

function browser(shared = sharedBrowser(), options: { delivery?: Delivery; blockedStorage?: boolean; noLocks?: boolean; noCrypto?: boolean; unreadableSession?: boolean } = {}) {
  const requests: CapturedRequest[] = [];
  const toasts: string[] = [];
  let approve = true;
  let confirmations = 0;
  let deferred: { dryRun: boolean; resolve: () => void } | undefined;
  let deferNext: boolean | undefined;
  let unreadableSession = options.unreadableSession;
  const elements = new Map<string, { value?: string; disabled?: boolean; textContent?: string; innerHTML?: string; className?: string }>([
    ["activation-text", { value: "Approved first post" }],
    ["activation-validate", {}], ["activation-publish", {}],
    ["activation-help", {}], ["activation-result", {}],
  ]);
  const run = new Function("document", "window", "navigator", "localStorage", "fetchFixture", "confirm", `
    const API = '';
    let activeKey = 'id:owned-a';
    let selectedKeyRevision = 0;
    let activationRequestPending = false;
    let activationValidated = false;
    let activationValidationSignature = '';
    let activationPublished = false;
    const ACTIVATION_ATTEMPT_PREFIX = 'pf_activation_attempt_v1:';
    let selectedIds = ['dest-ok', 'dest-failed'];
    function selectedActivationConnections() { return selectedIds.map(id => ({ connection:{id}, request:{platform:id === 'dest-twitter' ? 'twitter' : id === 'dest-ok' ? 'bluesky' : 'discord', accountId:id, connectionId:id} })); }
    function activationConnections() { return selectedActivationConnections(); }
    function activeOwnedKeyId() { return activeKey.slice(3); }
    function jwtPayload() { return { sub:'fixture-owner' }; }
    function keyAuthHeaders(extra) { return { ...extra, 'x-api-key':activeKey, Authorization:'Bearer fixture-session' }; }
    function toast(message) { window.toasts.push(message); }
    function selectSection() {}
    function providerLabel(value) { return value; }
    function quickPublishPlatform(connection) { return connection.id; }
    function connectionLabel(connection) { return connection.id; }
    function recordActivationEvent() {}
    function messageFrom(error, fallback) { return error?.message || fallback; }
    function updateActivationWizard() { syncActivationValidationUi(); }
    function loadStats() {}
    function loadPosts() {}
    function esc(value) { return String(value); }
    async function dashboardFetch(_path, init) { return fetchFixture(init); }
    ${source}
    return {
      runActivationFanout,
      state() { return { activationRequestPending, activationValidated, activationPublished }; },
      select(key) { activeKey = key; selectedKeyRevision += 1; activationValidated = false; activationValidationSignature = ''; activationPublished = false; syncActivationValidationUi(); },
      targets(ids) { selectedIds = ids; syncActivationValidationUi(); },
      syncActivationValidationUi,
    };
  `);
  const window = {
    SFXText: browserXText,
    crypto: options.noCrypto ? undefined : { subtle: webcrypto.subtle, randomUUID: () => webcrypto.randomUUID() }, toasts,
  };
  const api = run(
    { getElementById: (id: string) => elements.get(id) }, window,
    { locks: options.noLocks ? undefined : shared.locks },
    {
      getItem(key: string) {
        if (unreadableSession && key === "spa_sb_token") throw new Error("Fixture account storage unavailable");
        return shared.storage.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        if (options.blockedStorage) throw new Error("Fixture storage quota exceeded");
        shared.storage.set(key, value);
      },
    },
    async (init: { body: string; headers: Record<string, string> }) => {
      const body = JSON.parse(init.body);
      requests.push({ body, headers: init.headers });
      if (deferNext === body.dryRun) {
        deferNext = undefined;
        await new Promise<void>((resolve) => { deferred = { dryRun: body.dryRun, resolve }; });
      }
      if (!body.dryRun && options.delivery === "lost") throw new Error("Fixture response lost after dispatch");
      const partial = !body.dryRun && options.delivery === "partial";
      const payload = !body.dryRun && options.delivery === "malformed" ? {} : {
        ok: !partial,
        results: body.targets.map((target: { connectionId: string }, index: number) => ({
          ok: !partial || index === 0, platform: index ? "discord" : "bluesky",
          status: options.delivery === "accepted" && !body.dryRun ? "accepted" : !partial || index === 0 ? "published" : "failed",
          jobId: "fixture-job-" + target.connectionId,
          ...((!partial || index === 0) && options.delivery !== "accepted" ? { providerPostId: "fixture-native-id" } : {}),
          error: "Fixture provider error with private details must not be stored",
        })),
      };
      return { ok: true, json: async () => payload };
    },
    () => { confirmations += 1; return approve; },
  ) as {
    runActivationFanout(dryRun: boolean): Promise<void>;
    state(): { activationRequestPending: boolean; activationValidated: boolean; activationPublished: boolean };
    select(key: string): void; targets(ids: string[]): void; syncActivationValidationUi(): void;
  };
  return {
    ...api, shared, requests, toasts, elements,
    validate: () => api.runActivationFanout(true), publish: () => api.runActivationFanout(false),
    live: () => requests.filter((request) => !request.body.dryRun),
    cancelApproval() { approve = false; }, confirmations: () => confirmations,
    changeText(value: string) { elements.get("activation-text")!.value = value; api.syncActivationValidationUi(); },
    defer(dryRun: boolean) { deferNext = dryRun; }, release() { if (!deferred) throw new Error("No deferred fixture"); deferred.resolve(); },
    blockSessionReads() { unreadableSession = true; },
  };
}

async function flushUntil(check: () => boolean) {
  for (let attempt = 0; attempt < 50 && !check(); attempt += 1) await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(check()).toBe(true);
}

describe("guided first publish retry boundary", () => {
  it("checks weighted X text before validation or publishing using the selected request platform", async () => {
    const page = browser();
    page.targets(["dest-twitter"]);
    page.changeText("漢".repeat(140));
    await page.validate();
    expect(page.requests).toHaveLength(1);
    expect(page.state().activationValidated).toBe(true);
    const invalid = "漢".repeat(141);
    page.changeText(invalid);
    await page.validate();
    await page.publish();
    expect(page.requests).toHaveLength(1);
    expect(page.toasts.at(-1)).toContain("282/280");
    expect(page.elements.get("activation-text")?.value).toBe(invalid);
    expect(page.confirmations()).toBe(0);
    expect(page.shared.storage.size).toBe(0);
  });

  it.each(["partial", "lost", "malformed"] as const)("retains the exact attempted request after %s, including revalidation and A+B→A-only", async (delivery) => {
    const page = browser(undefined, { delivery });
    await page.validate();
    await page.publish();
    const attempt = JSON.parse(page.shared.storage.get("pf_activation_attempt_v1:owned-a")!);
    expect(attempt).toMatchObject({ keyId: "owned-a", requestKey: page.live()[0].headers["idempotency-key"], targetIds: ["dest-ok", "dest-failed"], outcome: delivery === "partial" ? "partial" : "unconfirmed" });
    expect(attempt.contextHash).toMatch(/^[a-f0-9]{64}$/);
    expect(page.elements.get("activation-publish")?.disabled).toBe(true);
    await page.publish();
    await page.validate();
    await page.publish();
    page.targets(["dest-ok"]);
    page.changeText("A changed draft still needs receipt review");
    await page.validate();
    await page.publish();
    expect(page.live()).toHaveLength(1);
    expect(page.elements.get("activation-result")?.innerHTML).toContain("Review receipts");
    const stored = [...page.shared.storage.values()].join("");
    expect(stored).not.toContain("Approved first post");
    expect(stored).not.toContain("Bearer");
    expect(stored).not.toContain("private details");
  });

  it("survives reload and key A→B→A, while retaining a successful receipt for review", async () => {
    const first = browser();
    await first.validate(); await first.publish();
    expect(JSON.parse(first.shared.storage.get("pf_activation_attempt_v1:owned-a")!).receipts[0]).toMatchObject({ jobId: "fixture-job-dest-ok", providerPostId: "fixture-native-id" });
    const reloaded = browser(first.shared);
    await reloaded.validate(); await reloaded.publish();
    expect(reloaded.live()).toHaveLength(0);
    reloaded.select("id:owned-b");
    await reloaded.validate(); await reloaded.publish();
    expect(reloaded.live()).toHaveLength(1);
    expect(reloaded.live()[0].headers["x-api-key"]).toBe("id:owned-b");
    reloaded.select("id:owned-a");
    await reloaded.validate(); await reloaded.publish();
    expect(reloaded.live()).toHaveLength(1);
  });

  it("serializes simultaneous tabs and retains the pre-send claim while a response is pending", async () => {
    const shared = sharedBrowser();
    const first = browser(shared, { delivery: "partial" });
    const second = browser(shared);
    await first.validate(); await second.validate();
    first.defer(false);
    const pending = first.publish();
    await flushUntil(() => first.live().length === 1);
    expect(JSON.parse(shared.storage.get("pf_activation_attempt_v1:owned-a")!).outcome).toBe("started");
    await second.publish();
    expect(second.live()).toHaveLength(0);
    first.release(); await pending;
    await second.validate(); await second.publish();
    expect(first.live().length + second.live().length).toBe(1);
  });

  it("claims only once when two approved tabs submit simultaneously before any marker exists", async () => {
    const shared = sharedBrowser();
    const first = browser(shared);
    const second = browser(shared);
    await first.validate(); await second.validate();
    await Promise.all([first.publish(), second.publish()]);
    expect(first.live().length + second.live().length).toBe(1);
    expect(second.elements.get("activation-result")?.textContent).toContain("Another tab");
  });

  it("keeps queued acceptance distinct from a provider-reported first publication", async () => {
    const page = browser(undefined, { delivery: "accepted" });
    await page.validate(); await page.publish();
    expect(page.live()).toHaveLength(1);
    expect(page.state().activationPublished).toBe(false);
    expect(page.elements.get("activation-result")?.innerHTML).toContain("accepted");
    expect(page.elements.get("activation-publish")?.disabled).toBe(true);
  });

  it("blocks repeated handler entry and ignores a late old-key publish response", async () => {
    const page = browser();
    await page.validate(); page.defer(false);
    const pending = page.publish();
    await flushUntil(() => page.live().length === 1);
    await page.publish();
    page.select("id:owned-b");
    page.release(); await pending;
    expect(page.state()).toMatchObject({ activationPublished: false, activationValidated: false, activationRequestPending: false });
    page.select("id:owned-a");
    await page.validate(); await page.publish();
    expect(page.live()).toHaveLength(1);
  });

  it("does not approve a late validation result after draft or key changes", async () => {
    const page = browser();
    page.defer(true);
    const pending = page.validate();
    await flushUntil(() => page.requests.length === 1);
    page.changeText("Changed while validating");
    page.select("id:owned-b");
    page.release(); await pending;
    expect(page.state().activationValidated).toBe(false);
    expect(page.elements.get("activation-publish")?.disabled).toBe(true);
    await page.publish();
    expect(page.live()).toHaveLength(0);
  });

  it.each(["blockedStorage", "noLocks", "noCrypto"] as const)("allows private validation but sends no live request with %s", async (boundary) => {
    const page = browser(undefined, { [boundary]: true });
    await page.validate(); await page.publish();
    expect(page.requests.filter((request) => request.body.dryRun)).toHaveLength(1);
    expect(page.live()).toHaveLength(0);
    expect(page.shared.storage.size).toBe(0);
  });

  it("keeps an unreadable prior claim blocked and consumes no approval on canceled confirmation", async () => {
    const broken = sharedBrowser();
    broken.storage.set("pf_activation_attempt_v1:owned-a", "not valid JSON");
    const page = browser(broken);
    await page.validate(); await page.publish();
    expect(page.live()).toHaveLength(0);
    const canceled = browser();
    await canceled.validate(); canceled.cancelApproval(); await canceled.publish();
    expect(canceled.confirmations()).toBe(1);
    expect(canceled.live()).toHaveLength(0);
    expect(canceled.shared.storage.size).toBe(0);
    expect(canceled.state().activationValidated).toBe(true);
  });

  it("handles unreadable account storage with a readable message and no unhandled rejection", async () => {
    const page = browser(undefined, { unreadableSession: true });
    await expect(page.validate()).resolves.toBeUndefined();
    await expect(page.publish()).resolves.toBeUndefined();
    expect(page.requests).toHaveLength(0);
    expect(page.elements.get("activation-result")?.textContent).toContain("Enable site storage");
  });

  it("ignores a response if account storage becomes unreadable after dispatch", async () => {
    const page = browser();
    await page.validate(); page.defer(false);
    const pending = page.publish();
    await flushUntil(() => page.live().length === 1);
    page.blockSessionReads(); page.release();
    await expect(pending).resolves.toBeUndefined();
    expect(page.state().activationPublished).toBe(false);
    expect(page.live()).toHaveLength(1);
    expect(page.shared.storage.has("pf_activation_attempt_v1:owned-a")).toBe(true);
  });
});
