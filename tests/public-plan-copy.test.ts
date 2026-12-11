import { describe, expect, it } from "vitest";
import { PUBLIC_PLAN_SUMMARY } from "../src/lib/public-plan-copy.js";
import { entitlementsForPlan, TRIAL_DURATION_MS, TRIAL_PUBLISH_LIMIT } from "../src/lib/api-key-store.js";
import { BUILDER_LIST_PRICE_CENTS, PRO_LIST_PRICE_CENTS, promotionCodeForPlan } from "../src/lib/billing-promotions.js";
import { X_TEXT_MONTHLY_LIMIT, X_LINK_PACK_CREDITS, X_LINK_PACK_PRICE_CENTS } from "../src/lib/x-usage-store.js";
import { searchHelp } from "../src/lib/inbox-tools.js";

describe("authoritative public support plan copy", () => {
  it("tracks current prices and attempt limits without changing entitlements", () => {
    expect(PUBLIC_PLAN_SUMMARY).toContain(`Builder: $${(BUILDER_LIST_PRICE_CENTS / 100).toFixed(2)}/month`);
    expect(PUBLIC_PLAN_SUMMARY).toContain(`Pro: $${(PRO_LIST_PRICE_CENTS / 100).toFixed(2)}/month`);
    for (const plan of ["builder", "pro"] as const) expect(PUBLIC_PLAN_SUMMARY).toContain(`${entitlementsForPlan(plan).monthlyPublishLimit!.toLocaleString("en-US")} destination publishes/month`);
    expect(PUBLIC_PLAN_SUMMARY).toContain(`${TRIAL_DURATION_MS / 86400000}-day`);
    expect(PUBLIC_PLAN_SUMMARY).toContain(`${TRIAL_PUBLISH_LIMIT} total destination publishes across the entire trial (not per month)`);
    expect(PUBLIC_PLAN_SUMMARY).toContain(`Free keys include ${entitlementsForPlan("free").monthlyPublishLimit} destination publishes`);
    expect(PUBLIC_PLAN_SUMMARY).toContain("Facebook and Instagram comments and messages");
    expect(PUBLIC_PLAN_SUMMARY).toContain("messaging eligibility/windows");
    expect(PUBLIC_PLAN_SUMMARY).toContain(`${X_TEXT_MONTHLY_LIMIT} text-only posts per key per UTC month`);
    expect(PUBLIC_PLAN_SUMMARY).toContain(`$${(X_LINK_PACK_PRICE_CENTS / 100).toFixed(2)} for ${X_LINK_PACK_CREDITS} credits`);
    expect(PUBLIC_PLAN_SUMMARY).toContain("do not bypass trial or plan limits");
  });
  it("does not sell legacy Starter or retired founder discounts", () => {
    expect(PUBLIC_PLAN_SUMMARY).toContain("existing subscriptions only");
    expect(PUBLIC_PLAN_SUMMARY).toContain("RIDEORDIE is retired and ignored for new Checkout");
    expect(promotionCodeForPlan("builder", "RIDEORDIE")).toBeUndefined();
    expect(PUBLIC_PLAN_SUMMARY).not.toMatch(/\$19|\$49|10,000|100 publishes/);
    expect(PUBLIC_PLAN_SUMMARY).toContain("do not infer a customer's price");
  });
  it.each(["pricing", "platforms", "rate limits"])("shares the exact summary in %s help", (query) => {
    const hits = searchHelp(query, 10);
    expect(hits.some((topic) => topic.body.includes(PUBLIC_PLAN_SUMMARY))).toBe(true);
    for (const topic of hits) expect(topic.body).not.toMatch(/Free 100|Pro 10k|\$49|\$19/);
  });
});
