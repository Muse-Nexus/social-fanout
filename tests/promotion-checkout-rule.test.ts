import { describe, expect, it } from "vitest";
import { createStripeBillingClient } from "../src/lib/billing.js";
import { promotionAllowedAtCheckout } from "../src/lib/billing-promotions.js";

const ours = { product: "social_publisher_api" };

describe("promotionAllowedAtCheckout", () => {
  it("accepts a partial discount marked for this product", () => {
    expect(
      promotionAllowedAtCheckout(
        { metadata: ours, max_redemptions: null, customer: null },
        { percent_off: 25, amount_off: null },
      ),
    ).toBe(true);
  });

  it("refuses a code that belongs to another product", () => {
    expect(
      promotionAllowedAtCheckout(
        { metadata: { product: "another_product" }, max_redemptions: 1 },
        { percent_off: 10 },
      ),
    ).toBe(false);
    expect(promotionAllowedAtCheckout({}, { percent_off: 10 })).toBe(false);
  });

  it("refuses an uncapped full discount", () => {
    expect(
      promotionAllowedAtCheckout(
        { metadata: ours, max_redemptions: null, customer: null },
        { percent_off: 100 },
      ),
    ).toBe(false);
    expect(
      promotionAllowedAtCheckout(
        { metadata: ours, max_redemptions: null, customer: null },
        { amount_off: 999 },
      ),
    ).toBe(false);
  });

  it("accepts a full discount that Stripe bounds", () => {
    expect(
      promotionAllowedAtCheckout({ metadata: ours, max_redemptions: 1 }, { percent_off: 100 }),
    ).toBe(true);
    expect(
      promotionAllowedAtCheckout({ metadata: ours, customer: "cus_123" }, { percent_off: 100 }),
    ).toBe(true);
  });

  it("refuses when the coupon is unknown", () => {
    expect(promotionAllowedAtCheckout({ metadata: ours }, undefined)).toBe(false);
    expect(promotionAllowedAtCheckout({ metadata: ours }, {})).toBe(false);
  });
});

describe("checkout promotion lookup", () => {
  it("never opens Checkout for an uncapped comp code", async () => {
    const urls: string[] = [];
    const fetchMock: typeof fetch = async (url) => {
      urls.push(String(url));
      if (String(url).startsWith("https://api.stripe.com/v1/promotion_codes")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "promo_comp",
                active: true,
                metadata: ours,
                max_redemptions: null,
                customer: null,
                promotion: { type: "coupon", coupon: { id: "comp-forever", percent_off: 100 } },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    };
    const client = createStripeBillingClient(
      {
        stripeSecretKey: "sk_test_123",
        stripeBuilderPriceId: "price_builder",
        billingSuccessUrl: "https://socialfanout.com/signup?checkout=success",
        billingCancelUrl: "https://socialfanout.com/signup?checkout=cancelled",
      },
      fetchMock,
    );

    await expect(
      client.createCheckoutSession({ plan: "builder", promotionCode: "SAMPLECOMP" }),
    ).rejects.toThrow("Promotion code is invalid or inactive.");
    expect(urls.some((url) => url.includes("/checkout/sessions"))).toBe(false);
  });
});
