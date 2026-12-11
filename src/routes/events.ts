import { Router } from "express";
import type { Analytics } from "../lib/analytics.js";
import { normalizeCampaignAttribution } from "../lib/attribution.js";

export type EventsRouterOptions = {
  analytics?: Analytics;
};

// Public, fire-and-forget client telemetry sink for the marketing and signup
// pages. Names are namespaced + allowlisted so the endpoint can't be turned
// into an arbitrary event firehose, and payloads are tightly bounded.
const ALLOWED_EVENTS = new Set([
  "lp_view",
  "lp_cta_click",
  "signup_view",
  "signup_checkout_click",
  // /start: the no-account setup that asks for an account at the first Connect.
  "start_view",
  "start_network_pick",
  "start_compose",
  "start_connect_click",
  "start_account_submit",
]);
const VARIANT_PATTERN = /^[a-z0-9_-]{1,40}$/;
const PLAN_PATTERN = /^(free|starter|builder|pro)$/;
const PROMOTION_PATTERN = /^[A-Z0-9-]{1,40}$/;
const NETWORK_PATTERN = /^[a-z_]{1,24}$/;
const METHOD_PATTERN = /^(google|email)$/;

export function createEventsRouter(options: EventsRouterOptions = {}): Router {
  const router = Router();

  router.post("/v1/events", (request, response) => {
    // Always 202 — a telemetry beacon must never surface errors to the client
    // or behave as an oracle. Invalid input is simply dropped.
    const body =
      request.body && typeof request.body === "object"
        ? (request.body as Record<string, unknown>)
        : {};

    const name = typeof body.name === "string" ? body.name : "";
    if (!ALLOWED_EVENTS.has(name)) {
      response.status(202).json({ ok: true });
      return;
    }

    const variant =
      typeof body.variant === "string" && VARIANT_PATTERN.test(body.variant)
        ? body.variant
        : "unknown";

    const properties: Record<string, unknown> = { variant };
    if (typeof body.headline === "string") {
      properties.headline = body.headline.slice(0, 120);
    }
    if (typeof body.where === "string") {
      properties.where = body.where.slice(0, 60);
    }
    if (typeof body.path === "string") {
      properties.path = body.path.slice(0, 200);
    }
    if (typeof body.plan === "string" && PLAN_PATTERN.test(body.plan)) {
      properties.plan = body.plan;
    }
    if (
      typeof body.promotion === "string" &&
      PROMOTION_PATTERN.test(body.promotion)
    ) {
      properties.promotion = body.promotion;
    }
    if (typeof body.network === "string" && NETWORK_PATTERN.test(body.network)) {
      properties.network = body.network;
    }
    if (typeof body.method === "string" && METHOD_PATTERN.test(body.method)) {
      properties.method = body.method;
    }
    if (
      typeof body.count === "number" &&
      Number.isInteger(body.count) &&
      body.count >= 0 &&
      body.count <= 20
    ) {
      properties.count = body.count;
    }
    const attribution = normalizeCampaignAttribution(body.attribution, {
      plan: properties.plan,
      promotion: properties.promotion,
    });
    if (Object.keys(attribution).length > 0) {
      properties.attribution = attribution;
    }

    options.analytics?.record({
      eventType: name,
      properties,
    });

    response.status(202).json({ ok: true });
  });

  return router;
}
