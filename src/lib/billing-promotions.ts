export type PromotionPlanId = "starter" | "builder" | "pro";

export const RIDE_OR_DIE_CODE = "RIDEORDIE";
export const LEGACY_RIDE_OR_DIE_COUPON_ID =
  "socialfanout-ride-or-die-forever";
export const RETIRED_RIDE_OR_DIE_COUPON_ID =
  "socialfanout-ride-or-die-builder-forever-v2";
export const PREVIOUS_RIDE_OR_DIE_COUPON_ID =
  "socialfanout-ride-or-die-builder-forever-v3";
export const RIDE_OR_DIE_COUPON_ID =
  "socialfanout-ride-or-die-builder-forever-v4";
export const RIDE_OR_DIE_AMOUNT_OFF = 901;
/**
 * List prices in USD cents, as sold by the Stripe Builder and Pro prices and
 * shown on public/signup.html. Lifecycle email copy reads these.
 */
export const BUILDER_LIST_PRICE_CENTS = 599;
export const PRO_LIST_PRICE_CENTS = BUILDER_LIST_PRICE_CENTS + 200;

const RETIRED_RIDE_OR_DIE_COUPON_IDS = new Set([
  LEGACY_RIDE_OR_DIE_COUPON_ID,
  RETIRED_RIDE_OR_DIE_COUPON_ID,
  PREVIOUS_RIDE_OR_DIE_COUPON_ID,
  // Keep the existing Builder discount on this id, but never carry it to
  // another plan. The id stays fixed when the promotion is replaced.
  "socialfanout-ride-or-die-builder-forever-v4",
]);

/**
 * Keep plan/promotion compatibility authoritative on the server. RIDEORDIE is
 * retired, so it never reaches Checkout.
 */
export function promotionCodeForPlan(
  _plan: PromotionPlanId,
  promotionCode?: string,
): string | undefined {
  const normalized = promotionCode?.trim().toUpperCase();
  if (!normalized) return undefined;
  if (normalized === RIDE_OR_DIE_CODE) return undefined;
  return normalized;
}

/** Stripe metadata that marks a promotion code as belonging to this product. */
export const PROMOTION_PRODUCT_METADATA = "social_publisher_api";

/**
 * Decide whether a Stripe promotion code may be applied at self-serve
 * Checkout. A Stripe account can serve more than one product, and a caller
 * can type any code, so the code must be marked for this product. A coupon
 * that takes the whole price off is accepted only when Stripe itself bounds
 * who can redeem it: a redemption cap or a single named customer.
 */
export function promotionAllowedAtCheckout(
  promotionCode: Record<string, unknown>,
  coupon: Record<string, unknown> | undefined,
): boolean {
  const metadata = isRecord(promotionCode.metadata)
    ? promotionCode.metadata
    : undefined;
  if (metadata?.product !== PROMOTION_PRODUCT_METADATA) return false;
  if (!coupon) return false;

  const percentOff = coupon.percent_off;
  const amountOff = coupon.amount_off;
  const hasPercent = typeof percentOff === "number" && Number.isFinite(percentOff);
  const hasAmount = typeof amountOff === "number" && Number.isFinite(amountOff);
  if (!hasPercent && !hasAmount) return false;

  // A fixed amount can cover either plan's whole price too, so treat any
  // amount at or above the cheaper list price as a full discount.
  const fullDiscount =
    (hasPercent && percentOff >= 100) ||
    (hasAmount && amountOff >= BUILDER_LIST_PRICE_CENTS);
  if (!fullDiscount) return true;

  const capped =
    typeof promotionCode.max_redemptions === "number" &&
    promotionCode.max_redemptions > 0;
  const namedCustomer =
    (typeof promotionCode.customer === "string" && promotionCode.customer !== "") ||
    isRecord(promotionCode.customer);
  return capped || namedCustomer;
}

/** The expanded coupon on a promotion code, in either Stripe response shape. */
export function promotionCouponObject(
  promotionCode: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const promotion = isRecord(promotionCode.promotion)
    ? promotionCode.promotion
    : undefined;
  if (isRecord(promotion?.coupon)) return promotion.coupon;
  if (isRecord(promotionCode.coupon)) return promotionCode.coupon;
  return undefined;
}

export function rideOrDieCouponProductParams(
  builderProductId: string,
): Record<string, string> {
  const productId = builderProductId.trim();
  if (!productId) {
    throw new Error("A Builder Stripe Product ID is required for RIDEORDIE.");
  }
  return { "applies_to[products][]": productId };
}

/** Stripe returns Coupon.applies_to as null unless this field is expanded. */
export function stripeCouponScopeExpansionParams(): Record<string, string> {
  return { "expand[]": "applies_to" };
}

export function isRetiredRideOrDieCouponId(
  couponId: string,
): boolean {
  return RETIRED_RIDE_OR_DIE_COUPON_IDS.has(couponId);
}

export function assertBuilderProductIsDistinct(planProducts: {
  starter: string;
  builder: string;
  pro: string;
}): void {
  for (const plan of ["starter", "pro"] as const) {
    if (planProducts[plan] === planProducts.builder) {
      throw new Error(
        `RIDEORDIE cannot be product-restricted while ${plan} and Builder share Stripe Product ${planProducts.builder}. Configure a distinct Builder Product before rotating the promotion code.`,
      );
    }
  }
}

export function assertRideOrDieCouponMatches(
  coupon: Record<string, unknown>,
  builderProductId: string,
): void {
  const economicsMatch =
    coupon.id === RIDE_OR_DIE_COUPON_ID &&
    coupon.valid === true &&
    coupon.amount_off === RIDE_OR_DIE_AMOUNT_OFF &&
    coupon.currency === "usd" &&
    coupon.duration === "forever" &&
    (coupon.percent_off === null || coupon.percent_off === undefined);
  const appliesTo = isRecord(coupon.applies_to) ? coupon.applies_to : undefined;
  const products = Array.isArray(appliesTo?.products)
    ? appliesTo.products
    : [];
  if (
    !economicsMatch ||
    products.length !== 1 ||
    products[0] !== builderProductId
  ) {
    throw new Error(
      `Stripe coupon ${RIDE_OR_DIE_COUPON_ID} must be valid, take exactly $9.01 USD off forever with no percent discount, and apply only to Builder product ${builderProductId}.`,
    );
  }
}

/**
 * Returns coupon ids only when Stripe supplied a complete expanded discount
 * state. Undefined means a non-Builder plan change must fail closed.
 */
export function subscriptionDiscountCouponIds(
  subscription: Record<string, unknown>,
): string[] | undefined {
  const discountEntries: unknown[] = [];
  let statePresent = false;

  if (hasOwn(subscription, "discounts")) {
    statePresent = true;
    if (!Array.isArray(subscription.discounts)) return undefined;
    discountEntries.push(...subscription.discounts);
  }

  if (hasOwn(subscription, "discount")) {
    statePresent = true;
    if (subscription.discount !== null) {
      discountEntries.push(subscription.discount);
    }
  }

  if (!statePresent) return undefined;

  const couponIds = new Set<string>();
  for (const discount of discountEntries) {
    const couponId = discountCouponId(discount);
    if (!couponId) return undefined;
    couponIds.add(couponId);
  }
  return [...couponIds];
}

export function promotionCouponId(
  promotionCode: Record<string, unknown>,
): string | undefined {
  const promotion = isRecord(promotionCode.promotion)
    ? promotionCode.promotion
    : undefined;
  const currentCoupon = promotion?.coupon;
  if (typeof currentCoupon === "string") return currentCoupon;
  if (isRecord(currentCoupon) && typeof currentCoupon.id === "string") {
    return currentCoupon.id;
  }

  const legacyCoupon = promotionCode.coupon;
  if (typeof legacyCoupon === "string") return legacyCoupon;
  if (isRecord(legacyCoupon) && typeof legacyCoupon.id === "string") {
    return legacyCoupon.id;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function discountCouponId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  if (hasOwn(value, "coupon")) return expandableId(value.coupon);

  const source = isRecord(value.source) ? value.source : undefined;
  if (!source || source.type !== "coupon" || !hasOwn(source, "coupon")) {
    return undefined;
  }
  return expandableId(source.coupon);
}

function expandableId(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
  if (isRecord(value) && typeof value.id === "string" && value.id.trim()) {
    return value.id;
  }
  return undefined;
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}
