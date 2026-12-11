import { parseBillingCadence, AnnualBillingError } from "../lib/billing-annual.js";
import { timingSafeEqual } from "node:crypto";
import { Router, type Request } from "express";
import {
  CheckoutBindingConflictError,
  type ApiKeyBillingMetadata,
  type ApiKeyBillingStatus,
  type ApiKeyStore,
  type CheckoutBindingConflictReason,
  type StripeCheckoutFulfillment,
  type StripeCheckoutFulfillmentResult,
} from "../lib/api-key-store.js";
import {
  BillingInputError,
  BillingPlanChangeBlockedError,
  isBillingPlanId,
  type BillingClient,
  type BillingPlanId,
  type BillingWebhookEvent,
  type CheckoutSessionCompletion,
} from "../lib/billing.js";
import { promotionCodeForPlan } from "../lib/billing-promotions.js";
import type { BillingEventStore } from "../lib/billing-event-store.js";
import type { LifecycleEmailStore } from "../lib/lifecycle-email-store.js";
import type { Mailer } from "../lib/mailer.js";
import { renderCompOfferEmail } from "../lib/mailer.js";
import type { Analytics } from "../lib/analytics.js";
import {
  ATTRIBUTION_KEYS,
  normalizeCampaignAttribution,
} from "../lib/attribution.js";
import type { OpenAiAdsConversions } from "../lib/openai-ads-conversions.js";
import {
  parseCommercialMoneyEvent,
  type CommercialMoneyStore,
} from "../lib/commercial-money.js";
import {
  X_LINK_PACK_CREDITS,
  X_LINK_PACK_CURRENCY,
  X_LINK_PACK_PRICE_CENTS,
  X_LINK_PACK_PRODUCT,
  type XUsageStore,
} from "../lib/x-usage-store.js";

export type BillingRouterOptions = {
  billingClient: BillingClient;
};

export type ProtectedBillingRouterOptions = BillingRouterOptions & {
  xUsageStore?: XUsageStore;
};

export type PublicCheckoutRouterOptions = BillingRouterOptions & {
  apiKeyStore: ApiKeyStore;
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  mailer?: Mailer;
  dashboardUrl?: string;
  analytics?: Analytics;
};

export type BillingProvisionRouterOptions = {
  apiKeyStore: ApiKeyStore;
  internalToken?: string;
  mailer?: Mailer;
  dashboardUrl?: string;
  /** Marks comp recipients so trial/upgrade reminders skip them. */
  lifecycleEmailStore?: Pick<LifecycleEmailStore, "markCompRecipient">;
};

export type BillingWebhookRouterOptions = BillingRouterOptions & {
  apiKeyStore: ApiKeyStore;
  billingEventStore?: BillingEventStore;
  commercialMoneyStore?: CommercialMoneyStore;
  analytics?: Analytics;
  openAiAdsConversions?: OpenAiAdsConversions;
  xUsageStore?: XUsageStore;
};

type RawBodyRequest = Request & { rawBody?: Buffer };

/** Only this safe public GET is mounted before the app's broad API-key middleware. */
export function createAnnualAvailabilityRouter(options: { billingClient?: BillingClient }): Router {
  const router = Router({ caseSensitive: true, strict: true });
  router.get("/v1/billing/annual-availability", async (request, response, next) => {
    if (request.method !== "GET") { next(); return; }
    response.setHeader("Cache-Control", "no-store");
    try {
      const annual = await options.billingClient?.getAnnualAvailability?.() ?? { available: false };
      response.json({ ok: true, annual });
    } catch { response.json({ ok: true, annual: { available: false } }); }
  });

  return router;
}

export function createPublicCheckoutRouter(
  options: PublicCheckoutRouterOptions,
): Router {
  const router = Router();


  router.post("/v1/billing/checkout", async (request, response, next) => {
    try {
      const body = parseBody(request.body);
      const plan = optionalBillingPlan(body.plan);
      const cadence = parseBillingCadence(body.cadence);
      if (cadence === "year" && [body.promotionCode, body.promoCode, body.couponCode].some(value => value !== undefined && value !== "")) {
        throw new BillingInputError("Annual billing cannot be combined with a promotion.");
      }
      const requestedPromotionCode = optionalPromotionCode(
        body.promotionCode ?? body.promoCode ?? body.couponCode,
      );
      if (plan === null) {
        response.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message: "plan must be builder or pro.",
          },
        });
        return;
      }
      if (plan === "starter") {
        response.status(400).json({
          ok: false,
          error: {
            code: "legacy_plan",
            message:
              "Starter is supported for existing subscriptions only. Choose Builder or Pro for a new checkout.",
          },
        });
        return;
      }
      if (requestedPromotionCode === null) {
        response.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message:
              "promotionCode must contain only letters, numbers, or hyphens.",
          },
        });
        return;
      }
      const promotionCode = promotionCodeForPlan(
        plan ?? "builder",
        requestedPromotionCode,
      );
      const attribution = normalizeCampaignAttribution(body.attribution, {
        plan,
        promotion: promotionCode,
      });
      const userId = await resolveSupabaseUserId(request, options);
      const apiKeyId = optionalString(body.apiKeyId);
      const requiresOwnedKey = cadence === "year" || Boolean(
        options.supabaseUrl && options.supabaseServiceRoleKey,
      );
      if (requiresOwnedKey && !userId) {
        response.status(401).json({
          ok: false,
          error: {
            code: "account_required",
            message: "Sign in before starting paid checkout.",
          },
        });
        return;
      }
      if (requiresOwnedKey && !apiKeyId) {
        response.status(400).json({
          ok: false,
          error: {
            code: "api_key_required",
            message: "Create or select your customer API key before checkout.",
          },
        });
        return;
      }
      if (requiresOwnedKey && userId && apiKeyId) {
        const ownedKey = await options.apiKeyStore.getOwnedRecord(userId, apiKeyId);
        if (!ownedKey) {
          response.status(403).json({
            ok: false,
            error: {
              code: "forbidden",
              message: "The checkout API key must belong to the signed-in account.",
            },
          });
          return;
        }
        const annualAccountSubscribed = cadence === "year" && (await options.apiKeyStore.list(userId)).some(key => hasLivePaidBilling(key.billing));
        if (hasLivePaidBilling(ownedKey.billing) || annualAccountSubscribed) {
          response.status(409).json({
            ok: false,
            error: {
              code: "already_subscribed",
              message: "This API key already has paid billing. Manage that subscription from the dashboard.",
            },
          });
          return;
        }
      }
      const session = await options.billingClient.createCheckoutSession({
        ...(cadence === "year" ? { cadence, annualOfferId: optionalString(body.annualOfferId) } : {}),
        ...(plan ? { plan } : {}),
        ...(promotionCode ? { promotionCode } : {}),
        ...(Object.keys(attribution).length > 0 ? { attribution } : {}),
        customerEmail: optionalString(body.customerEmail),
        ...(apiKeyId ? { apiKeyId } : {}),
        ...(userId ? { userId } : {}),
      });

      // Funnel analytics: a checkout was started (before payment completes).
      options.analytics?.record({
        eventType: "checkout_started",
        ...(optionalString(body.customerEmail)
          ? { userEmail: optionalString(body.customerEmail) }
          : {}),
        properties: {
          plan: plan ?? "default",
          hasPromotionCode: Boolean(promotionCode),
          ...(Object.keys(attribution).length > 0 ? { attribution } : {}),
        },
      });

      response.status(201).json({ ok: true, session });
    } catch (err) {
      if (err instanceof BillingInputError || err instanceof AnnualBillingError) {
        response.status(400).json({
          ok: false,
          error: { code: "invalid_request", message: err.message },
        });
        return;
      }
      next(err);
    }
  });

  router.post("/v1/billing/provision", async (request, response, next) => {
    try {
      const body = parseBody(request.body);
      const sessionId = optionalString(body.sessionId);
      if (!sessionId) {
        response.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message: "sessionId is required.",
          },
        });
        return;
      }

      const checkout =
        await options.billingClient.retrieveCheckoutSession(sessionId);
      if (!isCompletedCheckout(checkout)) {
        response.status(409).json({
          ok: false,
          error: {
            code: "checkout_incomplete",
            message: "Stripe checkout is not complete yet.",
          },
        });
        return;
      }

      const now = new Date().toISOString();
      const userId = await resolveSupabaseUserId(request, options);
      if (!userId || checkout.userId !== userId || !checkout.apiKeyId) {
        response.status(409).json({
          ok: false,
          error: {
            code: "checkout_identity_missing",
            message:
              "This Checkout Session is not bound to the signed-in account and API key. Contact support; no additional key was created.",
          },
        });
        return;
      }
      const currentBilling = await readCurrentStripeBilling(checkout.subscriptionId, checkout.customerId, options.billingClient);
      let fulfillment: StripeCheckoutFulfillmentResult;
      try {
        fulfillment = await options.apiKeyStore.fulfillStripeCheckout({
          apiKeyId: checkout.apiKeyId,
          userId,
          checkoutSessionId: checkout.id,
          plan: checkout.plan ?? "builder",
          ...(checkout.customerId
            ? { stripeCustomerId: checkout.customerId }
            : {}),
          ...(checkout.subscriptionId
            ? { stripeSubscriptionId: checkout.subscriptionId }
            : {}),
          updatedAt: now,
          currentBilling,
        });
      } catch (error) {
        const conflict = classifyCheckoutBindingConflict(error, currentBilling);
        if (!conflict) throw error;
        const context = {
          source: "provision",
          sessionId: checkout.id,
          apiKeyId: checkout.apiKeyId,
          subscriptionStatus: currentBilling.status,
          reason: conflict.reason,
        };
        if (conflict.outcome === "superseded") {
          console.warn(JSON.stringify({ level: "warn", event: "checkout_superseded", ...context }));
          response.status(409).json({
            ok: false,
            error: {
              code: "checkout_superseded",
              message:
                "This key is already on another subscription. Your key and billing were not changed.",
            },
          });
          return;
        }
        console.error(JSON.stringify({ level: "error", event: "checkout_binding_conflict", ...context }));
        response.status(409).json({
          ok: false,
          error: {
            code: "checkout_conflict",
            message:
              "This checkout's subscription has not ended, but this key is already on another subscription. Contact support; nothing on your key was changed.",
          },
        });
        return;
      }
      if (checkout.subscriptionId && checkout.customerId) {
        await reconcileStripeSubscription(checkout.subscriptionId, checkout.customerId, options);
      }
      const persisted = await options.apiKeyStore.getOwnedRecord(userId, checkout.apiKeyId);
      if (!persisted) throw new Error("Fulfilled checkout key is no longer available to this account.");
      response.status(fulfillment.status === "fulfilled" ? 201 : 200).json({
        ok: true,
        fulfillment: fulfillment.status,
        apiKey: {
          id: fulfillment.record.id,
          name: fulfillment.record.name,
          keyPrefix: fulfillment.record.keyPrefix,
        },
        billing: {
          sessionId: checkout.id,
          customerId: checkout.customerId,
          subscriptionId: checkout.subscriptionId,
          plan: persisted.billing.plan,
          status: persisted.billing.status,
          ...(persisted.billing.graceUntil ? { graceUntil: persisted.billing.graceUntil } : {}),
        },
      });

      // Analytics: signup / subscription event
      if (fulfillment.status === "fulfilled") {
        options.analytics?.record({
          eventType: "signup",
          apiKeyId: fulfillment.record.id,
          ...(fulfillment.record.keyFingerprint
            ? { apiKeyFingerprint: fulfillment.record.keyFingerprint }
            : {}),
          ...(checkout.customerEmail
            ? { userEmail: checkout.customerEmail }
            : {}),
          properties: {
            apiKeyRecordId: fulfillment.record.id,
            plan: checkout.plan ?? "builder",
            sessionId: checkout.id,
            stripeCustomerId: checkout.customerId ?? null,
            stripeSubscriptionId: checkout.subscriptionId ?? null,
            source: "stripe_checkout",
            ...(checkout.attribution
              ? { attribution: checkout.attribution }
              : {}),
          },
        });
      }

    } catch (error) {
      next(error);
    }
  });

  return router;
}

export function createProtectedBillingRouter(
  options: ProtectedBillingRouterOptions,
): Router {
  const router = Router();
  // Checkout is intentionally public — handled by createPublicCheckoutRouter

  router.post(
    "/v1/billing/x-link-pack/checkout",
    async (request, response, next) => {
      try {
        if (!request.apiKeyRecordId) {
          response.status(409).json({
            ok: false,
            error: {
              code: "durable_api_key_required",
              message:
                "X Link Packs require a saved customer API key. Select or create a dashboard key first.",
            },
          });
          return;
        }
        if (
          !options.xUsageStore ||
          !options.billingClient.createXLinkPackCheckoutSession
        ) {
          response.status(503).json({
            ok: false,
            error: {
              code: "x_link_pack_unavailable",
              message: "X Link Pack checkout is not configured yet.",
            },
          });
          return;
        }
        const body = parseBody(request.body);
        const session =
          await options.billingClient.createXLinkPackCheckoutSession({
            apiKeyId: request.apiKeyRecordId,
            customerId: request.apiKeyBilling?.stripeCustomerId,
            successUrl: optionalString(body.successUrl),
            cancelUrl: optionalString(body.cancelUrl),
          });
        response.status(201).json({
          ok: true,
          session,
          pack: {
            credits: X_LINK_PACK_CREDITS,
            amount: X_LINK_PACK_PRICE_CENTS,
            currency: X_LINK_PACK_CURRENCY,
          },
        });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post("/v1/billing/portal", async (request, response, next) => {
    try {
      const body = parseBody(request.body);
      const requestedCustomerId = optionalString(body.customerId);
      const storedCustomerId = request.apiKeyBilling?.stripeCustomerId;
      // Customer keys (key-store records) may only reach the Stripe customer
      // stored on the key. Only static operator keys may name one.
      const operatorKey = !request.apiKeyRecordId;
      if (
        requestedCustomerId &&
        requestedCustomerId !== storedCustomerId &&
        (storedCustomerId || !operatorKey)
      ) {
        response.status(403).json({
          ok: false,
          error: {
            code: "forbidden",
            message: "Use the Stripe customer attached to this API key.",
          },
        });
        return;
      }

      const customerId =
        storedCustomerId ?? (operatorKey ? requestedCustomerId : undefined);
      if (!customerId) {
        response.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message: "No Stripe customer is associated with this API key.",
          },
        });
        return;
      }

      const session = await options.billingClient.createPortalSession({
        customerId,
        returnUrl: optionalString(body.returnUrl),
      });

      response.status(201).json({ ok: true, session });
    } catch (error) {
      next(error);
    }
  });

  router.post("/v1/billing/change-plan", async (request, response, next) => {
    try {
      if (!options.billingClient.changeSubscriptionPlan) {
        response.status(501).json({
          ok: false,
          error: {
            code: "not_implemented",
            message:
              "This billing client does not support in-place plan changes.",
          },
        });
        return;
      }

      const body = parseBody(request.body);
      const plan = optionalString(body.plan);
      try {
        if (parseBillingCadence(body.cadence) !== "month") throw new AnnualBillingError("Annual cadence changes require support; no change was made.");
      } catch (error) {
        if (error instanceof AnnualBillingError) throw new BillingPlanChangeBlockedError(error.message);
        throw error;
      }
      const requestedSubId = optionalString(body.subscriptionId);
      const storedSubId = request.apiKeyBilling?.stripeSubscriptionId;

      if (!plan || (plan !== "starter" && plan !== "builder" && plan !== "pro")) {
        response.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message: "plan must be one of: starter, builder, pro.",
          },
        });
        return;
      }

      // Customer keys may only change the subscription stored on the key.
      // Only static operator keys may name one.
      const operatorKey = !request.apiKeyRecordId;
      if (
        requestedSubId &&
        requestedSubId !== storedSubId &&
        (storedSubId || !operatorKey)
      ) {
        response.status(403).json({
          ok: false,
          error: {
            code: "forbidden",
            message: "Use the Stripe subscription attached to this API key.",
          },
        });
        return;
      }

      const subscriptionId =
        storedSubId ?? (operatorKey ? requestedSubId : undefined);
      if (!subscriptionId) {
        response.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message:
              "No Stripe subscription is associated with this API key. Run /v1/billing/checkout first.",
          },
        });
        return;
      }

      const result = await options.billingClient.changeSubscriptionPlan({
        subscriptionId,
        plan,
      });
      response.json({ ok: true, plan: result });
    } catch (error) {
      if (error instanceof BillingPlanChangeBlockedError) {
        response.status(409).json({
          ok: false,
          error: {
            code: "plan_change_blocked",
            message: error.message,
          },
        });
        return;
      }
      next(error);
    }
  });

  return router;
}

export function createPublicBillingWebhookRouter(
  options: BillingWebhookRouterOptions,
): Router {
  const router = Router();

  router.post(
    "/v1/billing/webhook",
    async (request: RawBodyRequest, response, next) => {
      try {
        const rawBody = request.rawBody;
        const signature = request.headers["stripe-signature"];

        if (!rawBody) {
          response.status(400).json({
            ok: false,
            error: {
              code: "invalid_request",
              message: "Raw webhook body is required.",
            },
          });
          return;
        }

        if (typeof signature !== "string") {
          response.status(400).json({
            ok: false,
            error: {
              code: "invalid_request",
              message: "stripe-signature header is required.",
            },
          });
          return;
        }

        const event = options.billingClient.verifyWebhook(rawBody, signature);
        const processing = await options.billingEventStore?.startProcessing({
          eventId: event.id,
          type: event.type,
        });
        if (processing?.action === "skip") {
          if (processing.reason === "processing") {
            response.set("Retry-After", "30").status(503).json({
              ok: false,
              error: { code: "billing_event_in_progress", message: "Billing event processing is not yet confirmed. Retry this delivery." },
            });
            return;
          }
          // A terminal duplicate is acknowledgement only. Its ignored outcome
          // may be unknown in legacy rows; never infer advertising eligibility
          // or repeat any financial effect from that ambiguity.
          response.json({
            ok: true,
            received: true,
            eventId: event.id,
            type: event.type,
            affectedApiKeys: processing.record.affectedApiKeys,
            duplicate: true,
          });
          return;
        }

        let affectedApiKeys: number;
        let grantedXLinkCredits = 0;
        let ignored: PaidCheckoutIgnoredReason | undefined;
        try {
          const linkPack = await fulfillXLinkPackCheckout(event, options);
          if (linkPack.handled) {
            affectedApiKeys = 0;
            grantedXLinkCredits = linkPack.creditsGranted;
          } else {
            const paidCheckout = await fulfillPaidCheckout(event, options);
            affectedApiKeys = paidCheckout.handled
              ? paidCheckout.affectedApiKeys
              : await syncBillingEventToApiKeys(event, options);
            ignored = paidCheckout.ignored;
          }
          // Financial evidence is part of successful webhook processing, not
          // best-effort advertising measurement. A storage error stays
          // retryable; entitlement fulfillment above is already idempotent.
          await recordCommercialMoneyEvent(event, options.commercialMoneyStore);
        } catch (processingError) {
          await options.billingEventStore?.markFailed(
            event.id,
            processingError,
          );
          throw processingError;
        }

        // Completion transport failure can mean the database already committed.
        // Do not downgrade a terminal/unknown completion to failed and replay it.
        await options.billingEventStore?.markProcessed(event.id, affectedApiKeys);
        // Advertising uncertainty cannot change financial completion, and a
        // duplicate delivery must not retry an unknown conversion send.
        if (!ignored) await recordOpenAiAdsConversion(event, options.openAiAdsConversions);

        response.json({
          ok: true,
          received: true,
          eventId: event.id,
          type: event.type,
          affectedApiKeys,
          ...(grantedXLinkCredits > 0 ? { grantedXLinkCredits } : {}),
          // The event ledger has no status for this, so Stripe's delivery log
          // keeps the reason the event was acknowledged without fulfillment.
          ...(ignored ? { ignored } : {}),
        });
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}

async function recordCommercialMoneyEvent(
  event: BillingWebhookEvent,
  store: CommercialMoneyStore | undefined,
): Promise<void> {
  if (!store) return;
  const parsed = parseCommercialMoneyEvent(event);
  if (parsed) await store.record(parsed);
}

type PaidCheckoutIgnoredReason = "checkout_superseded" | "payment_pending";

function isCheckoutSettlementEvent(type: string): boolean {
  return type === "checkout.session.completed" || type === "checkout.session.async_payment_succeeded";
}

async function fulfillPaidCheckout(
  event: BillingWebhookEvent,
  options: BillingWebhookRouterOptions,
): Promise<{
  handled: boolean;
  affectedApiKeys: number;
  /** Set when the event is acknowledged without fulfilling anything. */
  ignored?: PaidCheckoutIgnoredReason;
}> {
  if (!isCheckoutSettlementEvent(event.type)) {
    return { handled: false, affectedApiKeys: 0 };
  }
  const object = isRecord(event.data.object) ? event.data.object : undefined;
  const metadata =
    object && isRecord(object.metadata) ? object.metadata : undefined;
  if (stringField(metadata, "product") !== "social_publisher_api") {
    return { handled: false, affectedApiKeys: 0 };
  }
  if (stringField(metadata, "fulfillment_version") !== "owned_key_v1") {
    return { handled: false, affectedApiKeys: 0 };
  }

  const checkoutSessionId = object ? stripeId(object.id) : undefined;
  const apiKeyId = stringField(metadata, "api_key_id");
  const userId = stringField(metadata, "user_id");
  const rawPlan = stringField(metadata, "plan");
  const paymentStatus = object
    ? stringField(object, "payment_status")
    : undefined;
  const status = object ? stringField(object, "status") : undefined;
  // A completed Checkout may still await asynchronous settlement. Never grant
  // access or report a paid conversion until the distinct paid event arrives.
  if (event.type === "checkout.session.completed" && status === "complete" && paymentStatus === "unpaid") {
    return { handled: true, affectedApiKeys: 0, ignored: "payment_pending" };
  }
  if (event.type === "checkout.session.async_payment_succeeded" && paymentStatus !== "paid") {
    throw new Error("Asynchronous Checkout success requires confirmed paid status.");
  }
  if (
    !checkoutSessionId ||
    !apiKeyId ||
    !userId ||
    !isBillingPlanId(rawPlan) ||
    status !== "complete" ||
    (paymentStatus !== "paid" && paymentStatus !== "no_payment_required")
  ) {
    throw new Error(
      "Paid Checkout Session is missing its verified owner, API key, plan, or completed payment state.",
    );
  }
  const paidReceipt =
    paymentStatus === "paid" ? signedPaidReceipt(event) : undefined;
  if (paymentStatus === "paid" && !paidReceipt) {
    throw new Error(
      "Paid Checkout Session is missing its signed event timestamp.",
    );
  }

  const currentBilling = await readCurrentStripeBilling(stripeId(object?.subscription), stripeId(object?.customer), options.billingClient);
  let result: StripeCheckoutFulfillmentResult;
  try {
    result = await options.apiKeyStore.fulfillStripeCheckout({
      apiKeyId,
      userId,
      checkoutSessionId,
      plan: rawPlan,
      ...(object && stripeId(object.customer)
        ? { stripeCustomerId: stripeId(object.customer) }
        : {}),
      ...(object && stripeId(object.subscription)
        ? { stripeSubscriptionId: stripeId(object.subscription) }
        : {}),
      ...(paidReceipt ? { paidReceipt } : {}),
      currentBilling,
    });
  } catch (error) {
    const conflict = classifyCheckoutBindingConflict(error, currentBilling);
    if (!conflict) throw error;
    const context = {
      source: "webhook",
      eventId: event.id,
      sessionId: checkoutSessionId,
      apiKeyId,
      subscriptionStatus: currentBilling.status,
      reason: conflict.reason,
    };
    if (conflict.outcome === "conflict") {
      // A second live subscription: stay failed and retryable so the failed
      // billing_webhook_events row keeps signalling it.
      console.error(JSON.stringify({ level: "error", event: "checkout_binding_conflict", ...context }));
      throw error;
    }
    // The refused session's subscription has ended and the key keeps its
    // other billing: acknowledge so Stripe stops retrying. Fulfillment wrote
    // no paid receipt, and the ended subscription is not reconciled here:
    // reconciliation matches keys by that subscription id, which this key no
    // longer holds, and that subscription's own lifecycle events reconcile
    // any other key still bound to it.
    console.warn(JSON.stringify({ level: "warn", event: "checkout_superseded", ...context }));
    return { handled: true, affectedApiKeys: 0, ignored: "checkout_superseded" };
  }
  if (result.status === "fulfilled") {
    const customerDetails =
      object && isRecord(object.customer_details)
        ? object.customer_details
        : undefined;
    const customerEmail = object
      ? stringField(object, "customer_email") ??
        stringField(customerDetails, "email")
      : undefined;
    const attribution = normalizeCampaignAttribution(
      Object.fromEntries(
        ATTRIBUTION_KEYS.map((key) => [
          key,
          stringField(metadata, `attribution_${key}`),
        ]),
      ),
      {
        plan: rawPlan,
        promotion: stringField(metadata, "promotion_code"),
      },
    );
    options.analytics?.record({
      eventType: "signup",
      apiKeyId: result.record.id,
      ...(result.record.keyFingerprint
        ? { apiKeyFingerprint: result.record.keyFingerprint }
        : {}),
      ...(customerEmail ? { userEmail: customerEmail } : {}),
      properties: {
        apiKeyRecordId: result.record.id,
        plan: rawPlan,
        paymentStatus,
        sessionId: checkoutSessionId,
        stripeCustomerId: stripeId(object?.customer) ?? null,
        stripeSubscriptionId: stripeId(object?.subscription) ?? null,
        source: "stripe_checkout_webhook",
        ...(Object.keys(attribution).length > 0 ? { attribution } : {}),
      },
    });
  }
  // A delayed checkout event can arrive after cancellation. Its paid receipt
  // remains valid, but access must reflect the subscription's current state.
  if (object && stripeId(object.subscription) && stripeId(object.customer)) {
    await reconcileStripeSubscription(stripeId(object.subscription)!, stripeId(object.customer)!, options);
  }
  return {
    handled: true,
    affectedApiKeys: result.status === "fulfilled" ? 1 : 0,
  };
}

function signedPaidReceipt(
  event: BillingWebhookEvent,
): { stripeEventId: string; paidAt: string } | undefined {
  if (
    typeof event.created === "number" &&
    Number.isFinite(event.created) &&
    event.created > 0
  ) {
    const occurredAt = new Date(event.created * 1000);
    if (!Number.isNaN(occurredAt.getTime())) {
      return { stripeEventId: event.id, paidAt: occurredAt.toISOString() };
    }
  }
  return undefined;
}

async function fulfillXLinkPackCheckout(
  event: BillingWebhookEvent,
  options: BillingWebhookRouterOptions,
): Promise<{ handled: boolean; creditsGranted: number }> {
  if (!isCheckoutSettlementEvent(event.type)) {
    return { handled: false, creditsGranted: 0 };
  }
  const object = isRecord(event.data.object) ? event.data.object : undefined;
  const metadata =
    object && isRecord(object.metadata) ? object.metadata : undefined;
  if (stringField(metadata, "product") !== X_LINK_PACK_PRODUCT) {
    return { handled: false, creditsGranted: 0 };
  }
  if (!options.xUsageStore) {
    throw new Error("X usage storage is required to fulfill an X Link Pack.");
  }
  const checkoutSessionId = object ? stripeId(object.id) : undefined;
  const apiKeyId = stringField(metadata, "api_key_id");
  const credits = Number.parseInt(stringField(metadata, "credits") ?? "", 10);
  const paymentStatus = object
    ? stringField(object, "payment_status")
    : undefined;
  const amountTotal =
    object && typeof object.amount_total === "number"
      ? object.amount_total
      : undefined;
  const currency = object
    ? stringField(object, "currency")?.toLowerCase()
    : undefined;
  if (event.type === "checkout.session.completed" && paymentStatus === "unpaid" && stringField(object, "status") === "complete") {
    return { handled: true, creditsGranted: 0 };
  }
  if (
    !checkoutSessionId ||
    !apiKeyId ||
    credits !== X_LINK_PACK_CREDITS ||
    paymentStatus !== "paid" ||
    amountTotal !== X_LINK_PACK_PRICE_CENTS ||
    currency !== X_LINK_PACK_CURRENCY
  ) {
    throw new Error(
      `X Link Pack checkout did not match the paid $10 / ${X_LINK_PACK_CREDITS}-credit contract.`,
    );
  }
  const result = await options.xUsageStore.grantLinkPack({
    apiKeyId,
    checkoutSessionId,
    stripeEventId: event.id,
    credits,
  });
  return { handled: true, creditsGranted: result.creditsGranted };
}

async function recordOpenAiAdsConversion(
  event: BillingWebhookEvent,
  conversions: OpenAiAdsConversions | undefined,
): Promise<void> {
  try {
    if (!conversions?.isConfigured()) return;
    const result = await conversions.recordStripeWebhook(event);
    if (result.status === "failed") {
      console.error(JSON.stringify({ level: "error", event: "billing_measurement_failed", category: "delivery" }));
    }
  } catch {
    // Measurement never blocks completed financial work. Unknown delivery
    // needs separate reconciliation, never blind replay from a duplicate.
    console.error(JSON.stringify({ level: "error", event: "billing_measurement_failed", category: "processing" }));
  }
}

export function createInternalBillingProvisionRouter(
  options: BillingProvisionRouterOptions,
): Router {
  const router = Router();

  router.post(
    "/internal/billing/provision",
    async (request, response, next) => {
      try {
        if (!hasValidInternalToken(request, options.internalToken)) {
          response.status(401).json({
            ok: false,
            error: {
              code: "unauthorized",
              message: "A valid internal billing token is required.",
            },
          });
          return;
        }

        const body = parseBody(request.body);
        const customerEmail = optionalString(body.customerEmail);
        const customerId = optionalString(body.customerId);
        const subscriptionId = optionalString(body.subscriptionId);
        const keyLabel = optionalString(body.keyLabel);
        const plan = optionalBillingPlan(body.plan) ?? "starter";
        const keyName =
          keyLabel ??
          (customerEmail
            ? `Stripe customer ${customerEmail}`
            : customerId
              ? `Stripe customer ${customerId}`
              : "Stripe customer");
        const apiKey = await options.apiKeyStore.create(keyName, undefined, {
          billing: {
            plan,
            status: "active",
            source: "internal",
            updatedAt: new Date().toISOString(),
            ...(customerId ? { stripeCustomerId: customerId } : {}),
            ...(subscriptionId ? { stripeSubscriptionId: subscriptionId } : {}),
          },
        });

        // Comp keys are created without an owner, so the trial reminder's
        // paid-key check cannot see them until an operator binds the owner.
        // Mark the address so that person is never pitched an upgrade. A
        // ledger outage must not block provisioning; it is logged instead.
        if (customerEmail && options.lifecycleEmailStore) {
          try {
            await options.lifecycleEmailStore.markCompRecipient({
              email: customerEmail,
              apiKeyId: apiKey.id,
            });
          } catch (markError) {
            console.error(
              "[billing] comp recipient marker failed",
              markError instanceof Error ? markError.message : String(markError),
            );
          }
        }

        // Optional outreach: hand a comped key directly to a lead by email,
        // with a Bluesky quickstart. Fire-and-forget so a Resend outage never
        // blocks the key from coming back in the JSON response below.
        if (
          body.sendOffer === true &&
          customerEmail &&
          options.mailer?.isConfigured()
        ) {
          const rendered = renderCompOfferEmail({
            email: customerEmail,
            apiKey: apiKey.key,
            keyName: apiKey.name,
            plan,
            ...(options.dashboardUrl
              ? { dashboardUrl: options.dashboardUrl }
              : {}),
          });
          void options.mailer
            .send({
              to: customerEmail,
              subject: rendered.subject,
              html: rendered.html,
              text: rendered.text,
            })
            .catch((emailError: unknown) => {
              console.error(
                "[billing] comp offer email failed",
                emailError instanceof Error
                  ? emailError.message
                  : String(emailError),
              );
            });
        }

        response.status(201).json({
          ok: true,
          apiKey,
          billing: {
            customerId,
            subscriptionId,
            plan: optionalString(body.plan) ?? "starter",
          },
        });
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}

function hasValidInternalToken(
  request: Request,
  expectedToken: string | undefined,
): boolean {
  if (!expectedToken) {
    return false;
  }

  const authHeader = request.header("authorization") ?? "";
  const bearerToken = authHeader.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length)
    : "";
  const headerToken = request.header("x-internal-token") ?? "";
  const candidate = headerToken || bearerToken;
  return safeTokenEquals(candidate, expectedToken);
}

function safeTokenEquals(candidate: string, expectedToken: string): boolean {
  const candidateBuffer = Buffer.from(candidate);
  const expectedBuffer = Buffer.from(expectedToken);
  return (
    candidateBuffer.length === expectedBuffer.length &&
    timingSafeEqual(candidateBuffer, expectedBuffer)
  );
}

function parseBody(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function optionalPromotionCode(value: unknown): string | null | undefined {
  const code = optionalString(value);
  if (!code) return undefined;
  return /^[A-Za-z0-9-]{1,64}$/.test(code) ? code.toUpperCase() : null;
}

function optionalBillingPlan(value: unknown): BillingPlanId | undefined | null {
  if (value === undefined || value === null || value === "") return undefined;
  return isBillingPlanId(value) ? value : null;
}

async function resolveSupabaseUserId(
  request: Request,
  options: Pick<
    PublicCheckoutRouterOptions,
    "supabaseUrl" | "supabaseServiceRoleKey"
  >,
): Promise<string | undefined> {
  if (!options.supabaseUrl || !options.supabaseServiceRoleKey) return undefined;
  const authHeader = request.header("authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) return undefined;
  const token = authHeader.slice("Bearer ".length);
  if (!token.startsWith("eyJ")) return undefined;
  try {
    const response = await fetch(
      `${options.supabaseUrl.replace(/\/$/, "")}/auth/v1/user`,
      {
        headers: {
          apikey: options.supabaseServiceRoleKey,
          Authorization: `Bearer ${token}`,
        },
      },
    );
    if (!response.ok) return undefined;
    const body = (await response.json()) as { id?: string } | null;
    return body && typeof body.id === "string" ? body.id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Checkout must never start a second subscription for a key that already has
 * paid billing, including billing copied from another key (no session id of
 * its own): fulfillment would refuse it after Stripe had charged. A key whose
 * Stripe subscription is canceled may be checked out again.
 */
function hasLivePaidBilling(billing: ApiKeyBillingMetadata): boolean {
  if (billing.status === "canceled") return false;
  return Boolean(
    billing.plan !== "free" ||
      billing.source === "stripe" ||
      billing.source === "internal" ||
      billing.checkoutSessionId ||
      billing.stripeSubscriptionId ||
      billing.stripeCustomerId,
  );
}

/**
 * Classifies a refused Checkout binding by the refused session's own current
 * Stripe subscription, read before fulfillment. Canceled means superseded:
 * nothing live is left to bind and the key keeps its other billing. Any live
 * status is a conflict: a second paid subscription, or a paying customer
 * whose key cannot take it. Other errors are not classified.
 */
function classifyCheckoutBindingConflict(
  error: unknown,
  currentBilling: NonNullable<StripeCheckoutFulfillment["currentBilling"]>,
):
  | { outcome: "superseded" | "conflict"; reason: CheckoutBindingConflictReason }
  | undefined {
  if (!(error instanceof CheckoutBindingConflictError)) return undefined;
  return {
    outcome: currentBilling.status === "canceled" ? "superseded" : "conflict",
    reason: error.reason,
  };
}

function isCompletedCheckout(checkout: CheckoutSessionCompletion): boolean {
  const paid =
    checkout.paymentStatus === "paid" ||
    checkout.paymentStatus === "no_payment_required";
  return checkout.status === "complete" && paid;
}


async function syncBillingEventToApiKeys(
  event: BillingWebhookEvent,
  options: BillingWebhookRouterOptions,
): Promise<number> {
  const object = isRecord(event.data.object) ? event.data.object : undefined;
  if (!object) return 0;
  let subscriptionId: string | undefined;
  if (event.type.startsWith("customer.subscription.")) {
    subscriptionId = stripeId(object.id);
  } else if (["invoice.payment_failed", "invoice.payment_succeeded", "invoice.paid", "invoice.marked_uncollectible", "invoice.voided"].includes(event.type)) {
    subscriptionId = invoiceSubscriptionId(object);
  } else if (isCheckoutSettlementEvent(event.type)) {
    subscriptionId = stripeId(object.subscription);
  } else return 0;
  const customerId = stripeId(object.customer);
  // One-off invoices and unbound sessions must never change every key owned
  // by a Stripe customer. Checkout binding uses the separate owner-bound RPC.
  if (!subscriptionId || !customerId) return 0;
  return reconcileStripeSubscription(subscriptionId, customerId, options);
}

function invoiceSubscriptionId(invoice: Record<string, unknown>): string | undefined {
  const parent = isRecord(invoice.parent) ? invoice.parent : undefined;
  const details = parent?.type === "subscription_details" && isRecord(parent.subscription_details) ? parent.subscription_details : undefined;
  const current = stripeId(details?.subscription);
  const legacy = stripeId(invoice.subscription);
  if (current && legacy && current !== legacy) throw new Error("Stripe invoice subscription identities conflict.");
  return current ?? legacy;
}

async function reconcileStripeSubscription(subscriptionId: string, customerId: string, options: BillingWebhookRouterOptions): Promise<number> {
  return options.apiKeyStore.updateBillingForStripeReference(
    { stripeSubscriptionId: subscriptionId, stripeCustomerId: customerId },
    async () => {
      return { source: "stripe", updatedAt: new Date().toISOString(), ...await readCurrentStripeBilling(subscriptionId, customerId, options.billingClient) };
    },
  );
}

async function readCurrentStripeBilling(
  subscriptionId: string | undefined,
  customerId: string | undefined,
  client: BillingClient,
): Promise<NonNullable<StripeCheckoutFulfillment["currentBilling"]>> {
  if (!subscriptionId || !customerId) {
    throw new Error("Stripe checkout subscription identity is missing.");
  }
  if (!client.retrieveSubscription) {
    throw new Error("Current Stripe subscription lookup is required for billing reconciliation.");
  }
  const current = await client.retrieveSubscription(subscriptionId);
  if (stripeId(current.id) !== subscriptionId || stripeId(current.customer) !== customerId) {
    throw new Error("Current Stripe subscription identity does not match the selected billing record.");
  }
  const status = statusFromStripeSubscription(current.status);
  if (!status) throw new Error("Current Stripe subscription status is unsupported.");
  const plan = planFromStripeObject(current, client);
  const invoice = isRecord(current.latest_invoice) ? current.latest_invoice : undefined;
  // Anchor dunning to the current invoice's due/creation time, never the
  // webhook's delivery time. Retries cannot repeatedly extend seven days.
  const due = typeof invoice?.due_date === "number" ? invoice.due_date : invoice?.created;
  const graceUntil = status === "past_due" && typeof due === "number" && Number.isFinite(due) && due > 0
    ? new Date((due + 7 * 24 * 60 * 60) * 1000).toISOString() : undefined;
  return { status, ...(plan ? { plan } : {}), ...(graceUntil ? { graceUntil } : {}) };
}

function statusFromStripeSubscription(
  value: unknown,
): ApiKeyBillingStatus | undefined {
  if (value === "active") return "active";
  if (value === "trialing") return "trialing";
  if (value === "past_due") return "past_due";
  if (value === "unpaid" || value === "incomplete" || value === "paused") {
    return "unpaid";
  }
  if (value === "canceled" || value === "incomplete_expired") return "canceled";
  return undefined;
}

function planFromStripeObject(
  object: Record<string, unknown>,
  billingClient: BillingClient,
): BillingPlanId | undefined {
  const annualPlan = billingClient.annualSubscriptionPlan?.(object);
  if (annualPlan) return annualPlan;
  const pricePlan = priceIdsFromStripeObject(object)
    .map((priceId) => billingClient.planForPriceId?.(priceId))
    .find((plan): plan is BillingPlanId => Boolean(plan));
  if (pricePlan) return pricePlan;

  const metadata = isRecord(object.metadata) ? object.metadata : undefined;
  const plan = stringField(metadata, "plan");
  return isBillingPlanId(plan) ? plan : undefined;
}

function priceIdsFromStripeObject(object: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const items = isRecord(object.items) ? object.items : undefined;
  const data = Array.isArray(items?.data) ? items.data : [];
  for (const item of data) {
    if (!isRecord(item)) continue;
    const price = isRecord(item.price) ? item.price : undefined;
    const priceId = stripeId(price?.id);
    if (priceId) ids.push(priceId);
    const plan = isRecord(item.plan) ? item.plan : undefined;
    const legacyPlanId = stripeId(plan?.id);
    if (legacyPlanId) ids.push(legacyPlanId);
  }
  return ids;
}

function stripeId(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (isRecord(value)) return stringField(value, "id");
  return undefined;
}

function stringField(
  value: Record<string, unknown> | undefined,
  field: string,
): string | undefined {
  const nested = value?.[field];
  return typeof nested === "string" && nested.trim()
    ? nested.trim()
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
