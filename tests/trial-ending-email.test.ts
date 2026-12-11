import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  createMemoryApiKeyStore,
  fingerprintApiKey,
  type ApiKeyStore,
  type TrialKeyCandidate,
} from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import {
  canonicalEmail,
  createMemoryLifecycleEmailStore,
  createSupabaseLifecycleEmailStore,
  lifecycleClaimRowId,
  lifecycleCompRecipientRowId,
  type LifecycleEmailStore,
} from "../src/lib/lifecycle-email-store.js";
import { verifyUnsubscribeToken } from "../src/lib/lifecycle-unsubscribe.js";
import type { Mailer, SendEmailRequest } from "../src/lib/mailer.js";
import {
  createSupabaseSubjectClassifier,
  createSupabaseUserDirectory,
  hasPaidKey,
  isExcludedEmail,
  parseExclusionList,
  parseTrialEndingEmailMode,
  precheckTrialCandidate,
  runTrialEndingEmailSweep,
  sendModeBlocker,
  startTrialEndingEmailWorker,
  type SubjectClass,
  type TrialEndingEmailOptions,
} from "../src/lib/trial-ending-email.js";
import { createTestAdapter } from "./helpers.js";

const HOUR = 60 * 60 * 1000;
const NOW = new Date("2026-10-01T12:00:00.000Z");
const SECRET = "test-lifecycle-secret-0123456789abcdef";
const POSTAL = "PO Box 1, Honolulu, HI 96801";

type Fixture = {
  apiKeyStore: ApiKeyStore;
  connectionsStore: ReturnType<typeof createMemoryConnectionsStore>;
  lifecycleEmailStore: LifecycleEmailStore;
  sent: SendEmailRequest[];
  mailer: Mailer;
  subjects: Map<string, SubjectClass>;
  users: Map<string, { email?: string; emailConfirmed: boolean }>;
};

function fixture(): Fixture {
  const sent: SendEmailRequest[] = [];
  return {
    apiKeyStore: createMemoryApiKeyStore(),
    connectionsStore: createMemoryConnectionsStore(),
    lifecycleEmailStore: createMemoryLifecycleEmailStore(),
    sent,
    mailer: {
      isConfigured: () => true,
      send: vi.fn(async (request: SendEmailRequest) => {
        sent.push(request);
        return { id: `re_${sent.length}` };
      }),
    },
    subjects: new Map(),
    users: new Map(),
  };
}

function options(
  f: Fixture,
  overrides: Partial<TrialEndingEmailOptions> = {},
): TrialEndingEmailOptions {
  return {
    mode: "send",
    apiKeyStore: f.apiKeyStore,
    connectionsStore: f.connectionsStore,
    lifecycleEmailStore: f.lifecycleEmailStore,
    classifySubjects: async () => new Map(f.subjects),
    resolveUser: async (userId) => f.users.get(userId),
    mailer: f.mailer,
    exclusions: parseExclusionList("owner@gmail.com,@example.org,user-excluded"),
    lifecycleSecret: SECRET,
    postalAddress: POSTAL,
    publicBaseUrl: "https://socialfanout.com",
    now: () => NOW,
    ...overrides,
  };
}

async function addTrialKey(
  f: Fixture,
  input: {
    userId?: string;
    hoursLeft?: number;
    ref?: string;
    connections?: number;
    plan?: "free" | "builder";
    email?: string;
    emailConfirmed?: boolean;
    name?: string;
  } = {},
): Promise<{ id: string; userId: string | undefined }> {
  const userId = "userId" in input ? input.userId : `user-${Math.random().toString(16).slice(2)}`;
  const hoursLeft = input.hoursLeft ?? 60;
  const trialExpiresAt = new Date(NOW.getTime() + hoursLeft * HOUR).toISOString();
  const trialStartedAt = new Date(
    Date.parse(trialExpiresAt) - 7 * 24 * HOUR,
  ).toISOString();
  const created = await f.apiKeyStore.create(input.name ?? "My agent", userId, {
    billing: {
      plan: input.plan ?? "free",
      status: "active",
      source: "dashboard",
      trialStartedAt,
      trialExpiresAt,
    },
    ...(input.ref ? { attribution: { ref: input.ref } } : {}),
  });
  const fingerprint = fingerprintApiKey(created.key);
  for (let index = 0; index < (input.connections ?? 1); index += 1) {
    await f.connectionsStore.create({
      apiKeyId: fingerprint,
      provider: index % 2 === 0 ? "bluesky" : "discord",
      handle: `acct-${index}`,
      credentials: {},
    });
  }
  if (userId) {
    f.users.set(userId, {
      email: input.email ?? `${userId}@customer.test`,
      emailConfirmed: input.emailConfirmed ?? true,
    });
  }
  return { id: created.id, userId };
}

function candidate(overrides: Partial<TrialKeyCandidate> = {}): TrialKeyCandidate {
  return {
    id: "key_1",
    name: "My agent",
    userId: "user-1",
    keyFingerprint: "fp_1",
    billing: {
      plan: "free",
      status: "active",
      source: "dashboard",
      updatedAt: NOW.toISOString(),
      trialStartedAt: new Date(NOW.getTime() - 108 * HOUR).toISOString(),
      trialExpiresAt: new Date(NOW.getTime() + 60 * HOUR).toISOString(),
    },
    ...overrides,
  };
}

describe("trial-ending email eligibility", () => {
  const exclusions = parseExclusionList("owner@gmail.com,user-excluded");

  it.each([
    ["eligible free trial key on day 5", {}, undefined, undefined],
    ["paid plan", { billing: { ...candidate().billing, plan: "builder" as const } }, undefined, "not_free_plan"],
    ["canceled billing", { billing: { ...candidate().billing, status: "canceled" as const } }, undefined, "billing_inactive"],
    ["trial already ended", { billing: { ...candidate().billing, trialExpiresAt: new Date(NOW.getTime() - HOUR).toISOString() } }, undefined, "trial_not_active"],
    ["no trial on the key", { billing: { ...candidate().billing, trialExpiresAt: undefined } }, undefined, "trial_not_active"],
    ["day 4 (more than 72h left)", { billing: { ...candidate().billing, trialExpiresAt: new Date(NOW.getTime() + 73 * HOUR).toISOString() } }, undefined, "outside_day5_window"],
    ["day 6 (48h or less left)", { billing: { ...candidate().billing, trialExpiresAt: new Date(NOW.getTime() + 48 * HOUR).toISOString() } }, undefined, "outside_day5_window"],
    ["key with no owner account", { userId: undefined }, undefined, "no_owner"],
    ["Mark's personal check-in ref", { acquisitionRef: "g1-dm-07" }, undefined, "personal_check_in_ref"],
    ["check-in ref in another case", { acquisitionRef: " G1-DM-7 " }, undefined, "personal_check_in_ref"],
    ["owner subject", {}, "owner" as const, "owner_or_test_subject"],
    ["test subject", {}, "test" as const, "owner_or_test_subject"],
    ["excluded user id", { userId: "USER-EXCLUDED" }, undefined, "excluded_user"],
    ["key without fingerprint", { keyFingerprint: undefined }, undefined, "no_fingerprint"],
  ])("%s", (_label, overrides, subjectClass, expected) => {
    expect(
      precheckTrialCandidate(candidate(overrides), {
        now: NOW,
        exclusions,
        ...(subjectClass ? { subjectClass } : {}),
      }),
    ).toBe(expected);
  });

  it("still sends to UNKNOWN, external and other g1 refs", () => {
    for (const subjectClass of ["UNKNOWN", "external"] as const) {
      expect(
        precheckTrialCandidate(candidate({ acquisitionRef: "g1-trial-email" }), {
          now: NOW,
          exclusions,
          subjectClass,
        }),
      ).toBeUndefined();
    }
  });

  it("parses the exclusion list and always excludes internal domains", () => {
    const list = parseExclusionList(" Owner@Gmail.com, @agency.io  abc-123 ");
    expect([...list.emails]).toEqual(["owner@gmail.com"]);
    expect(list.domains).toEqual(
      new Set(["socialfanout.com", "musenexus.studio", "agency.io"]),
    );
    expect([...list.userIds]).toEqual(["abc-123"]);
  });

  it("matches plus-addressed and Gmail dot aliases of an excluded address", () => {
    const list = parseExclusionList("Owner@Gmail.com, lead+crm@agency.io");
    for (const alias of [
      "owner@gmail.com",
      "owner+sftest@gmail.com",
      "o.wner@gmail.com",
      "O.W.N.E.R+x@googlemail.com",
      "lead@agency.io",
      "lead+other@agency.io",
    ]) {
      expect(isExcludedEmail(alias, list), alias).toBe(true);
    }
    expect(isExcludedEmail("owner2@gmail.com", list)).toBe(false);
    // Dots are only folded for Gmail, where they do not change the mailbox.
    expect(isExcludedEmail("le.ad@agency.io", list)).toBe(false);
    expect(canonicalEmail(" First.Last+tag@GoogleMail.com ")).toBe("firstlast@gmail.com");
    expect(canonicalEmail("first.last+tag@example.com")).toBe("first.last@example.com");
    expect(canonicalEmail("+tag@example.com")).toBe("+tag@example.com");
    expect(canonicalEmail("not-an-email")).toBe("not-an-email");
  });

  it("treats past_due paid keys as paying and canceled ones as not", () => {
    const base = {
      id: "k",
      name: "k",
      key: "spk_x",
      keyPrefix: "spk_x",
      selectionReady: true,
      createdAt: NOW.toISOString(),
      usage: { periodStart: NOW.toISOString(), publishAttempts: 0, platformTypes: [], updatedAt: NOW.toISOString() },
      entitlements: { plan: "builder" as const, monthlyPublishLimit: 3000, platformTypeLimit: 13, engagement: false },
    };
    expect(hasPaidKey([{ ...base, billing: { plan: "builder", status: "past_due", source: "stripe", updatedAt: "" } }])).toBe(true);
    // Unpaid still has a card and a subscription; it is not an upgrade lead.
    expect(hasPaidKey([{ ...base, billing: { plan: "builder", status: "unpaid", source: "stripe", updatedAt: "" } }])).toBe(true);
    expect(hasPaidKey([{ ...base, billing: { plan: "builder", status: "canceled", source: "stripe", updatedAt: "" } }])).toBe(false);
    expect(hasPaidKey([{ ...base, billing: { plan: "free", status: "active", source: "dashboard", updatedAt: "" } }])).toBe(false);
  });
});

describe("trial-ending email sweep", () => {
  it("sends exactly one email to each eligible key and skips the rest with a reason", async () => {
    const f = fixture();
    const eligible = await addTrialKey(f, { name: "Launch bot" });
    await addTrialKey(f, { connections: 0 });
    await addTrialKey(f, { ref: "g1-dm-3" });
    await addTrialKey(f, { hoursLeft: 100 });
    await addTrialKey(f, { hoursLeft: 30 });
    await addTrialKey(f, { email: "owner@gmail.com" });
    await addTrialKey(f, { email: "team@musenexus.studio" });
    await addTrialKey(f, { email: "someone@example.org" });
    await addTrialKey(f, { emailConfirmed: false });
    await addTrialKey(f, { userId: "user-excluded" });
    await addTrialKey(f, { userId: undefined });
    const owner = await addTrialKey(f);
    f.subjects.set(owner.id, "owner");
    const paying = await addTrialKey(f);
    await f.apiKeyStore.create("Paid", paying.userId, {
      billing: { plan: "builder", status: "active", source: "stripe" },
    });
    const optedOut = await addTrialKey(f);
    await f.lifecycleEmailStore.optOut({ userId: optedOut.userId!, source: "link" });

    const summary = await runTrialEndingEmailSweep(options(f));

    expect(summary.sent).toBe(1);
    expect(summary.failed).toBe(0);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0].to).toBe(`${eligible.userId}@customer.test`);
    expect(f.sent[0].subject).toBe("Your Social Fanout trial ends Oct 4");
    expect(f.sent[0].text).toContain('"Launch bot"');
    expect(f.sent[0].replyTo).toBe("hello@socialfanout.com");
    expect(f.sent[0].headers?.["List-Unsubscribe-Post"]).toBe(
      "List-Unsubscribe=One-Click",
    );
    // Keys outside the 48-72h window are never even listed.
    expect(summary.candidates).toBe(12);
    expect(summary.skipped).toEqual({
      no_connections: 1,
      personal_check_in_ref: 1,
      excluded_email: 3,
      no_confirmed_email: 1,
      excluded_user: 1,
      no_owner: 1,
      owner_or_test_subject: 1,
      user_has_paid_key: 1,
      opted_out: 1,
    });

    const token = new URL(
      f.sent[0].headers!["List-Unsubscribe"].slice(1, -1),
    ).searchParams.get("token");
    expect(verifyUnsubscribeToken(token, SECRET)).toEqual({
      userId: eligible.userId,
      apiKeyId: eligible.id,
    });
  });

  it("is idempotent across repeated ticks and a restarted worker", async () => {
    const f = fixture();
    await addTrialKey(f);
    await runTrialEndingEmailSweep(options(f));
    const second = await runTrialEndingEmailSweep(options(f));
    // A "restart" is a new worker over the same durable ledger.
    const restarted = await runTrialEndingEmailSweep(
      options(f, { now: () => new Date(NOW.getTime() + 5 * HOUR) }),
    );
    expect(f.sent).toHaveLength(1);
    expect(second.skipped.already_claimed).toBe(1);
    expect(restarted.skipped.already_claimed).toBe(1);
  });

  it("sends once when two instances race over the same ledger", async () => {
    const f = fixture();
    for (let index = 0; index < 5; index += 1) await addTrialKey(f);
    const results = await Promise.all([
      runTrialEndingEmailSweep(options(f)),
      runTrialEndingEmailSweep(options(f)),
      runTrialEndingEmailSweep(options(f)),
    ]);
    expect(f.sent).toHaveLength(5);
    expect(new Set(f.sent.map((email) => email.to)).size).toBe(5);
    expect(results.reduce((total, result) => total + result.sent, 0)).toBe(5);
  });

  it("does not retry a failed send and records the failure", async () => {
    const f = fixture();
    const key = await addTrialKey(f);
    f.mailer.send = vi.fn(async () => {
      throw new Error("Resend send failed: 500 upstream");
    });
    const first = await runTrialEndingEmailSweep(options(f));
    const second = await runTrialEndingEmailSweep(options(f));
    expect(first.failed).toBe(1);
    expect(second.skipped.already_claimed).toBe(1);
    expect(f.mailer.send).toHaveBeenCalledTimes(1);
    const store = f.lifecycleEmailStore as ReturnType<typeof createMemoryLifecycleEmailStore>;
    expect(store.outcomes()).toEqual([
      {
        kind: "trial_ending_day5",
        apiKeyId: key.id,
        status: "failed",
        reason: "Resend send failed: 500 upstream",
      },
    ]);
  });

  it("quotes list prices and the plan-picker link without asking Stripe about any promotion", async () => {
    const f = fixture();
    await addTrialKey(f);
    await runTrialEndingEmailSweep(options(f));
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0].text).toContain(
      "Pick a plan:\nhttps://socialfanout.com/signup?ref=g1-trial-email\n",
    );
    expect(f.sent[0].text).toContain("Builder, $5.99/month:");
    expect(f.sent[0].text).toContain("Pro, $7.99/month:");
    expect(f.sent[0].text).not.toContain("RIDEORDIE");
    expect(f.sent[0].text).not.toContain("promo=");
    expect(f.sent[0].text).not.toContain("$19");
  });

  it("keeps going when one candidate's lookup fails", async () => {
    const f = fixture();
    const broken = await addTrialKey(f);
    await addTrialKey(f);
    const resolveUser = async (userId: string) => {
      if (userId === broken.userId) throw new Error("auth down");
      return f.users.get(userId);
    };
    const summary = await runTrialEndingEmailSweep(options(f, { resolveUser }));
    expect(summary.skipped.lookup_failed).toBe(1);
    expect(summary.sent).toBe(1);
  });

  it("never emails an alias of an excluded owner address", async () => {
    const f = fixture();
    await addTrialKey(f, { email: "owner+sftest@gmail.com" });
    await addTrialKey(f, { email: "o.wner@gmail.com" });
    await addTrialKey(f, { email: "OWNER@googlemail.com" });
    const summary = await runTrialEndingEmailSweep(options(f));
    expect(summary.skipped.excluded_email).toBe(3);
    expect(f.sent).toHaveLength(0);
  });

  it("skips a user when any of their keys is labelled owner or test", async () => {
    const f = fixture();
    const labelled = await addTrialKey(f);
    const other = await f.apiKeyStore.create("Old test key", labelled.userId, {
      billing: { plan: "free", status: "active", source: "dashboard" },
    });
    f.subjects.set(other.id, "test");
    // A different user's owner label must not leak onto this one.
    const unrelated = await addTrialKey(f);
    await f.apiKeyStore.create("Second key", unrelated.userId, {
      billing: { plan: "free", status: "active", source: "dashboard" },
    });
    const ownersKey = await f.apiKeyStore.create("Owner", "someone-else", {
      billing: { plan: "free", status: "active", source: "dashboard" },
    });
    f.subjects.set(ownersKey.id, "owner");

    const summary = await runTrialEndingEmailSweep(options(f));
    expect(summary.skipped.owner_or_test_subject).toBe(1);
    expect(summary.sent).toBe(1);
    expect(f.sent[0].to).toBe(`${unrelated.userId}@customer.test`);
  });

  it("does not pitch an upgrade to someone given a comp key", async () => {
    const f = fixture();
    // Comp keys are provisioned without an owner, so the paid-key check on
    // the recipient's own keys cannot see them.
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      apiKeyStore: f.apiKeyStore,
      billingInternalToken: "internal-secret",
      lifecycleEmailStore: f.lifecycleEmailStore,
    });
    await request(app)
      .post("/internal/billing/provision")
      .set("Authorization", "Bearer internal-secret")
      .send({ customerEmail: "Lead@Customer.test", plan: "builder" })
      .expect(201);
    await addTrialKey(f, { email: "lead+trial@customer.test" });
    const stranger = await addTrialKey(f);

    const summary = await runTrialEndingEmailSweep(options(f));
    expect(summary.skipped.comp_recipient).toBe(1);
    expect(f.sent.map((email) => email.to)).toEqual([`${stranger.userId}@customer.test`]);
  });

  it("still provisions the comp key when the comp marker cannot be written", async () => {
    const f = fixture();
    const store = createMemoryLifecycleEmailStore();
    store.markCompRecipient = async () => {
      throw new Error("db down");
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const app = createApp({
        apiKeys: ["test-key"],
        adapter: createTestAdapter(),
        apiKeyStore: f.apiKeyStore,
        billingInternalToken: "internal-secret",
        lifecycleEmailStore: store,
      });
      const response = await request(app)
        .post("/internal/billing/provision")
        .set("Authorization", "Bearer internal-secret")
        .send({ customerEmail: "lead@customer.test", plan: "builder" })
        .expect(201);
      expect(response.body.apiKey.key).toMatch(/^spk_/);
      expect(errors).toHaveBeenCalledWith(
        "[billing] comp recipient marker failed",
        "db down",
      );
    } finally {
      errors.mockRestore();
    }
  });
});

describe("trial-ending email flag", () => {
  it("defaults to off for missing or unknown values", () => {
    expect(parseTrialEndingEmailMode(undefined)).toBe("off");
    expect(parseTrialEndingEmailMode("")).toBe("off");
    expect(parseTrialEndingEmailMode("true")).toBe("off");
    expect(parseTrialEndingEmailMode("on")).toBe("off");
    expect(parseTrialEndingEmailMode("dry-run")).toBe("dry_run");
    expect(parseTrialEndingEmailMode(" SEND ")).toBe("send");
  });

  it("reads and sends nothing when off", async () => {
    const f = fixture();
    await addTrialKey(f);
    const lister = vi.spyOn(f.apiKeyStore, "listTrialKeysExpiringBetween");
    const summary = await runTrialEndingEmailSweep(options(f, { mode: "off" }));
    expect(summary).toMatchObject({ mode: "off", candidates: 0, sent: 0 });
    expect(lister).not.toHaveBeenCalled();
    expect(f.mailer.send).not.toHaveBeenCalled();
  });

  it("does not start a worker when off", () => {
    const f = fixture();
    const lister = vi.spyOn(f.apiKeyStore, "listTrialKeysExpiringBetween");
    const log = vi.fn();
    const stop = startTrialEndingEmailWorker({ ...options(f, { mode: "off" }), log });
    stop();
    expect(lister).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("dry run counts eligible keys but sends and claims nothing", async () => {
    const f = fixture();
    const key = await addTrialKey(f);
    const summary = await runTrialEndingEmailSweep(
      options(f, { mode: "dry_run", postalAddress: undefined }),
    );
    expect(summary).toMatchObject({
      mode: "dry_run",
      eligible: 1,
      sent: 0,
      sendReadiness: "postal_address_missing",
    });
    expect(f.mailer.send).not.toHaveBeenCalled();
    expect(await f.lifecycleEmailStore.hasClaim("trial_ending_day5", key.id)).toBe(false);
  });

  it.each([
    ["mailer_not_configured", { mailer: { isConfigured: () => false, send: vi.fn() } }],
    ["lifecycle_secret_missing", { lifecycleSecret: undefined }],
    ["lifecycle_secret_missing", { lifecycleSecret: "too-short" }],
    ["postal_address_missing", { postalAddress: "  " }],
    ["exclusion_list_empty", { exclusions: parseExclusionList(undefined) }],
    // Only the built-in and @domain entries: no named owner or test account.
    ["exclusion_list_empty", { exclusions: parseExclusionList("@agency.io") }],
  ])("send mode refuses to run with %s", async (reason, overrides) => {
    const f = fixture();
    await addTrialKey(f);
    const opts = options(f, overrides as Partial<TrialEndingEmailOptions>);
    expect(sendModeBlocker(opts)).toBe(reason);
    const summary = await runTrialEndingEmailSweep(opts);
    expect(summary.blocked).toBe(reason);
    expect(f.sent).toHaveLength(0);
  });

  it("dry run reports that send mode needs a named exclusion", async () => {
    const f = fixture();
    await addTrialKey(f);
    const summary = await runTrialEndingEmailSweep(
      options(f, { mode: "dry_run", exclusions: parseExclusionList("") }),
    );
    expect(summary).toMatchObject({ eligible: 1, sendReadiness: "exclusion_list_empty" });
    expect(parseExclusionList("some-user-id")).toMatchObject({ userIds: new Set(["some-user-id"]) });
    expect(
      sendModeBlocker(options(f, { exclusions: parseExclusionList("some-user-id") })),
    ).toBeUndefined();
  });

  it("logs counts only from the worker tick, never addresses or ids", async () => {
    const f = fixture();
    const key = await addTrialKey(f);
    const lines: Record<string, unknown>[] = [];
    const stop = startTrialEndingEmailWorker({
      ...options(f),
      log: (line) => lines.push(line),
      intervalMs: 60 * 60 * 1000,
    });
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    stop();
    const logged = JSON.stringify(lines);
    expect(lines[0]).toMatchObject({ event: "trial_ending_email_tick", sent: 1 });
    expect(logged).not.toContain("@");
    expect(logged).not.toContain(key.id);
    expect(logged).not.toContain(key.userId!);
  });
});

describe("Supabase lifecycle ledger", () => {
  function fakePostgrest() {
    const rows = new Map<string, Record<string, unknown>>();
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/rest/v1/analytics_events");
      if (init?.method === "POST") {
        const [row] = JSON.parse(String(init.body)) as Record<string, unknown>[];
        // Simulate the network gap between concurrent inserts.
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (rows.has(String(row.id))) {
          return new Response(
            JSON.stringify({ code: "23505", message: "duplicate key value" }),
            { status: 409 },
          );
        }
        rows.set(String(row.id), row);
        return new Response(null, { status: 201 });
      }
      const id = url.searchParams.get("id")?.replace(/^eq\./, "") ?? "";
      return new Response(JSON.stringify(rows.has(id) ? [{ id }] : []), {
        status: 200,
      });
    });
    return { rows, fetchImpl: fetchImpl as unknown as typeof fetch };
  }

  it("claims with a deterministic primary key so only one writer wins", async () => {
    const { rows, fetchImpl } = fakePostgrest();
    const storeA = createSupabaseLifecycleEmailStore({ url: "https://db.test", serviceRoleKey: "srk", fetchImpl });
    const storeB = createSupabaseLifecycleEmailStore({ url: "https://db.test/", serviceRoleKey: "srk", fetchImpl });
    const claim = {
      kind: "trial_ending_day5" as const,
      apiKeyId: "key_1",
      userId: "user_1",
      userEmail: "a@customer.test",
      ref: "g1-trial-email",
      variant: "list_price",
    };
    const results = await Promise.all([storeA.claim(claim), storeB.claim(claim), storeA.claim(claim)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await storeB.hasClaim("trial_ending_day5", "key_1")).toBe(true);
    expect(await storeB.hasClaim("trial_ending_day5", "key_2")).toBe(false);
    const row = rows.get(lifecycleClaimRowId("trial_ending_day5", "key_1"));
    expect(row).toMatchObject({
      event_type: "lifecycle_email_claimed",
      api_key_id: "key_1",
      properties: { kind: "trial_ending_day5", ref: "g1-trial-email", variant: "list_price" },
    });
  });

  it("records opt-outs idempotently without the key foreign key", async () => {
    const { rows, fetchImpl } = fakePostgrest();
    const store = createSupabaseLifecycleEmailStore({ url: "https://db.test", serviceRoleKey: "srk", fetchImpl });
    await store.optOut({ userId: "user_1", apiKeyId: "key_1", source: "link" });
    await store.optOut({ userId: "user_1", source: "one_click" });
    expect(rows.size).toBe(1);
    const [row] = [...rows.values()];
    expect(row).toMatchObject({
      event_type: "lifecycle_email_opt_out",
      properties: { userId: "user_1", source: "link", apiKeyId: "key_1" },
    });
    expect(row).not.toHaveProperty("api_key_id");
    expect(await store.isOptedOut("user_1")).toBe(true);
    expect(await store.isOptedOut("user_2")).toBe(false);
  });

  it("records comp recipients by a canonical-address id without storing the address", async () => {
    const { rows, fetchImpl } = fakePostgrest();
    const store = createSupabaseLifecycleEmailStore({ url: "https://db.test", serviceRoleKey: "srk", fetchImpl });
    await store.markCompRecipient({ email: "Lead+crm@customer.test", apiKeyId: "key_comp" });
    await store.markCompRecipient({ email: "lead@customer.test" });
    expect(rows.size).toBe(1);
    const [row] = [...rows.values()];
    expect(row).toEqual({
      id: lifecycleCompRecipientRowId("lead@customer.test"),
      event_type: "lifecycle_email_comp_recipient",
      properties: { source: "internal_provision", apiKeyId: "key_comp" },
    });
    expect(JSON.stringify(row)).not.toContain("customer.test");
    expect(await store.isCompRecipient("LEAD+other@customer.test")).toBe(true);
    expect(await store.isCompRecipient("someone@customer.test")).toBe(false);
  });

  it("surfaces non-conflict write failures instead of treating them as claimed", async () => {
    const fetchImpl = vi.fn(async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    const store = createSupabaseLifecycleEmailStore({ url: "https://db.test", serviceRoleKey: "srk", fetchImpl });
    await expect(
      store.claim({ kind: "trial_ending_day5", apiKeyId: "k", userId: "u", userEmail: "e@x.test", ref: "r" }),
    ).rejects.toThrow("Lifecycle email ledger write failed: 500");
  });
});

describe("Supabase lifecycle directory", () => {
  it("reads subject classes for a batch of keys", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      expect(url).toContain("/rest/v1/commercial_subject_classifications?select=api_key_id,subject_class&api_key_id=in.(");
      return new Response(
        JSON.stringify([
          { api_key_id: "a", subject_class: "owner" },
          { api_key_id: "b", subject_class: "UNKNOWN" },
          { api_key_id: "c", subject_class: "bogus" },
        ]),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const classify = createSupabaseSubjectClassifier({ url: "https://db.test", serviceRoleKey: "srk", fetchImpl });
    const result = await classify(["a", "b", "c"]);
    expect(result).toEqual(new Map([["a", "owner"], ["b", "UNKNOWN"]]));
  });

  it("fails the tick when classifications cannot be read", async () => {
    const fetchImpl = vi.fn(async () => new Response("no", { status: 503 })) as unknown as typeof fetch;
    const classify = createSupabaseSubjectClassifier({ url: "https://db.test", serviceRoleKey: "srk", fetchImpl });
    await expect(classify(["a"])).rejects.toThrow("503");
  });

  it("requires a confirmed email on the auth user", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/auth/v1/admin/users/confirmed")) {
        return new Response(JSON.stringify({ email: "a@customer.test", email_confirmed_at: "2026-09-01T00:00:00Z" }), { status: 200 });
      }
      if (url.endsWith("/auth/v1/admin/users/unconfirmed")) {
        return new Response(JSON.stringify({ email: "b@customer.test", email_confirmed_at: null, confirmed_at: "2026-09-01T00:00:00Z" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    const resolve = createSupabaseUserDirectory({ url: "https://db.test", serviceRoleKey: "srk", fetchImpl });
    expect(await resolve("confirmed")).toEqual({ email: "a@customer.test", emailConfirmed: true });
    expect(await resolve("unconfirmed")).toEqual({ email: "b@customer.test", emailConfirmed: false });
    expect(await resolve("missing")).toBeUndefined();
  });
});

describe("trial key listing", () => {
  it("lists only non-revoked Free keys whose trial ends in the window (file/memory store)", async () => {
    const store = createMemoryApiKeyStore();
    const inWindow = await store.create("in", "u1", {
      billing: { plan: "free", trialStartedAt: "2026-09-27T12:00:00.000Z", trialExpiresAt: "2026-10-04T00:00:00.000Z" },
      attribution: { ref: "g1-dm-2", utm_source: "x" },
    });
    await store.create("early", "u2", {
      billing: { plan: "free", trialExpiresAt: "2026-10-03T12:00:00.000Z" },
    });
    await store.create("late", "u3", {
      billing: { plan: "free", trialExpiresAt: "2026-10-04T12:00:00.001Z" },
    });
    await store.create("paid", "u4", {
      billing: { plan: "builder", trialExpiresAt: "2026-10-04T00:00:00.000Z" },
    });
    const revoked = await store.create("revoked", "u5", {
      billing: { plan: "free", trialExpiresAt: "2026-10-04T00:00:00.000Z" },
    });
    await store.revoke(revoked.id, "u5");

    const listed = await store.listTrialKeysExpiringBetween!(
      new Date("2026-10-03T12:00:00.000Z"),
      new Date("2026-10-04T12:00:00.000Z"),
    );
    expect(listed.map((key) => key.id)).toEqual([inWindow.id]);
    expect(listed[0]).toMatchObject({
      name: "in",
      userId: "u1",
      acquisitionRef: "g1-dm-2",
      billing: { plan: "free", trialExpiresAt: "2026-10-04T00:00:00.000Z" },
    });
    expect(listed[0]).not.toHaveProperty("key");
    expect(listed[0].keyFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("narrows the Supabase query and re-checks each row", async () => {
    const { createSupabaseApiKeyStore } = await import(
      "../src/lib/supabase-api-key-store.js"
    );
    const row = (id: string, billing: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
      id,
      user_id: `user-${id}`,
      name: `key ${id}`,
      key_hash: "h",
      key_fingerprint: `fp-${id}`,
      key_prefix: "spk_",
      created_at: "2026-09-27T00:00:00.000Z",
      revoked_at: null,
      acquisition_attribution: { ref: `ref-${id}`, bogus: "x" },
      acquisition_attribution_recorded_at: null,
      billing,
      usage: null,
      ...extra,
    });
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(
        JSON.stringify([
          row("a", { plan: "free", status: "active", trialExpiresAt: "2026-10-04T00:00:00.000Z" }),
          row("b", { plan: "free", status: "active", trialExpiresAt: "garbage" }),
          row("c", { plan: "free", status: "active", trialExpiresAt: "2026-10-04T00:00:00.000Z" }, { revoked_at: "2026-09-30T00:00:00.000Z" }),
        ]),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const store = createSupabaseApiKeyStore({ url: "https://db.test", serviceRoleKey: "srk", fetchImpl });
    const listed = await store.listTrialKeysExpiringBetween!(
      new Date("2026-10-03T12:00:00.000Z"),
      new Date("2026-10-04T12:00:00.000Z"),
    );
    expect(listed).toEqual([
      {
        id: "a",
        name: "key a",
        userId: "user-a",
        keyFingerprint: "fp-a",
        acquisitionRef: "ref-a",
        billing: {
          plan: "free",
          status: "active",
          source: "legacy",
          updatedAt: "2026-09-27T00:00:00.000Z",
          trialExpiresAt: "2026-10-04T00:00:00.000Z",
        },
      },
    ]);
    const url = new URL(calls[0]);
    expect(url.pathname).toBe("/rest/v1/api_keys");
    expect(url.searchParams.get("revoked_at")).toBe("is.null");
    expect(url.searchParams.get("billing->>plan")).toBe("eq.free");
    expect(url.searchParams.getAll("billing->>trialExpiresAt")).toEqual([
      "gt.2026-10-03T12:00:00.000Z",
      "lte.2026-10-04T12:00:00.000Z",
    ]);
    expect(url.searchParams.get("select")).not.toContain("key_hash");
  });
});

describe("RIDEORDIE status lookup", () => {
  it("asks Stripe for the active promotion code with the checkout query", async () => {
    const { createStripeBillingClient } = await import("../src/lib/billing.js");
    const urls: string[] = [];
    let data: unknown[] = [{ id: "promo_1", code: "RIDEORDIE", active: true }];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      urls.push(String(input));
      expect(init?.method).toBe("GET");
      return new Response(JSON.stringify({ data }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = createStripeBillingClient({ stripeSecretKey: "sk_test_only" }, fetchImpl);
    expect(await client.isPromotionCodeActive!("RIDEORDIE")).toBe(true);
    const url = new URL(urls[0]);
    expect(url.pathname).toBe("/v1/promotion_codes");
    expect(url.searchParams.get("code")).toBe("RIDEORDIE");
    expect(url.searchParams.get("active")).toBe("true");

    data = [];
    expect(await client.isPromotionCodeActive!("RIDEORDIE")).toBe(false);
    data = [{ id: "promo_2", code: "OTHER", active: true }];
    expect(await client.isPromotionCodeActive!("RIDEORDIE")).toBe(false);
    data = [{ id: "promo_3", code: "rideordie", active: false }];
    expect(await client.isPromotionCodeActive!("RIDEORDIE")).toBe(false);
  });

  it("throws rather than guessing when Stripe is not configured", async () => {
    const { createStripeBillingClient } = await import("../src/lib/billing.js");
    const client = createStripeBillingClient({});
    await expect(client.isPromotionCodeActive!("RIDEORDIE")).rejects.toThrow(
      "STRIPE_SECRET_KEY",
    );
  });
});
