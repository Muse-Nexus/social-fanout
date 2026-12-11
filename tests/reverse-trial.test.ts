import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createFileApiKeyStore,
  createMemoryApiKeyStore,
  entitlementsForBilling,
  isTrialActive,
  publishingClosedMessage,
  trialFieldsForNewKey,
  type ApiKeyBillingMetadata,
} from "../src/lib/api-key-store.js";
import { createSupabaseApiKeyStore } from "../src/lib/supabase-api-key-store.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function billing(
  overrides: Partial<ApiKeyBillingMetadata> = {},
): ApiKeyBillingMetadata {
  return {
    plan: "free",
    status: "active",
    source: "dashboard",
    updatedAt: "2026-06-15T00:00:00.000Z",
    ...overrides,
  };
}

describe("isTrialActive", () => {
  const now = new Date("2026-06-15T12:00:00.000Z");

  it("is true while trialExpiresAt is in the future", () => {
    expect(
      isTrialActive(
        { trialExpiresAt: new Date(now.getTime() + DAY).toISOString() },
        now,
      ),
    ).toBe(true);
  });

  it("is false once trialExpiresAt has passed", () => {
    expect(
      isTrialActive(
        { trialExpiresAt: new Date(now.getTime() - HOUR).toISOString() },
        now,
      ),
    ).toBe(false);
  });

  it("is false when there is no trial window", () => {
    expect(isTrialActive({}, now)).toBe(false);
  });

  it("is false (fail-closed) when trialExpiresAt is unparseable", () => {
    expect(isTrialActive({ trialExpiresAt: "not-a-date" }, now)).toBe(false);
  });
});

describe("entitlementsForBilling (reverse trial)", () => {
  const now = new Date("2026-06-15T12:00:00.000Z");
  const future = new Date(now.getTime() + 3 * DAY).toISOString();
  const past = new Date(now.getTime() - DAY).toISOString();

  it("elevates a free key in-trial to all platforms, 300 posts and the inbox", () => {
    expect(
      entitlementsForBilling(billing({ trialExpiresAt: future }), now),
    ).toEqual({
      plan: "free",
      monthlyPublishLimit: 300,
      platformTypeLimit: null,
      engagement: true,
    });
  });

  it("falls back to Free with no publishing when the trial has expired", () => {
    expect(
      entitlementsForBilling(billing({ trialExpiresAt: past }), now),
    ).toEqual({
      plan: "free",
      monthlyPublishLimit: 0,
      platformTypeLimit: 0,
      engagement: false,
    });
  });

  it("is Free with no publishing for a free key with no trial window", () => {
    expect(entitlementsForBilling(billing(), now)).toEqual({
      plan: "free",
      monthlyPublishLimit: 0,
      platformTypeLimit: 0,
      engagement: false,
    });
  });

  it("never elevates a paid plan, even if a trial field is somehow present", () => {
    expect(
      entitlementsForBilling(
        billing({ plan: "builder", trialExpiresAt: future }),
        now,
      ),
    ).toEqual({
      plan: "builder",
      monthlyPublishLimit: 3000,
      platformTypeLimit: 13,
      engagement: false,
    });
  });

  it("drops a canceled subscription to Free even while a trial window is open", () => {
    expect(
      entitlementsForBilling(
        billing({ plan: "pro", status: "canceled", trialExpiresAt: future }),
        now,
      ),
    ).toEqual({
      plan: "free",
      monthlyPublishLimit: 0,
      platformTypeLimit: 0,
      engagement: false,
    });
  });
});

describe("publishingClosedMessage", () => {
  it("names why a Free key outside its trial cannot publish", () => {
    expect(
      publishingClosedMessage({
        status: "canceled",
        trialExpiresAt: "2026-06-01T00:00:00.000Z",
      }),
    ).toBe("Your subscription has ended. Choose a plan to keep publishing.");
    expect(
      publishingClosedMessage({
        status: "active",
        trialExpiresAt: "2026-06-01T00:00:00.000Z",
      }),
    ).toBe("Your 7-day trial has ended. Choose a plan to keep publishing.");
    expect(publishingClosedMessage({ status: "active" })).toBe(
      "Publishing needs a plan. Choose Builder or Pro to start publishing.",
    );
  });
});

describe("trialFieldsForNewKey", () => {
  it("sets a 7-day window from the given start", () => {
    const start = "2026-06-15T00:00:00.000Z";
    const { trialStartedAt, trialExpiresAt } = trialFieldsForNewKey(start);
    expect(trialStartedAt).toBe(start);
    expect(Date.parse(trialExpiresAt) - Date.parse(start)).toBe(7 * DAY);
  });
});

describe("memory store: trial elevates platform breadth then expires", () => {
  function trialBilling(expiresInMs: number) {
    const start = new Date();
    return {
      plan: "free" as const,
      status: "active" as const,
      source: "dashboard" as const,
      updatedAt: start.toISOString(),
      trialStartedAt: start.toISOString(),
      trialExpiresAt: new Date(start.getTime() + expiresInMs).toISOString(),
    };
  }

  it("lets an in-trial free key publish to every platform type", async () => {
    const store = createMemoryApiKeyStore();
    const created = await store.create("trial key", "user-1", {
      billing: trialBilling(7 * DAY),
    });
    expect(created.billing).toMatchObject({ plan: "free" });
    expect(created.billing.trialExpiresAt).toBeTruthy();
    expect(created.entitlements).toEqual({
      plan: "free",
      monthlyPublishLimit: 300,
      platformTypeLimit: null,
      engagement: true,
    });

    // More platform types than any capped plan (legacy Starter has 4).
    for (const platform of ["x", "linkedin", "threads", "facebook", "instagram"]) {
      await expect(
        store.checkPublishAttempt(created.id, platform),
      ).resolves.toMatchObject({ ok: true });
      await store.recordPublishSuccess(created.id, platform);
    }
    await expect(
      store.checkPublishAttempt(created.id, "bluesky"),
    ).resolves.toMatchObject({ ok: true });
  });

  it("blocks every publish once the trial has expired", async () => {
    const store = createMemoryApiKeyStore();
    const created = await store.create("expired trial", "user-2", {
      billing: trialBilling(-DAY),
    });
    expect(created.entitlements).toEqual({
      plan: "free",
      monthlyPublishLimit: 0,
      platformTypeLimit: 0,
      engagement: false,
    });
    // Even the first platform type, with nothing used yet.
    await expect(
      store.checkPublishAttempt(created.id, "x"),
    ).resolves.toMatchObject({
      ok: false,
      status: 402,
      code: "plan_limit_exceeded",
      message: "Your 7-day trial has ended. Choose a plan to keep publishing.",
      usage: { publishAttempts: 0, platformTypes: [] },
    });
  });

  it("blocks a free key that never had a trial with the choose-a-plan message", async () => {
    const store = createMemoryApiKeyStore();
    const created = await store.create("no trial", "user-4", {
      billing: { plan: "free", status: "active", source: "dashboard" },
    });
    await expect(
      store.checkPublishAttempt(created.id, "x"),
    ).resolves.toMatchObject({
      ok: false,
      status: 402,
      code: "plan_limit_exceeded",
      message:
        "Publishing needs a plan. Choose Builder or Pro to start publishing.",
    });
  });

  it("preserves trial fields through a reload (lookup)", async () => {
    const store = createMemoryApiKeyStore();
    const created = await store.create("trial persist", "user-3", {
      billing: trialBilling(7 * DAY),
    });
    const looked = await store.lookup(created.key);
    expect(looked?.billing.trialStartedAt).toBeTruthy();
    expect(looked?.billing.trialExpiresAt).toBeTruthy();
    expect(looked?.entitlements.platformTypeLimit).toBeNull();
  });
});

describe("file store: trial survives a reload from disk", () => {
  it("keeps trial fields + elevated entitlements after reopening the store", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-trial-"));
    const filePath = join(dir, "api-keys.json");
    try {
      const start = new Date();
      const store = createFileApiKeyStore(filePath);
      const created = await store.create("trial", "user-f", {
        billing: {
          plan: "free",
          status: "active",
          source: "dashboard",
          updatedAt: start.toISOString(),
          trialStartedAt: start.toISOString(),
          trialExpiresAt: new Date(start.getTime() + 7 * DAY).toISOString(),
        },
      });
      expect(created.entitlements.platformTypeLimit).toBeNull();

      // Reopen from disk — the on-disk parser must preserve the trial window
      // (the bug this guards against silently dropped it, reverting to free-2).
      const reopened = createFileApiKeyStore(filePath);
      const looked = await reopened.lookup(created.key);
      expect(looked?.billing.trialExpiresAt).toBeTruthy();
      expect(looked?.entitlements).toEqual({
        plan: "free",
        monthlyPublishLimit: 300,
        platformTypeLimit: null,
        engagement: true,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("supabase store (prod path) applies the trial", () => {
  function storeWithBilling(b: Record<string, unknown>) {
    const row = {
      id: "k1",
      user_id: "u1",
      name: "k",
      key_hash: "h",
      key_fingerprint: "f",
      key_prefix: "spk_xxxxxxxx",
      created_at: "2026-06-15T00:00:00.000Z",
      revoked_at: null,
      billing: b,
      usage: null,
    };
    const fetchImpl = (async () => ({
      ok: true,
      status: 200,
      json: async () => [row],
      text: async () => "",
    })) as unknown as typeof fetch;
    return createSupabaseApiKeyStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role",
      fetchImpl,
    });
  }

  it("surfaces all-platform entitlements while the trial is live", async () => {
    const future = new Date(Date.now() + 5 * DAY).toISOString();
    const store = storeWithBilling({
      plan: "free",
      status: "active",
      source: "dashboard",
      updatedAt: "2026-06-15T00:00:00.000Z",
      trialExpiresAt: future,
    });
    const res = await store.checkPublishAttempt("k1", "x");
    expect(res).toMatchObject({ ok: true });
    expect(res.entitlements).toEqual({
      plan: "free",
      monthlyPublishLimit: 300,
      platformTypeLimit: null,
      engagement: true,
    });
  });

  it("pauses publishing on Free once the trial has expired", async () => {
    const past = new Date(Date.now() - DAY).toISOString();
    const store = storeWithBilling({
      plan: "free",
      status: "active",
      source: "dashboard",
      updatedAt: "2026-06-15T00:00:00.000Z",
      trialExpiresAt: past,
    });
    const res = await store.checkPublishAttempt("k1", "x");
    expect(res).toMatchObject({
      ok: false,
      status: 402,
      code: "plan_limit_exceeded",
      message: "Your 7-day trial has ended. Choose a plan to keep publishing.",
    });
    expect(res.entitlements).toEqual({
      plan: "free",
      monthlyPublishLimit: 0,
      platformTypeLimit: 0,
      engagement: false,
    });
  });
});
