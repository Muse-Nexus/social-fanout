import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFileApiKeyStore,
  createMemoryApiKeyStore,
} from "../src/lib/api-key-store.js";
import { createSupabaseApiKeyStore } from "../src/lib/supabase-api-key-store.js";

const DAY = 24 * 3_600_000;
const future = () => new Date(Date.now() + 3 * DAY).toISOString();
const past = () => new Date(Date.now() - DAY).toISOString();

const stripeBuilder = {
  plan: "builder" as const,
  status: "active" as const,
  source: "stripe" as const,
  stripeSubscriptionId: "sub_grace",
  updatedAt: "2026-06-15T00:00:00.000Z",
};

describe("dashboard payment grace message agrees with publishing access", () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    [1, true],
    [0, false],
    [-1, false],
  ] as const)("shows current access at %s ms from expiry", async (offset, allowed) => {
    vi.useFakeTimers();
    const now = new Date("2026-10-01T12:00:00.000Z");
    vi.setSystemTime(now);
    const store = createMemoryApiKeyStore();
    const key = await store.create("k", "u", { billing: stripeBuilder });
    await store.updateBillingForStripeReference(
      { stripeSubscriptionId: "sub_grace" },
      { status: "past_due", graceUntil: new Date(now.getTime() + offset).toISOString() },
    );
    const [summary] = await store.list("u");
    const html = readFileSync(new URL("../src/dashboard/ui.html", import.meta.url), "utf8");
    const billingSource = html.slice(html.indexOf("function renderBillingSummary("), html.indexOf("function renderDestinationHealth("));
    const statusSource = html.slice(html.indexOf("function billingStatusLabel("), html.indexOf("function openSignupPlan("));
    const nodes = Object.fromEntries(
      ["billing-summary", "x-usage-summary", "x-link-pack-btn", "billing-portal-btn", "billing-grace-banner"]
        .map((id) => [id, { style: { display: "" }, textContent: "" }]),
    );
    const render = new Function("document", "activeKey", billingSource + statusSource + "; return renderBillingSummary;")(
      { getElementById: (id: string) => nodes[id] }, "id:" + key.id,
    ) as (billing: unknown, connections: unknown[]) => void;
    render(summary, []);
    const check = await store.checkPublishAttempt(key.id, "bluesky");
    expect(check.ok).toBe(allowed);
    expect(nodes["billing-grace-banner"]?.style.display).toBe("block");
    const message = nodes["billing-grace-banner"]?.textContent;
    if (allowed) {
      expect(message).toContain("publishes still work");
      expect(message).not.toContain("paused");
    } else {
      expect(check).toMatchObject({ code: "billing_inactive" });
      expect(message).toContain("Publishing is paused");
      expect(message).toContain("Manage billing");
      expect(message).not.toContain("publishes still work");
    }
  });
});

// These round-trips (write graceUntil -> read back -> evaluate) are the path the
// existing billingHasGraceRemaining unit tests never exercised — graceUntil was
// silently stripped on read, so the dunning grace window was dead end-to-end.

describe("payment grace window — memory store, end-to-end", () => {
  it("allows publishing while past_due and inside the grace window", async () => {
    const store = createMemoryApiKeyStore();
    const created = await store.create("k", "u", { billing: stripeBuilder });
    const n = await store.updateBillingForStripeReference(
      { stripeSubscriptionId: "sub_grace" },
      { status: "past_due", graceUntil: future() },
    );
    expect(n).toBe(1);
    await expect(
      store.checkPublishAttempt(created.id, "x"),
    ).resolves.toMatchObject({ ok: true });
  });

  it("blocks once the grace window has elapsed", async () => {
    const store = createMemoryApiKeyStore();
    const created = await store.create("k", "u", { billing: stripeBuilder });
    await store.updateBillingForStripeReference(
      { stripeSubscriptionId: "sub_grace" },
      { status: "past_due", graceUntil: past() },
    );
    await expect(
      store.checkPublishAttempt(created.id, "x"),
    ).resolves.toMatchObject({ ok: false, code: "billing_inactive" });
  });

  it("clears the grace timestamp when the key recovers to active", async () => {
    const store = createMemoryApiKeyStore();
    await store.create("k", "u", { billing: stripeBuilder });
    await store.updateBillingForStripeReference(
      { stripeSubscriptionId: "sub_grace" },
      { status: "past_due", graceUntil: future() },
    );
    await store.updateBillingForStripeReference(
      { stripeSubscriptionId: "sub_grace" },
      { status: "active" },
    );
    const [key] = await store.list("u");
    expect(key.billing.status).toBe("active");
    expect(key.billing.graceUntil).toBeUndefined();
  });
});

describe("payment grace window — file store survives a disk reload", () => {
  it("still honors an open grace window after reopening from disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-grace-"));
    const filePath = join(dir, "api-keys.json");
    try {
      const store = createFileApiKeyStore(filePath);
      const created = await store.create("k", "u", { billing: stripeBuilder });
      await store.updateBillingForStripeReference(
        { stripeSubscriptionId: "sub_grace" },
        { status: "past_due", graceUntil: future() },
      );
      // The on-disk parser (normalizeBillingObject) must keep graceUntil.
      const reopened = createFileApiKeyStore(filePath);
      await expect(
        reopened.checkPublishAttempt(created.id, "x"),
      ).resolves.toMatchObject({ ok: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("clears grace on recovery to active, surviving a disk reload", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-grace-"));
    const filePath = join(dir, "api-keys.json");
    try {
      const store = createFileApiKeyStore(filePath);
      await store.create("k", "u", { billing: stripeBuilder });
      await store.updateBillingForStripeReference(
        { stripeSubscriptionId: "sub_grace" },
        { status: "past_due", graceUntil: future() },
      );
      await store.updateBillingForStripeReference(
        { stripeSubscriptionId: "sub_grace" },
        { status: "active" },
      );
      const [key] = await createFileApiKeyStore(filePath).list("u");
      expect(key.billing.status).toBe("active");
      expect(key.billing.graceUntil).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("payment grace window — Supabase (prod) store", () => {
  function jsonResponse(body: unknown): Response {
    return {
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => "",
    } as unknown as Response;
  }

  function rowWith(billing: Record<string, unknown>) {
    return {
      id: "k1",
      user_id: "u1",
      name: "k",
      key_hash: "h",
      key_fingerprint: "f",
      key_prefix: "spk_xxxxxxxx",
      created_at: "2026-06-15T00:00:00.000Z",
      revoked_at: null,
      billing,
      usage: null,
    };
  }

  function storeFor(
    row: ReturnType<typeof rowWith>,
    onPatch?: (body: { billing: Record<string, unknown> }) => void,
  ) {
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      if (init.method === "PATCH") {
        onPatch?.(JSON.parse(String(init.body)));
        return jsonResponse([row]);
      }
      return jsonResponse([row]);
    }) as unknown as typeof fetch;
    return createSupabaseApiKeyStore({
      url: "https://example.supabase.co",
      serviceRoleKey: "service-role",
      fetchImpl,
    });
  }

  it("allows publishing while past_due and inside the grace window", async () => {
    const store = storeFor(
      rowWith({
        plan: "builder",
        status: "past_due",
        source: "stripe",
        stripeSubscriptionId: "sub_grace",
        graceUntil: future(),
        updatedAt: "2026-06-15T00:00:00.000Z",
      }),
    );
    await expect(
      store.checkPublishAttempt("k1", "x"),
    ).resolves.toMatchObject({ ok: true });
  });

  it("pauses a canceled key on Free and keeps unpaid keys blocked", async () => {
    const canceled = storeFor(
      rowWith({
        plan: "builder",
        status: "canceled",
        source: "stripe",
        stripeSubscriptionId: "sub_grace",
        checkoutSessionId: "cs_grace",
        updatedAt: "2026-06-15T00:00:00.000Z",
      }),
    );
    await expect(canceled.checkPublishAttempt("k1", "x")).resolves.toMatchObject({
      ok: false,
      status: 402,
      code: "plan_limit_exceeded",
      message: "Your subscription has ended. Choose a plan to keep publishing.",
      entitlements: { plan: "free", monthlyPublishLimit: 0, platformTypeLimit: 0, engagement: false },
    });
    const unpaid = storeFor(
      rowWith({
        plan: "builder",
        status: "unpaid",
        source: "stripe",
        stripeSubscriptionId: "sub_grace",
        updatedAt: "2026-06-15T00:00:00.000Z",
      }),
    );
    await expect(unpaid.checkPublishAttempt("k1", "x")).resolves.toMatchObject({
      ok: false,
      code: "billing_inactive",
    });
  });

  it("blocks once the grace window has elapsed", async () => {
    const store = storeFor(
      rowWith({
        plan: "builder",
        status: "past_due",
        source: "stripe",
        stripeSubscriptionId: "sub_grace",
        graceUntil: past(),
        updatedAt: "2026-06-15T00:00:00.000Z",
      }),
    );
    await expect(
      store.checkPublishAttempt("k1", "x"),
    ).resolves.toMatchObject({ ok: false, code: "billing_inactive" });
  });

  it("clears the grace timestamp when the key recovers to active", async () => {
    let patched: { billing: Record<string, unknown> } | undefined;
    const store = storeFor(
      rowWith({
        plan: "builder",
        status: "past_due",
        source: "stripe",
        stripeSubscriptionId: "sub_grace",
        graceUntil: future(),
        updatedAt: "2026-06-15T00:00:00.000Z",
      }),
      (body) => {
        patched = body;
      },
    );
    await store.updateBillingForStripeReference(
      { stripeSubscriptionId: "sub_grace" },
      { status: "active" },
    );
    expect(patched?.billing.status).toBe("active");
    expect(patched?.billing.graceUntil).toBeUndefined();
  });
});
