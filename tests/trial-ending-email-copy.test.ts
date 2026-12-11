import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  entitlementsForPlan,
  TRIAL_DURATION_MS,
} from "../src/lib/api-key-store.js";
import {
  BUILDER_LIST_PRICE_CENTS,
  PRO_LIST_PRICE_CENTS,
} from "../src/lib/billing-promotions.js";
import * as mailer from "../src/lib/mailer.js";
import {
  createResendMailer,
  renderTrialEndingEmail,
  TRIAL_ENDING_UPGRADE_URL,
} from "../src/lib/mailer.js";
import {
  X_LINK_PACK_CREDITS,
  X_LINK_PACK_PRICE_CENTS,
  X_TEXT_MONTHLY_LIMIT,
} from "../src/lib/x-usage-store.js";

const UNSUBSCRIBE =
  "https://socialfanout.com/v1/lifecycle/unsubscribe?token=v1.test.sig";
const POSTAL = "PO Box 1, Honolulu, HI 96801";

// Public-claims guard: strings that must never appear in customer copy.
const FORBIDDEN = [
  "9.99", "11.99", "10 linked posts", "10 for $10", "everywhere", "Everywhere",
  "every platform", "all platforms", "all social networks", "any platform",
  "unlimited", "Unlimited", "free forever", "forever", "lifetime", "Lifetime",
  "auto-repl", "autoreply", "auto reply", "automated DMs", "AI replies",
  "open source", "open-source", "white-label", "self-host", "remote MCP",
  "hosted MCP", "npm install socialfanout-mcp", "SMS", "carousel", "Stories",
  "guaranteed", "Guaranteed", "trusted by", "Trusted by", "★", "5-star",
  "YouTube", "Pinterest", "TikTok comments", "ref=rod1",
];

function render(promoActive?: boolean, keyName = "Launch bot") {
  return renderTrialEndingEmail({
    keyName,
    trialExpiresAt: "2026-10-04T09:30:00.000Z",
    unsubscribeUrl: UNSUBSCRIBE,
    postalAddress: POSTAL,
    ...(promoActive === undefined ? {} : { promoActive }),
  });
}

function dollars(cents: number): string {
  return cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`;
}

describe("trial-ending email copy truth", () => {
  const free = entitlementsForPlan("free");
  const builder = entitlementsForPlan("builder");

  it("pins the numbers the copy states to the enforced entitlements and prices", () => {
    // If any of these change, the email copy changes with them and needs a
    // fresh copy review.
    expect(free.monthlyPublishLimit).toBe(0);
    expect(free.platformTypeLimit).toBe(0);
    expect(builder.monthlyPublishLimit).toBe(3_000);
    expect(builder.engagement).toBe(false);
    expect(entitlementsForPlan("pro").engagement).toBe(true);
    expect(TRIAL_DURATION_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(BUILDER_LIST_PRICE_CENTS).toBe(599);
    expect(PRO_LIST_PRICE_CENTS).toBe(799);
  });

  it("says posting pauses, states Builder and Pro at list price, and links to the plan picker", () => {
    const email = render();
    for (const body of [email.text, email.html]) {
      expect(body).toContain(
        "After the trial, posting from this key pauses until you pick a plan. Your key and connected accounts stay, and nothing is deleted.",
      );
      expect(body).toContain(`Builder, ${dollars(BUILDER_LIST_PRICE_CENTS)}/month`);
      expect(body).toContain(`Pro, ${dollars(PRO_LIST_PRICE_CENTS)}/month`);
      expect(body).toContain("Every available destination");
      expect(body).toContain(
        `${builder.monthlyPublishLimit!.toLocaleString("en-US")} posts a month`,
      );
      expect(body).toContain("Dashboard, REST API and MCP");
      expect(body).toContain("Everything in Builder");
      expect(body).toContain("Comments, replies and messages");
      expect(body).toContain("Pick a plan");
      expect(body).toContain("no automatic charge");
      // Free no longer has an allowance for trial use to count against.
      expect(body).not.toContain("stays on Free");
      expect(body).not.toContain("stay on Free");
      expect(body).not.toContain("platform types a month");
      expect(body).not.toContain("count toward");
      expect(body).not.toContain("Free allowance");
      // The founder code is retired.
      expect(body).not.toContain("RIDEORDIE");
      expect(body).not.toContain("founder");
      expect(body).not.toContain("$19");
      expect(body).not.toContain("promo=");
      // True for every recipient, including one who holds a card elsewhere.
      expect(body).not.toContain("card on file");
      expect(body).toContain(`${X_TEXT_MONTHLY_LIMIT} text-only posts a month`);
      expect(body).toContain(
        `${X_LINK_PACK_CREDITS} for ${dollars(X_LINK_PACK_PRICE_CENTS)}`,
      );
      expect(body).toContain("provider approval");
    }
    expect(email.text).toContain(
      "This trial didn't need a card and there's no automatic charge, so there's nothing to cancel.",
    );
    expect(email.text).toContain(`Pick a plan:\n${email.upgradeUrl}\n`);
    expect(email.upgradeUrl).toBe(
      "https://socialfanout.com/signup?ref=g1-trial-email",
    );
    expect(TRIAL_ENDING_UPGRADE_URL).toBe(email.upgradeUrl);
    expect(email.html).toContain(
      `href="${email.upgradeUrl.replaceAll("&", "&amp;")}"`,
    );
    expect(email.variant).toBe("list_price");
  });

  it("quotes list prices whatever promoActive says, and drops the retired helpers", () => {
    const baseline = render();
    for (const promo of [true, false]) {
      const email = render(promo);
      expect(email.text).toBe(baseline.text);
      expect(email.html).toBe(baseline.html);
      expect(email.upgradeUrl).toBe(TRIAL_ENDING_UPGRADE_URL);
      expect(email.variant).toBe("list_price");
    }
    expect(mailer).not.toHaveProperty("TRIAL_ENDING_UPGRADE_URL_LIST_PRICE");
    expect(mailer).not.toHaveProperty("trialUsageSentence");
  });

  it("does not name a usage month, even when the email goes out the month before", () => {
    // Trial ends Oct 2, so the day-5 email is sent about Sep 30.
    const email = renderTrialEndingEmail({
      keyName: "Launch bot",
      trialExpiresAt: "2026-10-02T12:00:00.000Z",
      unsubscribeUrl: UNSUBSCRIBE,
      postalAddress: POSTAL,
    });
    expect(email.text).toContain("ends Oct 2, 2026 at 12:00 UTC");
    expect(email.text).not.toContain("(UTC), including during your trial");
    expect(email.text).not.toContain("September");
  });

  it("is disclosed in the published privacy policy", () => {
    for (const file of ["public/privacy.md", "public/privacy.html"]) {
      const policy = readFileSync(join(process.cwd(), file), "utf8").replace(/\s+/g, " ");
      expect(policy, file).toContain("one reminder before your first key's free trial ends");
      expect(policy, file).toContain("unsubscribing stops trial and upgrade reminders");
      expect(policy, file).toContain("Trial reminder records");
    }
  });

  it("matches the public signup page's Builder and Pro prices", () => {
    const signup = readFileSync(join(process.cwd(), "public/signup.html"), "utf8");
    const builderCard = signup.slice(
      signup.indexOf('id="plan-builder"'),
      signup.indexOf('id="plan-pro"'),
    );
    const proCard = signup.slice(
      signup.indexOf('id="plan-pro"'),
      signup.indexOf("</button>", signup.indexOf('id="plan-pro"')),
    );
    expect(builderCard).toContain(
      `<div class="price" id="price-builder">${dollars(BUILDER_LIST_PRICE_CENTS)}<span>/mo</span></div>`,
    );
    expect(proCard).toContain(
      `<div class="price" id="price-pro">${dollars(PRO_LIST_PRICE_CENTS)}<span>/mo</span></div>`,
    );
    expect(signup).not.toContain("$19<span>");
    expect(signup).not.toContain("$49<span>");
  });

  it("carries a working unsubscribe link, one-click headers and a postal address", () => {
    const email = render(true);
    expect(email.text).toContain(`Unsubscribe: ${UNSUBSCRIBE}`);
    expect(email.html).toContain(`href="${UNSUBSCRIBE}"`);
    expect(email.headers).toEqual({
      "List-Unsubscribe": `<${UNSUBSCRIBE}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
    expect(email.text).toContain(`Muse Nexus LLC, ${POSTAL}`);
    expect(email.html).toContain(`Muse Nexus LLC, ${POSTAL}`);
    expect(email.text).toContain("This is the only trial reminder we send.");
  });

  it("uses a short subject with the UTC end date", () => {
    const email = render(true);
    expect(email.subject).toBe("Your Social Fanout trial ends Oct 4");
    expect(email.subject.length).toBeLessThanOrEqual(50);
    expect(email.text).toContain("ends Oct 4, 2026 at 09:30 UTC");
  });

  it("never uses a forbidden or private claim, whatever promoActive says", () => {
    for (const promo of [true, false, undefined]) {
      const email = render(promo);
      const all = `${email.subject}\n${email.text}\n${email.html}`;
      for (const phrase of FORBIDDEN) {
        expect(all, phrase).not.toContain(phrase);
      }
    }
  });

  it("escapes and flattens customer-chosen key names", () => {
    const email = render(true, '<img src=x onerror=alert(1)>\n"quoted"');
    expect(email.html).not.toContain("<img");
    expect(email.html).toContain("&lt;img");
    expect(email.text).not.toContain('\n"quoted"');
    const long = render(true, "k".repeat(200));
    expect(long.text).toContain(`"${"k".repeat(57)}..."`);
  });

  it("refuses to render without a postal address or a valid end date", () => {
    expect(() =>
      renderTrialEndingEmail({
        keyName: "k",
        trialExpiresAt: "2026-10-04T09:30:00.000Z",
        unsubscribeUrl: UNSUBSCRIBE,
        postalAddress: " ",
      }),
    ).toThrow("postal address");
    expect(() =>
      renderTrialEndingEmail({
        keyName: "k",
        trialExpiresAt: "not a date",
        unsubscribeUrl: UNSUBSCRIBE,
        postalAddress: POSTAL,
      }),
    ).toThrow("trialExpiresAt");
  });

  it("passes List-Unsubscribe headers and reply-to through to Resend", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ id: "re_123" }), { status: 200 }),
    );
    const mailer = createResendMailer(
      { apiKey: "re_test_only", fromEmail: "Social Fanout <noreply@socialfanout.com>" },
      fetchImpl as unknown as typeof fetch,
    );
    const email = render(true);
    await mailer.send({
      to: "customer@customer.test",
      subject: email.subject,
      html: email.html,
      text: email.text,
      replyTo: "hello@socialfanout.com",
      headers: email.headers,
    });
    const body = JSON.parse(
      String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body),
    ) as Record<string, unknown>;
    expect(body.headers).toEqual(email.headers);
    expect(body.reply_to).toBe("hello@socialfanout.com");
  });

  it("omits the headers field for ordinary mail", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ id: "re_124" }), { status: 200 }),
    );
    const mailer = createResendMailer(
      { apiKey: "re_test_only", fromEmail: "Social Fanout <noreply@socialfanout.com>" },
      fetchImpl as unknown as typeof fetch,
    );
    await mailer.send({ to: "a@customer.test", subject: "s", html: "<p>h</p>" });
    const body = JSON.parse(
      String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body),
    ) as Record<string, unknown>;
    expect(body).not.toHaveProperty("headers");
  });
});

describe("trial usage after the trial ends", () => {
  it("pauses publishing the moment the trial ends, even for a type used during it", async () => {
    const { createMemoryApiKeyStore } = await import("../src/lib/api-key-store.js");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.parse("2026-10-15T12:00:00.000Z");
      vi.setSystemTime(start);
      const store = createMemoryApiKeyStore();
      const created = await store.create("k", "u", {
        billing: {
          plan: "free",
          trialStartedAt: new Date(start - 7 * 24 * 3_600_000 + 60_000).toISOString(),
          trialExpiresAt: new Date(start + 60_000).toISOString(),
        },
      });
      for (const platform of ["bluesky", "discord", "twitter"]) {
        expect((await store.checkPublishAttempt(created.id, platform)).ok).toBe(true);
        expect((await store.recordPublishSuccess(created.id, platform)).ok).toBe(true);
      }
      // Trial over: Free has no publishing, as the email and banner say.
      vi.setSystemTime(start + 120_000);
      const after = await store.checkPublishAttempt(created.id, "bluesky");
      expect(after).toMatchObject({
        ok: false,
        status: 402,
        code: "plan_limit_exceeded",
        message: "Your 7-day trial has ended. Choose a plan to keep publishing.",
        entitlements: { plan: "free", platformTypeLimit: 0, monthlyPublishLimit: 0, engagement: false },
      });
      expect(after.usage?.platformTypes).toEqual(["bluesky", "discord", "twitter"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
