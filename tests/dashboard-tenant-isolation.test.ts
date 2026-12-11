import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createJobsRouter } from "../src/dashboard/routes/jobs.js";
import { log, logStore } from "../src/dashboard/routes/logs.js";
import { createMemoryApiKeyStore } from "../src/lib/api-key-store.js";
import type { BillingClient } from "../src/lib/billing.js";
import { createMemoryBillingEventStore } from "../src/lib/billing-event-store.js";
import {
  createMemoryRuntimeStore,
  type RuntimeStore,
} from "../src/lib/runtime-store.js";
import { createSupabaseRuntimeStore } from "../src/lib/supabase-runtime-store.js";
import { createTestAdapter } from "./helpers.js";

const OPERATOR_KEY = "operator-static-key";
const SUPABASE_URL = "https://project.supabase.co";
const SESSIONS: Record<string, string> = {
  "eyJ.session-a": "user_a",
  "eyJ.session-b": "user_b",
};
const B_DISCORD_WEBHOOK = "https://discord.com/api/webhooks/42/b-secret-token";

type JobRow = Record<string, unknown> & { id: string; text: string };

/** Supabase Auth stub: maps a session JWT to its user, like /auth/v1/user. */
function stubSupabaseAuth() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === `${SUPABASE_URL}/auth/v1/user`) {
        const bearer = (new Headers(init?.headers).get("authorization") ?? "")
          .replace(/^Bearer /, "");
        const userId = SESSIONS[bearer];
        return userId
          ? Response.json({ id: userId })
          : new Response("{}", { status: 401 });
      }
      return new Response("{}", { status: 404 });
    }),
  );
}

async function fixture(
  runtimeStore: RuntimeStore = createMemoryRuntimeStore(),
  appOptions: Partial<Parameters<typeof createApp>[0]> = {},
) {
  stubSupabaseAuth();
  const apiKeyStore = createMemoryApiKeyStore();
  const keyA = await apiKeyStore.create("A primary", "user_a");
  const keyA2 = await apiKeyStore.create("A second", "user_a");
  const keyB = await apiKeyStore.create("B free signup", "user_b");
  // A stored key with no owner, like the comp keys /internal/billing/provision
  // emails to leads. It has a durable record id, so it is a customer key: no
  // owner user must never be read as "operator".
  const comp = await apiKeyStore.create(
    "Stripe customer lead@example.com",
    undefined,
    {
      billing: {
        plan: "starter",
        status: "active",
        source: "internal",
        updatedAt: "2026-09-01T00:00:00.000Z",
      },
    },
  );
  const billingEventStore = createMemoryBillingEventStore();
  const app = createApp({
    apiKeys: [OPERATOR_KEY],
    adapter: createTestAdapter(),
    apiKeyStore,
    runtimeStore,
    billingEventStore,
    publicConfig: { supabaseUrl: SUPABASE_URL },
    supabaseServiceRoleKey: "service-role-key",
    ...appOptions,
  });
  return {
    app,
    apiKeyStore,
    runtimeStore,
    billingEventStore,
    keyA,
    keyA2,
    keyB,
    comp,
  };
}

async function seedJobs(
  runtimeStore: RuntimeStore,
  ids: { a: string; a2: string; b: string; comp: string },
) {
  const aScheduled = await runtimeStore.createPendingPublish(
    {
      accountId: "conn_a_linkedin",
      connectionId: "conn_a_linkedin",
      platform: "linkedin",
      text: "A unreleased product launch",
      mediaUrls: ["https://cdn.example.com/a-launch.png"],
      scheduledAt: "2030-01-01T00:00:00.000Z",
    },
    { apiKeyId: ids.a, publishUseReceipt: "receipt_a" },
  );
  await runtimeStore.markPublishScheduled?.(aScheduled.id);
  const aSecond = await runtimeStore.createPendingPublish(
    { accountId: "conn_a_bluesky", platform: "bluesky", text: "A second-key post" },
    { apiKeyId: ids.a2 },
  );
  const bJob = await runtimeStore.createPendingPublish(
    { accountId: B_DISCORD_WEBHOOK, platform: "discord", text: "B private announcement" },
    { apiKeyId: ids.b, publishUseReceipt: "receipt_b" },
  );
  await runtimeStore.markPublishFailed(bJob.id, new Error("B internal failure detail"));
  const compJob = await runtimeStore.createPendingPublish(
    { accountId: "conn_comp_bluesky", platform: "bluesky", text: "Comp lead post" },
    { apiKeyId: ids.comp },
  );
  const legacy = await runtimeStore.createPendingPublish({
    accountId: "acct_legacy",
    platform: "instagram",
    text: "Unowned legacy job",
  });
  return { aScheduled, aSecond, bJob, compJob, legacy };
}

function texts(body: { jobs: JobRow[] }): string[] {
  return body.jobs.map((job) => job.text).sort();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  logStore.length = 0;
});

describe("GET /dashboard/api/jobs tenant isolation", () => {
  it("returns only the caller's own jobs to a stored customer key", async () => {
    const h = await fixture();
    const seeded = await seedJobs(h.runtimeStore, {
      a: h.keyA.id,
      a2: h.keyA2.id,
      b: h.keyB.id,
      comp: h.comp.id,
    });

    const asB = await request(h.app)
      .get("/dashboard/api/jobs?limit=200")
      .set("x-api-key", h.keyB.key)
      .expect(200);
    expect(asB.body.jobs.map((job: JobRow) => job.id)).toEqual([seeded.bJob.id]);
    const bText = JSON.stringify(asB.body);
    expect(bText).not.toContain("A unreleased product launch");
    expect(bText).not.toContain("conn_a_linkedin");
    expect(bText).not.toContain(h.keyA.id);
    expect(bText).not.toContain("Unowned legacy job");
    expect(bText).not.toContain("Comp lead post");

    const asA = await request(h.app)
      .get("/dashboard/api/jobs")
      .set("x-api-key", h.keyA.key)
      .expect(200);
    expect(texts(asA.body)).toEqual(["A unreleased product launch"]);
    expect(asA.body.jobs[0]).toMatchObject({
      id: seeded.aScheduled.id,
      status: "scheduled",
      scheduledAt: "2030-01-01T00:00:00.000Z",
      apiKeyId: h.keyA.id,
      mediaUrls: ["https://cdn.example.com/a-launch.png"],
    });
    const aText = JSON.stringify(asA.body);
    expect(aText).not.toContain(B_DISCORD_WEBHOOK);
    expect(aText).not.toContain("B private announcement");
    expect(aText).not.toContain("B internal failure detail");
  });

  it("keeps the replay request and usage receipt server-side for customers", async () => {
    const h = await fixture();
    await seedJobs(h.runtimeStore, {
      a: h.keyA.id,
      a2: h.keyA2.id,
      b: h.keyB.id,
      comp: h.comp.id,
    });

    const asA = await request(h.app)
      .get("/dashboard/api/jobs")
      .set("x-api-key", h.keyA.key)
      .expect(200);
    for (const job of asA.body.jobs as JobRow[]) {
      expect(job).not.toHaveProperty("originalRequest");
      expect(job).not.toHaveProperty("publishUseReceipt");
    }
    expect(JSON.stringify(asA.body)).not.toContain("receipt_a");
  });

  it("shows a signed-in owner every key they own, and nobody else's", async () => {
    const h = await fixture();
    await seedJobs(h.runtimeStore, {
      a: h.keyA.id,
      a2: h.keyA2.id,
      b: h.keyB.id,
      comp: h.comp.id,
    });
    const listJobs = vi.spyOn(h.runtimeStore, "listJobs");

    const owner = await request(h.app)
      .get("/dashboard/api/jobs")
      .set("x-api-key", `id:${h.keyA2.id}`)
      .set("authorization", "Bearer eyJ.session-a")
      .expect(200);
    expect(texts(owner.body)).toEqual([
      "A second-key post",
      "A unreleased product launch",
    ]);
    expect(listJobs).toHaveBeenLastCalledWith(
      50,
      expect.arrayContaining([h.keyA.id, h.keyA2.id]),
    );
    expect(listJobs.mock.lastCall?.[1]).toHaveLength(2);

    // B's session cannot select A's key, so it never reaches the store.
    listJobs.mockClear();
    await request(h.app)
      .get("/dashboard/api/jobs")
      .set("x-api-key", `id:${h.keyA.id}`)
      .set("authorization", "Bearer eyJ.session-b")
      .expect(401);
    expect(listJobs).not.toHaveBeenCalled();

    const bSession = await request(h.app)
      .get("/dashboard/api/jobs")
      .set("x-api-key", `id:${h.keyB.id}`)
      .set("authorization", "Bearer eyJ.session-b")
      .expect(200);
    expect(texts(bSession.body)).toEqual(["B private announcement"]);
  });

  it("preserves the operator's global view for a static key", async () => {
    const h = await fixture();
    const seeded = await seedJobs(h.runtimeStore, {
      a: h.keyA.id,
      a2: h.keyA2.id,
      b: h.keyB.id,
      comp: h.comp.id,
    });
    const listJobs = vi.spyOn(h.runtimeStore, "listJobs");

    const operator = await request(h.app)
      .get("/dashboard/api/jobs?limit=200")
      .set("x-api-key", OPERATOR_KEY)
      .expect(200);
    expect(listJobs).toHaveBeenLastCalledWith(200);
    expect(texts(operator.body)).toEqual([
      "A second-key post",
      "A unreleased product launch",
      "B private announcement",
      "Comp lead post",
      "Unowned legacy job",
    ]);
    const scheduled = (operator.body.jobs as JobRow[]).find(
      (job) => job.id === seeded.aScheduled.id,
    );
    expect(scheduled).toMatchObject({
      publishUseReceipt: "receipt_a",
      originalRequest: expect.objectContaining({ connectionId: "conn_a_linkedin" }),
    });
  });

  it("scopes an ownerless stored key to its own jobs, like any customer key", async () => {
    const h = await fixture();
    const seeded = await seedJobs(h.runtimeStore, {
      a: h.keyA.id,
      a2: h.keyA2.id,
      b: h.keyB.id,
      comp: h.comp.id,
    });
    const listJobs = vi.spyOn(h.runtimeStore, "listJobs");

    const asComp = await request(h.app)
      .get("/dashboard/api/jobs")
      .set("x-api-key", h.comp.key)
      .expect(200);
    expect(listJobs).toHaveBeenLastCalledWith(50, [h.comp.id]);
    expect(asComp.body.jobs.map((job: JobRow) => job.id)).toEqual([
      seeded.compJob.id,
    ]);
    const compText = JSON.stringify(asComp.body);
    expect(compText).not.toContain("A unreleased product launch");
    expect(compText).not.toContain("B private announcement");
    expect(compText).not.toContain("Unowned legacy job");
  });

  it("answers an empty scope with no jobs instead of the global list", async () => {
    const runtimeStore = createMemoryRuntimeStore();
    await runtimeStore.createPendingPublish(
      { accountId: "acct", platform: "instagram", text: "Someone's post" },
      { apiKeyId: "key_someone" },
    );
    const listJobs = vi.spyOn(runtimeStore, "listJobs");
    // No operator fingerprint and no durable key: nothing to scope to.
    const app = express();
    app.use("/jobs", createJobsRouter(runtimeStore));

    const response = await request(app).get("/jobs").expect(200);
    expect(response.body.jobs).toEqual([]);
    expect(listJobs).not.toHaveBeenCalled();

    await expect(runtimeStore.listJobs(50, [])).resolves.toEqual([]);
    await expect(runtimeStore.listJobs(50, ["key_other"])).resolves.toEqual([]);
    await expect(runtimeStore.listJobs(50, ["key_someone"])).resolves.toHaveLength(1);
    await expect(runtimeStore.listJobs(50)).resolves.toHaveLength(1);
  });

  it("filters the Supabase publish_jobs read by the caller's key ids", async () => {
    const calls: URL[] = [];
    const supabaseFetch = vi.fn(async (url: string | URL | Request) => {
      calls.push(new URL(String(url)));
      return Response.json([]);
    });
    const runtimeStore = createSupabaseRuntimeStore({
      url: SUPABASE_URL,
      serviceRoleKey: "service-role-key",
      fetchImpl: supabaseFetch as unknown as typeof fetch,
    });
    const h = await fixture(runtimeStore);

    await request(h.app)
      .get("/dashboard/api/jobs?limit=25")
      .set("x-api-key", h.keyB.key)
      .expect(200);
    const customerRead = calls.at(-1)!;
    expect(customerRead.pathname).toBe("/rest/v1/publish_jobs");
    expect(customerRead.searchParams.get("api_key_id")).toBe(
      `in.("${h.keyB.id}")`,
    );
    expect(customerRead.searchParams.get("order")).toBe("created_at.desc");
    expect(customerRead.searchParams.get("limit")).toBe("25");

    await request(h.app)
      .get("/dashboard/api/jobs")
      .set("x-api-key", `id:${h.keyA.id}`)
      .set("authorization", "Bearer eyJ.session-a")
      .expect(200);
    const ownerFilter = calls.at(-1)!.searchParams.get("api_key_id") ?? "";
    expect(ownerFilter.startsWith("in.(")).toBe(true);
    expect(ownerFilter).toContain(`"${h.keyA.id}"`);
    expect(ownerFilter).toContain(`"${h.keyA2.id}"`);
    expect(ownerFilter).not.toContain(h.keyB.id);

    await request(h.app)
      .get("/dashboard/api/jobs")
      .set("x-api-key", h.comp.key)
      .expect(200);
    expect(calls.at(-1)!.searchParams.getAll("api_key_id")).toEqual([
      `in.("${h.comp.id}")`,
    ]);

    await request(h.app)
      .get("/dashboard/api/jobs")
      .set("x-api-key", OPERATOR_KEY)
      .expect(200);
    expect(calls.at(-1)!.searchParams.has("api_key_id")).toBe(false);
  });
});

describe("Supabase runtime store owner filters", () => {
  function recordingStore() {
    const calls: URL[] = [];
    const store = createSupabaseRuntimeStore({
      url: SUPABASE_URL,
      serviceRoleKey: "service-role-key",
      fetchImpl: (async (url: string | URL | Request) => {
        calls.push(new URL(String(url)));
        return Response.json([]);
      }) as typeof fetch,
    });
    return { calls, store };
  }

  it("quotes and encodes every owner id so none can widen or split the filter", async () => {
    const { calls, store } = recordingStore();
    const hostile = 'x",y)&api_key_id=not.is.null&select=*#';
    await store.listJobs(10, ["key_a", "key,b", hostile]);

    const url = calls[0]!;
    expect(url.searchParams.getAll("api_key_id")).toEqual([
      'in.("key_a","key,b","x\\",y)&api_key_id=not.is.null&select=*#")',
    ]);
    expect(url.searchParams.getAll("select")).toEqual(["*"]);
    expect(url.hash).toBe("");
    expect(url.searchParams.get("limit")).toBe("10");
  });

  it("never issues an unscoped read for an empty owner list", async () => {
    const { calls, store } = recordingStore();
    await expect(store.listJobs(50, [])).resolves.toEqual([]);
    await expect(store.listPosts(50, [])).resolves.toEqual([]);
    expect(calls).toEqual([]);

    await store.listPosts(50, ["key_a"]);
    expect(calls[0]!.searchParams.get("api_key_id")).toBe('in.("key_a")');
    await store.listJobs(5);
    expect(calls[1]!.searchParams.has("api_key_id")).toBe(false);
  });
});

describe("operator-only dashboard diagnostics", () => {
  it("hides the Stripe billing webhook ledger from customer keys", async () => {
    const h = await fixture();
    await h.billingEventStore.startProcessing({
      eventId: "evt_other_customer_checkout",
      type: "checkout.session.completed",
    });
    await h.billingEventStore.markFailed(
      "evt_other_customer_checkout",
      new Error("Internal failure for cus_other"),
    );

    for (const customer of [
      (r: request.Test) => r.set("x-api-key", h.keyB.key),
      (r: request.Test) => r.set("x-api-key", h.comp.key),
      (r: request.Test) =>
        r
          .set("x-api-key", `id:${h.keyA.id}`)
          .set("authorization", "Bearer eyJ.session-a"),
    ]) {
      const denied = await customer(
        request(h.app).get("/dashboard/api/billing-events"),
      ).expect(403);
      expect(denied.body).toEqual({
        ok: false,
        error: { code: "forbidden", message: "Operator key required." },
      });
      expect(JSON.stringify(denied.body)).not.toContain("evt_other");
    }

    const operator = await request(h.app)
      .get("/dashboard/api/billing-events")
      .set("x-api-key", OPERATOR_KEY)
      .expect(200);
    expect(operator.body.events).toEqual([
      expect.objectContaining({
        eventId: "evt_other_customer_checkout",
        status: "failed",
        errorMessage: expect.stringContaining("cus_other"),
      }),
    ]);
  });

  it("gates billing events even when no billing event store is mounted", async () => {
    // Routers mounted directly, without createApp's default store.
    const { createDashboardRouter } = await import("../src/dashboard/index.js");
    const apiKeyStore = createMemoryApiKeyStore();
    const customer = await apiKeyStore.create("Free", "user_free");
    const app = express();
    app.use((req, _res, next) => {
      req.apiKeyFingerprint = "fp_customer";
      req.apiKeyRecordId = customer.id;
      next();
    });
    app.use(
      "/dashboard/api",
      createDashboardRouter(
        createTestAdapter(),
        apiKeyStore,
        createMemoryRuntimeStore(),
        (await import("../src/lib/connections-store.js")).createMemoryConnectionsStore(),
      ),
    );
    const denied = await request(app).get("/dashboard/api/billing-events").expect(403);
    expect(denied.body.error.code).toBe("forbidden");
  });

  it("hides the process log from customer keys", async () => {
    const h = await fixture();
    log("error", "provider failure", { accountId: "conn_other", text: "Other tenant draft" });

    for (const customerKey of [h.keyB.key, h.comp.key]) {
      const denied = await request(h.app)
        .get("/dashboard/api/logs")
        .set("x-api-key", customerKey)
        .expect(403);
      expect(denied.body).toEqual({
        ok: false,
        error: { code: "forbidden", message: "Operator key required." },
      });
      expect(JSON.stringify(denied.body)).not.toContain("Other tenant draft");
    }

    const operator = await request(h.app)
      .get("/dashboard/api/logs")
      .set("x-api-key", OPERATOR_KEY)
      .expect(200);
    expect(operator.body.logs).toEqual([
      expect.objectContaining({
        level: "error",
        message: "provider failure",
        meta: { accountId: "conn_other", text: "Other tenant draft" },
      }),
    ]);
  });

  it("lists operator-only sections in the summary only for the operator", async () => {
    const h = await fixture();

    const customer = await request(h.app)
      .get("/dashboard/api/summary")
      .set("x-api-key", h.keyB.key)
      .expect(200);
    expect(customer.body.sections).toEqual([
      "api-keys",
      "connections",
      "channels",
      "posts",
      "jobs",
      "webhooks",
    ]);
    expect(customer.body.billing.keyId).toBe(h.keyB.id);

    const comp = await request(h.app)
      .get("/dashboard/api/summary")
      .set("x-api-key", h.comp.key)
      .expect(200);
    expect(comp.body.sections).toEqual(customer.body.sections);
    expect(comp.body.billing.keyId).toBe(h.comp.id);

    const operator = await request(h.app)
      .get("/dashboard/api/summary")
      .set("x-api-key", OPERATOR_KEY)
      .expect(200);
    expect(operator.body.sections).toEqual([
      "api-keys",
      "connections",
      "channels",
      "posts",
      "jobs",
      "billing-events",
      "webhooks",
      "logs",
    ]);
  });
});

describe("POST /dashboard/api/api-keys billing inheritance", () => {
  async function paidKeyFixture() {
    const h = await fixture();
    const paidA = await h.apiKeyStore.create("A builder", "user_a", {
      billing: {
        plan: "builder",
        status: "active",
        source: "stripe",
        stripeCustomerId: "cus_a",
        stripeSubscriptionId: "sub_a",
        checkoutSessionId: "cs_a",
        updatedAt: "2026-09-01T00:00:00.000Z",
      },
    });
    return { ...h, paidA };
  }

  it("does not copy another user's paid Stripe identity onto the caller's new key", async () => {
    const h = await paidKeyFixture();

    const response = await request(h.app)
      .post("/dashboard/api/api-keys")
      .set("authorization", "Bearer eyJ.session-b")
      .set("x-api-key", h.paidA.key)
      .send({ name: "Cloned from a leaked key" })
      .expect(201);

    expect(response.body.userId).toBe("user_b");
    expect(response.body.billing).toMatchObject({ plan: "free", source: "dashboard" });
    const stored = await h.apiKeyStore.lookup(response.body.key);
    expect(stored?.billing).toMatchObject({ plan: "free", source: "dashboard" });
    expect(stored?.billing.stripeCustomerId).toBeUndefined();
    expect(stored?.billing.stripeSubscriptionId).toBeUndefined();
    expect(stored?.billing.checkoutSessionId).toBeUndefined();
    expect(JSON.stringify(response.body)).not.toMatch(/cus_a|sub_a|cs_a/);
  });

  it("never copies an ownerless key's Stripe identity, so revoking that key cuts the caller off from its customer", async () => {
    const portalCalls: Array<{ customerId: string }> = [];
    const billingClient: BillingClient = {
      async createCheckoutSession() {
        throw new Error("not used");
      },
      async retrieveCheckoutSession() {
        throw new Error("not used");
      },
      async createPortalSession(portalRequest) {
        portalCalls.push({ customerId: portalRequest.customerId });
        return { id: "bps_test", url: "https://billing.stripe.test/session" };
      },
      verifyWebhook() {
        throw new Error("not used");
      },
    };
    const h = await fixture(createMemoryRuntimeStore(), { billingClient });
    // A paid key bought before checkout required sign-in: Stripe ids, no owner.
    const legacyPaid = await h.apiKeyStore.create(
      "Stripe builder legacy@example.com",
      undefined,
      {
        billing: {
          plan: "builder",
          status: "active",
          source: "stripe",
          stripeCustomerId: "cus_legacy",
          stripeSubscriptionId: "sub_legacy",
          checkoutSessionId: "cs_legacy",
          updatedAt: "2026-07-01T00:00:00.000Z",
        },
      },
    );
    // The key itself reaches its own customer's portal.
    await request(h.app)
      .post("/v1/billing/portal")
      .set("x-api-key", legacyPaid.key)
      .send({})
      .expect(201);
    expect(portalCalls).toEqual([{ customerId: "cus_legacy" }]);
    portalCalls.length = 0;

    const created = await request(h.app)
      .post("/dashboard/api/api-keys")
      .set("authorization", "Bearer eyJ.session-b")
      .set("x-api-key", legacyPaid.key)
      .send({ name: "Copied from an ownerless key" })
      .expect(201);
    expect(created.body.userId).toBe("user_b");
    expect(created.body.billing).toMatchObject({ plan: "free", source: "dashboard" });
    expect(JSON.stringify(created.body)).not.toMatch(/cus_legacy|sub_legacy|cs_legacy/);
    const stored = await h.apiKeyStore.lookup(created.body.key);
    expect(stored?.billing).toMatchObject({ plan: "free", source: "dashboard" });
    expect(stored?.billing.stripeCustomerId).toBeUndefined();
    expect(stored?.billing.stripeSubscriptionId).toBeUndefined();
    expect(stored?.billing.checkoutSessionId).toBeUndefined();

    // The operator revokes the leaked key. Nothing of its billing survives.
    await expect(h.apiKeyStore.revoke(legacyPaid.id)).resolves.toBe(true);
    await request(h.app)
      .get("/dashboard/api/summary")
      .set("x-api-key", legacyPaid.key)
      .expect(401);
    const summary = await request(h.app)
      .get("/dashboard/api/summary")
      .set("x-api-key", created.body.key)
      .expect(200);
    expect(summary.body.billing.billing).toMatchObject({
      plan: "free",
      source: "dashboard",
    });
    expect(JSON.stringify(summary.body)).not.toMatch(/cus_legacy|sub_legacy/);
    const portal = await request(h.app)
      .post("/v1/billing/portal")
      .set("x-api-key", created.body.key)
      .send({})
      .expect(400);
    expect(portal.body.error.code).toBe("invalid_request");
    expect(portalCalls).toEqual([]);
  });

  it("does not pass an ownerless comp key's plan to a signed-in caller's new key", async () => {
    const h = await fixture();

    const response = await request(h.app)
      .post("/dashboard/api/api-keys")
      .set("authorization", "Bearer eyJ.session-b")
      .set("x-api-key", h.comp.key)
      .send({ name: "From a comp key" })
      .expect(201);

    expect(response.body.userId).toBe("user_b");
    const stored = await h.apiKeyStore.lookup(response.body.key);
    expect(stored?.billing).toMatchObject({ plan: "free", source: "dashboard" });
  });

  it("keeps presented-key inheritance in single-tenant mode, where no key has an owner", async () => {
    const apiKeyStore = createMemoryApiKeyStore();
    const paid = await apiKeyStore.create("Solo builder", undefined, {
      billing: {
        plan: "builder",
        status: "active",
        source: "stripe",
        stripeCustomerId: "cus_solo",
        stripeSubscriptionId: "sub_solo",
        updatedAt: "2026-09-01T00:00:00.000Z",
      },
    });
    // No Supabase auth configured: the dashboard has no users.
    const app = createApp({
      apiKeys: [OPERATOR_KEY],
      adapter: createTestAdapter(),
      apiKeyStore,
    });

    const response = await request(app)
      .post("/dashboard/api/api-keys")
      .set("x-api-key", paid.key)
      .send({ name: "Solo second key" })
      .expect(201);

    expect(response.body.userId).toBeUndefined();
    const stored = await apiKeyStore.lookup(response.body.key);
    expect(stored?.billing).toMatchObject({
      plan: "builder",
      source: "stripe",
      stripeCustomerId: "cus_solo",
      stripeSubscriptionId: "sub_solo",
    });
  });

  it("still inherits the owner's paid plan when the owner creates another key", async () => {
    const h = await paidKeyFixture();

    const response = await request(h.app)
      .post("/dashboard/api/api-keys")
      .set("authorization", "Bearer eyJ.session-a")
      .set("x-api-key", `id:${h.paidA.id}`)
      .send({ name: "Owner's extra key" })
      .expect(201);

    expect(response.body.userId).toBe("user_a");
    const stored = await h.apiKeyStore.lookup(response.body.key);
    expect(stored?.billing).toMatchObject({
      plan: "builder",
      status: "active",
      source: "stripe",
      stripeCustomerId: "cus_a",
      stripeSubscriptionId: "sub_a",
    });
  });
});

describe("customer dashboard UI and operator-only sections", () => {
  const html = readFileSync(
    new URL("../src/dashboard/ui.html", import.meta.url),
    "utf8",
  );

  it("never requests an operator-only endpoint, so a customer key cannot render a 403", () => {
    const requested = new Set(
      [...html.matchAll(/\/dashboard\/api\/([a-z-]+)/g)].map((match) => match[1]),
    );
    expect(requested.size).toBeGreaterThan(0);
    expect(requested.has("billing-events")).toBe(false);
    expect(requested.has("logs")).toBe(false);
    // The summary's section list is informational; the UI must not build
    // navigation from it, or hiding a section would leave a dead tab.
    expect(html).not.toMatch(/\.sections\b/);
  });

  it("offers only customer sections in the dashboard navigation", () => {
    const nav = [
      ...html.matchAll(/class="nav-item[^"]*"\s+data-section="([a-z-]+)"/g),
    ].map((match) => match[1]);
    expect(nav).toEqual(["publish", "accounts", "keys", "posts", "inbox", "help"]);
  });
});
