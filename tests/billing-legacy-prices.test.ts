import { describe, expect, it, vi } from "vitest";
import { createStripeBillingClient } from "../src/lib/billing.js";
import { loadEnv } from "../src/lib/env.js";

describe("retired Stripe prices", () => {
  it("keep mapping existing subscriptions to their plan after the list price changes", () => {
    const client = createStripeBillingClient({
      stripeSecretKey: "sk_test_x",
      stripeBuilderPriceId: "price_builder_599",
      stripeProPriceId: "price_pro_799",
      stripeLegacyBuilderPriceIds: ["price_builder_999", "price_builder_1900"],
      stripeLegacyProPriceIds: ["price_pro_1199", "price_pro_4900"],
    });
    expect(client.planForPriceId?.("price_builder_599")).toBe("builder");
    expect(client.planForPriceId?.("price_builder_999")).toBe("builder");
    expect(client.planForPriceId?.("price_pro_799")).toBe("pro");
    expect(client.planForPriceId?.("price_pro_1199")).toBe("pro");
    expect(client.planForPriceId?.("price_builder_1900")).toBe("builder");
    expect(client.planForPriceId?.("price_pro_4900")).toBe("pro");
    expect(client.planForPriceId?.("price_unknown")).toBeUndefined();
  });

  it.each([
    ["builder", "price_builder_999"],
    ["pro", "price_pro_1199"],
  ] as const)("keeps the existing monthly %s price when the customer selects the same plan", async (plan, currentPriceId) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
      id: "sub_existing",
      status: "active",
      items: { data: [{ id: "si_existing", price: { id: currentPriceId } }] },
    }));
    const client = createStripeBillingClient({
      stripeSecretKey: "sk_test_fixture",
      stripeBuilderPriceId: "price_builder_599",
      stripeProPriceId: "price_pro_799",
      stripeLegacyBuilderPriceIds: ["price_builder_999"],
      stripeLegacyProPriceIds: ["price_pro_1199"],
    }, fetch);

    await expect(client.changeSubscriptionPlan?.({
      subscriptionId: "sub_existing",
      plan,
    })).resolves.toMatchObject({ plan, currentPriceId });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1]?.method).toBe("GET");
  });

  it("reads comma-separated retired price IDs from the environment", () => {
    const env = loadEnv({
      STRIPE_LEGACY_BUILDER_PRICE_IDS: " price_a, price_b ,",
      STRIPE_LEGACY_PRO_PRICE_IDS: "price_c",
      STRIPE_LEGACY_BUILDER_ANNUAL_PRICE_IDS: " price_y, price_z ,",
      STRIPE_LEGACY_PRO_ANNUAL_PRICE_IDS: "price_p",
    });
    expect(env.stripeLegacyBuilderPriceIds).toEqual(["price_a", "price_b"]);
    expect(env.stripeLegacyProPriceIds).toEqual(["price_c"]);
    expect(env.annualBilling?.legacyBuilderPriceIds).toEqual(["price_y", "price_z"]);
    expect(env.annualBilling?.legacyProPriceIds).toEqual(["price_p"]);
  });
});
