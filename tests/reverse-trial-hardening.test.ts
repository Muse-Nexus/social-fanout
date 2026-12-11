import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createFileApiKeyStore,
  createMemoryApiKeyStore,
} from "../src/lib/api-key-store.js";
import { createSupabaseApiKeyStore } from "../src/lib/supabase-api-key-store.js";

const DAY = 24 * 3_600_000;

function trialBilling() {
  const now = new Date();
  return {
    plan: "free" as const,
    status: "active" as const,
    source: "dashboard" as const,
    updatedAt: now.toISOString(),
    trialStartedAt: now.toISOString(),
    trialExpiresAt: new Date(now.getTime() + 7 * DAY).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Fix #1 — revoke+recreate can't farm a fresh trial (userHasUsedTrial).
// ---------------------------------------------------------------------------
describe("userHasUsedTrial — trial eligibility is per-user, not per-active-key", () => {
  it("is true once a trial key exists, and STAYS true after it's revoked", async () => {
    const store = createMemoryApiKeyStore();
    expect(await store.userHasUsedTrial("u1")).toBe(false);

    const created = await store.create("k", "u1", { billing: trialBilling() });
    expect(await store.userHasUsedTrial("u1")).toBe(true);

    // Revoking the only key must NOT make the user trial-eligible again.
    await store.revoke(created.id, "u1");
    expect(await store.userHasUsedTrial("u1")).toBe(true);
  });

  it("stays true after a trial key is upgraded in place (trial fields removed), canceled, and revoked", async () => {
    const store = createMemoryApiKeyStore();
    const created = await store.create("k", "u3", { billing: trialBilling() });
    await store.fulfillStripeCheckout({
      apiKeyId: created.id, userId: "u3", checkoutSessionId: "cs_u3", plan: "builder",
      stripeCustomerId: "cus_u3", stripeSubscriptionId: "sub_u3",
      currentBilling: { status: "active", plan: "builder" },
    });
    expect((await store.lookup(created.key))?.billing.trialStartedAt).toBeUndefined();
    await store.updateBillingForStripeReference(
      { stripeSubscriptionId: "sub_u3", stripeCustomerId: "cus_u3" },
      { status: "canceled" },
    );
    await store.revoke(created.id, "u3");
    expect(await store.userHasUsedTrial("u3")).toBe(true);
  });

  it("is false for a user who only ever had a non-trial key", async () => {
    const store = createMemoryApiKeyStore();
    await store.create("k", "u2", {
      billing: {
        plan: "free",
        status: "active",
        source: "dashboard",
        updatedAt: "2026-06-15T00:00:00.000Z",
      },
    });
    expect(await store.userHasUsedTrial("u2")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Fix #2 — absolute trial-window cap survives the UTC month boundary.
// ---------------------------------------------------------------------------
describe("trial-window cap — 300 posts across the whole window, not per-month", () => {
  async function fileStoreWithUsage(usagePatch: Record<string, unknown>) {
    const dir = await mkdtemp(join(tmpdir(), "sf-harden-"));
    const filePath = join(dir, "api-keys.json");
    const created = await createFileApiKeyStore(filePath).create("k", "u", {
      billing: trialBilling(),
    });
    const raw = JSON.parse(await readFile(filePath, "utf8"));
    raw.keys[0].usage = { ...raw.keys[0].usage, ...usagePatch };
    await writeFile(filePath, JSON.stringify(raw));
    return { store: createFileApiKeyStore(filePath), id: created.id, dir };
  }

  it("blocks once trialPublishAttempts reaches the cap, with a trial-specific message", async () => {
    const { store, id, dir } = await fileStoreWithUsage({
      trialPublishAttempts: 300,
    });
    try {
      const res = await store.checkPublishAttempt(id, "x");
      expect(res).toMatchObject({ ok: false, code: "plan_limit_exceeded" });
      expect("message" in res && res.message).toContain("trial includes 300");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("carries the trial counter across a month rollover (monthly counter resets, trial counter does not)", async () => {
    // Stale periodStart simulates the key being read in a new UTC month.
    const { store, id, dir } = await fileStoreWithUsage({
      periodStart: "2020-01-01T00:00:00.000Z",
      publishAttempts: 50,
      trialPublishAttempts: 250,
    });
    try {
      const res = await store.checkPublishAttempt(id, "x");
      expect(res.ok).toBe(true); // 250 < 300, still allowed
      expect(res.usage?.publishAttempts).toBe(0); // monthly counter reset
      expect(res.usage?.trialPublishAttempts).toBe(250); // trial counter kept
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("increments the trial counter on each in-trial publish", async () => {
    const store = createMemoryApiKeyStore();
    const created = await store.create("k", "u", { billing: trialBilling() });
    await store.recordPublishSuccess(created.id, "x");
    const res = await store.recordPublishSuccess(created.id, "linkedin");
    expect(res.usage?.trialPublishAttempts).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Supabase (prod) parity for both fixes.
// ---------------------------------------------------------------------------
describe("supabase store (prod path) — hardening parity", () => {
  function jsonResponse(body: unknown): Response {
    return {
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => "",
    } as unknown as Response;
  }

  function storeReturning(rows: unknown) {
    const fetchImpl = (async () => jsonResponse(rows)) as unknown as typeof fetch;
    return createSupabaseApiKeyStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role",
      fetchImpl,
    });
  }

  it("userHasUsedTrial reflects any of the user's keys (incl. revoked) carrying a trial", async () => {
    const withTrial = storeReturning([
      { billing: { plan: "free", trialStartedAt: "2026-06-15T00:00:00.000Z" } },
    ]);
    expect(await withTrial.userHasUsedTrial("u1")).toBe(true);

    const withoutTrial = storeReturning([{ billing: { plan: "free" } }]);
    expect(await withoutTrial.userHasUsedTrial("u2")).toBe(false);

    // Checkout fulfillment removes trial fields; paid history still counts.
    const upgraded = storeReturning([
      { billing: { plan: "builder", status: "canceled", source: "stripe", checkoutSessionId: "cs_1" } },
    ]);
    expect(await upgraded.userHasUsedTrial("u3")).toBe(true);
  });

  it("enforces the trial-window cap even after a month rollover", async () => {
    const row = {
      id: "k1",
      user_id: "u1",
      name: "k",
      key_hash: "h",
      key_fingerprint: "f",
      key_prefix: "spk_xxxxxxxx",
      created_at: "2026-06-15T00:00:00.000Z",
      revoked_at: null,
      billing: {
        plan: "free",
        status: "active",
        source: "dashboard",
        updatedAt: "2026-06-15T00:00:00.000Z",
        trialExpiresAt: new Date(Date.now() + 5 * DAY).toISOString(),
      },
      // Stale period (prior month) + cap-reaching trial counter.
      usage: {
        periodStart: "2020-01-01T00:00:00.000Z",
        publishAttempts: 5,
        platformTypes: [],
        trialPublishAttempts: 300,
      },
    };
    const store = storeReturning([row]);
    const res = await store.checkPublishAttempt("k1", "x");
    expect(res).toMatchObject({ ok: false, code: "plan_limit_exceeded" });
    expect("message" in res && res.message).toContain("trial includes 300");
  });
});
