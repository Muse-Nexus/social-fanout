import { readFileSync } from "node:fs";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { entitlementsForPlan } from "../src/lib/api-key-store.js";
import type { AnalyticsEvent } from "../src/lib/analytics.js";
import {
  BUILDER_LIST_PRICE_CENTS,
  PRO_LIST_PRICE_CENTS,
} from "../src/lib/billing-promotions.js";
import { createTestAdapter } from "./helpers.js";

const dashboardHtml = readFileSync(
  new URL("../src/dashboard/ui.html", import.meta.url),
  "utf8",
);

type BannerState = {
  endsAt: Date;
  daysLeft: number;
  headline: string;
  expired?: boolean;
} | null;

function loadTrialBannerState(): (billing: unknown, nowMs: number, entitlements?: unknown) => BannerState {
  const start = dashboardHtml.indexOf("function trialBannerState(");
  const end = dashboardHtml.indexOf("// end trialBannerState");
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const source = dashboardHtml.slice(start, end);
  return new Function(`${source}; return trialBannerState;`)() as (
    billing: unknown,
    nowMs: number,
    entitlements?: unknown,
  ) => BannerState;
}

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-10-01T12:00:00.000Z");
const trialBannerState = loadTrialBannerState();

function freeTrial(hoursLeft: number, extra: Record<string, unknown> = {}) {
  return {
    plan: "free",
    status: "active",
    trialExpiresAt: new Date(NOW + hoursLeft * HOUR).toISOString(),
    ...extra,
  };
}

describe("dashboard trial-days-left banner", () => {
  it("shows the countdown only inside a Free trial without confirmed expired entitlements", () => {
    expect(trialBannerState(freeTrial(60), NOW)).not.toBeNull();
    expect(trialBannerState(freeTrial(0.01), NOW)).not.toBeNull();
    expect(trialBannerState(freeTrial(0), NOW)).toBeNull();
    expect(trialBannerState(freeTrial(-1), NOW)).toBeNull();
    expect(trialBannerState(freeTrial(60, { plan: "builder" }), NOW)).toBeNull();
    expect(trialBannerState(freeTrial(60, { status: "canceled" }), NOW)).toBeNull();
    expect(trialBannerState(freeTrial(60, { trialExpiresAt: undefined }), NOW)).toBeNull();
    expect(trialBannerState(freeTrial(60, { trialExpiresAt: "soon" }), NOW)).toBeNull();
    expect(trialBannerState({ plan: "free", status: "active" }, NOW)).toBeNull();
    expect(trialBannerState(null, NOW)).toBeNull();
    expect(trialBannerState(undefined, NOW)).toBeNull();
  });

  it("clears the previous key's billing before rendering a changed selection", () => {
    const reset = dashboardHtml.slice(
      dashboardHtml.indexOf("function resetSelectedKeyUiState()"),
      dashboardHtml.indexOf("function oneTimeKeyElements("),
    );
    expect(reset).toContain("currentBilling = null;");
    expect(reset.indexOf("currentBilling = null;")).toBeLessThan(reset.indexOf("updateActivationWizard();"));
  });

  it("puts the plan prompt above all workspace sections, including publishing setup", () => {
    const content = dashboardHtml.indexOf('<div class="content">');
    const banner = dashboardHtml.indexOf('<div class="trial-banner" id="trial-banner"');
    const firstSection = dashboardHtml.indexOf('<div class="section active" id="section-publish">');
    expect(banner).toBeGreaterThan(content);
    expect(banner).toBeLessThan(firstSection);
  });

  it("keeps an upgrade prompt after expiry only with server-confirmed zero publishing allowance", () => {
    const entitlements = { plan: "free", monthlyPublishLimit: 0 };
    for (const hoursLeft of [0, -1, -168]) {
      const state = trialBannerState(freeTrial(hoursLeft, { source: "dashboard" }), NOW, entitlements);
      expect(state).toMatchObject({
        daysLeft: 0,
        expired: true,
        headline: "Your 7-day trial has ended",
      });
    }
    expect(dashboardHtml).toContain(
      "Choose a plan to keep publishing. Your connected accounts and post history stay. No automatic charge.",
    );
  });

  it("never labels paid, internal, grace, unknown or still-entitled keys as expired trials", () => {
    const zero = { plan: "free", monthlyPublishLimit: 0 };
    for (const overrides of [
      { plan: "builder" }, { plan: "pro" }, { source: "internal" },
      { status: "canceled" }, { status: "past_due" }, { status: "trialing" },
      { status: undefined }, { graceUntil: new Date(NOW + HOUR).toISOString() },
      { trialExpiresAt: "invalid" }, { trialExpiresAt: undefined },
    ]) {
      expect(trialBannerState(freeTrial(-1, overrides), NOW, zero)).toBeNull();
    }
    for (const entitlements of [
      undefined, {}, { plan: "free" }, { plan: "free", monthlyPublishLimit: null },
      { plan: "free", monthlyPublishLimit: 300 },
      { plan: "builder", monthlyPublishLimit: 0 },
    ]) {
      expect(trialBannerState(freeTrial(-1), NOW, entitlements)).toBeNull();
    }
    // A stale server summary that still grants trial access wins over local time.
    expect(trialBannerState(freeTrial(-1), NOW, { plan: "free", monthlyPublishLimit: 300 })).toBeNull();
  });

  it("counts whole days left, with a singular and a final-day message", () => {
    expect(trialBannerState(freeTrial(168), NOW)?.headline).toBe(
      "7 days left in your trial",
    );
    // Day 5 of 7, when the reminder email also goes out.
    expect(trialBannerState(freeTrial(60), NOW)?.headline).toBe(
      "3 days left in your trial",
    );
    expect(trialBannerState(freeTrial(24), NOW)?.headline).toBe(
      "1 day left in your trial",
    );
    expect(trialBannerState(freeTrial(5), NOW)?.headline).toBe(
      "Less than a day left in your trial",
    );
    expect(trialBannerState(freeTrial(60), NOW)?.endsAt.toISOString()).toBe(
      new Date(NOW + 60 * HOUR).toISOString(),
    );
  });

  it("no longer names a Free usage month, even when the trial ends next month", () => {
    // Free has no publishing allowance to count trial use against, so the
    // state carries only the end and the headline.
    const sep29 = Date.parse("2026-09-29T12:00:00.000Z");
    const state = trialBannerState(
      { plan: "free", status: "active", trialExpiresAt: "2026-10-02T12:00:00.000Z" },
      sep29,
    );
    expect(state).not.toBeNull();
    expect(Object.keys(state!).sort()).toEqual(["daysLeft", "endsAt", "headline"]);
    expect(state?.endsAt.toISOString()).toBe("2026-10-02T12:00:00.000Z");
    expect(state?.headline).toBe("3 days left in your trial");
    expect(dashboardHtml).not.toContain("usageMonth");
  });

  it("links to the plan picker with the trial-banner ref and records the click", () => {
    expect(dashboardHtml).toContain('"/signup?ref=g1-trial-banner&plan=builder"');
    expect(dashboardHtml).not.toContain("promo=RIDEORDIE");
    const handler = dashboardHtml.slice(
      dashboardHtml.indexOf("function openTrialBannerUpgrade()"),
      dashboardHtml.indexOf("function openActivationUpgrade()"),
    );
    expect(handler).toContain('location.href = "/signup?ref=g1-trial-banner&plan=builder"');
    expect(handler).toContain('recordActivationEvent("trial_banner_upgrade_clicked"');
    expect(handler.indexOf("recordActivationEvent")).toBeLessThan(
      handler.indexOf("location.href"),
    );
    expect(dashboardHtml).toContain('onclick="openTrialBannerUpgrade()"');
  });

  it("is hidden by default and rendered from the active key's billing", () => {
    const css = dashboardHtml.slice(
      dashboardHtml.indexOf("      .trial-banner {"),
      dashboardHtml.indexOf("      .trial-banner.show {"),
    );
    expect(css).toContain("display: none;");
    expect(dashboardHtml).toContain('<div class="trial-banner" id="trial-banner" role="status">');
    const wizard = dashboardHtml.slice(
      dashboardHtml.indexOf("function updateActivationWizard()"),
      dashboardHtml.indexOf("function renderActivationTargets("),
    );
    expect(wizard).toContain("renderTrialBanner(currentBilling?.billing, currentBilling?.entitlements);");
    const render = dashboardHtml.slice(
      dashboardHtml.indexOf("function renderTrialBanner("),
      dashboardHtml.indexOf("function openTrialBannerUpgrade()"),
    );
    expect(render).toContain("activeKey ? trialBannerState(billing, Date.now(), entitlements) : null");
    expect(render).toContain('banner.classList.toggle("show", Boolean(state))');
  });

  it("says posting pauses after the trial and states the published plan prices", () => {
    // The pause the banner promises is what Free enforces.
    const free = entitlementsForPlan("free");
    expect(free.monthlyPublishLimit).toBe(0);
    expect(dashboardHtml).toContain(
      '". After that, posting from this key pauses until you pick a plan. Your connected accounts stay. No card, no automatic charge."',
    );
    expect(dashboardHtml).not.toContain("this key stays on Free");
    expect(dashboardHtml).not.toContain("counts toward");
    expect(dashboardHtml).not.toContain("this month's trial use");

    const builderPrice = `$${(BUILDER_LIST_PRICE_CENTS / 100).toFixed(2)}`;
    const proPrice = `$${(PRO_LIST_PRICE_CENTS / 100).toFixed(2)}`;
    expect(builderPrice).toBe("$5.99");
    expect(proPrice).toBe("$7.99");
    const priceLine = dashboardHtml.slice(
      dashboardHtml.indexOf('<span class="trial-banner-price"'),
      dashboardHtml.indexOf("</span", dashboardHtml.indexOf('<span class="trial-banner-price"')),
    );
    expect(priceLine).toContain(
      `Builder ${builderPrice}/mo · Pro with comments and messages ${proPrice}/mo`,
    );
    expect(priceLine).not.toContain("RIDEORDIE");
    expect(priceLine).not.toContain("$19");
    const button = dashboardHtml.slice(
      dashboardHtml.indexOf('onclick="openTrialBannerUpgrade()"'),
      dashboardHtml.indexOf('<span class="trial-banner-price"'),
    );
    expect(button).toContain("Pick a plan");
  });

  it("accepts the banner click as an allowlisted activation event", async () => {
    const events: AnalyticsEvent[] = [];
    const app = createApp({
      apiKeys: ["test-key"],
      adapter: createTestAdapter(),
      analytics: { isConfigured: () => true, record: (event) => events.push(event) },
    });
    await request(app)
      .post("/dashboard/api/activation/events")
      .set("x-api-key", "test-key")
      .send({
        name: "trial_banner_upgrade_clicked",
        step: "trial",
        source: "trial_banner",
        connectionCount: 2,
      })
      .expect(202);
    expect(events).toEqual([
      {
        eventType: "trial_banner_upgrade_clicked",
        properties: {
          plan: "unknown",
          step: "trial",
          source: "trial_banner",
          connectionCount: 2,
        },
      },
    ]);
  });
});
