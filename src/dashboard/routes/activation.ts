import { Router, type Request } from "express";
import type { Analytics } from "../../lib/analytics.js";
import { normalizeAttribution } from "../../lib/attribution.js";

const ALLOWED_ACTIVATION_EVENTS = new Set([
  "activation_wizard_viewed",
  "activation_help_opened",
  "activation_validation_started",
  "activation_publish_started",
  "activation_upgrade_clicked",
  "trial_banner_upgrade_clicked",
  // Arrived from /start with networks picked and a draft post.
  "activation_start_handoff",
]);

const STEP_PATTERN = /^[a-z0-9_-]{1,40}$/;
const SOURCE_PATTERN = /^[a-z0-9_-]{1,60}$/;

export type ActivationRouterOptions = {
  analytics?: Analytics;
};

export function createActivationRouter(
  options: ActivationRouterOptions = {},
): Router {
  const router = Router();

  router.post("/events", (request, response) => {
    const body =
      request.body && typeof request.body === "object"
        ? (request.body as Record<string, unknown>)
        : {};
    const eventType = typeof body.name === "string" ? body.name : "";

    // Always return 202. These events help diagnose onboarding; they must never
    // interrupt the customer's activation path or become an input oracle.
    if (!ALLOWED_ACTIVATION_EVENTS.has(eventType)) {
      response.status(202).json({ ok: true });
      return;
    }

    const properties: Record<string, unknown> = {
      plan: request.apiKeyBilling?.plan ?? "unknown",
    };
    if (typeof body.step === "string" && STEP_PATTERN.test(body.step)) {
      properties.step = body.step;
    }
    if (typeof body.source === "string" && SOURCE_PATTERN.test(body.source)) {
      properties.source = body.source;
    }
    const connectionCount = boundedCount(body.connectionCount);
    if (connectionCount !== undefined) {
      properties.connectionCount = connectionCount;
    }
    const targetCount = boundedCount(body.targetCount);
    if (targetCount !== undefined) {
      properties.targetCount = targetCount;
    }
    if (typeof body.dryRun === "boolean") {
      properties.dryRun = body.dryRun;
    }
    const attribution = normalizeAttribution(body.attribution);
    if (Object.keys(attribution).length > 0) {
      properties.attribution = attribution;
    }

    options.analytics?.record({
      eventType,
      ...(request.apiKeyRecordId
        ? { apiKeyId: request.apiKeyRecordId }
        : {}),
      ...(request.apiKeyRecordId && request.apiKeyFingerprint
        ? { apiKeyFingerprint: request.apiKeyFingerprint }
        : {}),
      properties,
    });

    response.status(202).json({ ok: true });
  });

  return router;
}

function boundedCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(20, Math.trunc(value)));
}
