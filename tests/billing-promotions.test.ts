import { describe, expect, it } from "vitest";
import {
  assertBuilderProductIsDistinct,
  assertRideOrDieCouponMatches,
  isRetiredRideOrDieCouponId,
  LEGACY_RIDE_OR_DIE_COUPON_ID,
  PREVIOUS_RIDE_OR_DIE_COUPON_ID,
  RETIRED_RIDE_OR_DIE_COUPON_ID,
  promotionCodeForPlan,
  promotionCouponId,
  RIDE_OR_DIE_AMOUNT_OFF,
  RIDE_OR_DIE_COUPON_ID,
  rideOrDieCouponProductParams,
  stripeCouponScopeExpansionParams,
  subscriptionDiscountCouponIds,
} from "../src/lib/billing-promotions.js";

describe("billing promotion policy", () => {
  it("drops retired RIDEORDIE on every plan while normalizing other codes", () => {
    for (const plan of ["starter", "builder", "pro"] as const) {
      expect(promotionCodeForPlan(plan, "RIDEORDIE")).toBeUndefined();
      expect(promotionCodeForPlan(plan, " rideordie ")).toBeUndefined();
      expect(promotionCodeForPlan(plan, "rideOrDie")).toBeUndefined();
    }
    expect(promotionCodeForPlan("starter", " sample20 ")).toBe("SAMPLE20");
    expect(promotionCodeForPlan("builder", " sample20 ")).toBe("SAMPLE20");
    expect(promotionCodeForPlan("pro", "sample20")).toBe("SAMPLE20");
    expect(promotionCodeForPlan("builder", "   ")).toBeUndefined();
    expect(promotionCodeForPlan("builder")).toBeUndefined();
  });

  it("builds and verifies the exact Builder-only founder coupon contract", () => {
    expect(rideOrDieCouponProductParams("prod_builder")).toEqual({
      "applies_to[products][]": "prod_builder",
    });
    expect(
      new URLSearchParams(
        rideOrDieCouponProductParams("prod_builder"),
      ).toString(),
    ).toBe("applies_to%5Bproducts%5D%5B%5D=prod_builder");
    expect(stripeCouponScopeExpansionParams()).toEqual({
      "expand[]": "applies_to",
    });
    expect(RIDE_OR_DIE_AMOUNT_OFF).toBe(901);
    expect(RIDE_OR_DIE_COUPON_ID).toContain("builder-forever-v4");
    expect(
      new URLSearchParams(stripeCouponScopeExpansionParams()).toString(),
    ).toBe("expand%5B%5D=applies_to");
    expect(() => rideOrDieCouponProductParams(" ")).toThrow(
      "A Builder Stripe Product ID is required",
    );

    const exactCoupon = {
      id: RIDE_OR_DIE_COUPON_ID,
      valid: true,
      amount_off: RIDE_OR_DIE_AMOUNT_OFF,
      currency: "usd",
      duration: "forever",
      percent_off: null,
      applies_to: { products: ["prod_builder"] },
    };
    expect(() =>
      assertRideOrDieCouponMatches(exactCoupon, "prod_builder"),
    ).not.toThrow();
    expect(() =>
      assertRideOrDieCouponMatches(
        { ...exactCoupon, percent_off: undefined },
        "prod_builder",
      ),
    ).not.toThrow();

    for (const invalidCoupon of [
      { ...exactCoupon, amount_off: RIDE_OR_DIE_AMOUNT_OFF - 1 },
      { ...exactCoupon, currency: "eur" },
      { ...exactCoupon, duration: "once" },
      { ...exactCoupon, percent_off: 25 },
      { ...exactCoupon, applies_to: undefined },
      { ...exactCoupon, applies_to: { products: ["prod_starter"] } },
      {
        ...exactCoupon,
        applies_to: { products: ["prod_builder", "prod_pro"] },
      },
      {
        ...exactCoupon,
        applies_to: { products: ["prod_builder", 1] },
      },
    ]) {
      expect(() =>
        assertRideOrDieCouponMatches(invalidCoupon, "prod_builder"),
      ).toThrow(RIDE_OR_DIE_COUPON_ID);
    }
  });

  it("blocks retired and v4 RIDEORDIE coupons from other plans", () => {
    expect(
      isRetiredRideOrDieCouponId(LEGACY_RIDE_OR_DIE_COUPON_ID),
    ).toBe(true);
    expect(
      isRetiredRideOrDieCouponId(RETIRED_RIDE_OR_DIE_COUPON_ID),
    ).toBe(true);
    expect(
      isRetiredRideOrDieCouponId(PREVIOUS_RIDE_OR_DIE_COUPON_ID),
    ).toBe(true);
    expect(RIDE_OR_DIE_COUPON_ID).toBe(
      "socialfanout-ride-or-die-builder-forever-v4",
    );
    expect(isRetiredRideOrDieCouponId(RIDE_OR_DIE_COUPON_ID)).toBe(true);
    expect(isRetiredRideOrDieCouponId("ordinary-coupon")).toBe(false);
  });

  it("reads legacy and current expanded Stripe discount coupon shapes", () => {
    expect(
      subscriptionDiscountCouponIds({
        discounts: [{ coupon: LEGACY_RIDE_OR_DIE_COUPON_ID }],
      }),
    ).toEqual([LEGACY_RIDE_OR_DIE_COUPON_ID]);
    expect(
      subscriptionDiscountCouponIds({
        discounts: [{ coupon: { id: LEGACY_RIDE_OR_DIE_COUPON_ID } }],
      }),
    ).toEqual([LEGACY_RIDE_OR_DIE_COUPON_ID]);
    expect(
      subscriptionDiscountCouponIds({
        discounts: [
          {
            source: {
              type: "coupon",
              coupon: LEGACY_RIDE_OR_DIE_COUPON_ID,
            },
          },
        ],
      }),
    ).toEqual([LEGACY_RIDE_OR_DIE_COUPON_ID]);
    expect(
      subscriptionDiscountCouponIds({
        discount: {
          source: {
            type: "coupon",
            coupon: { id: LEGACY_RIDE_OR_DIE_COUPON_ID },
          },
        },
      }),
    ).toEqual([LEGACY_RIDE_OR_DIE_COUPON_ID]);
    expect(subscriptionDiscountCouponIds({ discounts: [] })).toEqual([]);
    expect(subscriptionDiscountCouponIds({ discount: null })).toEqual([]);
  });

  it("marks missing or unexpanded Stripe discount state as unknown", () => {
    expect(subscriptionDiscountCouponIds({})).toBeUndefined();
    expect(
      subscriptionDiscountCouponIds({ discounts: null }),
    ).toBeUndefined();
    expect(
      subscriptionDiscountCouponIds({ discounts: ["di_unexpanded"] }),
    ).toBeUndefined();
    expect(
      subscriptionDiscountCouponIds({
        discounts: [{ source: { type: "coupon" } }],
      }),
    ).toBeUndefined();
    expect(
      subscriptionDiscountCouponIds({
        discounts: [{ source: { type: "promotion_code" } }],
      }),
    ).toBeUndefined();
  });

  it("fails closed when Builder shares a Stripe Product with another plan", () => {
    expect(() =>
      assertBuilderProductIsDistinct({
        starter: "prod_starter",
        builder: "prod_builder",
        pro: "prod_pro",
      }),
    ).not.toThrow();
    expect(() =>
      assertBuilderProductIsDistinct({
        starter: "prod_shared",
        builder: "prod_shared",
        pro: "prod_pro",
      }),
    ).toThrow("starter and Builder share Stripe Product prod_shared");
    expect(() =>
      assertBuilderProductIsDistinct({
        starter: "prod_starter",
        builder: "prod_shared",
        pro: "prod_shared",
      }),
    ).toThrow("pro and Builder share Stripe Product prod_shared");
  });

  it("reads current and legacy Stripe promotion coupon references", () => {
    expect(
      promotionCouponId({ promotion: { coupon: RIDE_OR_DIE_COUPON_ID } }),
    ).toBe(RIDE_OR_DIE_COUPON_ID);
    expect(
      promotionCouponId({
        promotion: { coupon: { id: RIDE_OR_DIE_COUPON_ID } },
      }),
    ).toBe(RIDE_OR_DIE_COUPON_ID);
    expect(
      promotionCouponId({ coupon: { id: "legacy-coupon" } }),
    ).toBe("legacy-coupon");
  });
});
