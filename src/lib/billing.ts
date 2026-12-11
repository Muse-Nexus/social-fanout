import { createAnnualBilling, parseBillingCadence, AnnualBillingError, type AnnualBillingConfig, type AnnualReadiness, type AnnualPublicAvailability, type BillingCadence } from "./billing-annual.js";
import { createBillingCatalogReadiness, type CatalogSnapshot, type CatalogPlan } from './billing-catalog-readiness.js';
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  ATTRIBUTION_KEYS,
  normalizeAttribution,
  type Attribution,
} from "./attribution.js";
import {
  isRetiredRideOrDieCouponId,
  promotionAllowedAtCheckout,
  promotionCodeForPlan,
  promotionCouponId,
  promotionCouponObject,
  RIDE_OR_DIE_CODE,
  subscriptionDiscountCouponIds,
} from "./billing-promotions.js";
import { X_LINK_PACK_CREDITS } from "./x-usage-store.js";

export type BillingEnv = {
  annualBilling?: AnnualBillingConfig;
  /** Production opt-in; does not change existing subscriber reconciliation. */
  enableCatalogGuard?: boolean;
  stripeSecretKey?: string;
  stripeWebhookSecret?: string;
  stripePriceId?: string;
  stripeStarterPriceId?: string;
  stripeBuilderPriceId?: string;
  stripeProPriceId?: string;
  /**
   * Retired prices that existing subscriptions still pay. They keep mapping to
   * their plan for webhooks and reconciliation; new checkout never uses them.
   */
  stripeLegacyBuilderPriceIds?: string[];
  stripeLegacyProPriceIds?: string[];
  stripeXLinkPackPriceId?: string;
  billingSuccessUrl?: string;
  billingCancelUrl?: string;
  billingPortalReturnUrl?: string;
  /**
   * Social Fanout's own billing portal configuration. A Stripe account that
   * serves more than one product has a default portal that can't carry
   * Social Fanout's terms and privacy links. Unset uses the account default.
   */
  billingPortalConfigurationId?: string;
};

export type BillingPlanId = "starter" | "builder" | "pro";

export type CheckoutSessionRequest = {
  annualOfferId?: string;
  cadence?: BillingCadence;
  plan?: BillingPlanId;
  priceId?: string;
  promotionCode?: string;
  successUrl?: string;
  cancelUrl?: string;
  customerEmail?: string;
  apiKeyId?: string;
  userId?: string;
  attribution?: Attribution;
};

export type CheckoutSession = {
  id: string;
  url: string;
};

export type XLinkPackCheckoutSessionRequest = {
  apiKeyId: string;
  customerId?: string;
  successUrl?: string;
  cancelUrl?: string;
};

export type CheckoutSessionCompletion = {
  id: string;
  status?: string;
  paymentStatus?: string;
  customerId?: string;
  customerEmail?: string;
  subscriptionId?: string;
  plan?: BillingPlanId;
  product?: string;
  apiKeyId?: string;
  userId?: string;
  attribution?: Attribution;
};

export type PortalSessionRequest = {
  customerId: string;
  returnUrl?: string;
};

export type PortalSession = {
  id: string;
  url: string;
};

export type BillingWebhookEvent = {
  id: string;
  type: string;
  created?: number;
  livemode?: boolean;
  data: { object: unknown };
};

export type ChangePlanRequest = {
  cadence?: BillingCadence;
  subscriptionId: string;
  plan: BillingPlanId;
  /** Stripe proration behavior. Defaults to "create_prorations". */
  prorationBehavior?: "create_prorations" | "none" | "always_invoice";
};

export type ChangePlanResult = {
  subscriptionId: string;
  status: string;
  plan: BillingPlanId;
  currentPriceId: string;
};

export type BillingClient = {
  getAnnualAvailability?(): Promise<AnnualPublicAvailability>;
  checkCatalogReadiness?(): Promise<CatalogSnapshot & { annual?: AnnualReadiness }>;
  annualSubscriptionPlan?(subscription: Record<string, unknown>): BillingPlanId | undefined;
  /** Read current Stripe state; webhook payloads are unordered historical snapshots. */
  retrieveSubscription?(subscriptionId: string): Promise<Record<string, unknown>>;
  createCheckoutSession(
    request: CheckoutSessionRequest,
  ): Promise<CheckoutSession>;
  createXLinkPackCheckoutSession?(
    request: XLinkPackCheckoutSessionRequest,
  ): Promise<CheckoutSession>;
  retrieveCheckoutSession(
    sessionId: string,
  ): Promise<CheckoutSessionCompletion>;
  createPortalSession(request: PortalSessionRequest): Promise<PortalSession>;
  changeSubscriptionPlan?(request: ChangePlanRequest): Promise<ChangePlanResult>;
  verifyWebhook(payload: Buffer, signatureHeader: string): BillingWebhookEvent;
  planForPriceId?(priceId: string): BillingPlanId | undefined;
  /**
   * Read-only: whether Stripe currently has an active promotion code with this
   * exact code, using the same lookup Checkout uses to apply it.
   */
  isPromotionCodeActive?(code: string): Promise<boolean>;
};

export class BillingInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BillingInputError";
  }
}

export class BillingPlanChangeBlockedError extends BillingInputError {
  constructor(message: string) {
    super(message);
    this.name = "BillingPlanChangeBlockedError";
  }
}

export function createStripeBillingClient(
  env: BillingEnv,
  fetchImpl: typeof fetch = fetch,
 ): BillingClient {
  const annual = createAnnualBilling({
    config: env.annualBilling,
    monthlyPriceIds: [env.stripePriceId, env.stripeBuilderPriceId, env.stripeProPriceId, env.stripeStarterPriceId, env.stripeXLinkPackPriceId, ...(env.stripeLegacyBuilderPriceIds ?? []), ...(env.stripeLegacyProPriceIds ?? [])].filter((id): id is string => Boolean(id)),
    livemode: Boolean(env.stripeSecretKey?.startsWith("sk_live_") || env.stripeSecretKey?.startsWith("rk_live_")),
    retrievePrice: id => stripeGet(fetchImpl, required(env.stripeSecretKey, "STRIPE_SECRET_KEY"), `https://api.stripe.com/v1/prices/${encodeURIComponent(id)}`, 10_000),
  });
  const catalog=createBillingCatalogReadiness({
    configured:Boolean(env.stripeSecretKey),livemode:Boolean(env.stripeSecretKey?.startsWith('sk_live_')||env.stripeSecretKey?.startsWith('rk_live_')),
    priceIds:{builder:env.stripeBuilderPriceId??env.stripePriceId,pro:env.stripeProPriceId,x_link_pack:env.stripeXLinkPackPriceId},
    retrievePrice:id=>stripeGet(fetchImpl,required(env.stripeSecretKey,'STRIPE_SECRET_KEY'),`https://api.stripe.com/v1/prices/${encodeURIComponent(id)}`,10_000),
  });
  async function guard(plan:CatalogPlan){
    if(!env.enableCatalogGuard)return;
    const check=(await catalog.check()).checks[plan];
    if(check.verifiedMatch===false)throw new BillingInputError('Paid checkout is temporarily unavailable because its configured price does not match the published plan.');
  }
  return {
    getAnnualAvailability: () => annual.publicAvailability(),
    checkCatalogReadiness:async()=>({...await catalog.check(), annual: await annual.check()}),
    annualSubscriptionPlan: subscription => annual.subscriptionPlan(subscription),
    async isPromotionCodeActive(code) {
      const secretKey = required(env.stripeSecretKey, "STRIPE_SECRET_KEY");
      const query = new URLSearchParams({
        code,
        active: "true",
        limit: "1",
      });
      const json = await stripeGet<StripePromotionCodeListResponse>(
        fetchImpl,
        secretKey,
        `https://api.stripe.com/v1/promotion_codes?${query.toString()}`,
        10_000,
      );
      const data = Array.isArray(json.data) ? json.data : [];
      return data.some(
        (item) =>
          isRecord(item) &&
          typeof item.id === "string" &&
          item.active === true &&
          typeof item.code === "string" &&
          item.code.toUpperCase() === code.toUpperCase(),
      );
    },
    async retrieveSubscription(subscriptionId) {
      const secretKey = required(env.stripeSecretKey, "STRIPE_SECRET_KEY");
      return stripeGet<Record<string, unknown>>(
        fetchImpl,
        secretKey,
        `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}?expand%5B%5D=latest_invoice`,
        10_000,
      );
    },
    async createCheckoutSession(request) {
      const secretKey = required(env.stripeSecretKey, "STRIPE_SECRET_KEY");
      const plan = request.plan ?? "builder";
      let cadence: BillingCadence;
      let annualPrice: string | undefined;
      try {
        cadence = parseBillingCadence(request.cadence);
        if (cadence === "year" && request.annualOfferId !== annual.offerId(plan)) throw new AnnualBillingError("Annual offer changed. Refresh the plan selection before continuing.");
        annualPrice = await annual.checkout(plan, cadence, request.promotionCode, request.priceId);
      } catch (error) {
        if (error instanceof AnnualBillingError) throw new BillingInputError(error.message);
        throw error;
      }
      const priceId = annualPrice ?? request.priceId ?? priceIdForPlan(env, plan);
      if(cadence === "month" && plan!=="starter" && priceId===priceIdForPlan(env,plan))await guard(plan);
      const successUrl =
        request.successUrl ??
        required(env.billingSuccessUrl, "BILLING_SUCCESS_URL");
      let cancelUrl =
        request.cancelUrl ??
        required(env.billingCancelUrl, "BILLING_CANCEL_URL");

      if (cadence === "year") {
        const returnUrl = new URL(cancelUrl);
        returnUrl.searchParams.set("plan", plan);
        returnUrl.searchParams.set("cadence", "year");
        cancelUrl = returnUrl.toString();
      }
      const body = new URLSearchParams({
        mode: "subscription",
        success_url: successUrl,
        cancel_url: cancelUrl,
        "line_items[0][price]": priceId,
        "line_items[0][quantity]": "1",
        "metadata[product]": "social_publisher_api",
        "metadata[plan]": plan,
        "subscription_data[metadata][product]": "social_publisher_api",
        "subscription_data[metadata][plan]": plan,
      });

      if (cadence === "year") {
        body.set("metadata[cadence]", "year");
        body.set("subscription_data[metadata][cadence]", "year");
        body.set("metadata[terms_version]", env.annualBilling!.termsVersion!);
        body.set("subscription_data[metadata][terms_version]", env.annualBilling!.termsVersion!);
      }
      const promotionCode = promotionCodeForPlan(plan, request.promotionCode);
      const effectivePromotionCode =
        promotionCode === RIDE_OR_DIE_CODE &&
        priceId !== priceIdForPlan(env, "builder")
          ? undefined
          : promotionCode;

      if (effectivePromotionCode) {
        const promotionCodeId = await lookupPromotionCodeId(
          fetchImpl,
          secretKey,
          effectivePromotionCode,
        );
        body.set("discounts[0][promotion_code]", promotionCodeId);
        body.set("metadata[promotion_code]", effectivePromotionCode);
        body.set(
          "subscription_data[metadata][promotion_code]",
          effectivePromotionCode,
        );
      }

      if (request.customerEmail) {
        body.set("customer_email", request.customerEmail);
      }
      if (request.userId) {
        body.set("client_reference_id", request.userId);
        body.set("metadata[user_id]", request.userId);
        body.set("subscription_data[metadata][user_id]", request.userId);
      }
      if (request.apiKeyId) {
        body.set("metadata[api_key_id]", request.apiKeyId);
        body.set("subscription_data[metadata][api_key_id]", request.apiKeyId);
      }
      if (request.apiKeyId && request.userId) {
        body.set("metadata[fulfillment_version]", "owned_key_v1");
        body.set(
          "subscription_data[metadata][fulfillment_version]",
          "owned_key_v1",
        );
      }
      for (const [key, value] of Object.entries(
        normalizeAttribution(request.attribution),
      )) {
        body.set(`metadata[attribution_${key}]`, value);
        body.set(`subscription_data[metadata][attribution_${key}]`, value);
      }

      const json = await stripeRequest<StripeSessionResponse>(
        fetchImpl,
        secretKey,
        "https://api.stripe.com/v1/checkout/sessions",
        body,
      );

      return parseSession(json, "checkout");
    },

    async retrieveCheckoutSession(sessionId) {
      const secretKey = required(env.stripeSecretKey, "STRIPE_SECRET_KEY");
      const json = await stripeGet<StripeCheckoutSessionResponse>(
        fetchImpl,
        secretKey,
        `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
      );
      return parseCheckoutCompletion(json);
    },

    async createXLinkPackCheckoutSession(request) {
      await guard("x_link_pack");
      const secretKey = required(env.stripeSecretKey, "STRIPE_SECRET_KEY");
      const priceId = required(
        env.stripeXLinkPackPriceId,
        "STRIPE_X_LINK_PACK_PRICE_ID",
      );
      const successUrl =
        request.successUrl ??
        required(env.billingSuccessUrl, "BILLING_SUCCESS_URL");
      const cancelUrl =
        request.cancelUrl ??
        required(env.billingCancelUrl, "BILLING_CANCEL_URL");
      const body = new URLSearchParams({
        mode: "payment",
        success_url: successUrl,
        cancel_url: cancelUrl,
        "line_items[0][price]": priceId,
        "line_items[0][quantity]": "1",
        "metadata[product]": "social_fanout_x_link_pack",
        "metadata[api_key_id]": request.apiKeyId,
        "metadata[credits]": String(X_LINK_PACK_CREDITS),
      });
      if (request.customerId) body.set("customer", request.customerId);

      const json = await stripeRequest<StripeSessionResponse>(
        fetchImpl,
        secretKey,
        "https://api.stripe.com/v1/checkout/sessions",
        body,
      );
      return parseSession(json, "X Link Pack checkout");
    },

    async createPortalSession(request) {
      const secretKey = required(env.stripeSecretKey, "STRIPE_SECRET_KEY");
      const returnUrl =
        request.returnUrl ??
        required(env.billingPortalReturnUrl, "BILLING_PORTAL_RETURN_URL");

      const json = await stripeRequest<StripeSessionResponse>(
        fetchImpl,
        secretKey,
        "https://api.stripe.com/v1/billing_portal/sessions",
        new URLSearchParams({
          customer: request.customerId,
          return_url: returnUrl,
          ...(env.billingPortalConfigurationId
            ? { configuration: env.billingPortalConfigurationId }
            : {}),
        }),
      );

      return parseSession(json, "portal");
    },

    async changeSubscriptionPlan(request) {
      try {
        if (parseBillingCadence(request.cadence) !== "month") throw new AnnualBillingError("Annual cadence changes require support; no change was made.");
      } catch (error) {
        if (error instanceof AnnualBillingError) throw new BillingPlanChangeBlockedError(error.message);
        throw error;
      }
      const secretKey = required(env.stripeSecretKey, "STRIPE_SECRET_KEY");
      const prorationBehavior =
        request.prorationBehavior ?? "create_prorations";

      // Fetch the subscription to find the existing item id we need to swap.
      const sub = await stripeGet<{
        id?: string;
        status?: string;
        discounts?: unknown;
        discount?: unknown;
        items?: {
          data?: Array<{ id?: string; price?: { id?: string } }>;
        };
      }>(
        fetchImpl,
        secretKey,
        `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(request.subscriptionId)}?${new URLSearchParams([
          ["expand[]", "discounts"],
        ])}`,
      );
      try { annual.assertMonthlyPlanChange(sub); }
      catch (error) {
        if (error instanceof AnnualBillingError) throw new BillingPlanChangeBlockedError(error.message);
        throw error;
      }
      const item = sub.items?.data?.[0];
      const itemId = item?.id;
      if (!itemId) {
        throw new BillingInputError(
          `Subscription ${request.subscriptionId} has no items to update.`,
        );
      }

      const currentPriceId = item?.price?.id;
      const legacyPriceIds = request.plan === "builder"
        ? env.stripeLegacyBuilderPriceIds
        : env.stripeLegacyProPriceIds;
      if (
        request.plan !== "starter" &&
        currentPriceId &&
        legacyPriceIds?.includes(currentPriceId)
      ) {
        return {
          subscriptionId: sub.id ?? request.subscriptionId,
          status: sub.status ?? "active",
          plan: request.plan,
          currentPriceId,
        };
      }

      if (request.plan !== "builder") {
        const couponIds = subscriptionDiscountCouponIds(sub);
        if (!couponIds) {
          throw new BillingPlanChangeBlockedError(
            "Stripe did not return complete discount details. No plan change was made.",
          );
        }
        if (couponIds.some(isRetiredRideOrDieCouponId)) {
          throw new BillingPlanChangeBlockedError(
            "This subscription has a retired RIDEORDIE discount. Keep it on Builder or contact support before changing plans.",
          );
        }
      }

      const priceId = priceIdForPlan(env, request.plan);
      if (request.plan !== "starter") await guard(request.plan);
      const body = new URLSearchParams({
        "items[0][id]": itemId,
        "items[0][price]": priceId,
        proration_behavior: prorationBehavior,
        "metadata[plan]": request.plan,
      });

      const updated = await stripeRequest<{
        id?: string;
        status?: string;
        items?: {
          data?: Array<{ id?: string; price?: { id?: string } }>;
        };
      }>(
        fetchImpl,
        secretKey,
        `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(request.subscriptionId)}`,
        body,
      );

      return {
        subscriptionId: updated.id ?? request.subscriptionId,
        status: updated.status ?? "active",
        plan: request.plan,
        currentPriceId: updated.items?.data?.[0]?.price?.id ?? priceId,
      };
    },

    verifyWebhook(payload, signatureHeader) {
      const webhookSecret = required(
        env.stripeWebhookSecret,
        "STRIPE_WEBHOOK_SECRET",
      );
      verifyStripeSignature(payload, signatureHeader, webhookSecret);
      return parseWebhookEvent(payload);
    },

    planForPriceId(priceId) {
      return annual.annualPlan(priceId) ?? planForPriceId(env, priceId);
    },
  };
}

export function isBillingPlanId(value: unknown): value is BillingPlanId {
  return value === "starter" || value === "builder" || value === "pro";
}

export function verifyStripeSignature(
  payload: Buffer,
  signatureHeader: string,
  webhookSecret: string,
): void {
  const parts = new Map(
    signatureHeader.split(",").map((part) => {
      const [key, value] = part.split("=", 2);
      return [key, value];
    }),
  );
  const timestamp = parts.get("t");
  const signature = parts.get("v1");

  if (!timestamp || !signature) {
    throw new Error("Stripe signature header is malformed.");
  }

  const signedPayload = `${timestamp}.${payload.toString("utf8")}`;
  const expected = createHmac("sha256", webhookSecret)
    .update(signedPayload)
    .digest("hex");

  const expectedBuffer = Buffer.from(expected, "hex");
  const actualBuffer = Buffer.from(signature, "hex");
  if (
    expectedBuffer.length !== actualBuffer.length ||
    !timingSafeEqual(expectedBuffer, actualBuffer)
  ) {
    throw new Error("Stripe signature verification failed.");
  }
}

function parseWebhookEvent(payload: Buffer): BillingWebhookEvent {
  const parsed = JSON.parse(payload.toString("utf8")) as unknown;
  if (
    !isRecord(parsed) ||
    typeof parsed.id !== "string" ||
    typeof parsed.type !== "string"
  ) {
    throw new Error("Stripe webhook payload is invalid.");
  }

  const data = isRecord(parsed.data) ? parsed.data : {};
  return {
    id: parsed.id,
    type: parsed.type,
    ...(typeof parsed.created === "number"
      ? { created: parsed.created }
      : {}),
    ...(typeof parsed.livemode === "boolean"
      ? { livemode: parsed.livemode }
      : {}),
    data: { object: "object" in data ? data.object : null },
  };
}

async function stripeRequest<T>(
  fetchImpl: typeof fetch,
  secretKey: string,
  url: string,
  body: URLSearchParams,
): Promise<T> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });

  const text = await response.text();
  const json = text ? (JSON.parse(text) as unknown) : {};

  if (!response.ok) {
    const message =
      isRecord(json) &&
      isRecord(json.error) &&
      typeof json.error.message === "string"
        ? json.error.message
        : `Stripe request failed with status ${response.status}`;
    throw new Error(message);
  }

  return json as T;
}

async function stripeGet<T>(
  fetchImpl: typeof fetch,
  secretKey: string,
  url: string,
  timeoutMs?: number,
): Promise<T> {
  const response = await fetchImpl(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${secretKey}`,
    },
    ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });

  const text = await response.text();
  const json = text ? (JSON.parse(text) as unknown) : {};

  if (!response.ok) {
    const message =
      isRecord(json) &&
      isRecord(json.error) &&
      typeof json.error.message === "string"
        ? json.error.message
        : `Stripe request failed with status ${response.status}`;
    throw new Error(message);
  }

  return json as T;
}

type StripeSessionResponse = {
  id?: unknown;
  url?: unknown;
};

type StripeCheckoutSessionResponse = StripeSessionResponse & {
  status?: unknown;
  payment_status?: unknown;
  customer?: unknown;
  customer_email?: unknown;
  customer_details?: unknown;
  subscription?: unknown;
  metadata?: unknown;
};

type StripePromotionCodeListResponse = {
  data?: unknown;
};

async function lookupPromotionCodeId(
  fetchImpl: typeof fetch,
  secretKey: string,
  promotionCode: string,
): Promise<string> {
  const query = new URLSearchParams({
    code: promotionCode,
    active: "true",
    limit: "1",
  });
  const json = await stripeGet<StripePromotionCodeListResponse>(
    fetchImpl,
    secretKey,
    `https://api.stripe.com/v1/promotion_codes?${query.toString()}`,
  );
  const data = Array.isArray(json.data) ? json.data : [];
  const match = data.find(
    (item): item is Record<string, unknown> =>
      isRecord(item) && typeof item.id === "string" && item.active === true,
  );
  if (!match || typeof match.id !== "string") {
    throw new BillingInputError("Promotion code is invalid or inactive.");
  }
  // One reply for every refusal, so the endpoint does not reveal which codes
  // exist but are not open to self-serve Checkout.
  let coupon = promotionCouponObject(match);
  if (!coupon) {
    const couponId = promotionCouponId(match);
    if (couponId) {
      coupon = await stripeGet<Record<string, unknown>>(
        fetchImpl,
        secretKey,
        `https://api.stripe.com/v1/coupons/${encodeURIComponent(couponId)}`,
        10_000,
      );
    }
  }
  if (!promotionAllowedAtCheckout(match, coupon)) {
    throw new BillingInputError("Promotion code is invalid or inactive.");
  }
  return match.id;
}

function parseSession(
  value: StripeSessionResponse,
  kind: string,
): CheckoutSession {
  if (typeof value.id !== "string" || typeof value.url !== "string") {
    throw new Error(`Stripe ${kind} session response is invalid.`);
  }
  return { id: value.id, url: value.url };
}

function parseCheckoutCompletion(
  value: StripeCheckoutSessionResponse,
): CheckoutSessionCompletion {
  if (typeof value.id !== "string") {
    throw new Error("Stripe checkout session response is invalid.");
  }

  const metadata = isRecord(value.metadata) ? value.metadata : undefined;
  const rawPlan = stringField(metadata, "plan");
  const plan = isBillingPlanId(rawPlan) ? rawPlan : undefined;
  const customerDetails = isRecord(value.customer_details)
    ? value.customer_details
    : undefined;
  const attribution = normalizeAttribution(
    Object.fromEntries(
      ATTRIBUTION_KEYS.map((key) => [
        key,
        stringField(metadata, `attribution_${key}`),
      ]),
    ),
  );

  return {
    id: value.id,
    status: typeof value.status === "string" ? value.status : undefined,
    paymentStatus:
      typeof value.payment_status === "string"
        ? value.payment_status
        : undefined,
    customerId: stripeId(value.customer),
    customerEmail:
      (typeof value.customer_email === "string" && value.customer_email.trim()
        ? value.customer_email
        : undefined) ?? stringField(customerDetails, "email"),
    subscriptionId: stripeId(value.subscription),
    plan,
    product: stringField(metadata, "product"),
    apiKeyId: stringField(metadata, "api_key_id"),
    userId: stringField(metadata, "user_id"),
    ...(Object.keys(attribution).length > 0 ? { attribution } : {}),
  };
}

function priceIdForPlan(env: BillingEnv, plan: BillingPlanId): string {
  if (plan === "starter") {
    return required(env.stripeStarterPriceId, "STRIPE_STARTER_PRICE_ID");
  }
  if (plan === "pro") {
    return required(env.stripeProPriceId, "STRIPE_PRO_PRICE_ID");
  }
  return required(
    env.stripeBuilderPriceId ?? env.stripePriceId,
    env.stripeBuilderPriceId ? "STRIPE_BUILDER_PRICE_ID" : "STRIPE_PRICE_ID",
  );
}

function planForPriceId(
  env: BillingEnv,
  priceId: string,
): BillingPlanId | undefined {
  if (priceId === env.stripeStarterPriceId) return "starter";
  if (priceId === env.stripeProPriceId) return "pro";
  if (priceId === env.stripeBuilderPriceId || priceId === env.stripePriceId) {
    return "builder";
  }
  if (env.stripeLegacyProPriceIds?.includes(priceId)) return "pro";
  if (env.stripeLegacyBuilderPriceIds?.includes(priceId)) return "builder";
  return undefined;
}

function stripeId(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
  if (isRecord(value)) return stringField(value, "id");
  return undefined;
}

function stringField(
  value: Record<string, unknown> | undefined,
  field: string,
): string | undefined {
  const nested = value?.[field];
  return typeof nested === "string" && nested.trim() ? nested : undefined;
}

function required(value: string | undefined, name: string): string {
  if (!value) {
    throw new Error(`${name} is required.`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
