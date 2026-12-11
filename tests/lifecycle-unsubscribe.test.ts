import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  createMemoryApiKeyStore,
  fingerprintApiKey,
} from "../src/lib/api-key-store.js";
import { createMemoryConnectionsStore } from "../src/lib/connections-store.js";
import {
  createMemoryLifecycleEmailStore,
  type LifecycleEmailStore,
} from "../src/lib/lifecycle-email-store.js";
import {
  createUnsubscribeToken,
  unsubscribeUrl,
  verifyUnsubscribeToken,
} from "../src/lib/lifecycle-unsubscribe.js";
import type { SendEmailRequest } from "../src/lib/mailer.js";
import {
  parseExclusionList,
  runTrialEndingEmailSweep,
} from "../src/lib/trial-ending-email.js";
import { createTestAdapter } from "./helpers.js";

const SECRET = "test-lifecycle-secret-0123456789abcdef";
const OTHER_SECRET = "another-lifecycle-secret-0123456789ab";

function appWith(store: LifecycleEmailStore | undefined, secret: string | undefined = SECRET) {
  return createApp({
    apiKeys: ["test-key"],
    adapter: createTestAdapter(),
    ...(store ? { lifecycleEmailStore: store } : {}),
    ...(secret ? { lifecycleEmailSecret: secret } : {}),
  });
}

function pathFor(token: string): string {
  const url = new URL(unsubscribeUrl("https://socialfanout.com", token));
  return `${url.pathname}${url.search}`;
}

describe("unsubscribe tokens", () => {
  it("round-trips the user and key and rejects tampering", () => {
    const token = createUnsubscribeToken({ userId: "user_1", apiKeyId: "key_1" }, SECRET);
    expect(token.startsWith("v1.")).toBe(true);
    expect(verifyUnsubscribeToken(token, SECRET)).toEqual({ userId: "user_1", apiKeyId: "key_1" });

    const [version, payload, signature] = token.split(".");
    const forgedPayload = Buffer.from(JSON.stringify({ u: "user_2" })).toString("base64url");
    expect(verifyUnsubscribeToken(`${version}.${forgedPayload}.${signature}`, SECRET)).toBeUndefined();
    expect(verifyUnsubscribeToken(`${version}.${payload}.${signature.slice(0, -2)}xx`, SECRET)).toBeUndefined();
    expect(verifyUnsubscribeToken(`v2.${payload}.${signature}`, SECRET)).toBeUndefined();
    expect(verifyUnsubscribeToken(token, OTHER_SECRET)).toBeUndefined();
    expect(verifyUnsubscribeToken(token, "short")).toBeUndefined();
    expect(verifyUnsubscribeToken(token, undefined)).toBeUndefined();
    expect(verifyUnsubscribeToken(undefined, SECRET)).toBeUndefined();
    expect(verifyUnsubscribeToken(["a", "b"], SECRET)).toBeUndefined();
    expect(verifyUnsubscribeToken("x".repeat(600), SECRET)).toBeUndefined();
  });

  it("refuses to sign with a missing or short secret", () => {
    expect(() => createUnsubscribeToken({ userId: "u" }, "short")).toThrow(
      "LIFECYCLE_EMAIL_SECRET",
    );
  });

  it("builds the public unsubscribe URL", () => {
    expect(unsubscribeUrl("https://socialfanout.com", "v1.a.b")).toBe(
      "https://socialfanout.com/v1/lifecycle/unsubscribe?token=v1.a.b",
    );
  });
});

describe("GET/POST /v1/lifecycle/unsubscribe", () => {
  it("opening the link shows a confirm button and records nothing", async () => {
    const store = createMemoryLifecycleEmailStore();
    const optOut = vi.spyOn(store, "optOut");
    const token = createUnsubscribeToken({ userId: "user_1", apiKeyId: "key_1" }, SECRET);
    const app = appWith(store);
    const response = await request(app).get(pathFor(token)).expect(200);
    expect(response.text).toContain("Unsubscribe from trial reminders?</h1>");
    expect(response.text).toContain('<form method="post"');
    expect(response.text).toContain(
      `action="/v1/lifecycle/unsubscribe?token=${encodeURIComponent(token)}"`,
    );
    expect(response.text).toContain('name="source" value="page"');
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
    expect(response.headers["x-robots-tag"]).toContain("noindex");

    // Link scanners and prefetchers fetch with GET or HEAD: neither opts out.
    await request(app).get(pathFor(token)).expect(200);
    await request(app).head(pathFor(token)).expect(200);
    expect(optOut).not.toHaveBeenCalled();
    expect(await store.isOptedOut("user_1")).toBe(false);
  });

  it("opts the user out when they press the button, without a login", async () => {
    const store = createMemoryLifecycleEmailStore();
    const optOut = vi.spyOn(store, "optOut");
    const token = createUnsubscribeToken({ userId: "user_1", apiKeyId: "key_1" }, SECRET);
    const response = await request(appWith(store))
      .post(pathFor(token))
      .type("form")
      .send("source=page")
      .expect(200);
    expect(response.text).toContain("You&#39;re unsubscribed</h1>");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(optOut).toHaveBeenCalledWith({ userId: "user_1", apiKeyId: "key_1", source: "link" });
    expect(await store.isOptedOut("user_1")).toBe(true);

    // Pressing it again is harmless.
    await request(appWith(store)).post(pathFor(token)).type("form").send("source=page").expect(200);
  });

  it("accepts the RFC 8058 one-click POST with a form body", async () => {
    const store = createMemoryLifecycleEmailStore();
    const token = createUnsubscribeToken({ userId: "user_9" }, SECRET);
    const response = await request(appWith(store))
      .post(pathFor(token))
      .type("form")
      .send("List-Unsubscribe=One-Click")
      .expect(200);
    expect(response.text).toBe("Unsubscribed.");
    expect(await store.isOptedOut("user_9")).toBe(true);
  });

  it("records a one-click POST whatever body the mail client sends", async () => {
    const store = createMemoryLifecycleEmailStore();
    const optOut = vi.spyOn(store, "optOut");
    const token = createUnsubscribeToken({ userId: "user_8" }, SECRET);
    await request(appWith(store))
      .post(pathFor(token))
      .field("List-Unsubscribe", "One-Click")
      .expect(200);
    expect(optOut).toHaveBeenCalledWith({ userId: "user_8", source: "one_click" });
  });

  it("rejects bad tokens with 400 and writes nothing", async () => {
    const store = createMemoryLifecycleEmailStore();
    const optOut = vi.spyOn(store, "optOut");
    const wrongSecret = createUnsubscribeToken({ userId: "user_1" }, OTHER_SECRET);
    const app = appWith(store);
    await request(app).get(pathFor(wrongSecret)).expect(400);
    await request(app).get("/v1/lifecycle/unsubscribe").expect(400);
    await request(app).get("/v1/lifecycle/unsubscribe?token=v1.abc.def").expect(400);
    await request(app).post(pathFor(wrongSecret)).expect(400);
    await request(app)
      .post(pathFor(wrongSecret))
      .type("form")
      .send("source=page")
      .expect(400);
    expect(optOut).not.toHaveBeenCalled();
    expect(await store.isOptedOut("user_1")).toBe(false);
  });

  it("answers 503 when the opt-out cannot be recorded", async () => {
    const store = createMemoryLifecycleEmailStore();
    store.optOut = async () => {
      throw new Error("db down");
    };
    const token = createUnsubscribeToken({ userId: "user_1" }, SECRET);
    const response = await request(appWith(store))
      .post(pathFor(token))
      .type("form")
      .send("source=page")
      .expect(503);
    expect(response.text).toContain("hello@socialfanout.com");
    await request(appWith(store)).post(pathFor(token)).expect(503);
  });

  it("answers 503 on the link page when no ledger is configured", async () => {
    const token = createUnsubscribeToken({ userId: "user_1" }, SECRET);
    const response = await request(appWith(undefined)).get(pathFor(token)).expect(503);
    expect(response.text).toContain("hello@socialfanout.com");
    expect(response.text).not.toContain("<form");
  });

  it("treats every token as invalid when no secret is configured", async () => {
    const store = createMemoryLifecycleEmailStore();
    const token = createUnsubscribeToken({ userId: "user_1" }, SECRET);
    await request(appWith(store, "")).get(pathFor(token)).expect(400);
    expect(await store.isOptedOut("user_1")).toBe(false);
  });

  it("stops the trial reminder for a user who unsubscribed", async () => {
    const store = createMemoryLifecycleEmailStore();
    const apiKeyStore = createMemoryApiKeyStore();
    const connectionsStore = createMemoryConnectionsStore();
    const now = new Date("2026-10-01T12:00:00.000Z");
    const created = await apiKeyStore.create("Agent", "user_1", {
      billing: {
        plan: "free",
        status: "active",
        source: "dashboard",
        trialStartedAt: new Date(now.getTime() - 108 * 3_600_000).toISOString(),
        trialExpiresAt: new Date(now.getTime() + 60 * 3_600_000).toISOString(),
      },
    });
    await connectionsStore.create({
      apiKeyId: fingerprintApiKey(created.key),
      provider: "bluesky",
      handle: "agent.bsky.social",
      credentials: {},
    });
    const token = createUnsubscribeToken({ userId: "user_1", apiKeyId: created.id }, SECRET);
    await request(appWith(store)).post(pathFor(token)).type("form").send("source=page").expect(200);

    const sent: SendEmailRequest[] = [];
    const summary = await runTrialEndingEmailSweep({
      mode: "send",
      apiKeyStore,
      connectionsStore,
      lifecycleEmailStore: store,
      classifySubjects: async () => new Map(),
      resolveUser: async () => ({ email: "customer@customer.test", emailConfirmed: true }),
      mailer: {
        isConfigured: () => true,
        send: async (email) => {
          sent.push(email);
          return { id: "re_1" };
        },
      },
      exclusions: parseExclusionList("owner@gmail.com"),
      lifecycleSecret: SECRET,
      postalAddress: "PO Box 1, Honolulu, HI 96801",
      publicBaseUrl: "https://socialfanout.com",
      now: () => now,
    });
    expect(summary.skipped.opted_out).toBe(1);
    expect(sent).toHaveLength(0);
  });
});
