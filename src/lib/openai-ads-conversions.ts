import type { BillingWebhookEvent } from "./billing.js";
import type { OpenAiAdsConversionStore } from "./openai-ads-conversion-store.js";

const DEFAULT_ENDPOINT = "https://bzr.openai.com/v1/events";
const DEFAULT_SOURCE_URL =
  "https://socialfanout.com/signup?checkout=success";

export type OpenAiAdsConversionsEnv = {
  pixelId?: string;
  apiKey?: string;
  endpoint?: string;
  sourceUrl?: string;
  validateOnly?: boolean;
  fetchImpl?: typeof fetch;
  store: OpenAiAdsConversionStore;
};

export type OpenAiAdsConversionResult =
  | { status: "skipped"; reason: string }
  | { status: "already_recorded" }
  | {
      status: "validated" | "delivered";
      eventId: string;
      conversionId: string;
      httpStatus: number;
    }
  | {
      status: "failed";
      eventId: string;
      conversionId: string;
      httpStatus: number | null;
      error: string;
    };

export type OpenAiAdsConversions = {
  isConfigured(): boolean;
  recordStripeWebhook(
    event: BillingWebhookEvent,
  ): Promise<OpenAiAdsConversionResult>;
};

export function createOpenAiAdsConversions(
  env: OpenAiAdsConversionsEnv,
): OpenAiAdsConversions {
  const pixelId = env.pixelId?.trim();
  const apiKey = env.apiKey?.trim();
  const fetchImpl = env.fetchImpl ?? fetch;
  const endpoint = env.endpoint?.trim() || DEFAULT_ENDPOINT;
  const sourceUrl = env.sourceUrl?.trim() || DEFAULT_SOURCE_URL;
  const validateOnly = env.validateOnly ?? true;

  return {
    isConfigured: () => Boolean(pixelId && apiKey),

    async recordStripeWebhook(event) {
      if (!pixelId || !apiKey) {
        return { status: "skipped", reason: "not_configured" };
      }

      const conversion = subscriptionConversion(event, sourceUrl);
      if (!conversion) {
        return { status: "skipped", reason: "not_eligible" };
      }

      const attempt = await env.store.startAttempt({
        eventId: event.id,
        conversionId: conversion.id,
        conversionType: conversion.type,
        validationOnly: validateOnly,
        planId: conversion.data.plan_id,
        amount: conversion.data.amount,
        currency: conversion.data.currency,
        hasOppref: Boolean(conversion.oppref),
      });
      if (attempt.action === "skip") {
        return { status: "already_recorded" };
      }

      let httpStatus: number | null = null;
      try {
        const url = new URL(endpoint);
        url.searchParams.set("pid", pixelId);
        const response = await fetchImpl(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            validate_only: validateOnly,
            events: [conversion],
          }),
          signal: AbortSignal.timeout(5_000),
        });
        httpStatus = response.status;
        const text = await response.text();
        if (!response.ok) {
          throw new Error(
            `OpenAI Ads Conversions API returned ${response.status}: ${text.slice(0, 500)}`,
          );
        }
        await env.store.markDelivered(event.id, response.status, validateOnly);
        return {
          status: validateOnly ? "validated" : "delivered",
          eventId: event.id,
          conversionId: conversion.id,
          httpStatus: response.status,
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : String(error);
        await env.store.markFailed(event.id, httpStatus, error);
        return {
          status: "failed",
          eventId: event.id,
          conversionId: conversion.id,
          httpStatus,
          error: message.slice(0, 500),
        };
      }
    },
  };
}

type SubscriptionConversion = {
  id: string;
  type: "subscription_created";
  timestamp_ms: number;
  oppref?: string;
  source_url: string;
  action_source: "web";
  data: {
    type: "plan_enrollment";
    plan_id: string;
    amount: number;
    currency: string;
  };
};

function subscriptionConversion(
  event: BillingWebhookEvent,
  sourceUrl: string,
): SubscriptionConversion | undefined {
  if (
    event.type !== "checkout.session.completed" ||
    event.livemode !== true ||
    typeof event.created !== "number" ||
    !Number.isFinite(event.created)
  ) {
    return undefined;
  }
  const object = record(event.data.object);
  const metadata = record(object?.metadata);
  if (
    !object ||
    !metadata ||
    metadata.product !== "social_publisher_api" ||
    object.status !== "complete" ||
    object.payment_status !== "paid" ||
    typeof object.id !== "string" ||
    typeof metadata.plan !== "string" ||
    typeof object.amount_total !== "number" ||
    object.amount_total <= 0 ||
    typeof object.currency !== "string" ||
    !object.currency.trim()
  ) {
    return undefined;
  }

  const oppref =
    typeof metadata.attribution_oppref === "string" &&
    metadata.attribution_oppref.trim()
      ? metadata.attribution_oppref.trim()
      : undefined;

  return {
    id: object.id,
    type: "subscription_created",
    timestamp_ms: Math.trunc(event.created * 1000),
    ...(oppref ? { oppref } : {}),
    source_url: sourceUrl,
    action_source: "web",
    data: {
      type: "plan_enrollment",
      plan_id: metadata.plan,
      amount: Math.trunc(object.amount_total),
      currency: object.currency.toUpperCase(),
    },
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
