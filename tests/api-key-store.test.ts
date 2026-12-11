import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CheckoutBindingConflictError,
  createFileApiKeyStore,
  createMemoryApiKeyStore,
  fingerprintApiKey,
  type ApiKeyBillingStatus,
} from "../src/lib/api-key-store.js";

describe("file API key store", () => {
  it("persists keys hashed at rest and keeps revocations durable", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "social-publisher-api-keys-"));
    const filePath = join(tempDir, "api-keys.json");

    try {
      const store = createFileApiKeyStore(filePath);
      const created = await store.create("Launch Customer");

      expect(created.key).toMatch(/^spk_/);
      expect(await store.verify(created.key)).toBe(true);

      const rawFile = await readFile(filePath, "utf8");
      expect(rawFile).not.toContain(created.key);
      expect(rawFile).toContain(created.keyPrefix);

      const reloadedStore = createFileApiKeyStore(filePath);
      expect(await reloadedStore.verify(created.key)).toBe(true);
      expect(await reloadedStore.list()).toEqual([
        {
          id: created.id,
          name: "Launch Customer",
          key: `${created.keyPrefix}************************`,
          keyPrefix: created.keyPrefix,
          selectionReady: true,
          createdAt: created.createdAt,
          billing: {
            plan: "free",
            status: "active",
            source: "legacy",
            updatedAt: created.createdAt,
          },
          usage: expect.objectContaining({
            publishAttempts: 0,
            platformTypes: [],
          }),
          entitlements: {
            plan: "free",
            monthlyPublishLimit: 0,
            platformTypeLimit: 0,
            engagement: false,
          },
        },
      ]);

      expect(await reloadedStore.revoke(created.id)).toBe(true);
      expect(await createFileApiKeyStore(filePath).verify(created.key)).toBe(
        false,
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps protected acquisition attribution across a file-store reload", async () => {
    const tempDir = await mkdtemp(
      join(tmpdir(), "social-publisher-attribution-"),
    );
    const filePath = join(tempDir, "api-keys.json");

    try {
      const created = await createFileApiKeyStore(filePath).create(
        "PF26 key",
        undefined,
        {
          attribution: {
            utm_source: "openai",
            ref: "SF-CHATGPT-API-01",
            oppref: "provider-reference",
          },
        },
      );
      const firstWrite = JSON.parse(await readFile(filePath, "utf8"));
      expect(firstWrite.keys[0]).toMatchObject({
        acquisitionAttribution: {
          utm_source: "openai",
          ref: "SF-CHATGPT-API-01",
          oppref: "provider-reference",
        },
        acquisitionAttributionRecordedAt: created.createdAt,
      });

      const reloadedStore = createFileApiKeyStore(filePath);
      expect(
        JSON.stringify(await reloadedStore.lookup(created.key)),
      ).not.toContain("provider-reference");
      await reloadedStore.revoke(created.id);
      const secondWrite = JSON.parse(await readFile(filePath, "utf8"));
      expect(secondWrite.keys[0].acquisitionAttribution).toEqual(
        firstWrite.keys[0].acquisitionAttribution,
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("marks pre-fingerprint keys as needing one-time activation", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "social-publisher-legacy-key-"));
    const filePath = join(tempDir, "api-keys.json");

    try {
      await createFileApiKeyStore(filePath).create("Legacy key", "user-1");
      const stored = JSON.parse(await readFile(filePath, "utf8"));
      delete stored.keys[0].keyFingerprint;
      await writeFile(filePath, `${JSON.stringify(stored)}\n`, "utf8");

      const [listed] = await createFileApiKeyStore(filePath).list("user-1");
      expect(listed).toMatchObject({
        name: "Legacy key",
        selectionReady: false,
      });
      expect(listed).not.toHaveProperty("keyFingerprint");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("tracks paid plan metadata and reserves platform usage", async () => {
    const store = createMemoryApiKeyStore();
    const created = await store.create(
      "Stripe builder plan paid@example.com",
      undefined,
      {
        billing: {
          plan: "builder",
          status: "active",
          source: "stripe",
          stripeCustomerId: "cus_123",
          stripeSubscriptionId: "sub_123",
          updatedAt: "2026-05-25T00:00:00.000Z",
        },
      },
    );

    const lookup = await store.lookup(created.key);
    expect(lookup).toMatchObject({
      id: created.id,
      billing: {
        plan: "builder",
        status: "active",
        source: "stripe",
        stripeCustomerId: "cus_123",
        stripeSubscriptionId: "sub_123",
      },
      entitlements: {
        plan: "builder",
        monthlyPublishLimit: 3000,
        platformTypeLimit: 13,
        engagement: false,
      },
    });

    await expect(
      store.checkPublishAttempt(created.id, "instagram"),
    ).resolves.toMatchObject({
      ok: true,
      usage: {
        publishAttempts: 0,
        platformTypes: [],
      },
    });

    // checkPublishAttempt must be read-only — calling it again returns the
    // same zeroed usage.
    await expect(
      store.checkPublishAttempt(created.id, "instagram"),
    ).resolves.toMatchObject({
      ok: true,
      usage: { publishAttempts: 0, platformTypes: [] },
    });

    await expect(
      store.recordPublishSuccess(created.id, "instagram"),
    ).resolves.toMatchObject({
      ok: true,
      usage: {
        publishAttempts: 1,
        platformTypes: ["instagram"],
      },
    });

    // Recording the same platform again should bump attempts but keep the
    // platform set size at 1 (slot already consumed).
    await expect(
      store.recordPublishSuccess(created.id, "instagram"),
    ).resolves.toMatchObject({
      ok: true,
      usage: {
        publishAttempts: 2,
        platformTypes: ["instagram"],
      },
    });
  });

  it("fulfills one owned Checkout Session exactly once under concurrency", async () => {
    const store = createMemoryApiKeyStore();
    const created = await store.create("Checkout key", "user-1", {
      billing: {
        plan: "free",
        status: "active",
        source: "dashboard",
        updatedAt: "2026-08-11T00:00:00.000Z",
      },
    });
    const input = {
      apiKeyId: created.id,
      userId: "user-1",
      checkoutSessionId: "cs_exactly_once",
      plan: "builder" as const,
      stripeCustomerId: "cus_once",
      stripeSubscriptionId: "sub_once",
    };

    const results = await Promise.all([
      store.fulfillStripeCheckout(input),
      store.fulfillStripeCheckout(input),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([
      "already_fulfilled",
      "fulfilled",
    ]);
    expect(await store.list("user-1")).toHaveLength(1);
    await expect(
      store.fulfillStripeCheckout({
        ...input,
        checkoutSessionId: "cs_different",
      }),
    ).rejects.toThrow("already bound to a different paid session");
  });

  it("records only an exact signed paid replay after the fulfilled key is revoked", async () => {
    const store = createMemoryApiKeyStore();
    const created = await store.create("Checkout key", "user-1", {
      billing: {
        plan: "free",
        status: "active",
        source: "dashboard",
        updatedAt: "2026-08-20T00:00:00.000Z",
      },
    });
    const fulfillment = {
      apiKeyId: created.id,
      userId: "user-1",
      checkoutSessionId: "cs_revoked_replay",
      plan: "builder" as const,
    };

    await expect(store.fulfillStripeCheckout(fulfillment)).resolves.toMatchObject({
      status: "fulfilled",
    });
    await store.revoke(created.id, "user-1");
    const paidReceipt = {
      stripeEventId: "evt_revoked_replay",
      paidAt: "2026-08-20T00:01:00.000Z",
    };
    await expect(
      store.fulfillStripeCheckout({ ...fulfillment, paidReceipt }),
    ).resolves.toMatchObject({ status: "already_fulfilled" });
    await expect(
      store.fulfillStripeCheckout({ ...fulfillment, paidReceipt }),
    ).resolves.toMatchObject({ status: "already_fulfilled" });
    await expect(
      store.fulfillStripeCheckout({
        ...fulfillment,
        paidReceipt: {
          ...paidReceipt,
          paidAt: "2026-08-20T00:02:00.000Z",
        },
      }),
    ).rejects.toThrow("conflicts with an existing receipt");
  });

  it("does not escalate plan based on key name when billing metadata is absent", async () => {
    const store = createMemoryApiKeyStore();
    // No billing payload is supplied. Plan-name escalation would have made
    // these "pro" / "builder" / "scale" purely from the human-readable name.
    const proish = await store.create("Pro test key");
    const builderish = await store.create("My Builder Sandbox");
    const scaleish = await store.create("Scale ops");

    const [pro, builder, scale] = await Promise.all([
      store.lookup(proish.key),
      store.lookup(builderish.key),
      store.lookup(scaleish.key),
    ]);

    for (const record of [pro, builder, scale]) {
      expect(record?.billing).toMatchObject({ plan: "free", source: "legacy" });
      expect(record?.entitlements).toEqual({
        plan: "free",
        monthlyPublishLimit: 0,
        platformTypeLimit: 0,
        engagement: false,
      });
    }
  });

  it("gives hand-granted internal and legacy paid keys comments and messages", async () => {
    const store = createMemoryApiKeyStore();
    const grant = async (
      source: "internal" | "legacy" | "stripe" | "dashboard",
      plan: "free" | "starter" | "builder" | "pro",
    ) => {
      const created = await store.create(`${source} ${plan}`, undefined, {
        billing: {
          plan,
          status: "active",
          source,
          updatedAt: "2026-10-01T00:00:00.000Z",
        },
      });
      return (await store.lookup(created.key))?.entitlements;
    };

    // Hand-granted Builder keys predate the inbox plan gate and keep it,
    // without changing their publishing limits.
    await expect(grant("internal", "builder")).resolves.toEqual({
      plan: "builder",
      monthlyPublishLimit: 3000,
      platformTypeLimit: 13,
      engagement: true,
    });
    await expect(grant("legacy", "builder")).resolves.toEqual({
      plan: "builder",
      monthlyPublishLimit: 3000,
      platformTypeLimit: 13,
      engagement: true,
    });
    await expect(grant("legacy", "starter")).resolves.toEqual({
      plan: "starter",
      monthlyPublishLimit: 1000,
      platformTypeLimit: 4,
      engagement: true,
    });

    // Bought Builder keys do not get the inbox; bought Pro keys do.
    await expect(grant("stripe", "builder")).resolves.toMatchObject({
      plan: "builder",
      engagement: false,
    });
    await expect(grant("dashboard", "builder")).resolves.toMatchObject({
      plan: "builder",
      engagement: false,
    });
    await expect(grant("stripe", "pro")).resolves.toEqual({
      plan: "pro",
      monthlyPublishLimit: 3000,
      platformTypeLimit: 13,
      engagement: true,
    });

    // Internal Free keys (Musa managed workspaces) keep the pre-change Free
    // limits plus the inbox their reply bridge uses.
    await expect(grant("internal", "free")).resolves.toEqual({
      plan: "free",
      monthlyPublishLimit: 100,
      platformTypeLimit: 2,
      engagement: true,
    });
    // A legacy Free key is a customer key: no publishing and no inbox.
    await expect(grant("legacy", "free")).resolves.toEqual({
      plan: "free",
      monthlyPublishLimit: 0,
      platformTypeLimit: 0,
      engagement: false,
    });
  });

  it("lists only the requesting user's non-revoked key fingerprints", async () => {
    const store = createMemoryApiKeyStore();
    const a = await store.create("a", "user-1");
    const b = await store.create("b", "user-1");
    const other = await store.create("c", "user-2");
    const revoked = await store.create("d", "user-1");
    await store.revoke(revoked.id, "user-1");

    const fingerprints = (await store.listFingerprints("user-1")).sort();
    expect(fingerprints).toEqual(
      [fingerprintApiKey(a.key), fingerprintApiKey(b.key)].sort(),
    );
    expect(fingerprints).not.toContain(fingerprintApiKey(other.key));
    expect(fingerprints).not.toContain(fingerprintApiKey(revoked.key));
  });
});

describe("file API key store checkout binding conflicts", () => {
  const owner = "user-conflict";

  async function fileStore() {
    const tempDir = await mkdtemp(join(tmpdir(), "social-publisher-binding-"));
    const store = createFileApiKeyStore(join(tempDir, "api-keys.json"));
    const key = await store.create("Conflict key", owner, {
      billing: {
        plan: "free",
        status: "active",
        source: "dashboard",
        updatedAt: "2026-09-01T00:00:00.000Z",
      },
    });
    const checkout = (
      n: string,
      status: ApiKeyBillingStatus,
      paidAt?: string,
    ) => ({
      apiKeyId: key.id,
      userId: owner,
      checkoutSessionId: `cs_${n}`,
      plan: "builder" as const,
      stripeCustomerId: `cus_${n}`,
      stripeSubscriptionId: `sub_${n}`,
      currentBilling: { status, plan: "builder" as const },
      ...(paidAt ? { paidReceipt: { stripeEventId: `evt_${n}`, paidAt } } : {}),
    });
    const cancel = (n: string, at: string) =>
      store.updateBillingForStripeReference(
        { stripeSubscriptionId: `sub_${n}`, stripeCustomerId: `cus_${n}` },
        { status: "canceled", updatedAt: at },
      );
    const billing = async () => (await store.getOwnedRecord(owner, key.id))!.billing;
    return { tempDir, store, checkout, cancel, billing };
  }

  async function refusal(promise: Promise<unknown>): Promise<CheckoutBindingConflictError> {
    const error = await promise.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(CheckoutBindingConflictError);
    return error as CheckoutBindingConflictError;
  }

  it("types a session bound to live billing as bound_to_other_session and records no receipt", async () => {
    const h = await fileStore();
    try {
      await h.store.fulfillStripeCheckout(h.checkout("new", "active", "2026-09-10T00:00:00.000Z"));
      const bound = await h.billing();

      for (const status of ["canceled", "active"] as const) {
        const error = await refusal(
          h.store.fulfillStripeCheckout(h.checkout("old", status, "2026-09-02T00:00:00.000Z")),
        );
        expect(error.reason).toBe("bound_to_other_session");
        expect(error.message).toBe("Checkout API key is already bound to a different paid session.");
        expect(error.name).toBe("CheckoutBindingConflictError");
        expect(await h.billing()).toEqual(bound);
      }

      // No receipt was kept for cs_old: once the key's billing has ended, a
      // later signed payment for cs_old under another event id binds cleanly
      // instead of conflicting with a stored cs_old receipt.
      await h.cancel("new", "2026-09-11T00:00:00.000Z");
      await expect(
        h.store.fulfillStripeCheckout({
          ...h.checkout("old", "active", "2026-09-12T00:00:00.000Z"),
          paidReceipt: { stripeEventId: "evt_old_retry", paidAt: "2026-09-12T00:00:00.000Z" },
        }),
      ).resolves.toMatchObject({ status: "fulfilled" });
      expect(await h.billing()).toMatchObject({ status: "active", checkoutSessionId: "cs_old" });
    } finally {
      await rm(h.tempDir, { recursive: true, force: true });
    }
  });

  it("types a signed payment older than the canceled key's billing as bound_to_newer_billing", async () => {
    const h = await fileStore();
    try {
      await h.store.fulfillStripeCheckout(h.checkout("a", "active", "2026-09-02T00:00:00.000Z"));
      await h.cancel("a", "2026-09-10T00:00:00.000Z");
      const prior = await h.billing();

      const error = await refusal(
        h.store.fulfillStripeCheckout(h.checkout("older", "active", "2026-09-09T00:00:00.000Z")),
      );

      expect(error.reason).toBe("bound_to_newer_billing");
      expect(error.message).toBe("Checkout API key is already bound to newer paid billing.");
      expect(await h.billing()).toEqual(prior);
    } finally {
      await rm(h.tempDir, { recursive: true, force: true });
    }
  });

  // Matches the Postgres RPC, which raises "already bound to different paid
  // billing" for any live key holding other Stripe ids, with or without a
  // Checkout Session.
  it.each([
    ["live billing without a Checkout Session", { plan: "builder", status: "active", source: "internal", stripeCustomerId: "cus_comp", stripeSubscriptionId: "sub_comp" }],
    ["a Free key holding only another customer", { plan: "free", status: "active", source: "dashboard", stripeCustomerId: "cus_comp" }],
    ["the same subscription under another customer", { plan: "builder", status: "active", source: "internal", stripeCustomerId: "cus_comp", stripeSubscriptionId: "sub_old" }],
  ] as const)("types %s as bound_to_other_session", async (_name, seeded) => {
    const tempDir = await mkdtemp(join(tmpdir(), "social-publisher-binding-"));
    try {
      const store = createFileApiKeyStore(join(tempDir, "api-keys.json"));
      const key = await store.create("Comped key", owner, {
        billing: { ...seeded, updatedAt: "2026-09-01T00:00:00.000Z" },
      });
      const prior = (await store.getOwnedRecord(owner, key.id))!.billing;

      for (const status of ["canceled", "active"] as const) {
        const error = await refusal(
          store.fulfillStripeCheckout({
            apiKeyId: key.id,
            userId: owner,
            checkoutSessionId: "cs_old",
            plan: "builder",
            stripeCustomerId: "cus_old",
            stripeSubscriptionId: "sub_old",
            currentBilling: { status, plan: "builder" },
            paidReceipt: { stripeEventId: `evt_old_${status}`, paidAt: "2026-09-02T00:00:00.000Z" },
          }),
        );
        expect(error.reason).toBe("bound_to_other_session");
        expect(error.message).toBe("Checkout API key is already bound to different paid billing.");
        expect((await store.getOwnedRecord(owner, key.id))!.billing).toEqual(prior);
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("leaves other fulfillment refusals untyped", async () => {
    const h = await fileStore();
    try {
      await h.store.fulfillStripeCheckout(h.checkout("a", "active"));
      const error = await h.store
        .fulfillStripeCheckout({ ...h.checkout("a", "active"), stripeSubscriptionId: "sub_other" })
        .then(() => undefined, (reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(CheckoutBindingConflictError);
      expect((error as Error).message).toBe("Checkout API key billing identity does not match.");
    } finally {
      await rm(h.tempDir, { recursive: true, force: true });
    }
  });
});
