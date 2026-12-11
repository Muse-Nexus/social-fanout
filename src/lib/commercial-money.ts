import type { BillingWebhookEvent } from "./billing.js";

export const COMMERCIAL_MONEY_KINDS = [
  "gross_checkout_value",
  "cash_collected",
  "refund",
  "dispute_withdrawal",
  "dispute_reinstatement",
] as const;

export type CommercialMoneyKind = (typeof COMMERCIAL_MONEY_KINDS)[number];
export type CommercialMoneySource =
  | "claude"
  | "openai"
  | "unknown"
  | "multiple";

export type ParsedCommercialMoneyEvent = {
  stripeEventId: string;
  stripeEventType: string;
  economicObjectType: "checkout_session" | "invoice" | "refund" | "dispute";
  economicObjectId: string;
  kind: CommercialMoneyKind;
  status:
    | "succeeded"
    | "pending"
    | "requires_action"
    | "failed"
    | "canceled"
    | "withdrawn"
    | "reinstated";
  amountMinor: number;
  currency: string;
  productId: "social_publisher_api";
  livemode: boolean;
  occurredAt: string;
  apiKeyId?: string;
  checkoutSessionId?: string;
  subscriptionId?: string;
  invoiceId?: string;
  paymentIntentId?: string;
  chargeId?: string;
};

export type CommercialMoneyEventSnapshot = ParsedCommercialMoneyEvent & {
  apiKeyId: string;
  acquisitionSource: CommercialMoneySource;
  connectorSource: CommercialMoneySource;
  recordedAt: string;
};

export type CommercialMoneyReceipt = {
  moneyReceipt: string;
  keyReceipt: string;
  subjectClass: "UNKNOWN" | "owner" | "test" | "external";
  acquisitionSource: CommercialMoneySource;
  connectorSource: CommercialMoneySource;
  kind: CommercialMoneyKind;
  status: CommercialMoneyEventSnapshot["status"];
  amountMinor: number;
  currency: string;
  livemode: boolean;
  occurredAt: string;
};

export type CommercialMoneySourceResolution = {
  acquisitionSource: CommercialMoneySource;
  connectorSource: CommercialMoneySource;
};

export type CommercialMoneyStore = {
  /** Records one event verified by the Stripe webhook boundary. */
  record(
    event: ParsedCommercialMoneyEvent,
  ): Promise<CommercialMoneyEventSnapshot | undefined>;
  /** Privacy-safe latest-state receipts. Raw Stripe and API-key ids never leave the store. */
  collect(): Promise<CommercialMoneyReceipt[]>;
};

/**
 * Parses only money evidence relevant to Social Fanout. This function does not
 * verify Stripe signatures; callers must invoke it only after verifyWebhook.
 */
export function parseCommercialMoneyEvent(
  event: BillingWebhookEvent,
): ParsedCommercialMoneyEvent | undefined {
  const stripeEventId = safeStripeId(event.id);
  const occurredAt = eventTimestamp(event.created);
  const object = asRecord(event.data.object);
  if (!stripeEventId || !occurredAt || !object) return undefined;

  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    const metadata = asRecord(object.metadata);
    if (
      stringField(metadata, "product") !== "social_publisher_api" ||
      stringField(metadata, "fulfillment_version") !== "owned_key_v1" ||
      stringField(object, "status") !== "complete" ||
      stringField(object, "payment_status") !== "paid"
    ) {
      return undefined;
    }
    const id = stripeId(object.id);
    const apiKeyId = safeApiKeyId(stringField(metadata, "api_key_id"));
    const amountMinor = positiveInteger(object.amount_total);
    const currency = currencyCode(object.currency);
    if (!id || !apiKeyId || amountMinor === undefined || !currency) {
      return undefined;
    }
    return {
      stripeEventId,
      stripeEventType: event.type,
      economicObjectType: "checkout_session",
      economicObjectId: id,
      kind: "gross_checkout_value",
      status: "succeeded",
      amountMinor,
      currency,
      productId: "social_publisher_api",
      livemode: event.livemode === true,
      occurredAt,
      apiKeyId,
      checkoutSessionId: id,
      ...(stripeId(object.subscription)
        ? { subscriptionId: stripeId(object.subscription) }
        : {}),
      ...(stripeId(object.invoice) ? { invoiceId: stripeId(object.invoice) } : {}),
      ...(stripeId(object.payment_intent)
        ? { paymentIntentId: stripeId(object.payment_intent) }
        : {}),
    };
  }

  if (
    event.type === "invoice.paid" ||
    event.type === "invoice.payment_succeeded"
  ) {
    const id = stripeId(object.id);
    const amountMinor = positiveInteger(object.amount_paid);
    const currency = currencyCode(object.currency);
    const subscriptionDetails = invoiceSubscriptionDetails(object);
    const metadata =
      asRecord(subscriptionDetails?.metadata) ?? asRecord(object.metadata);
    const apiKeyId = safeApiKeyId(stringField(metadata, "api_key_id"));
    const subscriptionId =
      stripeId(subscriptionDetails?.subscription) ?? stripeId(object.subscription);
    // A webhook endpoint can receive unrelated Stripe products. Require either
    // our copied subscription metadata or an exact subscription reference that
    // the protected store can resolve to a Social Fanout key.
    if (
      !id ||
      amountMinor === undefined ||
      !currency ||
      (!apiKeyId && !subscriptionId) ||
      (stringField(metadata, "product") &&
        stringField(metadata, "product") !== "social_publisher_api")
    ) {
      return undefined;
    }
    const payment = invoicePaymentReferences(object);
    // invoice.paid also fires for invoices manually marked paid outside Stripe.
    // A status or amount alone is not collected cash. Keep manual settlement
    // and credit-only invoices out until independently reconciled evidence exists.
    if (
      object.paid_out_of_band === true ||
      (!payment.paymentIntentId && !payment.chargeId)
    ) {
      return undefined;
    }
    return {
      stripeEventId,
      stripeEventType: event.type,
      economicObjectType: "invoice",
      economicObjectId: id,
      kind: "cash_collected",
      status: "succeeded",
      amountMinor,
      currency,
      productId: "social_publisher_api",
      livemode: event.livemode === true,
      occurredAt,
      ...(apiKeyId ? { apiKeyId } : {}),
      ...(subscriptionId ? { subscriptionId } : {}),
      invoiceId: id,
      ...(payment.paymentIntentId
        ? { paymentIntentId: payment.paymentIntentId }
        : {}),
      ...(payment.chargeId ? { chargeId: payment.chargeId } : {}),
    };
  }

  if (
    event.type === "refund.created" ||
    event.type === "refund.updated" ||
    event.type === "refund.failed"
  ) {
    const id = stripeId(object.id);
    const amountMinor = positiveInteger(object.amount);
    const currency = currencyCode(object.currency);
    const status = refundStatus(object.status, event.type);
    const paymentIntentId = stripeId(object.payment_intent);
    const chargeId = stripeId(object.charge);
    if (
      !id ||
      amountMinor === undefined ||
      !currency ||
      !status ||
      (!paymentIntentId && !chargeId)
    ) {
      return undefined;
    }
    return {
      stripeEventId,
      stripeEventType: event.type,
      economicObjectType: "refund",
      economicObjectId: id,
      kind: "refund",
      status,
      amountMinor,
      currency,
      productId: "social_publisher_api",
      livemode: event.livemode === true,
      occurredAt,
      ...(paymentIntentId ? { paymentIntentId } : {}),
      ...(chargeId ? { chargeId } : {}),
    };
  }

  if (
    event.type === "charge.dispute.funds_withdrawn" ||
    event.type === "charge.dispute.funds_reinstated"
  ) {
    const id = stripeId(object.id);
    const amountMinor = positiveInteger(object.amount);
    const currency = currencyCode(object.currency);
    const paymentIntentId = stripeId(object.payment_intent);
    const chargeId = stripeId(object.charge);
    if (
      !id ||
      amountMinor === undefined ||
      !currency ||
      (!paymentIntentId && !chargeId)
    ) {
      return undefined;
    }
    const reinstated = event.type.endsWith("funds_reinstated");
    return {
      stripeEventId,
      stripeEventType: event.type,
      economicObjectType: "dispute",
      economicObjectId: id,
      kind: reinstated ? "dispute_reinstatement" : "dispute_withdrawal",
      status: reinstated ? "reinstated" : "withdrawn",
      amountMinor,
      currency,
      productId: "social_publisher_api",
      livemode: event.livemode === true,
      occurredAt,
      ...(paymentIntentId ? { paymentIntentId } : {}),
      ...(chargeId ? { chargeId } : {}),
    };
  }

  return undefined;
}

function invoiceSubscriptionDetails(
  object: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const parent = asRecord(object.parent);
  return parent?.type === "subscription_details"
    ? asRecord(parent.subscription_details)
    : undefined;
}

function invoicePaymentReferences(object: Record<string, unknown>): {
  paymentIntentId?: string;
  chargeId?: string;
} {
  const directPaymentIntent = stripeId(object.payment_intent);
  const directCharge = stripeId(object.charge);
  if (directPaymentIntent || directCharge) {
    return {
      ...(directPaymentIntent ? { paymentIntentId: directPaymentIntent } : {}),
      ...(directCharge ? { chargeId: directCharge } : {}),
    };
  }
  const payments = asRecord(object.payments);
  const data = Array.isArray(payments?.data) ? payments.data : [];
  for (const candidate of data) {
    const row = asRecord(candidate);
    const payment = asRecord(row?.payment);
    const paymentIntentId = stripeId(payment?.payment_intent);
    const chargeId = stripeId(payment?.charge);
    if (paymentIntentId || chargeId) {
      return {
        ...(paymentIntentId ? { paymentIntentId } : {}),
        ...(chargeId ? { chargeId } : {}),
      };
    }
  }
  return {};
}

function refundStatus(
  value: unknown,
  eventType: string,
): ParsedCommercialMoneyEvent["status"] | undefined {
  if (eventType === "refund.failed") return "failed";
  if (
    value === "succeeded" ||
    value === "pending" ||
    value === "requires_action" ||
    value === "failed" ||
    value === "canceled"
  ) {
    return value;
  }
  return undefined;
}

function eventTimestamp(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0
    ? value
    : undefined;
}

function currencyCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const currency = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(currency) ? currency : undefined;
}

function safeApiKeyId(value: string | undefined): string | undefined {
  return value && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;
}

function safeStripeId(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 255 &&
    value === value.trim() &&
    !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : undefined;
}

function stripeId(value: unknown): string | undefined {
  if (typeof value === "string") return safeStripeId(value);
  return asRecord(value) ? safeStripeId(asRecord(value)?.id) : undefined;
}

function stringField(
  value: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const candidate = value?.[key];
  return typeof candidate === "string" && candidate.trim()
    ? candidate.trim()
    : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
