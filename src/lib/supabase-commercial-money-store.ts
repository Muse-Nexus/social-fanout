import {
  COMMERCIAL_MONEY_KINDS,
  type CommercialMoneyEventSnapshot,
  type CommercialMoneyKind,
  type CommercialMoneyReceipt,
  type CommercialMoneySource,
  type CommercialMoneyStore,
  type ParsedCommercialMoneyEvent,
} from "./commercial-money.js";

export type SupabaseCommercialMoneyStoreOptions = {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
};

export function createSupabaseCommercialMoneyStore(
  options: SupabaseCommercialMoneyStoreOptions,
): CommercialMoneyStore {
  const baseUrl = required(options.url, "SUPABASE_URL").replace(/\/$/, "");
  const serviceRoleKey = required(
    options.serviceRoleKey,
    "SUPABASE_SERVICE_ROLE_KEY",
  );
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    async record(event) {
      const value = await rpc(
        baseUrl,
        serviceRoleKey,
        "record_commercial_money_event_snapshot",
        recordBody(event),
        fetchImpl,
      );
      return value === null ? undefined : parseSnapshot(value);
    },

    async collect() {
      const value = await rpc(
        baseUrl,
        serviceRoleKey,
        "get_connector_money_receipts",
        {},
        fetchImpl,
      );
      if (!Array.isArray(value)) {
        throw new Error("Commercial money receipt response is invalid.");
      }
      return value.map(parseReceipt);
    },
  };
}

function recordBody(event: ParsedCommercialMoneyEvent) {
  return {
    p_stripe_event_id: event.stripeEventId,
    p_stripe_event_type: event.stripeEventType,
    p_economic_object_type: event.economicObjectType,
    p_economic_object_id: event.economicObjectId,
    p_kind: event.kind,
    p_status: event.status,
    p_amount_minor: event.amountMinor,
    p_currency: event.currency,
    p_product_id: event.productId,
    p_livemode: event.livemode,
    p_occurred_at: event.occurredAt,
    p_api_key_id: event.apiKeyId ?? null,
    p_checkout_session_id: event.checkoutSessionId ?? null,
    p_subscription_id: event.subscriptionId ?? null,
    p_invoice_id: event.invoiceId ?? null,
    p_payment_intent_id: event.paymentIntentId ?? null,
    p_charge_id: event.chargeId ?? null,
  };
}

async function rpc(
  baseUrl: string,
  serviceRoleKey: string,
  name: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  try {
    const response = await fetchImpl(`${baseUrl}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error("Storage request failed");
    return await response.json();
  } catch {
    // Provider/database bodies can contain protected Stripe identifiers.
    throw new Error("Commercial money receipt storage is unavailable.");
  }
}

function parseSnapshot(value: unknown): CommercialMoneyEventSnapshot {
  const row = record(value, "Commercial money event snapshot");
  const parsed: CommercialMoneyEventSnapshot = {
    stripeEventId: string(row.stripe_event_id, "stripe_event_id"),
    stripeEventType: string(row.stripe_event_type, "stripe_event_type"),
    economicObjectType: economicObjectType(row.economic_object_type),
    economicObjectId: string(row.economic_object_id, "economic_object_id"),
    kind: moneyKind(row.kind),
    status: moneyStatus(row.status),
    amountMinor: positiveInteger(row.amount_minor, "amount_minor"),
    currency: currency(row.currency),
    productId: productId(row.product_id),
    livemode: boolean(row.livemode, "livemode"),
    occurredAt: timestamp(row.occurred_at, "occurred_at"),
    apiKeyId: string(row.api_key_id, "api_key_id"),
    acquisitionSource: source(row.acquisition_source),
    connectorSource: source(row.connector_source),
    recordedAt: timestamp(row.recorded_at, "recorded_at"),
    ...optionalReferences(row),
  };
  return parsed;
}

function parseReceipt(value: unknown): CommercialMoneyReceipt {
  const row = record(value, "Commercial money receipt");
  const subjectClass = row.subject_class;
  if (
    subjectClass !== "UNKNOWN" &&
    subjectClass !== "owner" &&
    subjectClass !== "test" &&
    subjectClass !== "external"
  ) {
    throw new Error("Commercial money receipt subject class is invalid.");
  }
  return {
    moneyReceipt: fingerprint(row.money_receipt, "sfm_"),
    keyReceipt: fingerprint(row.key_receipt, "sfk_"),
    subjectClass,
    acquisitionSource: source(row.acquisition_source),
    connectorSource: source(row.connector_source),
    kind: moneyKind(row.kind),
    status: moneyStatus(row.status),
    amountMinor: positiveInteger(row.amount_minor, "amount_minor"),
    currency: currency(row.currency),
    livemode: boolean(row.livemode, "livemode"),
    occurredAt: timestamp(row.occurred_at, "occurred_at"),
  };
}

function optionalReferences(
  row: Record<string, unknown>,
): Partial<CommercialMoneyEventSnapshot> {
  return {
    ...(optionalString(row.checkout_session_id)
      ? { checkoutSessionId: optionalString(row.checkout_session_id) }
      : {}),
    ...(optionalString(row.stripe_subscription_id)
      ? { subscriptionId: optionalString(row.stripe_subscription_id) }
      : {}),
    ...(optionalString(row.stripe_invoice_id)
      ? { invoiceId: optionalString(row.stripe_invoice_id) }
      : {}),
    ...(optionalString(row.stripe_payment_intent_id)
      ? { paymentIntentId: optionalString(row.stripe_payment_intent_id) }
      : {}),
    ...(optionalString(row.stripe_charge_id)
      ? { chargeId: optionalString(row.stripe_charge_id) }
      : {}),
  };
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} is invalid.`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Commercial money ${name} is invalid.`);
  }
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function positiveInteger(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Commercial money ${name} is invalid.`);
  }
  return value;
}

function boolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`Commercial money ${name} is invalid.`);
  }
  return value;
}

function timestamp(value: unknown, name: string): string {
  const candidate = string(value, name);
  if (!Number.isFinite(Date.parse(candidate))) {
    throw new Error(`Commercial money ${name} is invalid.`);
  }
  return candidate;
}

function currency(value: unknown): string {
  const candidate = string(value, "currency");
  if (!/^[A-Z]{3}$/.test(candidate)) {
    throw new Error("Commercial money currency is invalid.");
  }
  return candidate;
}

function source(value: unknown): CommercialMoneySource {
  if (
    value === "claude" ||
    value === "openai" ||
    value === "unknown" ||
    value === "multiple"
  ) {
    return value;
  }
  throw new Error("Commercial money source is invalid.");
}

function moneyKind(value: unknown): CommercialMoneyKind {
  if ((COMMERCIAL_MONEY_KINDS as readonly unknown[]).includes(value)) {
    return value as CommercialMoneyKind;
  }
  throw new Error("Commercial money kind is invalid.");
}

function moneyStatus(
  value: unknown,
): CommercialMoneyEventSnapshot["status"] {
  if (
    value === "succeeded" ||
    value === "pending" ||
    value === "requires_action" ||
    value === "failed" ||
    value === "canceled" ||
    value === "withdrawn" ||
    value === "reinstated"
  ) {
    return value;
  }
  throw new Error("Commercial money status is invalid.");
}

function economicObjectType(
  value: unknown,
): CommercialMoneyEventSnapshot["economicObjectType"] {
  if (
    value === "checkout_session" ||
    value === "invoice" ||
    value === "refund" ||
    value === "dispute"
  ) {
    return value;
  }
  throw new Error("Commercial money economic object type is invalid.");
}

function productId(value: unknown): "social_publisher_api" {
  if (value !== "social_publisher_api") {
    throw new Error("Commercial money product is invalid.");
  }
  return value;
}

function fingerprint(value: unknown, prefix: string): string {
  const candidate = string(value, "receipt");
  if (!new RegExp(`^${prefix}[a-f0-9]{64}$`).test(candidate)) {
    throw new Error("Commercial money receipt fingerprint is invalid.");
  }
  return candidate;
}

function required(value: string, name: string): string {
  if (!value.trim()) throw new Error(`${name} is required.`);
  return value;
}
